import { classifyToolOperationOutcome, type ToolInvocationStatus, type ToolOperationOutcome, type ToolOperationStatus } from './tool-operation-outcome.ts';
import { createToolReceipt, inspectToolOutput, type ToolReceipt } from './tool-output-protocol.ts';
import { createHash } from 'node:crypto';
import { parseRuntimeResultRef, type RuntimeResultRef } from './runtime-result.ts';

export interface ToolEventOutcome {
  readonly invocationStatus: ToolInvocationStatus;
  readonly operation: ToolOperationOutcome;
  readonly isError: boolean;
  readonly failurePhase?: 'prepare' | 'execute' | 'operation' | 'runtime';
  readonly conflicts?: readonly string[];
}

/** One interpretation for old and new committed events. Missing legacy success
 * evidence stays unknown; live normal return remains a separate observation. */
export function toolEventOutcome(type: string, data: Readonly<Record<string, unknown>>): ToolEventOutcome {
  if (type !== 'tool.completed') return {
    invocationStatus: type === 'tool.rejected' ? 'rejected' : 'failed',
    operation: { status: 'unknown' }, isError: true,
    failurePhase: ['prepare', 'execute', 'operation', 'runtime'].includes(String(data.failurePhase))
      ? data.failurePhase as ToolEventOutcome['failurePhase'] : type === 'tool.rejected' ? 'prepare' : 'execute',
  };
  const value = data.result;
  const rawOutcome = classifyToolOperationOutcome(value);
  const recordedExit = typeof data.exitCode === 'number' || data.exitCode === null
    ? classifyToolOperationOutcome({ exitCode: data.exitCode }) : undefined;
  const declaration = inspectToolOutput(value);
  const rawHasOutcome = rawOutcome.exitCode !== undefined || rawOutcome.reason !== undefined || declaration.kind !== 'legacy';
  const classified = rawOutcome.status === 'failed' ? rawOutcome
    : recordedExit && (recordedExit.status === 'failed' || !rawHasOutcome) ? recordedExit : rawOutcome;
  const status = ['succeeded', 'failed', 'unknown'].includes(String(data.operationStatus))
    ? data.operationStatus as ToolOperationStatus : undefined;
  const hasOutcome = classified.exitCode !== undefined || classified.reason !== undefined || declaration.kind === 'valid';
  let operation: ToolOperationOutcome = { ...classified, status: status ?? (hasOutcome ? classified.status : 'unknown') };
  const conflicts: string[] = [];
  // Negative executor/protocol facts cannot be erased by a stale success flag.
  if (classified.status === 'failed' || data.isError === true) {
    if (status === 'succeeded') conflicts.push('recorded_success_conflicts_with_failure');
    operation = { ...classified, status: 'failed' };
  } else if (hasOutcome && classified.status === 'unknown' && status === 'succeeded') {
    conflicts.push('recorded_success_conflicts_with_unknown');
    operation = { ...classified, status: 'unknown' };
  }
  if (recordedExit) {
    if (rawOutcome.exitCode !== undefined && rawOutcome.exitCode !== data.exitCode) conflicts.push('recorded_exit_code_conflicts_with_result');
    else if (operation.exitCode === undefined) operation = { ...operation, exitCode: data.exitCode as number | null };
  }
  return { invocationStatus: 'completed', operation, isError: operation.status === 'failed',
    ...(operation.status === 'failed' ? { failurePhase: 'operation' } : {}), ...(conflicts.length ? { conflicts } : {}) };
}

/** Only trusted event metadata is read here, never a producer payload's receipt. */
export function toolEventReceipt(type: string, data: Readonly<Record<string, unknown>>, ref?: RuntimeResultRef,
  facts = toolEventOutcome(type, data)): ToolReceipt {
  const content = typeof data.result === 'string' ? data.result : undefined;
  const resultRef = ref ?? parseRuntimeResultRef(data.resultRef);
  const saved = data.toolReceipt as ToolReceipt | undefined;
  const raw = saved?.execution;
  const execution = raw && typeof raw.actionId === 'string' && Number.isSafeInteger(raw.attempt) && raw.attempt >= 1
    && Number.isSafeInteger(raw.fence) && raw.fence >= 0 && ['not_started','unknown','applied'].includes(raw.effectState)
    && ['safe','idempotent','unsafe'].includes(raw.replayPolicy) ? raw : undefined;
  return createToolReceipt({ toolCallId: String(data.toolCallId), toolName: String(data.invokedToolName ?? data.toolName),
    invocationStatus: facts.invocationStatus, operation: facts.operation,
    ...(type === 'tool.completed' ? { value: content } : {}),
    ...(type === 'tool.completed' && resultRef && content !== undefined ? {
      result: { ref: resultRef, sha256: createHash('sha256').update(content).digest('hex'), characters: content.length },
    } : {}), execution, statusConflicts: facts.conflicts, resultReadDiagnostic: data.resultReadDiagnostic });
}
