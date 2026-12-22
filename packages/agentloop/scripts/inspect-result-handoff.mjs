// Offline architecture probe. Only the model and compiled graph are fixtures.
// No real model, application data, external provider or running service is used.
import assert from "node:assert/strict";
import { withPlanFixture } from "../tests/fixtures/compiled-plan.ts";
import { testDecisions } from "../tests/fixtures/in-memory-decisions.ts";
import { singleStepTestPlanner, TEST_MODEL_LIMITS } from "../tests/runtime-test-helpers.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "../tests/fixtures/resolver-only-policy.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import { RuntimeResultRepository } from "../src/runtime/runtime-result-repository.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
const workspaceRoot = await mkdtemp(join(tmpdir(), "result-scope-"));
const database = new AppDatabase(":memory:");
const actorUserId = "owner", conversationId = "public-samples";
const base = { database, workspaceRoot, assessmentMode: "auto_approve", skills: new SkillService(database),
  decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY } };
const reply = content => ({ content, finishReason: "stop", toolCalls: [] });
let text;
const seed = withPlanFixture({ ...base, compiledPlan: singleStepTestPlanner,
  modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async () => reply(text) }) });
const goal = "Combine two earlier observations into one answer.";
const requests = [], invocations = [];
const consumer = withPlanFixture({ ...base,
  compiledPlan: () => ({ plan: async task => {
    const refs = task.canonicalState.intent.turnResolution.inputs.flatMap(i => i.kind === "result" ? [i.result] : []);
    return { schema: "agentloop.outcomePlan/v2", shape: "fact_then_produce", goal,
      selectedSkillIds: [], selectedSkillRoles: [], steps: ["first","second"].map((id, index) => ({
        id, objective: index ? "Combine the derived measure and the second value" : "Derive the first measure",
        dependencies: index ? ["first"] : [], role: index ? "deliver" : "fact_acquisition",
        targetIds: index ? Object.keys(task.canonicalState.targets) : [], skillIds: [],
        inputResultRefs: [refs[index]], requiredCapabilities: ["conversation_delivery"],
        successCriteria: [{ id: "value", description: "Return the measure.", source: "planner" }],
      })) };
  } }),
  modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async req => {
    if (req.tools.some(t => t.name === "resolve_conversation_turn")) {
      const context = JSON.parse(req.runtimeContext.content.split("\n")[1]);
      const inputs = ["A=20", "B=30"].map(marker => ({ id: context.inputCandidates.find(x => x.summary === marker).id }));
      return { content: "", finishReason: "tool_calls", toolCalls: [{ name: "resolve_conversation_turn", id: "resolve",
        arguments: { mode: "execute", relation: "new_goal", inputs, effectiveGoal: goal, taskIntent: { fileRequests: [] } } }] };
    }
    invocations.push(req);
    requests.push({ relations: req.runtimeContext?.resultBindings?.map(b => b.relation),
      unselectedSummaryVisible: req.runtimeContext?.content.includes("C=unselected") });
    return reply(requests.length === 1 ? "First measure 20" : "Combined measure 50");
  } }),
});
try {
  await seed.ensureConversation(actorUserId, conversationId, "Observations");
  for (text of ["A=20", "B=30", "C=unselected"]) await seed.execute(actorUserId, "Measure", { conversationId });
  const {id: runId} = await consumer.startConversation(actorUserId, goal, { conversationId });
  await consumer.whenRunIdle(runId);
  const events = await consumer.events(actorUserId, runId);
  const {plan} = await consumer.plan(actorUserId,runId);
  const first = plan.steps[0], sibling = plan.steps[1].executionBinding.inputResultRefs[0];
  const repo = new RuntimeResultRepository(database);
  const read = (resultId, user = actorUserId) => repo.readAuthorized({
    runId, planId: plan.id, stepId: first.id, actorUserId: user, conversationId, resultId,
  });
  const assigned = first.executionBinding.inputResultRefs;
  assert.equal(assigned.length, 1);
  assert.notEqual(assigned[0].resultId, sibling.resultId);
  assert.ok(await read(assigned[0].resultId));
  assert.equal(await read(assigned[0].resultId, "unrelated-user"), undefined);
  const siblingRead = await read(sibling.resultId);
  const windows = events.filter(e=>e.type==="runtime.bound_results.prepared" && e.data.scope.stepId===first.id);
  assert.ok(first.evidence?.publishedResult);
  const observed = {
    status:(await consumer.get(actorUserId,runId)).status, selected:first.executionBinding.inputResultRefs.length, requests,
    siblingRead:!!siblingRead, firstStepPreparations:windows.map(e=>({origin:e.data.origin, count:e.data.entries.length,
      containsSibling:e.data.entries.some(entry=>entry.result.resultId===sibling.resultId)})),
    siblingInLineage:first.evidence?.publishedResult?.inputs.some(r=>r.resultId===sibling.resultId) };
  console.log(JSON.stringify(observed, null, 2));

  if (process.argv.includes("--check")) {
    assert.equal(observed.status, "completed");
    assert.deepEqual(observed.firstStepPreparations.map(p => p.origin).sort(), ["assessment_evidence", "runtime_input"]);
    assert.ok(observed.firstStepPreparations.every(p => p.count === 1 && !p.containsSibling));
    assert.equal(observed.siblingRead, false);
    assert.equal(observed.siblingInLineage, false);
    assert.equal(requests[0].relations.length, 1);
    assert.ok(requests.every(req => !req.unselectedSummaryVisible));
    assert.equal(requests[1].relations.length, 2);
    // Verify the actual encoded requests, not only the Runtime snapshot.
    const originalFetch = globalThis.fetch;
    try {
      const bodies = [];
      globalThis.fetch = async (url, init) => {
        bodies.push(JSON.parse(String(init.body)));
        return Response.json(String(url).includes("responses") ? { status: "completed", output_text: "ok" }
          : { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }] });
      };
      for (const Model of [OpenAICompatibleModel, ResponsesModel]) {
        const adapter = new Model({ baseUrl: "https://fixture.example.test/v1", apiKey: "test",
          model: "test", ...TEST_MODEL_LIMITS, maxAttempts: 1 });
        for (const promptLayout of ["legacy", "stable-prefix-v1", "history-prefix-v1"]) {
          for (const request of invocations) await adapter.complete({ ...request, promptLayout });
          assert.equal(bodies.length, 2);
          for (const body of bodies) assert.ok(Array.isArray(Model === ResponsesModel ? body.input : body.messages));
          const [a, b] = bodies.splice(0).map(body => JSON.stringify(body));
          assert.match(a, /A=20/);
          assert.doesNotMatch(a, /B=30|C=unselected/);
          assert.match(b, /B=30/);
          assert.match(b, /First measure 20/);
          assert.doesNotMatch(b, /A=20|C=unselected/);
        }
      }
    } finally { globalThis.fetch = originalFetch; }
    const second = plan.steps[1];
    const expected = [first.evidence.publishedResult.ref.resultId, sibling.resultId].sort();
    const preparations = events.filter(e => e.type === "runtime.bound_results.prepared" && e.data.scope.stepId === second.id);
    assert.deepEqual(preparations.map(e => e.data.origin).sort(), ["assessment_evidence", "runtime_input"]);
    for (const event of preparations) assert.deepEqual(event.data.entries.map(entry => entry.result.resultId).sort(), expected);
    assert.deepEqual(second.evidence.publishedResult.inputs.map(ref => ref.resultId).sort(), expected);
    assert.equal(await repo.readAuthorized({ runId, planId: plan.id, stepId: second.id,
      actorUserId, conversationId, resultId: assigned[0].resultId }), undefined);
  }
} finally {
  await seed.closeRunEvents(); await consumer.closeRunEvents(); await database.close();
  await rm(workspaceRoot, { recursive: true, force: true });
}
