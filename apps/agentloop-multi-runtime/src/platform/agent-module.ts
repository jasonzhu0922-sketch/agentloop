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
  readonly moduleConfig?: Readonly<Record<string, unknown>>;
  /** Resolves trusted identity on each use; modules must not cache permissions or credentials. */
  accessForActor(actor: string): Promise<{ subject: RuntimeDispatchEnvelope["subject"]; skillNames: readonly string[] }>;
  subjectForActor(actor: string): Promise<RuntimeDispatchEnvelope["subject"]>;
}
export interface AgentContributions {
  readonly skillOptions?: SkillOptions;
  wrapModel?(model: import("@zhujun/agentloop").ModelAdapter): import("@zhujun/agentloop").ModelAdapter;
  readonly runOptions?: Partial<Pick<RunOptions, "systemPrompt" | "plannerFactory" | "planningExtensions" | "tools" | "toolExecutionPlugins" | "computerExecutableAliases" | "computerCommandEnvironment" | "computerCommandSandbox" | "modelFactory" | "runToolProvider" | "runtimeCapabilitySnapshotProvider" | "timeZone">>;
  /** Per-user filtering is used during discovery AND re-evaluated by the planner. */
  selectSkills?(subject: RuntimeDispatchEnvelope["subject"], skills: readonly PrivateSkill[], actor: string): Promise<readonly PrivateSkill[]>;
  /** Called immediately before every Tool side effect, in addition to domain plugins. */
  authorizeTool?: ToolExecutionPlugin["evaluate"];
  startup?(context: { skills: SkillService; runs: RunService }): Promise<void>;
  close?(): Promise<void>;
}
export const generalAgentModule: AgentModule = {
  manifest: { schema: "agentloop.agentManifest/v1", agentId: "general-agent", displayName: "通用助手", description: "AgentLoop 通用助手", capabilities: [] },
  prepare(context) {
    if (!context?.deployment) return {};
    return {
      selectSkills: async (_subject, skills, actor) => {
        const access = await context.accessForActor(actor);
        return skills.filter(skill => access.skillNames.includes("*") || access.skillNames.includes(skill.name));
      },
      authorizeTool: async call => {
        const access = await context.accessForActor(call.context.grant.actorUserId);
        const allowed = (name: string) => access.skillNames.includes("*") || access.skillNames.includes(name);
        if (call.context.grant.skillExecutionRoots.some(skill => !allowed(skill.name))) return { decision: "deny", code: "GENERAL_SKILL_REVOKED", reason: "Current Skill authorization denied" };
        if (call.tool.name === "computer_run_command") {
          const action = (call.input as { skillActionBinding?: { skillId: string; packageHash: string; executorId: string; actionId: string } })?.skillActionBinding;
          const installed = action && call.context.grant.workflowEvidenceBindings?.find(skill => skill.skillId === action.skillId && skill.packageHash === action.packageHash && skill.executorId === action.executorId && skill.actionId === action.actionId);
          if (!installed || !allowed(installed.skillName)) return { decision: "deny", code: "DECLARED_ACTION_REQUIRED", reason: "Use an authorized package-declared action" };
        }
        return { decision: "allow" };
      },
    };
  },
};
