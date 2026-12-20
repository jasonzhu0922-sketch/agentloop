import { appendDynamicPromptSection, type ModelAdapter, type ModelInvocation, type RuntimeTool } from "@zhujun/agentloop";
import { PlatformError } from "./contracts.ts";
import type { AgentContributions, AgentPlanningKnowledge } from "./agent-module.ts";

/** Validate JS modules as well as TS consumers; never spread arbitrary RunService options. */
export function assertAgentContributions(value: AgentContributions, expectedAgentId?: string): void {
  const allowed = new Set(["skillOptions", "skillSelection", "planningKnowledge", "tools", "domainContext", "runOptions", "authorizeTool", "startup", "close"]);
  const runAllowed = new Set(["skillActionContinuation", "systemPrompt", "computerExecutableAliases", "computerCommandEnvironment", "computerCommandSandbox", "timeZone"]);
  const skillAllowed = new Set(["skillDirectory", "skillDirectories", "skillPackageRoots", "skillPackageDeclarations"]);
  if (!value || Object.keys(value).some(key => !allowed.has(key)) || Object.keys(value.runOptions ?? {}).some(key => !runAllowed.has(key))
    || Object.keys(value.skillOptions ?? {}).some(key => !skillAllowed.has(key))) {
    throw new PlatformError("unsupported_agent_contribution", 400);
  }
  if (value.runOptions?.skillActionContinuation !== undefined && typeof value.runOptions.skillActionContinuation !== "function")
    throw new PlatformError("invalid_skill_action_continuation", 400);
  if (value.skillSelection !== undefined && (!Array.isArray(value.skillSelection)
    || value.skillSelection.some(item => !item || typeof item.name !== "string" || !item.name || !["agent", "kernel", "host"].includes(item.origin)))) throw new PlatformError("invalid_agent_skill_selection", 400);
  if (value.planningKnowledge && (typeof value.planningKnowledge.name !== "string" || !value.planningKnowledge.name || typeof value.planningKnowledge.forSkills !== "function"
    || value.planningKnowledge.resolverGuidance !== undefined && typeof value.planningKnowledge.resolverGuidance !== "string")) throw new PlatformError("invalid_agent_planning_knowledge", 400);
  if (value.domainContext !== undefined) {
    const domain = value.domainContext;
    if (!domain || Object.keys(domain).some(key => !["mode", "provider"].includes(key))
      || !["off", "focused"].includes(domain.mode)
      || domain.mode === "focused" && (!domain.provider || typeof domain.provider.project !== "function"
        || typeof domain.provider.extensionId !== "string" || !domain.provider.extensionId)
      || domain.provider !== undefined && domain.provider.extensionId !== expectedAgentId) {
      throw new PlatformError("invalid_agent_domain_context", 400);
    }
  }
  if (value.runOptions?.computerCommandSandbox?.mode !== undefined && value.runOptions.computerCommandSandbox.mode !== "required") throw new PlatformError("agent_sandbox_required", 400);
}

export function mergeAgentTools(...sources: readonly (readonly RuntimeTool<unknown>[] | undefined)[]): RuntimeTool<unknown>[] {
  const tools = sources.flatMap(items => items ?? []), names = new Set<string>();
  for (const tool of tools) {
    if (names.has(tool.name)) throw new PlatformError("duplicate_agent_tool", 400);
    names.add(tool.name);
  }
  return tools;
}

/** Host-owned encoding of declared knowledge; modules never receive the model. */
export function agentKnowledgeInvocation(invocation: ModelInvocation, knowledge?: AgentPlanningKnowledge): ModelInvocation {
  if (!knowledge?.resolverGuidance || invocation.phase !== "planning" || invocation.plannerRequest === true) return invocation;
  const next = appendDynamicPromptSection(invocation.systemPrompt, invocation.systemPromptSections, `${knowledge.name}.planning-guidance`, knowledge.resolverGuidance);
  return { ...invocation, systemPrompt: next.content, ...(next.promptSections ? { systemPromptSections: next.promptSections } : {}) };
}
export function withAgentPlanningKnowledge(model: ModelAdapter, knowledge?: AgentPlanningKnowledge): ModelAdapter {
  if (!knowledge?.resolverGuidance) return model;
  const invocation = (input: ModelInvocation) => agentKnowledgeInvocation(input, knowledge);
  return { ...model, complete: (input, signal) => model.complete(invocation(input), signal),
    ...(model.estimateInputTokens ? { estimateInputTokens: input => model.estimateInputTokens!(invocation(input)) } : {}),
    ...(model.requestLogContext ? { requestLogContext: (input, stream) => model.requestLogContext!(invocation(input), stream) } : {}),
    ...(model.streamComplete ? { streamComplete: (input, sink, signal) => model.streamComplete!(invocation(input), sink, signal) } : {}),
  };
}
