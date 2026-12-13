import { isDeepStrictEqual } from 'node:util';
import type { ModelToolCall } from './contracts.ts';
import { AppError } from '../shared/errors.ts';

function protocolError(reason: string, id?: string): never {
  throw new AppError('MODEL_ERROR', 'Tool call identities do not form a valid execution batch', 502,
    { reason, ...(typeof id === 'string' ? { toolCallId: id.slice(0, 200) } : {}) });
}

export function assertSameToolCall(first: ModelToolCall, next: ModelToolCall): void {
  if (first.id !== next.id || first.name !== next.name || !isDeepStrictEqual(first.arguments, next.arguments))
    protocolError('tool_call_identity_conflict', next.id);
}

/** Validate before dispatch, not only when building the next provider input. */
export function assertToolCallBatch(calls: readonly ModelToolCall[]): void {
  const seen = new Set<string>();
  for (const call of calls) {
    if (!call || typeof call.id !== 'string' || !call.id.trim() || typeof call.name !== 'string' || !call.name.trim())
      protocolError('invalid_tool_call_identity', call?.id);
    if (seen.has(call.id)) protocolError('duplicate_tool_call_id', call.id);
    seen.add(call.id);
  }
}

/** SDKs can report the same wire item more than once; conflicting incarnations
 * must not be hidden by a Map overwrite. */
export function coalesceProviderToolCalls(calls: readonly ModelToolCall[]): ModelToolCall[] {
  const seen = new Map<string, ModelToolCall>();
  for (const call of calls) {
    assertToolCallBatch([call]);
    const previous = seen.get(call.id);
    if (previous) assertSameToolCall(previous, call);
    else seen.set(call.id, call);
  }
  return [...seen.values()];
}

/** Scheduler order is an optimization; identity is the reconciliation contract. */
export function reconcileToolOutcomes<T extends { readonly call: ModelToolCall }>(calls: readonly ModelToolCall[], outcomes: readonly T[]): T[] {
  assertToolCallBatch(calls);
  const expected = new Map(calls.map(call => [call.id, call]));
  const received = new Map<string, T>();
  for (const outcome of outcomes) {
    const call = outcome && expected.get(outcome.call?.id);
    if (!call) protocolError('unknown_tool_result_identity', outcome?.call?.id);
    // Runtime may canonically normalize arguments (e.g. an admitted create to
    // overwrite). Preserve that provenance rather than compare with raw input.
    if (call.name !== outcome.call.name) protocolError('tool_call_identity_conflict', call.id);
    if (received.has(call.id)) protocolError('duplicate_tool_result_identity', call.id);
    received.set(call.id, outcome);
  }
  return calls.map(call => received.get(call.id) ?? protocolError('missing_tool_result', call.id));
}
