import { mkdir } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { relative, resolve, isAbsolute } from "node:path";
import { bundledSkillDirectories } from "@zhujun/agentloop-skills";
import type { AgentCapabilityCatalog, AgentCapabilityEntry } from "../shared/agent-capability-contracts.ts";
import { ModelPlanner, RunService, SkillService, FileRuntimeArchiveStore, RuntimeHistoryView, RuntimeRecordMaintenance, createRuntimeHistory, type SqlConnection, type RuntimePersistence, type RuntimeHistoryConfig } from "@zhujun/agentloop";
import { HostDispatchStore } from "../runtime-host/persistence/host-dispatch-store.ts";
import { AgentLoopRuntimeRunPort } from "../runtime-host/infrastructure/agentloop-runtime-run-port.ts";
import { RuntimeHostService, type ResourceImporter } from "../runtime-host/service/runtime-host-service.ts";
import { HttpResourceImporter } from "../runtime-host/infrastructure/http-resource-importer.ts";
import { assertRequiredRuntimeCommands, assertRequiredRuntimePythonModules } from "../runtime-host/service/runtime-command-preflight.ts";
import { PlatformError, type AgentDeployment, type AgentRelease } from "./contracts.ts";
import { generalAgentModule, type AgentModule, type RunOptions, type SkillOptions, type AgentContributions } from "./agent-module.ts";
import { mergeAgentSkillOptions, agentSkillCatalog } from "./skill-catalog.ts";
import type { RuntimeDispatchEnvelope } from "../shared/contracts.ts";

/** Single-Agent composition root shared by built-in and trusted external modules. */
export async function createAgentRuntime(input: {
  runtimeId: string; state: RuntimePersistence; catalogue: SqlConnection; namespace: string;
  workspaceRoot: string; archiveRoot: string; skillOptions: SkillOptions;
  runOptions: Omit<RunOptions, "database" | "skills" | "executionRuntimeId" | "workspaceRoot" | "artifactArchiveStore">;
  platformTools?: readonly import("@zhujun/agentloop").RuntimeTool<unknown>[];
  maxConcurrentRuns: number; attachmentToken: string; attachmentBaseUrl?: string;
  historyConfig?: RuntimeHistoryConfig; module?: AgentModule; deployment?: AgentDeployment; release?: AgentRelease;
  moduleConfig?: Readonly<Record<string, unknown>>;
  modelKeys?(): readonly string[];
  moduleAccess?(subject: RuntimeDispatchEnvelope["subject"]): Promise<{ skillNames: readonly string[] }>;
  authorize?(envelope: RuntimeDispatchEnvelope): Promise<void>;
  resourceImporter?(runs: RunService): ResourceImporter;
}) {
  const module = input.module ?? generalAgentModule;
  if (input.deployment && (!input.release || !input.authorize || module.manifest.agentId !== input.deployment.agentId || input.release.releaseId !== input.deployment.releaseId)) throw new PlatformError("module_deployment_mismatch", 503);
  assertRequiredRuntimeCommands(module.requirements?.commands ?? []);

  const ledger = new HostDispatchStore(input.state, input.runtimeId);
  const contributions: AgentContributions = input.deployment ? await module.prepare({ deployment: input.deployment, release: input.release!, state: input.state, workspaceRoot: input.workspaceRoot, moduleConfig: input.moduleConfig,
    accessForActor: async actor => { const subject = await ledger.subjectForActor(actor); if (!subject || !input.moduleAccess) throw new PlatformError("module_authorization_unavailable", 403); return { subject, ...await input.moduleAccess(subject) }; },
    subjectForActor: async actor => { const subject = await ledger.subjectForActor(actor); if (!subject) throw new PlatformError("trusted_subject_unavailable", 403); return subject; } }) : await generalAgentModule.prepare({} as never);
  assertRequiredRuntimePythonModules(module.requirements?.pythonModules ?? [], contributions.runOptions?.computerExecutableAliases?.python3 ?? module.requirements?.python);
  await mkdir(input.workspaceRoot, { recursive: true, mode: 0o700 });
  const archive = new FileRuntimeArchiveStore(input.archiveRoot);
  const skills = new SkillService(input.catalogue, { ...mergeAgentSkillOptions(input.skillOptions, contributions.skillOptions),
    ...(contributions.selectSkills ? { selectVisibleSkills: async ({ userId, skills: candidates }) => {
      const subject = await ledger.subjectForActor(userId); if (!subject) return [];
      return contributions.selectSkills!(subject, candidates, userId);
    } } : {}),
  });
  const skillSync = await skills.syncSkillDirectories();
  const domainOptions: NonNullable<AgentContributions["runOptions"]> = contributions.runOptions ?? {};
  const originalPlanner = domainOptions.plannerFactory ?? input.runOptions.plannerFactory;
  const runs = new RunService({ ...input.runOptions, ...domainOptions, database: input.state, skills,
    ...(input.platformTools ? { tools: [...(domainOptions.tools ?? input.runOptions.tools ?? []), ...input.platformTools] } : {}),
    modelFactory: (retry, key) => { const model = (domainOptions.modelFactory ?? input.runOptions.modelFactory)(retry, key); return contributions.wrapModel?.(model) ?? model; },
    workspaceRoot: input.workspaceRoot, executionRuntimeId: input.runtimeId, artifactArchiveStore: archive,
    ...(input.deployment ? { ownerScopedWorkspace: true, computerCommandSandbox: domainOptions.computerCommandSandbox ?? { mode: "required" as const },
      plannerFactory: model => {
        return { plan: async (task, signal, emit) => {
          const planner = originalPlanner?.(model) ?? new ModelPlanner(model, { draftProtocol: task.canonicalState.executionProtocol?.planningDraft ?? "v1" });
          const row = (await input.state.records.find("runs", { id: task.runId }))[0];
          if (!row) throw new PlatformError("run_identity_unavailable", 403);
          // Resolve live policy before planning, rather than reusing a startup catalog snapshot.
          const receipt = await ledger.envelopeForRun(task.runId);
          if (!receipt) throw new PlatformError("run_binding_unavailable", 403);
          await input.authorize!(receipt);
          return planner.plan({ ...task, availableSkills: await skills.resolveForConversation(row.owner_user_id) }, signal, emit);
        } };
      },
      toolExecutionPlugins: [{ id: "platform.current-authorization", version: "1", evaluate: async call => {
        const receipt = await ledger.envelopeForRun(call.context.grant.runId);
        if (!receipt) return { decision: "deny", code: "RUN_BINDING_MISSING", reason: "Execution binding unavailable" };
        try { await input.authorize!(receipt); } catch { return { decision: "deny", code: "AGENT_ACCESS_REVOKED", reason: "Current Agent authorization denied" }; }
        // Generic shell execution is never implicitly enabled. Modules may admit declared actions through their own policy.
        if (call.tool.name === "computer_run_command" && !contributions.authorizeTool) return { decision: "deny", code: "ACTION_AUTHORIZATION_REQUIRED", reason: "Module action authorization required" };
        return contributions.authorizeTool ? await contributions.authorizeTool(call) : { decision: "allow" };
      } }, ...(input.runOptions.toolExecutionPlugins ?? []), ...(domainOptions.toolExecutionPlugins ?? [])],
    } : {}),
  });
  const history = createRuntimeHistory({ state: input.state, namespace: input.namespace, content: archive, ...(input.historyConfig ? { config: input.historyConfig } : {}) });
  const historyView = new RuntimeHistoryView(input.state, history.reader, runs, archive);
  const maintenance = new RuntimeRecordMaintenance({ state: input.state, namespace: input.namespace, archive,
    artifacts: async runId => { const row = (await input.state.records.find("runs", { id: runId }))[0]; return row ? runs.processArtifacts(row.owner_user_id, runId) : []; },
    artifactContent: async artifact => { const row = (await input.state.records.find("runs", { id: artifact.runId }))[0]; if (!row) throw new Error("Run unavailable"); return (await runs.readProcessArtifact(row.owner_user_id, artifact.runId, artifact.id)).content; },
  });
  await contributions.startup?.({ skills, runs });
  const canonical = (path: string) => { try { return realpathSync(path); } catch { return resolve(path); } };
  const roots = (options: SkillOptions = {}) => [...(options.skillDirectories ?? []), ...(options.skillDirectory ? [options.skillDirectory] : []),
    ...(options.skillPackageRoots ?? []), ...(options.skillPackageDeclarations ?? []).map(item => item.packageRoot)].map(canonical);
  const agentRoots = roots(contributions.skillOptions), kernelRoots = bundledSkillDirectories().map(canonical);
  const inside = (path: string, candidates: string[]) => candidates.some(root => { const part = relative(root, canonical(path)); return !isAbsolute(part) && part !== ".." && !part.startsWith("../"); });
  const agentTools = new Set((domainOptions.tools ?? []).map(tool => tool.name));
  const hostTools = new Set((input.runOptions.tools ?? []).map(tool => tool.name));
  const integrationTools = new Set((input.platformTools ?? []).map(tool => tool.name));
  const capabilityCatalog = async (): Promise<AgentCapabilityCatalog> => {
    const discovered = skills.discovered();
    const skillOrigin = (sourceDirectory: string): AgentCapabilityEntry["origin"] => inside(sourceDirectory, agentRoots) ? "agent" : inside(sourceDirectory, kernelRoots) ? "kernel" : "host";
    return {
      observedAt: Date.now(),
      skills: discovered.map(({ name, description, sourceDirectory }) => ({ name, description, origin: skillOrigin(sourceDirectory) })),
      tools: [...runs.configuredToolCatalog().map((tool): AgentCapabilityEntry => ({ ...tool,
        origin: integrationTools.has(tool.name) ? "integration" : agentTools.has(tool.name) ? "agent" : hostTools.has(tool.name) ? "host" : "kernel" })),
        ...(await skills.discoveredActions()).map((action): AgentCapabilityEntry => ({ name: `${action.skillName}/${action.executorId}/${action.actionId}`,
          skillName: action.skillName, description: action.description, availability: "skill",
          origin: skillOrigin(discovered.find(skill => skill.name === action.skillName)!.sourceDirectory) }))],
    };
  };
  await runs.reconcileInterruptedRuns(await ledger.ownedRunIds());
  const host = new RuntimeHostService(new AgentLoopRuntimeRunPort(runs, historyView), input.resourceImporter?.(runs) ?? new HttpResourceImporter(runs, input.attachmentToken, input.attachmentBaseUrl),
    { maxConcurrentRuns: input.maxConcurrentRuns, activeRunCount: () => ledger.activeRunCount() }, ledger,
    input.deployment ? { deployment: input.deployment, modelKeys: input.modelKeys ?? (() => input.deployment!.modelKeys), allowCommands: contributions.authorizeTool !== undefined, authorize: input.authorize! } : undefined);
  history.worker?.start(); maintenance.start();
  const canRetire = async (): Promise<boolean> => {
    for (const id of await ledger.ownedRunIds()) {
      const run = (await input.state.records.find("runs", { id }))[0];
      if (run?.status === "running" || (await input.state.records.find("human_loop_requests", { run_id: id, status: "open" })).length
        || (await input.state.records.find("run_recovery_states", { run_id: id })).length
        || (await input.state.records.find("run_checkpoints", { run_id: id, consumed_at: null })).length) return false;
    }
    return true;
  };
  return { runs, skills, ledger, archive, history, historyView, maintenance, host, skillSync, canRetire, capabilityCatalog,
    skillCatalog: agentSkillCatalog(skills.discovered()),
    /** Stop admissions first while retaining the original control endpoint until all recovery/HIL is settled. */
    drain: () => host.drain(),
    close: async () => { host.drain(); if (!await canRetire()) throw new PlatformError("runtime_not_drained"); await runs.closeRunEvents(); await maintenance.close(); await history.close(); await contributions.close?.(); },
  };
}
