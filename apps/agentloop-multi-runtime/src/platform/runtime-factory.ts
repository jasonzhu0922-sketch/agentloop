import { createDefaultPlanner } from "@zhujun/agentloop-planner-default";
import { createDefaultResolver } from "@zhujun/agentloop-resolver-default";
import { mkdir } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { relative, resolve, isAbsolute } from "node:path";
import { bundledSkillDirectories } from "@zhujun/agentloop-skills";
import type { AgentCapabilityCatalog, AgentCapabilityEntry } from "../shared/agent-capability-contracts.ts";
import { OPEN_WORK_POLICY, RunService, SkillService, FileRuntimeArchiveStore, RuntimeHistoryView, RuntimeRecordMaintenance, createRuntimeHistory, prepareRuntimeExecutor, verifyRuntimeExecutor, type SqlConnection, type RuntimePersistence, type RuntimeHistoryConfig } from "@zhujun/agentloop";
import { HostDispatchStore } from "../runtime-host/persistence/host-dispatch-store.ts";
import { AgentLoopRuntimeRunPort } from "../runtime-host/infrastructure/agentloop-runtime-run-port.ts";
import { RuntimeHostService, type ResourceImporter } from "../runtime-host/service/runtime-host-service.ts";
import { HttpResourceImporter } from "../runtime-host/infrastructure/http-resource-importer.ts";
import { assertRequiredRuntimeCommands, runtimeCommandProbeArguments } from "../runtime-host/service/runtime-command-preflight.ts";
import { canonicalJson, PlatformError, type AgentDeployment, type AgentRelease, type AgentSkillSummary } from "./contracts.ts";
import { generalAgentModule, type AgentModule, type ImageGeneration, type RunOptions, type SkillOptions, type AgentContributions } from "@zhujun/agentloop-agent";
import { assertAgentContributions, assembleAgentInstance } from "@zhujun/agentloop-agent";
import { bindAgentSkills, verifyAgentDependencies, agentSkillCatalog } from "@zhujun/agentloop-agent";
import type { RuntimeDispatchEnvelope } from "../shared/contracts.ts";

/** Single-Agent composition root shared by built-in and trusted external modules. */
export async function createAgentRuntime(input: {
  node?: import("../runtime-host/service/runtime-host-service.ts").NodeAdmission;
  shared?: { history: ReturnType<typeof createRuntimeHistory>; maintenance: RuntimeRecordMaintenance; archive: FileRuntimeArchiveStore };
  maintenanceReader?(id:string):Promise<RunService>;
  runtimeId: string; state: RuntimePersistence; catalogue: SqlConnection; namespace: string;
  workspaceRoot: string; archiveRoot: string; skillOptions: SkillOptions;
  resolver?: RunOptions["decisions"]["resolver"];
  planner?: RunOptions["decisions"]["planner"];
  workPolicy?: RunOptions["decisions"]["workPolicy"];
  runOptions: Omit<RunOptions, "decisions" | "database" | "skills" | "executionRuntimeId" | "workspaceRoot" | "artifactArchiveStore">;
  assertCurrentIntegrations?(): Promise<void>;
  platformTools?: readonly import("@zhujun/agentloop").RuntimeTool<unknown>[];
  maxConcurrentRuns: number; attachmentToken: string; attachmentBaseUrl?: string;
  executorRequirements?: { pythonModules?: readonly string[]; nodeModules?: readonly string[]; commands?: readonly string[] };
  historyConfig?: RuntimeHistoryConfig; module?: AgentModule; deployment?: AgentDeployment; release?: AgentRelease;
  imageGeneration?: ImageGeneration;
  capabilityRevision?: string;
  moduleRoot?: string;
  moduleConfig?: Readonly<Record<string, unknown>>;
  preparedSkills?: readonly import("./skills/contracts.ts").PreparedAgentSkill[];
  serviceConnectionIds?:readonly string[];
  modelKeys?(): readonly string[];
  moduleAccess?(subject: RuntimeDispatchEnvelope["subject"]): Promise<{ skillNames: readonly string[] }>;
  authorize?(envelope: RuntimeDispatchEnvelope): Promise<void>;
  resourceImporter?(runs: RunService): ResourceImporter;
}) {
  const module = input.module ?? generalAgentModule;
  const workPolicy = input.workPolicy ?? OPEN_WORK_POLICY;
  if (input.deployment && (!input.release || !input.authorize || module.manifest.agentId !== input.deployment.agentId || input.release.releaseId !== input.deployment.releaseId)) throw new PlatformError("module_deployment_mismatch", 503);
  assertRequiredRuntimeCommands(module.requirements?.commands ?? []);

  const ledger = new HostDispatchStore(input.state, input.runtimeId, input.deployment);
  const { python, timeZone, ...moduleConfig } = input.moduleConfig ?? {};
  const contributions: AgentContributions = await module.prepare({
    ...(input.imageGeneration && input.deployment?.capabilities.includes("image") && module.manifest.capabilities.includes("image")
      ? { imageGeneration: input.imageGeneration } : {}),
    moduleConfig, preparedSkills: input.preparedSkills });
  const cleanup:Array<()=>unknown> = [()=>contributions.close?.()];
  try {
  assertAgentContributions(contributions, module.manifest.agentId);
  if (input.release?.schema === "agentloop.agentRelease/v2") {
    if (!input.preparedSkills || contributions.skillOptions) throw new PlatformError("managed_skill_packages_required", 503);
    const expected = new Set(input.release.skillBindings!.map(b => b.versionId));
    if (input.preparedSkills.length !== expected.size || input.preparedSkills.some(s => !expected.has(s.versionId))) throw new PlatformError("managed_skill_binding_mismatch", 503);
  }
  const bound = await bindAgentSkills({contribution: contributions, prepared:input.preparedSkills,
    kernelDirectories:bundledSkillDirectories(),host:input.skillOptions ?? {}});
  const skillOrigin = (path: string) => bound.find(item => item.packageRoot === path)!.origin;
  const accessForActor = async (actor: string) => {
    const subject = await ledger.subjectForActor(actor);
    if (!subject || !input.moduleAccess) throw new PlatformError("module_authorization_unavailable", 403);
    return input.moduleAccess(subject);
  };
  await mkdir(input.workspaceRoot, { recursive: true, mode: 0o700 });
  const archive = input.shared?.archive ?? new FileRuntimeArchiveStore(input.archiveRoot);
  let unavailable = new Map<string,string>();
  const skills = new SkillService(input.catalogue, {
    packageStoreRoot: input.skillOptions?.packageStoreRoot, packageBindings:bound,
    skillPackageDeclarations:bound.flatMap(b=>b.declaration ? [{...b,declaration:b.declaration}] : []),
    selectVisibleSkills: async ({ userId, skills: candidates }) => {
      candidates = candidates.filter(s => !unavailable.has(s.name));
      if (!input.deployment || !candidates.length) return candidates;
      const access = await accessForActor(userId);
      return candidates.filter(skill => access.skillNames.includes("*") || access.skillNames.includes(skill.name));
    },
  });
  const skillSync = await skills.syncSkillDirectories();
  const skillInvocationBindings = [...(input.runOptions.skillInvocationBindings ?? [])];
  for (const selection of bound) {
    const skillId = `discovered:${selection.name}`;
    const source = selection;
    if (selection.invocationMode) {
      const configured = skillInvocationBindings.find(binding => binding.skillId === skillId);
      if (configured && (configured.mode !== selection.invocationMode || configured.packageHash !== source.packageHash))
        throw new PlatformError(`selected_agent_skill_binding_conflict:${selection.name}`, 503);
      if (!configured) skillInvocationBindings.push({ skillId, packageHash: source.packageHash, mode: selection.invocationMode });
    }
  }
  const { runtimeExecutor: suppliedExecutor, computerExecutableAliases, computerCommandEnvironment,
    computerCommandRunner, computerCommandSandbox, ...baseRunOptions } = input.runOptions;
  if (suppliedExecutor && [computerExecutableAliases, computerCommandEnvironment, computerCommandRunner, computerCommandSandbox]
      .some(value => value !== undefined)) throw new TypeError("runtime_executor_legacy_configuration_conflict");
  let library: string | undefined;
  if (module.requirements?.pythonLibrary && !suppliedExecutor && !computerCommandRunner) {
    if (!input.moduleRoot || typeof python !== "string" || !isAbsolute(python)) throw new PlatformError("module_python_binding_required",503);
    library = realpathSync(resolve(input.moduleRoot, "python"));
    if (relative(realpathSync(input.moduleRoot), library) !== "python") throw new PlatformError("module_library_invalid",503);
  }
  const requiredCommands = [...new Set([...(input.executorRequirements?.commands ?? []), ...(module.requirements?.commands ?? [])])];
  const executor = suppliedExecutor ?? await prepareRuntimeExecutor({ id: input.runtimeId,
    executableAliases: computerExecutableAliases,
    environment: { ...computerCommandEnvironment, ...(library ? { PYTHONDONTWRITEBYTECODE:"1", PYTHONPATH:library } : {}) },
    commands: requiredCommands,
    nodeModules: input.executorRequirements?.nodeModules,
    python: typeof python === "string" ? python : computerExecutableAliases?.python3 ?? computerCommandEnvironment?.RUNTIME_PYTHON,
    runner: computerCommandRunner,
    sandbox: computerCommandRunner ? computerCommandSandbox : { ...computerCommandSandbox, mode: "required",
      readOnlyRoots: [...(computerCommandSandbox?.readOnlyRoots ?? []), ...(library ? [library] : [])] },
  });
  const executorVerification = await verifyRuntimeExecutor(executor, { workspaceRoot: input.workspaceRoot,
    pythonModules: [...new Set([...(input.executorRequirements?.pythonModules ?? []), ...(module.requirements?.pythonModules ?? [])])],
    nodeModules: input.executorRequirements?.nodeModules,
    commandProbes: requiredCommands.map(command => ({ command, args: runtimeCommandProbeArguments(command) })) });
  const { runs } = assembleAgentInstance(module, contributions, { ...baseRunOptions, skillInvocationBindings, runtimeExecutor: executor, database: input.state, skills,
    timeZone: typeof timeZone === "string" ? timeZone : baseRunOptions.timeZone,
    decisions: { workPolicy, planner: input.planner ?? createDefaultPlanner(), resolver: input.resolver ?? createDefaultResolver() },
    workspaceRoot: input.workspaceRoot, executionRuntimeId: input.runtimeId, artifactArchiveStore: archive,
    ...(input.deployment ? { ownerScopedWorkspace: true,
      decisionHost: {
        capabilityRevision:input.capabilityRevision,
        async authorize(runId, reviewed) {
          const row = (await input.state.records.find("runs", { id: runId }))[0];
          if (!row) throw new PlatformError("run_identity_unavailable", 403);
          const receipt = await ledger.envelopeForRun(runId);
          if (!receipt) throw new PlatformError("run_binding_unavailable", 403);
          await input.authorize!(receipt);
          await input.assertCurrentIntegrations?.();
          if (!reviewed.length) return;
          const current = new Map((await skills.resolveForConversation(row.owner_user_id)).map(skill => [skill.id, skill]));
          for (const skill of reviewed) {
            const refreshed = current.get(skill.id);
            if (!refreshed || refreshed.contentHash !== skill.contentHash || refreshed.package?.packageHash !== skill.packageHash)
              throw new PlatformError("planning_skill_scope_changed", 403);
          }
        },
      },
      toolExecutionPlugins: [{ id: "platform.current-authorization", version: "1", evaluate: async call => {
        const receipt = await ledger.envelopeForRun(call.context.grant.runId);
        if (!receipt) return { decision: "deny", code: "RUN_BINDING_MISSING", reason: "Execution binding unavailable" };
        try { await input.authorize!(receipt); } catch { return { decision: "deny", code: "AGENT_ACCESS_REVOKED", reason: "Current Agent authorization denied" }; }
        // Direct commands use the required kernel sandbox, never module admission.
        const current = await skills.resolveForConversation(call.context.grant.actorUserId);
        const roots = call.context.grant.skillExecutionRoots;
        const active = current.filter(s => roots.some(root => root.skillId === s.id && root.path === s.package?.root &&
          (!root.packageHash || root.packageHash === s.package?.packageHash)));
        if (active.length !== roots.length) return { decision: "deny", code: "AGENT_SKILL_REVOKED", reason: "Current Skill selection or authorization denied" };
        await skills.assertIntegrity(active);
        if (call.tool.name === "load_skill") {
          const input = call.input as { name: string; retainSkills?: readonly string[] };
          if ([input.name, ...(input.retainSkills ?? [])].some(ref => !current.some(skill => skill.id === ref || skill.name === ref))) return { decision: "deny", code: "AGENT_SKILL_REVOKED", reason: "Current Skill selection or authorization denied" };
        }
        if (call.tool.name === "computer_run_command") return { decision: "allow" };
        return contributions.authorizeTool ? await contributions.authorizeTool(call) : { decision: "allow" };
      } }, ...(input.runOptions.toolExecutionPlugins ?? [])],
    } : {}),
  }, { platformTools: input.platformTools, ownsConnection: input.serviceConnectionIds?.length ? id=>input.serviceConnectionIds!.includes(id):undefined });
  cleanup.push(()=>runs.closeRunEvents());
  unavailable = verifyAgentDependencies(module, bound, input.platformTools ?? [], runs.configuredToolCatalog());
  // Managed releases are atomic. Keep their previous active version on a dependency failure.
  if (input.preparedSkills && unavailable.size) throw new PlatformError([...unavailable.values()][0]!,503);
  const history = input.shared?.history ?? createRuntimeHistory({ state: input.state, namespace: input.namespace, content: archive, ...(input.historyConfig ? { config: input.historyConfig } : {}) });
  if (!input.shared) cleanup.push(()=>history.close());
  const historyView = new RuntimeHistoryView(input.state, history.reader, runs, archive);
  const maintenance = input.shared?.maintenance ?? new RuntimeRecordMaintenance({ state: input.state, namespace: input.namespace, archive,
    artifacts: async runId => { const row = (await input.state.records.find("runs", { id: runId }))[0]; return row ? (await input.maintenanceReader?.(runId) ?? runs).processArtifacts(row.owner_user_id, runId) : []; },
    artifactContent: async artifact => { const row = (await input.state.records.find("runs", { id: artifact.runId }))[0]; if (!row) throw new Error("Run unavailable"); return (await (await input.maintenanceReader?.(artifact.runId) ?? runs).readProcessArtifact(row.owner_user_id, artifact.runId, artifact.id)).content; },
  });
  if (!input.shared) cleanup.push(()=>maintenance.close());
  await contributions.startup?.();
  const agentTools = new Set((contributions.tools ?? []).map(tool => tool.name));
  const hostTools = new Set((input.runOptions.tools ?? []).map(tool => tool.name));
  const integrationTools = new Map((input.platformTools ?? []).map(tool => [tool.name, tool.source]));
  const capabilityCatalog = async (): Promise<AgentCapabilityCatalog> => {
    const discovered = skills.discovered();
    return {
      observedAt: Date.now(),
      skills: discovered.map(({ name, description, sourceDirectory }) => ({ name, description, unavailable:unavailable.get(name), origin: skillOrigin(sourceDirectory) })),
      tools: [...runs.configuredToolCatalog().map((tool): AgentCapabilityEntry => ({ ...tool,
        ...(integrationTools.get(tool.name)?.transport === "mcp" && integrationTools.get(tool.name)?.toolName
          ? {mcp:{key:integrationTools.get(tool.name)!.id,toolName:integrationTools.get(tool.name)!.toolName!}} : {}),
        origin: integrationTools.has(tool.name) ? "integration" : agentTools.has(tool.name) ? "agent" : hostTools.has(tool.name) ? "host" : "kernel" })),
        ...(await skills.discoveredActions()).filter(a=>!unavailable.has(a.skillName)).map((action): AgentCapabilityEntry => ({ name: `${action.skillName}/${action.executorId}/${action.actionId}`,
          skillName: action.skillName, description: action.description, availability: "skill",
          origin: skillOrigin(discovered.find(skill => skill.name === action.skillName)!.sourceDirectory) }))],
    };
  };
  await runs.reconcileInterruptedRuns(await ledger.ownedRunIds());
  const host = new RuntimeHostService(new AgentLoopRuntimeRunPort(runs, historyView), input.resourceImporter?.(runs) ?? new HttpResourceImporter(runs, input.attachmentToken, input.attachmentBaseUrl),
    { node: input.node, maxConcurrentRuns: input.maxConcurrentRuns, activeRunCount: () => ledger.activeRunCount() }, ledger,
    input.deployment ? { deployment: input.deployment, serviceConnectionIds:input.serviceConnectionIds, modelKeys: input.modelKeys ?? (() => input.deployment!.modelKeys), authorize: input.authorize! } : undefined);
  if (!input.node && !input.shared) {history.worker?.start(); maintenance.start();}
  const canRetire = async (): Promise<boolean> => {
    if (host.pending || await ledger.hasPendingAdmission()) return false;
    for (const id of await ledger.ownedRunIds()) {
      const run = (await input.state.records.find("runs", { id }))[0];
      if (run?.status === "running" || (await input.state.records.find("human_loop_requests", { run_id: id, status: "open" })).length
        || (await input.state.records.find("run_recovery_states", { run_id: id })).length
        || (await input.state.records.find("run_checkpoints", { run_id: id, consumed_at: null })).length) return false;
    }
    return true;
  };
  return { runs, skills, ledger, archive, history, historyView, maintenance, host, skillSync, canRetire, capabilityCatalog, executorVerification,
    skillCatalog: agentSkillCatalog(skills.discovered()).map((skill):AgentSkillSummary => {
      const prepared = input.preparedSkills?.find(s => s.name === skill.name);
      const {origin,packageHash}=bound.find(b=>b.name===skill.name)!;
      return { ...skill, packageHash, ...(prepared ? {versionId:prepared.versionId} : {origin}) };
    }),
    /** Stop admissions first while retaining the original control endpoint until all recovery/HIL is settled. */
    drain: () => host.drain(),
    close: async () => { host.drain(); if (!await canRetire()) throw new PlatformError("runtime_not_drained"); await runs.closeRunEvents(); if (!input.node && !input.shared) {await maintenance.close(); await history.close();} await contributions.close?.(); },
  };
  } catch (error) {
    for (const close of cleanup.reverse()) {
      try { await close(); } catch { /* retain the original startup failure */ }
    }
    throw error;
  }
}
