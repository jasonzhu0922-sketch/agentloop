import { createHash } from "node:crypto";
import type { UploadedSourceSummary } from "./contracts.ts";
import { parseJsonRecord } from "./tool-result-evidence.ts";

/** Only the kernel source reader can attest extracted upload windows. A
 * similarly shaped host payload or a command's stdout is not this receipt. */
export function uploadedSourceObservation(toolName: string, result: string): {
  sourceId: string; sourceSha256: string; chunkIndexes: readonly number[];
} | undefined {
  const value = parseJsonRecord(result);
  if (toolName === "materialize_source_file" && value?.schema === "agentloop.uploadedSourceMaterialization/v1") {
    const receipt = parseJsonRecord(value.evidenceReceipt);
    if (typeof value.sourceId === "string" && typeof value.sha256 === "string" && /^[a-f0-9]{64}$/i.test(value.sha256)
      && receipt?.schema === "agentloop.toolEvidenceReceipt/v1" && receipt.sourceType === "uploaded_source_file"
      && Array.isArray(receipt.sourceRefs) && receipt.sourceRefs.some((ref: any) => ref?.sourceId === value.sourceId
        && ref.sha256 === value.sha256 && ref.path === value.path && ref.bytes === value.bytes)) {
      return { sourceId: value.sourceId, sourceSha256: value.sha256, chunkIndexes: [] };
    }
    return undefined;
  }
  if (toolName === "extract_source_tables" && typeof value?.sourceId === "string"
    && typeof value.sourceSha256 === "string" && /^[a-f0-9]{64}$/i.test(value.sourceSha256)) {
    const receipt = parseJsonRecord(value.evidenceReceipt);
    if (receipt?.schema === "agentloop.toolEvidenceReceipt/v1" && receipt.sourceType === "uploaded_table_extraction"
      && Array.isArray(receipt.sourceRefs) && receipt.sourceRefs.some((ref: any) => ref?.sourceId === value.sourceId)) {
      return { sourceId: value.sourceId, sourceSha256: value.sourceSha256, chunkIndexes: [] };
    }
    return undefined;
  }
  if (toolName !== "read_source") return undefined;
  const receipt = parseJsonRecord(value?.evidenceReceipt);
  if (value?.schema !== "agentloop.uploadedSourceRead/v1" || typeof value.sourceId !== "string"
    || typeof value.sourceSha256 !== "string" || !/^[a-f0-9]{64}$/i.test(value.sourceSha256)
    || receipt?.schema !== "agentloop.toolEvidenceReceipt/v1" || receipt.sourceType !== "uploaded_source"
    || !Array.isArray(value.chunks) || value.chunks.length === 0 || !Array.isArray(receipt.sourceRefs)) return undefined;
  const indexes: number[] = [];
  for (const chunk of value.chunks) {
    if (!chunk || !Number.isInteger(chunk.chunkIndex) || chunk.chunkIndex < 0 || typeof chunk.content !== "string"
      || typeof chunk.sha256 !== "string" || createHash("sha256").update(chunk.content).digest("hex") !== chunk.sha256
      || !receipt.sourceRefs.some((ref: any) => ref?.sourceId === value.sourceId
        && ref.chunkIndex === chunk.chunkIndex && ref.sha256 === chunk.sha256)) return undefined;
    indexes.push(chunk.chunkIndex);
  }
  if (new Set(indexes).size !== indexes.length || value.returnedChunks !== indexes.length) return undefined;
  return { sourceId: value.sourceId, sourceSha256: value.sourceSha256, chunkIndexes: indexes };
}

export function matchesCurrentUploadedSource(toolName: string, result: string, sources: readonly UploadedSourceSummary[]): boolean {
  const observation = uploadedSourceObservation(toolName, result);
  return observation !== undefined && sources.some(source => source.id === observation.sourceId
    && source.status === "ready" && source.sha256 === observation.sourceSha256);
}
