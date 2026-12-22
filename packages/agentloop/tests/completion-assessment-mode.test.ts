import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { HOST_WORK_POLICY } from "../src/runtime/work-policy.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { AppDatabase } from "../src/storage/database.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { PlanRepository } from "../src/planning/plan-repository.ts";
import { RunRepository } from "../src/storage/repositories/run-repository.ts";
import { CanonicalRunStateRepository } from "../src/runtime/canonical-run-state-repository.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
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
      taskIntent: { deliverables: [], operation: "analysis" },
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
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: HOST_WORK_POLICY }, database, skills: new SkillService(database), compiledPlan: planner(),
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
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: HOST_WORK_POLICY }, assessmentMode, database, skills: new SkillService(database), compiledPlan: planner(),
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
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: HOST_WORK_POLICY }, assessmentMode: "auto_approve", database, skills: new SkillService(database), compiledPlan: planner(),
      modelFactory: () => model(() => { calls++; }) });
    const run = await runs.executeConversation("owner", goal);
    assert.equal(run.status, "completed");
    assert.equal(calls, 0);
    assert.equal((await new CanonicalRunStateRepository(database).get(run.id)).assessmentMode, "auto_approve");
  } finally { await database.close(); }
});

for (const scenario of ["retain", "revise", "malformed", "unavailable"] as const) {
  test("review cannot reject a candidate or trigger recovery: " + scenario, async () => {
    const database = new AppDatabase(":memory:");
    let reviews = 0, executions = 0;
    const adapter = model(() => {});
    try {
      const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: HOST_WORK_POLICY }, database, skills: new SkillService(database), compiledPlan: planner(),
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
            if (executions === 2) {
              assert.ok(request.tools.some(t => t.name === "keep_reviewed_candidate"));
              assert.match(request.runtimeContext!.content, /Check month alignment/);
              if (scenario === "retain") return { content: "", finishReason: "tool_calls", toolCalls: [
                { id: "keep", name: "keep_reviewed_candidate", arguments: {} }] };
            }
            return { content: executions === 1 && scenario === "revise" ? "September 96.4" : "September 97",
              finishReason: "stop", toolCalls: [] };
          }
          return adapter.complete(request);
        } }) });
      const run = await runs.executeConversation("owner", goal);
      const events = await runs.events("owner", run.id);
      assert.equal(run.status, "completed", JSON.stringify(events.slice(-2)).slice(0,800));
      assert.match(run.output!, /September 97/);
      assert.equal(reviews, 1);
      assert.equal(executions, ["retain", "revise"].includes(scenario) ? 2 : 1);
      assert.equal(events.some(e => ["candidate.rejected","run.repairing","assessment.incomplete"].includes(e.type)), false);
      assert.equal(events.filter(e => e.type === "delivery.checked").length, 1);
      assert.equal((await new CanonicalRunStateRepository(database).get(run.id)).gaps.some(g => g.status === "open"), false);
    } finally { await database.close(); }
  });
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
