import assert from "node:assert/strict";
import type { ModelAdapter, ModelInvocation } from "@zhujun/agentloop";
import type { LocalModelProviderPort } from "@zhujun/agentloop-local-runtime";

/** Exercises the real Kernel with deterministic model responses, never a provider/network. */
export function greetingModel(onInvocation: (input: ModelInvocation) => void = () => {}): ModelAdapter {
  return {
    limits: { contextWindowTokens: 128_000, maxOutputTokens: 8192 },
    async complete(input) {
      onInvocation(input);
      if (input.tools.some(tool => tool.name === "resolve_conversation_turn")) return {
        content: "", finishReason: "tool_calls", toolCalls: [{ id: "intent", name: "resolve_conversation_turn", arguments: {
          mode: "reply", relation: "new_goal", inputMode: "none", effectiveGoal: "Greet the user.",
          taskIntent: { deliverables: [], operation: "answer" },
          evidenceStrategy: "none", sourceBinding: { mode: "none", visibleDirectoryIds: [] }, userConstraints: [],
          memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
        } }],
      };
      const assessment = input.tools.find(tool => tool.name === "submit_assessment");
      if (assessment) {
        const schema = assessment.inputSchema as { properties: { criteria: { minItems: number } } };
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "assessment", name: "submit_assessment", arguments: {
          criteria: Array.from({ length: schema.properties.criteria.minItems }, () => ({
            satisfied: true, rationale: "The greeting is present.",
            contractCheck: { status: "valid", rationale: "A conversation greeting needs no artifact." },
          })), feedback: "", repairPrerequisite: "existing_evidence",
        } }] };
      }
      return { content: "你好，本机 Runtime 已完成这次回复。", finishReason: "stop", toolCalls: [] };
    },
  };
}

export function modelPort(model = greetingModel()): LocalModelProviderPort {
  return { modelKeys: () => ["test"], create(key) { assert.equal(key, "test"); return model; } };
}
