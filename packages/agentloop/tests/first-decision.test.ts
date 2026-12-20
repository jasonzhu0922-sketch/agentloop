import assert from "node:assert/strict";
import test from "node:test";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { PlanRepository } from "../src/planning/plan-repository.ts";
import type { ModelInvocation, ModelResponse } from "../src/runtime/contracts.ts";
import { TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";
import type { RuntimeTool } from "../src/tools/tool-registry.ts";

const call = (name: string, args: unknown): ModelResponse => ({
  content: "", finishReason: "tool_calls", toolCalls: [{ id: "first", name, arguments: args }],
});
const amount: RuntimeTool = {
  name: "read_amount", description: "Read amount", source: { id: "books", transport: "mcp" },
  effect: "read", replaySafe: true, parse: value => value,
  execute: async () => ({ amount: 42, evidenceReceipt: { schema: "agentloop.toolEvidenceReceipt/v1",
    evidenceKinds: { satisfied: ["source_summary"], caveated: [], failed: [] } } }),
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  capabilities: [{ id: "books.amount", category: "business", description: "Read amount" }],
};

async function exercise(input: string, tools: RuntimeTool[], respond: (request: ModelInvocation, index: number) => ModelResponse) {
  const db = new AppDatabase(":memory:");
  const requests: ModelInvocation[] = [];
  try {
    const runs = new RunService({ database: db, assessmentMode: "auto_approve", skills: new SkillService(db), tools,
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        requests.push(request);
        return respond(request, requests.length);
      } }) });
    const run = await runs.executeConversation("owner", input);
    await runs.whenRunIdle(run.id);
    const events = await runs.events("owner", run.id);
    return { requests, events, finished: await runs.get("owner", run.id), plans: await new PlanRepository(db).listByRun(run.id) };
  } finally { await db.close(); }
}

test("first candidate reaches formal delivery once without a second model response", async () => {
  const answer = "A triangle has three sides.";
  const result = await exercise("How many sides does a triangle have?", [], () => call("submit_step_candidate", { output: answer }));
  assert.ok(result.requests[0].tools.some(t => t.name === "submit_step_candidate"));
  assert.equal(result.requests.length, 1);
  assert.equal(result.finished.status, "completed");
  assert.equal(result.events.filter(e => e.type === "conversation.turn.resolved").length, 1);
  assert.equal(result.plans.length, 1);
  assert.ok(JSON.stringify(result.finished).includes(answer));
});

test("first method selection reaches an admitted operation without a second selection", async () => {
  const result = await exercise("Find the current amount.", [amount], (_, i) =>
    i === 1 ? call("select_methods", { capabilityIds: ["books.amount"], evidenceStrategy: "source_grounded" })
      : i === 2 ? call("read_amount", {}) : { content: "The amount is 42.", finishReason: "stop", toolCalls: [] });
  assert.ok(result.requests[0].tools.some(t => t.name === "select_methods"));
  assert.ok(!result.requests[0].tools.some(t => t.name === amount.name));
  assert.ok(result.requests[1]?.tools.some(t => t.name === amount.name));
  assert.equal(result.requests.length, 3);
  assert.equal(result.finished.status, "completed");
  assert.ok(result.plans[0].steps[0].executionBinding.requiredCapabilities.includes("books.amount"));
});

test("omitted method and unknown IDs are repaired at the specific selection, never admitted as empty", async () => {
  for (const initial of [{}, { capabilityIds: ["not.offered"] }]) {
    const result = await exercise("Read the amount.", [amount], (_, index) => {
      if (index === 1) return call("select_methods", { ...initial, evidenceStrategy: "source_grounded" });
      if (index === 2) return call("select_methods", { capabilityIds: ["books.amount"], evidenceStrategy: "source_grounded" });
      if (index === 3) return call("read_amount", {});
      return { content: "42", finishReason: "stop", toolCalls: [] };
    });
    assert.equal(result.finished.status, "completed");
    const denied = result.events.filter(e => e.type === "conversation.turn.resolution_rejected");
    assert.equal(denied.length, 1);
    assert.match(String(denied[0].data.feedback), /select_methods\/capabilityIds/);
    assert.equal(result.plans.length, 1);
    assert.equal(result.requests.length, 4);
  }
});

test("a mixed proposal or a forged delivery cannot become a direct answer", async () => {
  for (const response of [call("submit_step_candidate", { output: "done", deliveries: [{}] }),
    { ...call("submit_step_candidate", { output: "done" }), toolCalls: [
      ...call("submit_step_candidate", { output: "done" }).toolCalls, ...call("read_amount", {}).toolCalls] }]) {
    await assert.rejects(exercise("Get the amount.", [amount], () => response), { code: "PLANNING_ERROR" });
  }
});

test("replace a business method after observation without losing the Result or asking for a graph", async () => {
  let reads = 0;
  const second: RuntimeTool = { ...amount, name: "check_amount", source: { id: "validation", transport: "mcp" },
    capabilities: [{ id: "checks.amount", category: "business", description: "Confirm the amount" }] };
  const result = await exercise("Find and confirm the amount.", [{ ...amount, execute: async () => {
    reads++;
    return { amount: 42, evidenceReceipt: { schema: "agentloop.toolEvidenceReceipt/v1",
      evidenceKinds: { satisfied: ["source_summary"], caveated: [], failed: [] } } };
  } }, second], (_, turn) => {
    if (turn === 1) return call("select_methods", { capabilityIds: ["books.amount"], evidenceStrategy: "source_grounded" });
    if (turn === 2) return { ...call("read_amount", {}), toolCalls: [{ id: "read-amount", name: "read_amount", arguments: {} }] };
    if (turn === 3) return call("request_work_transition", { kind: "select_methods", capabilityIds: ["checks.amount"] });
    if (turn === 4) return { ...call("check_amount", {}), toolCalls: [{ id: "check-amount", name: "check_amount", arguments: {} }] };
    return { content: "Confirmed amount: 42.", finishReason: "stop", toolCalls: [] };
  });
  assert.equal(result.events.filter(e => e.type === "work.transition.applied").length, 1,
    JSON.stringify(result.events.filter(e => e.type === "work.transition.rejected")));
  assert.equal(result.finished.status, "completed");
  assert.equal(reads, 1);
  assert.equal(result.requests.length, 5);
  assert.ok(!result.requests[1].tools.some(t => t.name === second.name));
  assert.ok(result.requests[3].tools.some(t => t.name === second.name));
  assert.ok(!result.requests[3].tools.some(t => t.name === amount.name));
  assert.ok(!result.requests.some(r => r.tools.some(t => t.name === "submit_outcome_plan")));
  assert.ok(JSON.stringify(result.requests[3].messages).includes("42") || result.requests[3].runtimeContext?.content.includes("42"));
});

for (const protocol of ["chat", "responses"] as const) for (const promptLayout of ["stable-prefix-v1", "history-prefix-v1"] as const)
test("first response is the delivered candidate at the " + protocol + "/" + promptLayout + " HTTP boundary", async t => {
  const database = new AppDatabase(":memory:");
  const bodies: any[] = [];
  const Model = protocol === 'chat' ? OpenAICompatibleModel : ResponsesModel;
  const model = new Model({ model: 'fixture', baseUrl: 'https://first.example.test/v1', apiKey: 'fixture', contextWindowTokens: 128000, maxOutputTokens: 4096, promptLayout, maxAttempts: 1 });
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body)); bodies.push(body);
    const name = "submit_step_candidate", args = { output: "Three." };
    return new Response(JSON.stringify(protocol === 'responses'
      ? { id: 'response', status: 'completed', output: [{ type: 'function_call', call_id: `call-${bodies.length}`, name, arguments: JSON.stringify(args) }] }
      : { choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: '', tool_calls: [{ id: `call-${bodies.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] }), { headers: { 'content-type': 'application/json' } });
  });
  const service = new RunService({ database, skills: new SkillService(database), tools: [amount],
    promptLayout, assessmentMode: "auto_approve", modelFactory: () => model });
  try {
    const started = await service.executeConversation("owner", "How many sides does a triangle have?");
    await service.whenRunIdle(started.id);
    const result = await service.get("owner", started.id);
    assert.equal(result.status, "completed");
    assert.equal(result.output, "Three.");
    assert.equal(bodies.length, 1);
    const [body] = bodies;
    const definitions = body.tools.map((t: any) => t.function ?? t);
    assert.ok(definitions.some((t: any) => t.name === "submit_step_candidate"));
    const fields = definitions.find((t: any) => t.name === "select_methods").parameters;
    assert.ok(fields.required.includes("capabilityIds"));
    assert.ok(!Object.hasOwn(fields.properties.capabilityIds, "default"));
    assert.ok(!definitions.some((t: any) => t.name === amount.name));
    assert.ok(definitions.find((t: any) => t.name === "select_methods").parameters.properties.capabilityIds.items.enum.includes("books.amount"));
    const messages = body.messages ?? body.input;
    if (promptLayout === "history-prefix-v1") assert.ok(["system", "developer"].includes(messages.at(-1).role));
    assert.ok(!JSON.stringify(body).includes("proposedMethods"));
    const events = await service.events("owner", started.id);
    assert.equal(events.filter(e => e.type === "model.request.completed" && e.data.purpose === "first_decision").length, 1);
    assert.equal(events.filter(e => e.type === "assistant.committed").length, 1);
  } finally { await service.closeRunEvents(); await database.close(); }
});
