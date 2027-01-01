import assert from "node:assert/strict";
import test from "node:test";
import { decideContextProjection, type ContextProjectionNeed, type ContextProjectionProvision, type ContextProjectionRecovery } from "../src/runtime/context-projection.ts";
import { ContextAssembler } from "../src/runtime/context-assembler.ts";
import { createResultTool } from "../src/tools/result-tool.ts";
import { reconstructRecoveryTranscript } from "../src/runtime/recovery-transcript.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import { renderPromptBlocks } from "../src/runtime/prompt-sections.ts";
import { estimateModelInputTokens } from "../src/runtime/context-compression/index.ts";
import { contextSourceKey, contextSourcesForSections } from "../src/runtime/context-presentation.ts";
import { canonicalContextSource } from "../src/runtime/current-canonical-context.ts";
import type { ModelAdapter, ModelMessage, RuntimeEvent } from "../src/runtime/contracts.ts";
import type { ExecutionHistoryBasis } from "../src/runtime/context-compression/index.ts";

const need: ContextProjectionNeed = { id: "need", sourceId: "source", version: "v1", scope: "run/step", precision: "exact", kind: "result_body" };
const provision: ContextProjectionProvision = { ...need, carrier: "inline", target: "runtime.evidence" };
const recovery: ContextProjectionRecovery = { ...need, kind: "result_body", authorization: "available", availability: "available", retention: "available" };
const targets = new Set([provision.target!]);
const decide = (needs = [need], provisions = [provision], recoveries: ContextProjectionRecovery[] = [], presentedTargets = targets) =>
  decideContextProjection({ needs, provisions, recovery: recoveries, presentedTargets });

test("exact needs require matching content precision, source, version, scope, selection and presented target", () => {
  for (const carrier of ["native", "inline"] as const) assert.equal(decide([need], [{ ...provision, carrier }])[0].satisfaction, "satisfied");
  for (const change of [{ sourceId: "other" }, { version: "v2" }, { scope: "other-run" },
    { precision: "summary" }, { precision: "provenance" }, { carrier: "absent" }, { selection: "/child" }, { target: "unpresented" }] as Partial<ContextProjectionProvision>[]) {
    assert.equal(decide([need], [{ ...provision, ...change }])[0].satisfaction, "unsatisfied", JSON.stringify(change));
  }
  assert.equal(decide([need], [provision], [], new Set())[0].satisfaction, "unsatisfied");
  assert.equal(decide([{ ...need, selection: "/child" }])[0].satisfaction, "satisfied", "complete source covers a child");
  assert.equal(decide([{ ...need, selection: "/child" }], [{ ...provision, selection: "/sibling" }])[0].satisfaction, "unsatisfied");
  assert.equal(decide([{ ...need, precision: "summary" }], [{ ...provision, precision: "provenance" }])[0].satisfaction, "unsatisfied", "a locator cannot substitute for a summary");
  assert.equal(decide([{ ...need, precision: "provenance" }], [{ ...provision, precision: "summary" }])[0].satisfaction, "unsatisfied");
});

test("a read requirement needs all trusted capabilities, the right recovery kind and a presented route", () => {
  const route = { ...provision, carrier: "absent" as const };
  assert.equal(decide([need], [route], [recovery])[0].satisfaction, "read_required");
  for (const field of ["authorization", "availability", "retention"] as const) for (const status of ["unknown", "unavailable"] as const) {
    assert.equal(decide([need], [route], [{ ...recovery, [field]: status }])[0].satisfaction, "unsatisfied");
  }
  for (const change of [{ sourceId: "other" }, { scope: "other" }, { version: "v2" }, { selection: "/child" }, { kind: "exact_arguments" }] as Partial<ContextProjectionRecovery>[]) {
    assert.equal(decide([need], [route], [{ ...recovery, ...change }])[0].satisfaction, "unsatisfied");
  }
  assert.equal(decide([need], [route], [recovery], new Set())[0].satisfaction, "unsatisfied");
  assert.deepEqual(decide([need, { ...need, id: "different-source", sourceId: "other" }]).map(d => d.satisfaction), ["satisfied", "unsatisfied"]);
});

const runId = "projection-run";
const basis: ExecutionHistoryBasis = { identity: { runId, planId: "plan", stepId: "leaf", eventWatermark: 0,
  reducerVersion: "v1", viewId: "view", decisionBasisDigest: "basis" }, contextArgumentTools: ["inspect"], toolEffects: { inspect: "read" } };
const resultRef = (index: number) => ({ schema: "agentloop.resultRef/v1" as const, resultId: `rr_00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}` });
function fixture(count = 3) {
  const events: RuntimeEvent[] = [];
  for (let index = 0; index < count; index++) {
    const id = `source-${index}`;
    events.push({ type: "assistant.committed", data: { content: "", finishReason: "tool_calls", executionHistoryBasis: basis,
      toolCalls: [{ id, name: "inspect", arguments: { key: id } }] } },
    { type: "tool.completed", data: { toolCallId: id, toolName: "inspect", invocationStatus: "completed", operationStatus: "succeeded",
      resultRef: resultRef(index), result: JSON.stringify({ resultRef: resultRef(index), value: [0, false, null, "", [], {}],
        detail: `source=${index}; scope A only; outside unknown; ` + "exact detail ".repeat(600) }) } });
  }
  const restored = reconstructRecoveryTranscript({ userInput: "Only A. Do not publish.", stepId: "leaf",
    events: [{ seq: 1, type: "plan.step.started", data: { stepId: "leaf" } }, ...events.map((event, i) => ({ ...event, seq: i + 2 }))] });
  return restored;
}
const reader = createResultTool({} as never);
const tools = [{ name: reader.name, description: reader.description, inputSchema: reader.inputSchema }];
const rules = renderPromptBlocks([{ key: "rules", stability: "stable", content: "Keep exact authority, evidence and Result identities." }]);
const runtime = { phase: "execution" as const, ...renderPromptBlocks([{ key: "runtime.base", content: "Read only A." }]) };
function setup(restored: ReturnType<typeof fixture>, mode: "current" | "shadow-v1", model?: ModelAdapter) {
  const events: RuntimeEvent[] = [];
  const assembler = new ContextAssembler({ runId, systemPrompt: rules.content, systemPromptSections: rules.promptSections, runtimeContext: runtime,
    model: model ?? { completedExchangePolicy: "releasable", limits: { contextWindowTokens: 1000000, maxOutputTokens: 4096 },
      complete: async () => { throw Error("Shadow must not call a model"); } },
    policy: { lifecycleProjection: mode }, decisionEvents: () => restored.workProductEvents ?? [], emit: event => { events.push(event); } });
  return { assembler, events };
}

test("shadow observes lossless inline evidence, is bounded and changes no assembly state or canonical records", async () => {
  const restored = fixture(40), before = structuredClone(restored);
  const current = setup(restored, "current"), shadow = setup(restored, "shadow-v1");
  for (const directive of [undefined, "New authority: A only, no publication", "Correction: report 0 separately from missing"]) {
    current.assembler.setRuntimeDirective(directive); shadow.assembler.setRuntimeDirective(directive);
    assert.deepEqual(await shadow.assembler.assemble(restored.messages, tools), await current.assembler.assemble(restored.messages, tools));
  }
  assert.deepEqual(restored, before);
  assert.ok(current.events.every(e => e.data.lifecycleProjectionDiagnostics === undefined));
  const diagnostics = shadow.events.filter(e => e.type === "context.assembled").at(-1)!.data.lifecycleProjectionDiagnostics as any;
  assert.ok(diagnostics.needCount > 32);
  assert.equal(diagnostics.counts.satisfied, diagnostics.needCount);
  assert.ok(diagnostics.carriers.inline > 0);
  assert.equal(diagnostics.samples.length, 32);
  assert.equal(diagnostics.omittedSampleCount, diagnostics.needCount - 32);
  assert.equal(diagnostics.releaseAuthorized, false);
  assert.equal(diagnostics.wirePresentation, "unverified");
  assert.doesNotMatch(JSON.stringify(diagnostics), /exact detail|Only A|rr_00000000|source-1/);
});

test("cached evidence encoding matches cold assembly after Runtime updates and new source versions", async () => {
  let restored = fixture();
  const warmed = setup(restored, "current");
  for (let index = 0; index < 4; index++) {
    const directive = `revision ${index}: no publication`;
    const cold = setup(restored, "current");
    for (const candidate of [warmed, cold]) candidate.assembler.setRuntimeDirective(directive);
    const actual = await warmed.assembler.assemble(restored.messages, tools), reference = await cold.assembler.assemble(restored.messages, tools);
    assert.equal(actual.runtimeContext.content, reference.runtimeContext.content);
    // Snapshot identities/revisions legitimately differ between a warm and a
    // newly constructed assembler; each estimate must cover its own request.
    assert.equal(actual.estimatedInputTokens, estimateModelInputTokens({}, { runId, phase: "execution", systemPrompt: rules.content,
      systemPromptSections: rules.promptSections, runtimeContext: actual.runtimeContext, messages: actual.messages, tools }));
    assert.deepEqual(actual.messages, reference.messages);
  }
  // Changed committed sources must replace the cached working-set projection.
  const next = fixture(4);
  restored.messages.push(...next.messages.slice(restored.messages.length));
  (restored.workProductEvents as RuntimeEvent[]).push(...(next.workProductEvents ?? []).slice(restored.workProductEvents?.length));
  const nextAssembly = await warmed.assembler.assemble(restored.messages, tools);
  const cold = setup(restored, "current"); cold.assembler.setRuntimeDirective("revision 3: no publication");
  assert.equal(nextAssembly.runtimeContext.content, (await cold.assembler.assemble(restored.messages, tools)).runtimeContext.content);
  assert.match(nextAssembly.runtimeContext.content, /source=3/);
});

test("execution frame updates keep canonical provenance paired with the current dynamic content", async () => {
  const restored = fixture(), { assembler } = setup(restored, "current");
  const source = canonicalContextSource({ stateId: "state", runId, intentId: "intent", revision: 3 }, "step_open_gaps:leaf");
  const frame = JSON.stringify({ currentDecisionView: { currentGap: { assessmentGaps: [{ id: "open", status: "open" }] } } });
  assembler.setRuntimeStepFrame(frame, [source]);
  const first = await assembler.assemble(restored.messages, tools);
  assert.ok(contextSourcesForSections(first.runtimeContext.promptSections?.sections).some(item => item.sourceId === "state" && item.version === "3"));
  assembler.setRuntimeStepFrame(frame, [{ ...source, version: "4" }]);
  const next = await assembler.assemble(restored.messages, tools);
  const sources = contextSourcesForSections(next.runtimeContext.promptSections?.sections);
  assert.ok(sources.some(item => item.sourceId === "state" && item.version === "4"));
  assert.ok(!sources.some(item => item.sourceId === "state" && item.version === "3"));
  assembler.setRuntimeStepFrame(undefined);
  const cleared = await assembler.assemble(restored.messages, tools);
  assert.ok(!contextSourcesForSections(cleared.runtimeContext.promptSections?.sections).some(item => item.sourceId === "state"));
  assert.ok(!cleared.runtimeContext.content.includes(frame));
});

for (const Model of [OpenAICompatibleModel, ResponsesModel]) for (const layout of ["legacy", "stable-prefix-v1", "history-prefix-v1"] as const) {
  test(`${Model.name} ${layout}: current and shadow send identical actual SDK request bodies`, async t => {
    const sent: unknown[] = [];
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify(Model === ResponsesModel ? { status: "completed", output_text: "OK" }
        : { choices: [{ finish_reason: "stop", message: { content: "OK" } }] }), { headers: { "content-type": "application/json" } });
    });
    const model = new Model({ baseUrl: "https://projection.example.test/v1", apiKey: "fixture", model: "custom-model",
      contextWindowTokens: 128000, maxOutputTokens: 4096, maxAttempts: 1, promptLayout: layout });
    const restored = fixture();
    for (const mode of ["current", "shadow-v1"] as const) {
      const { assembler, events } = setup(restored, mode, model);
      const assembly = await assembler.assemble(restored.messages, tools);
      const declaredKeys = contextSourcesForSections(assembly.runtimeContext.promptSections?.sections).map(contextSourceKey);
      if (mode === "shadow-v1") {
        const shadow = events.findLast(event => event.type === "context.assembled")!.data.lifecycleProjectionDiagnostics as any;
        assert.deepEqual(shadow.samples.map((sample: any) => sample.sourceKey), declaredKeys,
          "assembly and wire sources use the same Result version, scope and selection factory");
      }
      const response = await model.complete({ runId, phase: "execution", systemPrompt: rules.content, systemPromptSections: rules.promptSections,
        runtimeContext: assembly.runtimeContext, messages: assembly.messages, tools, promptLayout: layout });
      const presentation = response.promptDiagnostics!.attempts[0].contextPresentation as any;
      assert.equal(presentation.wireVerified, true);
      assert.ok(presentation.declaredSourceCount >= 3, "selected committed evidence reaches the common wire matcher");
    }
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[0], sent[1]);
  });
}
