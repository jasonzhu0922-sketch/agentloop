import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_EXECUTION_FAILURE_GUARD_POLICY,
  ExecutionFailureGuard,
  classifyExecutionFailure,
  operationFingerprint,
  reconstructExecutionFailureGuardState,
} from "../src/runtime/execution-failure-guard.ts";
import { materialProgressFromToolEvidence } from "../src/runtime/execution-progress.ts";
import type { AgentLoopToolEvidence } from "../src/runtime/contracts.ts";

const call = (overrides: Record<string, unknown> = {}) => ({
  toolCallId: `call-${Math.random()}`,
  toolName: "computer_run_command",
  gapId: "gap-1",
  stepId: "step-a",
  command: "python3 build.py",
  cwd: "/workspace",
  args: ["--check"],
  ...overrides,
});

const failed = (overrides: Record<string, unknown> = {}) => ({
  ...call(overrides),
  operationStatus: "failed" as const,
  failurePhase: "operation" as const,
  exitCode: 1,
  result: JSON.stringify({ exitCode: 1, stderr: "build failed" }),
});

test("classifies execution failures without treating prepare rejection or cancellation as execution failure", () => {
  assert.equal(classifyExecutionFailure({ operationStatus: "failed", exitCode: 1, failurePhase: "operation" }), "nonzero_exit");
  assert.equal(classifyExecutionFailure({ operationStatus: "failed", reason: "timed_out", failurePhase: "execute" }), "timeout");
  assert.equal(classifyExecutionFailure({ operationStatus: "failed", exitCode: null, signal: "SIGTERM", failurePhase: "operation" }), "terminated");
  assert.equal(classifyExecutionFailure({ operationStatus: "unknown", failurePhase: "prepare" }), undefined);
  assert.equal(classifyExecutionFailure({ operationStatus: "failed", reason: "cancelled", userCancelled: true }), undefined);
  assert.equal(classifyExecutionFailure({ operationStatus: "unknown", failurePhase: "execute", recoverableRead: true }), "execution_error");
});

test("an execution error follows the ordinary bounded correction budget", () => {
  const guard = new ExecutionFailureGuard();
  const blocked = guard.observe({
    ...failed({ toolCallId: "blocked-replay", failurePhase: "execute", operationStatus: "unknown", invocationStatus: "failed" }),
  });
  assert.equal(blocked.decision, "continue");
  assert.equal(["review_stalled_work", "block_repeated_operation"].includes(blocked.decision), false);
  assert.equal(blocked.decision === "review_stalled_work", false);
  assert.equal(blocked.summary.totalFailures, 1);
  assert.match(blocked.reason, /bounded repair/u);
});

test("a structured read_result correction gets a bounded repair opportunity and participates in failure accounting", () => {
  const guard = new ExecutionFailureGuard();
  const result = guard.observe({
    ...call({ toolName: "read_result", toolCallId: "correct-pointer" }),
    operationStatus: "unknown",
    failurePhase: "execute",
    recoverableRead: true,
    result: "BAD_REQUEST: sourcePointer; use suggestedRead",
  });
  assert.equal(result.summary.totalFailures, 1);
  assert.equal(result.state, "closed");
  assert.equal(result.decision === "review_stalled_work", false);
});

test("quarantines the same operation after two actual failures and blocks the third before execution", () => {
  const guard = new ExecutionFailureGuard();
  const first = guard.observe(failed({ toolCallId: "one" }));
  const second = guard.observe(failed({ toolCallId: "two" }));
  assert.equal(first.summary.totalFailures, 1);
  assert.equal(second.summary.sameOperationFailures, 2);
  assert.equal(second.summary.quarantinedOperationFingerprints.length, 1);
  const blocked = guard.beforeExecute(call({ toolCallId: "three" }));
  assert.equal(blocked.decision, "block_repeated_operation");
  assert.equal(["review_stalled_work", "block_repeated_operation"].includes(blocked.decision), true);
});

test("counts different commands in the same failure family and opens the Gap at the configured limit", () => {
  const guard = new ExecutionFailureGuard();
  let result = guard.observe(failed({ toolCallId: "one" }));
  for (let index = 2; index <= DEFAULT_EXECUTION_FAILURE_GUARD_POLICY.gapOpenAfter; index += 1) {
    result = guard.observe(failed({
      toolCallId: `call-${index}`,
      command: `python3 build-${index}.py`,
      args: [],
    }));
    if (index >= DEFAULT_EXECUTION_FAILURE_GUARD_POLICY.sameFailureFamilyStrategyChangeAfter
      && index < DEFAULT_EXECUTION_FAILURE_GUARD_POLICY.gapOpenAfter) {
      assert.equal(result.state, "suspect");
      assert.equal(result.decision === "require_strategy_change", true);
      assert.equal(["review_stalled_work", "block_repeated_operation"].includes(result.decision), false);
      const repair = guard.beforeExecute(call({ toolCallId: `repair-${index}`, command: `repair-${index}`, args: [] }));
      assert.equal(repair.decision, "continue", "Strategy-change advice must leave an unquarantined repair callable");
    }
  }
  assert.equal(result.state, "open");
  assert.equal(result.decision, "review_stalled_work");
  assert.equal(result.summary.totalFailures, 6);
});

test("an open circuit allows a bounded HALF_OPEN probe and material progress closes it", () => {
  const guard = new ExecutionFailureGuard();
  for (let index = 1; index <= 6; index += 1) {
    guard.observe(failed({ toolCallId: `call-${index}`, command: `build-${index}.py` }));
  }
  const probe = guard.beforeExecute(call({ command: "make build", args: [], toolCallId: "probe" }));
  assert.equal(probe.state, "half_open");
  assert.equal(probe.decision, "continue");
  const recovered = guard.observe({
    ...call({ command: "make build", args: [], toolCallId: "probe" }),
    operationStatus: "succeeded",
    result: JSON.stringify({ executionReceipt: { status: "passed" }, fileChanges: [{ path: "dist/app", changeType: "created" }] }),
    materialProgress: true,
  });
  assert.equal(recovered.state, "closed");
  assert.equal(recovered.summary.successfulRecoveries, 1);
  assert.equal(recovered.summary.totalFailures, 0);
});

test("an open circuit does not require a semantic strategy change before a different operation", () => {
  const guard = new ExecutionFailureGuard();
  for (let index = 1; index <= 6; index += 1) {
    guard.observe(failed({ toolCallId: `call-${index}`, command: `build-${index}.py` }));
  }
  // No strategyChanged flag: the guard only checks the deterministic operation
  // identity, not whether the model's approach is "really" different.
  const probe = guard.beforeExecute(call({ command: "python3 diagnose.py", args: [], toolCallId: "probe" }));
  assert.equal(probe.state, "half_open");
  assert.equal(probe.decision, "continue");
  const inconclusive = guard.observe({
    ...call({ command: "python3 diagnose.py", args: [], toolCallId: "probe" }),
    operationStatus: "succeeded",
    materialProgress: false,
  });
  assert.equal(inconclusive.state, "open");
});

test("a repeated failure family no longer blocks the most recent operation as a strategy gate", () => {
  const guard = new ExecutionFailureGuard();
  guard.observe(failed({ toolCallId: "one", command: "cmd1", args: [] }));
  guard.observe(failed({ toolCallId: "two", command: "cmd2", args: [] }));
  guard.observe(failed({ toolCallId: "three", command: "cmd3", args: [] }));
  assert.equal(guard.summary("gap-1").sameFailureFamilyCount, 3);
  // cmd3 is not quarantined (it failed once); retrying it is a normal repair
  // attempt, not a policy violation.
  const retry = guard.beforeExecute(call({ toolCallId: "four", command: "cmd3", args: [] }));
  assert.equal(retry.decision, "continue");
});

test("an exact quarantined operation is still blocked while the circuit is open", () => {
  const guard = new ExecutionFailureGuard();
  guard.observe(failed({ toolCallId: "one", command: "python3 build.py", args: [] }));
  guard.observe(failed({ toolCallId: "two", command: "python3 build.py", args: [] }));
  for (let index = 3; index <= DEFAULT_EXECUTION_FAILURE_GUARD_POLICY.gapOpenAfter; index += 1) {
    guard.observe(failed({ toolCallId: `f-${index}`, command: `build-${index}.py`, args: [] }));
  }
  assert.equal(guard.summary("gap-1").state, "open");
  const repeat = guard.beforeExecute(call({ toolCallId: "repeat", command: "python3 build.py", args: [] }));
  assert.equal(repeat.decision, "block_repeated_operation");
  assert.equal(["review_stalled_work", "block_repeated_operation"].includes(repeat.decision), true);
});

test("unrelated material progress retains the original operation quarantine", () => {
  const guard = new ExecutionFailureGuard();
  guard.observe(failed({ toolCallId: "one" }));
  guard.observe(failed({ toolCallId: "two" }));
  assert.equal(guard.summary("gap-1").quarantinedOperationFingerprints.length, 1);
  guard.observe({
    ...call({ command: "apply patch", toolCallId: "fix" }),
    operationStatus: "succeeded",
    materialProgress: true,
  });
  const retry = guard.beforeExecute(call({ toolCallId: "three" }));
  assert.equal(retry.state, "closed");
  assert.equal(retry.decision, "block_repeated_operation");
});

test("material progress resets the Gap failure budget instead of carrying it into later repairs", () => {
  const guard = new ExecutionFailureGuard();
  for (let index = 1; index <= 5; index += 1) {
    guard.observe(failed({ toolCallId: `call-${index}`, command: `build-${index}.py`, args: [] }));
  }
  const recovered = guard.observe({
    ...call({ command: "apply patch", toolCallId: "fix" }),
    operationStatus: "succeeded",
    materialProgress: true,
  });
  assert.equal(recovered.state, "closed");
  assert.equal(recovered.summary.totalFailures, 0);
  const next = guard.observe(failed({ toolCallId: "later", command: "build-later.py", args: [] }));
  assert.equal(next.state, "closed");
  assert.equal(next.summary.totalFailures, 1);
});

test("a new Step in the same Gap keeps the failure budget and operation identity", () => {
  const guard = new ExecutionFailureGuard();
  const first = guard.observe(failed({ toolCallId: "one", stepId: "step-a" }));
  const sameFingerprint = operationFingerprint(call({ stepId: "step-b" }));
  assert.equal(operationFingerprint(call({ stepId: "step-a" })), sameFingerprint);
  const second = guard.observe(failed({ toolCallId: "two", stepId: "step-b" }));
  assert.equal(second.summary.gapId, first.summary.gapId);
  assert.equal(second.summary.totalFailures, 2);
  assert.equal(second.summary.sameOperationFailures, 2);
  assert.equal(second.summary.quarantinedOperationFingerprints.length, 1);
});

test("restored evidence replays failures and progress without double counting blocked calls", () => {
  const observation = failed({ toolCallId: "plan-a" });
  const first = new ExecutionFailureGuard();
  const result = first.observe(observation);
  const evidence = (overrides: Record<string, unknown> = {}) => ({
    ...observation,
    toolName: observation.toolName,
    isError: true,
    operationStatus: "failed" as const,
    failurePhase: "operation" as const,
    exitCode: 1,
    executionFailure: {
      schema: "agentloop.executionFailure/v1" as const,
      operationFingerprint: result.operationFingerprint,
      failureFamilyFingerprint: result.failureFamilyFingerprint,
      failureClass: result.failureClass,
      gapId: "gap-1",
      state: result.state,
      decision: result.decision,
      materialProgress: false,
    },
    ...overrides,
  });
  const resumed = new ExecutionFailureGuard();
  resumed.restoreEvidence(evidence(), "recovery-step");
  // A replayed duplicate and a runtime-blocked rejection must not add failures.
  resumed.restoreEvidence(evidence(), "recovery-step");
  resumed.restoreEvidence(evidence({ isError: true, failurePhase: "runtime", operationStatus: "unknown" }), "recovery-step");
  assert.equal(resumed.summary("gap-1").totalFailures, 1);
  // A recovered progress marker resets the budget during replay.
  resumed.restoreEvidence({
    toolCallId: "fix",
    toolName: "computer_run_command",
    isError: false,
    operationStatus: "succeeded",
    executionFailure: {
      schema: "agentloop.executionFailure/v1",
      operationFingerprint: "fixed",
      failureFamilyFingerprint: "fixed",
      failureClass: "unknown",
      gapId: "gap-1",
      state: "closed",
      materialProgress: true,
    },
  }, "recovery-step");
  assert.equal(resumed.summary("gap-1").totalFailures, 0);
  assert.equal(resumed.summary("gap-1").quarantinedOperationFingerprints.length, 0);
});

test("fingerprints exclude ToolCall ID but preserve command identity", () => {
  const first = operationFingerprint(call({ toolCallId: "a" }));
  const second = operationFingerprint(call({ toolCallId: "b" }));
  const changed = operationFingerprint(call({ toolCallId: "c", args: ["--other"] }));
  assert.equal(first, second);
  assert.notEqual(first, changed);
  // A Gap opened after the failure must not change the command identity.
  assert.equal(operationFingerprint(call({ gapId: undefined })), operationFingerprint(call({ gapId: "new-gap" })));
});

test("restored evidence keeps the same Gap budget across a Plan revision", () => {
  const first = new ExecutionFailureGuard();
  const observation = failed({ toolCallId: "plan-a", stepId: "step-a" });
  const result = first.observe(observation);
  const evidence = {
    toolCallId: observation.toolCallId,
    toolName: observation.toolName,
    isError: true,
    failurePhase: "operation" as const,
    operationStatus: "failed" as const,
    exitCode: 1,
    executionFailure: {
      schema: "agentloop.executionFailure/v1" as const,
      operationFingerprint: result.operationFingerprint,
      failureFamilyFingerprint: result.failureFamilyFingerprint,
      failureClass: result.failureClass,
      gapId: "gap-1",
      state: result.state,
      decision: result.decision,
      materialProgress: false,
    },
  };
  const resumed = new ExecutionFailureGuard();
  resumed.restoreEvidence(evidence, "recovery-step");
  const next = resumed.observe(failed({ toolCallId: "plan-b", stepId: "recovery-step" }));
  assert.equal(next.summary.gapId, "gap-1");
  assert.equal(next.summary.totalFailures, 2);
});

test("durable execution events rebuild the same Gap budget for a repair Step", () => {
  const fingerprint = operationFingerprint(call());
  const failure = (toolCallId: string, stepId: string) => ({
    type: "execution.failure_observed",
    data: {
      schema: "agentloop.executionFailure/v1",
      toolCallId,
      toolName: "computer_run_command",
      stepId,
      failureClass: "nonzero_exit",
      operationFingerprint: fingerprint,
      failureFamilyFingerprint: "family-exit-1",
      state: stepId === "build" ? "closed" : "suspect",
      decision: "continue",
      materialProgress: false,
      exitCode: 1,
    },
  });
  const replay = [failure("one", "build"), failure("one", "build"), failure("one", "repair"),
    failure("other", "independent"), { ...failure("blocked", "build"), type: "execution.failure_circuit_opened",
      data: {...failure("blocked", "build").data, decision: "block_repeated_operation"} }];
  const restored = new ExecutionFailureGuard({state:reconstructExecutionFailureGuardState([...replay, ...replay],
    {stepIds:["build","repair"],scopeStepId:"replacement"})});
  assert.equal(restored.summary(undefined, "replacement").totalFailures, 2);
  assert.equal(restored.summary(undefined, "replacement").blockedAttempts, 1);
  assert.equal(restored.summary(undefined, "independent").totalFailures, 1);
  const state = reconstructExecutionFailureGuardState(
    [failure("one", "build"), failure("two", "build")],
    { gapId: "gap-1", stepIds: ["build", "repair"] },
  );
  const guard = new ExecutionFailureGuard({ state });
  assert.equal(guard.summary("gap-1").totalFailures, 2);
  assert.equal(guard.summary("gap-1").quarantinedOperationFingerprints.length, 1);
  assert.equal(guard.beforeExecute(call({ toolCallId: "three", stepId: "repair" })).decision, "block_repeated_operation");
  const next = guard.observe(failed({ toolCallId: "three", stepId: "repair" }));
  assert.equal(next.summary.gapId, "gap-1");
  assert.equal(next.summary.totalFailures, 3);
  assert.equal(next.summary.sameOperationFailures, 3);
});


const toolEvidence = (result: unknown, overrides: Partial<AgentLoopToolEvidence> = {}): AgentLoopToolEvidence => ({
  toolCallId: "call-1",
  toolName: "computer_run_command",
  result: JSON.stringify(result),
  invocationStatus: "completed",
  operationStatus: "succeeded",
  isError: false,
  ...overrides,
});

test("an unrelated successful command is not material progress", () => {
  // A plain exit-0 command carries an executionReceipt but changed nothing.
  assert.equal(materialProgressFromToolEvidence(toolEvidence({
    exitCode: 0,
    stdout: "",
    executionReceipt: {
      schema: "agentloop.commandExecutionReceipt/v1",
      startState: "started",
      completionState: "exited",
      effectScope: "workspace",
      workspaceFileChanges: { coverage: "complete", count: 0 },
    },
  })), false);
  // Renaming the script or adding meaningless arguments does not help either.
  assert.equal(materialProgressFromToolEvidence(toolEvidence({
    exitCode: 0,
    executionReceipt: {
      schema: "agentloop.commandExecutionReceipt/v1",
      startState: "started",
      completionState: "exited",
      workspaceFileChanges: { coverage: "complete", count: 0 },
    },
  })), false);
});

test("file product changes preserve progress while an undeclared evidence receipt alone cannot prove it", () => {
  assert.equal(materialProgressFromToolEvidence(toolEvidence({
    exitCode: 0,
    executionReceipt: {
      schema: "agentloop.commandExecutionReceipt/v1",
      startState: "started",
      completionState: "exited",
      workspaceFileChanges: { coverage: "complete", count: 2 },
    },
    fileChanges: [{ path: "src/app.ts", changeType: "modified" }],
  })), false);
  assert.equal(materialProgressFromToolEvidence(toolEvidence(
    { artifactReceipt: { schema: "agentloop.artifactReceipt/v1", artifact: { path: "src/app.ts", sha256: "a".repeat(64), bytes: 3 } } },
    { toolName: "computer_write_file" },
  )), true);
  assert.equal(materialProgressFromToolEvidence(toolEvidence({
    evidenceReceipt: { schema: "agentloop.evidenceReceipt/v1" },
  })), false);
});

test("failed or blocked results never count as progress", () => {
  const changed = { fileChanges: [{ path: "src/app.ts" }] };
  assert.equal(materialProgressFromToolEvidence(toolEvidence(changed, { isError: true })), false);
  assert.equal(materialProgressFromToolEvidence(toolEvidence(changed, { operationStatus: "failed" })), false);
});
