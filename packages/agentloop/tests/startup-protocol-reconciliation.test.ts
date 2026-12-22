import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { AppDatabase } from "../src/storage/database.ts";
import { runtimePersistence } from "../src/storage/runtime-records.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { CanonicalRunStateRepository } from "../src/runtime/canonical-run-state-repository.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { createRunPlanningState } from "../src/planning/progressive-plan.ts";
import { executionPlanningOptions } from "../src/planning/goal-execution.ts";
import { PlanningRecoveryRepository } from "../src/runtime/planning-recovery-repository.ts";
import { RuntimeResultRepository } from "../src/runtime/runtime-result-repository.ts";
import { createRuntimeResult } from "../src/runtime/runtime-result.ts";
import { TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

for (const scope of ["explicit", "owned", "global"] as const) test(`${scope} startup isolates retired protocols and preserves unknown effects`, async () => {
  const database = new AppDatabase(":memory:");
  const state = runtimePersistence(database);
  const canonical = new CanonicalRunStateRepository(state);
  let calls = 0;
  const runs = new RunService({ decisions: testDecisions, database, skills: new SkillService(database),
    ...(scope === "global" ? {} : { executionRuntimeId: "host" }),
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async () => { calls++; throw Error("No replay allowed"); } }) });
  try {
    for (const id of ["old", "old-input", "before-intent", "current", "finished"]) {
      await state.records.insert("runs", { id, owner_user_id: "owner", depth: 0, allow_dangerous_tools: 0,
        input: id, output: "preserved history", status: id === "finished" ? "completed" : "running", created_at: 1 });
      await state.records.insert("runtime_executors", { remote_run_id: id, runtime_id: "host", dispatch_key: id, owner_user_id: "owner", accepted_at: 1 });
      if (id === "before-intent") {
        await new PlanningRecoveryRepository(state).create(id, { executionProtocol: { planningDraft: "v1", stepCandidateControl: false } }, 1);
      } else {
        await canonical.create(createCanonicalRunState({ runId: id, userInput: id, understanding: understandTask({ objective: id }),
          ...(id === "old-input" ? { turnResolution: { schema: "agentloop.conversationTurnResolution/v2", taskIntent: {} } as never } : {}),
          ...(id === "current" || id === "old-input" ? { planningState: createRunPlanningState(executionPlanningOptions({ maxRounds: 8, maxPlanningCalls: 32, maxStepExecutions: 64 })),
            executionProtocol: { planningDraft: "v2", stepCandidateControl: false, orchestration: "goal-execution-v1", workTransitions: "v1", planAdmission: "progressive-v1" } } : {}) }));
      }
    }
    await state.records.insert("runtime_actions", { id: "uncertain-write", run_id: "old", kind: "tool_call", state: "dispatched", attempt: 1,
      max_attempts: 1,  fence: 1, revision: 1, metadata_json: "{}",  created_at: 1, updated_at: 1 });
    await state.records.insert("plans", { id: "old-plan", run_id: "old", version: 1, goal: "old", selected_skill_ids_json: "[]",
      input_bindings_json: "[]", status: "running", created_at: 1, updated_at: 1 });
    const result = createRuntimeResult({ kind: "tool", producer: { actionId: "old-read", runId: "old", planId: "old-plan", stepId: "read" },
      value: { amount: 42, accepted: false, nullable: null }, publication: { status: "committed" } });
    await state.records.insert("runtime_actions", { id: "old-read", run_id: "old", plan_id: "old-plan", step_id: "read", kind: "tool_call", state: "succeeded",
      attempt: 1, max_attempts: 1,  fence: 1, revision: 1, metadata_json: JSON.stringify({ runtimeResult: result }),
      result_ref: result.ref.resultId,  created_at: 1, updated_at: 1 });
    const readResult = () => new RuntimeResultRepository(state).readAuthorized({ resultId: result.ref.resultId,
      runId: "old", planId: "old-plan", stepId: "read", actorUserId: "owner" });
    assert.deepEqual(await readResult(), result);
    const action = await state.records.find("runtime_actions", { run_id: "old" });
    const finished = await canonical.get("finished");
    const reconcile = () => runs.reconcileInterruptedRuns(scope === "explicit" ? ["old", "old-input", "before-intent", "current", "finished"] : undefined);
    assert.equal(await reconcile(), 4);
    for (const id of ["old", "old-input", "before-intent"]) {
      const record = await runs.get("owner", id);
      assert.equal(record.status, "failed");
      assert.equal(record.output, "preserved history");
      assert.equal((await state.records.find("runs", { id }))[0].error_code, "RETIRED_EXECUTION_PROTOCOL");
      const events = await runs.events("owner", id);
      assert.equal(events.filter(event => event.type === "run.failed" && event.data.reason === "retired_execution_protocol").length, 1);
      if (id === "old-input") assert.equal(events.find(event => event.type === "run.failed")?.data.requiredProtocol, "agentloop.conversationTurnResolution/v3");
      await assert.rejects(runs.advanceRecovery("owner", id), (error: any) => error.details?.reason === "retired_execution_protocol");
    }
    assert.deepEqual(await state.records.find("runtime_actions", { run_id: "old" }), action);
    assert.deepEqual(await readResult(), result);
    assert.deepEqual(await canonical.get("finished"), finished);
    // Current interrupted work still follows normal checkpoint reconciliation.
    assert.equal((await state.records.find("runs", { id: "current" }))[0].error_code, "EXECUTION_AUTHORITY_LOST");
    await reconcile();
    assert.equal((await runs.events("owner", "old")).filter(event => event.type === "run.failed").length, 1);
    assert.equal(calls, 0);
  } finally { await runs.closeRunEvents(); await database.close(); }
});

test("startup rejects another Runtime's retired Run before changing it", async () => {
  const database = new AppDatabase(":memory:");
  const state = runtimePersistence(database);
  const runs = new RunService({ decisions: testDecisions, database, executionRuntimeId: "host-b", skills: new SkillService(database),
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async () => { throw Error("unused"); } }) });
  try {
    await state.records.insert("runs", { id: "remote-old", owner_user_id: "owner", depth: 0, allow_dangerous_tools: 0, input: "old", status: "running", created_at: 1 });
    await state.records.insert("runtime_executors", { remote_run_id: "remote-old", runtime_id: "host-a", dispatch_key: "remote-old", owner_user_id: "owner", accepted_at: 1 });
    await assert.rejects(runs.reconcileInterruptedRuns(["remote-old"]), (error: any) => error.details?.reason === "runtime_execution_owner_mismatch");
    assert.equal((await runs.get("owner", "remote-old")).status, "running");
    assert.deepEqual(await runs.events("owner", "remote-old"), []);
  } finally { await runs.closeRunEvents(); await database.close(); }
});

test("startup does not swallow a current protocol host configuration conflict", async () => {
  const database = new AppDatabase(":memory:");
  const state = runtimePersistence(database);
  const runs = new RunService({ decisions: testDecisions, database, skills: new SkillService(database),
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async () => { throw Error("unused"); } }) });
  try {
    await state.records.insert("runs", { id: "current-conflict", owner_user_id: "owner", depth: 0, allow_dangerous_tools: 0, input: "current", status: "running", created_at: 1 });
    await new CanonicalRunStateRepository(state).create(createCanonicalRunState({ runId: "current-conflict", userInput: "current", understanding: understandTask({ objective: "current" }),
      planningState: createRunPlanningState(executionPlanningOptions({ maxRounds: 1, maxPlanningCalls: 1, maxStepExecutions: 1 })),
      executionProtocol: { planningDraft: "v2", stepCandidateControl: false, orchestration: "goal-execution-v1", workTransitions: "v1", planAdmission: "progressive-v1" } }));
    await assert.rejects(runs.reconcileInterruptedRuns(["current-conflict"]), /budgets differ/);
    assert.equal((await runs.get("owner", "current-conflict")).status, "running");
    assert.deepEqual(await runs.events("owner", "current-conflict"), []);
  } finally { await runs.closeRunEvents(); await database.close(); }
});
