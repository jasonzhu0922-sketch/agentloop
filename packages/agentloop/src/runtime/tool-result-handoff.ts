import { createHash } from 'node:crypto';
import { AppError } from '../shared/errors.ts';
import type { RuntimeEvent } from './contracts.ts';
import type { RuntimeResultRecord } from './runtime-result.ts';
import type { RecoveryEvent } from './recovery-transcript.ts';
import { toolEventOutcome, toolEventReceipt } from './tool-event-outcome.ts';
import type { RuntimeActionRecord } from './runtime-action-repository.ts';
import { parseRuntimeObservation } from './observation-identity.ts';
import { assertSameToolCall, assertToolCallBatch } from './tool-call-protocol.ts';
import type { ModelToolCall } from './contracts.ts';

/** Repair only the missing ledger handoff of an already committed, scoped
 * Action Result. No tool dispatch, new Result identity or filesystem search. */
export function committedToolHandoffs(input: {
  runId: string; planId: string; stepId: string;
  events: readonly RecoveryEvent[]; results: readonly RuntimeResultRecord[]; actions: readonly RuntimeActionRecord[];
}): RuntimeEvent[] {
  let step: unknown, plan: unknown;
  const scope: RecoveryEvent[] = [];
  for (const event of input.events) {
    if (event.type === 'plan.step.started') { step = event.data.stepId; plan = event.data.planId; }
    if (step === input.stepId && (plan === undefined || plan === input.planId)) scope.push(event);
  }
  if (step !== input.stepId || plan !== undefined && plan !== input.planId) return [];
  const completed = new Set(scope.filter(event => event.type === 'tool.completed').map(event => event.data.toolCallId));
  const pendingIds = new Set(input.results.filter(result => result.kind === 'tool' && result.producer.runId === input.runId
    && result.producer.planId === input.planId && result.producer.stepId === input.stepId
    && result.producer.toolCallId && !completed.has(result.producer.toolCallId)).map(result => result.producer.toolCallId));
  if (!pendingIds.size) return [];
  const calls = new Map<string, ModelToolCall>();
  const register = (call: ModelToolCall) => {
    if (!pendingIds.has(call.id)) return;
    const previous = calls.get(call.id);
    if (previous) assertSameToolCall(previous, call);
    else calls.set(call.id, call);
  };
  for (const event of scope) {
    if (event.type === 'assistant.committed' && Array.isArray(event.data.toolCalls)) {
      assertToolCallBatch(event.data.toolCalls);
      for (const call of event.data.toolCalls) register(call);
    }
    if (event.type === 'assistant.tool_call.committed' && typeof event.data.toolCallId === 'string' && typeof event.data.name === 'string')
      register({ id: event.data.toolCallId, name: event.data.name, arguments: event.data.arguments });
  }
  const seen = new Set<string>();
  const repairs: RuntimeEvent[] = [];
  for (const result of input.results) {
    const p = result.producer, id = p.toolCallId;
    if (result.kind !== 'tool' || result.publication.status !== 'committed' || p.runId !== input.runId || p.planId !== input.planId
      || p.stepId !== input.stepId || !p.actionId || !id || !p.toolName || completed.has(id) || calls.get(id)?.name !== p.toolName) continue;
    if (seen.has(id)) throw new AppError('CONFLICT', 'Multiple committed Results claim the same tool call', 409, { reason: 'ambiguous_committed_tool_result', toolCallId: id });
    seen.add(id);
    if (createHash('sha256').update(result.payload.content).digest('hex') !== result.payload.sha256)
      throw new AppError('CONFLICT', 'Committed Result digest mismatch', 409, { reason: 'committed_tool_result_changed', resultRef: result.ref });
    const action = input.actions.find(action => action.id === p.actionId && action.runId === input.runId && action.planId === input.planId
      && action.stepId === input.stepId && action.resultRef === result.ref.resultId && action.metadata.toolCallId === id
      && action.metadata.toolName === p.toolName && ['succeeded','failed'].includes(action.state));
    if (!action) continue;
    const recorded = action.metadata.toolOperationOutcome as { status?: unknown } | undefined;
    const operation = toolEventOutcome('tool.completed', { result: result.payload.content, operationStatus: recorded?.status }).operation;
    let observation: unknown;
    try { observation = parseRuntimeObservation(JSON.parse(result.payload.content)?.runtimeObservation); } catch { /* text result */ }
    const data: Record<string, unknown> = { toolCallId: id, toolName: p.toolName,
      runId: input.runId, planId: input.planId, stepId: input.stepId, result: result.payload.content, resultRef: result.ref,
      invocationStatus: 'completed', operationStatus: operation.status, isError: operation.status === 'failed',
      ...(observation ? { runtimeObservation: observation } : {}),
      ...(operation.exitCode !== undefined ? { exitCode: operation.exitCode } : {}),
      ...(operation.status === 'failed' ? { failurePhase: 'operation' } : {}),
      handoffRecovery: { schema: 'agentloop.toolResultHandoff/v1', sourceActionId: p.actionId, sourceSha256: result.payload.sha256 } };
    data.toolReceipt = { ...toolEventReceipt('tool.completed', data), execution: { actionId: action.id, attempt: action.attempt,
      fence: action.fence, effectState: action.effectState, replayPolicy: action.replayPolicy } };
    repairs.push({ type: 'tool.completed', data });
  }
  return repairs;
}
