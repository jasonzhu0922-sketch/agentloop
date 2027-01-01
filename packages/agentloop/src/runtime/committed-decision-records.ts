import type { AgentLoopToolEvidence, ModelToolCall, RuntimeEvent } from "./contracts.ts";
import type { ExecutionHistoryBasis } from "./context-compression/index.ts";
import { parseRuntimeResultRef, type RuntimeResultRef } from "./runtime-result.ts";
import { parseRuntimeObservation, type RuntimeObservation } from "./observation-identity.ts";
import { toolEventOutcome, toolEventReceipt } from './tool-event-outcome.ts';
import type { ToolReceipt } from "./tool-output-protocol.ts";

/** Disposable projection of the existing leaf event ledger. Not Provider messages. */
export interface CommittedDecisionRecords {
  /** A Runtime synthesis request applies only to the last complete batch. */
  readonly synthesisCheckpointPosition?: number;
  readonly ambiguousToolCallIds?: readonly string[];
  readonly checkpoints: readonly {
    readonly position: number;
    readonly content: string;
    readonly toolCalls: readonly ModelToolCall[];
    readonly basis?: ExecutionHistoryBasis;
  }[];
  readonly observations: readonly {
    readonly toolReceipt?: ToolReceipt;
    readonly runtimeObservation?: RuntimeObservation;
    readonly position: number;
    readonly toolCallId: string;
    readonly name: string;
    readonly content: string;
    readonly isError: boolean;
    readonly resultRef?: RuntimeResultRef;
    readonly executionOutcome?: Pick<AgentLoopToolEvidence, "invocationStatus" | "operationStatus" | "failurePhase" | "exitCode">;
  }[];
}

export const isDecisionRecordEvent = (event: RuntimeEvent): boolean =>
  ["assistant.committed", "tool.result_committed", "tool.completed", "tool.failed", "tool.rejected", "runtime.observation_synthesis_requested"].includes(event.type);

/** Only callers holding acknowledged commits may supply events here. Resolved arguments, not previews, are required. */
export function committedDecisionRecords(events: readonly RuntimeEvent[]): CommittedDecisionRecords {
  const checkpoints: CommittedDecisionRecords["checkpoints"][number][] = [];
  const observations = new Map<string, CommittedDecisionRecords["observations"][number]>();
  const resultRefs = new Map<string, RuntimeResultRef>();
  const ambiguousToolCallIds = new Set<string>();
  // Result commit can precede the final assistant checkpoint during streaming.
  for (const { type, data } of events) {
    const ref = parseRuntimeResultRef(data.resultRef);
    if (type === "tool.result_committed" && typeof data.toolCallId === "string" && ref) resultRefs.set(data.toolCallId, ref);
  }
  let lastAssistant = -1;
  let synthesisCheckpointPosition: number | undefined;
  events.forEach(({ type, data }, position) => {
    if (type === "runtime.observation_synthesis_requested") {
      const batch = checkpoints.at(-1);
      if (batch && batch.position === lastAssistant && Number.isSafeInteger(data.step)
        && events[lastAssistant].data.step === data.step && Array.isArray(data.progressBasisDigests) && data.progressBasisDigests.length > 0
        && batch.toolCalls.every(call => {
          const result = observations.get(call.id);
          return result?.name === call.name && result.executionOutcome?.operationStatus === "succeeded"
            && !ambiguousToolCallIds.has(call.id);
        })) synthesisCheckpointPosition = lastAssistant;
      return;
    }
    if (isDecisionRecordEvent(events[position])) synthesisCheckpointPosition = undefined;
    if (type === "assistant.committed") {
      lastAssistant = position;
      // A truncated proposal is not a complete semantic declaration. Per-call
      // commits still protect effects, but cannot authorize half a state update.
      if (data.finishReason === "length" || !Array.isArray(data.toolCalls)) return;
      const toolCalls = data.toolCalls.filter((call): call is ModelToolCall => record(call)
        && typeof call.id === "string" && typeof call.name === "string");
      if (!toolCalls.length || toolCalls.length !== data.toolCalls.length) return;
      const basis = record(data.executionHistoryBasis) && record(data.executionHistoryBasis.identity)
        && record(data.executionHistoryBasis.toolEffects) ? data.executionHistoryBasis as unknown as ExecutionHistoryBasis : undefined;
      checkpoints.push({ position, content: typeof data.content === "string" ? data.content : "", toolCalls, basis });
      return;
    }
    if (!["tool.completed", "tool.failed", "tool.rejected"].includes(type)
      || typeof data.toolCallId !== "string" || typeof data.toolName !== "string") return;
    const content = typeof data.result === "string" ? data.result : String(data.error ?? data.reason ?? "");
    const facts = toolEventOutcome(type, data);
    const operationStatus = facts.operation.status;
    const resultRef = resultRefs.get(data.toolCallId) ?? parseRuntimeResultRef(data.resultRef);
    const receipt = toolEventReceipt(type, data, resultRef, facts);
    const observation: CommittedDecisionRecords["observations"][number] = {
      ...(receipt.output || receipt.protocolError || receipt.resultReadDiagnostic || receipt.statusConflicts || receipt.execution ? { toolReceipt: receipt } : {}),
      ...(parseRuntimeObservation(data.runtimeObservation) ? { runtimeObservation: parseRuntimeObservation(data.runtimeObservation) } : {}),
      position, toolCallId: data.toolCallId, name: typeof data.invokedToolName === "string" ? data.invokedToolName : data.toolName, content,
      isError: facts.isError,
      ...(resultRef ? { resultRef } : {}),
      executionOutcome: {
        invocationStatus: facts.invocationStatus,
        operationStatus,
        ...(typeof data.exitCode === "number" || data.exitCode === null ? { exitCode: data.exitCode } : {}),
        ...(facts.failurePhase ? { failurePhase: facts.failurePhase } : {}),
      },
    };
    // prepare may report failed + rejected. Prefer the explicit rejection.
    // Ambiguous repeated call identities are rejected by the semantic reducer.
    const previous = observations.get(data.toolCallId);
    if (previous && (type === "tool.completed" || previous.executionOutcome?.invocationStatus === "completed"
      || previous.toolReceipt?.execution || previous.executionOutcome?.failurePhase !== "prepare")) ambiguousToolCallIds.add(data.toolCallId);
    if (!previous || type === "tool.rejected") observations.set(data.toolCallId, observation);
  });
  return { ...(synthesisCheckpointPosition === undefined ? {} : { synthesisCheckpointPosition }), checkpoints, observations: [...observations.values()], ambiguousToolCallIds: [...ambiguousToolCallIds] };
}

function record(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }

/** A draft belongs only to the immediately preceding complete decision.
 * Never infer its bytes from a rejection preview or from provider history. */
export function rejectedDraft(events: readonly RuntimeEvent[], evidence?: AgentLoopToolEvidence): ModelToolCall | undefined {
  if (evidence?.failurePhase !== "prepare" || evidence.invocationStatus !== "rejected" || evidence.invokedToolName) return;
  const latest = events.findLastIndex(event => event.type === "assistant.committed");
  if (latest < 0) return;
  const records = committedDecisionRecords(events);
  const batch = records.checkpoints.at(-1);
  if (!batch || batch.position !== latest || batch.toolCalls.length !== 1) return;
  const [call] = batch.toolCalls;
  if (call.id !== evidence.toolCallId || call.name !== evidence.toolName || records.ambiguousToolCallIds?.includes(call.id)
    || records.checkpoints.some(other => other !== batch && other.toolCalls.some(item => item.id === call.id))) return;
  const result = records.observations.find(item => item.toolCallId === call.id);
  if (result?.name !== call.name || result.resultRef || result.executionOutcome?.invocationStatus !== "rejected"
    || result.executionOutcome.failurePhase !== "prepare") return;
  const rejection = events[result.position].data;
  const receipt = rejection.executionReceipt;
  if (rejection.code === "invalid_tool_argument" && record(receipt) && receipt.startState === "not_started") return call;
}
