import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppDatabase } from "../src/storage/database.ts";
import { runtimePersistence, type RuntimePersistence } from "../src/storage/runtime-records.ts";
import { RedisRuntimeRecords } from "../src/storage/redis-runtime-records.ts";
import { RuntimeRedisClient } from "../src/storage/runtime-redis-client.ts";
import { RuntimeResultRepository } from "../src/runtime/runtime-result-repository.ts";
import { RuntimeActionRepository } from "../src/runtime/runtime-action-repository.ts";
import { PlanRepository } from "../src/planning/plan-repository.ts";
import { admitPlan } from "../src/planning/admission.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { createRuntimeResult } from "../src/runtime/runtime-result.ts";

const runId = "recovery-handoff-run";

async function seed(state: RuntimePersistence) {
  await state.records.insert("runs", { id: runId, owner_user_id: "owner", depth: 0, allow_dangerous_tools: 0,
    status: "running", input: "reuse a checked result", created_at: 1 });
  const canonical = createCanonicalRunState({ runId, userInput: "reuse a checked result", understanding: understandTask({ objective: "reuse a checked result" }) });
  const plan = admitPlan({ runId, canonicalState: canonical, availableSkills: [], availableToolNames: new Set(), proposal: {
    goal: canonical.intent.userInput, selectedSkillIds: [], steps: [{ id: "source", objective: "collect once", dependencies: [], skillIds: [], requiredCapabilities: [], successCriteria: [{ id: "source", description: "collect", source: "task" }] },
      { id: "failed", objective: "use source", dependencies: ["source"], skillIds: [], requiredCapabilities: [], successCriteria: [{ id: "answer", description: "answer", source: "task" }] },
      { id: "dependent", objective: "deliver the repaired answer", dependencies: ["failed"], skillIds: [], requiredCapabilities: [], successCriteria: [{ id: "delivery", description: "deliver", source: "task" }] }],
  } });
  const plans = new PlanRepository(state); await plans.create(plan);
  const actions = new RuntimeActionRepository(state); let result = createRuntimeResult({ kind: "tool", producer: { runId }, value: {}, publication: { status: "committed" } });
  await actions.execute({ runId, planId: plan.id, stepId: "failed", kind: "tool_call", replayPolicy: "safe", deadlineMs: 1_000,
    metadata: { toolCallId: "collect-once", toolName: "collect" }, prepareResult: async (value, action) => result = createRuntimeResult({ kind: "tool",
      producer: { runId, planId: plan.id, stepId: "failed", actionId: action.id, toolCallId: "collect-once", toolName: "collect" }, value, publication: { status: "committed" } }),
  }, async () => ({ rows: [42] }));
  const revision = admitPlan({ runId, canonicalState: canonical, currentPlan: plan, availableSkills: [], availableToolNames: new Set(), availableResultRefs: [result.ref], proposal: {
    goal: plan.goal, shape: "recovery_patch", selectedSkillIds: [], retainedStepIds: ["source"], steps: [
      { id: "failed.repair", objective: "reuse source", dependencies: ["source"], inputResultRefs: [result.ref], skillIds: [], requiredCapabilities: [], successCriteria: [{ id: "answer", description: "answer", source: "task" }] },
      // This represents a dependent replacement generated when its failed
      // predecessor is replaced. It carries the old ref only as an admitted
      // input; it must receive its own leaf-local Runtime authorization.
      { id: "dependent.revision.2", objective: "deliver the repaired answer", dependencies: ["failed.repair"], inputResultRefs: [result.ref], skillIds: [], requiredCapabilities: [], successCriteria: [{ id: "delivery", description: "deliver", source: "task" }] },
    ],
  } });
  const recovery = await actions.dispatch({ runId, planId: plan.id, stepId: "failed", kind: "planning", replayPolicy: "safe", deadlineMs: 1_000 });
  await plans.revise({ planId: plan.id, proposal: revision, retiredStepIds: ["failed", "dependent"], reason: "repair", actionId: recovery.id });
  const results = new RuntimeResultRepository(state);
  // A ref copied into a replacement Plan is deliberately not executable until
  // Runtime commits this leaf-specific handoff authorization.
  assert.equal(await results.readAuthorized({ runId, planId: plan.id, stepId: "failed.repair", actorUserId: "owner", resultId: result.ref.resultId }), undefined);
  await results.authorizeRecoveryHandoffs({ runId, planId: plan.id, planVersion: 2, ownerUserId: "owner", recoveryActionId: recovery.id,
    bindings: [{ stepId: "failed.repair", resultId: result.ref.resultId }, { stepId: "dependent.revision.2", resultId: result.ref.resultId }] });
  await results.assertRecoveryInputsAuthorized({ runId, planId: plan.id, actorUserId: "owner", stepIds: ["failed.repair", "dependent.revision.2"] });
  return { planId: plan.id, result };
}

async function verify(state: RuntimePersistence, planId: string, result: ReturnType<typeof createRuntimeResult>) {
  const results = new RuntimeResultRepository(state);
  assert.deepEqual(await results.readAuthorized({ runId, planId, stepId: "failed.repair", actorUserId: "owner", resultId: result.ref.resultId }), result);
  assert.deepEqual(await results.readAuthorized({ runId, planId, stepId: "dependent.revision.2", actorUserId: "owner", resultId: result.ref.resultId }), result);
  assert.equal(await results.readAuthorized({ runId, planId, stepId: "source", actorUserId: "owner", resultId: result.ref.resultId }), undefined);
  assert.equal(await results.readAuthorized({ runId, planId, stepId: "failed.repair", actorUserId: "other", resultId: result.ref.resultId }), undefined);
  const handoffs = await state.records.find("recovery_result_handoffs");
  assert.deepEqual(handoffs.map(handoff => handoff.step_id).sort(), ["dependent.revision.2", "failed.repair"]);
  const handoff = handoffs.find(entry => entry.step_id === "failed.repair")!;
  assert.equal(handoff.payload_sha256, result.payload.sha256);
  assert.equal(handoff.source_step_id, "failed");
  assert.equal(handoff.result_ref, result.ref.resultId);
}

test("SQLite recovery handoff survives reopen and rejects scope or owner escalation", async () => {
  const root = await mkdtemp(join(tmpdir(), "recovery-handoff-")); const path = join(root, "runtime.sqlite");
  let database = new AppDatabase(path);
  try {
    const seeded = await seed(runtimePersistence(database)); await database.close(); database = new AppDatabase(path);
    await verify(runtimePersistence(database), seeded.planId, seeded.result);
  } finally { await database.close(); await rm(root, { recursive: true, force: true }); }
});

test("recovery handoff fails closed for foreign owner, failed producer and payload mismatch", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const seeded = await seed(runtimePersistence(database)); const state = runtimePersistence(database); const results = new RuntimeResultRepository(state);
    assert.deepEqual(await results.validateRecoveryHandoff({ runId, ownerUserId: "other", resultId: seeded.result.ref.resultId }), { reason: "owner_mismatch" });
    const scope = { runId, planId: seeded.planId, stepId: "failed.repair", actorUserId: "owner", resultId: seeded.result.ref.resultId };
    assert.equal(await results.hasRecoveryHandoff(scope), true);
    assert.equal(await results.hasRecoveryHandoff({ ...scope, actorUserId: "other" }), false);
    assert.equal(await results.hasRecoveryHandoff({ ...scope, stepId: "source" }), false);
    await state.records.update("recovery_result_handoffs", { plan_id: seeded.planId, step_id: scope.stepId, result_ref: scope.resultId },
      () => ({ payload_sha256: "0".repeat(64) }));
    assert.equal(await results.hasRecoveryHandoff(scope), false);
    await state.records.update("runtime_actions", { id: seeded.result.producer.actionId! }, () => ({ state: "failed", error_code: "FAILED" }));
    assert.deepEqual(await results.validateRecoveryHandoff({ runId, ownerUserId: "owner", resultId: seeded.result.ref.resultId }), { reason: "source_action_not_successful" });
    assert.equal(await results.readAuthorized({ runId, planId: seeded.planId, stepId: "failed.repair", actorUserId: "owner", resultId: seeded.result.ref.resultId }), undefined);
  } finally { await database.close(); }
});
