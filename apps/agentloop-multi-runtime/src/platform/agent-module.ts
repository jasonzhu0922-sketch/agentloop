import type { RunService, SkillService, PrivateSkill, PlanningExtensionContext, RuntimeTool, ToolExecutionPlugin,
  DomainContextMode, DomainContextProvider } from "@zhujun/agentloop";
import type { AgentExecutionBinding, AgentManifest, AgentRelease } from "./contracts.ts";

export type RunOptions = ConstructorParameters<typeof RunService>[0];
export type SkillOptions = ConstructorParameters<typeof SkillService>[1];
export type AgentSkillOptions = Pick<NonNullable<SkillOptions>, "skillDirectory" | "skillDirectories" | "skillPackageRoots" | "skillPackageDeclarations">;
/** A module owns domain behavior; never an HTTP server, account system or another execution kernel. */
export interface AgentModule {
  readonly manifest: AgentManifest;
  readonly requirements?: { readonly commands?: readonly string[]; readonly pythonModules?: readonly string[]; readonly python?: string };
  prepare(context: AgentModuleContext): Promise<AgentContributions> | AgentContributions;
}
export interface ImageGeneration {
  enabled(): boolean;
  request(runId: string, actorUserId: string, prompt: string, signal: AbortSignal): Promise<{ response: Response; model: string }>;
}
export interface AgentModuleContext {
  readonly imageGeneration?: ImageGeneration;
  readonly deployment: AgentExecutionBinding;
  readonly release: AgentRelease;
  readonly workspaceRoot: string;
  readonly preparedSkills?: readonly import("./skills/contracts.ts").PreparedAgentSkill[];
  readonly moduleConfig?: Readonly<Record<string, unknown>>;
}
/** Knowledge projection only: no model, Planner, Run identity or persistence access. */
export interface AgentPlanningKnowledge {
  readonly name: string;
  forSkills(skills: readonly PrivateSkill[]): PlanningExtensionContext;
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
  readonly tools?: readonly RuntimeTool<unknown>[];
  /** One Agent's own state writer/projector; never shared across Agent runtimes. */
  readonly domainContext?: { readonly mode: DomainContextMode; readonly provider?: DomainContextProvider };
  readonly runOptions?: Partial<Pick<RunOptions, "skillActionContinuation" | "systemPrompt" | "computerExecutableAliases" | "computerCommandEnvironment" | "computerCommandSandbox" | "timeZone">>;
  /** Domain restrictions for non-command tools only. Commands use the kernel sandbox. */
  authorizeTool?: ToolExecutionPlugin["evaluate"];
  startup?(): Promise<void>;
  close?(): Promise<void>;
}
export const generalAgentModule: AgentModule = {
  manifest: { schema: "agentloop.agentManifest/v1", agentId: "general-agent", displayName: "通用助手", description: "AgentLoop 通用助手", capabilities: [] },
  prepare: () => ({}),
};
