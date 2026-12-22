import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { ContextAssembler } from "../src/runtime/context-assembler.ts";
import { deriveDecisionWorkingSet } from "../src/runtime/decision-working-set.ts";
import { committedDecisionRecords } from "../src/runtime/committed-decision-records.ts";
import { reconstructRecoveryTranscript } from "../src/runtime/recovery-transcript.ts";
import { OpenAICompatibleModel, ResponsesModel, InMemoryResponsesReasoningContinuationStore } from "../src/runtime/models.ts";
import { LlmProviderRegistry } from "../src/runtime/provider-registry.ts";
import { createResultTool } from "../src/tools/result-tool.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { approvingTestAssessor, singleStepTestPlanner, committedEventsForMessages, fixtureObservation } from "./runtime-test-helpers.ts";
import type { ModelAdapter, ModelMessage, RuntimeEvent } from "../src/runtime/contracts.ts";

const runId = "reasoning-continuity";
const identity = { runId, planId: "plan", stepId: "leaf", eventWatermark: 1,
  reducerVersion: "v1" as const, viewId: "view", decisionBasisDigest: "basis" };
const basis = { identity, toolEffects: { inspect: "read" as const, mutate: "write" as const } };
const reader = createResultTool({} as never);
const tools = [{ name: reader.name, description: reader.description, inputSchema: reader.inputSchema }];
const value = { measured: 42, scope: "A", unknown: "B remains unverified", detail: "exact source detail ".repeat(80) };
const model: ModelAdapter = { completedExchangePolicy: "releasable", limits: { contextWindowTokens: 128000, maxOutputTokens: 4096 },
  complete: async () => { throw Error("No maintenance model call"); } };
const settings = { baseUrl: "https://provider.example.test/v1", apiKey: "fixture-only", model: "generic-reasoner",
  contextWindowTokens: 128000, maxOutputTokens: 4096, maxAttempts: 1 };
function pair(n = 1, reasoning = true): ModelMessage[] {
  const id = `source-${n}`;
  const resultRef = { schema: "agentloop.resultRef/v1" as const, resultId: `rr_${n.toString(16).padStart(8, "0")}-1111-4111-8111-111111111111` };
  return [{ role: "assistant", content: "", executionHistoryBasis: basis,
    ...(reasoning ? { reasoningContent: `private continuation ${n}` } : {}),
    toolCalls: [{ id, name: "inspect", arguments: { scope: "A" } }] },
  { role: "tool", name: "inspect", toolCallId: id, resultRef, content: JSON.stringify({ ...value, resultRef }), isError: false,
    runtimeObservation: fixtureObservation(value, { scope: "A" }, "inspect"),
    executionOutcome: { invocationStatus: "completed", operationStatus: "succeeded" } }];
}
function assembly(adapter: ModelAdapter, messages: readonly ModelMessage[], events = committedEventsForMessages(messages)) {
  const instance = new ContextAssembler({ runId, systemPrompt: "Use exact sources and preserve uncertainty", model: adapter,
    runtimeContext: { phase: "execution", content: "HIL: only A; never publish." }, decisionEvents: () => events });
  return { instance, assemble: () => instance.assemble(messages, tools) };
}

test("reasoning cannot change semantic evidence membership; required native bodies are not duplicated", async () => {
  const messages: ModelMessage[] = [{ role: "user", content: "Only A; no publication" }, ...pair()];
  const original = structuredClone(messages);
  let semanticBasis: string | undefined;
  for (const policy of [undefined, "retain", "releasable"] as const) {
    const { instance, assemble } = assembly({ ...model, reasoningHistoryPolicy: policy }, messages);
    const result = await assemble();
    const state = instance.decisionWorkingSet!;
    assert.equal(state.evidenceInventory.length, 1);
    assert.equal(state.pendingToolCallIds.length, 0, "a known observation is not a new acquisition gap");
    semanticBasis ??= state.semanticBasisDigest;
    assert.equal(state.semanticBasisDigest, semanticBasis, "transport policy is not semantic authority");
    const released = policy === "releasable";
    assert.equal(state.currentEvidence?.length, released ? 1 : 0);
    assert.equal(state.absorbedExchangeCount, released ? 1 : 0);
    assert.equal(result.messages.filter(m => m.role === "tool").length, released ? 0 : 1);
    if (!released) assert.equal((result.messages.find(m => m.role === "assistant") as any).reasoningContent, "private continuation 1");
    assert.match(result.runtimeContext.content, /never publish/);
  }
  const plain = assembly(model, [{ role: "user", content: "Only A; no publication" }, ...pair(1, false)]);
  await plain.assemble();
  assert.equal(plain.instance.decisionWorkingSet!.semanticBasisDigest, semanticBasis);
  assert.deepEqual(messages, original, "canonical reasoning and receipts remain byte-for-byte intact");
});

test("unknown adapters and absent authorized history readers retain complete reasoning exchanges", async () => {
  for (const kind of ["unknown", "no-reader"] as const) {
    const messages = pair();
    const { instance } = assembly({ ...model, completedExchangePolicy: kind === "unknown" ? undefined : "releasable", reasoningHistoryPolicy: "releasable" }, messages);
    const result = await instance.assemble(messages, kind === "no-reader" ? [] : tools);
    assert.equal(result.messages.length, 2);
    assert.equal(instance.decisionWorkingSet!.evidenceInventory.length, 1);
    assert.equal(instance.decisionWorkingSet!.currentEvidence?.length ?? 0, 0);
  }
});

test("parallel reasoning exchanges release atomically and budget failures keep all siblings native", () => {
  const a = pair(1); const b = pair(2);
  b[0] = { ...b[0] as any, toolCalls: [{ id: "source-2", name: "inspect", arguments: { scope: "B" } }] };
  b[1] = { ...b[1] as any, runtimeObservation: fixtureObservation(value, { scope: "B" }, "inspect") };
  const messages: ModelMessage[] = [{ ...a[0] as any, toolCalls: [...(a[0] as any).toolCalls, ...(b[0] as any).toolCalls] }, a[1], b[1]];
  const records = committedDecisionRecords(committedEventsForMessages(messages));
  for (const budget of [0, 3500, 20000]) {
    const result = deriveDecisionWorkingSet({ runId, messages, records, reasoningHistoryPolicy: "releasable",
      materializeObservations: true, evidenceBudgetCharacters: budget });
    assert.equal(result.view.evidenceInventory.length, 2, "different selections remain distinct despite equal returned values");
    assert.ok(result.archived.size === 0 || result.archived.size === 2);
    if (result.archived.size === 0) assert.equal(result.view.currentEvidence?.length, 0);
    assert.equal(result.archived.size, budget === 20000 ? 2 : 0);
  }
  const partial = messages.slice(0, 2);
  const result = deriveDecisionWorkingSet({ runId, messages: partial, records: committedDecisionRecords(committedEventsForMessages(partial)),
    reasoningHistoryPolicy: "releasable", materializeObservations: true });
  assert.equal(result.archived.size, 0, "capability never makes an unfinished batch releasable");
});

test("retained reasoning diagnostics are bounded sizes and reasons, never private text", () => {
  const messages = pair();
  const result = deriveDecisionWorkingSet({ runId, messages, records: committedDecisionRecords(committedEventsForMessages(messages)), materializeObservations: true });
  assert.deepEqual(result.transportDiagnostics.retainedReasons, { reasoning_continuation_required: 1 });
  assert.equal(result.transportDiagnostics.nativeReasoningCharacters, "private continuation 1".length);
  assert.equal(result.transportDiagnostics.nativeToolResultCharacters, (messages[1] as any).content.length);
  assert.equal(result.transportDiagnostics.materializedResultCharacters, 0);
  assert.equal(JSON.stringify(result.transportDiagnostics).includes("private continuation"), false);
});

test("reasoning release preserves first consumption and failed or unknown write effects", async () => {
  for (const outcome of ["succeeded", "failed", "unknown"] as const) {
    const messages = pair();
    messages[0] = { ...messages[0] as any, toolCalls: [{ id: "source-1", name: "mutate", arguments: { scope: "A" } }] };
    messages[1] = { ...messages[1] as any, name: "mutate", isError: outcome !== "succeeded",
      executionOutcome: { invocationStatus: "completed", operationStatus: outcome } };
    const { instance, assemble } = assembly({ ...model, reasoningHistoryPolicy: "releasable" }, messages);
    assert.equal((await assemble()).messages.length, 2);
    assert.equal(instance.decisionWorkingSet!.currentEvidence?.length, 0);
    messages.push(...pair(2));
    const subsequent = assembly({ ...model, reasoningHistoryPolicy: "releasable" }, messages);
    const result = await subsequent.assemble();
    assert.equal(result.messages.some(m => m.role === "tool" && m.toolCallId === "source-1"), outcome !== "succeeded");
  }
});

test("persisted private reasoning reconstructs the same bounded evidence without changing old events", async () => {
  const messages: ModelMessage[] = [];
  for (let n = 1; n <= 160; n++) messages.push(...pair(n));
  const events: RuntimeEvent[] = [{ type: "plan.step.started", data: { stepId: identity.stepId } }, ...committedEventsForMessages(messages).map(event => {
    if (event.type !== "assistant.committed") return event;
    const { reasoningContent, ...data } = event.data;
    return { ...event, data: { ...data, privateReasoningContent: reasoningContent } };
  })];
  const before = JSON.stringify(events);
  const restored = reconstructRecoveryTranscript({ userInput: "Only A; preserve unknown B", stepId: identity.stepId, events });
  assert.equal(restored.messages.filter(m => m.role === "assistant" && m.reasoningContent).length, 160);
  const measures = [];
  for (const count of [100, 160]) {
    const transcript = restored.messages.filter(m => m.role !== "user").slice(0, count * 2);
    const records = committedDecisionRecords(committedEventsForMessages(transcript));
    const derived = deriveDecisionWorkingSet({ runId, messages: transcript, records, reasoningHistoryPolicy: "releasable",
      materializeObservations: true, evidenceBudgetCharacters: 64000, evidenceEntryCharacters: 16000 });
    assert.equal(derived.view.currentEvidence?.length, 1);
    assert.equal(derived.archived.size, count);
    assert.equal(derived.view.currentEvidence![0].occurrences, count);
    assert.match(derived.view.currentEvidence![0].result, /B remains unverified/);
    assert.equal(derived.transportDiagnostics.nativeReasoningCharacters, 0);
    const { assemble } = assembly({ ...model, reasoningHistoryPolicy: "releasable" }, transcript);
    const assembled = await assemble();
    assert.equal(assembled.messages.length, 0);
    measures.push(JSON.stringify(assembled).length);
  }
  assert.ok(measures[1] < measures[0] * 1.02);
  assert.equal(JSON.stringify(events), before);
});

for (const policy of ["retain", "releasable"] as const) test(`actual SDK wire honors ${policy} without forwarding the capability or duplicating tool bodies`, async t => {
  let sent: any;
  t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    sent = JSON.parse(String(init?.body));
    return Response.json({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "42; B unknown" } }] });
  });
  const adapter = new OpenAICompatibleModel({ ...settings, reasoning: "medium", reasoningHistoryPolicy: policy });
  const messages: ModelMessage[] = [{ role: "user", content: "Only A" }, ...pair()];
  const { assemble } = assembly(adapter, messages);
  const result = await assemble();
  await adapter.complete({ runId, systemPrompt: "Use exact evidence", phase: "execution", messages: result.messages, runtimeContext: result.runtimeContext, tools });
  assert.equal(sent.reasoningHistoryPolicy, undefined);
  assert.equal(sent.reasoning_effort, "medium", "history optimization does not disable thinking");
  const native = sent.messages.filter((m: any) => m.role === "tool");
  assert.equal(native.length, policy === "retain" ? 1 : 0);
  if (policy === "retain") {
    const assistant = sent.messages.find((m: any) => m.tool_calls?.length);
    assert.equal(assistant.reasoning_content, "private continuation 1");
    assert.equal(native[0].content, (messages[2] as any).content);
  } else assert.match(JSON.stringify(sent.messages), /B remains unverified/);
});

test("registry inherits and overrides history capability; legacy defaults and opaque state remain protected", () => {
  const config = { defaultProvider: "fixture", providers: { fixture: { kind: "openai-compatible", baseUrl: settings.baseUrl,
    apiKey: settings.apiKey, defaultModel: "reasoner", reasoningHistoryPolicy: "releasable" } },
  models: { reasoner: { providerKey: "fixture", providerModel: "arbitrary-name" }, retained: { providerKey: "fixture", providerModel: "arbitrary-name", reasoningHistoryPolicy: "retain" } } };
  const registry = LlmProviderRegistry.fromConfigObject(config);
  assert.equal(registry.create("reasoner").reasoningHistoryPolicy, "releasable");
  assert.equal(registry.create("retained").reasoningHistoryPolicy, "retain");
  assert.equal(new OpenAICompatibleModel(settings).reasoningHistoryPolicy, "retain");
  assert.equal(new ResponsesModel(settings).reasoningHistoryPolicy, "releasable");
  assert.equal(new ResponsesModel({ ...settings, reasoningEncryptedContent: true,
    reasoningContinuationStore: new InMemoryResponsesReasoningContinuationStore() }).completedExchangePolicy, "retain");
  for (const invalid of ["auto", null, true]) assert.throws(() => LlmProviderRegistry.fromConfigObject({
    ...config, models: { reasoner: { ...config.models.reasoner, reasoningHistoryPolicy: invalid } },
  }), /reasoningHistoryPolicy/);
  assert.throws(() => LlmProviderRegistry.fromConfigObject({ ...config, models: { reasoner: {
    ...config.models.reasoner, protocol: "responses", reasoningEncryptedContent: true,
  } } }), /encrypted reasoning/);
});

test("RunService forwards reasoning capability through wrappers and supplies selected results and denies assessment execution-history reads", async () => {
  const database = new AppDatabase(":memory:");
  let turns = 0; let selectedResultChecked = false;
  try {
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database), compiledPlan: singleStepTestPlanner, assessmentMode: "advisory",
      tools: [{ name: "inspect", description: "Inspect a generic source", effect: "read", inputSchema: { type: "object" },
        parse: value => value, execute: async () => ({ measured: 42, unknown: "B remains unverified" }) }],
      assessorFactory: () => ({ assess: async (input, signal, emit) => {
        const values = input.resultSet!.entries.flatMap(entry => entry.values.map(value => value.content));
        assert.ok(values.some(value => value.includes("42") && value.includes("B remains unverified")));
        await assert.rejects(input.contextReads!.execute({ id: "assessment-history", name: "read_result", arguments: {
          resultId: input.decisionWorkingSet?.history?.anchor.resultId, view: "producer_exchange", toolCallId: "source-1", pointer: "/outcome/result",
        } }, signal), /only selected result contents|execution history/);
        selectedResultChecked = true;
        return approvingTestAssessor().assess(input, signal, emit);
      } }),
      modelFactory: () => ({ ...model, reasoningHistoryPolicy: "releasable", reasoningVisibility: "hidden", complete: async request => {
        if (++turns === 1) return { content: "", reasoningContent: "private native continuation", finishReason: "tool_calls", toolCalls: [{ id: "source-1", name: "inspect", arguments: {} }] };
        assert.equal(request.messages.some(m => m.role === "tool" && m.toolCallId === "source-1"), false);
        assert.match(request.runtimeContext!.content, /B remains unverified/);
        return { content: "测量值42；B仍未核实。", finishReason: "stop", toolCalls: [] };
      } }),
    });
    const run = await runs.execute("owner", "Inspect subject A and summarize it briefly");
    assert.equal(run.status, "completed", run.output);
    assert.equal(turns, 2); assert.equal(selectedResultChecked, true);
    const events = await runs.events("owner", run.id);
    assert.ok(events.some(e => e.type === "context.assembled" && (e.data.decisionWorkingSet as any)?.absorbedExchangeCount === 1));
    assert.equal(JSON.stringify(events).includes("private native continuation"), false, "client event paths do not expose private reasoning");
  } finally { await database.close(); }
});
