import { registeredTestTools } from "./registered-runtime-tools.ts";
import { testOwner } from "./runtime-test-helpers.ts";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { RuntimeActionRepository } from "../src/runtime/runtime-action-repository.ts";
import { toolOperationFailureCode } from "../src/runtime/tool-operation-outcome.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { AppError } from "../src/shared/errors.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";
import { ComputerExecutor } from "../src/computer/computer-executor.ts";

test("a failed invocation does not block a corrected operation across replacement Steps and reopen", async t => {
  const root = await fs.mkdtemp(join(tmpdir(), "action-correction-")), file = join(root, "runtime.sqlite");
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let database = new AppDatabase(file), actions = new RuntimeActionRepository(database), executions = 0;
  const runId = "corrected-operation";
  await database.prepare("INSERT INTO runs(id,owner_user_id,depth,allow_dangerous_tools,status,input,created_at) VALUES(?,?,0,1,'running',?,?)")
    .run(runId, testOwner().user.id, "Correct the rejected parameters", Date.now());
  for (const planId of ["old-plan", "replacement-plan"]) await database.prepare(
    "INSERT INTO plans(id,run_id,version,goal,selected_skill_ids_json,status,created_at,updated_at) VALUES(?,?,1,?,'[]','running',?,?)")
    .run(planId, runId, "Use the returned error to correct the operation", Date.now(), Date.now());
  const input = { runId, planId: "old-plan", stepId: "old-step", kind: "tool_call" as const, deadlineMs: 10000,
    metadata: { toolName: "first_interface", toolCallId: "old-call", methodBinding: { operationToolName: "registered_operation" } } };
  await assert.rejects(actions.execute(input, async () => { executions++; throw new Error("request failed"); }), /request failed/);
  const failed = (await actions.list(runId))[0];
  assert.equal(failed.state, "failed");
  assert.equal(Object.hasOwn(failed, "effectState"), false);
  assert.equal(Object.hasOwn(failed, "replayPolicy"), false);
  await database.close(); database = new AppDatabase(file); actions = new RuntimeActionRepository(database);
  try {
    assert.equal(await actions.execute({ ...input, planId: "replacement-plan", stepId: "replacement-step",
      metadata: { ...input.metadata, toolName: "second_interface", toolCallId: "corrected-call" } },
      async () => { executions++; return "corrected result"; }), "corrected result");
    assert.equal(executions, 2);
    assert.deepEqual((await actions.list(runId)).map(action => action.state), ["failed", "succeeded"]);
  } finally { await database.close(); }
});

test("caller diagnostics cannot replace the repository-owned Human-in-the-Loop control reason", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const runId = "waiting-input-control-reason";
    await database.prepare(`
      INSERT INTO runs(id, owner_user_id, depth, allow_dangerous_tools, status, input, created_at)
      VALUES (?, ?, 0, 0, 'running', ?, ?)
    `).run(runId, testOwner().user.id, "Process the specified inputs", Date.now() - 120_000);
    const actions = new RuntimeActionRepository(database);
    const action = await actions.requireHumanLoopResume({ runId,
      metadata: { reason: "missing_input", inputReason: "missing_input" } });
    assert.equal(action.metadata.reason, "human_loop_requested");
    assert.equal(action.metadata.inputReason, "missing_input");
    const event = await database.prepare("SELECT payload_json FROM run_events WHERE run_id = ? AND type = 'action.recovery_required'").get(runId) as { payload_json: string };
    assert.equal(JSON.parse(event.payload_json).reason, action.metadata.reason);
    assert.deepEqual(await actions.reconcileRunningRuns([runId]), []);
    assert.equal((await actions.list(runId))[0]!.state, "recovery_required");
  } finally { await database.close(); }
});

test("Action failures preserve executor errors without inferring a safety classification", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const owner = testOwner();
    const runId = "action-effect-state-run";
    await database.prepare(`
      INSERT INTO runs(id, owner_user_id, parent_run_id, depth, allow_dangerous_tools, status, input, created_at)
      VALUES (?, ?, NULL, 0, 1, 'running', ?, ?)
    `).run(runId, owner.user.id, "test action effect state", Date.now());
    const actions = new RuntimeActionRepository(database);
    let executions = 0;
    const grant = createCapabilityGrant({
      actorUserId: owner.user.id, runId, depth: 0, allowedToolNames: ["unsafe_tool"], allowedSkillIds: [],
    });
    const prepared = new ToolRegistry([{
      name: "unsafe_tool", description: "unsafe test tool", inputSchema: { type: "object" },
      executionMode: "exclusive", replaySafe: false,
      parse: (value) => value,
      preflight: async () => { throw new AppError("FORBIDDEN", "Rejected before execution", 403); },
      execute: async () => { executions += 1; },
    }]).materialize(grant).prepare({ id: "preflight-rejected", name: "unsafe_tool", arguments: {} });

    await assert.rejects(
      () => actions.execute(
        { runId, kind: "tool_call",  deadlineMs: 1_000 },
        () => prepared.execute({ grant }),
      ),
      (error: unknown) => error instanceof AppError && error.code === "FORBIDDEN",
    );
    await assert.rejects(
      () => actions.execute({ runId, kind: "tool_call",  deadlineMs: 1_000 }, async () => {
        throw new AppError("TOOL_EXECUTION_ERROR", "The operation may have started", 500);
      }),
      (error: unknown) => error instanceof AppError && error.code === "TOOL_EXECUTION_ERROR",
    );

    assert.equal(executions, 0);
    assert.deepEqual((await actions.list(runId)).map(action => action.errorCode), ["FORBIDDEN", "TOOL_EXECUTION_ERROR"]);
  } finally {
    await database.close();
  }
});

test("a command spawn failure preserves the executor error", async () => {
  const workspace = await fs.mkdtemp(join(tmpdir(), "agentloop-spawn-failure-"));
  const database = new AppDatabase(":memory:");
  try {
    const owner = testOwner();
    const runId = "spawn-failure-effect-run";
    await database.prepare(`
      INSERT INTO runs(id, owner_user_id, parent_run_id, depth, allow_dangerous_tools, status, input, created_at)
      VALUES (?, ?, NULL, 0, 1, 'running', ?, ?)
    `).run(runId, owner.user.id, "test spawn boundary", Date.now());
    const actions = new RuntimeActionRepository(database);
    const executor = new ComputerExecutor(workspace);
    await assert.rejects(
      () => actions.execute(
        { runId, kind: "tool_call",  deadlineMs: 1_000 },
        () => executor.runCommand({ command: "agentloop-command-does-not-exist", args: [], cwd: ".", timeoutMs: 1_000 }),
      ),
      (error: unknown) => error instanceof AppError && error.code === "TOOL_EXECUTION_ERROR",
    );
    assert.equal((await actions.list(runId))[0]?.errorCode, "TOOL_EXECUTION_ERROR");
  } finally {
    await database.close();
    await fs.rm(workspace, { recursive: true, force: true });
  }
});

test("operation-failure receipts remain failed without blocking another invocation", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const owner = testOwner();
    const runId = "operation-receipt-effect-run";
    await database.prepare(`
      INSERT INTO runs(id, owner_user_id, parent_run_id, depth, allow_dangerous_tools, status, input, created_at)
      VALUES (?, ?, NULL, 0, 1, 'running', ?, ?)
    `).run(runId, owner.user.id, "test operation receipts", Date.now());
    const actions = new RuntimeActionRepository(database);
    const failedOperation = () => "TOOL_OPERATION_FAILED";
    await actions.execute(
      { runId, kind: "tool_call",  deadlineMs: 1_000, resultFailureCode: failedOperation },
      async () => ({ executionReceipt: {
        startState: "started", effectScope: "workspace", workspaceFileChanges: { coverage: "complete", count: 0 },
      } }),
    );
    await actions.execute(
      { runId, kind: "tool_call",  deadlineMs: 1_000, resultFailureCode: failedOperation },
      async () => ({ executionReceipt: {
        startState: "started", effectScope: "unbounded", workspaceFileChanges: { coverage: "complete", count: 0 },
      } }),
    );
    assert.deepEqual((await actions.list(runId)).map(action => action.errorCode), ["TOOL_OPERATION_FAILED", "TOOL_OPERATION_FAILED"]);
  } finally {
    await database.close();
  }
});

test("an expired dispatched Action is fenced and reported as execution authority loss without waiting_recovery", async () => {
  const database = new AppDatabase(":memory:");
  try {

    const skills = new SkillService(database);
    const owner = testOwner();
    const runId = "action-run";
    database.prepare(`
      INSERT INTO runs(
        id, owner_user_id, parent_run_id, depth, allow_dangerous_tools,
        status, input, created_at
      ) VALUES (?, ?, NULL, 0, 0, 'running', ?, ?)
    `).run(runId, owner.user.id, "test action recovery", Date.now());
    const actions = new RuntimeActionRepository(database);
    const action = await actions.dispatch({
      runId,
      kind: "model_turn",
      
      deadlineMs: 1_000,
      metadata: { phase: "execution" },
    });
    await database.prepare("UPDATE runtime_actions SET deadline_at = 0, lease_until = 0 WHERE id = ?")
      .run(action.id);

    const interrupted = await actions.reconcileRunningRuns();
    assert.equal(interrupted.length, 1);
    assert.equal(interrupted[0]?.reason, "deadline_expired");
    const recovered = (await actions.list(runId))[0];
    assert.equal(recovered.state, "failed");
    assert.equal(recovered.errorCode, "EXECUTION_AUTHORITY_LOST");
    assert.equal(recovered.fence, action.fence);
    const run = (await database.prepare("SELECT status FROM runs WHERE id = ?").get(runId)) as { status: string };
    assert.equal(run.status, "running");
    const outcome = (await database.prepare("SELECT COUNT(*) AS count FROM run_outcomes WHERE run_id = ?")
      .get(runId)) as { count: number };
    assert.equal(outcome.count, 0);
    const event = (await database.prepare("SELECT type FROM run_events WHERE run_id = ? ORDER BY seq DESC LIMIT 1")
      .get(runId)) as { type: string };
    assert.equal(event.type, "action.interrupted");
    const recoveryState = await database.prepare("SELECT COUNT(*) AS count FROM run_recovery_states WHERE run_id = ?")
      .get(runId) as { count: number };
    assert.equal(recoveryState.count, 0);
  } finally {
    await database.close();
  }
});

test("terminal Runs fence new Actions from a stale executor", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const owner = testOwner();
    const runId = "terminal-action-fence-run";
    await database.prepare(`
      INSERT INTO runs(id, owner_user_id, parent_run_id, depth, allow_dangerous_tools, status, input, created_at)
      VALUES (?, ?, NULL, 0, 0, 'failed', ?, ?)
    `).run(runId, owner.user.id, "terminal Run", Date.now());

    const actions = new RuntimeActionRepository(database);
    await assert.rejects(
      () => actions.dispatch({ runId, kind: "tool_call",  deadlineMs: 1_000 }),
      (error: unknown) => error instanceof AppError && error.code === "CONFLICT",
    );
    assert.equal((await actions.list(runId)).length, 0);
  } finally {
    await database.close();
  }
});

test("a resolved tool Action records a returned nonzero exit as operation failure", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const owner = testOwner();
    const runId = "operation-failure-action-run";
    database.prepare(`
      INSERT INTO runs(
        id, owner_user_id, parent_run_id, depth, allow_dangerous_tools,
        status, input, created_at
      ) VALUES (?, ?, NULL, 0, 0, 'running', ?, ?)
    `).run(runId, owner.user.id, "test operation failure", Date.now());
    const actions = new RuntimeActionRepository(database);

    const value = await actions.execute({
      runId,
      kind: "tool_call",
      
      deadlineMs: 1_000,
      resultFailureCode: toolOperationFailureCode,
    }, async () => ({ exitCode: 2, stdout: "", stderr: "syntax error" }));

    assert.equal(value.exitCode, 2);
    const action = (await actions.list(runId))[0];
    assert.equal(action.state, "failed");
    assert.equal(action.errorCode, "TOOL_OPERATION_FAILED");
    const event = await database.prepare(`
      SELECT type, payload_json FROM run_events
      WHERE run_id = ? AND type = 'action.failed'
      ORDER BY seq DESC LIMIT 1
    `).get(runId) as { type: string; payload_json: string };
    assert.equal(event.type, "action.failed");
    assert.equal(JSON.parse(event.payload_json).code, "TOOL_OPERATION_FAILED");
    assert.equal(Object.hasOwn(JSON.parse(event.payload_json), "effectState"), false);

    const successValue = await actions.execute({
      runId,
      kind: "tool_call",
      
      deadlineMs: 1_000,
      resultFailureCode: toolOperationFailureCode,
    }, async () => ({ exitCode: 0, stdout: "ok", stderr: "" }));
    assert.equal(successValue.exitCode, 0);
    assert.deepEqual((await actions.list(runId)).map((item) => item.state), ["failed", "succeeded"]);
  } finally {
    await database.close();
  }
});

test("recovery reconciliation does not mark a freshly created actionless Run as legacy incomplete", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const owner = testOwner();
    const runId = "fresh-actionless-run";
    database.prepare(`
      INSERT INTO runs(
        id, owner_user_id, parent_run_id, depth, allow_dangerous_tools,
        status, input, created_at
      ) VALUES (?, ?, NULL, 0, 0, 'running', ?, ?)
    `).run(runId, owner.user.id, "fresh run before planner action", Date.now());
    const actions = new RuntimeActionRepository(database);

    assert.equal((await actions.reconcileRunningRuns()).length, 0);
    assert.equal((await actions.list(runId)).length, 0);
    const state = await database.prepare("SELECT COUNT(*) AS count FROM run_recovery_states WHERE run_id = ?")
      .get(runId) as { count: number };
    assert.equal(state.count, 0);
  } finally {
    await database.close();
  }
});

test("old actionless running Runs are reported as interrupted without creating waiting_recovery", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const owner = testOwner();
    const runId = "old-actionless-run";
    database.prepare(`
      INSERT INTO runs(
        id, owner_user_id, parent_run_id, depth, allow_dangerous_tools,
        status, input, created_at
      ) VALUES (?, ?, NULL, 0, 0, 'running', ?, ?)
    `).run(runId, owner.user.id, "interrupted before action tracking", Date.now() - 120_000);
    const actions = new RuntimeActionRepository(database);

    const interrupted = await actions.reconcileRunningRuns();
    assert.deepEqual(interrupted, [{ runId, reason: "legacy_state_incomplete" }]);
    assert.equal((await actions.list(runId)).length, 0);
    const recoveryState = await database.prepare("SELECT COUNT(*) AS count FROM run_recovery_states WHERE run_id = ?")
      .get(runId) as { count: number };
    assert.equal(recoveryState.count, 0);
  } finally {
    await database.close();
  }
});

test("reconciliation reports a pre-canonical Run stranded after a succeeded resolver Action", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const owner = testOwner();
    const strandedRunId = "pre-canonical-stranded-run";
    const canonicalRunId = "canonical-between-actions-run";
    for (const runId of [strandedRunId, canonicalRunId]) {
      await database.prepare(`
        INSERT INTO runs(
          id, owner_user_id, parent_run_id, depth, allow_dangerous_tools,
          status, input, created_at
        ) VALUES (?, ?, NULL, 0, 0, 'running', ?, ?)
      `).run(runId, owner.user.id, runId, Date.now() - 120_000);
    }
    await database.prepare(`
      INSERT INTO canonical_run_states(
        run_id, state_id, intent_id, revision, state_json, created_at, updated_at
      ) VALUES (?, ?, ?, 1, '{}', 1, 1)
    `).run(canonicalRunId, "canonical-state", "canonical-intent");
    const actions = new RuntimeActionRepository(database);
    for (const runId of [strandedRunId, canonicalRunId]) {
      await actions.execute({
        runId,
        kind: "planning",
        
        deadlineMs: 1_000,
        metadata: { purpose: "conversation_turn_resolver" },
      }, async () => ({ resolved: true }));
    }

    assert.deepEqual(await actions.reconcileRunningRuns(), [{
      runId: strandedRunId,
      reason: "legacy_state_incomplete",
    }]);
    assert.equal((await actions.list(strandedRunId))[0]?.state, "succeeded");
    assert.equal((await actions.list(canonicalRunId))[0]?.state, "succeeded");
  } finally {
    await database.close();
  }
});

test("scoped reconciliation cannot interrupt a Run owned by another Runtime Host", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const owner = testOwner();
    const runIds = ["owned-run", "other-host-run"];
    for (const runId of runIds) {
      database.prepare(`
        INSERT INTO runs(
          id, owner_user_id, parent_run_id, depth, allow_dangerous_tools,
          status, input, created_at
        ) VALUES (?, ?, NULL, 0, 0, 'running', ?, ?)
      `).run(runId, owner.user.id, runId, Date.now() - 120_000);
    }
    const actions = new RuntimeActionRepository(database);

    assert.deepEqual(await actions.reconcileRunningRuns(["owned-run"]), [{
      runId: "owned-run",
      reason: "legacy_state_incomplete",
    }]);
    assert.deepEqual(await actions.reconcileRunningRuns(["other-host-run"]), [{
      runId: "other-host-run",
      reason: "legacy_state_incomplete",
    }]);
  } finally {
    await database.close();
  }
});

test("legacy waiting_recovery execution loss is migrated to an interruption instead of remaining user-actionable", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const owner = testOwner();
    const runId = "legacy-waiting-recovery-run";
    database.prepare(`
      INSERT INTO runs(id, owner_user_id, parent_run_id, depth, allow_dangerous_tools, status, input, created_at)
      VALUES (?, ?, NULL, 0, 0, 'running', ?, ?)
    `).run(runId, owner.user.id, "legacy interrupted work", Date.now() - 120_000);
    const actions = new RuntimeActionRepository(database);
    const action = await actions.requireRecoveryReview({
      runId,
      reason: "legacy_state_incomplete",
    });

    const interrupted = await actions.reconcileRunningRuns();
    assert.equal(interrupted.length, 1);
    assert.equal(interrupted[0]?.runId, runId);
    assert.equal((await actions.list(runId))[0]?.state, "failed");
    const state = await database.prepare("SELECT COUNT(*) AS count FROM run_recovery_states WHERE run_id = ?")
      .get(runId) as { count: number };
    assert.equal(state.count, 0);
    assert.equal(action.kind, "recovery_review");
  } finally {
    await database.close();
  }
});

test("recovery reconciliation ignores orphaned legacy Actions whose Run no longer exists", async () => {
  const database = new AppDatabase(":memory:");
  try {

    const skills = new SkillService(database);
    const owner = testOwner();
    const runId = "orphan-action-run";
    database.prepare(`
      INSERT INTO runs(
        id, owner_user_id, parent_run_id, depth, allow_dangerous_tools,
        status, input, created_at
      ) VALUES (?, ?, NULL, 0, 0, 'running', ?, ?)
    `).run(runId, owner.user.id, "legacy orphan action", Date.now());
    const actions = new RuntimeActionRepository(database);
    const action = await actions.dispatch({
      runId,
      kind: "planning",
      
      deadlineMs: 1_000,
      metadata: { phase: "planning" },
    });
    await database.prepare("UPDATE runtime_actions SET deadline_at = 0, lease_until = 0 WHERE id = ?")
      .run(action.id);

    await database.exec("PRAGMA foreign_keys = OFF");
    await database.prepare("DELETE FROM runs WHERE id = ?").run(runId);
    await database.exec("PRAGMA foreign_keys = ON");

    assert.equal((await actions.reconcileRunningRuns()).length, 0);
    const orphan = (await database.prepare("SELECT state FROM runtime_actions WHERE id = ?")
      .get(action.id)) as { state: string };
    assert.equal(orphan.state, "dispatched");
  } finally {
    await database.close();
  }
});
