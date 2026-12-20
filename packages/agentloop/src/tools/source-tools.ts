import { builtinToolCapabilities } from "../planning/capability-catalog.ts";
import { objectJsonSchema as objectSchema } from "../shared/json-schema.ts";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { basename, join } from "node:path";
import { badRequest, forbidden } from "../shared/errors.ts";
import { optionalPositiveInteger, requireRecord, requireString } from "../shared/validation.ts";
import { SourceRepository } from "../storage/repositories/source-repository.ts";
import { extractSpreadsheetTables } from "../computer/spreadsheet-inspector.ts";
import type { RuntimeTool } from "./tool-registry.ts";
import { writeTableExtractionArtifact, tableExtractionAssessment, type TableExtractionArtifactManifest } from "./visible-directory-tools.ts";

const DEFAULT_FILTERED_SOURCE_READ_CHUNKS = 5;
const DEFAULT_UNFILTERED_SOURCE_READ_CHUNKS = 10;
const MAX_SOURCE_READ_CHUNKS = 10;

const extractionLimits = {
  maxRowsPerSheet: { type: "integer", minimum: 1, maximum: 2_000 },
  maxTotalCells: { type: "integer", minimum: 1, maximum: 100_000 },
};

type SourceReadInput = { sourceId: string; query?: string; chunkIndex?: number; maxChunks: number };
const readWindow = {
  chunkIndex: { type: "integer", minimum: 0, description: "First chunk of the consecutive window. Defaults to 0." },
  maxChunks: { type: "integer", minimum: 1, maximum: MAX_SOURCE_READ_CHUNKS,
    description: "Maximum chunks. Defaults to 10 for a direct read or 5 for search." },
  query: { type: "string", minLength: 1, description: "Search from chunkIndex through the end, returning up to maxChunks matches. Omit for a consecutive read." },
};

/** One input-selection contract for reading, extracting and copying. The
 * grant narrows candidates before the schema and parser are produced. */
function uploadContract(fields: Record<string, unknown>, options: (record: Record<string, unknown>) => object,
  choices?: string[]) {
  const unique = choices?.length === 1 ? choices[0] : undefined;
  return {
    inputSchema: unique ? objectSchema([], fields) : objectSchema(["sourceId"], {
      sourceId: { type: "string", ...(choices ? { enum: choices } : {}) }, ...fields,
    }),
    parse: (value: unknown) => {
      const record = requireRecord(value, "upload arguments");
      for (const key of Object.keys(record)) {
        if (!Object.hasOwn(fields, key) && (unique || key !== "sourceId")) throw badRequest("Unexpected upload parameter: " + key);
      }
      const sourceId = unique ?? requireString(record.sourceId, "sourceId", { max: 80, pattern: /^src_[a-f0-9]{32}$/ });
      if (choices && !choices.includes(sourceId)) throw forbidden("Select an authorized upload");
      return { sourceId, ...options(record) };
    },
  };
}

function sourceReadContract(choices?: string[]) {
  return uploadContract(readWindow, record => {
    const query = optionalSourceQuery(record.query, "query", 200);
    return { chunkIndex: optionalNonNegativeInteger(record.chunkIndex, "chunkIndex", 100_000), query,
      maxChunks: optionalPositiveInteger(record.maxChunks, "maxChunks",
        query === undefined ? DEFAULT_UNFILTERED_SOURCE_READ_CHUNKS : DEFAULT_FILTERED_SOURCE_READ_CHUNKS, MAX_SOURCE_READ_CHUNKS) };
  }, choices);
}

function extractionContract(choices?: string[]) {
  return uploadContract(extractionLimits, record => ({
    maxRowsPerSheet: optionalBoundedInteger(record.maxRowsPerSheet, "maxRowsPerSheet", 1, 2_000),
    maxTotalCells: optionalBoundedInteger(record.maxTotalCells, "maxTotalCells", 1, 100_000),
  }), choices);
}

const textSelections = [
  { pointer: "/sourceId", role: "scope" }, { pointer: "/sourceSha256", role: "scope" },
  { pointer: "/originalName", role: "scope" }, { pointer: "/chunks", role: "value" },
  { pointer: "/totalChunks", role: "completeness" }, { pointer: "/truncated", role: "completeness" },
  { pointer: "/evidenceReceipt/caveats", role: "caveats" },
] as const;

export function createSourceTools(repository: SourceRepository): RuntimeTool<unknown>[] {
  return [{
    capabilities: builtinToolCapabilities("uploaded_source_read"),
    name: "read_source",
    effect: "read",
    description: "Read extracted upload text. Empty options read the first ten chunks of the bound input. Text may omit visual information or original formatting.",
    ...sourceReadContract(),
    bindInputs: (_, grant) => {
      const ids = grant.uploadedSources.filter(source => source.status === "ready" && source.chunkCount > 0).map(source => source.id);
      return ids.length ? sourceReadContract(ids) : undefined;
    },
    observation: {
      capture: async ({ grant }, value) => {
        const { sourceId, chunkIndex, maxChunks, query } = value as SourceReadInput;
        const source = grant.uploadedSources.find(item => item.id === sourceId);
        if (!source) throw forbidden("Upload is not authorized");
        const row = await repository.requireCurrent(grant.actorUserId, source, grant.conversationId);
        return { capability: "uploaded_source_read", recipeVersion: "extracted-text/v1", implementationVersion: "1",
          sourceScope: { sourceId, version: row.sha256, conversationId: row.conversation_id },
          arguments: { chunkIndex: chunkIndex ?? 0, maxChunks, query }, dependencies: [] };
      },
      selections: textSelections,
    },
    assessmentResult: { kind: "result", selections: textSelections },
    executionMode: "parallel",
    replaySafe: true,
    // Ten 8k chunks, JSON escaping and provenance. The live shared
    // read budget controls the actual window before serialization.
    maxResultCharacters: 512_000,
    execute: async (context, value) => {
      const input = value as SourceReadInput;
      const source = (context.grant.uploadedSources ?? []).find((item) => item.id === input.sourceId);
      if (source === undefined) throw forbidden("Source is not authorized for this run");
      if (source.status !== "ready") throw badRequest(`Source is not ready: ${source.status}`);
      await repository.requireCurrent(context.grant.actorUserId, source, context.grant.conversationId);
      const allChunks = await repository.chunks(input.sourceId);
      if (!allChunks.length) throw badRequest("No extracted text is available for this upload");
      if (source.chunkCount !== allChunks.length) throw forbidden("Uploaded source extraction changed");
      const selectedChunks = selectChunks(allChunks, input);
      const chunks = selectedChunks.slice(0, input.maxChunks);
      const receipt = () => {
        const caveats = sourceReadCaveats({
          sourceTruncated: source.truncated,
          selectedCount: selectedChunks.length,
          returnedCount: chunks.length,
          totalCount: allChunks.length,
          input,
        });
        const caveatedKinds = [
          ...(chunks.length === 0 ? ["source_summary"] : []),
          ...(caveats.length === 0 ? [] : ["explicit_caveats"]),
        ];
        return {
          schema: "agentloop.uploadedSourceRead/v1",
          sourceId: source.id,
          sourceSha256: source.sha256,
          originalName: source.originalName,
          totalChunks: allChunks.length,
          returnedChunks: chunks.length,
          selectedChunks: selectedChunks.length,
          truncated: source.truncated,
          chunks: chunks.map((chunk) => ({
            chunkIndex: chunk.chunk_index,
            kind: chunk.kind,
            locator: chunk.locator,
            sha256: chunk.sha256,
            content: chunk.content,
          })),
          evidenceReceipt: {
            schema: "agentloop.toolEvidenceReceipt/v1",
            sourceType: "uploaded_source",
            receiptId: createHash("sha256").update([
              source.id,
              ...chunks.map((chunk) => chunk.sha256),
            ].join("\n")).digest("hex"),
            sourceRefs: chunks.map((chunk) => ({
              sourceId: source.id,
              chunkIndex: chunk.chunk_index,
              locator: chunk.locator,
              sha256: chunk.sha256,
            })),
            facts: [{
              kind: "source_chunks",
              sourceId: source.id,
              originalName: source.originalName,
              totalChunkCount: allChunks.length,
              selectedChunkCount: selectedChunks.length,
              returnedChunkCount: chunks.length,
              returnedChunkIndexes: chunks.map((chunk) => chunk.chunk_index),
              selectedBy: input.query === undefined ? "chunkIndex" : "query",
            }],
            caveats,
            evidenceKinds: {
              satisfied: chunks.length === 0
                ? []
                : ["source_summary", ...(caveats.length === 0 ? ["explicit_caveats"] : [])],
              caveated: caveatedKinds,
              failed: [],
            },
          },
        };
      };
      const admission = context.readAdmission;
      let result = receipt();
      if (admission?.fits && admission.commit) {
        while (chunks.length > 1 && !admission.fits(JSON.stringify(result))) {
          chunks.pop();
          result = receipt();
        }
        if (!admission.commit(JSON.stringify(result))) {
          throw badRequest("The next whole upload chunk exceeds available read capacity", {
            reason: "read_capacity_insufficient", sourceId: source.id, sourcePreserved: true,
          });
        }
      }
      return result;
    },
  }, {
    capabilities: builtinToolCapabilities("uploaded_table_extraction"),
    name: "extract_source_tables",
    workspaceOutput: "uploaded_table",
    assessmentResult: tableExtractionAssessment,
    effect: "write",
    description: "Extract bounded records with exact column names, coordinates, coverage and a versioned workspace table from an authorized CSV, XLSX or XLSM.",
    ...extractionContract(),
    bindInputs: (_, grant) => {
      const choices = grant.uploadedSources.filter(s => s.status === "ready" && isStructuredSpreadsheetExtension(s.extension)).map(s => s.id);
      return choices.length ? extractionContract(choices) : undefined;
    },
    executionMode: "parallel",
    replaySafe: true,
    maxResultCharacters: 250_000,
    execute: async (context, value) => {
      const input = value as { sourceId: string; maxRowsPerSheet?: number; maxTotalCells?: number };
      const source = (context.grant.uploadedSources ?? []).find((item) => item.id === input.sourceId);
      if (source === undefined) throw forbidden("Source is not authorized for this run");
      if (source.status !== "ready") throw badRequest(`Source is not ready: ${source.status}`);
      if (!isStructuredSpreadsheetExtension(source.extension)) {
        throw badRequest(`extract_source_tables supports .csv, .xlsx, and .xlsm uploads; received ${source.extension || "an extensionless source"}`);
      }
      if (context.grant.workspaceRoot === undefined) {
        throw badRequest("extract_source_tables requires a Runtime workspaceRoot to write a durable extraction artifact");
      }
      const row = await repository.requireCurrent(context.grant.actorUserId, source, context.grant.conversationId);
      const stat = await fs.stat(row.storage_path).catch(() => undefined);
      if (stat === undefined || !stat.isFile()) throw badRequest("Authorized source original is unavailable for structured extraction");
      const extraction = await extractSpreadsheetTables(".", [{
        path: source.originalName,
        bytes: stat.size,
        readPath: row.storage_path, expectedSha256: source.sha256,
      }], {
        maxRowsPerSheet: input.maxRowsPerSheet,
        maxTotalCells: input.maxTotalCells,
      });
      if (extraction.files.length !== 1 || extraction.files[0]?.error || !extraction.files[0]?.sheets.length) {
        throw badRequest(extraction.files[0]?.error ?? "Uploaded source supplied no usable worksheet");
      }
      const artifact = await writeTableExtractionArtifact(context.grant.workspaceRoot, extraction);
      const result = {
        sourceId: source.id,
        originalName: source.originalName,
        sourceSha256: source.sha256,
        ...extraction,
        artifact,
      };
      return {
        ...result,
        evidenceReceipt: uploadedTableExtractionReceipt(result),
      };
    },
  }, {
    capabilities: builtinToolCapabilities("uploaded_source_materialization"),
    name: "materialize_source_file",
    workspaceOutput: "uploaded_file",
    effect: "write",
    description: [
      "Materialize the immutable original bytes of one uploaded source into the current Runtime workspace.",
      "Use this when a file transformation needs original text or binary bytes, including whitespace and final newlines. Apply the transformation with workspace code rather than copying the content through model-authored write arguments. read_source is for interpreting extracted text.",
      "Returns a relative workspace path to a copy verified by size and SHA-256.",
      "Never search for or expose the server-owned upload storage path.",
    ].join(" "),
    ...uploadContract({}, () => ({})),
    bindInputs: (_, grant) => {
      const ids = grant.uploadedSources.filter(source => source.status === "ready").map(source => source.id);
      return ids.length ? uploadContract({}, () => ({}), ids) : undefined;
    },
    executionMode: "parallel",
    replaySafe: true,
    maxResultCharacters: 4_000,
    execute: async (context, value) => {
      const input = value as { sourceId: string };
      const source = (context.grant.uploadedSources ?? []).find((item) => item.id === input.sourceId);
      if (source === undefined) throw forbidden("Source is not authorized for this run");
      if (source.status !== "ready") throw badRequest(`Source is not ready: ${source.status}`);
      if (context.grant.workspaceRoot === undefined) {
        throw badRequest("materialize_source_file requires a Runtime workspaceRoot");
      }
      const row = await repository.requireCurrent(context.grant.actorUserId, source, context.grant.conversationId);
      const original = await fs.readFile(row.storage_path).catch(() => undefined);
      if (original === undefined) throw badRequest("Authorized source original is unavailable for materialization");
      const sha256 = createHash("sha256").update(original).digest("hex");
      if (original.byteLength !== source.byteSize || sha256 !== source.sha256) {
        throw badRequest("Authorized source original failed integrity verification");
      }
      const originalName = basename(source.originalName);
      const path = `inputs/${source.id}/${originalName}`;
      const target = join(context.grant.workspaceRoot, "inputs", source.id, originalName);
      await fs.mkdir(join(context.grant.workspaceRoot, "inputs", source.id), { recursive: true });
      try {
        await fs.writeFile(target, original, { flag: "wx" });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const existing = await fs.readFile(target);
        const existingSha256 = createHash("sha256").update(existing).digest("hex");
        if (existing.byteLength !== source.byteSize || existingSha256 !== source.sha256) {
          throw badRequest("Materialized source destination conflicts with the authorized original");
        }
      }
      return {
        schema: "agentloop.uploadedSourceMaterialization/v1",
        sourceId: source.id,
        originalName: source.originalName,
        path,
        bytes: source.byteSize,
        sha256: source.sha256,
        evidenceReceipt: {
          schema: "agentloop.toolEvidenceReceipt/v1",
          sourceType: "uploaded_source_file",
          receiptId: createHash("sha256").update([source.id, source.sha256, path].join("\n")).digest("hex"),
          sourceRefs: [{
            sourceId: source.id,
            originalName: source.originalName,
            path,
            bytes: source.byteSize,
            sha256: source.sha256,
          }],
          facts: [{
            kind: "uploaded_source_file",
            sourceId: source.id,
            originalName: source.originalName,
            path,
            bytes: source.byteSize,
            sha256: source.sha256,
          }],
          caveats: [],
          evidenceKinds: {
            satisfied: ["source_summary", "source_refs"],
            caveated: [],
            failed: [],
          },
        },
      };
    },
  }];
}

function isStructuredSpreadsheetExtension(extension: string): boolean {
  return extension === ".csv" || extension === ".xlsx" || extension === ".xlsm";
}

function uploadedTableExtractionReceipt(result: {
  readonly sourceId: string;
  readonly originalName: string;
  readonly sourceSha256: string;
  readonly files: readonly {
    readonly path: string;
    readonly sha256: string;
    readonly bytes: number;
    readonly sheets: readonly {
      readonly name: string;
      readonly sourceRange?: string;
      readonly rowCount: number;
      readonly recordCount: number;
      readonly cellCount: number;
      readonly truncated: boolean;
    }[];
    readonly truncated: boolean;
    readonly error?: string;
  }[];
  readonly requested: number;
  readonly returned: number;
  readonly totalRows: number;
  readonly totalRecords: number;
  readonly totalCells: number;
  readonly truncated: boolean;
  readonly sha256: string;
  readonly caveats: readonly string[];
  readonly artifact: {
    readonly schema: string;
    readonly path: string;
    readonly bytes: number;
    readonly sha256: string;
    readonly manifest: TableExtractionArtifactManifest;
    readonly caveats: readonly string[];
  };
}) {
  return {
    schema: "agentloop.toolEvidenceReceipt/v1",
    sourceType: "uploaded_table_extraction",
    receiptId: createHash("sha256").update([result.sourceId, result.sourceSha256, result.sha256].join("\n")).digest("hex"),
    sourceRefs: result.files.map((file) => ({
      sourceId: result.sourceId,
      originalName: result.originalName,
      path: file.path,
      sha256: file.sha256,
      bytes: file.bytes,
      sheets: file.sheets.map((sheet) => ({
        name: sheet.name,
        sourceRange: sheet.sourceRange,
        rowCount: sheet.rowCount,
        recordCount: sheet.recordCount,
        cellCount: sheet.cellCount,
        truncated: sheet.truncated,
      })),
      truncated: file.truncated,
      ...(file.error === undefined ? {} : { error: file.error }),
    })),
    facts: [{
      kind: "structured_table_extraction",
      sourceId: result.sourceId,
      originalName: result.originalName,
      requested: result.requested,
      returned: result.returned,
      totalRows: result.totalRows,
      totalRecords: result.totalRecords,
      totalCells: result.totalCells,
      truncated: result.truncated,
      artifact: {
        schema: result.artifact.schema,
        path: result.artifact.path,
        bytes: result.artifact.bytes,
        sha256: result.artifact.sha256,
        manifest: result.artifact.manifest,
        caveats: result.artifact.caveats,
      },
      extractionSha256: result.sha256,
    }],
    caveats: result.caveats,
    evidenceKinds: {
      satisfied: ["source_summary", "source_read", "source_refs", "schema_summary", "record_counts", "structured_extraction_artifact"],
      caveated: result.caveats.length === 0 ? [] : ["explicit_caveats"],
      failed: [],
    },
  };
}

function selectChunks(
  chunks: Awaited<ReturnType<SourceRepository["chunks"]>>,
  input: { chunkIndex?: number; query?: string; maxChunks: number },
): Awaited<ReturnType<SourceRepository["chunks"]>> {
  const start = input.chunkIndex ?? 0;
  const candidates = chunks.filter(chunk => chunk.chunk_index >= start);
  if (input.query !== undefined) return searchChunks(candidates, input.query);
  return candidates.slice(0, input.maxChunks);
}

function sourceReadCaveats(input: {
  sourceTruncated: boolean;
  selectedCount: number;
  returnedCount: number;
  totalCount: number;
  input: { chunkIndex?: number; query?: string; maxChunks: number };
}): string[] {
  const caveats: string[] = [];
  if (input.returnedCount === 0) {
    caveats.push("No source chunks matched the requested selector.");
  }
  if (input.selectedCount > input.returnedCount) {
    caveats.push(`Only ${input.returnedCount} of ${input.selectedCount} matching source chunks were returned; increase maxChunks or read a later chunkIndex for more content.`);
  }
  if (
    input.input.chunkIndex === undefined
    && input.input.query === undefined
    && input.returnedCount > 0
    && input.returnedCount < input.totalCount
  ) {
    caveats.push(`Only ${input.returnedCount} of ${input.totalCount} source chunks were returned; read additional chunkIndex values for complete content.`);
  }
  if (input.sourceTruncated) {
    caveats.push("The uploaded source extraction was truncated; unavailable content must be explicitly caveated.");
  }
  return caveats;
}

function searchChunks(
  chunks: Awaited<ReturnType<SourceRepository["chunks"]>>,
  query: string,
): Awaited<ReturnType<SourceRepository["chunks"]>> {
  const normalizedQuery = normalizeSourceQuery(query);
  if (normalizedQuery.length === 0) return chunks;
  const exactMatches = chunks.filter((chunk) =>
    normalizeSourceQuery(chunk.content).includes(normalizedQuery)
  );
  if (exactMatches.length > 0) return exactMatches;
  const terms = sourceQueryTerms(normalizedQuery);
  if (terms.length === 0) return [];
  return chunks
    .map((chunk) => ({
      chunk,
      score: sourceQueryScore(normalizeSourceQuery(chunk.content), terms),
    }))
    .filter((match) => match.score > 0)
    .sort((left, right) => right.score - left.score || left.chunk.chunk_index - right.chunk.chunk_index)
    .map((match) => match.chunk);
}

function sourceQueryScore(content: string, terms: readonly string[]): number {
  return terms.reduce((score, term) => score + (content.includes(term) ? 1 : 0), 0);
}

function sourceQueryTerms(query: string): string[] {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const term of query.split(/[\s,，;；、|/\\()[\]{}"'“”‘’<>《》:：.!?！？]+/u)) {
    if (term.length < 2 || seen.has(term)) continue;
    seen.add(term);
    terms.push(term);
  }
  return terms;
}

function normalizeSourceQuery(value: string): string {
  return value.normalize("NFKC").toLowerCase().trim();
}


function optionalSourceQuery(value: unknown, label: string, max: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string" && value.trim().length === 0) return undefined;
  return requireString(value, label, { max });
}

function optionalNonNegativeInteger(value: unknown, label: string, maximum: number): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > maximum) {
    throw badRequest(`${label} must be an integer between 0 and ${maximum}`);
  }
  return value as number;
}

function optionalBoundedInteger(value: unknown, label: string, minimum: number, maximum: number): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Number.isSafeInteger(value) || (value as number) < minimum || (value as number) > maximum) {
    throw badRequest(`${label} must be an integer between ${minimum} and ${maximum}`);
  }
  return value as number;
}
