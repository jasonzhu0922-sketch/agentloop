import { registeredTestTools } from "./registered-runtime-tools.ts";
import { readLoopStepFrame } from "./fixtures/prompt-context.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import { admitPlan } from "../src/planning/admission.ts";
import { compilePlanDraft, ModelPlanner } from "../src/planning/planner.ts";
import { ModelStepAssessor } from "../src/planning/assessor.ts";
import { goalCriterionBasis } from "../src/planning/criterion-basis.ts";
import { bindCanonicalPlan, createCanonicalRunState, recordCanonicalAssessment, startCanonicalStep } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { runAgentLoop } from "../src/runtime/agent-loop.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";
import { ModelRecoveryPlanner } from "../src/runtime/recovery-planning.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { installAssessmentProfileSchema } from "../src/storage/assessment-profile-schema.ts";
import type { SqlConnection, SqlDialect } from "../src/storage/connection.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { singleStepTestPlanner, approvingTestAssessor, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";
import { HUMAN_LOOP_TOOL_NAME } from "../src/tools/human-loop-tool.ts";
import { AppError } from "../src/shared/errors.ts";

test("planning failure waits and resumes the same Run after reopening the database", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agentloop-planning-resume-"));
  const path = join(directory, "runtime.db");
  let database = new AppDatabase(path);
  let planningCalls = 0;
  let modelCalls = 0;
  let memoryCommits = 0;
  const model = { limits: TEST_MODEL_LIMITS, complete: async () => {
    modelCalls += 1;
    return { content: "The completed result.", finishReason: "stop" as const, toolCalls: [] };
  } };
  const base = singleStepTestPlanner();
  const createService = () => new RunService({ database, workspaceRoot: directory, skills: new SkillService(database),
    memory: { name: "recovery-memory", commitExplicit: async () => { memoryCommits += 1; return { kind: "not_applicable" }; },
      recall: async () => undefined, enqueueSettlement: async () => ({ kind: "enqueued", settlementJobId: "test", enqueuedAt: 1 }) },
    modelFactory: () => model, assessorFactory: () => approvingTestAssessor(),
    plannerFactory: () => ({ plan: async (task, _signal, emit) => {
      planningCalls += 1;
      await emit?.({ type: "planning.started", data: { maxPlanningTurns: 1 } });
      await emit?.({ type: "planning.turn.started", data: { turn: 1 } });
      if (planningCalls === 1) throw new AppError("PLANNING_ERROR", "Cannot produce a valid plan", 422);
      return await base.plan(task);
    } }),
  });
  try {
    let runs = createService();
    const started = await runs.execute("owner", "Answer the requested question.");
    assert.equal(started.status, "running");
    const request = await runs.currentHumanLoop("owner", started.id);
    assert.equal(request?.origin, "planner");
    await database.close();
    database = new AppDatabase(path);
    runs = createService();
    const responses = await Promise.allSettled([
      runs.respondHumanLoop("owner", started.id, request!.id, true, request!.revision),
      runs.respondHumanLoop("owner", started.id, request!.id, true, request!.revision),
    ]);
    assert.equal(responses.filter((result) => result.status === "fulfilled").length, 1);
    for (let attempt = 0; attempt < 200 && (await runs.get("owner", started.id)).status === "running"; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const finished = await runs.get("owner", started.id);
    assert.equal(finished.status, "completed");
    assert.equal(finished.output, "The completed result.");
    assert.equal(planningCalls, 2);
    assert.equal(modelCalls, 1);
    assert.equal(memoryCommits, 1);
    const budget = await database.prepare("SELECT used_turns, max_turns FROM run_planning_budgets WHERE run_id = ?")
      .get<{ used_turns: number; max_turns: number }>(started.id);
    assert.deepEqual({ ...budget }, { used_turns: 2, max_turns: 2 });
    const events = await runs.events("owner", started.id);
    assert.equal(events.filter((event) => event.type === "run.started").length, 1);
    assert.equal(events.filter((event) => event.type === "canonical_run_state.initialized").length, 1);
    assert.equal(events.filter((event) => event.type === "run.completed").length, 1);
  } finally {
    await database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a safe model stream interrupted after emission enters recovery_required", async () => {
  const database = new AppDatabase(":memory:");
  const streamReceipt = {
    schema: "agentloop.modelStreamReceipt/v1",
    transport: "sse",
    httpStatus: 200,
    rawBytes: 128,
    rawSha256: "a".repeat(64),
    readChunkCount: 2,
    sseEventCount: 1,
    jsonEventCount: 1,
    nonJsonEventCount: 0,
    doneEventCount: 0,
    unrecognizedJsonEventCount: 0,
    unterminatedFinalEventBytes: 0,
    finishReasonObserved: false,
    sinkEmissionObserved: true,
    observedDeltaFields: ["content"],
    anomalyReasons: ["stream_consumption_failed"],
  };
  const model = {
    limits: TEST_MODEL_LIMITS,
    complete: async () => ({ content: "unused", finishReason: "stop" as const, toolCalls: [] }),
    streamComplete: async (_request: import("../src/runtime/contracts.ts").ModelInvocation, sink: import("../src/runtime/contracts.ts").ModelStreamSink) => {
      await sink({ type: "text_delta", text: "partial" });
      throw new AppError("MODEL_ERROR", "Model provider returned an unreadable streaming response", 502, {
        streamFailureStage: "read",
        streamReceipt,
      });
    },
  };
  try {
    const runs = new RunService({
      database,
      skills: new SkillService(database),
      modelFactory: () => model,
      plannerFactory: singleStepTestPlanner,
      assessorFactory: () => approvingTestAssessor(),
    });
    const run = await runs.execute("owner", "Produce the requested result.");
    assert.equal(run.status, "running");
    const recovery = await runs.recoveryForRun("owner", run.id);
    assert.equal(recovery.state?.state, "waiting_recovery");
    assert.equal(recovery.action?.kind, "recovery_review");
    assert.equal(recovery.action?.kind, "recovery_review");
    assert.equal(recovery.action?.metadata.reason, "model_stream_interrupted");
    const actions = await runs.actionsForRun("owner", run.id);
    assert.equal(actions.filter((action) => action.kind === "model_turn" && action.state === "failed").length, 1);
    assert.equal(actions.filter((action) => action.kind === "recovery_review" && action.state === "recovery_required").length, 1);
    const events = await runs.events("owner", run.id);
    assert.equal(events.some((event) => event.type === "run.recovery_required"), true);
    assert.equal(events.some((event) => event.type === "run.failed"), false);
    assert.equal(events.some((event) => event.type === "failure_report.generated"), false);
  } finally {
    await database.close();
  }
});

test("safe model stream recovery resumes the interrupted Step from committed evidence", async () => {
  const database = new AppDatabase(":memory:");
  let streamCalls = 0;
  const streamReceipt = {
    schema: "agentloop.modelStreamReceipt/v1",
    transport: "sse",
    httpStatus: 200,
    rawBytes: 128,
    rawSha256: "b".repeat(64),
    readChunkCount: 2,
    sseEventCount: 1,
    jsonEventCount: 1,
    nonJsonEventCount: 0,
    doneEventCount: 0,
    unrecognizedJsonEventCount: 0,
    unterminatedFinalEventBytes: 0,
    finishReasonObserved: false,
    sinkEmissionObserved: true,
    observedDeltaFields: ["content"],
    anomalyReasons: ["stream_consumption_failed"],
  };
  const model = {
    limits: TEST_MODEL_LIMITS,
    complete: async () => ({ content: "unused", finishReason: "stop" as const, toolCalls: [] }),
    streamComplete: async (_request: import("../src/runtime/contracts.ts").ModelInvocation, sink: import("../src/runtime/contracts.ts").ModelStreamSink) => {
      streamCalls += 1;
      if (streamCalls === 1) {
        await sink({ type: "text_delta", text: "partial" });
        throw new AppError("MODEL_ERROR", "Model provider returned an unreadable streaming response", 502, {
          streamFailureStage: "read",
          streamReceipt,
        });
      }
      await sink({ type: "text_delta", text: "recovered" });
      return { content: "recovered", finishReason: "stop" as const, toolCalls: [] };
    },
  };
  try {
    const runs = new RunService({
      database,
      skills: new SkillService(database),
      modelFactory: () => model,
      plannerFactory: singleStepTestPlanner,
      assessorFactory: () => approvingTestAssessor(),
      recoveryPlannerFactory: () => ({
        decide: async (input) => ({
          actionId: input.action.id,
          expectedActionRevision: input.action.revision,
          decision: "resume_step" as const,
          rationale: "The model turn has no committed external effect and can be replayed safely.",
          evidenceRefs: [],
        }),
      }),
    });
    const paused = await runs.execute("owner", "Produce the requested result.");
    assert.equal(paused.status, "running");
    const advanced = await runs.advanceRecovery("owner", paused.id);
    assert.equal(advanced.state?.state, "ready_to_resume");
    const resumed = await runs.resumeRecovery("owner", paused.id);
    assert.equal(resumed.status, "completed", resumed.output);
    assert.equal(resumed.output, "recovered");
    assert.equal(streamCalls, 2);
    const events = await runs.events("owner", paused.id);
    assert.equal(events.some((event) => event.type === "recovery.resume_started"), true);
    assert.equal(events.some((event) => event.type === "run.completed" && event.data.recovered === true), true);
  } finally {
    await database.close();
  }
});

test("two delivery targets execute in separate Rounds and final Result aggregates both Round Results", async () => {
  const database = new AppDatabase(":memory:");
  let planningCalls = 0;
  let executionCalls = 0;
  let sawPriorRoundBinding = false;
  try {
    const goal = "请分别给出交付 A 和交付 B。";
    const model = { limits: TEST_MODEL_LIMITS, complete: async (request: import("../src/runtime/contracts.ts").ModelInvocation) => {
      if (request.runId.startsWith("conversation-turn:")) return { content: "", finishReason: "tool_calls" as const, toolCalls: [{
        id: "resolve-two-targets", name: "resolve_conversation_turn", arguments: {
          mode: "execute", relation: "new_goal", inputMode: "none", effectiveGoal: goal,
          taskIntent: { operation: "analysis", deliverables: [], conversationOutputs: ["交付 A", "交付 B"] },
          evidenceStrategy: "none", sourceBinding: { mode: "none", visibleDirectoryIds: [] }, userConstraints: [],
          memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
        },
      }] };
      executionCalls += 1;
      return { content: `deliverable-${executionCalls}`, finishReason: "stop" as const, toolCalls: [] };
    } };
    const runs = new RunService({ database, skills: new SkillService(database), modelFactory: () => model,
      assessorFactory: () => approvingTestAssessor(), plannerFactory: () => ({ plan: async (task, _signal, emit) => {
        planningCalls += 1;
        await emit?.({ type: "planning.started", data: { maxPlanningTurns: 1 } });
        await emit?.({ type: "planning.turn.started", data: { turn: 1 } });
        if (task.targetScopeIds !== undefined) {
          assert.deepEqual(task.targetScopeIds, ["answer-1"]);
          assert.equal(task.roundResultBindings?.length, 1);
          assert.equal(task.priorRoundResult?.schema, "agentloop.roundResultCard/v1");
          assert.equal(task.priorRoundResult?.roundNumber, 1);
          assert.equal(task.priorRoundResult?.planVersion, 1);
          assert.deepEqual(task.priorRoundResult?.decision.openTargetIds, ["answer-1"]);
          assert.equal(task.priorRoundResult?.resultRefs.length, 1);
          sawPriorRoundBinding = true;
        }
        const targetId = task.targetScopeIds?.[0] ?? "answer-0";
        return { goal, shape: "multi_deliverable", selectedSkillIds: [],
          roundScope: { kind: "delivery", targetIds: [targetId], purpose: `Fulfill ${targetId}`, completionBoundary: `Deliver ${targetId}`, continuation: "Complete remaining targets after this delivery." }, steps: [{
          id: `round-${planningCalls}-deliver`, objective: `Fulfill ${targetId}`,
          dependencies: [], role: "deliver", skillIds: [], requiredCapabilities: ["conversation_delivery"], targetIds: [targetId],
          successCriteria: [{ id: `deliver-${targetId}`, description: `Deliver ${targetId}`, source: "task" }],
        }] };
      } }) });
    const started = await runs.executeConversation("owner", goal);
    for (let attempt = 0; attempt < 400 && (await runs.get("owner", started.id)).status === "running"; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const finished = await runs.get("owner", started.id);
    assert.equal(finished.status, "completed", finished.output);
    assert.equal(planningCalls, 2);
    assert.equal(executionCalls, 2);
    assert.equal(sawPriorRoundBinding, true);
    const rounds = await database.prepare("SELECT round_number, status, plan_id FROM run_rounds WHERE run_id = ? ORDER BY round_number")
      .all<{ round_number: number; status: string; plan_id: string }>(started.id);
    assert.equal(rounds.length, 2);
    assert.deepEqual(rounds.map((round) => ({ round: round.round_number, status: round.status })), [
      { round: 1, status: "completed" }, { round: 2, status: "completed" },
    ]);
    const resultRows = await database.prepare("SELECT result_json FROM run_round_results WHERE run_id = ? ORDER BY round_number")
      .all<{ result_json: string }>(started.id);
    assert.equal(resultRows.length, 2);
    const roundResults = resultRows.map((row) => JSON.parse(row.result_json));
    assert.deepEqual(roundResults.map((result) => result.decision.kind), ["next_round", "complete_goal"]);
    assert.equal(roundResults[0].decision.openTargetIds[0], "answer-1");
    assert.deepEqual((await runs.roundHistory("owner", started.id)).map((round) => ({
      roundNumber: round.roundNumber, status: round.status, decision: round.result?.decision.kind,
    })), [
      { roundNumber: 1, status: "completed", decision: "next_round" },
      { roundNumber: 2, status: "completed", decision: "complete_goal" },
    ]);
    const outcome = await database.prepare("SELECT result_json FROM run_outcomes WHERE run_id = ?").get<{ result_json: string }>(started.id);
    const finalResult = JSON.parse(outcome!.result_json);
    assert.equal(finalResult.kind, "run");
    assert.equal(finalResult.inputs.length, 2);
    assert.deepEqual(new Set(finalResult.inputs.map((ref: { resultId: string }) => ref.resultId)),
      new Set(roundResults.flatMap((result) => result.steps.map((step: { result: { resultId: string } }) => step.result.resultId))));
  } finally { await database.close(); }
});

test("next-Round planning failure waits and resumes the same Run", async () => {
  const database = new AppDatabase(":memory:");
  let planningCalls = 0;
  let executionCalls = 0;
  let failedNextRound = false;
  const goal = "请分别给出交付 A 和交付 B。";
  try {
    const model = { limits: TEST_MODEL_LIMITS, complete: async (request: import("../src/runtime/contracts.ts").ModelInvocation) => {
      if (request.runId.startsWith("conversation-turn:")) return { content: "", finishReason: "tool_calls" as const, toolCalls: [{
        id: "resolve-two-targets", name: "resolve_conversation_turn", arguments: {
          mode: "execute", relation: "new_goal", inputMode: "none", effectiveGoal: goal,
          taskIntent: { operation: "analysis", deliverables: [], conversationOutputs: ["交付 A", "交付 B"] },
          evidenceStrategy: "none", sourceBinding: { mode: "none", visibleDirectoryIds: [] }, userConstraints: [],
          memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
        },
      }] };
      executionCalls += 1;
      return { content: `deliverable-${executionCalls}`, finishReason: "stop" as const, toolCalls: [] };
    } };
    const runs = new RunService({ database, skills: new SkillService(database), modelFactory: () => model,
      assessorFactory: () => approvingTestAssessor(), plannerFactory: () => ({ plan: async (task, _signal, emit) => {
        planningCalls += 1;
        await emit?.({ type: "planning.started", data: { maxPlanningTurns: 1 } });
        await emit?.({ type: "planning.turn.started", data: { turn: 1 } });
        if (task.targetScopeIds !== undefined && !failedNextRound) {
          failedNextRound = true;
          throw new AppError("PLANNING_ERROR", "next-round plan failed", 422);
        }
        const targetId = task.targetScopeIds?.[0] ?? "answer-0";
        return { goal, shape: "multi_deliverable", selectedSkillIds: [],
          roundScope: { kind: "delivery", targetIds: [targetId], purpose: `Fulfill ${targetId}`, completionBoundary: `Deliver ${targetId}`, continuation: "Complete remaining targets after this delivery." }, steps: [{
          id: `round-${planningCalls}-deliver`, objective: `Fulfill ${targetId}`,
          dependencies: [], role: "deliver", skillIds: [], requiredCapabilities: ["conversation_delivery"], targetIds: [targetId],
          successCriteria: [{ id: `deliver-${targetId}`, description: `Deliver ${targetId}`, source: "task" }],
        }] };
      } }) });
    const started = await runs.executeConversation("owner", goal);
    let request = await runs.currentHumanLoop("owner", started.id);
    for (let attempt = 0; attempt < 200 && request === undefined; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      request = await runs.currentHumanLoop("owner", started.id);
    }
    assert.equal(request?.origin, "planner");
    assert.equal((await runs.get("owner", started.id)).status, "running");
    const waitingRecovery = await database.prepare("SELECT state, resume_attempts FROM run_planning_recovery WHERE run_id = ?")
      .get<{ state: string; resume_attempts: number }>(started.id);
    assert.deepEqual({ ...waitingRecovery }, { state: "waiting", resume_attempts: 0 });
    assert.equal((await runs.events("owner", started.id)).some((event) => event.type === "round.next.failed" && event.data.recoverable === true), true);
    await runs.respondHumanLoop("owner", started.id, request!.id, true, request!.revision);
    for (let attempt = 0; attempt < 400 && (await runs.get("owner", started.id)).status === "running"; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal((await runs.get("owner", started.id)).status, "completed");
    assert.equal(planningCalls, 3);
    assert.equal(executionCalls, 2);
    assert.deepEqual((await runs.roundHistory("owner", started.id)).map((round) => round.status), ["completed", "completed"]);
    assert.equal((await database.prepare("SELECT state FROM run_planning_recovery WHERE run_id = ?").get<{ state: string }>(started.id))?.state, "completed");
  } finally {
    await database.close();
  }
});

test("intent clarification resumes the original Run without changing its frozen clock", async () => {
  const database = new AppDatabase(":memory:");
  const goal = "Explain the requested result.";
  let resolverCalls = 0;
  let clockValue = Date.parse("2026-11-05T00:00:00Z");
  try {
    const model = { limits: TEST_MODEL_LIMITS, complete: async (request: import("../src/runtime/contracts.ts").ModelInvocation) => {
      if (request.runId.startsWith("conversation-turn:")) {
        resolverCalls += 1;
        if (resolverCalls === 1) return { content: "", finishReason: "tool_calls" as const, toolCalls: [
          { id: "clarify", name: "clarify_goal", arguments: { subject: "result", question: "Which result should I explain?", rationale: "The requested result is unspecified." } }] };
        assert.match(request.runtimeContext?.content ?? "", /2026-11-05T00:00:00/);
        return { content: "", finishReason: "tool_calls" as const, toolCalls: [{ id: "intent", name: "resolve_conversation_turn", arguments: {
          mode: "execute", relation: "new_goal", inputMode: "none", effectiveGoal: goal,
          taskIntent: { deliverables: [], operation: "answer" },
          evidenceStrategy: "none", sourceBinding: { mode: "none", visibleDirectoryIds: [] }, userConstraints: [],
          memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
        } }] };
      }
      return { content: "Completed answer.", finishReason: "stop" as const, toolCalls: [] };
    } };
    const runs = new RunService({ database, skills: new SkillService(database), modelFactory: () => model,
      clock: () => clockValue, timeZone: "UTC", plannerFactory: () => singleStepTestPlanner(), assessorFactory: () => approvingTestAssessor() });
    const run = await runs.executeConversation("owner", goal);
    const request = await runs.currentHumanLoop("owner", run.id);
    assert.equal(request?.origin, "planner");
    clockValue += 86_400_000;
    await runs.respondHumanLoop("owner", run.id, request!.id, { answer: "Explain the sum." }, request!.revision);
    for (let attempt = 0; attempt < 200 && (await runs.get("owner", run.id)).status === "running"; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal((await runs.get("owner", run.id)).status, "completed");
    assert.equal(resolverCalls, 2);
    const budget = await database.prepare("SELECT used_turns, max_turns FROM run_intent_budgets WHERE run_id = ?")
      .get<{ used_turns: number; max_turns: number }>(run.id);
    assert.deepEqual({ ...budget }, { used_turns: 2, max_turns: 4 });
  } finally { await database.close(); }
});

test("an interrupted claimed planning recovery resumes after reconciliation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agentloop-planning-reconcile-"));
  const path = join(directory, "runtime.db");
  let database = new AppDatabase(path);
  let planningCalls = 0;
  const model = { limits: TEST_MODEL_LIMITS, complete: async () => ({ content: "Recovered.", finishReason: "stop" as const, toolCalls: [] }) };
  const base = singleStepTestPlanner();
  const createService = () => new RunService({ database, workspaceRoot: directory, skills: new SkillService(database),
    modelFactory: () => model, assessorFactory: () => approvingTestAssessor(),
    plannerFactory: () => ({ plan: async (task, _signal, emit) => {
      planningCalls += 1;
      await emit?.({ type: "planning.started", data: { maxPlanningTurns: 1 } });
      await emit?.({ type: "planning.turn.started", data: { turn: 1 } });
      if (planningCalls === 1) throw new AppError("PLANNING_ERROR", "Transient planning failure", 422);
      return await base.plan(task);
    } }),
  });
  try {
    let runs = createService();
    const run = await runs.execute("owner", "Answer the question.");
    const request = await runs.currentHumanLoop("owner", run.id);
    assert.equal(request?.origin, "planner");
    (runs as unknown as { resumePlanningRun: () => Promise<void> }).resumePlanningRun = async () => {};
    await runs.respondHumanLoop("owner", run.id, request!.id, true, request!.revision);
    await database.close();
    database = new AppDatabase(path);
    runs = createService();
    assert.equal(await runs.reconcileInterruptedRuns([run.id]), 1);
    for (let attempt = 0; attempt < 200 && (await runs.get("owner", run.id)).status === "running"; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal((await runs.get("owner", run.id)).status, "completed");
    const events = await runs.events("owner", run.id);
    assert.equal(events.filter((event) => event.type === "planning.final_admission.failed").length, 0);
    assert.equal(events.filter((event) => event.type === "run.completed").length, 1);
  } finally { await database.close(); await rm(directory, { recursive: true, force: true }); }
});

test("cancellation during planning recovery cannot admit a late Plan", async () => {
  const database = new AppDatabase(":memory:");
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  try {
    const model = { limits: TEST_MODEL_LIMITS, complete: async () => ({ content: "done", finishReason: "stop" as const, toolCalls: [] }) };
    const base = singleStepTestPlanner();
    const runs = new RunService({ database, skills: new SkillService(database), modelFactory: () => model,
      plannerFactory: () => ({ plan: async (task, _signal, emit) => {
        await emit?.({ type: "planning.started", data: { maxPlanningTurns: 1 } });
        await emit?.({ type: "planning.turn.started", data: { turn: 1 } });
        if (++calls === 1) throw new AppError("PLANNING_ERROR", "plan failed", 422);
        entered();
        await blocked;
        return await base.plan(task);
      } }), assessorFactory: () => approvingTestAssessor() });
    const run = await runs.execute("owner", "Answer the question.");
    const request = await runs.currentHumanLoop("owner", run.id);
    await runs.respondHumanLoop("owner", run.id, request!.id, true, request!.revision);
    await started;
    await runs.cancel("owner", run.id);
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal((await runs.get("owner", run.id)).status, "cancelled");
    const plans = await database.prepare("SELECT id FROM plans WHERE run_id = ?").all(run.id);
    assert.equal(plans.length, 0);
    assert.equal((await runs.events("owner", run.id)).some((event) => event.type === "run.completed"), false);
  } finally { release?.(); await database.close(); }
});

for (const mode of ["unrelated-update", "selected-update", "revoked", "added", "legacy-versions"] as const) test(`planning recovery rebases its current authorized Skill catalog after reopen: ${mode}`, async () => {
  const directory = await mkdtemp(join(tmpdir(), "planning-catalog-"));
  const path = join(directory, "state.sqlite");
  let database = new AppDatabase(path), calls = 0, executions = 0;
  let selectedId = "", addedId = "", revoked = false;
  const { createHash } = await import("node:crypto");
  const createService = () => {
    const skills = new SkillService(database, { selectVisibleSkills: async ({ skills }) => revoked ? skills.filter(skill => skill.id !== selectedId) : skills });
    const runs = new RunService({ database, skills, workspaceRoot: directory, maxSteps: 3,
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        executions++;
        if (!request.messages.some(message => message.role === "tool" && message.name === "load_skill")) return {
          content: "", finishReason: "tool_calls", toolCalls: [{ id: "load-current", name: "load_skill", arguments: { name: "sample-skill" } }],
        };
        const body = request.systemPrompt + "\n" + request.runtimeContext?.content;
        assert.match(body, mode === "selected-update" ? /CURRENT_SKILL_BODY/ : /ORIGINAL_SKILL_BODY/);
        if (mode === "selected-update") assert.doesNotMatch(body, /ORIGINAL_SKILL_BODY/);
        return { content: "The supplied answer.", finishReason: "stop", toolCalls: [] };
      } }), assessorFactory: () => approvingTestAssessor(),
      plannerFactory: () => ({ plan: async (task, _signal, emit) => {
        calls++;
        await emit?.({ type: "planning.started", data: { maxPlanningTurns: 1 } });
        await emit?.({ type: "planning.turn.started", data: { turn: 1 } });
        if (calls === 1) throw new AppError("PLANNING_ERROR", "Controlled initial draft rejection", 422);
        assert.ok(!task.availableSkills.some(skill => skill.id === addedId && addedId));
        if (mode === "revoked") {
          assert.ok(!task.availableSkills.some(skill => skill.id === selectedId));
          const proposal = await singleStepTestPlanner().plan(task);
          return { ...proposal, selectedSkillIds: [selectedId], steps: proposal.steps.map(step => ({ ...step, skillIds: [selectedId] })) };
        }
        assert.equal(task.availableSkills.find(skill => skill.id === selectedId)?.instructions,
          mode === "selected-update" ? "CURRENT_SKILL_BODY" : "ORIGINAL_SKILL_BODY");
        return singleStepTestPlanner().plan({ ...task, availableSkills: task.availableSkills.filter(skill => skill.id === selectedId) });
      } }),
    });
    return { skills, runs };
  };
  try {
    let { skills, runs } = createService();
    selectedId = (await skills.create("owner", { name: "sample-skill", description: "Answer the supplied question", instructions: "ORIGINAL_SKILL_BODY" })).id;
    const unused = await skills.create("owner", { name: "unused-style", description: "Unrelated style", instructions: "Old style" });
    const run = await runs.execute("owner", "Use sample-skill to answer the supplied question.");
    const request = await runs.currentHumanLoop("owner", run.id);
    assert.ok(request);
    if (mode === "unrelated-update" || mode === "selected-update") {
      const body = mode === "selected-update" ? "CURRENT_SKILL_BODY" : "New unrelated style";
      await database.prepare("UPDATE skills SET instructions = ?, content_hash = ?, version = version + 1 WHERE id = ?")
        .run(body, createHash("sha256").update(body).digest("hex"), mode === "selected-update" ? selectedId : unused.id);
    }
    if (mode === "revoked") revoked = true;
    if (mode === "added") addedId = (await skills.create("owner", { name: "new-skill", description: "Newly authorized after this Run", instructions: "Must not enter old Run" })).id;
    if (mode === "legacy-versions") {
      const row = await database.prepare("SELECT context_json FROM run_planning_recovery WHERE run_id = ?").get<{ context_json: string }>(run.id);
      const context = JSON.parse(row!.context_json); delete context.skillVersions;
      await database.prepare("UPDATE run_planning_recovery SET context_json = ? WHERE run_id = ?").run(JSON.stringify(context), run.id);
    }
    await database.close(); database = new AppDatabase(path);
    ({ runs } = createService());
    await runs.respondHumanLoop("owner", run.id, request.id, true, request.revision);
    await runs.whenRunIdle(run.id);
    const result = await runs.get("owner", run.id);
    assert.equal(result.status, mode === "revoked" ? "failed" : "completed", JSON.stringify((await runs.events("owner", run.id)).filter(event => /failed|rejected/.test(event.type))));
    assert.equal(calls, 2, "a directory change does not add or reset planning attempts");
    assert.equal(executions, mode === "revoked" ? 0 : 1, "only an authorized current version reaches the first execution request");
    const events = await runs.events("owner", run.id);
    assert.ok(!events.some(event => event.type === "run.failed" && String(event.data.message).includes("recorded versions")));
    if (mode !== "added") assert.equal(events.filter(event => event.type === "planning.catalog.rebased").length, 1);
    const row = await database.prepare("SELECT context_json FROM run_planning_recovery WHERE run_id = ?").get<{ context_json: string }>(run.id);
    const context = JSON.parse(row!.context_json);
    assert.ok(!context.allowedSkillIds.includes(addedId));
    if (mode === "revoked") assert.ok(!context.allowedSkillIds.includes(selectedId));
    const budget = await database.prepare("SELECT used_turns, max_turns FROM run_planning_budgets WHERE run_id = ?")
      .get<{ used_turns: number; max_turns: number }>(run.id);
    assert.deepEqual({ ...budget }, { used_turns: 2, max_turns: 2 });
  } finally { await database.close(); await rm(directory, { recursive: true, force: true }); }
});

test("failed conversation intent resolution preserves its own bounded model-call budget", async () => {
  const database = new AppDatabase(":memory:");
  let calls = 0;
  try {
    const model = { limits: TEST_MODEL_LIMITS, complete: async () => {
      calls += 1;
      return { content: "", finishReason: "stop" as const, toolCalls: [] };
    } };
    const runs = new RunService({ database, skills: new SkillService(database), modelFactory: () => model });
    const runId = (await runs.executeConversation("owner", "Prepare a report from the requested data.").catch(error => runs.get("owner", error.details.runId))).id;
    assert.ok(runId);
    const budget = await database.prepare("SELECT max_turns, used_turns FROM run_intent_budgets WHERE run_id = ?")
      .get<{ max_turns: number; used_turns: number }>(runId);
    assert.deepEqual({ ...budget }, { max_turns: 3, used_turns: 2 });
    assert.equal(calls, 2);
    const events = await runs.events("owner", runId);
    assert.equal(events.filter((event) => event.type === "conversation.turn.attempt_started").length, 2);
    assert.deepEqual(events.find((event) => event.type === "planning.intent.failed")?.data,
      { stage: "intent_resolution", errorCode: "PLANNING_ERROR" });
    assert.equal(events.some((event) => event.type === "canonical_run_state.initialized"), false);
    assert.equal((await runs.get("owner", runId)).status, "failed");
    assert.equal((await runs.currentHumanLoop("owner", runId))?.origin, undefined);
  } finally {
    await database.close();
  }
});

test("a truncated initial Plan stops before execution with durable diagnostics and a bounded budget", async () => {
  const database = new AppDatabase(":memory:"); let calls = 0;
  try {
    const model = { limits: TEST_MODEL_LIMITS, complete: async () => {
      calls++; return { content: "private model response", finishReason: "length" as const, toolCalls: [] };
    } };
    const runs = new RunService({ database, skills: new SkillService(database), modelFactory: () => model,
      plannerFactory: () => new ModelPlanner(model, { maxPlanningTurns: 1 }) });
    let runId = "";
    await assert.rejects(runs.execute("owner", "Create a Markdown report."), error => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, "PLANNING_ERROR");
      assert.equal(error.details?.planningCorrectionReason, "no_applicable_correction");
      runId = error.details?.runId as string;
      return true;
    });
    assert.ok(runId); assert.equal(calls, 1);
    const events = await runs.events("owner", runId);
    const failure = events.find(event => event.type === "planning.contract_failed")!;
    assert.equal(failure.data.stage, "response");
    assert.equal(failure.data.errorCode, "PLANNING_ERROR");
    assert.equal(failure.data.planningTurn, 1);
    assert.equal(failure.data.maxPlanningTurns, 1);
    assert.doesNotMatch(JSON.stringify(failure.data), /private model response/);
    assert.equal((await runs.get("owner", runId)).status, "failed");
    assert.equal(await runs.currentHumanLoop("owner", runId), undefined);
    assert.equal(events.some(event => ["tool.dispatched", "plan.admitted", "candidate.approved", "run.completed"].includes(event.type)), false);
    const budget = await database.prepare("SELECT max_turns, used_turns FROM run_planning_budgets WHERE run_id = ?")
      .get<{ max_turns: number; used_turns: number }>(runId);
    assert.deepEqual({ ...budget }, { max_turns: 1, used_turns: 1 });
  } finally { await database.close(); }
});

function fixture() {
  const userInput = "Compare the two recorded totals and state their difference.";
  const state = createCanonicalRunState({ runId: "goal-contract", userInput,
    understanding: understandTask({ objective: userInput }), now: 1 });
  const basis = goalCriterionBasis(state, [], "user_requirement", "The requested comparison must state the difference.");
  const proposal = { goal: userInput, selectedSkillIds: [], steps: [{ id: "answer", objective: userInput,
    dependencies: [], skillIds: [], requiredCapabilities: [], targetIds: [],
    successCriteria: [{ id: "difference", description: "State the difference between recorded totals.", source: "task" as const,
      verification: "model_judged" as const, blocking: true, basis }] }] };
  return { state, proposal, basis };
}


test("a canonical synthesis gap allows a corrected answer from unchanged observations", async () => {
  const database = new AppDatabase(":memory:");
  let turns = 0;
  try {
    const runs = new RunService({ database, skills: new SkillService(database), tools: [],
      plannerFactory: singleStepTestPlanner,
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async (request) => {
        turns += 1;
        if (turns === 2) {
          const frame = readLoopStepFrame(request.runtimeContext?.content)!;
          assert.equal(frame.currentDecisionView.currentGap.assessmentGaps[0].status, "open");
          assert.deepEqual(frame.currentDecisionView.currentGap.assessmentGaps[0].missingEvidenceKinds, []);
        }
        return { content: turns === 1 ? "The totals are 80 and 60." : "The difference is 20.", finishReason: "stop", toolCalls: [] };
      } }),
      assessorFactory: () => ({ assess: async (input) => {
        const assessment = await approvingTestAssessor().assess(input);
        return turns > 1 ? assessment : { ...assessment, approved: false,
          criteria: assessment.criteria.map((criterion) => ({ ...criterion, satisfied: false, rationale: "State the difference using the supplied totals." })),
          feedback: "The observations are sufficient; correct the answer.",
          failedBoundary: { stepId: input.step.id, suggestedRepairShape: "repair_leaf" as const,
            missingEvidenceKinds: [], violatedSkillRequirements: [], reusableEvidenceRefs: [] } };
      } }),
      recoveryPlannerFactory: () => ({ decide: async () => { throw new Error("A synthesis revision must not require new acquisition or a revised Plan"); } }),
    });
    const run = await runs.execute("owner", "The totals are 80 and 60. State their difference.");
    assert.equal(run.status, "completed");
    assert.equal(run.output, "The difference is 20.");
    assert.equal(turns, 2);
    assert.equal((await runs.events("owner", run.id)).some((event) => event.type === "tool.completed"), false);
  } finally { await database.close(); }
});

test("criterion provenance rejects foreign intents, invented quotes and unowned targets without weakening the criterion", () => {
  const { state, proposal, basis } = fixture();
  for (const invalid of [{ ...basis, intentId: "foreign" }, { ...basis, requirement: "invented request" },
    { ...basis, requirement: "two recorded totals" },
    { ...basis, targetIds: ["foreign-target"] }, { ...basis, kind: "execution_method" as const }]) {
    const changed = { ...proposal, steps: proposal.steps.map((step) => ({ ...step,
      successCriteria: step.successCriteria.map((criterion) => ({ ...criterion, basis: invalid })) })) };
    assert.throws(() => admitPlan({ runId: state.runId, canonicalState: state, proposal: changed,
      availableSkills: [], availableToolNames: new Set(), availableTools: registeredTestTools(new Set()) }), /basis|Execution method/);
  }
  assert.equal(proposal.steps[0]!.successCriteria[0]!.blocking, true);
});

test("an unjustified extra proof obligation cannot reopen a canonical Gap for a matching reply", async () => {
  const { state, proposal, basis } = fixture();
  const plan = admitPlan({ runId: state.runId, canonicalState: state, availableSkills: [], availableToolNames: new Set(), availableTools: registeredTestTools(new Set()),
    proposal: { ...proposal, steps: proposal.steps.map((step) => ({ ...step,
      successCriteria: step.successCriteria.map((criterion) => ({ ...criterion,
        basis: { ...basis, kind: "necessary_condition", rationale: "Publish an additional written proof of the calculation method." } })) })) } });
  const step = plan.steps[0]!;
  const running = startCanonicalStep(bindCanonicalPlan(state, plan, 2), step.id, 3);
  const evidence = { candidateOutput: "The recorded totals are 80 and 60; the difference is 20.", toolCalls: [], modelSteps: 1 };
  const assessment = await new ModelStepAssessor({ limits: TEST_MODEL_LIMITS, complete: async (request) => {
    assert.match(request.runtimeContext!.content, /canonicalIntent/);
    assert.match(request.systemPrompt, /Verify the central answer against the supplied evidence/);
    assert.match(request.systemPrompt, /No independent investigation, Skill or workflow audit/);
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "assess", name: "submit_assessment", arguments: {
      criteria: [{ satisfied: true, rationale: "The result is correct but this proposed additional proof is not requested.",
        contractCheck: { status: "invalid", rationale: "A separate proof document is an execution method, not a necessary result condition." } }],
      feedback: "The requested comparison is present; the additional proof is not part of the result.", repairPrerequisite: "existing_evidence",
    } }] };
  } }).assess({ runId: state.runId, planId: plan.id, step, canonicalState: running, skills: [], attempt: 1,
    assessmentProfile: "result_judged", evidence });
  assert.equal(assessment.approved, true);
  assert.equal(assessment.failedBoundary, undefined);
  assert.equal(assessment.criteria[0]!.blocking, false);
  assert.match(assessment.criteria[0]!.contractIssue ?? "", /execution method/);
  const assessed = recordCanonicalAssessment(running, assessment, evidence, 4);
  assert.equal(assessed.steps[step.id]!.status, "satisfied");
  assert.equal(assessed.gaps.some((gap) => gap.stepId === step.id && gap.status === "open"), false);
});

for (const duplicate of [false, true]) {
  test(`unchanged observations allow a corrected candidate while exact duplicates reuse rejection (duplicate=${duplicate})`, async () => {
    let turns = 0;
    let assessments = 0;
    const grant = createCapabilityGrant({ runId: `candidate-${duplicate}`, actorUserId: "owner", depth: 0,
      allowedToolNames: [], allowedSkillIds: [] });
    const execute = () => runAgentLoop({ runId: grant.runId, input: "State the difference", systemPrompt: "Use committed totals",
      grant, tools: new ToolRegistry([]), maxSteps: 4, deferFailureReport: true,
      initialToolEvidence: [{ toolCallId: "totals", toolName: "read_totals", result: '{"a":80,"b":60}', isError: false }],
      model: { limits: TEST_MODEL_LIMITS, complete: async () => ({ content: ++turns === 1 || duplicate ? "The totals are 80 and 60." : "The difference is 20.", finishReason: "stop", toolCalls: [] }) },
      evaluateCandidate: async (candidate) => {
        assessments += 1;
        assert.equal(candidate.toolEvidence.length, 1);
        return { approved: candidate.output.includes("20"), requiresEvidenceProgress: true,
          feedback: "The totals already support the calculation; state the difference." };
      } });
    if (duplicate) {
      await assert.rejects(execute(), (error: any) => error.code === "STEP_NOT_COMPLETED" && error.details?.repairExhausted === true);
      assert.equal(assessments, 1);
    } else {
      assert.equal((await execute()).output, "The difference is 20.");
      assert.equal(assessments, 2);
    }
  });
}

test("an invalid Recovery response commits a stopped Outcome and retains the open Gap", async () => {
  const database = new AppDatabase(":memory:");
  let reports = 0;
  try {
    const runs = new RunService({ database, skills: new SkillService(database), plannerFactory: singleStepTestPlanner, tools: [],
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async (request) => {
        if ((request.runtimeContext?.content ?? "").includes("<runtime_failure_report>")) {
          reports += 1;
          assert.deepEqual(request.tools, []);
          assert.match(request.runtimeContext!.content, /agentloop.failureReportContext\/v1/);
          return { content: "比较未完成，当前没有可交付的结论。", finishReason: "stop", toolCalls: [] };
        }
        return { content: "unverified candidate", finishReason: "stop", toolCalls: [] };
      } }),
      recoveryPlannerFactory: () => ({ decide: async () => { throw new Error("invalid structured recovery response"); } }),
      assessorFactory: () => ({ assess: async (input) => ({ ...await approvingTestAssessor().assess(input), approved: false,
        criteria: input.step.successCriteria.map((criterion) => ({ criterionId: criterion.id, satisfied: false, rationale: "Result is incomplete", evidenceRefs: [] })),
        failedBoundary: { stepId: input.step.id, suggestedRepairShape: "repair_leaf", missingEvidenceKinds: [], violatedSkillRequirements: [], reusableEvidenceRefs: [] } }) }),
    });
    const run = await runs.execute("owner", "Return a complete comparison");
    assert.equal(run.status, "failed");
    const row = await database.prepare("SELECT status, delivery_receipt_json FROM run_outcomes WHERE run_id = ?").get(run.id) as any;
    assert.equal(row.status, "failed");
    assert.equal(row.delivery_receipt_json, null);
    assert.equal((await runs.events("owner", run.id)).some((event) => event.type === "terminal.delivery_committed"), false);
    assert.match(run.output ?? "", /未完成/);
    assert.equal(reports, 1);
  } finally { await database.close(); }
});

test("assessment profile schema upgrade preserves complete historical observations and indexes", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const runs = new RunService({ database, skills: new SkillService(database), tools: [], plannerFactory: singleStepTestPlanner,
      assessorFactory: approvingTestAssessor,
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async () => ({ content: "Complete comparison", finishReason: "stop", toolCalls: [] }) }),
    });
    assert.equal((await runs.execute("owner", "Compare the recorded values")).status, "completed");
    await database.prepare(`UPDATE skill_compliance_assessments SET assessment_profile = 'source_grounded',
      binding_json = ?, inspection_json = ?, decision_bindings_json = ?`).run('{"binding":"retained"}', '{"inspection":"retained"}', '[{"decision":"retained"}]');
    const before = await database.prepare("SELECT * FROM skill_compliance_assessments ORDER BY id").all();
    const table = await database.prepare("SELECT sql FROM sqlite_master WHERE name = 'skill_compliance_assessments'").get<{ sql: string }>();
    await database.transaction(async () => {
      await database.exec(table!.sql.replace(/skill_compliance_assessments/, "assessment_old_schema").replace(", 'result_judged'", ""));
      await database.exec("INSERT INTO assessment_old_schema SELECT * FROM skill_compliance_assessments");
      await database.exec("DROP TABLE skill_compliance_assessments");
      await database.exec("ALTER TABLE assessment_old_schema RENAME TO skill_compliance_assessments");
      await database.exec("CREATE INDEX assessment_observation_idx ON skill_compliance_assessments(plan_id, step_id)");
      await database.exec("CREATE TABLE assessment_audit (assessment_id TEXT)");
      await database.exec("CREATE TRIGGER assessment_update_audit AFTER UPDATE ON skill_compliance_assessments BEGIN INSERT INTO assessment_audit VALUES (NEW.id); END");
    });
    await database.installAssessmentProfileSchema();
    assert.deepEqual(await database.prepare("SELECT * FROM skill_compliance_assessments ORDER BY id").all(), before);
    assert.ok(await database.prepare("SELECT name FROM sqlite_master WHERE name = 'assessment_observation_idx'").get());
    await database.prepare("UPDATE skill_compliance_assessments SET assessment_profile = 'result_judged'").run();
    assert.equal((await database.prepare("SELECT COUNT(*) AS total FROM assessment_audit").get<{ total: number }>())!.total, before.length);
    await database.installAssessmentProfileSchema();
    assert.equal((await database.prepare("SELECT COUNT(*) AS total FROM skill_compliance_assessments").get<{ total: number }>())!.total, before.length);
  } finally { await database.close(); }
});

for (const dialect of ["postgres", "tidb"] as const) {
  test(`${dialect} profile migration replaces only the profile constraint and is idempotent`, async () => {
    const statements: string[] = [];
    const profileName = dialect === "postgres" ? 'profile"check' : 'profile`check';
    let constraints = [{ name: "approved_check", clause: "approved IN (0, 1)" },
      { name: profileName, clause: "assessment_profile IN ('source_grounded', 'evidence_gate')" }];
    const connection: SqlConnection = {
      dialect: dialect as SqlDialect,
      exec: async (sql) => {
        statements.push(sql);
        if (sql.includes("ADD CONSTRAINT")) constraints = [constraints[0]!, { name: "skill_assessment_profile_check", clause: sql }];
      },
      prepare: (sql) => {
        assert.match(sql, dialect === "postgres" ? /pg_constraint/ : /SHOW CREATE TABLE skill_compliance_assessments/);
        return { all: async <T>() => constraints as T[],
          get: async () => {
            if (dialect === "postgres") throw new Error("unexpected row read");
            return { "Create Table": `CREATE TABLE skill_compliance_assessments (${constraints.map(({ name, clause }) =>
              `CONSTRAINT \`${name.replaceAll("`", "``")}\` CHECK(${clause})`).join(", ")})` };
          },
          run: async () => { throw new Error("migration must not rewrite assessment rows"); } };
      },
      transaction: async (operation) => operation(), close: async () => {},
    };
    await installAssessmentProfileSchema(connection);
    assert.equal(statements.length, 2);
    assert.equal(statements[0], dialect === "postgres"
      ? 'ALTER TABLE skill_compliance_assessments DROP CONSTRAINT "profile""check"'
      : 'ALTER TABLE skill_compliance_assessments DROP CHECK `profile``check`');
    assert.match(statements[1]!, /'result_judged'/);
    assert.equal(statements.some((sql) => sql.includes("approved_check")), false);
    await installAssessmentProfileSchema(connection);
    assert.equal(statements.length, 2);
  });
}

test("an accepted file receipt cannot route a requested content property through rule-only assessment", async () => {
  const database = new AppDatabase(":memory:");
  const workspaceRoot = await mkdtemp(join(tmpdir(), "goal-content-assessment-"));
  let targetId = "";
  let assessments = 0;
  let writes = 0;
  const base = singleStepTestPlanner();
  try {
    const runs = new RunService({ database, skills: new SkillService(database), workspaceRoot,
      plannerFactory: () => ({ plan: async (task) => {
        assert.equal(task.canonicalState.intent.understanding.evidence.need, "none", "comparing supplied numbers must not create an external-source obligation");
        const proposal = await base.plan(task);
        targetId = task.canonicalState.intent.understanding.artifactTargets![0]!.id;
        return { ...proposal, steps: proposal.steps.map((step) => ({ ...step, role: "produce" as const,
          requiredCapabilities: ["workspace_artifact_write", "artifact_acceptance"],
          evidenceContract: { requiredKinds: ["artifact_path", "artifact_non_empty", "artifact_acceptance"] as const, caveatPolicy: "none" as const },
          successCriteria: [{ id: "correct-difference", source: "task" as const, description: "The HTML must state the correct difference.", verification: "model_judged" as const }],
        })) };
      } }),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async (request) => {
        if (request.tools[0]?.name === "resolve_conversation_turn") return { content: "", finishReason: "tool_calls", toolCalls: [{
          id: "resolve-report", name: "resolve_conversation_turn", arguments: {
            mode: "execute", relation: "new_goal", inputMode: "none", effectiveGoal: "比较 80 与 60，生成一个 HTML 文件，内容写出差值。",
            taskIntent: { operation: "create_artifact", deliverables: [{ targetId: "report", purpose: "The report must state the difference", kind: "html", format: "html" }] },
            evidenceStrategy: "none", sourceBinding: { mode: "none", visibleDirectoryIds: [] }, userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
          },
        }] };
        if (request.phase === "assessment") {
          assessments += 1;
          const match = request.runtimeContext!.content.match(/<assessment_context source="server">\n([^\n]+)\n/)!;
          const context = JSON.parse(match[1]);
          assert.match(request.runtimeContext!.content, /result_judged/);
          assert.equal(context.resultContext.schema, "agentloop.assessmentResultContext/v1");
          assert.equal(context.evidence, undefined, "the result assessor does not receive execution/QA evidence");
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "content-assessment", name: "submit_assessment", arguments: {
            criteria: context.resultContext.semanticRequirements.map(() => ({
              satisfied: false, rationale: "The delivered result omits the explicitly requested difference.",
              contractCheck: { status: "valid", rationale: "The user requested the difference in the HTML." } })),
            feedback: "Preserve the stage file; the requested difference remains missing.", repairPrerequisite: "existing_evidence",
          } }] };
        }
        if ((request.runtimeContext?.content ?? "").includes("<runtime_failure_report>")) {
          return { content: "已生成文件，差值内容尚未核验。", finishReason: "stop", toolCalls: [] };
        }
        if (writes++ === 0) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "write-report", name: "computer_write_file",
          arguments: { path: "report.html", content: "<!doctype html><html><head><meta charset='utf-8'><title>Report</title></head><body><h1>Comparison</h1><p>The totals are 80 and 60.</p></body></html>", deliveryTargetId: targetId } }] };
        return { content: "已生成 report.html。", finishReason: "stop", toolCalls: [] };
      } }),
    });
    const run = await runs.executeConversation("owner", "比较 80 与 60，生成一个 HTML 文件，内容写出差值。");
    assert.equal(run.status, "failed");
    assert.equal(assessments, 1);
    const reviewEvents = await runs.events("owner", run.id);
    assert.ok(reviewEvents.some(event => event.type === "skill.compliance.assessment_reused" && event.data.approved === false),
      "a change to the next-action hint after a rejected assessment is not new evidence");
    const artifact = (await runs.processArtifacts("owner", run.id)).find((artifact) => artifact.path === "report.html")!;
    assert.equal(artifact.verification?.file, "verified");
    assert.equal(artifact.verification?.result, "unverified");
    assert.equal(artifact.role, "process");
    assert.ok(artifact.verification?.limitations.some((text) => text.includes("difference")));
  } finally { await database.close(); await rm(workspaceRoot, { recursive: true, force: true }); }
});

test("Recovery rebuilds v2 work from the current goal without inheriting old leaf criteria", async () => {
  const userInput = "Compare the recorded totals and state their difference.";
  const state = createCanonicalRunState({ runId: "recovery-projection", userInput, now: 1,
    understanding: { ...understandTask({ objective: userInput }), deliverables: [{
      targetId: "comparison", purpose: userInput, surface: "conversation", kind: "none", action: "none", expectedArtifactCount: 1,
    }] } });
  const basis = goalCriterionBasis(state, ["comparison"], "user_requirement", "The user requested the difference.");
  const plan = admitPlan({ runId: state.runId, canonicalState: state, availableSkills: [], availableToolNames: new Set(), availableTools: registeredTestTools(new Set()),
    proposal: { goal: userInput, selectedSkillIds: [], steps: [{ id: "answer", objective: userInput, targetIds: ["comparison"],
      dependencies: [], skillIds: [], requiredCapabilities: ["conversation_delivery"],
      successCriteria: [{ id: "difference", description: "State the difference", source: "task", basis, blocking: true }],
    }] } });
  const before = JSON.stringify(plan);
  const decision = await new ModelRecoveryPlanner({ limits: TEST_MODEL_LIMITS, complete: async request => {
    const context = JSON.parse(request.runtimeContext!.content);
    assert.equal(context.currentPlan, undefined);
    assert.deepEqual(context.completedWork, []);
    assert.equal(context.deliveryScope.outstandingTargets[0].purpose, userInput);
    assert.match(request.systemPrompt, /old criteria|copied old criteria/);
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "replan", name: "submit_recovery_replan", arguments: {
      rationale: "Reconstruct remaining work for the comparison", evidenceRefs: [],
      plan: { schema: "agentloop.planDraft/v2", leaves: [{ key: "new-answer", objective: userInput,
        targetIds: ["comparison"], execution: { kind: "conversation" } }] },
    } }] };
  } }).decide({ runId: state.runId, userInput, canonicalState: state, plan, events: [], userResponses: [],
    compilePlan: draft => compilePlanDraft(draft, { runId: state.runId, canonicalState: state, availableSkills: [], availableToolNames: [], availableTools: registeredTestTools([]) }), action: {
    id: "recovery-action", runId: state.runId, kind: "recovery_review", state: "recovery_required", attempt: 1, maxAttempts: 3,
     fence: 1, revision: 1, metadata: {},  createdAt: 1, updatedAt: 1,
  } });
  assert.equal(JSON.stringify(plan), before, "the admitted Plan and provenance remain unchanged");
  assert.equal(decision.planRevision!.replan, true);
  assert.equal(decision.planRevision!.steps[0]!.id, "outcome.1");
  assert.equal(decision.planRevision!.steps[0]!.successCriteria.some(criterion => criterion.id === "difference"), false);
  const revised = admitPlan({ runId: state.runId, canonicalState: bindCanonicalPlan(state, plan, 2), currentPlan: plan,
    proposal: decision.planRevision!, availableSkills: [], availableToolNames: new Set(), availableTools: registeredTestTools(new Set()) });
  assert.equal(revised.steps[0]!.successCriteria.filter(criterion => criterion.id === "delivery_target:comparison").length, 1);
});

for (const changedPackage of ["unrelated", "selected"] as const) test(`planning retry refreshes a real directory package without invalidating unrelated work: ${changedPackage}`, async () => {
  const { mkdir, writeFile } = await import("node:fs/promises");
  const { removeSkillPackage } = await import("../src/skills/skill-package.ts");
  const directory = await mkdtemp(join(tmpdir(), "planning-package-refresh-"));
  const catalog = join(directory, "catalog"), store = join(directory, "packages"), filename = join(directory, "state.sqlite");
  await mkdir(join(directory, "workspace"));
  const body = (name: string, value: string) => `---\nname: ${name}\ndescription: Answer the supplied question using this workflow\n---\n${value}\n`;
  for (const name of ["sample-skill", "other-style"]) {
    await mkdir(join(catalog, name), { recursive: true });
    await writeFile(join(catalog, name, "SKILL.md"), body(name, "ORIGINAL_PACKAGE_BODY"));
  }
  let database = new AppDatabase(filename), calls = 0;
  const createService = () => new RunService({ database, workspaceRoot: join(directory, "workspace"), maxSteps: 3,
    skills: new SkillService(database, { skillDirectory: catalog, packageStoreRoot: store }),
    plannerFactory: () => ({ plan: async (task, _signal, emit) => {
      calls++; await emit?.({ type: "planning.started", data: { maxPlanningTurns: 1 } });
      await emit?.({ type: "planning.turn.started", data: { turn: 1 } });
      if (calls === 1) throw new AppError("PLANNING_ERROR", "Controlled initial draft rejection", 422);
      return singleStepTestPlanner().plan({ ...task, availableSkills: task.availableSkills.filter(skill => skill.name === "sample-skill") });
    } }), assessorFactory: () => approvingTestAssessor(),
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      if (!request.messages.some(message => message.role === "tool" && message.name === "load_skill")) return {
        content: "", finishReason: "tool_calls", toolCalls: [{ id: "load-current-package", name: "load_skill", arguments: { name: "sample-skill" } }],
      };
      const current = request.systemPrompt + "\n" + request.runtimeContext?.content;
      assert.match(current, changedPackage === "selected" ? /CURRENT_PACKAGE_BODY/ : /ORIGINAL_PACKAGE_BODY/);
      if (changedPackage === "selected") assert.doesNotMatch(current, /ORIGINAL_PACKAGE_BODY/);
      return { content: "The supplied answer.", finishReason: "stop", toolCalls: [] };
    } }),
  });
  try {
    let runs = createService();
    const run = await runs.execute("owner", "Use sample-skill to answer the supplied question.");
    const request = await runs.currentHumanLoop("owner", run.id);
    const changed = changedPackage === "selected" ? "sample-skill" : "other-style";
    await writeFile(join(catalog, changed, "SKILL.md"), body(changed, "CURRENT_PACKAGE_BODY"));
    await database.close(); database = new AppDatabase(filename); runs = createService();
    await runs.respondHumanLoop("owner", run.id, request!.id, true, request!.revision);
    await runs.whenRunIdle(run.id);
    const events = await runs.events("owner", run.id);
    assert.equal((await runs.get("owner", run.id)).status, "completed", JSON.stringify(events.filter(event => /failed|rejected/.test(event.type))));
    assert.equal(calls, 2);
    assert.deepEqual(events.find(event => event.type === "planning.catalog.rebased")!.data.changedSkillIds, [`discovered:${changed}`]);
    assert.ok(events.some(event => event.type === "tool.completed" && event.data.toolName === "load_skill"));
  } finally { await database.close(); await removeSkillPackage(store); await rm(directory, { recursive: true, force: true }); }
});
