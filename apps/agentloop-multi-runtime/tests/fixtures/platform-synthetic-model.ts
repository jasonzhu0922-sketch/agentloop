import type { ModelAdapter, ModelInvocation } from "@zhujun/agentloop";
export const model: ModelAdapter = {
  limits: { contextWindowTokens: 128000, maxOutputTokens: 8192 },
  async complete(input: ModelInvocation) {
    if (input.tools.some(tool => tool.name === "resolve_conversation_turn")) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "intent", name: "resolve_conversation_turn", arguments: {
      mode: "reply", relation: "new_goal", inputMode: "none", effectiveGoal: "Reply with a greeting.",
      taskIntent: { schema: "agentloop.conversationTaskIntent/v1", operation: "answer", requiresExecution: false, deliverables: [{ targetId: "greeting", purpose: "Reply with a greeting.", expectedArtifactCount: 1, action: "none", kind: "none", surface: "conversation" }] },
      evidenceStrategy: "none", sourceBinding: { mode: "none", visibleDirectoryIds: [] }, userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
    } }] };
    const assessment = input.tools.find(tool => tool.name === "submit_assessment");
    if (assessment) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "assessment", name: "submit_assessment", arguments: {
      criteria: (assessment.inputSchema as any).properties.criteria.items.properties.criterionId.enum.map((criterionId: string) => ({ criterionId, satisfied: true, rationale: "Greeting is present", evidenceRefs: ["candidateOutput"], contractCheck: { status: "valid", rationale: "Greeting requires no artifact" } })), skills: [], feedback: "", failedBoundary: null,
    } }] };
    return { content: "Synthetic greeting.", finishReason: "stop", toolCalls: [] };
  },
};

