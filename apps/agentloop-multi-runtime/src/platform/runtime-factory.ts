import { mkdir } from "node:fs/promises";
import { ModelPlanner, RunService, SkillService, FileRuntimeArchiveStore, RuntimeHistoryView, RuntimeRecordMaintenance, createRuntimeHistory, type SqlConnection, type RuntimePersistence, type RuntimeHistoryConfig } from "@zhujun/agentloop";
import { HostDispatchStore } from "../runtime-host/persistence/host-dispatch-store.ts";
import { AgentLoopRuntimeRunPort } from "../runtime-host/infrastructure/agentloop-runtime-run-port.ts";
import { RuntimeHostService, type ResourceImporter } from "../runtime-host/service/runtime-host-service.ts";
import { HttpResourceImporter } from "../runtime-host/infrastructure/http-resource-importer.ts";
import { assertRequiredRuntimeCommands, assertRequiredRuntimePythonModules } from "../runtime-host/service/runtime-command-preflight.ts";
import { PlatformError, type AgentDeployment, type AgentRelease } from "./contracts.ts";
import { generalAgentModule, type AgentModule, type RunOptions, type SkillOptions, type AgentContributions } from "./agent-module.ts";
import type { RuntimeDispatchEnvelope } from "../shared/contracts.ts";

/** Single-Agent composition root shared by built-in and trusted external modules. */
export async function createAgentRuntime(input: {
  runtimeId: string; state: RuntimePersistence; catalogue: SqlConnection; namespace: string;
  workspaceRoot: string; archiveRoot: string; skillOptions: SkillOptions;
  runOptions: Omit<RunOptions, "database" | "skills" | "executionRuntimeId" | "workspaceRoot" | "artifactArchiveStore">;
  maxConcurrentRuns: number; attachmentToken: string; attachmentBaseUrl?: string;
  historyConfig?: RuntimeHistoryConfig; module?: AgentModule; deployment?: AgentDeployment; release?: AgentRelease;
  authorize?(envelope: RuntimeDispatchEnvelope): Promise<void>;
  resourceImporter?(runs: RunService): ResourceImporter;
}) {
  const module = input.module ?? generalAgentModule;
  if (input.deployment && (!input.release || !input.authorize || module.manifest.agentId !== input.deployment.agentId || input.release.releaseId !== input.deployment.releaseId)) throw new PlatformError("module_deployment_mismatch", 503);
  assertRequiredRuntimeCommands(module.requirements?.commands ?? []);
  assertRequiredRuntimePythonModules(module.requirements?.pythonModules ?? [], module.requirements?.python);
  const ledger = new HostDispatchStore(input.state, input.runtimeId);
  const contributions: AgentContributions = input.deployment ? await module.prepare({ deployment: input.deployment, release: input.release!, state: input.state, workspaceRoot: input.workspaceRoot,
    subjectForActor: async actor => { const subject = await ledger.subjectForActor(actor); if (!subject) throw new PlatformError("trusted_subject_unavailable", 403); return subject; } }) : await generalAgentModule.prepare({} as never);
  await mkdir(input.workspaceRoot, { recursive: true, mode: 0o700 });
  const archive = new FileRuntimeArchiveStore(input.archiveRoot);
  const skills = new SkillService(input.catalogue, { ...input.skillOptions, ...contributions.skillOptions,
    ...(contributions.selectSkills ? { selectVisibleSkills: async ({ userId, skills: candidates }) => {
      const subject = await ledger.subjectForActor(userId); if (!subject) return [];
      return contributions.selectSkills!(subject, candidates);
    } } : {}),
  });
  const skillSync = await skills.syncSkillDirectories();
  const domainOptions: NonNullable<AgentContributions["runOptions"]> = contributions.runOptions ?? {};
  const originalPlanner = domainOptions.plannerFactory ?? input.runOptions.plannerFactory;
  const runs = new RunService({ ...input.runOptions, ...domainOptions, database: input.state, skills,
    workspaceRoot: input.workspaceRoot, executionRuntimeId: input.runtimeId, artifactArchiveStore: archive,
    ...(input.deployment ? { ownerScopedWorkspace: true, computerCommandSandbox: domainOptions.computerCommandSandbox ?? { mode: "required" as const },
      plannerFactory: model => {
        const planner = originalPlanner?.(model) ?? new ModelPlanner(model);
        return { plan: async (task, signal, emit) => {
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
  await contributions.startup?.();
  await runs.reconcileInterruptedRuns(await ledger.ownedRunIds());
  const host = new RuntimeHostService(new AgentLoopRuntimeRunPort(runs, historyView), input.resourceImporter?.(runs) ?? new HttpResourceImporter(runs, input.attachmentToken, input.attachmentBaseUrl),
    { maxConcurrentRuns: input.maxConcurrentRuns, activeRunCount: () => ledger.activeRunCount() }, ledger,
    input.deployment ? { deployment: input.deployment, modelKeys: input.deployment.modelKeys, authorize: input.authorize! } : undefined);
  history.worker?.start(); maintenance.start();
  return { runs, skills, ledger, archive, history, historyView, maintenance, host, skillSync,
    /** Stops new admissions first; caller waits for active runs or retains the old instance for recovery. */
    drain: () => host.drain(),
    close: async () => { host.drain(); if (await ledger.activeRunCount() > 0) throw new PlatformError("runtime_not_drained"); await runs.closeRunEvents(); await maintenance.close(); await history.close(); await contributions.close?.(); },
  };
}
