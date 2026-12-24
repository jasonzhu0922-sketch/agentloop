import type { ModelAdapter, ModelInvocation } from "@zhujun/agentloop";
export const model: ModelAdapter = {
  limits: { contextWindowTokens: 128000, maxOutputTokens: 8192 },
  async complete(input: ModelInvocation) {
    const intentControl = input.tools.find(tool => tool.name === "submit_first_decision" || tool.name === "resolve_conversation_turn");
    if (intentControl?.name === "submit_first_decision") return { content: "", finishReason: "tool_calls", toolCalls: [{
      id: "intent", name: intentControl.name, arguments: { output: "Synthetic greeting." },
    }] };
    if (intentControl) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "intent", name: intentControl.name, arguments: {
      mode: "reply", relation: "new_goal", inputs: [], effectiveGoal: "Reply with a greeting.",
      taskIntent: { fileRequests: [] },
      evidenceStrategy: "none", userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
    } }] };
    if (input.tools.some(tool => tool.name === "submit_review")) {
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "review", name: "submit_review", arguments: { findings: [] } }] };
    }
    return { content: "Synthetic greeting.", finishReason: "stop", toolCalls: [] };
  },
};

