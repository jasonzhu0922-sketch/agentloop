import assert from "node:assert/strict";
import { conversationDecisionArguments } from "../../../agentloop/tests/fixtures/conversation-decision.ts";
import type { ModelAdapter, ModelInvocation } from "@zhujun/agentloop";
import type { LocalModelProviderPort } from "@zhujun/agentloop-local-runtime";

/** Exercises the real Kernel with deterministic model responses, never a provider/network. */
export function greetingModel(onInvocation: (input: ModelInvocation) => void = () => {}): ModelAdapter {
  return {
    limits: { contextWindowTokens: 128_000, maxOutputTokens: 8192 },
    async complete(input) {
      onInvocation(input);
      const intentControl = input.tools.find(tool => tool.name === "submit_first_decision" || tool.name === "resolve_conversation_turn");
      if (intentControl) return {
        content: "", finishReason: "tool_calls", toolCalls: [{ id: "intent", name: intentControl.name, arguments: conversationDecisionArguments(input, {
          mode: "reply", relation: "new_goal", inputs: [], effectiveGoal: "Greet the user.",
          taskIntent: { fileRequests: [], operation: "answer" },
          evidenceStrategy: "none", userConstraints: [],
          memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
        }) }],
      };
      if (input.tools.some(tool => tool.name === "submit_review")) {
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "review", name: "submit_review", arguments: { findings: [] } }] };
      }
      return { content: "你好，本机 Runtime 已完成这次回复。", finishReason: "stop", toolCalls: [] };
    },
  };
}

export function modelPort(model = greetingModel()): LocalModelProviderPort {
  return { modelKeys: () => ["test"], create(key) { assert.equal(key, "test"); return model; } };
}
