import type { RunService, SkillService, PrivateSkill, PlanningExtensionContext, RuntimeTool, ToolExecutionPlugin,
  DomainContextMode, DomainContextProvider } from "@zhujun/agentloop";
import { RunService as KernelRuns, type SkillDeclaration } from "@zhujun/agentloop";
export interface AgentManifest {
  readonly schema: "agentloop.agentManifest/v1";
  readonly agentId: string;
  readonly displayName: string;
  readonly description: string;
  readonly capabilities: readonly string[];
}
export interface AgentExecutionScope {
  readonly agentId: string;
  readonly releaseId: string;
  readonly storageDomainId: string;
}
export interface AgentExecutionBinding extends AgentExecutionScope {
  readonly runtimeId: string;
  readonly protocolVersion: 2;
}
export class AgentContractError extends Error {
  readonly code: string;
  readonly statusCode: number;
  constructor(code: string, statusCode = 409) { super(code); this.code = code; this.statusCode = statusCode; }
}
export interface PreparedAgentSkill { versionId: string; skillId: string; name: string; packageHash: string; packageRoot: string; declaration: SkillDeclaration; origin: "kernel" | "agent" | "host" }

export type RunOptions = ConstructorParameters<typeof RunService>[0];
export type SkillOptions = ConstructorParameters<typeof SkillService>[1];
export type AgentSkillOptions = Pick<NonNullable<SkillOptions>, "skillDirectory" | "skillDirectories" | "skillPackageRoots" | "skillPackageDeclarations">;
/** A module owns domain behavior; never an HTTP server, account system or another execution kernel. */
export interface AgentModule {
  readonly manifest: AgentManifest;
  readonly requirements?: import("./executor.js").AgentExecutorRequirements & { readonly pythonLibrary?: "python"; readonly mcpServers?: readonly string[];
    readonly mcpOperations?: import("@zhujun/agentloop").SkillRequirements["mcpOperations"]; readonly requiredToolCapabilities?: readonly string[] };
  prepare(context: AgentModuleContext): Promise<AgentContributions> | AgentContributions;
}
export interface AgentModuleContext {
  readonly preparedSkills?: readonly PreparedAgentSkill[];
  readonly moduleConfig?: Readonly<Record<string, unknown>>;
}
/** Trusted deployment adapter. Only the loader receives credentials. The host verifies
 * each Run and supplies durable ownership fields, never a synthetic cloud dispatch. */
export type AgentMcpAdapter = (input: {
  module: AgentModule;
  state: import("@zhujun/agentloop").RuntimePersistence;
  runtimeId: string;
  servers: readonly {
    key: string;
    stamp: string;
    secure: boolean;
    timeoutMs?: number;
    operationCapabilities?: import("@zhujun/agentloop").McpServerRegistration["operationCapabilities"];
  }[];
  authorize(runId:string, actor:string, key:string, stamp:string):Promise<readonly string[]>;
}) => {
  headers(key:string, context:import("@zhujun/agentloop").ToolExecutionContext): Record<string,string> | undefined;
  bind(tools:readonly RuntimeTool[]): {module: AgentModule; tools:readonly RuntimeTool[]};
} | undefined;

/** Knowledge projection only: no model, Planner, Run identity or persistence access. */
export interface AgentPlanningKnowledge {
  readonly name: string;
  forSkills?(skills: readonly PrivateSkill[]): PlanningExtensionContext;
  readonly resolverGuidance?: string;
}
export interface AgentSkillSelection {
  readonly name: string;
  readonly origin: "agent" | "kernel" | "host";
  readonly invocationMode?: "named-actions";
}
export interface AgentContributions {
  readonly skillOptions?: AgentSkillOptions;
  readonly skillSelection?: readonly AgentSkillSelection[];
  readonly planningKnowledge?: AgentPlanningKnowledge;
  readonly runToolProvider?: NonNullable<RunOptions["runToolProvider"]>;
  readonly modelToolFilter?: NonNullable<RunOptions["modelToolFilter"]>;
  readonly tools?: readonly RuntimeTool<unknown>[];
  /** One Agent's own state writer/projector; never shared across Agent runtimes. */
  readonly domainContext?: { readonly mode: DomainContextMode; readonly provider?: DomainContextProvider };
  readonly runOptions?: Partial<Pick<RunOptions, "skillActionContinuation" | "systemPrompt" | "checkArtifact">>;
  /** Domain restrictions for non-command tools only. Commands use the kernel sandbox. */
  authorizeTool?: ToolExecutionPlugin["evaluate"];
  startup?(): Promise<void>;
  close?(): Promise<void>;
}
export const generalAgentModule: AgentModule = {
  manifest: { schema: "agentloop.agentManifest/v1", agentId: "general-agent", displayName: "通用助手", description: "AgentLoop 通用助手", capabilities: [] },
  prepare: ({preparedSkills,moduleConfig}) => ({
    skillSelection: preparedSkills?.map(({name,origin})=>({name,origin})) ??
      (moduleConfig?.kernelSkillNames as string[] ?? []).map(name=>({name,origin:"kernel" as const})),
  }),
};

/** Validate JS modules as well as TS consumers; never spread arbitrary RunService options. */
export function assertAgentContributions(value: AgentContributions, expectedAgentId?: string): void {
  const allowed = new Set(["skillOptions", "skillSelection", "planningKnowledge", "tools", "runToolProvider", "modelToolFilter", "domainContext", "runOptions", "authorizeTool", "startup", "close"]);
  const runAllowed = new Set(["skillActionContinuation", "systemPrompt", "checkArtifact"]);
  if (value?.runOptions?.checkArtifact !== undefined && typeof value.runOptions.checkArtifact !== "function")
    throw new AgentContractError("invalid_artifact_check", 400);
  const skillAllowed = new Set(["skillDirectory", "skillDirectories", "skillPackageRoots", "skillPackageDeclarations"]);
  if (!value || Object.keys(value).some(key => !allowed.has(key)) || Object.keys(value.runOptions ?? {}).some(key => !runAllowed.has(key))
    || Object.keys(value.skillOptions ?? {}).some(key => !skillAllowed.has(key))) {
    throw new AgentContractError("unsupported_agent_contribution", 400);
  }
  if (value.runOptions?.skillActionContinuation !== undefined && typeof value.runOptions.skillActionContinuation !== "function")
    throw new AgentContractError("invalid_skill_action_continuation", 400);
  if (value.skillSelection !== undefined && (!Array.isArray(value.skillSelection)
    || value.skillSelection.some(item => !item || typeof item.name !== "string" || !item.name || !["agent", "kernel", "host"].includes(item.origin)
      || item.invocationMode !== undefined && item.invocationMode !== "named-actions"))) throw new AgentContractError("invalid_agent_skill_selection", 400);
  if (value.planningKnowledge && (typeof value.planningKnowledge.name !== "string" || !value.planningKnowledge.name || (value.planningKnowledge.forSkills !== undefined && typeof value.planningKnowledge.forSkills !== "function")
    || (!value.planningKnowledge.forSkills && !value.planningKnowledge.resolverGuidance)
    || value.planningKnowledge.resolverGuidance !== undefined && typeof value.planningKnowledge.resolverGuidance !== "string")) throw new AgentContractError("invalid_agent_planning_knowledge", 400);
  if (value.domainContext !== undefined) {
    const domain = value.domainContext;
    if (!domain || Object.keys(domain).some(key => !["mode", "provider"].includes(key))
      || !["off", "focused"].includes(domain.mode)
      || domain.mode === "focused" && (!domain.provider || typeof domain.provider.project !== "function"
        || typeof domain.provider.extensionId !== "string" || !domain.provider.extensionId)
      || domain.provider !== undefined && domain.provider.extensionId !== expectedAgentId) {
      throw new AgentContractError("invalid_agent_domain_context", 400);
    }
  }
  if (value.runToolProvider && typeof value.runToolProvider.resolve !== "function"
    || value.modelToolFilter && typeof value.modelToolFilter !== "function" && typeof value.modelToolFilter.select !== "function")
    throw new AgentContractError("invalid_agent_provider",400);
}

export function mergeAgentTools(...sources: readonly (readonly RuntimeTool<unknown>[] | undefined)[]): RuntimeTool<unknown>[] {
  const tools = sources.flatMap(items => items ?? []), names = new Set<string>();
  for (const tool of tools) {
    if (names.has(tool.name)) throw new AgentContractError("duplicate_agent_tool", 400);
    names.add(tool.name);
  }
  return tools;
}

/** Project only declared Resolver knowledge. Skill knowledge stays with planning. */
export function resolverKnowledge(knowledge?: AgentPlanningKnowledge) {
  return knowledge?.resolverGuidance ? { source: knowledge.name, content: knowledge.resolverGuidance } : undefined;
}

/** Only names and descriptions cross the Host boundary; no paths, bodies or credentials. */
export function agentSkillCatalog(skills: readonly { name: string; description: string }[]) {
  if (new Set(skills.map(skill => skill.name)).size !== skills.length) throw new AgentContractError("duplicate_agent_skill", 400);
  return skills.map(({ name, description }) => ({ name, description })).sort((a, b) => a.name.localeCompare(b.name, "en"));
}

export function bindingKey(binding: AgentExecutionBinding): string {
  const fields = [binding.runtimeId, binding.agentId, binding.releaseId, binding.storageDomainId];
  if (binding.protocolVersion !== 2 || fields.some(value => typeof value !== "string" || !value.trim()))
    throw new AgentContractError("invalid_execution_binding", 400);
  return JSON.stringify(fields);
}

type Provider = NonNullable<RunOptions["runToolProvider"]>;
export function partitionProviders(sources: readonly { owns(connection: string): boolean; provider: Provider }[]): Provider {
  return { async resolve(input) {
    const groups = sources.map(() => [] as string[]);
    for (const id of new Set(input.connectionIds)) {
      const indices = sources.flatMap((source, index) => source.owns(id) ? [index] : []);
      if (indices.length !== 1) throw new AgentContractError("connection_source_conflict",403);
      groups[indices[0]].push(id);
    }
    const tools = [];
    for (const [i, ids] of groups.entries()) if (ids.length)
      tools.push(await sources[i].provider.resolve({ ...input, connectionIds: ids }));
    return mergeAgentTools(...tools);
  }};
}

/** Host options stay private. No module sees the persistence, executor or decision factories. */
export function assembleAgentInstance(module: AgentModule, contribution: AgentContributions, host: RunOptions,
  options: { platformTools?: RunOptions["tools"]; ownsConnection?: (id: string) => boolean } = {}) {
  assertAgentContributions(contribution, module.manifest.agentId);
  if (!host.runtimeExecutor || host.runtimeExecutor.id !== host.executionRuntimeId || host.runtimeExecutor.backend.kind === "native")
    throw new AgentContractError("verified_executor_required",503);
  const { domainContext, planningKnowledge, runOptions, modelToolFilter, runToolProvider } = contribution;
  if (host.checkArtifact && runOptions?.checkArtifact) throw new AgentContractError("artifact_check_owner_conflict");
  if (host.modelToolFilter && modelToolFilter) throw new AgentContractError("filter_owner_conflict");
  if (host.runToolProvider && runToolProvider && !options.ownsConnection) throw new AgentContractError("connection_owner_required");
  const provider = host.runToolProvider && runToolProvider
    ? partitionProviders([{owns: id => !options.ownsConnection!(id), provider: host.runToolProvider},
      {owns: options.ownsConnection!, provider: runToolProvider}])
    : runToolProvider ?? host.runToolProvider;
  const runs = new KernelRuns({ ...host,
    systemPrompt: runOptions?.systemPrompt ?? host.systemPrompt,
    checkArtifact: runOptions?.checkArtifact ?? host.checkArtifact,
    skillActionContinuation: runOptions?.skillActionContinuation ?? host.skillActionContinuation,
    tools: mergeAgentTools(host.tools, contribution.tools, options.platformTools),
    runToolProvider: provider, modelToolFilter: modelToolFilter ?? host.modelToolFilter,
    domainContextMode: domainContext?.mode ?? host.domainContextMode,
    domainContextProvider: domainContext?.provider ?? host.domainContextProvider,
    decisions: { ...host.decisions, resolverKnowledge: resolverKnowledge(planningKnowledge) ?? host.decisions.resolverKnowledge },
    ...(planningKnowledge?.forSkills && host.decisionHost ? {decisionHost: { ...host.decisionHost,
      planningKnowledge: planningKnowledge.forSkills.bind(planningKnowledge) }} : {}),
  });
  return { runs, skills: host.skills };
}

export * from "./capability-scope.js";
export * from "./executor.js";
export * from "./knowledge.js";
export { canonicalJson, materializeExternalModule, verifyExternalModule } from "./module-package.js";
