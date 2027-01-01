import type { CanonicalGoalGap } from "./canonical-run-state.ts";
import type { ToolReceipt } from "./tool-output-protocol.ts";
import { createHash } from "node:crypto";
import { classifyToolOperationOutcome } from "./tool-operation-outcome.ts";

export type ExecutionCircuitState = "closed" | "suspect" | "open" | "half_open";
export type ExecutionFailureClass =
  | "result_unavailable"
  | "input_rejected"
  | "nonzero_exit"
  | "timeout"
  | "terminated"
  | "spawn_error"
  | "execution_error"
  | "unknown";
export type ExecutionGuardDecision =
  | "continue"
  | "require_strategy_change"
  | "block_repeated_operation"
  | "review_stalled_work"
  | "recover"
  | "stop";

export interface ExecutionFailureGuardPolicy {
  readonly sameOperationQuarantineAfter: number;
  readonly sameFailureFamilyStrategyChangeAfter: number;
  readonly gapOpenAfter: number;
  readonly compactionReviewAfter: number;
}

export const DEFAULT_EXECUTION_FAILURE_GUARD_POLICY: ExecutionFailureGuardPolicy = Object.freeze({
  sameOperationQuarantineAfter: 2,
  sameFailureFamilyStrategyChangeAfter: 3,
  gapOpenAfter: 6,
  compactionReviewAfter: 2,
});

export interface ExecutionFailureSummary {
  readonly gapId?: string;
  readonly stepId?: string;
  readonly state: ExecutionCircuitState;
  readonly totalFailures: number;
  readonly blockedAttempts: number;
  readonly sameOperationFailures: number;
  readonly sameFailureFamilyCount: number;
  readonly successfulRecoveries: number;
  readonly materialProgressCount: number;
  readonly repeatedCommandCount: number;
  readonly compactionCountSinceLastProgress: number;
  readonly lastFailure?: {
    readonly toolCallId: string;
    readonly operationFingerprint: string;
    readonly failureClass: ExecutionFailureClass;
    readonly exitCode?: number | null;
    readonly resultRef?: string;
  };
  readonly failedToolCallIds: readonly string[];
  readonly quarantinedOperationFingerprints: readonly string[];
}

export interface ExecutionGuardResult {
  readonly decision: ExecutionGuardDecision;
  readonly state: ExecutionCircuitState;
  readonly reason: string;
  readonly summary: ExecutionFailureSummary;
  readonly operationFingerprint: string;
  readonly failureFamilyFingerprint: string;
  readonly failureClass: ExecutionFailureClass;
  readonly materialProgress: boolean;
}

export interface ExecutionFailureGuardState {
  readonly schema: "agentloop.executionFailureGuard/v1";
  readonly version: 1;
  readonly scopes: Readonly<Record<string, ExecutionFailureScopeState>>;
}

interface ExecutionFailureScopeState {
  readonly gapId?: string;
  readonly stepId?: string;
  readonly state: ExecutionCircuitState;
  readonly totalFailures: number;
  readonly blockedAttempts: number;
  readonly successfulRecoveries: number;
  readonly materialProgressCount: number;
  readonly compactionCountSinceLastProgress: number;
  readonly lastOperationFingerprint?: string;
  readonly lastFailureFamilyFingerprint?: string;
  readonly sameOperationFailures: number;
  readonly sameFailureFamilyCount: number;
  readonly repeatedCommandCount: number;
  readonly quarantinedOperationFingerprints: readonly string[];
  readonly failedToolCallIds: readonly string[];
  readonly lastFailure?: ExecutionFailureSummary["lastFailure"];
  readonly halfOpenOperationFingerprint?: string;
}

export interface ExecutionFailureGuardEvent {
  readonly type: string;
  readonly data: Readonly<Record<string, unknown>>;
}

/** Only a formal Step relationship assigns a repair budget. A target-level
 * Gap by itself cannot group all Steps in the Run. */
export function executionFailureGap(gaps: readonly CanonicalGoalGap[], stepId?: string) {
  if (!stepId) return undefined;
  const open = gaps.filter(gap => gap.status === "open");
  return open.find(gap => gap.stepId === stepId)
    ?? open.find(gap => gap.repairScopeStepIds?.includes(stepId))
    ?? open.find(gap => gap.repairStepIds?.includes(stepId));
}

/**
 * Rebuilds the persisted failure budget from the durable execution events.
 * This is the cross-Plan/restart path; it never replays a Tool or a side effect.
 */
export function reconstructExecutionFailureGuardState(
  events: readonly ExecutionFailureGuardEvent[],
  options: { readonly gapId?: string; readonly stepIds?: readonly string[]; readonly scopeStepId?: string } = {},
): ExecutionFailureGuardState {
  const guard = new ExecutionFailureGuard();
  const lineageStepIds = new Set(options.stepIds ?? []);
  const receipts = new Map<string, ToolReceipt>();
  for (const event of events) {
    if (event.type === "tool.result_committed" && typeof event.data.toolCallId === "string" && event.data.toolReceipt) {
      receipts.set(event.data.toolCallId, event.data.toolReceipt as ToolReceipt);
    }
    if (event.data.schema !== "agentloop.executionFailure/v1") continue;
    if (event.type !== "execution.failure_circuit_opened" && event.type !== "execution.failure_observed" && event.type !== "execution.failure_circuit_recovered") continue;
    const toolCallId = event.data.toolCallId;
    const fingerprint = event.data.operationFingerprint;
    const family = event.data.failureFamilyFingerprint;
    const failureClass = event.data.failureClass;
    if (typeof toolCallId !== "string" || typeof fingerprint !== "string" || typeof family !== "string" || !isFailureClass(failureClass)) continue;
    const eventStepId = typeof event.data.stepId === "string" ? event.data.stepId : undefined;
    // Failures observed before the Gap existed carry only their Step identity;
    // attribute those in the active repair lineage to the stable Gap.
    const gapId = eventStepId && lineageStepIds.has(eventStepId) && options.scopeStepId
      ? options.gapId : typeof event.data.gapId === "string"
      ? event.data.gapId
      : options.gapId !== undefined && eventStepId !== undefined && (lineageStepIds.size === 0 || lineageStepIds.has(eventStepId))
        ? options.gapId : undefined;
    const scopeStepId = options.scopeStepId && eventStepId && lineageStepIds.has(eventStepId) ? options.scopeStepId : eventStepId;
    if (event.type === "execution.failure_circuit_opened") {
      if (event.data.decision === "block_repeated_operation") guard.recordBlocked(toolCallId, gapId, scopeStepId, eventStepId);
      continue;
    }
    guard.restoreEvidence({
      toolCallId, toolReceipt: receipts.get(toolCallId),
      repairedRead: typeof event.data.repairedRead === "string" ? event.data.repairedRead : undefined,
      toolName: typeof event.data.toolName === "string" ? event.data.toolName : "unknown",
      isError: event.type === "execution.failure_observed",
      failurePhase: event.data.failurePhase === "prepare" ? "prepare" : "operation",
      operationStatus: failureClass === "input_rejected" ? "unknown" : event.type === "execution.failure_observed" ? "failed" : "succeeded",
      ...(typeof event.data.exitCode === "number" || event.data.exitCode === null ? { exitCode: event.data.exitCode } : {}),
      executionFailure: {
        operationFingerprint: fingerprint,
        failureFamilyFingerprint: family,
        failureClass,
        ...(gapId === undefined ? {} : { gapId }),
        state: "closed",
        materialProgress: event.type === "execution.failure_circuit_recovered" || event.data.materialProgress === true,
      },
    }, scopeStepId, eventStepId);
  }
  return guard.snapshot;
}

export function isFailureClass(value: unknown): value is ExecutionFailureClass {
  return value === "result_unavailable" || value === "input_rejected" || value === "nonzero_exit" || value === "timeout" || value === "terminated"
    || value === "spawn_error" || value === "execution_error" || value === "unknown";
}

export interface ExecutionGuardCall {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly stepId?: string;
  readonly gapId?: string;
  readonly command?: unknown;
  readonly cwd?: unknown;
  readonly args?: unknown;
  readonly computationInputs?: unknown;
  readonly outputBindings?: unknown;
  readonly inputVersion?: string;
  /**
   * @deprecated Strategy quality is no longer assessed before execution.
   * The field is accepted for backward compatibility and deliberately ignored.
   */
  readonly strategyChanged?: boolean;
}

function producerError(input: { toolCallId: string; toolName: string; toolReceipt?: ToolReceipt }) {
  const receipt = input.toolReceipt;
  return receipt?.protocolStatus === "valid" && receipt.invocation?.toolCallId === input.toolCallId
    && receipt.invocation.toolName === input.toolName
    && receipt.invocation.status === "completed" && receipt.operation?.status === "failed"
    && receipt.output?.operation?.status === "failed" && !receipt.statusConflicts?.length
    ? receipt.output.error : undefined;
}

export interface ExecutionGuardObservation extends ExecutionGuardCall {
  readonly toolReceipt?: ToolReceipt;
  readonly invocationStatus?: "completed" | "failed" | "rejected";
  readonly failurePhase?: "prepare" | "execute" | "operation" | "runtime";
  readonly operationStatus?: "succeeded" | "failed" | "unknown";
  readonly exitCode?: number | null;
  readonly signal?: string | null;
  readonly reason?: string;
  readonly result?: unknown;
  readonly resultRef?: string;
  readonly materialProgress?: boolean;
  readonly repairedRead?: string;
  readonly userCancelled?: boolean;
  /** A correction exists, but repeated no-progress failures still consume the
   * existing repair budget. The first failure leaves room for normal repair. */
  readonly recoverableRead?: boolean;
}

export function classifyExecutionFailure(input: Pick<ExecutionGuardObservation, "operationStatus" | "exitCode" | "signal" | "reason" | "failurePhase" | "userCancelled" | "recoverableRead"> & Partial<Pick<ExecutionGuardObservation, "invocationStatus">>): ExecutionFailureClass | undefined {
  if (input.userCancelled || input.reason === "cancelled" || input.failurePhase === "prepare" || input.invocationStatus === "rejected" || input.operationStatus === "succeeded") return undefined;
  const outcome = classifyToolOperationOutcome({
    ...(input.operationStatus === undefined ? {} : { operationStatus: input.operationStatus }),
    ...(input.exitCode === undefined ? {} : { exitCode: input.exitCode }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    ...(input.reason === "timed_out" ? { timedOut: true } : {}),
  });
  if (input.reason === "timed_out" || outcome.reason === "timed_out") return "timeout";
  if (outcome.reason === "terminated_by_signal") return "terminated";
  if (outcome.reason === "nonzero_exit_code") return "nonzero_exit";
  if (input.failurePhase === "execute" || input.reason === "spawn_error") return "execution_error";
  if (input.operationStatus === "unknown" || outcome.status === "unknown") return "unknown";
  return input.operationStatus === "failed" ? "execution_error" : undefined;
}

export function operationFingerprint(input: Omit<ExecutionGuardCall, "strategyChanged">): string {
  // Step, Gap and ToolCall identities are deliberately excluded: a Plan
  // revision, a new model turn or a freshly opened Gap must not turn the same
  // command into a different operation.
  return digest({
    toolName: input.toolName,
    command: normalizeFingerprintValue(input.command),
    cwd: normalizeFingerprintValue(input.cwd),
    args: normalizeFingerprintValue(input.args),
    computationInputs: normalizeFingerprintValue(input.computationInputs),
    outputBindings: normalizeFingerprintValue(input.outputBindings),
    inputVersion: input.inputVersion,
  });
}

export function failureFamilyFingerprint(failureClass: ExecutionFailureClass, input: Pick<ExecutionGuardObservation, "exitCode" | "signal" | "result" | "failurePhase"> & { toolName?: string }): string {
  return digest({
    failureClass, toolName: input.toolName, phase: input.failurePhase,
    ...(failureClass === "input_rejected" ? { diagnostic: inputRejectionIdentity(input.result) } : {}),
    exitCode: typeof input.exitCode === "number" ? input.exitCode : input.exitCode === null ? null : undefined,
    signal: typeof input.signal === "string" ? input.signal : undefined,
  });
}

/** A changing script body is not a correction of the same invalid JSON field.
 * Keep schema diagnostics, never arbitrary argument values, in the identity.
 */
export function inputRejectionIdentity(result: unknown): unknown {
  let value = result;
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return undefined; }
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const action = record.actionInputDiagnostic;
  if (action !== null && typeof action === "object" && !Array.isArray(action)) {
    const diagnostic = action as Record<string, unknown>;
    return { code: diagnostic.code, path: diagnostic.jsonPointer, category: diagnostic.category, allowedStructure: diagnostic.allowedStructure };
  }
  if (typeof record.code !== "string" || typeof record.path !== "string" || typeof record.keyword !== "string") return undefined;
  return { code: record.code, path: record.path, keyword: record.keyword, expectedType: record.expectedType,
    actualType: record.actualType, allowed_fields: record.allowed_fields, required_fields: record.required_fields };
}

// Window corrections remain local. A missing prerequisite precedes any
// selection, so alternating references cannot buy another repair budget.
function failureScopeKey(base: string, tool: string, failure: ExecutionFailureClass | undefined, fingerprint: string) {
  return tool === "read_result" && failure !== undefined && failure !== "result_unavailable"
    ? `${base}/read:${fingerprint}` : base;
}

export class ExecutionFailureGuard {
  private readonly scopes = new Map<string, ExecutionFailureScopeState>();
  private readonly countedToolCallIds = new Set<string>();
  private readonly policy: ExecutionFailureGuardPolicy;

  constructor(input: { readonly policy?: Partial<ExecutionFailureGuardPolicy>; readonly state?: ExecutionFailureGuardState } = {}) {
    this.policy = { ...DEFAULT_EXECUTION_FAILURE_GUARD_POLICY, ...(input.policy ?? {}) };
    for (const [key, value] of Object.entries(input.state?.scopes ?? {})) this.scopes.set(key, value);
  }

  get snapshot(): ExecutionFailureGuardState {
    return { schema: "agentloop.executionFailureGuard/v1", version: 1, scopes: Object.fromEntries(this.scopes) };
  }

  /** Rehydrates counters from persisted evidence without replaying a Tool. */
  restoreEvidence(evidence: Readonly<{
    readonly toolCallId: string;
    readonly toolName: string;
    readonly isError: boolean;
    readonly repairedRead?: string;
    readonly toolReceipt?: ToolReceipt;
    readonly failurePhase?: "prepare" | "execute" | "operation" | "runtime";
    readonly operationStatus?: "succeeded" | "failed" | "unknown";
    readonly exitCode?: number | null;
    readonly resultRef?: { readonly resultId: string };
    readonly executionFailure?: {
      readonly operationFingerprint: string;
      readonly failureFamilyFingerprint: string;
      readonly failureClass: ExecutionFailureClass;
      readonly gapId?: string;
      readonly state: ExecutionCircuitState;
      readonly materialProgress: boolean;
    };
  }>, stepId?: string, producerStepId = stepId): void {
    const identity = evidence.executionFailure;
    // Input rejections consume repair attempts without claiming execution.
    // Old evidence without the new class keeps its historical semantics.
    if (identity === undefined || evidence.failurePhase === "prepare" && identity.failureClass !== "input_rejected" || evidence.failurePhase === "runtime") return;
    if (!this.firstObservation(producerStepId, evidence.toolCallId)) return;
    const baseKey = scopeKeyFor({ gapId: identity.gapId, stepId });
    const key = evidence.repairedRead ? baseKey + "/read:" + evidence.repairedRead : failureScopeKey(baseKey, evidence.toolName, evidence.isError ? identity.failureClass : undefined, identity.operationFingerprint);
    const prior = this.scopes.get(key) ?? emptyScope({ gapId: identity.gapId, stepId });
    if (identity.materialProgress) {
      this.scopes.set(key, resetAfterProgress(prior));
      return;
    }
    if (!evidence.isError) return;
    this.scopes.set(key, this.advanceFailure(prior, {
      toolCallId: evidence.toolCallId,
      operationFingerprint: identity.operationFingerprint,
      failureFamilyFingerprint: identity.failureFamilyFingerprint,
      failureClass: identity.failureClass,
      retry: producerError(evidence)?.retry,
      ...(evidence.exitCode === undefined ? {} : { exitCode: evidence.exitCode }),
      ...(evidence.resultRef === undefined ? {} : { resultRef: evidence.resultRef.resultId }),
    }));
  }

  private firstObservation(stepId: string | undefined, toolCallId: string) {
    const key = JSON.stringify([stepId, toolCallId]);
    if (this.countedToolCallIds.has(key)) return false;
    this.countedToolCallIds.add(key);
    return true;
  }

  // Only a committed rejection consumes an attempt. Previewing a grant or an
  // operation cannot spend budget, and no failed execution is invented.
  recordBlocked(toolCallId: string, gapId?: string, stepId?: string, producerStepId = stepId) {
    const key = scopeKeyFor({gapId, stepId});
    const prior = this.scopes.get(key) ?? emptyScope({gapId, stepId});
    const next = this.firstObservation(producerStepId, toolCallId)
      ? { ...prior, blockedAttempts: prior.blockedAttempts + 1 } : prior;
    this.scopes.set(key, next);
    return { exhausted: this.exhausted(next), summary: summarize(next) };
  }

  private exhausted(scope: ExecutionFailureScopeState) {
    return scope.totalFailures + scope.blockedAttempts > this.policy.gapOpenAfter;
  }

  exhaustedFor(gapId?: string, stepId?: string) {
    const base = scopeKeyFor({gapId, stepId});
    return [...this.scopes].some(([key, scope]) => (key === base || key.startsWith(base + "/read:")) && this.exhausted(scope));
  }

  beforeExecute(call: ExecutionGuardCall): ExecutionGuardResult {
    const scopeKey = scopeKeyFor(call);
    const scope = this.scopes.get(scopeKey) ?? emptyScope(call);
    const fingerprint = operationFingerprint(call);
    const family = scope.lastFailureFamilyFingerprint ?? failureFamilyFingerprint("unknown", {});
    // Quarantine is the only deterministic pre-execution block: an exact
    // operation that already failed repeatedly may not repeat a side effect.
    // Whether the model "changed strategy" is not assessed here, because a
    // fingerprint diff cannot tell a real repair from a rename.
    if (scope.quarantinedOperationFingerprints.includes(fingerprint) && call.toolName !== "read_result") {
      return this.result(scope, call, "block_repeated_operation", "This operation is quarantined by its failure receipt or repeated failures. Change the operation before retrying.", fingerprint, family, "unknown", false);
    }
    if (scope.state === "open") {
      // Any non-quarantined operation may probe the open circuit once. A probe
      // that fails returns to OPEN; only verified material progress closes it.
      const next = { ...scope, state: "half_open" as const, halfOpenOperationFingerprint: fingerprint };
      // Preview only. The committed outcome advances this budget once.
      return this.result(next, call, "continue", "A different operation is allowed as a bounded HALF_OPEN probe.", fingerprint, family, "unknown", false);
    }
    return this.result(scope, call, "continue", "Execution path is within the current failure budget.", fingerprint, family, "unknown", false);
  }

  observe(observation: ExecutionGuardObservation): ExecutionGuardResult {
    const receipt = observation.toolReceipt;
    const unavailable = observation.toolName === "read_result" && observation.invocationStatus === "failed"
      && receipt?.invocation?.toolName === observation.toolName && receipt.invocation.toolCallId === observation.toolCallId
      && receipt.invocation.status === "failed" && receipt.resultReadDiagnostic?.reason === "source_unavailable"
      && observation.failurePhase === "execute" && observation.operationStatus !== "succeeded"
      && !observation.userCancelled && observation.reason !== "cancelled";
    const failureClass = unavailable ? "result_unavailable" : classifyExecutionFailure(observation)
      ?? (!observation.userCancelled && observation.failurePhase === "prepare" && observation.invocationStatus === "rejected" ? "input_rejected" : undefined);
    const fingerprint = operationFingerprint(observation);
    const baseKey = scopeKeyFor(observation);
    const scopeKey = observation.repairedRead ? baseKey + "/read:" + observation.repairedRead
      : failureScopeKey(baseKey, observation.toolName, failureClass, fingerprint);
    const prior = this.scopes.get(scopeKey) ?? emptyScope(observation);
    if (!this.firstObservation(observation.stepId, observation.toolCallId)) {
      return this.result(prior, observation, "continue", "The ToolCall was already observed; its failure budget was not counted twice.", fingerprint, prior.lastFailureFamilyFingerprint ?? failureFamilyFingerprint("unknown", {}), "unknown", false);
    }
    if (failureClass === undefined) {
      const materialProgress = observation.materialProgress === true;
      const next = materialProgress
        ? resetAfterProgress(prior)
        // A probe that produced no verified progress does not close the
        // circuit; return to OPEN so the next attempt stays bounded.
        : prior.state === "half_open"
          ? { ...prior, state: "open" as const, halfOpenOperationFingerprint: undefined }
          : prior;
      this.scopes.set(scopeKey, next);
      return this.result(next, observation, "continue",
        materialProgress ? "Material progress closed the execution circuit and reset the failure budget."
          : prior.state === "half_open" ? "The HALF_OPEN probe succeeded without verified progress; the circuit remains open."
            : "The operation did not add material progress; failure budget remains intact.",
        fingerprint, prior.lastFailureFamilyFingerprint ?? failureFamilyFingerprint("unknown", {}), "unknown", materialProgress);
    }
    const error = producerError(observation);
    const family = unavailable ? failureFamilyFingerprint(failureClass, {})
      : observation.toolName === "read_result" ? fingerprint
      : error ? digest({ toolName: observation.toolName, failureClass, code: error.code, retry: error.retry })
      : failureFamilyFingerprint(failureClass, observation);
    const next = this.advanceFailure(prior, {
      toolCallId: observation.toolCallId,
      retry: error?.retry,
      operationFingerprint: fingerprint,
      failureFamilyFingerprint: family,
      failureClass,
      ...(observation.exitCode === undefined ? {} : { exitCode: observation.exitCode }),
      ...(observation.resultRef === undefined ? {} : { resultRef: observation.resultRef }),
    });
    this.scopes.set(scopeKey, next);
    const decision: ExecutionGuardDecision = this.exhausted(next) ? "stop"
      : next.state === "open" ? "review_stalled_work"
      : unavailable && next.sameOperationFailures >= this.policy.sameOperationQuarantineAfter ? "require_strategy_change"
      : next.quarantinedOperationFingerprints.includes(fingerprint) ? "require_strategy_change"
        : next.sameFailureFamilyCount >= this.policy.sameFailureFamilyStrategyChangeAfter ? "require_strategy_change" : "continue";
    return this.result(next, observation, decision,
      next.state === "open" ? "The operation path reached its failure limit. Use one bounded different operation or stop with the remaining gap."
        : unavailable ? "The source is unavailable to this work. Use a valid input or revisit its binding."
        : error?.retry === "after_correction" || error?.retry === "never" ? "The producer rejected a direct retry. Use the committed diagnostic to correct the input or choose another operation."
        : next.quarantinedOperationFingerprints.includes(fingerprint) ? "The same operation failed repeatedly and is quarantined before another side effect."
          : next.sameFailureFamilyCount >= this.policy.sameFailureFamilyStrategyChangeAfter ? "The failure family repeated; change the execution approach or submit an honest incomplete candidate." : "The failure is retained for bounded repair.",
      fingerprint, family, failureClass, false);
  }

  private advanceFailure(prior: ExecutionFailureScopeState, failure: {
    readonly retry?: string;
    readonly toolCallId: string;
    readonly operationFingerprint: string;
    readonly failureFamilyFingerprint: string;
    readonly failureClass: ExecutionFailureClass;
    readonly exitCode?: number | null;
    readonly resultRef?: string;
  }): ExecutionFailureScopeState {
    const sameOperationFailures = prior.lastOperationFingerprint === failure.operationFingerprint ? prior.sameOperationFailures + 1 : 1;
    const sameFailureFamilyCount = prior.lastFailureFamilyFingerprint === failure.failureFamilyFingerprint ? prior.sameFailureFamilyCount + 1 : 1;
    const totalFailures = prior.totalFailures + 1;
    // Never cache a negative authorization decision. Recheck on every read.
    const repeated = sameOperationFailures >= this.policy.sameOperationQuarantineAfter;
    const quarantine = failure.failureClass !== "result_unavailable" && (failure.retry === "after_correction" || failure.retry === "never" || repeated);
    const state: ExecutionCircuitState = totalFailures + prior.blockedAttempts >= this.policy.gapOpenAfter
      ? "open"
      : quarantine || repeated || sameFailureFamilyCount >= this.policy.sameFailureFamilyStrategyChangeAfter
        ? "suspect" : "closed";
    const quarantined = quarantine
        ? [...new Set([...prior.quarantinedOperationFingerprints, failure.operationFingerprint])]
        : prior.quarantinedOperationFingerprints;
    return {
      ...prior,
      state,
      totalFailures,
      lastOperationFingerprint: failure.operationFingerprint,
      lastFailureFamilyFingerprint: failure.failureFamilyFingerprint,
      sameOperationFailures,
      sameFailureFamilyCount,
      repeatedCommandCount: prior.repeatedCommandCount + (sameOperationFailures > 1 ? 1 : 0),
      quarantinedOperationFingerprints: quarantined,
      failedToolCallIds: [...prior.failedToolCallIds, failure.toolCallId].slice(-32),
      lastFailure: { toolCallId: failure.toolCallId, operationFingerprint: failure.operationFingerprint, failureClass: failure.failureClass, ...(failure.exitCode === undefined ? {} : { exitCode: failure.exitCode }), ...(failure.resultRef === undefined ? {} : { resultRef: failure.resultRef }) },
    };
  }

  recordCompaction(gapId?: string, stepId?: string): ExecutionFailureSummary {
    const key = scopeKeyFor({ gapId, stepId });
    const prior = this.scopes.get(key) ?? emptyScope({ gapId, stepId });
    const next = { ...prior, compactionCountSinceLastProgress: prior.compactionCountSinceLastProgress + 1 };
    this.scopes.set(key, next);
    return summarize(next);
  }

  summary(gapId?: string, stepId?: string): ExecutionFailureSummary {
    return summarize(this.scopes.get(scopeKeyFor({ gapId, stepId })) ?? emptyScope({ gapId, stepId }));
  }

  private result(scope: ExecutionFailureScopeState, call: ExecutionGuardCall, decision: ExecutionGuardDecision, reason: string, fingerprint: string, family: string, failureClass: ExecutionFailureClass, materialProgress: boolean): ExecutionGuardResult {
    return { decision, state: scope.state, reason, summary: { ...summarize(scope), stepId: call.stepId }, operationFingerprint: fingerprint, failureFamilyFingerprint: family, failureClass, materialProgress };
  }
}

function scopeKeyFor(input: Pick<ExecutionGuardCall, "gapId" | "stepId">): string {
  // The canonical Gap is the stable budget scope across Step and Plan
  // revisions. A Step scope is only a fallback when no Gap is available.
  return input.gapId !== undefined ? `gap:${input.gapId}` : `step:${input.stepId ?? "unknown"}`;
}

function emptyScope(input: Pick<ExecutionGuardCall, "gapId" | "stepId">): ExecutionFailureScopeState {
  return { gapId: input.gapId, stepId: input.stepId, state: "closed", totalFailures: 0, blockedAttempts: 0, successfulRecoveries: 0, materialProgressCount: 0, compactionCountSinceLastProgress: 0, sameOperationFailures: 0, sameFailureFamilyCount: 0, repeatedCommandCount: 0, quarantinedOperationFingerprints: [], failedToolCallIds: [] };
}

function resetAfterProgress(prior: ExecutionFailureScopeState): ExecutionFailureScopeState {
  return {
    ...prior,
    state: "closed",
    // A verified progress point starts a fresh repair budget while the
    // historical failure evidence remains available for audit.
    totalFailures: 0, blockedAttempts: 0,
    successfulRecoveries: prior.state === "closed" ? prior.successfulRecoveries : prior.successfulRecoveries + 1,
    materialProgressCount: prior.materialProgressCount + 1,
    compactionCountSinceLastProgress: 0,
    sameOperationFailures: 0,
    sameFailureFamilyCount: 0,
    repeatedCommandCount: 0,
    quarantinedOperationFingerprints: prior.quarantinedOperationFingerprints,
    halfOpenOperationFingerprint: undefined,
  };
}

function summarize(scope: ExecutionFailureScopeState): ExecutionFailureSummary {
  return { gapId: scope.gapId, stepId: scope.stepId, state: scope.state, totalFailures: scope.totalFailures, blockedAttempts: scope.blockedAttempts, sameOperationFailures: scope.sameOperationFailures, sameFailureFamilyCount: scope.sameFailureFamilyCount, successfulRecoveries: scope.successfulRecoveries, materialProgressCount: scope.materialProgressCount, repeatedCommandCount: scope.repeatedCommandCount, compactionCountSinceLastProgress: scope.compactionCountSinceLastProgress, lastFailure: scope.lastFailure, failedToolCallIds: scope.failedToolCallIds, quarantinedOperationFingerprints: scope.quarantinedOperationFingerprints };
}

function normalizeFingerprintValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeFingerprintValue);
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort().map(key => [key, normalizeFingerprintValue((value as Record<string, unknown>)[key])]));
  return value;
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(normalizeFingerprintValue(value))).digest("hex");
}
