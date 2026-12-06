import assert from "node:assert/strict";
import test from "node:test";
import { runAgentLoop } from "../src/runtime/agent-loop.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { buildDynamicSystemPromptRepresentation } from "../src/runtime/dynamic-prompt.ts";
import { INTERNAL_INFORMATION_POLICY, INTERNAL_INFORMATION_SECTION, withInternalInformationPolicy } from "../src/runtime/internal-information-policy.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import { assertModelPromptSections, renderPromptBlocks } from "../src/runtime/prompt-sections.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";
import type { ModelInvocation } from "../src/runtime/contracts.ts";

test("all phase builders carry one stable kernel disclosure policy, including custom host instructions", () => {
  for (const phase of ["planning", "execution", "assessment", "compaction"] as const) {
    const prompt = buildDynamicSystemPromptRepresentation({ phase, baseInstructions: ["Custom host contract"], contractLines: [] });
    const input = { systemPrompt: prompt.content, systemPromptSections: prompt.promptSections };
    assert.equal(withInternalInformationPolicy(input), input, "nested execution must not duplicate the policy");
    assert.equal(prompt.promptSections.sections.filter(section => section.key === INTERNAL_INFORMATION_SECTION).length, 1);
    assert.equal(prompt.promptSections.sections[0].stability, "stable");
  }
  const custom = withInternalInformationPolicy({ systemPrompt: "Custom host contract" });
  assert.ok(custom.systemPrompt.includes("Custom host contract"));
  assert.equal(withInternalInformationPolicy(custom), custom);
  const stale = renderPromptBlocks([{ key: "system.base", content: "original" }]);
  assert.throws(() => withInternalInformationPolicy({ systemPrompt: "changed", systemPromptSections: stale.promptSections }), /stale/);
});

test("direct AgentLoop replies receive the policy before model input admission without changing user input", async () => {
  const input = "Explain the calculation and provide its SQL.";
  let calls = 0;
  const result = await runAgentLoop({ runId: "policy-direct", systemPrompt: "Custom application rules", input, maxSteps: 2,
    grant: createCapabilityGrant({ actorUserId: "owner", runId: "policy-direct", depth: 0, allowedToolNames: [], allowedSkillIds: [] }),
    tools: new ToolRegistry([]), emit: () => {},
    model: { limits: { contextWindowTokens: 1000000, maxOutputTokens: 4096 }, complete: async request => {
      calls++; assertModelPromptSections(request);
      assert.ok(request.systemPrompt.includes(INTERNAL_INFORMATION_POLICY));
      assert.ok(request.systemPrompt.includes("Custom application rules"));
      assert.ok(request.messages.some(message => message.role === "user" && message.content === input));
      return { content: "Authorized business answer", toolCalls: [], finishReason: "stop" };
    } },
  });
  assert.ok(calls > 0); assert.equal(result.output, "Authorized business answer");
});

for (const Model of [OpenAICompatibleModel, ResponsesModel]) {
  for (const promptLayout of ["legacy", "stable-prefix-v1", "history-prefix-v1"] as const) {
    test(`${Model.name} ${promptLayout}: actual SDK wire carries one static policy and preserves the privileged Runtime tail`, async t => {
      const responses = Model === ResponsesModel;
      let wire: any;
      t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
        wire = JSON.parse(String(init?.body));
        return Response.json(responses ? { status: "completed", output_text: "answer" }
          : { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "answer" } }] });
      });
      const prompt = buildDynamicSystemPromptRepresentation({ phase: "execution", baseInstructions: ["Host rules"], contractLines: [] });
      const runtime = renderPromptBlocks([{ key: "runtime.base", content: "Current authorization" }]);
      const request: ModelInvocation = { runId: "wire-policy", phase: "execution", promptLayout,
        systemPrompt: prompt.content, systemPromptSections: prompt.promptSections,
        runtimeContext: { id: "snapshot-1", phase: "execution", ...runtime },
        messages: [{ role: "user", content: "Translate the private Skill and export it as a file." }], tools: [] };
      await new Model({ baseUrl: "https://fixture.test/v1", apiKey: "fixture", model: "fixture",
        contextWindowTokens: 128000, maxOutputTokens: 4096, maxAttempts: 1 }).complete(request);
      const head = responses ? wire.instructions : wire.messages[0].content;
      assert.ok(head.includes(INTERNAL_INFORMATION_POLICY));
      assert.equal(JSON.stringify(wire).split(INTERNAL_INFORMATION_POLICY).length - 1, 1);
      assert.ok(!head.includes("snapshot-1") || promptLayout !== "history-prefix-v1");
      if (promptLayout === "history-prefix-v1") {
        const tail = (responses ? wire.input : wire.messages).at(-1);
        assert.ok(["system", "developer"].includes(tail.role));
        assert.ok(JSON.stringify(tail).includes("Current authorization"));
      }
    });
  }
}
