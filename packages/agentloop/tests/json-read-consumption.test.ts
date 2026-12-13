import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import { PromptCacheDiagnostics } from "../src/runtime/prompt-cache-diagnostics.ts";
import { ContextAssembler } from "../src/runtime/context-assembler.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import { jsonQueryReadState } from "../src/runtime/json-read-state.ts";
import { createResultTool } from "../src/tools/result-tool.ts";
import { committedEventsForMessages } from "./runtime-test-helpers.ts";
import type { ModelMessage } from "../src/runtime/contracts.ts";

const reader = createResultTool({} as never);
const definition = { name: reader.name, description: reader.description, inputSchema: reader.inputSchema };
const options = { baseUrl: "https://read-consumption.example.test/v1", apiKey: "fixture", model: "custom", contextWindowTokens: 128000, maxOutputTokens: 4096, maxAttempts: 1 };
function fixture() {
  const token = randomUUID();
  const values: unknown[] = [[{ variant: token, start: "2026-01-01", end: "2026-12-06" }], [{ left: "source-a", right: "source-b", key: token }], [{ relation: token }], [{ blocking: false, limitation: token }], { context_id: token, query_ref: `query-${token}` }, { scope: token, complete_for: "selected fields" }];
  const receipt = { schema: "agentloop.jsonRead/v1", path: "input.json", sha256: "a".repeat(64), valuesOmitted: false,
    queries: values.map((value, index) => ({ pointer: `/selected/${index}`, sourcePointer: `/selected/${index}`, resultPointer: `/queries/${index}/value`, found: true, complete: true, sourceComplete: true,
      ...(Array.isArray(value) ? { offset: 0, returned: value.length, totalItems: value.length, nextOffset: null } : {}), value })) };
  const messages: ModelMessage[] = [{ role: "user", content: "Use the selected context, retain the stated limitation and prepare the declared action" },
    { role: "assistant", content: "", toolCalls: [{ id: "read", name: "computer_read_file", arguments: { path: receipt.path, expectedSha256: receipt.sha256, select: { kind: "json", queries: receipt.queries.map(q => ({ pointer: q.pointer })) } } }] },
    { role: "tool", name: "computer_read_file", toolCallId: "read", content: JSON.stringify(receipt), isError: false, executionOutcome: { invocationStatus: "completed", operationStatus: "succeeded" } }];
  return { token, values, receipt, messages };
}
// Test consumer models only a declared action's evidence dependency: it must
// either use every required exact value or identify the missing value. It is
// intentionally not a claim about a real LLM's comprehension or business SQL.
function consume(receipt: ReturnType<typeof fixture>["receipt"]) {
  const missing = receipt.queries.filter(q => !jsonQueryReadState(q).valuesComplete);
  if (missing.length) return { kind: "blocked", pointers: missing.map(q => q.sourcePointer) };
  return { kind: "action", arguments: { values: receipt.queries.map(q => q.value), context: receipt.queries[4].value, limitation: receipt.queries[3].value } };
}

for (const Model of [OpenAICompatibleModel, ResponsesModel]) test(`${Model.name}: six complete selected windows survive assembly and actual SDK encoding and can satisfy the next action's dependencies`, async t => {
  const { values, receipt, messages } = fixture(); const original = structuredClone(messages); const model = new Model(options);
  const assembler = new ContextAssembler({ runId: "read-run", model, systemPrompt: "Use only the current authorized context", runtimeContext: { phase: "execution", content: "No additional scope is authorized" }, decisionEvents: () => committedEventsForMessages(messages) });
  const result = await assembler.assemble(messages, [definition]);
  let decision: any;
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const wire = JSON.parse(String(init.body)); const items = wire.messages ?? wire.input;
    const item = items.find((item: any) => item.tool_call_id === "read" || item.type === "function_call_output" && item.call_id === "read");
    const received = JSON.parse(item.content ?? item.output);
    assert.deepEqual(received.queries.map((q: any) => q.value), values);
    assert.deepEqual(received.queries.map((q: any) => q.resultPointer), receipt.queries.map(q => q.resultPointer));
    decision = consume(received);
    return Response.json(Model === ResponsesModel ? { status: "completed", output_text: "fixture" } : { choices: [{ finish_reason: "stop", message: { content: "fixture" } }] });
  });
  const response = await model.complete({ runId: "read-run", phase: "execution", systemPrompt: "Current scope only", runtimeContext: result.runtimeContext, messages: result.messages, tools: [definition] });
  assert.equal(decision.kind, "action"); assert.deepEqual(decision.arguments.values, values);
  const visible = response.promptDiagnostics!.attempts[0].jsonReadEvidence as any;
  assert.equal(visible.totalReceipts, 1); assert.equal(visible.receipts[0].queryCount, 6);
  assert.deepEqual(visible.receipts[0].queries.map((q: any) => q.valueSha256), values.map(value => createHash("sha256").update(JSON.stringify(value)).digest("hex")));
  assert.ok(visible.receipts[0].queries.every((q: any) => q.valuesComplete));
  assert.doesNotMatch(JSON.stringify(visible), new RegExp(receipt.path + "|" + (values[0] as any)[0].variant));
  assert.deepEqual(messages, original);
});

test("wire read diagnostics distinguish omitted/absent from empty values and stay bounded", () => {
  const diagnostics = new PromptCacheDiagnostics();
  const make = (queries: unknown[]) => ({ messages: [{ role: "tool", content: JSON.stringify({ schema: "agentloop.jsonRead/v1", queries }) }] });
  const result: any = diagnostics.observe("bounded", make([{ pointer: "/missing", found: true, complete: true, valueOmitted: true }, { pointer: "/empty", found: true, complete: true, value: null }]), "chat-completions");
  const queries = result.jsonReadEvidence.receipts[0].queries;
  assert.equal(queries[0].sourceComplete, true); assert.equal(queries[0].valuesComplete, false); assert.equal(queries[0].valueSha256, undefined);
  assert.equal(queries[1].valuesComplete, true); assert.equal(queries[1].valueSha256, createHash("sha256").update("null").digest("hex"));
  const bounded: any = diagnostics.observe("many", make(Array.from({ length: 40 }, () => ({ found: true, value: 0 }))), "chat-completions");
  assert.equal(bounded.jsonReadEvidence.receipts[0].queries.length, 32); assert.equal(bounded.jsonReadEvidence.receipts[0].queriesTruncated, true);
  const unknown: any = diagnostics.observe("unknown", { messages: [{ role: "tool", content: "opaque historical value" }] }, "chat-completions");
  assert.equal(unknown.jsonReadEvidence.totalReceipts, 0); assert.match(unknown.jsonReadEvidence.scope, /not_materialized_evidence_or_model_comprehension/);
});

test("found/sourceComplete with model_projection_limit is a reading gap, not action-ready evidence", () => {
  const { receipt } = fixture();
  const partial: any = structuredClone(receipt);
  delete partial.queries[0].value;
  partial.queries[0].valueOmitted = true; partial.queries[0].omissionReason = "model_projection_limit";
  const state = jsonQueryReadState(partial.queries[0]);
  assert.equal(state.sourceComplete, true); assert.equal(state.valuesComplete, false);
  assert.deepEqual(consume(partial), { kind: "blocked", pointers: ["/selected/0"] });
  partial.queries[0].value = receipt.queries[0].value; partial.queries[0].valueOmitted = false;
  assert.equal(consume(partial).kind, "action", "a legitimate missing-window read restores the action dependency");
});

test("nonoverlapping pages stay separately usable; a complete last page does not erase its prerequisite page", () => {
  const pages = [{ offset: 0, returned: 50, totalItems: 96, nextOffset: 50, complete: false, value: Array.from({ length: 50 }, (_, i) => i) },
    { offset: 50, returned: 46, totalItems: 96, nextOffset: null, complete: false, value: Array.from({ length: 46 }, (_, i) => i + 50) }];
  const states = pages.map(jsonQueryReadState);
  assert.deepEqual(states.map(s => s.itemRange), [{ start: 0, end: 50 }, { start: 50, end: 96 }]);
  assert.ok(states.every(s => s.valuesComplete)); assert.equal(states[1].sourceComplete, false); assert.equal(states[1].hasMore, false);
  assert.deepEqual(pages.flatMap(p => p.value), Array.from({ length: 96 }, (_, i) => i));
});
