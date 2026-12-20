import type { ModelAdapter, ModelInvocation } from "@zhujun/agentloop";
export const model: ModelAdapter = {
  limits: { contextWindowTokens: 128000, maxOutputTokens: 8192 },
  async complete(input: ModelInvocation) {
    if (input.tools.some(tool => tool.name === "resolve_conversation_turn")) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "intent", name: "resolve_conversation_turn", arguments: {
      mode: "reply", relation: "new_goal", inputMode: "none", effectiveGoal: "Reply with a greeting.",
      taskIntent: { deliverables: [] },
      evidenceStrategy: "none", sourceBinding: { mode: "none", visibleDirectoryIds: [] }, userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
    } }] };
    const assessment = input.tools.find(tool => tool.name === "submit_assessment");
    if (assessment) {
      const count = (assessment.inputSchema as any).properties.criteria.minItems ?? 1;
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "assessment", name: "submit_assessment", arguments: {
        criteria: Array.from({ length: count }, () => ({ satisfied: true, rationale: "Greeting is present",
          contractCheck: { status: "valid", rationale: "The result addresses the requested greeting." } })),
        feedback: "", repairPrerequisite: "existing_evidence",
      } }] };
    }
    return { content: "Synthetic greeting.", finishReason: "stop", toolCalls: [] };
  },
};

