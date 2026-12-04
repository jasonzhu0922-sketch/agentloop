import type { AgentLoopToolEvidence } from "./contracts.ts";
import { parseJsonRecord } from "./tool-result-evidence.ts";
import { observationHash, successfulObservation } from "./observation-identity.ts";

/** Independent dimensions: a source observation or an authenticated product
 * content/target change. Invocation success, receipt presence and support-file
 * activity prove neither. The execution failure/replay guard stays separate. */
export function materialProgressFromToolEvidence(evidence: AgentLoopToolEvidence, previous: readonly AgentLoopToolEvidence[] = []): boolean {
  if (evidence.isError || evidence.operationStatus !== "succeeded") return false;
  const observation = successfulObservation(evidence);
  if (observation && !previous.some(item => successfulObservation(item)?.signature === observation.signature)) return true;
  const products = productIdentities(evidence);
  if (!products.length) return false;
  const known = new Set(previous.flatMap(productIdentities));
  return products.some(identity => !known.has(identity));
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
