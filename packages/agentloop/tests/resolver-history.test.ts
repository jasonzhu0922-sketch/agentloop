import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PlanRepository } from "../src/planning/plan-repository.ts";
import { CanonicalRunStateRepository } from "../src/runtime/canonical-run-state-repository.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { bindHistory } from "../src/runtime/resolver-history.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import type { ModelInvocation, ModelResponse } from "../src/runtime/contracts.ts";
import { singleStepTestPlanner, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

const call = (name: string, args: unknown): ModelResponse => ({
  content: "", finishReason: "tool_calls", toolCalls: [{ id: "resolver", name, arguments: args }],
});

test("selection distinguishes peer Results, goal-only work, and ambiguous file versions", () => {
  const workset: any = { goalCandidateRunIds: ["a", "b"], reusableArtifacts: ["a", "b"].map(runId =>
    ({ runId, path: "same.md", reusable: true })), resultCards: ["b", "a"].map(runId =>
    ({ producer: { runId }, result: { resultId: runId } })) };
  const choose = (input: unknown, goal?: string) => bindHistory(workset, "refine_prior", goal, input, false);
  const source = { resultCandidateId: "result_candidate_1" };
  assert.equal(choose(source).targetRunId, "b");
  assert.equal(choose(source, "goal_candidate_1").targetRunId, "a");
  assert.equal(choose(source, "goal_candidate_1").targetResult?.resultId, "b");
  assert.ok(choose([source, source]).invalidInput);
  assert.ok(choose([source, { resultCandidateId: "unknown" }]).invalidInput);
  assert.ok(choose({ path: "same.md" }).invalidInput);
  assert.equal(choose({ path: "same.md" }, "goal_candidate_2").targetArtifact?.runId, "b");
  assert.equal(choose("refresh_sources", "goal_candidate_2").targetResult, undefined);
  assert.equal(choose("none").targetRunId, undefined);
  assert.equal(bindHistory(workset, "new_goal", undefined, "none", false).diagnostics.length, 0);
});

for (const scenario of ["repair", "repeated", "compare", "omitted"]) test("historical inputs across a long conversation: " + scenario, async t => {
  const root = await mkdtemp(join(tmpdir(), "history-selection-"));
  const dbPath = join(root, "test.db");
  let database = new AppDatabase(dbPath);
  t.after(async () => { await database.close(); await rm(root, { recursive: true, force: true }); });
  const base = { database, workspaceRoot: root, assessmentMode: "auto_approve" as const, skills: new SkillService(database) };
  let answer = "";
  const seed = new RunService({ ...base, plannerFactory: singleStepTestPlanner,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async () => ({ content: answer, finishReason: "stop", toolCalls: [] }) }) });
  const conversationId = "history";
  await seed.ensureConversation("owner", conversationId, "Measurements");
  const prior: string[] = [];
  for (const value of ["north 3172", "south 4263", "No observations were supplied"]) {
    answer = value;
    prior.push((await seed.execute("owner", "Summarize the observations", { conversationId })).id);
  }
  await seed.closeRunEvents();
  const comparing = scenario === "compare" || scenario === "omitted";
  const goal = comparing ? "Compare north and south" : "Restate the north result";
  const requests: ModelInvocation[] = [];
  let execution = "";
  const runs = new RunService({ ...base, ...(scenario === "omitted" ? { plannerFactory: singleStepTestPlanner } : {}), modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
    if (request.runId.startsWith("conversation-turn:")) {
      requests.push(request);
      const view = JSON.parse(request.runtimeContext!.content.split("\n")[1]);
      const select = (term: string) => view.conversationWorkingSet.reusableResultCandidates
        .find((item: any) => item.summary.includes(term)).inputMode;
      if (requests.length === 1) return call("resolve_conversation_turn", {
        mode: "reply", relation: "refine_prior", effectiveGoal: goal, evidenceStrategy: "none",
        taskIntent: { deliverables: [] }, requiredCapabilityReferences: [],
        inputMode: comparing ? [select("south"), select("north")] : "none",
      });
      assert.equal(request.tools[0].name, "submit_conversation_turn_correction");
      return call(request.tools[0].name, { edits: [{ pointer: "/inputMode", value: scenario === "repeated" ? "none" : select("north") }] });
    }
    execution = request.runtimeContext?.content ?? "";
    return { content: scenario === "compare" ? "4263 - 3172 = 1091" : "north 3172", finishReason: "stop", toolCalls: [] };
  } }) });
  const run = await runs.startConversation("owner", goal, { conversationId });
  await runs.whenRunIdle(run.id);
  const events = await runs.events("owner", run.id);
  const final = await runs.get("owner", run.id);
  assert.equal(requests.length, comparing ? 1 : 2);
  if (scenario === "omitted") {
    assert.equal(execution, "");
    assert.equal(final.status, "failed");
    assert.match(String(events.find(e => e.type === "run.failed")?.data.message), /omits selected Result inputs/);
    return;
  }
  assert.equal(events.some(e => e.type.startsWith("conversation.turn.reconstruction_")), false);
  if (scenario === "repeated") {
    assert.equal(final.status, "failed");
    assert.equal(execution, "");
    assert.equal(events.some(e => e.type === "plan.admitted" || e.type === "run.waiting_user"), false);
    return;
  }
  assert.equal(final.status, "completed", JSON.stringify(events.filter(e => /failed|rejected/.test(e.type)).map(e => e.data.feedback ?? e.data.message)));
  const turn = events.find(e => e.type === "conversation.turn.resolved")!.data;
  const refs = (scenario === "compare" ? turn.comparisonResults : [turn.targetResult]) as { resultId: string }[];
  assert.equal(refs.length, scenario === "compare" ? 2 : 1);
  assert.equal(turn.targetRunId, scenario === "compare" ? undefined : prior[0]);
  const { plan } = await runs.plan("owner", run.id);
  assert.deepEqual(plan.steps[0].executionBinding.inputResultRefs, refs);
  assert.deepEqual(plan.resultBindings?.map(binding => binding.result), refs);
  for (const ref of refs) assert.ok(execution.includes(ref.resultId));
  assert.match(execution, /north 3172/);
  if (scenario === "compare") {
    assert.match(execution, /south 4263/);
    await runs.closeRunEvents();
    await database.close();
    database = new AppDatabase(dbPath);
    const restored = await new CanonicalRunStateRepository(database).get(run.id);
    assert.deepEqual(restored.intent.turnResolution?.comparisonResults, refs);
    assert.deepEqual((await new PlanRepository(database).getByRun(run.id)).steps[0].executionBinding.inputResultRefs, refs);
    return;
  }
  const bodies: any[] = [];
  t.mock.method(globalThis, "fetch", async (url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return Response.json(String(url).includes("responses") ? { status: "completed", output_text: "ok" }
      : { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }] });
  });
  for (const Model of [OpenAICompatibleModel, ResponsesModel]) {
    const adapter = new Model({ baseUrl: "https://fixture.example.test/v1", apiKey: "test", model: "test", ...TEST_MODEL_LIMITS, maxAttempts: 1 });
    for (const request of requests) await adapter.complete({ ...request, promptLayout: "history-prefix-v1" });
    const [initial, repair] = bodies.slice(-2).map(body => (body.tools[0].function ?? body.tools[0]).parameters);
    assert.deepEqual(initial.anyOf.map((branch: any) => branch.required[0]), ["relation", "targetGoalCandidateId", "inputMode"]);
    assert.deepEqual(initial.anyOf[0].properties.relation.enum, ["new_goal"]);
    assert.deepEqual(initial.anyOf[2].properties.inputMode.type, ["object", "array"]);
    assert.equal(repair.properties.replacement, undefined);
    assert.match(JSON.stringify(repair), /resultCandidateId/);
    assert.doesNotMatch(JSON.stringify(repair), /taskIntent|effectiveGoal/);
  }
});
