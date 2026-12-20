import { createHash } from "node:crypto";
import { planDiagnosticAt, type PlanDiagnostic } from "../planning/plan-diagnostics.ts";
import type { UploadedSourceSummary } from "./contracts.ts";
import { parseJsonRecord } from "./tool-result-evidence.ts";

/** Only the kernel source reader can attest extracted upload windows. A
 * similarly shaped host payload or a command's stdout is not this receipt. */
export function uploadedSourceObservation(toolName: string, result: string): {
  sourceId: string; sourceSha256: string; chunkIndexes: readonly number[];
  table?: { path: string; sha256: string; records: readonly { pointer: string; count: number }[] };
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
      && Array.isArray(receipt.sourceRefs) && receipt.sourceRefs.length === 1) {
      const ref = parseJsonRecord(receipt.sourceRefs[0]);
      const artifact = parseJsonRecord(value.artifact);
      const file = Array.isArray(value.files) && value.files.length === 1 ? parseJsonRecord(value.files[0]) : undefined;
      if (!ref || ref.sourceId !== value.sourceId || ref.error || !file || file.error || file.sha256 !== ref.sha256
        || !Array.isArray(file.sheets) || !file.sheets.length || !Array.isArray(ref.sheets) || ref.sheets.length !== file.sheets.length) return;
      const records: { pointer: string; count: number }[] = [];
      for (const [index, sheet] of file.sheets.entries()) {
        const proof = ref.sheets[index];
        if (!sheet || !proof || sheet.name !== proof.name || sheet.sourceRange !== proof.sourceRange
          || sheet.recordCount !== proof.recordCount || !Array.isArray(sheet.records) || sheet.records.length !== sheet.recordCount) return;
        if (sheet.truncated === false && proof.truncated === false) {
          records.push({ pointer: "/files/0/sheets/" + index + "/records", count: sheet.recordCount });
        }
      }
      const complete = value.truncated === false && value.requested === 1 && value.returned === 1
        && !file.truncated && !ref.truncated && records.length === file.sheets.length
        && records.reduce((n,r) => n + r.count, 0) === value.totalRecords;
      return { sourceId: value.sourceId, sourceSha256: value.sourceSha256, chunkIndexes: [],
        ...(complete && typeof artifact?.path === "string" && typeof artifact.sha256 === "string" && /^[a-f0-9]{64}$/i.test(artifact.sha256)
          ? { table: { path: artifact.path, sha256: artifact.sha256, records } } : {}) };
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
    if (!chunk || !Number.isInteger(chunk.chunkIndex) || chunk.chunkIndex < 0 || chunk.kind === "metadata" || typeof chunk.content !== "string" || !chunk.content.trim()
      || typeof chunk.sha256 !== "string" || createHash("sha256").update(chunk.content).digest("hex") !== chunk.sha256
      || !receipt.sourceRefs.some((ref: any) => ref?.sourceId === value.sourceId
        && ref.chunkIndex === chunk.chunkIndex && ref.sha256 === chunk.sha256)) return undefined;
    indexes.push(chunk.chunkIndex);
  }
  if (new Set(indexes).size !== indexes.length || value.returnedChunks !== indexes.length) return undefined;
  return { sourceId: value.sourceId, sourceSha256: value.sourceSha256, chunkIndexes: indexes };
}

export function currentUploadObservation(toolName: string, result: string, sources: readonly UploadedSourceSummary[]) {
  if (!sources.length) return undefined;
  const observation = uploadedSourceObservation(toolName, result);
  return observation && sources.some(source => source.id === observation.sourceId
    && source.status === "ready" && source.sha256 === observation.sourceSha256
    && observation.chunkIndexes.every(index => index < source.chunkCount)) ? observation : undefined;
}

export function currentUploadedSourceId(toolName: string, result: string, sources: readonly UploadedSourceSummary[]): string | undefined {
  return currentUploadObservation(toolName, result, sources)?.sourceId;
}

/** Original-byte access and table extraction cannot fill missing text windows. */
export function uploadTextCoverage(source: UploadedSourceSummary,
  observations: readonly NonNullable<ReturnType<typeof currentUploadObservation>>[]) {
  const indexes = new Set(observations.filter(item => item.sourceId === source.id && item.sourceSha256 === source.sha256)
    .flatMap(item => item.chunkIndexes).filter(index => index < source.chunkCount));
  return { readChunks: indexes.size, totalChunks: source.chunkCount, truncated: source.truncated,
    completeExtractedText: source.status === "ready" && source.chunkCount > 0 && indexes.size === source.chunkCount };
}

export function matchesCurrentUploadedSource(toolName: string, result: string, sources: readonly UploadedSourceSummary[]): boolean {
  return currentUploadedSourceId(toolName, result, sources) !== undefined;
}

type UploadCoverage = NonNullable<import("../planning/contracts.ts").ConversationTurnResolution["uploadCoverage"]>;
type Observation = NonNullable<ReturnType<typeof currentUploadObservation>>;

const coverageKinds = ["all_text", "all_tables", "aggregate", "grouped_aggregate"] as const;

export function uploadCoverageSchema(uploads: readonly string[]) {
  return {
    type: "array", maxItems: uploads.length,
    description: "Only whole-input requirements for uploads selected in this turn. Use [] for reusing a prior analysis, a sample, a lookup or no selected upload. Do not copy prior analysis requirements from history.",
    items: { type: "object", additionalProperties: false, required: ["kind", "quote"],
      properties: {
        kind: { type: "string", enum: coverageKinds,
          description: "Complete text, all tables, whole-table statistics or per-group statistics over all records, respectively." },
        quote: { type: "string", minLength: 1, maxLength: 256,
          description: "Verbatim words from the current request or accepted answer requiring that extent." },
        ...(uploads.length > 1 ? { sourceId: { type: "string", enum: uploads,
          description: "Required only for multiple selected uploads. Use each selected ID at most once." } } : {}),
      } },
  };
}

export function resolveUploadCoverage(value: unknown, selected: readonly string[], userTexts?: readonly string[],
  diagnostics?: PlanDiagnostic[]): UploadCoverage | undefined {
  if (!Array.isArray(value) || (!selected.length && value.length)) {
    diagnostics?.push({ ...planDiagnosticAt(["uploadCoverage"], value, selected.length
      ? "Supply an array of whole-input requirements or [] for none."
      : "No upload is selected. Set uploadCoverage to [] for prior work alone."),
      code: selected.length ? "INVALID_UPLOAD_COVERAGE" : "NO_SELECTED_UPLOAD" });
    return;
  }
  const result: UploadCoverage[number][] = [];
  for (const [index, entry] of value.entries()) {
    const reject = (code: string, expected: string) => diagnostics?.push({
      ...planDiagnosticAt(["uploadCoverage", index], entry, expected + " Remove this entry if no such requirement applies."),
      code, removable: true,
    });
    const sourceId = entry?.sourceId === undefined && selected.length === 1 ? selected[0] : entry?.sourceId;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)
      || Object.keys(entry).some(key => !["sourceId", "kind", "quote"].includes(key))) {
      reject("INVALID_UPLOAD_COVERAGE", "Supply only kind, quote and sourceId when needed.");
    } else if (!selected.includes(sourceId)) {
      reject("UNSELECTED_UPLOAD", selected.length === 1 ? "Omit sourceId for one selected upload."
        : "Choose a selected upload ID from " + JSON.stringify(selected) + ".");
    } else if (result.some(item => item.sourceId === sourceId)) {
      reject("DUPLICATE_UPLOAD_COVERAGE", "This upload already has a requirement. Specify its extent once.");
    } else if (!coverageKinds.includes(entry.kind)) {
      reject("INVALID_COVERAGE_KIND", "Select a declared whole-input extent.");
    } else if (typeof entry.quote !== "string" || !entry.quote.trim() || entry.quote.length > 256
      || userTexts && !userTexts.some(text => text.includes(entry.quote))) {
      reject("UNGROUNDED_UPLOAD_COVERAGE", "Quote the current request or accepted answer requiring this extent.");
    } else {
      result.push({ sourceId, kind: entry.kind, quote: entry.quote });
    }
  }
  return result.length === value.length ? result : undefined;
}

/** Checks the declared extent, not the business meaning of a selected field or free text. */
export function uploadCoverageGap(requirement: UploadCoverage[number], source: UploadedSourceSummary,
  observations: readonly Observation[], computations: readonly Record<string, unknown>[]): string | undefined {
  const current = observations.filter(item => item.sourceId === source.id && item.sourceSha256 === source.sha256);
  if (requirement.kind === "all_text") {
    const coverage = uploadTextCoverage(source, current);
    return coverage.completeExtractedText && !coverage.truncated ? undefined :
      "Full text required. Verified " + coverage.readChunks + "/" + coverage.totalChunks + " chunks, extraction truncated=" + coverage.truncated + ". Read only missing windows or report the source limitation.";
  }
  const tables = current.flatMap(item => item.table ? [item.table] : []);
  if (!tables.length) return "A complete, untruncated extraction of the required sheets is missing. Check extraction limits or report the missing range.";
  if (requirement.kind === "all_tables") return;
  for (const table of tables) for (const result of computations) {
    const source = parseJsonRecord(result.source);
    const coverage = parseJsonRecord(result.coverage);
    const input = parseJsonRecord(coverage?.input), processing = parseJsonRecord(coverage?.processing);
    const selections = input?.tables;
    if (result.schema !== "agentloop.tableComputation/v1" || source?.sha256 !== table.sha256 || source?.path !== table.path
      || !input?.complete || !processing?.complete || processing.scope !== "records" || !Array.isArray(selections)
      || selections.length !== table.records.length || !table.records.every(row => selections.some(item => item.pointer === row.pointer
        && item.complete && item.totalRecords === row.count && item.selectedRecords === row.count && !item.itemOffset))) continue;
    const total = table.records.reduce((n, item) => n + item.count, 0);
    if (processing.processedRecords === total && Array.isArray(result.results)
      && result.results.some(q => q.inputRecordCount === total && q.matchedRecordCount === total
        && (requirement.kind !== "grouped_aggregate" || q.groupBy && Array.isArray(q.groups)))) return;
  }
  return "The requested statistics lack a successful computation over all selected records. Use the authorized bound table calculation with the requested grouping and fields. Reuse the existing extraction. Do not estimate numbers from row previews.";
}
