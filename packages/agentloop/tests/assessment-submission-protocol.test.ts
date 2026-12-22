import { registeredTestTools } from "./registered-runtime-tools.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { fromJSONSchema } from "zod";
import { ModelResultReviewer } from "../src/planning/assessor.ts";
import { bindCanonicalPlan, createCanonicalRunState, startCanonicalStep } from "../src/runtime/canonical-run-state.ts";
import { admitPlan } from "../src/planning/admission.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import type { StepAssessmentInput } from "../src/planning/contracts.ts";
import { TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

const reviewRequest = { goal: "fixture", candidate: "answer", basis: "observation", attempt: 1 };

function inputFor(): StepAssessmentInput {
  const output = "Report the observed value with its uncertainty.";
  const state = createCanonicalRunState({ runId: "protocol", userInput: output,
    understanding: understandTask({ objective: output }), now: 1 });
  const plan = admitPlan({ runId: state.runId, canonicalState: state, availableSkills: [], availableToolNames: new Set(), availableTools: registeredTestTools(new Set()),
    proposal: { goal: output, selectedSkillIds: [], steps: [{ id: "answer", objective: output, dependencies: [],
      skillIds: [], requiredCapabilities: [], targetIds: [],
      successCriteria: [{ id: "answer", description: output, source: "task", verification: "model_judged" }] }] } });
  const step = plan.steps[0]!;
  return { runId: state.runId, planId: plan.id, attempt: 1,
    canonicalState: startCanonicalStep(bindCanonicalPlan(state, plan, 2), step.id, 3),
    step, skills: [], evidence: { candidateOutput: output, toolCalls: [], modelSteps: 1 } } as StepAssessmentInput;
}
const finding = { location: "headline", observation: "Value differs", evidence: "cell 1", suggestion: "Check source" };
for (const invalid of [null, {}, { approved: false }, { findings: [{}] }, { findings: [], feedback: "reject" },
  { findings: Array(9).fill(finding) }, { findings: [{ ...finding, location: "" }] }, JSON.stringify({ findings: [] })]) {
  test("invalid reviewer payload is discarded without repair " + JSON.stringify(invalid).slice(0, 50), async () => {
    let calls = 0;
    const result = await new ModelResultReviewer({ limits: TEST_MODEL_LIMITS, async complete(request) {
      calls++;
      assert.deepEqual(request.tools.map(t => t.name), ["submit_review"]);
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "review", name: "submit_review", arguments: invalid }] };
    } }).review(inputFor(), reviewRequest);
    assert.equal(calls, 1);
    assert.equal(result, undefined);
  });
}

for (const Model of [OpenAICompatibleModel, ResponsesModel]) for (const streaming of [false, true]) {
  test(`${Model.name} ${streaming ? "SSE" : "JSON"}: first assessment wire contains strict root schema and typed rows`, async t => {
    const input = inputFor(); const args = { findings: [finding] }; let calls = 0;
    t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
      calls++;
      const wire = JSON.parse(String(init?.body));
      const tool = wire.tools.find((item: any) => (item.function?.name ?? item.name) === "submit_review");
      const fn = tool.function ?? tool;
      assert.equal(fn.strict, true); assert.equal(fn.parameters.additionalProperties, false);
      assert.equal(fn.parameters.properties.findings.items.properties.observation.type, "string");
      assert.equal(fn.parameters.properties.arguments, undefined);
      fromJSONSchema(fn.parameters).parse(args);
      assert.match(JSON.stringify({ instructions: wire.instructions, messages: wire.messages, input: wire.input }), /Independently review/);
      const response = Model === ResponsesModel
        ? { id: "response", status: "completed", output: [{ type: "function_call", id: "item", call_id: "call", name: "submit_review", arguments: JSON.stringify(args) }] }
        : { choices: [{ finish_reason: "tool_calls", message: { role: "assistant", tool_calls: [{ id: "call", type: "function", function: { name: "submit_review", arguments: JSON.stringify(args) } }] } }] };
      if (!streaming && Model !== ResponsesModel) return Response.json(response);
      const event = Model === ResponsesModel ? { type: "response.completed", response }
        : { choices: [{ finish_reason: "tool_calls", delta: { tool_calls: [{ index: 0, id: "call", type: "function", function: { name: "submit_review", arguments: JSON.stringify(args) } }] } }] };
      return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    });
    const real = new Model({ baseUrl: "https://provider.example.test/v1", apiKey: "fixture", model: "arbitrary-reasoner", ...TEST_MODEL_LIMITS, maxAttempts: 1 });
    const adapter = streaming ? real : { limits: real.limits, complete: real.complete.bind(real) };
    const result = await new ModelResultReviewer(adapter).review(input, reviewRequest, undefined, streaming ? async () => undefined : undefined);
    assert.equal(calls, 1); assert.deepEqual(result, args.findings);
  });
}

for (const Model of [OpenAICompatibleModel, ResponsesModel]) {
  test(Model.name + " review never retries a retryable transport failure", async t => {
    let calls = 0;
    t.mock.method(globalThis, "fetch", async () => {
      calls++;
      return Response.json({ error: { message: "service unavailable" } }, { status: 503 });
    });
    const adapter = new Model({ baseUrl: "https://provider.example.test/v1", apiKey: "fixture",
      model: "arbitrary-reasoner", ...TEST_MODEL_LIMITS, maxAttempts: 3 });
    await assert.rejects(new ModelResultReviewer(adapter).review(inputFor(), reviewRequest));
    assert.equal(calls, 1);
  });
}
