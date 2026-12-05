import assert from "node:assert/strict";
import test from "node:test";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import { withPromptLayout } from "../src/runtime/prompt-configuration.ts";
import { MODEL_CONFIGURATION_EDITOR_SCHEMA } from "../src/runtime/model-configuration-schema.ts";
import { renderPromptBlocks, legacyModelInvocation } from "../src/runtime/prompt-sections.ts";
import type { ModelInvocation } from "../src/runtime/contracts.ts";

const invocation: ModelInvocation = { runId: "runtime-policy", phase: "execution", systemPrompt: "Rules", messages: [{ role: "user", content: "Question" }], tools: [],
  runtimeContext: { id: "context", phase: "execution", ...renderPromptBlocks([{ key: "runtime.base", content: "CURRENT_AUTHORITY" }]) } };
for (const Model of [OpenAICompatibleModel, ResponsesModel]) test(`${Model.name}: Runtime policy overrides old model layout in estimates, telemetry and final wire`, async t => {
  const sent: any[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return Response.json(Model === ResponsesModel ? { status: "completed", output_text: "OK" } : { choices: [{ finish_reason: "stop", message: { content: "OK" } }] });
  });
  for (const old of ["legacy", "stable-prefix-v1", "history-prefix-v1"] as const) {
    const adapter = new Model({ baseUrl: "https://fixture.test/v1", apiKey: "fixture", model: "test", contextWindowTokens: 128000, maxOutputTokens: 4096, promptLayout: old });
    const global = withPromptLayout(adapter, "history-prefix-v1");
    assert.equal(global.estimateInputTokens!(invocation), adapter.estimateInputTokens({ ...invocation, promptLayout: "history-prefix-v1" }));
    assert.equal(global.requestLogContext!(invocation, false)!.promptLayout, "history-prefix-v1");
    assert.equal((await global.complete(invocation)).promptDiagnostics!.promptLayout, "history-prefix-v1");
    const items = Model === ResponsesModel ? sent.at(-1).input : sent.at(-1).messages;
    assert.ok(["system", "developer"].includes(items.at(-1).role));
    assert.match(JSON.stringify(items.at(-1).content), /CURRENT_AUTHORITY/);
    assert.equal(sent.at(-1).promptLayout, undefined);
    const disabled = withPromptLayout(adapter, "legacy");
    assert.equal((await disabled.complete(invocation)).promptDiagnostics!.promptLayout, "legacy");
    assert.deepEqual(global.limits, adapter.limits);
    assert.equal(global.reasoningHistoryPolicy, adapter.reasoningHistoryPolicy);
    assert.equal(global.completedExchangePolicy, adapter.completedExchangePolicy);
    assert.equal(invocation.promptLayout, undefined);
  }
});
test("Runtime policy validates invalid ingress and complete legacy downgrade removes the new policy", () => {
  assert.equal(MODEL_CONFIGURATION_EDITOR_SCHEMA.fields.some(field => String(field.key) === "promptLayout"), false);
  assert.throws(() => withPromptLayout({} as never, "invalid" as never));
  assert.equal(legacyModelInvocation({ ...invocation, promptLayout: "history-prefix-v1" }).promptLayout, undefined);
  const model = new OpenAICompatibleModel({ baseUrl: "https://fixture.test/v1", apiKey: "fixture", model: "test", contextWindowTokens: 128000, maxOutputTokens: 4096 });
  assert.throws(() => model.estimateInputTokens({ ...invocation, promptLayout: "invalid" as never }));
  assert.equal(withPromptLayout(model, undefined), model);
});
test("Runtime history policy owns high-priority state even when a legacy profile used user-envelope", () => {
  const model = new OpenAICompatibleModel({ baseUrl: "https://fixture.test/v1", apiKey: "fixture", model: "test", contextWindowTokens: 128000, maxOutputTokens: 4096, runtimeContextPlacement: "user-envelope" });
  const global = withPromptLayout(model, "history-prefix-v1");
  assert.equal(global.requestLogContext!(invocation, false)!.runtimeContextPlacement, "system");
  assert.equal(global.requestLogContext!(invocation, false)!.promptLayout, "history-prefix-v1");
});
