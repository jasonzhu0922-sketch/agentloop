import type { AgentLoopToolEvidence } from "./contracts.ts";
import { parseJsonRecord } from "./tool-result-evidence.ts";

/**
 * Progress is evidence, not activity.
 *
 * `computer_run_command` always carries an executionReceipt, so the receipt
 * alone cannot prove that anything changed. It only counts when the Runtime
 * observed workspace file changes. Renamed scripts, meaningless arguments, and
 * unrelated exit-0 commands must not reset a Gap's failure budget.
 */
export function materialProgressFromToolEvidence(evidence: AgentLoopToolEvidence): boolean {
  if (evidence.isError || evidence.operationStatus !== "succeeded") return false;
  if ((evidence.admittedEvidenceKinds?.length ?? 0) > 0) return true;
  const parsed = parseJsonRecord(evidence.result);
  if (parsed === undefined) return false;
  const receipt = isPlainRecord(parsed.executionReceipt) ? parsed.executionReceipt : undefined;
  if (receipt !== undefined && receipt.startState === "started" && receipt.completionState === "exited") {
    const changes = isPlainRecord(receipt.workspaceFileChanges) ? receipt.workspaceFileChanges : undefined;
    if (typeof changes?.count === "number" && changes.count > 0) return true;
  }
  if (Array.isArray(parsed.fileChanges) && parsed.fileChanges.length > 0) return true;
  // An authored file version or newly acquired source evidence is progress;
  // bare command completion is not.
  for (const key of ["artifactReceipt", "evidenceReceipt", "workflowEvidenceReceipt", "computationReceipt"]) {
    if (isPlainRecord(parsed[key])) return true;
  }
  return false;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
