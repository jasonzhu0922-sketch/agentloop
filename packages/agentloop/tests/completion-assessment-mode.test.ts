import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { AppDatabase } from "../src/storage/database.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { runAgentLoop } from "../src/runtime/agent-loop.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";
import type { RuntimeEvent } from "../src/runtime/contracts.ts";
import { PlanRepository } from "../src/planning/plan-repository.ts";
import { RunRepository } from "../src/storage/repositories/run-repository.ts";
import { CanonicalRunStateRepository } from "../src/runtime/canonical-run-state-repository.ts";
import { amendCanonicalIntent, createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { RuntimeActionRepository, reviewGoal } from "../src/runtime/runtime-action-repository.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { AutoApprovedStepAssessor } from "../src/planning/assessor.ts";
import type { StepAssessmentInput } from "../src/planning/contracts.ts";
import { approvingTestAssessor, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

const goal = "Explain the completed result.";

function resolverCall() {
  return {
    id: "resolve", name: "resolve_conversation_turn", arguments: {
      mode: "execute", relation: "new_goal", inputs: [], effectiveGoal: goal,
      evidenceStrategy: "none", userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
      taskIntent: { fileRequests: [], operation: "analysis" },
    },
  };
}

function planner() {
  return () => ({ plan: async () => ({
    goal, selectedSkillIds: [], steps: [{ id: "answer", objective: goal, targetIds: ["answer"], dependencies: [], skillIds: [],
      requiredCapabilities: [], successCriteria: [{ id: "answer", description: goal, source: "task" }] }],
  }) });
}

function model(onAssessment: () => void) {
  return {
    limits: TEST_MODEL_LIMITS,
    complete: async (request: { runId: string; phase: string; tools?: readonly { name: string; inputSchema: any }[] }) => {
      if (request.runId.startsWith("conversation-turn:")) {
        return { content: "", finishReason: "tool_calls" as const, toolCalls: [resolverCall()] };
      }
      if (request.phase === "assessment") {
        onAssessment();
        assert.deepEqual(request.tools?.map(t => t.name), ["submit_review"]);
        return { content: "", finishReason: "tool_calls" as const, toolCalls: [{
          id: "review", name: "submit_review", arguments: { findings: [] },
        }] };
      }
      return { content: "The completed result is available.", finishReason: "stop" as const, toolCalls: [] };
    },
  };
}

test("new Runs independently review the result without delegating publication", async () => {
  const database = new AppDatabase(":memory:");
  try {
    let assessmentCalls = 0;
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database), compiledPlan: planner(),
      modelFactory: () => model(() => { assessmentCalls += 1; }) });
    const run = await runs.executeConversation("owner", goal);
    assert.equal(run.status, "completed");
    assert.equal(assessmentCalls, 1);
    const plan = await new PlanRepository(database).getByRun(run.id);
    const assessment = (await new PlanRepository(database).assessments(plan.id))[0];
    assert.equal(assessment?.assessmentMethod, "rule");
    assert.equal(assessment?.approvalPolicy, "execution");
    assert.equal(assessment.reviewActionIds?.length, 1);
    const action = await database.prepare("SELECT kind,metadata_json FROM runtime_actions WHERE id=?").get(assessment.reviewActionIds![0]) as any;
    assert.equal(action.kind, "assessment");
    assert.deepEqual(JSON.parse(action.metadata_json).findings, []);
    const events = await runs.events("owner", run.id);
    const assessed = events.find(event => event.type === "delivery.checked")!;
    assert.equal(assessed.data.approvalPolicy, "execution");
    assert.equal(assessed.data.skillQaPerformed, false);
    const candidate = events.find(event => event.type === "candidate.approved")!;
    assert.equal(candidate.data.approvalPolicy, "execution");
    assert.equal(candidate.data.assessmentMethod, "rule");
    assert.equal(candidate.data.skillQaPerformed, false);
    assert.equal((await new CanonicalRunStateRepository(database).get(run.id)).assessmentMode, "advisory");
  } finally {
    await database.close();
  }
});

for (const assessmentMode of ["advisory", "auto_approve"] as const)
test(assessmentMode + " runs the application validator without the review adapter", async () => {
  const database = new AppDatabase(":memory:");
  try {
    let assessmentCalls = 0;
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, assessmentMode, database, skills: new SkillService(database), compiledPlan: planner(),
      assessorFactory: () => ({ assess: async input => { assessmentCalls += 1; return approvingTestAssessor().assess(input); } }),
      modelFactory: () => model(() => { throw new Error("injected assessor owns this test"); }) });
    const run = await runs.executeConversation("owner", goal);
    assert.equal(run.status, "completed");
    assert.equal(assessmentCalls, 1);
    assert.equal((await new CanonicalRunStateRepository(database).get(run.id)).assessmentMode, assessmentMode);
  } finally {
    await database.close();
  }
});

test("automatic approval requires the admitted contract to evaluate a file delivery fact", async () => {
  const input = {
    runId: "automatic-artifact", planId: "plan", attempt: 1, skills: [],
    step: { id: "artifact", executionBinding: {}, successCriteria: [{
      id: "artifact_path", description: "Artifact exists", source: "task", blocking: true,
    }] },
    evidence: { candidateOutput: "The artifact is ready.", toolCalls: [], modelSteps: 1 },
  } as unknown as StepAssessmentInput;
  await assert.rejects(new AutoApprovedStepAssessor().assess(input), /re-admission is required/);
});

test("automatic publication never contacts the reviewer", async () => {
  const database = new AppDatabase(":memory:");
  try {
    let calls = 0;
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, assessmentMode: "auto_approve", database, skills: new SkillService(database), compiledPlan: planner(),
      modelFactory: () => model(() => { calls++; }) });
    const run = await runs.executeConversation("owner", goal);
    assert.equal(run.status, "completed");
    assert.equal(calls, 0);
    assert.equal((await new CanonicalRunStateRepository(database).get(run.id)).assessmentMode, "auto_approve");
  } finally { await database.close(); }
});

for (const scenario of ["retain", "revise", "malformed", "unavailable", "protocol-then-retain", "protocol-then-revise",
  "fragment-then-retain", "fragment-then-revise"] as const) {
  test("review cannot reject a candidate or trigger recovery: " + scenario, async () => {
    const repair = scenario.includes("-then-");
    const revise = scenario.endsWith("revise");
    const residue = scenario.startsWith("fragment-") ? "线稿效果。" : "<｜begin▁of▁sentence｜>using 工具 is not necessary here; 直接作答即可。";
    const expected = scenario === "fragment-then-revise" ? "97" : "September 97";
    const database = new AppDatabase(":memory:");
    let reviews = 0, executions = 0;
    const adapter = model(() => {});
    try {
      const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database), compiledPlan: planner(),
        modelFactory: () => ({ ...adapter, complete: async (request) => {
          if (request.phase === "assessment") {
            reviews++;
            assert.deepEqual(request.tools.map(tool => tool.name), ["submit_review"]);
            assert.equal(request.reviewRequest, undefined);
            if (scenario === "unavailable") throw new (await import("../src/shared/errors.ts")).AppError("MODEL_ERROR", "timeout", 504);
            return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "advice", name: "submit_review",
              arguments: scenario === "malformed" ? { approved: false } : { findings: [{
                location: "September", observation: "Check month alignment", evidence: "F101", suggestion: "verify or retain",
              }] } }] };
          }
          if (request.phase === "execution") {
            executions++;
            if (executions > 1) assert.equal(request.toolChoice, "required");
            if (executions === 2 && repair) {
              if (scenario === "protocol-then-revise") return { content: "", finishReason: "tool_calls", toolCalls: [
                { id: "submit", name: "submit_step_candidate", arguments: { output: residue } }] };
              return { content: residue, finishReason: "stop", toolCalls: [] };
            }
            if (executions === (repair ? 3 : 2)) {
              assert.ok(request.tools.some(t => t.name === "keep_reviewed_candidate"));
              assert.match(request.runtimeContext!.content, /Check month alignment/);
              if (repair) {
                assert.ok(request.messages.some(m => m.role === "assistant" && m.content.startsWith("September")));
                assert.doesNotMatch(JSON.stringify(request.messages), /using 工具|线稿效果/);
              }
              if (!revise) return { content: "", finishReason: "tool_calls", toolCalls: [
                { id: "keep", name: "keep_reviewed_candidate", arguments: {} }] };
              return { content: "", finishReason: "tool_calls", toolCalls: [
                { id: "revision", name: "submit_step_candidate", arguments: { output: expected } }] };
            }
            return { content: executions === 1 && revise ? "September 96.4" : "September 97",
              finishReason: "stop", toolCalls: [] };
          }
          return adapter.complete(request);
        } }) });
      const run = await runs.executeConversation("owner", goal);
      const events = await runs.events("owner", run.id);
      assert.equal(run.status, "completed", JSON.stringify(events.slice(-2)).slice(0,800));
      assert.equal(run.output, expected);
      assert.equal(reviews, 1);
      assert.equal(executions, repair ? 3 : ["retain", "revise"].includes(scenario) ? 2 : 1);
      assert.equal(events.some(e => ["run.repairing","assessment.incomplete"].includes(e.type)), false);
      assert.deepEqual(events.filter(e => ["candidate.rejected", "candidate.control_rejected"].includes(e.type)).map(e => e.type),
        repair ? ["candidate.control_rejected"] : []);
      if (repair) {
        assert.deepEqual(events.filter(e => e.type === "review.considered").map(e => e.data.disposition),
          [revise ? "revised" : "retained"]);
        assert.doesNotMatch(JSON.stringify(events.map(e => [e.data.output, e.data.content])), /begin▁of|using 工具|线稿效果/);
        assert.deepEqual(events.filter(e => e.type === "terminal.delivery_committed").map(e => e.data.output), [expected]);
      }
      assert.equal(events.filter(e => e.type === "delivery.checked").length, 1);
      assert.equal((await new CanonicalRunStateRepository(database).get(run.id)).gaps.some(g => g.status === "open"), false);
    } finally { await database.close(); }
  });
}

for (const Model of [OpenAICompatibleModel, ResponsesModel]) {
  for (const toolChoiceMode of ["native", "constrained-as-auto"] as const) {
    test(`${Model.name} / ${toolChoiceMode}: unselected streaming text cannot replace a reviewed draft`, async t => {
      const draft = "First complete answer.";
      const fragment = "线稿效果。";
      const events: RuntimeEvent[] = [];
      let requests = 0;
      t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
        requests++;
        const wire = JSON.parse(String(init?.body));
        assert.equal(wire.tool_choice, toolChoiceMode === "native" ? "required" : "auto");
        assert.deepEqual(wire.tools.map((tool: any) => tool.function?.name ?? tool.name).sort(),
          ["keep_reviewed_candidate", "submit_step_candidate"]);
        const prompt = JSON.stringify(wire);
        assert.ok(prompt.includes(draft) && prompt.includes("Check the draft") && !prompt.includes(fragment));
        const deltas = Model === ResponsesModel
          ? [{ type: "response.output_text.delta", delta: fragment },
            { type: "response.completed", response: { id: "resp", status: "completed",
              output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: fragment }] }] } }]
          : [{ choices: [{ index: 0, delta: { content: fragment }, finish_reason: "stop" }] }];
        return new Response(deltas.map(data => `data: ${JSON.stringify(data)}\n\n`).join("") + "data: [DONE]\n\n",
          { headers: { "content-type": "text/event-stream" } });
      });
      const runId = "review-decision";
      const pending = runAgentLoop({
        runId, input: goal, systemPrompt: "Answer the request.", maxSteps: 6, deferFailureReport: true,
        firstCandidate: { content: draft, finishReason: "stop", toolCalls: [] },
        grant: createCapabilityGrant({ actorUserId: "owner", runId, depth: 0, allowedSkillIds: [], allowedToolNames: [] }),
        tools: new ToolRegistry([]), emit: event => { events.push(event); },
        model: new Model({ baseUrl: "https://provider.example.test/v1", apiKey: "fixture", model: "fixture",
          ...TEST_MODEL_LIMITS, toolChoiceMode, maxAttempts: 1 }),
        evaluateCandidate: async context => {
          assert.equal(context.output, draft);
          return { approved: false, feedback: "", advice: { attempt: 1, findings: [
            { location: "draft", observation: "Check the draft", evidence: "source", suggestion: "verify" }] } };
        },
      });
      await assert.rejects(pending, { code: "STEP_NOT_COMPLETED" });
      assert.equal(requests, 2);
      assert.equal(events.filter(e => e.type === "candidate.control_rejected").length, 2);
      assert.ok(!events.some(e => ["assistant.streaming", "review.considered", "candidate.approved"].includes(e.type)));
      assert.ok(!JSON.stringify(events).includes(fragment));
    });
  }
}

test("a persisted legacy Run cannot acquire automatic approval during an upgrade", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const repository = new CanonicalRunStateRepository(database);
    const current = createCanonicalRunState({ runId: "legacy-run", userInput: goal, understanding: understandTask({ objective: goal }), now: 1 });
    const { assessmentMode: _assessmentMode, ...legacy } = current;
    await new RunRepository(database).insertRun({ id: legacy.runId, ownerUserId: "owner", allowDangerousTools: false, input: goal, createdAt: 1 });
    await repository.create(legacy);
    await assert.rejects(repository.commit({ expectedRevision: legacy.revision, state: {
      ...legacy, assessmentMode: "auto_approve", revision: legacy.revision + 1, updatedAt: 2,
    }, reason: "host_upgrade" }), /cannot change its completion assessment mode/);
  } finally {
    await database.close();
  }
});

test("an applied method amendment does not change the formal review goal", () => {
  const understanding = understandTask({ objective: goal });
  const initial = createCanonicalRunState({ runId: "method-change", userInput: goal, understanding, now: 1 });
  const amended = amendCanonicalIntent(initial, {
    messageId: "switch-method", seq: 1, text: "Use the backup source.", explanation: "Method change",
    understanding, requiredToolSourceIds: ["backup"],
  }, 2);
  assert.equal(reviewGoal(amended), reviewGoal(initial));
});

test("review budgets survive a replacement and a reopened database, and only a changed target starts a new scope", async t => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const directory = await mkdtemp(join(tmpdir(), "review-budget-"));
  const path = join(directory, "run.sqlite");
  let database = new AppDatabase(path);
  t.after(async () => { await database.close(); await rm(directory, { recursive: true, force: true }); });
  const deliverables = ["a", "b"].map(targetId => ({ targetId, purpose: targetId, expectedArtifactCount: 1,
    action: "create" as const, kind: "document" as const, format: "txt", surface: "workspace_artifact" as const }));
  const understanding = (items = deliverables) => understandTask({ objective: goal, resolvedTaskIntent: {
    schema: "agentloop.conversationTaskIntent/v1", operation: "create_artifact", requiresExecution: true, deliverables: items,
  } });
  const step = (stepId: string) => ({ stepId, targetIds: ["a", "b"], status: "running" as const, evidenceRefs: [], updatedAt: 1 });
  const initial = { ...createCanonicalRunState({ runId: "review-budget", userInput: goal, understanding: understanding(), now: 1 }),
    steps: { original: step("original") } };
  await new RunRepository(database).insertRun({ id: initial.runId, ownerUserId: "owner", allowDangerousTools: false, input: goal, createdAt: 1 });
  await new CanonicalRunStateRepository(database).create(initial);
  let actions = new RuntimeActionRepository(database);
  const first = (await actions.reviewBudget(initial, "original", { candidate: "draft", basis: "version1" })).request!;
  assert.deepEqual(first.targetIds, ["a", "b"]);
  const dispatch = (stepId: string, request: typeof first, findings: any[] = []) => actions.execute({
    runId: initial.runId, stepId, kind: "assessment", deadlineMs: 1000, metadata: { reviewRequest: request }, reviewReceipt: () => findings,
  }, async () => undefined);
  await dispatch("original", first, [{ location: "a", observation: "Check value", evidence: "receipt", suggestion: "Recheck" }]);
  const amended = { ...amendCanonicalIntent(initial, { messageId: "method", seq: 1, text: "Use the backup.",
    explanation: "Method only", understanding: understanding() }), steps: { replacement: step("replacement") } };
  await new CanonicalRunStateRepository(database).commit({ expectedRevision: initial.revision, state: amended, reason: "method replacement" });
  await database.close();
  database = new AppDatabase(path);
  actions = new RuntimeActionRepository(database);
  const current = await new CanonicalRunStateRepository(database).get(initial.runId);
  assert.deepEqual((await actions.reviewBudget(current, "replacement")).priorAdviceBases, ["version1"]);
  for (const proposed of [
    { candidate: "new draft", basis: "version2" },
    { candidate: "new draft", basis: "version1", followupRequested: true as const },
    { candidate: "draft", basis: "version2", followupRequested: true as const },
  ]) assert.equal((await actions.reviewBudget(current, "replacement", proposed)).request, undefined);
  const followup = (await actions.reviewBudget(current, "replacement", { candidate: "new draft", basis: "version2", followupRequested: true })).request!;
  assert.equal(followup.attempt, 2);
  await dispatch("replacement", followup);
  assert.equal((await actions.reviewBudget(current, "replacement", { candidate: "third", basis: "version3", followupRequested: true })).request, undefined);
  const recommended = amendCanonicalIntent(current, { messageId: "advice", seq: 2, text: "Keep both files.",
    explanation: "Encoding preference only", understanding: understanding([{ ...deliverables[0]!, recommendedFormat: "csv" }, deliverables[1]!]) });
  assert.equal((await actions.reviewBudget(recommended, "replacement", { candidate: "same targets", basis: "version3" })).request, undefined);
  const changed = amendCanonicalIntent(current, { messageId: "change-a", seq: 2, text: "Use CSV for a.",
    explanation: "Change a only", understanding: understanding([{ ...deliverables[0]!, format: "csv" }, deliverables[1]!]) });
  assert.deepEqual((await actions.reviewBudget(changed, "replacement", { candidate: "new a", basis: "version3" })).request?.targetIds, ["a"]);
});
