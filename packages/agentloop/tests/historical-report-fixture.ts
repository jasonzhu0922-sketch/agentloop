// Historical wire-replay fixture only. Current failures have no model request.
import { createHash } from "node:crypto";
import { projectToolReceipt, type ToolReceipt } from "../src/runtime/tool-output-protocol.ts";
import type { ModelMessage } from "../src/runtime/contracts.ts";
import type { RuntimeResultRecord, RuntimeResultRef } from "../src/runtime/runtime-result.ts";
import { selectObservationText, verifiedObservation } from "../src/runtime/observation-identity.ts";
import { omitTransferredCalls } from "../src/runtime/context-compression/index.ts";
import { validResultAssessment } from "../src/runtime/result-assessment.ts";
/** Reporting consumes producer-selected exact evidence, not the execution
 * search space. The caller must authorize these Results for this Run now.
 * This only changes a request carrier; it never retires an obligation or Result. */
export function failureReportEvidence(messages: readonly ModelMessage[], results: readonly RuntimeResultRecord[]) {
  type Assistant = Extract<ModelMessage, { role: "assistant" }>;
  type Tool = Extract<ModelMessage, { role: "tool" }>;
  const omitted = new Set<string>();
  const observations: {
    result: RuntimeResultRef; version: string; producer: RuntimeResultRecord["producer"];
    arguments: unknown; inputs: RuntimeResultRecord["inputs"]; temporalContext?: RuntimeResultRecord["temporalContext"];
    receipt: ToolReceipt; occurrences: number;
    selectedValues: readonly { role: import("../src/runtime/observation-identity.ts").ObservationSelection["role"];
      pointer: string; encoding?: "json-string"; select?: string; text: string }[];
  }[] = [];
  const byResult = new Map<string, RuntimeResultRecord[]>();
  for (const result of results) byResult.set(result.ref.resultId, [...(byResult.get(result.ref.resultId) ?? []), result]);
  const owners = new Map<string, Assistant[]>();
  const returns = new Map<string, Tool[]>();
  for (const message of messages) {
    if (message.role === "assistant") for (const call of message.toolCalls ?? [])
      owners.set(call.id, [...(owners.get(call.id) ?? []), message]);
    if (message.role === "tool") returns.set(message.toolCallId, [...(returns.get(message.toolCallId) ?? []), message]);
  }
  for (const [id, returned] of returns) {
    const calls = owners.get(id);
    const first = returned[0], owner = calls?.[0], receipt = first.toolReceipt;
    const identity = verifiedObservation(first.runtimeObservation);
    const matches = receipt?.result && byResult.get(receipt.result.ref.resultId);
    const result = matches?.length === 1 ? matches[0] : undefined;
    const assessment = result?.assessment;
    if (!owner || !calls || calls.length !== returned.length || !identity
      || result?.kind !== "tool" || !assessment || !validResultAssessment(assessment) || assessment.kind === "unavailable"
      || result.publication.status !== "committed" || result.producer.toolCallId !== id
      || result.producer.toolName !== first.name
      || receipt?.invocation.toolName !== first.name || receipt.invocation.toolCallId !== id
      || receipt.protocolStatus !== "valid" || receipt.operation.status !== "succeeded"
      || receipt.invocation.status !== "completed" || receipt.statusConflicts?.length
      || receipt.output?.error || receipt.output?.operation.status !== "succeeded"
      || receipt.output.continuation?.state === "pending"
      || result.producer.actionId !== receipt.execution?.actionId
      || result.payload.sha256 !== receipt.result?.sha256 || result.payload.contentFormat !== "json"
      || createHash("sha256").update(result.payload.content).digest("hex") !== result.payload.sha256) continue;
    const originalCall = owner.toolCalls?.find(call => call.id === id);
    // A recovery may carry the same immutable exchange more than once. Only
    // authenticated identical occurrences share a body; conflicts stay native.
    if (!originalCall || calls.some(message => {
      const basis = message.executionHistoryBasis;
      const call = message.toolCalls?.find(call => call.id === id);
      return !basis || message.content || message.reasoningContent !== undefined
        || message.toolCalls?.some(sibling => basis.toolEffects[sibling.name] !== "read")
        || result.producer.runId !== basis.identity.runId || result.producer.planId !== basis.identity.planId
        || result.producer.stepId !== basis.identity.stepId
        || !call || call.name !== originalCall.name || JSON.stringify(call.arguments) !== JSON.stringify(originalCall.arguments);
    })) continue;
    const expected = projectToolReceipt(attachResultRef(result.payload.content, result.ref), receipt);
    if (returned.some(message => message.isError || message.name !== first.name
      || message.executionOutcome?.invocationStatus !== "completed" || message.executionOutcome.operationStatus !== "succeeded"
      || JSON.stringify(message.toolReceipt) !== JSON.stringify(receipt)
      || JSON.stringify(message.runtimeObservation) !== JSON.stringify(first.runtimeObservation)
      || message.content !== first.content
      || message.content !== expected && message.content !== result.payload.content)) continue;
    try {
      const storedIdentity = verifiedObservation(JSON.parse(result.payload.content).runtimeObservation);
      if (!storedIdentity || JSON.stringify(storedIdentity) !== JSON.stringify(identity)) continue;
      const selectors = [...identity.selections!];
      if (assessment.kind === "result") for (const selection of assessment.selections) {
        if (!selectors.some(existing => existing.role === selection.role && existing.pointer === selection.pointer
          && existing.encoding === selection.encoding && existing.select === selection.select)) {
          selectors.push(selection as typeof selectors[number]);
        }
      }
      const selectedValues = selectors.map(selection => {
        const text = selectObservationText(result.payload.content, selection);
        if (text === undefined || "sha256" in selection
          && createHash("sha256").update(text).digest("hex") !== selection.sha256) throw Error("selection mismatch");
        const { role, pointer, encoding, select } = selection;
        return { role, pointer, encoding, select, text };
      });
      const fact = { result: result.ref, version: result.payload.sha256, producer: result.producer,
        arguments: originalCall.arguments, inputs: result.inputs,
        ...(result.temporalContext ? { temporalContext: result.temporalContext } : {}),
        receipt, occurrences: returned.length, selectedValues };
      if (JSON.stringify(fact).length >= first.content.length) continue;
      observations.push(fact);
      omitted.add(id);
    } catch { /* Missing, ambiguous or incomplete selections stay in their exact native carrier. */ }
  }
  return { messages: omitTransferredCalls(messages, omitted), observations };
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
