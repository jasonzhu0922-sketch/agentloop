import type { AgentLoopToolEvidence, ModelToolCall } from "./contracts.ts";
import { toolCallWithoutDecisionContext } from "./decision-context-transport.ts";
import { parseJsonRecord } from "./tool-result-evidence.ts";
import { observationHash, observationProgressIdentity } from "./observation-identity.ts";
import { parseRuntimeResultRef } from "./runtime-result.ts";

/** Independent dimensions: a source observation or an authenticated product
 * content/target change. Invocation success, receipt presence and support-file
 * activity prove neither. The execution failure/replay guard stays separate. */
export function materialProgressFromToolEvidence(evidence: AgentLoopToolEvidence, previous: readonly AgentLoopToolEvidence[] = []): boolean {
  if (evidence.isError || evidence.operationStatus !== "succeeded") return false;
  const observation = observationProgressIdentity(evidence);
  if (observation && !previous.some(item => observationProgressIdentity(item) === observation)) return true;
  return hasNewProductIdentity(evidence, previous);
}

/** A new support file advances authoring, but does not settle a pending
 * command failure on a delivery task. A target-bound write still can. */
export function failureRepairProgress(evidence: AgentLoopToolEvidence, previous: readonly AgentLoopToolEvidence[],
  targetIds?: readonly string[]): boolean {
  if (targetIds?.length && (evidence.toolName === "computer_write_file" || evidence.toolName === "computer_patch_file")) {
    const target = parseJsonRecord(evidence.result)?.deliveryTargetId;
    if (typeof target !== "string" || !targetIds.includes(target)) {
      const last = previous.findLast(item => item.executionFailure?.materialProgress
        || (item.toolName === "computer_run_command" && item.isError));
      if (last?.isError) return false;
    }
  }
  return materialProgressFromToolEvidence(evidence, previous);
}

/** An observation may advance acquisition without creating a work product. */
export function hasNewProductIdentity(evidence: AgentLoopToolEvidence, previous: readonly AgentLoopToolEvidence[]): boolean {
  const products = productIdentities(evidence);
  if (!products.length) return false;
  const known = new Set(previous.flatMap(productIdentities));
  return products.some(identity => !known.has(identity));
}

/** Diagnostic identity of a completed invocation, NOT a source observation.
 * It can request synthesis/review, never merge Results, authorize replay or
 * claim source freshness. Unbounded effects retain that original boundary. */
export function unchangedInvocationReceiptIdentity(evidence: AgentLoopToolEvidence, call: ModelToolCall | undefined,
  contextArgumentTools: ReadonlySet<string> = new Set()): string | undefined {
  if (!call || call.name !== (evidence.invokedToolName ?? evidence.toolName) || evidence.isError || evidence.invocationStatus !== "completed"
    || evidence.operationStatus !== "succeeded") return undefined;
  const value = parseJsonRecord(evidence.result), receipt = record(value?.executionReceipt);
  const changes = record(receipt?.workspaceFileChanges);
  if (receipt?.schema !== "agentloop.commandExecutionReceipt/v1" || receipt.startState !== "started" || receipt.completionState !== "exited"
    || value?.exitCode !== 0 || value.signal != null || value.timedOut === true || value.truncated === true
    || changes?.coverage !== "complete" || changes.count !== 0 || value.fileChangesTruncated !== false
    || !Array.isArray(value.fileChanges) || value.fileChanges.length !== 0
    || Array.isArray(value.outputArtifacts) && value.outputArtifacts.length > 0) return undefined;
  const payload = { ...value };
  // Runtime attaches a new address for each committed invocation. That address
  // is not a changed output. Remove only the exact owning Result identity;
  // an arbitrary business field or a different referenced Result stays exact.
  const embedded = parseRuntimeResultRef(payload.resultRef);
  if (embedded && embedded.resultId === evidence.resultRef?.resultId) delete payload.resultRef;
  return observationHash({ basis: "invocation_receipt_only", toolName: call.name,
    arguments: toolCallWithoutDecisionContext(call, contextArgumentTools).arguments, result: payload });
}

/** Diagnostic identity for a replay-safe operation whose committed payload is
 * unchanged. A new Runtime Result wrapper is not new business progress. */
export function unchangedSuccessfulInvocationIdentity(evidence: AgentLoopToolEvidence, call: ModelToolCall | undefined,
  contextArgumentTools: ReadonlySet<string> = new Set(), replaySafe = false): string | undefined {
  if (!replaySafe || !call || call.name !== (evidence.invokedToolName ?? evidence.toolName)
    || evidence.isError || evidence.invocationStatus !== "completed" || evidence.operationStatus !== "succeeded") return undefined;
  const value = parseJsonRecord(evidence.result);
  if (!value) return undefined;
  const payload = { ...value };
  const embedded = parseRuntimeResultRef(payload.resultRef);
  if (embedded && embedded.resultId === evidence.resultRef?.resultId) delete payload.resultRef;
  return observationHash({ basis: "invocation_result_only", toolName: call.name,
    arguments: toolCallWithoutDecisionContext(call, contextArgumentTools).arguments, result: payload });
}

function productIdentities(evidence: AgentLoopToolEvidence): string[] {
  if (evidence.isError || evidence.operationStatus !== "succeeded") return [];
  const value = parseJsonRecord(evidence.result);
  if (!value) return [];
  if (evidence.toolName === "computer_run_command") {
    return Array.isArray(value.outputArtifacts) ? value.outputArtifacts.flatMap(item => {
      const file = record(item);
      return typeof file?.targetId === "string" && validFile(file)
        ? [observationHash({ targetId: file.targetId, path: file.path, sha256: file.sha256 })] : [];
    }) : [];
  }
  if (["computer_write_file", "computer_patch_file"].includes(evidence.toolName)) {
    const artifact = record(record(value.artifactReceipt)?.artifact);
    return validFile(artifact) ? [observationHash({ path: artifact!.path, sha256: artifact!.sha256 })] : [];
  }
  if (evidence.toolName === "register_artifacts" && value.schema === "agentloop.artifactRegistration/v1" && Array.isArray(value.artifacts)) {
    return value.artifacts.flatMap(item => {
      const artifact = record(item), registration = record(artifact?.registration);
      return validFile(artifact) && registration?.status === "registered" && typeof registration.versionId === "string"
        ? [observationHash({ path: artifact!.path, sha256: artifact!.sha256, versionId: registration.versionId })] : [];
    });
  }
  return [];
}
function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function validFile(value: Record<string, unknown> | undefined): boolean {
  return typeof value?.path === "string" && typeof value.sha256 === "string" && /^[0-9a-f]{64}$/u.test(value.sha256);
}
