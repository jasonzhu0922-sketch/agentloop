import type { RunService, SkillService, PrivateSkill, ToolExecutionPlugin, RuntimePersistence } from "@zhujun/agentloop";
import type { AgentExecutionBinding, AgentManifest, AgentRelease } from "./contracts.ts";
import type { RuntimeDispatchEnvelope } from "../shared/contracts.ts";

export type RunOptions = ConstructorParameters<typeof RunService>[0];
export type SkillOptions = ConstructorParameters<typeof SkillService>[1];
/** A module owns domain behavior; never an HTTP server, account system or another execution kernel. */
export interface AgentModule {
  readonly manifest: AgentManifest;
  readonly requirements?: { readonly commands?: readonly string[]; readonly pythonModules?: readonly string[]; readonly python?: string };
  prepare(context: AgentModuleContext): Promise<AgentContributions> | AgentContributions;
}
export interface AgentModuleContext {
  readonly deployment: AgentExecutionBinding;
  readonly release: AgentRelease;
  readonly state: RuntimePersistence;
  readonly workspaceRoot: string;
  /** Resolves trusted identity on each use; modules must not cache permissions or credentials. */
  subjectForActor(actor: string): Promise<RuntimeDispatchEnvelope["subject"]>;
}
export interface AgentContributions {
  readonly skillOptions?: SkillOptions;
  readonly runOptions?: Partial<Pick<RunOptions, "systemPrompt" | "plannerFactory" | "planningExtensions" | "tools" | "toolExecutionPlugins" | "computerExecutableAliases" | "computerCommandEnvironment" | "computerCommandSandbox" | "modelFactory" | "runToolProvider" | "runtimeCapabilitySnapshotProvider">>;
  /** Per-user filtering is used during discovery AND re-evaluated by the planner. */
  selectSkills?(subject: RuntimeDispatchEnvelope["subject"], skills: readonly PrivateSkill[]): Promise<readonly PrivateSkill[]>;
  /** Called immediately before every Tool side effect, in addition to domain plugins. */
  authorizeTool?: ToolExecutionPlugin["evaluate"];
  startup?(): Promise<void>;
  close?(): Promise<void>;
}
export const generalAgentModule: AgentModule = {
  manifest: { schema: "agentloop.agentManifest/v1", agentId: "general-agent", displayName: "通用助手", description: "AgentLoop 通用助手", capabilities: [] },
  prepare: () => ({}),
};
