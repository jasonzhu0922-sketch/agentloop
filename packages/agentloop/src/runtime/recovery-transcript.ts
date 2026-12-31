import { REPEATED_OBSERVATION } from "./step-lifecycle.ts";
import { toolEventOutcome, toolEventReceipt } from './tool-event-outcome.ts';
import { createToolReceipt, projectToolReceipt, type ToolReceipt } from "./tool-output-protocol.ts";
import { boundedResultReadDiagnostic, resultReadDiagnosticFromContent } from "../tools/result-read-diagnostic.ts";
import { toolRejectionEvidenceMessage } from "./tool-rejection-evidence.ts";
import { boundedInvocationDiagnostic, type ToolInvocationDiagnostic } from "../tools/tool-invocation-diagnostic.ts";
import type { AgentLoopToolEvidence, ModelMessage, ModelToolCall, RuntimeEvent } from "./contracts.ts";
import { isSkillLifecycleEvent } from "./skill-activation.ts";
import type { ExecutionHistoryBasis } from "./execution-history-projection.ts";
import { parseRuntimeResultRef, type RuntimeResultRef } from "./runtime-result.ts";
import { decisionCommitsFromEvents, type RuntimeDecisionCommit } from "./decision-ledger.ts";
import { parseOutputBudgetState, type OutputBudgetState } from "./tool-content-budget.ts";
import {
  type ToolInvocationStatus,
  type ToolOperationStatus,
} from "./tool-operation-outcome.ts";
import { isFailureClass, type ExecutionCircuitState, type ExecutionGuardDecision } from "./execution-failure-guard.ts";
import { parseRuntimeObservation, selectObservationText, verifiedObservation } from "./observation-identity.ts";
import { createHash } from "node:crypto";
import type { RuntimeResultRecord } from "./runtime-result.ts";
import { omitTransferredCalls } from "./decision-working-set.ts";

/** Reporting needs evidence of work, not the execution search space. The
 * producer owns the distinction between context and a potential deliverable.
 * Only use this on an already authorized transcript for the same Run. */
export function failureReportEvidence(messages: readonly ModelMessage[], results: readonly RuntimeResultRecord[]) {
  const omitted = new Set<string>();
  const observations: unknown[] = [];
  const byResult = new Map(results.map(record => [record.ref.resultId, record]));
  const duplicates = new Set<string>();
  const owners = new Map<string, Extract<ModelMessage,{role:"assistant"}>>();
  for (const message of messages) if (message.role === "assistant") for (const call of message.toolCalls ?? []) {
    if (owners.has(call.id)) duplicates.add(call.id);
    owners.set(call.id, message);
  }
  for (const message of messages) {
    if (message.role !== "tool" || message.isError || duplicates.has(message.toolCallId)) continue;
    const owner = owners.get(message.toolCallId);
    const basis = owner?.executionHistoryBasis;
    const receipt = message.toolReceipt;
    const identity = verifiedObservation(message.runtimeObservation);
    const result = receipt?.result && byResult.get(receipt.result.ref.resultId);
    if (!basis || basis.toolEffects[message.name] !== "read" || owner?.content || owner?.reasoningContent !== undefined
      || !identity || result?.kind !== "tool" || result.assessment?.kind !== "context"
      || result.publication.status !== "committed" || result.producer.toolCallId !== message.toolCallId
      || result.producer.toolName !== message.name || receipt?.invocation.toolName !== message.name
      || receipt.invocation.toolCallId !== message.toolCallId
      || result.producer.runId !== basis.identity.runId || result.producer.planId !== basis.identity.planId
      || result.producer.stepId !== basis.identity.stepId || result.producer.actionId !== receipt?.execution?.actionId
      || receipt?.protocolStatus !== "valid" || receipt.operation.status !== "succeeded" || receipt.invocation.status !== "completed"
      || receipt.statusConflicts?.length || receipt.output?.error || receipt.output?.operation.status !== "succeeded"
      || result.payload.sha256 !== receipt.result?.sha256 || result.payload.contentFormat !== "json"
      || createHash("sha256").update(result.payload.content).digest("hex") !== result.payload.sha256) continue;
    try {
      const selections = identity.selections!.map(selection => {
        const text = selectObservationText(result.payload.content, selection);
        if (text === undefined || createHash("sha256").update(text).digest("hex") !== selection.sha256) throw Error("selection mismatch");
        const { role, pointer, encoding, select } = selection;
        return { role, pointer, encoding, select, text };
      });
      const fact = { receipt, selectedContextOnly: selections };
      if (JSON.stringify(fact).length >= message.content.length) continue;
      observations.push(fact);
      omitted.add(message.toolCallId);
    } catch { /* Incomplete or ambiguous evidence stays in its original carrier. */ }
  }
  return { messages: omitTransferredCalls(messages, omitted), observations };
}

export interface RecoveryEvent {
  readonly seq: number;
  readonly type: string;
  readonly data: Readonly<Record<string, unknown>>;
}

export interface RecoveryTranscript {
  /** Same-leaf committed observations/declarations; selectively inherited through an admitted recovery carry record. */
  readonly workProductEvents?: readonly RuntimeEvent[];
  readonly toolCallUsage?: readonly Pick<AgentLoopToolEvidence, "toolCallId" | "toolName">[];
  readonly messages: readonly ModelMessage[];
  readonly toolEvidence: readonly AgentLoopToolEvidence[];
  readonly facts: Readonly<{
    stepId: string;
    checkpointEventSeq?: number;
    unfinishedToolCalls: readonly Readonly<{ toolCallId: string; toolName: string }>[];
    candidateOutputs: readonly string[];
    candidateRejections: readonly { readonly output: string; readonly feedback: string; readonly observationBasisDigest?: string }[];
    decisionLedger: readonly RuntimeDecisionCommit[];
    outputBudgetState?: OutputBudgetState;
  }>;
}

/** Project whole native exchanges into a new leaf's admitted input scope. */
export function selectRecoveryExchanges(input: {
  readonly transcripts: readonly RecoveryTranscript[];
  readonly toolCallIds: ReadonlySet<string>;
  readonly userInput: string;
}): Pick<RecoveryTranscript, "messages" | "toolEvidence"> {
  const messages: ModelMessage[] = [{ role: "user", content: input.userInput }];
  const selected = new Set<string>();
  const observed = new Set<string>();
  const evidence = new Map<string, AgentLoopToolEvidence>();
  for (const transcript of input.transcripts) {
    for (const message of transcript.messages) {
      if (message.role === "assistant") {
        const calls = (message.toolCalls ?? []).filter(call => input.toolCallIds.has(call.id) && !selected.has(call.id));
        if (calls.length === 0) continue;
        calls.forEach(call => selected.add(call.id));
        // Reasoning and narration for a mixed batch may depend on excluded
        // inputs. Keep only the selected native calls in that case.
        messages.push(calls.length === message.toolCalls?.length ? { ...message, toolCalls: calls }
          : { role: "assistant", content: "", toolCalls: calls });
      } else if (message.role === "tool" && selected.has(message.toolCallId) && !observed.has(message.toolCallId)) {
        observed.add(message.toolCallId);
        messages.push(message);
      }
    }
    for (const item of transcript.toolEvidence) if (input.toolCallIds.has(item.toolCallId)) evidence.set(item.toolCallId, item);
  }
  return { messages, toolEvidence: [...evidence.values()] };
}

interface AssistantCheckpoint {
  readonly executionHistoryBasis?: ExecutionHistoryBasis;
  readonly event: RecoveryEvent;
  readonly content: string;
  readonly toolCalls: readonly ModelToolCall[];
  readonly reasoningContent?: string;
  readonly finishReason?: string;
  readonly providerReplayableToolCallIds?: readonly string[];
}

interface ToolOutcome {
  readonly toolReceipt?: ToolReceipt;
  readonly diagnostics?: Readonly<Record<string, unknown>>;
  readonly runtimeObservation?: AgentLoopToolEvidence["runtimeObservation"];
  readonly content: string;
  readonly operationToolName?: string;
  readonly resultRef?: RuntimeResultRef;
  readonly invocationStatus?: ToolInvocationStatus;
  readonly operationStatus?: ToolOperationStatus;
  readonly exitCode?: number | null;
  readonly isError: boolean;
  readonly failurePhase?: "prepare" | "execute" | "operation" | "runtime";
  readonly executionFailure?: AgentLoopToolEvidence["executionFailure"];
}

interface HumanLoopResponseEvent {
  readonly requestId?: string;
  readonly value: unknown;
}

interface HumanLoopRequestSnapshot {
  readonly kind: string;
  readonly title: string;
  readonly prompt: string;
  readonly responseSchema: Record<string, unknown>;
}

/** Rebuild only provider-valid exchanges from persisted Runtime events. */
export function reconstructRecoveryTranscript(input: {
  userInput: string;
  stepId: string;
  events: readonly RecoveryEvent[];
}): RecoveryTranscript {
  // A resumed Step can have several execution segments. Retain all of its
  // committed work without leaking exchanges from other Plan leaves.
  let activeStepId: unknown;
  const scope = input.events.filter((event) => {
    if (event.type === "plan.step.started") {
      activeStepId = event.data.stepId;
      return false;
    }
    return event.type === "recovery.work_products_carried" ? event.data.stepId === input.stepId : activeStepId === input.stepId;
  });
  const outcomes = new Map<string, ToolOutcome>();
  let outputBudgetState: OutputBudgetState | undefined;
  const assistants: AssistantCheckpoint[] = [];
  const candidateOutputs: string[] = [];
  const candidateRejections: Array<{ output: string; feedback: string; observationBasisDigest?: string }> = [];
  const humanResponses: HumanLoopResponseEvent[] = [];
  const humanLoopRequests = new Map<string, HumanLoopRequestSnapshot>();
  const toolCallCommitted = new Map<string, { name: string; arguments: unknown; seq: number }>();
  const coveredToolCallIds = new Set<string>();
  const committedResultRefs = new Map<string, RuntimeResultRef>();
  const committedHashes = new Map<string, string>();
  const admittedFacts = new Map<string, readonly string[]>();
  const executionFailures = new Map<string, NonNullable<AgentLoopToolEvidence["executionFailure"]>>();
  for (const event of scope) {
    if ((event.type === "execution.failure_observed" || event.type === "execution.failure_circuit_opened" || event.type === "execution.failure_circuit_recovered")
      && typeof event.data.toolCallId === "string"
      && typeof event.data.operationFingerprint === "string"
      && typeof event.data.failureFamilyFingerprint === "string"
      && isFailureClass(event.data.failureClass)
      && (event.data.state === "closed" || event.data.state === "suspect" || event.data.state === "open" || event.data.state === "half_open")
      && (event.data.decision === "continue" || event.data.decision === "require_strategy_change" || event.data.decision === "block_repeated_operation" || event.data.decision === "review_stalled_work" || event.data.decision === "recover" || event.data.decision === "stop")) {
      executionFailures.set(event.data.toolCallId, {
        schema: "agentloop.executionFailure/v1",
        operationFingerprint: event.data.operationFingerprint,
        failureFamilyFingerprint: event.data.failureFamilyFingerprint,
        failureClass: event.data.failureClass,
        ...(typeof event.data.gapId === "string" ? { gapId: event.data.gapId } : {}),
        state: event.data.state as ExecutionCircuitState,
        decision: event.data.decision as ExecutionGuardDecision,
        materialProgress: event.data.materialProgress === true,
      });
    }
    if (event.type === "runtime.evidence_facts_committed" && event.data.schema === "agentloop.runtimeEvidenceFacts/v1"
      && typeof event.data.toolCallId === "string" && Array.isArray(event.data.evidenceKinds)) {
      const id = event.data.toolCallId;
      if (!committedResultRefs.has(id) || parseRuntimeResultRef(event.data.resultRef)?.resultId !== committedResultRefs.get(id)?.resultId
        || !committedHashes.has(id) || event.data.resultSha256 !== committedHashes.get(id)) continue;
      admittedFacts.set(event.data.toolCallId, event.data.evidenceKinds.filter((kind): kind is string => typeof kind === "string"));
    }
    if (event.type === "loop.output_budget.updated" && event.data.schema === "agentloop.outputBudgetState/v1") {
      outputBudgetState = parseOutputBudgetState(event.data) ?? outputBudgetState;
    }
    if (event.type !== "tool.result_committed" || typeof event.data.toolCallId !== "string") continue;
    const ref = parseRuntimeResultRef(event.data.resultRef);
    if (typeof event.data.resultSha256 === "string") committedHashes.set(event.data.toolCallId, event.data.resultSha256);
    if (ref !== undefined) committedResultRefs.set(event.data.toolCallId, ref);
  }
  for (const event of scope) {
    if (event.type === "candidate.rejected" && typeof event.data.output === "string") {
      candidateRejections.push({
        output: event.data.output,
        feedback: typeof event.data.feedback === "string" ? event.data.feedback : "Completion was rejected.",
        ...(typeof event.data.observationBasisDigest === "string" ? { observationBasisDigest: event.data.observationBasisDigest } : {}),
      });
      continue;
    }
    if (event.type === "human_loop.answered") {
      humanResponses.push({
        ...(typeof event.data.requestId === "string" ? { requestId: event.data.requestId } : {}),
        value: event.data.value,
      });
      continue;
    }
    if (event.type === "run.waiting_user") {
      const requestId = typeof event.data.requestId === "string" ? event.data.requestId : undefined;
      const request = humanLoopRequestSnapshot(event.data.request);
      if (requestId !== undefined && request !== undefined) humanLoopRequests.set(requestId, request);
      continue;
    }
    if (event.type === "assistant.committed") {
      const content = typeof event.data.content === "string" ? event.data.content : "";
      const toolCalls = asToolCalls(event.data.toolCalls);
      // Hidden-model reasoning is persisted as private continuation state. Keep
      // the legacy public field for resumes of Runs created before this switch.
      const privateReasoningContent = typeof event.data.privateReasoningContent === "string"
        && event.data.privateReasoningContent.length > 0
        ? event.data.privateReasoningContent
        : undefined;
      const reasoningContent = privateReasoningContent ?? (
        typeof event.data.reasoningContent === "string" && event.data.reasoningContent.length > 0
          ? event.data.reasoningContent
          : undefined
      );
      const finishReason = typeof event.data.finishReason === "string" ? event.data.finishReason : undefined;
      const providerReplayableToolCallIds = Array.isArray(event.data.providerReplayableToolCallIds)
        ? event.data.providerReplayableToolCallIds.filter((value): value is string => typeof value === "string")
        : undefined;
      assistants.push({
        ...(isRecord(event.data.executionHistoryBasis) && isRecord(event.data.executionHistoryBasis.identity)
          && isRecord(event.data.executionHistoryBasis.toolEffects)
          ? { executionHistoryBasis: event.data.executionHistoryBasis as unknown as ExecutionHistoryBasis } : {}),
        event,
        content,
        toolCalls,
        ...(reasoningContent === undefined ? {} : { reasoningContent }),
        ...(finishReason === undefined ? {} : { finishReason }),
        ...(providerReplayableToolCallIds === undefined ? {} : { providerReplayableToolCallIds }),
      });
      for (const call of toolCalls) coveredToolCallIds.add(call.id);
      if (toolCalls.length === 0 && content.length > 0) candidateOutputs.push(content);
      continue;
    }
    if (event.type === "assistant.tool_call.committed") {
      const committedId = typeof event.data.toolCallId === "string" ? event.data.toolCallId : undefined;
      const committedName = typeof event.data.name === "string" ? event.data.name : undefined;
      if (committedId !== undefined && committedName !== undefined) {
        toolCallCommitted.set(committedId, {
          name: committedName,
          arguments: event.data.arguments,
          seq: event.seq,
        });
      }
      continue;
    }
    const toolCallId = typeof event.data.toolCallId === "string" ? event.data.toolCallId : undefined;
    if (toolCallId === undefined) continue;
    if (event.type === "tool.completed" && typeof event.data.result === "string") {
      const resultRef = committedResultRefs.get(toolCallId) ?? parseRuntimeResultRef(event.data.resultRef);
      if (admittedFacts.has(toolCallId) && (parseRuntimeResultRef(event.data.resultRef)?.resultId !== resultRef?.resultId
        || createHash("sha256").update(event.data.result).digest("hex") !== committedHashes.get(toolCallId))) admittedFacts.delete(toolCallId);
      const facts = toolEventOutcome(event.type, event.data);
      const classifiedOperation = facts.operation;
      const operationStatus = facts.operation.status;
      const toolReceipt = toolEventReceipt(event.type, event.data, resultRef, facts);
      const content = projectToolReceipt(attachResultRef(event.data.result, resultRef), toolReceipt);
      const operationFailed = facts.isError;
      outcomes.set(toolCallId, {
        toolReceipt,
        content,
        ...(parseRuntimeObservation(event.data.runtimeObservation) ? { runtimeObservation: parseRuntimeObservation(event.data.runtimeObservation) } : {}),
        ...(typeof event.data.invokedToolName === "string" && typeof event.data.toolName === "string" ? { operationToolName: event.data.toolName } : {}),
        ...(resultRef === undefined ? {} : { resultRef }),
        invocationStatus: facts.invocationStatus,
        operationStatus,
        ...(classifiedOperation.exitCode === undefined ? {} : { exitCode: classifiedOperation.exitCode }),
        isError: operationFailed,
        ...(operationFailed ? { failurePhase: "operation" } : {}),
        ...(executionFailures.get(toolCallId) === undefined ? {} : { executionFailure: executionFailures.get(toolCallId) }),
      });
    } else if (event.type === "tool.failed" && typeof event.data.error === "string") {
      const diagnostic = boundedResultReadDiagnostic(event.data.resultReadDiagnostic);
      const facts = toolEventOutcome(event.type, event.data);
      const toolReceipt = toolEventReceipt(event.type, event.data, undefined, facts);
      outcomes.set(toolCallId, {
        toolReceipt,
        content: projectToolReceipt(diagnostic === undefined || resultReadDiagnosticFromContent(event.data.error) ? event.data.error
          : JSON.stringify({ error: event.data.error, resultReadDiagnostic: diagnostic }), toolReceipt),
        ...(typeof event.data.invokedToolName === "string" && typeof event.data.toolName === "string" ? { operationToolName: event.data.toolName } : {}),
        invocationStatus: "failed",
        operationStatus: "unknown",
        isError: true,
        failurePhase: facts.failurePhase,
        ...(executionFailures.get(toolCallId) === undefined ? {} : { executionFailure: executionFailures.get(toolCallId) }),
      });
    } else if (event.type === "tool.rejected" && typeof event.data.reason === "string") {
      const facts = toolEventOutcome(event.type, event.data);
      outcomes.set(toolCallId, {
        toolReceipt: toolEventReceipt(event.type, event.data, undefined, facts),
        content: event.data.reason,
        ...(event.data.invocationDiagnostic === undefined ? {} : { diagnostics: {
          invocationDiagnostic: boundedInvocationDiagnostic(event.data.invocationDiagnostic as ToolInvocationDiagnostic),
          ...(event.data.executionReceipt === undefined ? {} : { executionReceipt: event.data.executionReceipt }),
          ...(typeof event.data.code === "string" ? { code: event.data.code } : {}),
          ...(typeof event.data.policyCode === "string" ? { policyCode: event.data.policyCode } : {}),
          ...(typeof event.data.phase === "string" ? { phase: event.data.phase } : {}),
        } }),
        ...(typeof event.data.invokedToolName === "string" && typeof event.data.toolName === "string" ? { operationToolName: event.data.toolName } : {}),
        invocationStatus: "rejected",
        operationStatus: "unknown",
        isError: true,
        failurePhase: facts.failurePhase,
        ...(executionFailures.get(toolCallId) === undefined ? {} : { executionFailure: executionFailures.get(toolCallId) }),
      });
    }
  }

  const messages: ModelMessage[] = [{ role: "user", content: input.userInput }];
  const toolEvidence: AgentLoopToolEvidence[] = [];
  const unfinishedToolCalls: Array<{ toolCallId: string; toolName: string }> = [];
  let checkpointEventSeq: number | undefined;
  for (const assistant of assistants) {
    if (assistant.toolCalls.length === 0) continue;
    const replayableToolCallIds = assistant.providerReplayableToolCallIds === undefined
      ? assistant.finishReason === "length"
        ? new Set<string>()
        : new Set(assistant.toolCalls.filter((call) => isToolArgumentsObject(call.arguments)).map((call) => call.id))
      : new Set(assistant.providerReplayableToolCallIds);
    let replayableCalls = assistant.toolCalls.filter((call) =>
      replayableToolCallIds.has(call.id) && isToolArgumentsObject(call.arguments) && outcomes.get(call.id)?.failurePhase !== "prepare",
    );
    const suppressedCalls = assistant.toolCalls.filter(call => !replayableCalls.some(replayable => replayable.id === call.id));
    for (const call of suppressedCalls) {
      const outcome = outcomes.get(call.id);
      if (outcome === undefined) {
        unfinishedToolCalls.push({ toolCallId: call.id, toolName: call.name });
        continue;
      }
      toolEvidence.push(toolEvidenceFromOutcome(call, outcome));
    }
    const appendRejections = () => {
      const rejected = suppressedCalls.flatMap(call => {
        const outcome = outcomes.get(call.id);
        return outcome?.failurePhase === "prepare" && outcome.diagnostics
          ? [{ toolCallId: call.id, toolName: call.name, reason: outcome.content, diagnostics: outcome.diagnostics }] : [];
      });
      if (rejected.length) messages.push({ role: "user", content: toolRejectionEvidenceMessage(rejected) });
    };
    if (replayableCalls.length === 0) { appendRejections(); continue; }
    const complete = replayableCalls.every((call) => outcomes.has(call.id));
    if (!complete) {
      for (const call of replayableCalls) {
        if (!outcomes.has(call.id)) unfinishedToolCalls.push({ toolCallId: call.id, toolName: call.name });
      }
      // Preserve completed siblings (especially writes) while outstanding
      // calls remain explicit recovery blockers, never invented ToolResults.
      replayableCalls = replayableCalls.filter(call => outcomes.has(call.id));
      if (replayableCalls.length === 0) continue;
    }
    messages.push({
      role: "assistant",
      content: assistant.content,
      ...(assistant.executionHistoryBasis === undefined ? {} : { executionHistoryBasis: assistant.executionHistoryBasis }),
      toolCalls: replayableCalls,
      ...(assistant.reasoningContent === undefined ? {} : { reasoningContent: assistant.reasoningContent }),
    });
      for (const call of replayableCalls) {
        const outcome = outcomes.get(call.id)!;
      messages.push({
        role: "tool",
        toolCallId: call.id,
        name: call.name,
        content: outcome.content,
        ...(outcome.toolReceipt ? { toolReceipt: outcome.toolReceipt } : {}),
        ...(outcome.runtimeObservation === undefined ? {} : { runtimeObservation: outcome.runtimeObservation }),
        isError: outcome.isError,
        ...(assistant.executionHistoryBasis === undefined ? {} : {
          executionOutcome: { invocationStatus: outcome.invocationStatus, operationStatus: outcome.operationStatus,
            failurePhase: outcome.failurePhase, exitCode: outcome.exitCode },
        }),
      });
      toolEvidence.push(toolEvidenceFromOutcome(call, outcome));
      }
    appendRejections();
    checkpointEventSeq = assistant.event.seq;
  }

  // Early-dispatched tool calls whose turn never reached assistant.committed
  // (the process died mid-stream). Their per-call checkpoint is still durable,
  // so reconstruct a provider-valid tail so recovery can resume.
  const orphanCalls: Array<{ id: string; name: string; arguments: unknown; seq: number }> = [];
  for (const [id, committed] of toolCallCommitted) {
    if (coveredToolCallIds.has(id)) continue;
    orphanCalls.push({ id, name: committed.name, arguments: committed.arguments, seq: committed.seq });
  }
  if (orphanCalls.length > 0) {
    const completedCalls = orphanCalls.filter(call => outcomes.has(call.id)
      && outcomes.get(call.id)?.failurePhase !== "prepare" && isToolArgumentsObject(call.arguments));
    for (const call of orphanCalls) {
      const outcome = outcomes.get(call.id);
      if (outcome && !completedCalls.some(completed => completed.id === call.id)) toolEvidence.push(toolEvidenceFromOutcome(call, outcome));
    }
    if (completedCalls.length > 0) {
      messages.push({
        role: "assistant",
        content: "",
        toolCalls: completedCalls.map((call) => ({ id: call.id, name: call.name, arguments: call.arguments })),
      });
      for (const call of completedCalls) {
        const outcome = outcomes.get(call.id)!;
        messages.push({
          role: "tool",
          toolCallId: call.id,
          name: call.name,
          content: outcome.content,
          ...(outcome.toolReceipt ? { toolReceipt: outcome.toolReceipt } : {}),
          isError: outcome.isError,
        });
        toolEvidence.push(toolEvidenceFromOutcome(call, outcome));
      }
      checkpointEventSeq = Math.max(checkpointEventSeq ?? 0, ...completedCalls.map((call) => call.seq));
    }
    const orphanRejections = orphanCalls.flatMap(call => {
      const outcome = outcomes.get(call.id);
      return outcome?.failurePhase === "prepare" && outcome.diagnostics
        ? [{ toolCallId: call.id, toolName: call.name, reason: outcome.content, diagnostics: outcome.diagnostics }] : [];
    });
    if (orphanRejections.length) messages.push({ role: "user", content: toolRejectionEvidenceMessage(orphanRejections) });
    for (const call of orphanCalls) {
      if (!outcomes.has(call.id)) unfinishedToolCalls.push({ toolCallId: call.id, toolName: call.name });
    }
  }
  for (const response of humanResponses) {
    const request = response.requestId === undefined ? undefined : humanLoopRequests.get(response.requestId);
    messages.push({
      role: "user",
      content: request === undefined
        ? `Human-in-the-Loop response: ${JSON.stringify(response.value)}`
        : `Human-in-the-Loop resolution: ${JSON.stringify(humanLoopResolution(request, response.value))}`,
    });
  }

  const carry = scope.find(event => event.type === "recovery.work_products_carried");
  const carriedMessages = Array.isArray(carry?.data.messages) ? carry.data.messages as ModelMessage[] : [];
  const carriedEvidence = Array.isArray(carry?.data.toolEvidence) ? carry.data.toolEvidence as AgentLoopToolEvidence[] : [];
  return {
    ...(Array.isArray(carry?.data.toolCallUsage) ? { toolCallUsage: carry.data.toolCallUsage as Pick<AgentLoopToolEvidence, "toolCallId" | "toolName">[] } : {}),
    messages: carriedMessages.length ? [...carriedMessages, ...messages.slice(1)] : messages,
    toolEvidence: [...new Map([...carriedEvidence, ...toolEvidence].map(item => [item.toolCallId, item])).values()]
      .map(item => ({ ...item, ...(admittedFacts.has(item.toolCallId) ? { admittedEvidenceKinds: admittedFacts.get(item.toolCallId)! } : {}) })),
    workProductEvents: scope.flatMap(event => event.type === "recovery.work_products_carried" && Array.isArray(event.data.events)
      ? event.data.events as RuntimeEvent[] : [event]).filter(event => [
        "assistant.committed", "tool.result_committed", "tool.completed", "tool.failed", "tool.rejected",
        "recovery.work_product_observed", "runtime.observation_synthesis_requested",
      ].includes(event.type) || isSkillLifecycleEvent(event)
        || (event.type === "loop.convergence_requested" && event.data.reason === REPEATED_OBSERVATION)),
    facts: {
      stepId: input.stepId,
      ...(checkpointEventSeq === undefined ? {} : { checkpointEventSeq }),
      unfinishedToolCalls,
      candidateOutputs,
      candidateRejections,
      decisionLedger: decisionCommitsFromEvents(scope),
      ...(outputBudgetState === undefined && parseOutputBudgetState(carry?.data.outputBudgetState) === undefined ? {} : { outputBudgetState: outputBudgetState ?? parseOutputBudgetState(carry?.data.outputBudgetState) }),
    },
  };
}

function attachResultRef(content: string, ref: RuntimeResultRef | undefined): string {
  if (ref === undefined) return content;
  try {
    const parsed = JSON.parse(content) as unknown;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return JSON.stringify({ ...(parsed as Record<string, unknown>), resultRef: ref });
    }
    return JSON.stringify({ schema: "agentloop.resultEnvelope/v1", resultRef: ref, value: parsed });
  } catch {
    return `${content}\n\n[Runtime ResultRef ${JSON.stringify(ref)}]`;
  }
}

/**
 * The waiting event carries a durable HIL request snapshot.  Preserve its
 * neutral response semantics for recovery without teaching Runtime about any
 * Skill's domain fields.
 */
function humanLoopRequestSnapshot(value: unknown): HumanLoopRequestSnapshot | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.kind !== "string" || typeof value.title !== "string" || typeof value.prompt !== "string") return undefined;
  if (!isRecord(value.responseSchema) || typeof value.responseSchema.type !== "string") return undefined;
  return {
    kind: value.kind,
    title: value.title,
    prompt: value.prompt,
    responseSchema: value.responseSchema,
  };
}

function humanLoopResolution(request: HumanLoopRequestSnapshot, value: unknown): Record<string, unknown> {
  const resolution: Record<string, unknown> = {
    schema: "agentloop.humanLoopResolution/v1",
    request: {
      kind: request.kind,
      title: request.title,
      prompt: request.prompt,
      responseSchema: { type: request.responseSchema.type },
    },
    value,
  };
  if (request.responseSchema.type === "select" && Array.isArray(value)) {
    const options = Array.isArray(request.responseSchema.options) ? request.responseSchema.options : [];
    const byId = new Map(options.flatMap((option) => {
      if (!isRecord(option) || typeof option.id !== "string" || typeof option.label !== "string") return [];
      return [[option.id, option] as const];
    }));
    resolution.selectedOptions = value.flatMap((id) => {
      if (typeof id !== "string") return [];
      const option = byId.get(id);
      if (option === undefined) return [];
      return [{
        id: option.id,
        label: option.label,
        ...(typeof option.description === "string" ? { description: option.description } : {}),
        ...(Array.isArray(option.evidenceRefs)
          ? { evidenceRefs: option.evidenceRefs.filter((reference): reference is string => typeof reference === "string") }
          : {}),
        ...(Array.isArray(option.identityRefs)
          ? { identityRefs: option.identityRefs.filter((reference): reference is string => typeof reference === "string") }
          : {}),
      }];
    });
  }
  return resolution;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asToolCalls(value: unknown): ModelToolCall[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return [];
    const call = item as Record<string, unknown>;
    if (typeof call.id !== "string" || typeof call.name !== "string") return [];
    return [{ id: call.id, name: call.name, arguments: call.arguments }];
  });
}

function isToolArgumentsObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toolEvidenceFromOutcome(call: ModelToolCall, outcome: ToolOutcome): AgentLoopToolEvidence {
  return {
    toolReceipt: outcome.toolReceipt ?? createToolReceipt({ toolCallId: call.id, toolName: call.name,
      invocationStatus: outcome.invocationStatus ?? "completed", operation: { status: outcome.operationStatus ?? "unknown" } }),
    toolCallId: call.id,
    toolName: outcome.operationToolName ?? call.name,
    ...(outcome.operationToolName === undefined ? {} : { invokedToolName: call.name }),
    result: outcome.content,
    ...(outcome.runtimeObservation === undefined ? {} : { runtimeObservation: outcome.runtimeObservation }),
    ...(outcome.resultRef === undefined ? {} : { resultRef: outcome.resultRef }),
    ...(outcome.invocationStatus === undefined ? {} : { invocationStatus: outcome.invocationStatus }),
    ...(outcome.operationStatus === undefined ? {} : { operationStatus: outcome.operationStatus }),
    ...(outcome.exitCode === undefined ? {} : { exitCode: outcome.exitCode }),
    isError: outcome.isError,
    ...(outcome.failurePhase === undefined ? {} : { failurePhase: outcome.failurePhase }),
    ...(outcome.executionFailure === undefined ? {} : { executionFailure: outcome.executionFailure }),
  };
}

/** Read only condition keys across the Run. Step-local feedback and candidate
 * contents remain in their own reconstruction scope. */
export function rejectedNoProgressBases(events: readonly RuntimeEvent[]): string[] {
  return [...new Set(events.flatMap(({ type, data }) =>
    ["candidate.rejected", "candidate.control_rejected", "work.transition.rejected", "recovery.proposal_rejected"].includes(type)
      && typeof data.noProgressBasis === "string" ? [data.noProgressBasis] : []))];
}
