import assert from "node:assert/strict";
import test from "node:test";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import { bindConversationChoice, conversationTurnTool } from "../src/runtime/resolver-binding.ts";
import { firstDecisionOptions } from "../src/runtime/first-decision.ts";
import { decideConversationWork } from "../src/runtime/conversation-resolution.ts";
import { createRuntimeClock } from "../src/runtime/runtime-clock.ts";
import { OPEN_WORK_POLICY } from "../src/runtime/work-policy.ts";
import { applyResolverFieldEdits } from "../src/runtime/resolver-edits.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";

const context = { sources: [], visibleDirectories: [], openingPolicy: OPEN_WORK_POLICY,
  availableSkills: [{ id: "sample", name: "sample", description: "Sample" }],
  availableTools: [{ name: "lookup", effect: "read", description: "Sample",
    capabilities: [{ id: "sample.lookup", category: "business", description: "Lookup" }] }],
  runtimeClock: createRuntimeClock(Date.UTC(2026, 0, 1), "UTC") } as any;
const options = { model: "fixture", baseUrl: "https://fixture.invalid/v1", apiKey: "fixture",
  contextWindowTokens: 128000, maxOutputTokens: 4096, maxAttempts: 1 };
const work = { mode: "execute", evidenceStrategy: "source_grounded", taskIntent: '{"fileRequests":[]}',
  timeRequirements: '[{"kind":"interval","expression":"2026","period":"2026"}]',
  requirements: "[]", catalogNeeds: '{"skills":true}', skillIds: '["sample"]', capabilityIds: '["sample.lookup"]' };
const name = "submit_first_decision";
const input = "Look up the sample for 2026";
function response(protocol: string, args: unknown, tool = name) {
  const fn = { name: tool, arguments: JSON.stringify(args) };
  return Response.json(protocol === "chat" ? { choices: [{ finish_reason: "tool_calls", message: { role: "assistant",
    content: "", tool_calls: [{ id: "call", type: "function", function: fn }] } }] }
    : { id: "response", status: "completed", output: [{ type: "function_call", call_id: "call", ...fn }] });
}
for (const protocol of ["chat", "responses"]) test(protocol + " decodes only the offered work fields before binding", async t => {
  const Model = protocol === "chat" ? OpenAICompatibleModel : ResponsesModel;
  const model = new Model({ ...options, decodeToolContainers: true });
  const wires: any[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    wires.push(JSON.parse(String(init.body))); return response(protocol, work);
  });
  const result = await decideConversationWork(testDecisions, { completeWithRequestTelemetry: async request => {
    const answer = await model.complete(request);
    assert.equal(answer.promptDiagnostics?.attempts[0].decodedToolContainers, 6);
    return answer;
  } }, async () => {}, input, [], context);
  assert.equal(wires.length, 1);
  assert.equal(JSON.stringify(wires).includes("decodeToolContainers"), false);
  const wireTool = wires[0].tools[0];
  assert.equal((wireTool.function ?? wireTool).parameters.oneOf[0].properties.skillIds.type, "array");
  assert.deepEqual(result.opening?.methods, { skillIds: ["sample"], capabilityIds: ["sample.lookup"] });
  assert.equal(result.resolution.temporalScope?.startInclusive, "2026-01-01T00:00:00.000Z");
  assert.equal(result.resolution.effectiveGoal, input);
});

test("malformed independent choices are diagnosed together even with a bad requirement", () => {
  for (const requirements of ["[]", [{}], null]) {
    const result = bindConversationChoice({ effectiveGoal: input, requirements, mode: null,
      taskIntent: {}, catalogNeeds: "{}", timeRequirements: "[]", evidenceStrategy: "invalid" }, context, input, false);
    assert.ok(!result.valid);
    assert.deepEqual(result.fieldDiagnostics?.map(d => d.pointer).sort(),
      ["/catalogNeeds", "/evidenceStrategy", "/mode", Array.isArray(requirements) ? "/requirements/0" : "/requirements", "/taskIntent/fileRequests", "/timeRequirements"]);
  }
});

test("local semantic edits retain a valid method across checkpoints and recheck an invalid ID", async () => {
  const events: any[] = [];
  let attempts = 0;
  const decide = () => decideConversationWork(testDecisions, { completeWithRequestTelemetry: async request => {
    const control = request.tools[0];
    const call = (args: unknown) => ({ content: "", finishReason: "tool_calls" as const,
      toolCalls: [{ id: "call", name: control.name, arguments: args }] });
    attempts++;
    if (attempts === 1) return call({ taskIntent: {}, requirements: [{}], mode: "execute",
      evidenceStrategy: "source_grounded", skillIds: ["sample"], capabilityIds: ["outside"] });
    if (attempts === 2) {
      assert.equal(control.name, "submit_conversation_turn_correction");
      assert.match(JSON.stringify(control.inputSchema), /\/requirements/);
      return call({ edits: [{ pointer: "/requirements/0", remove: true }, { pointer: "/taskIntent/fileRequests", value: [] }] });
    }
    assert.deepEqual(control.inputSchema.required, ["capabilityIds"]);
    return call({ capabilityIds: ["sample.lookup"] });
  } }, async event => {
    events.push(structuredClone(event));
    if (event.type === "conversation.turn.resolution_rejected") throw Error("checkpoint");
  }, input, [], context, undefined, [...events]);
  await assert.rejects(decide(), /checkpoint/);
  await assert.rejects(decide(), /checkpoint/);
  const result = await decide();
  assert.deepEqual(result.opening?.methods, { skillIds: ["sample"], capabilityIds: ["sample.lookup"] });
  assert.equal(result.resolution.evidenceStrategy, "source_grounded");
  assert.equal(attempts, 3);
});

test("native values, literal JSON, ambiguous branches, malformed and lossy encodings stay untouched", async t => {
  const model = new OpenAICompatibleModel({ ...options, decodeToolContainers: true });
  const offered = firstDecisionOptions({ skillIds: ["sample"], capabilityIds: ["sample.lookup"] }, conversationTurnTool(context));
  const request = { runId: "fixture", phase: "planning" as const, systemPrompt: "Test", messages: [], tools: offered.controls };
  let args: unknown = work;
  t.mock.method(globalThis, "fetch", async () => response("chat", args));
  assert.deepEqual((await new OpenAICompatibleModel(options).complete(request)).toolCalls[0].arguments, work);
  for (args of [{ output: "[]" }, { ...work, output: "mixed" },
    { ...work, skillIds: ["sample"], capabilityIds: [], requirements: [], taskIntent: { fileRequests: [] },
      catalogNeeds: { skills: true }, timeRequirements: [] }]) {
    assert.deepEqual((await model.complete(request)).toolCalls[0].arguments, args);
  }
  for (const bad of ["[", "{}", "null", '"[]"', "[9007199254740993]", "[1.00000000000000001]", "[1e400]",
      '[{"a":1,"\\u0061":2}]', '[{"nested":{"x":true,"x":false}}]']) {
    args = { ...work, requirements: bad };
    assert.equal(((await model.complete(request)).toolCalls[0].arguments as any).requirements, bad);
  }
  args = { ...work, capabilityIds: '["outside"]' };
  const decision = offered.read(await model.complete(request), input, {} as any);
  assert.ok("feedback" in decision && decision.repair?.diagnostics[0].code === "METHOD_OUTSIDE");
});

for (const protocol of ["chat", "responses"]) test(protocol + " ready and final calls use the same schema; arbitrary text survives", async t => {
  const Model = protocol === "chat" ? OpenAICompatibleModel : ResponsesModel;
  const model = new Model({ ...options, decodeToolContainers: true });
  const tool = { name: "read", description: "test", inputSchema: { type: "object", properties: {
    data: { type: "object", properties: { values: { type: "array" }, text: { type: "string" } } },
    ambiguous: { anyOf: [{ type: "array" }, { type: "string" }] },
    selection: { oneOf: [{ properties: { payload: { type: "string" } } }, { properties: { payload: { type: "array" } } }] },
  } } };
  const raw = { data: JSON.stringify({ values: '[1,2,":"]', text: "[]" }), ambiguous: "[]", selection: { payload: "[]" } };
  const expected = { ...raw, data: { values: [1, 2, ":"], text: "[]" } };
  const item = { type: "function_call", id: "fc", call_id: "c", name: "read", arguments: JSON.stringify(raw) };
  const sse = protocol === "chat" ? [
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c", type: "function", function: { name: "read", arguments: item.arguments } }] }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
  ] : [
    { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
    { type: "response.function_call_arguments.done", item_id: "fc", output_index: 0, arguments: item.arguments },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { status: "completed", output: [item] } },
  ];
  t.mock.method(globalThis, "fetch", async () => new Response(sse.map(event => "data: " + JSON.stringify(event) + "\n\n").join("") +
    (protocol === "chat" ? "data: [DONE]\n\n" : ""), { headers: { "content-type": "text/event-stream" } }));
  const ready: unknown[] = [];
  const result = await model.streamComplete({ runId: "fixture", phase: "execution", systemPrompt: "Test", messages: [], tools: [tool] },
    event => { if (event.type === "tool_call_ready") ready.push(event.arguments); });
  assert.deepEqual(ready, [expected]);
  assert.deepEqual(result.toolCalls[0].arguments, expected);
  assert.equal(result.promptDiagnostics?.attempts[0].decodedToolContainers, 2);
});

test("a malformed requirement member leaves valid siblings outside the edit range", () => {
  const good = { id: "r", kind: "scope", statement: "Retain my scope", basis: "explicit" };
  const candidate = { effectiveGoal: input, taskIntent: { fileRequests: [] }, requirements: [good, {}, { ...good }] };
  const checked = bindConversationChoice(candidate, context, input, false);
  assert.ok(!checked.valid && checked.fieldDiagnostics);
  assert.deepEqual(checked.fieldDiagnostics.map(d => d.pointer), ["/requirements/1", "/requirements/2"]);
  const draft = { revision: 1, basis: "test", candidate, diagnostics: checked.fieldDiagnostics };
  assert.throws(() => applyResolverFieldEdits(draft, { edits: [{ pointer: "/requirements/0", remove: true }] }));
  assert.throws(() => applyResolverFieldEdits(draft, { replacement: { ...candidate, requirements: [] } }));
  const repaired = applyResolverFieldEdits(draft, { edits: checked.fieldDiagnostics.map(d => ({ pointer: d.pointer, remove: true })) });
  assert.deepEqual(repaired, { ...candidate, requirements: [good] });
});
