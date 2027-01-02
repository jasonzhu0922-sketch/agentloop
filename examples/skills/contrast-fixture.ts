import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import type { ModelAdapter, ModelResponse } from "@zhujun/agentloop";
import { packSkill } from "../../scripts/pack-skill.ts";
import { conversationDecisionArguments } from "../../packages/agentloop/tests/fixtures/conversation-decision.ts";

// Only the model is scripted. Both hosts import a real ZIP and execute its action.
export async function contrastFixture() {
  const pkg = await packSkill(fileURLToPath(new URL("./color-contrast/", import.meta.url)));
  const input = "核对 #777777 文字和 #FFFFFF 背景的对比度。";
  let turn = 0, invoked = false;
  const call = (name: string, args: unknown): ModelResponse => ({
    content: "", finishReason: "tool_calls", toolCalls: [{ id: "call-" + ++turn, name, arguments: args }],
  });
  const model: ModelAdapter = {
    limits: { contextWindowTokens: 128000, maxOutputTokens: 8192 },
    async complete(request) {
      const has = (name: string) => request.tools.some(t => t.name === name);
      if (has("submit_first_decision")) return call("submit_first_decision", conversationDecisionArguments(request, {
        mode: "execute", taskIntent: { fileRequests: [] }, evidenceStrategy: "none",
        skillIds: ["discovered:color-contrast"], capabilityIds: ["skill_operation:discovered%3Acolor-contrast:contrast:measure"],
        userConstraints: [], memoryIntents: [], requiredCapabilityReferences: [],
      }));
      if (has("submit_review")) return call("submit_review", { findings: [] });
      if (!invoked) {
        const tool = request.tools.find(t => t.name.startsWith("skill_") && JSON.stringify(t.inputSchema).includes("foreground"));
        assert.ok(tool, request.tools.map(t => t.name).join(", "));
        invoked = true;
        return call(tool.name, { foreground: "#777777", background: "#FFFFFF" });
      }
      assert.match(JSON.stringify(request.messages), /4\.4781/);
      const output = "对比度 4.4781:1，普通文字未达到 AA，大字达到 AA。";
      if (has("submit_step_candidate")) return call("submit_step_candidate", { output });
      return { content: output, finishReason: "stop", toolCalls: [] };
    },
  };
  function verify(status: string, events: readonly { type: string; data: Record<string, unknown> }[]) {
    assert.equal(status, "completed", JSON.stringify(events.filter(e => /failed|rejected/.test(e.type))
      .map(e => [e.type, e.data.code, String(e.data.message ?? e.data.reason ?? e.data.error).slice(0, 250)])));
    assert.ok(events.some(e => e.type === "skill.activated"));
    const receipts = events.filter(e => e.type === "tool.completed" && !e.data.isError && String(e.data.result).includes("4.4781"));
    assert.equal(receipts.length, 1);
    const { stdout } = JSON.parse(String(receipts[0].data.result));
    assert.deepEqual(JSON.parse(stdout), { ratio: 4.4781, normalAA: false, largeAA: true });
  }
  return { pkg, input, model, verify };
}
