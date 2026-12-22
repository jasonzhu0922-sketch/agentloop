import assert from "node:assert/strict";
import { test } from "node:test";
import { ContextAssembler } from "../src/runtime/context-assembler.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import { buildDynamicSystemPromptRepresentation } from "../src/runtime/dynamic-prompt.ts";
import { encodeOpenAICompatiblePrompt } from "../src/runtime/prompt-protocol.ts";
import { assertModelPromptSections, legacyModelInvocation, renderPromptBlocks } from "../src/runtime/prompt-sections.ts";
import { PromptCacheDiagnostics } from "../src/runtime/prompt-cache-diagnostics.ts";
import { completeWithRequestTelemetry } from "../src/runtime/model-streaming.ts";
import { withRuntimeClock, createRuntimeClock } from "../src/runtime/runtime-clock.ts";
import { withBoundResultContext } from "../src/runtime/bound-result-preparation.ts";
import { LlmProviderRegistry } from "../src/runtime/provider-registry.ts";
import type { ModelInvocation, RuntimeEvent } from "../src/runtime/contracts.ts";
import type { ActiveSkillInstructions } from "../src/runtime/skill-activation.ts";

const settings = { baseUrl: "https://prefix-contract.example.test/v1", apiKey: "never-log-key", model: "custom-model", contextWindowTokens: 128000, maxOutputTokens: 4096, maxAttempts: 1 };
const tools = [{ name: "lookup", description: "Lookup evidence", inputSchema: { type: "object", properties: { q: { type: "string" } } }, strict: true }];
const system = (classification: string) => buildDynamicSystemPromptRepresentation({ phase: "execution", baseInstructions: ["Fixed safety and execution rules"], contractLines: ["Only authorized work"], extraLines: [classification] });
const skill = (body: string, source = "load-1"): ActiveSkillInstructions => ({ activation: { activationId: source, actorUserId: "owner", runId: "prefix-run", skillId: "skill-id", contentHash: "installation-hash" }, name: "Exact skill", sourceToolCallId: source, bodySha256: "body-hash", body });
const invocation: ModelInvocation = { runId: "prefix-run", phase: "execution", systemPrompt: "Fixed", messages: [{ role: "user", content: "Answer using the observed source" }], tools };
const commonPrefix = (a: string, b: string) => { let n = 0; while (n < Math.min(a.length, b.length) && a[n] === b[n]) n++; return n; };
const responseFor = (responses: boolean, usage?: unknown) => responses
  ? { status: "completed", output_text: "observed", ...(usage ? { usage } : {}) }
  : { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "observed" } }], ...(usage ? { usage } : {}) };
const wireText = (item: any) => typeof item?.content === "string" ? item.content
  : Array.isArray(item?.content) ? item.content.map((part: any) => part.text ?? "").join("") : String(item?.content ?? "");

test("only optional tool calls receive the wire hint, never forced decisions or no-tool turns", async t => {
  const instruction = "如果你是要调用工具就不要输出正文，直接调用就可以。";
  for (const Model of [OpenAICompatibleModel, ResponsesModel]) {
    const sent: any[] = [];
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify(responseFor(Model === ResponsesModel)), { headers: { "content-type": "application/json" } });
    });
    const profile = system("wire instruction coverage");
    const runtimeContext = { phase: "execution" as const, id: "instruction-context", ...renderPromptBlocks([{ key: "runtime.base", content: "Current authority" }]) };
    for (const layout of ["legacy", "stable-prefix-v1", "history-prefix-v1"] as const) {
      const model = new Model({ ...settings, promptLayout: layout });
      const result = await model.complete({ ...invocation, systemPrompt: profile.content, systemPromptSections: profile.promptSections,
        runtimeContext, promptLayout: layout, messages: invocation.messages });
      assert.equal(result.promptDiagnostics?.promptLayout, layout);
      const wire = sent.at(-1)!;
      const items = Model === ResponsesModel ? wire.input : wire.messages;
      const tail = layout === "history-prefix-v1" ? wireText(items.at(-1)) : (Model === ResponsesModel ? wire.instructions : wireText(items[0]));
      assert.match(String(tail), new RegExp(`${instruction}$`));
      for (const choice of [{ name: "lookup" }, "required", undefined] as const) {
        await model.complete({ ...invocation, systemPrompt: profile.content, systemPromptSections: profile.promptSections,
          runtimeContext, promptLayout: layout, tools: choice ? tools : [], toolChoice: choice,
          messages: [{ role: "user", content: "不需要过于细节" }] });
        const decision = sent.at(-1)!;
        const messages = decision.input ?? decision.messages;
        assert.equal(JSON.stringify(decision).includes(instruction), false);
        assert.ok(messages.some((m: any) => m.role === "user" && wireText(m) === "不需要过于细节"));
        if (layout === "history-prefix-v1") assert.ok(["system", "developer"].includes(messages.at(-1).role));
      }
    }
    const userEnvelope = new Model({ ...settings, runtimeContextPlacement: "user-envelope" });
    await userEnvelope.complete({ ...invocation, systemPrompt: profile.content, systemPromptSections: profile.promptSections, runtimeContext, messages: invocation.messages });
    const envelopeWire = sent.at(-1)!;
    const systemTail = Model === ResponsesModel ? envelopeWire.instructions : wireText(envelopeWire.messages.find((item: any) => item.role === "system"));
    assert.match(String(systemTail), new RegExp(`${instruction}$`));
  }
});

for (const Model of [OpenAICompatibleModel, ResponsesModel]) test(`${Model.name}: actual SDK wire reuses exact Skill prefix and applies current identities, state, updates and revocation`, async t => {
  const sent: any[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify(responseFor(Model === ResponsesModel)), { headers: { "content-type": "application/json" } });
  });
  const body = "EXACT protected Skill instruction.\n".repeat(500);
  let active = [skill(body)];
  const profile = system("classification-one");
  const model = new Model({ ...settings, promptLayout: "stable-prefix-v1" });
  const assembler = new ContextAssembler({ runId: invocation.runId, systemPrompt: profile.content, systemPromptSections: profile.promptSections,
    runtimeContext: { phase: "execution", content: "Current user authority; keep exact Result identities" }, model,
    currentSkillInstructions: () => active });
  async function send(classification = "classification-one") {
    const projected = await assembler.assemble(invocation.messages, tools);
    assertModelPromptSections({ ...invocation, systemPrompt: profile.content, systemPromptSections: profile.promptSections, runtimeContext: projected.runtimeContext });
    assert.equal(projected.estimatedInputTokens, model.estimateInputTokens({ ...invocation, systemPrompt: profile.content, systemPromptSections: profile.promptSections, runtimeContext: projected.runtimeContext, messages: projected.messages }));
    const currentProfile = system(classification);
    const result = await model.complete({ ...invocation, systemPrompt: currentProfile.content, systemPromptSections: currentProfile.promptSections, runtimeContext: projected.runtimeContext, messages: projected.messages });
    assert.equal(result.promptDiagnostics?.promptLayout, "stable-prefix-v1");
    return { text: sent.at(-1).instructions ?? sent.at(-1).messages[0].content, result, projected };
  }
  const first = await send();
  assembler.setRuntimeDirective("Latest directive revision two");
  active = [skill(body, "load-2")];
  const second = await send("classification-two");
  const escapedBody = JSON.stringify(body).slice(1, -1);
  assert.ok(commonPrefix(first.text, second.text) > first.text.indexOf(escapedBody) + escapedBody.length, "all exact Skill bytes precede the first dynamic difference");
  assert.equal(second.text.split(escapedBody).length - 1, 1, "Skill is sent once");
  assert.ok(second.text.indexOf("classification-two") > second.text.indexOf(escapedBody));
  assert.match(second.text, /load-2/);
  assert.match(second.text, /Latest directive revision two/);
  assert.match(second.text, /Current user authority/);
  assert.match(second.text, new RegExp(second.projected.runtimeContext.id));
  assert.deepEqual(sent[0].tools, sent[1].tools);
  const diagnostics = JSON.stringify(second.result.promptDiagnostics);
  const comparison = second.result.promptDiagnostics?.attempts[0] as any;
  assert.equal(comparison.components.systemStable.unchanged, true);
  assert.equal(comparison.components.skillBody.unchanged, true);
  assert.equal(comparison.components.systemDynamic.unchanged, false);
  assert.equal(comparison.components.runtimeDynamic.unchanged, false);
  assert.equal(comparison.contextPresentation.wireVerified, true);
  assert.doesNotMatch(diagnostics, /EXACT protected|Current user authority|never-log-key|classification-two/);
  active = [skill("UPDATED exact Skill")];
  const updated = await send();
  assert.match(updated.text, /UPDATED exact Skill/);
  assert.doesNotMatch(updated.text, /EXACT protected Skill/);
  active = [];
  const revoked = await send();
  assert.doesNotMatch(revoked.text, /UPDATED exact Skill|EXACT protected Skill|active_skill_instructions/);
});

test("legacy content remains byte-identical and old adapters receive complete Skill and authority", async () => {
  const model = new OpenAICompatibleModel(settings);
  const active = [skill("Exact body <with> & delimiters")];
  const assembler = new ContextAssembler({ runId: invocation.runId, systemPrompt: "Fixed", runtimeContext: { phase: "execution", content: "authority" },
    model, policy: { executionHistoryProjection: "canonical" }, currentSkillInstructions: () => active });
  const assembled = await assembler.assemble(invocation.messages, tools);
  const expected = ['authority', '<active_skill_instructions source="server" encoding="json">',
    JSON.stringify(active).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e").replaceAll("&", "\\u0026"), '</active_skill_instructions>'].join("\n");
  assert.equal(assembled.runtimeContext.content, expected);
  const current = { ...invocation, runtimeContext: assembled.runtimeContext };
  const legacy = legacyModelInvocation(current);
  assert.equal(legacy.runtimeContext?.content, expected);
  assert.equal(legacy.runtimeContext?.promptSections, undefined);
  assert.deepEqual(encodeOpenAICompatiblePrompt(current, "system").messages, encodeOpenAICompatiblePrompt(legacy, "system").messages);
  assert.equal(encodeOpenAICompatiblePrompt(legacy, "system", "stable-prefix-v1").promptLayout, "legacy");
});

test("history augmentation stays paired to its current legacy digest and preserves assistant statements", async () => {
  const model = new OpenAICompatibleModel({ ...settings, promptLayout: "stable-prefix-v1" });
  const assembler = new ContextAssembler({ runId: invocation.runId, systemPrompt: "Fixed", runtimeContext: { phase: "execution", content: "authority" }, model });
  const messages: ModelInvocation["messages"] = [...invocation.messages,
    { role: "assistant", content: "Unverified hypothesis must remain historical", toolCalls: [{ id: "lookup-1", name: "lookup", arguments: { q: "source" } }] },
    { role: "tool", name: "lookup", toolCallId: "lookup-1", content: '{"observed":0}', isError: false }];
  const projected = await assembler.assemble(messages, tools);
  const current = { ...invocation, messages: projected.messages, runtimeContext: projected.runtimeContext };
  assertModelPromptSections(current);
  const text = String(encodeOpenAICompatiblePrompt(current, "system", "stable-prefix-v1").messages[0].content);
  assert.match(text, /Unverified hypothesis must remain historical/);
  assert.match(text, /execution_history/);
  assert.equal(messages[1].content, "Unverified hypothesis must remain historical");
});

for (const Model of [OpenAICompatibleModel, ResponsesModel]) for (const stream of [false, true]) {
  for (const cached of [undefined, 0, 6]) test(`${Model.name} ${stream ? "SSE" : "JSON"}: raw cache ${cached ?? "unreported"} survives SDK normalization`, async t => {
    const isResponses = Model === ResponsesModel;
    const usage = isResponses ? { input_tokens: 10, output_tokens: 2, ...(cached === undefined ? {} : { input_tokens_details: { cached_tokens: cached } }) }
      : { prompt_tokens: 10, completion_tokens: 2, ...(cached === undefined ? {} : { prompt_tokens_details: { cached_tokens: cached } }) };
    t.mock.method(globalThis, "fetch", async () => {
      const payload = responseFor(isResponses, usage);
      if (!stream) return new Response(JSON.stringify(payload), { headers: { "content-type": "application/json" } });
      const events = isResponses
        ? [{ type: "response.output_text.delta", delta: "observed" }, { type: "response.completed", response: payload }]
        : [{ choices: [{ index: 0, delta: { content: "observed" }, finish_reason: "stop" }], usage }];
      return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") + (isResponses ? "" : "data: [DONE]\n\n"), { headers: { "content-type": "text/event-stream" } });
    });
    const model = new Model(settings);
    const result = stream ? await model.streamComplete(invocation, () => {}) : await model.complete(invocation);
    assert.equal(result.cacheUsageReporting, cached === undefined ? "unreported" : "reported");
    assert.equal(result.usage?.cacheReadInputTokens, cached);
    assert.equal(result.usage?.cacheWriteInputTokens, undefined);
    assert.equal(result.usage?.inputTokens, 10);
    assert.equal(result.usage?.inputTokensNoCache, cached === undefined ? undefined : 10 - cached);
  });
}

test("invalid, duplicate, stale or missing required sections are rejected, including legacy and proxy downgrade paths", () => {
  const representation = renderPromptBlocks([{ key: "runtime.base", content: "exact authority" }]);
  const valid = { ...invocation, runtimeContext: { id: "snapshot", phase: "execution" as const, ...representation } };
  assertModelPromptSections(valid);
  for (const change of [
    { ...representation.promptSections, legacyContentSha256: "stale" },
    { ...representation.promptSections, sections: [] },
    { ...representation.promptSections, sections: [...representation.promptSections.sections, ...representation.promptSections.sections] },
    { ...representation.promptSections, sections: [{ key: "runtime.base", stability: "unknown", content: "state" }] },
    { ...representation.promptSections, sections: [{ key: "other", stability: "dynamic", content: "state" }] },
  ]) {
    const invalid = { ...valid, runtimeContext: { ...valid.runtimeContext, promptSections: change } } as ModelInvocation;
    assert.throws(() => encodeOpenAICompatiblePrompt(invalid, "system"));
    assert.throws(() => legacyModelInvocation(invalid));
  }
  assert.throws(() => new OpenAICompatibleModel({ ...settings, promptLayout: "stable-prefix-v1", runtimeContextPlacement: "user-envelope" }));
});

test("registry inherits and overrides layout without leaking it to the provider and rejects inherited placement conflicts", () => {
  const config = (provider: object, model: object) => ({ defaultProvider: "test", providers: { test: { kind: "openai-compatible", baseUrl: settings.baseUrl, apiKey: settings.apiKey, defaultModel: settings.model, ...provider } }, models: { test: { providerKey: "test", providerModel: settings.model, ...model } }, defaultModelKey: "test" });
  const registry = LlmProviderRegistry.fromConfigObject(config({ promptLayout: "stable-prefix-v1" }, {}));
  assert.equal(registry.create("test").requestLogContext?.(invocation, false).promptLayout, "legacy", "old invocation has no sections");
  assert.throws(() => LlmProviderRegistry.fromConfigObject(config({ promptLayout: "stable-prefix-v1" }, { runtimeContextPlacement: "user-envelope" })));
  assert.throws(() => LlmProviderRegistry.fromConfigObject(config({ runtimeContextPlacement: "user-envelope" }, { promptLayout: "stable-prefix-v1" })));
  assert.doesNotThrow(() => LlmProviderRegistry.fromConfigObject(config({ promptLayout: "stable-prefix-v1" }, { promptLayout: "legacy", runtimeContextPlacement: "user-envelope" })));
});

test("wire comparison is bounded, scoped and detects early tool changes independently of stable instructions", () => {
  const diagnostics = new PromptCacheDiagnostics();
  const wire = { instructions: "long instructions ".repeat(20000), tools: [{ name: "first" }], input: [{ role: "user", content: "private" }] };
  diagnostics.observe("scope-one", wire, "responses");
  const same: any = diagnostics.observe("scope-one", wire, "responses");
  assert.equal(same.components.instructions.commonPrefixBytesLowerBound, 256 * 1024);
  assert.equal(same.components.instructions.sampleLimitReached, true);
  const changed: any = diagnostics.observe("scope-one", { ...wire, tools: [{ name: "second" }] }, "responses");
  assert.deepEqual(changed.changedComponents, ["tools"]);
  assert.equal((diagnostics.observe("scope-two", wire, "responses") as any).comparisonAvailable, false);
  assert.doesNotMatch(JSON.stringify(changed), /private|long instructions|scope-one/);
});

test("wire tool diagnostics distinguish order, membership, schema and definition changes without recording names or content", () => {
  for (const protocol of ["chat", "responses"]) {
    const diagnostics = new PromptCacheDiagnostics();
    const definition = (name: string, type = "string") => protocol === "responses"
      ? { type: "function", name, description: "private description", parameters: { type: "object", properties: { secret: { type } } } }
      : { type: "function", function: { name, description: "private description", parameters: { type: "object", properties: { secret: { type } } } } };
    const observe = (tools: unknown[]) => diagnostics.observe("private scope", { tools }, protocol) as any;
    const initial = observe([definition("private-a"), definition("private-b")]);
    assert.equal(initial.toolCatalog.comparison, "initial");
    assert.equal(observe([definition("private-a"), definition("private-b")]).toolCatalog.comparison, "unchanged");
    const reordered = observe([definition("private-b"), definition("private-a")]);
    assert.equal(reordered.toolCatalog.comparison, "order_only");
    assert.deepEqual(reordered.toolCatalog.schemaChanged, []);
    const schema = observe([definition("private-b"), definition("private-a", "number")]);
    assert.equal(schema.toolCatalog.comparison, "definitions_changed");
    assert.equal(schema.toolCatalog.schemaChanged.length, 1);
    const revoked = observe([definition("private-a", "number"), definition("private-c")]);
    assert.equal(revoked.toolCatalog.comparison, "membership_changed");
    assert.equal(revoked.toolCatalog.removed.length, 1);
    assert.equal(revoked.toolCatalog.added.length, 1);
    assert.deepEqual(revoked.toolCatalog.changed, []);
    const strict = observe([{ ...definition("private-a", "number"), strict: true }, definition("private-c")]);
    assert.equal(strict.toolCatalog.changed.length, 1);
    assert.deepEqual(strict.toolCatalog.schemaChanged, []);
    assert.doesNotMatch(JSON.stringify([initial, reordered, schema, revoked, strict]), /private|secret|description/);
    const oversized = observe(Array.from({ length: 300 }, (_, i) => definition(`tool-${i}`)));
    assert.equal(oversized.toolCatalog.entries.length, 256);
    assert.equal(oversized.toolCatalog.entriesTruncated, true);
    assert.equal(oversized.toolCatalog.detailComparisonComplete, false);
    assert.equal(oversized.toolCatalog.added, undefined);
    observe([definition("duplicate"), definition("duplicate")]);
    assert.equal(observe([definition("duplicate")]).toolCatalog.comparison, "unknown");
  }
});

test("registry preserves wire comparisons across new adapters and isolates model, Run and phase", async t => {
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify(responseFor(false)), { headers: { "content-type": "application/json" } }));
  const registry = LlmProviderRegistry.fromConfigObject({ defaultProvider: "test", defaultModelKey: "one",
    providers: { test: { kind: "openai-compatible", baseUrl: settings.baseUrl, apiKey: settings.apiKey, defaultModel: settings.model } },
    models: { one: { providerKey: "test", providerModel: settings.model }, two: { providerKey: "test", providerModel: settings.model } } });
  const profile = system("registry diagnostic test");
  const run = { ...invocation, systemPrompt: profile.content, systemPromptSections: profile.promptSections,
    runtimeContext: { id: "registry-context", phase: "execution" as const, ...renderPromptBlocks([{ key: "runtime.base", content: "authority" }]) },
    promptLayout: "history-prefix-v1" as const };
  const first = await registry.create("one").complete(run);
  const next = await registry.create("one").complete(run);
  assert.equal((first.promptDiagnostics?.attempts[0] as any).comparisonAvailable, false);
  const comparison = next.promptDiagnostics?.attempts[0] as any;
  assert.equal(comparison.comparisonAvailable, true);
  assert.equal(comparison.components.instructions.unchanged, true);
  assert.equal(comparison.historyContinuity.change, "unchanged");
  for (const [model, candidate] of [["two", run], ["one", { ...run, runId: "different-run" }], ["one", { ...run, phase: "planning" as const }]] as const) {
    const result = await registry.create(model).complete(candidate);
    assert.equal((result.promptDiagnostics?.attempts[0] as any).comparisonAvailable, false);
  }
});

test("durable request events include explicit cache reporting and per HTTP attempt diagnostics", async t => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    if (calls === 1) return new Response("busy", { status: 429 });
    return new Response(JSON.stringify(responseFor(false, { prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 0 } })), { headers: { "content-type": "application/json" } });
  });
  const events: RuntimeEvent[] = [];
  await completeWithRequestTelemetry({ model: new OpenAICompatibleModel({ ...settings, maxAttempts: 2, retryDelayMs: 0 }), invocation,
    emit: async event => { events.push(event); }, base: {} });
  const completed: any = events.find(event => event.type === "model.request.completed");
  assert.equal(completed.data.cacheUsageReporting, "reported");
  assert.equal(completed.data.usage.cacheReadInputTokens, 0);
  assert.deepEqual(completed.data.promptDiagnostics.attempts.map((attempt: any) => attempt.requestAttempt), [1, 2]);
  assert.equal(completed.data.promptDiagnostics.attempts[0].failed, true);
  assert.equal(completed.data.promptDiagnostics.attempts[1].cacheUsageReporting, "reported");
});


test("time and bound-Result additions update sections and preserve legacy bytes", () => {
  const profile = system("classification");
  const represented = renderPromptBlocks([{ key: "runtime.base", content: "authority" }]);
  const bound: any = { schema: "agentloop.boundResultPreparation/v1", entries: [{ result: { resultId: "rr_exact" }, windows: [{ content: "zero=0" }] }] };
  const context = withBoundResultContext({ phase: "execution", ...represented }, bound);
  const clock = createRuntimeClock(Date.parse("2026-12-05T00:00:00Z"), "Asia/Shanghai");
  const current = withRuntimeClock({ ...invocation, systemPrompt: profile.content, systemPromptSections: profile.promptSections,
    runtimeContext: { id: "snapshot", ...context } }, clock);
  assertModelPromptSections(current);
  const withoutSections = withRuntimeClock(legacyModelInvocation({ ...invocation, systemPrompt: profile.content, runtimeContext: { id: "snapshot", ...context } }), clock);
  assert.equal(current.systemPrompt, withoutSections.systemPrompt);
  assert.equal(current.runtimeContext?.content, withoutSections.runtimeContext?.content);
  const text = String(encodeOpenAICompatiblePrompt(current, "system", "stable-prefix-v1").messages[0].content);
  assert.match(text, /2026-12-05/);
  assert.match(text, /zero=0/);
  assert.match(text, /rr_exact/);
});
