import { builtinToolCapabilities } from "../planning/capability-catalog.ts";
import { objectJsonSchema as objectSchema } from "../shared/json-schema.ts";
import { delegatedSkillAction, revalidateDelegatedSkillAction } from "./tool-registry.ts";
import { jsonQueryReadState } from "../runtime/json-read-state.ts";
import { jsonSourceRead, projectJsonQueryNavigation, type JsonSourceQuery } from "../runtime/json-read-continuation.ts";
import { createTableTools, tableReadSchema, parseTableRead, readTables } from "./table-tools.ts";
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { markActionFailedBeforeEffect } from "../runtime/action-effect.ts";
import { inputStillGranted, type WorkspaceInput } from "../runtime/workspace-inputs.ts";
import { AppError, badRequest } from "../shared/errors.ts";
import { requireRecord, requireString } from "../shared/validation.ts";
import { buildArtifactReceipt } from "../runtime/artifact-receipt.ts";
import type { RuntimeTool, ToolExecutionContext } from "./tool-registry.ts";
import {
  ARTIFACT_ACCEPTANCE_KINDS,
  ArtifactAcceptanceService,
  isArtifactAcceptanceKind,
  type ArtifactAcceptanceKind,
} from "../acceptance/artifact-acceptance.ts";
import type { ComputerDriver } from "../computer/computer-driver.ts";
import { ComputerExecutor, type CommandRootMount } from "../computer/computer-executor.ts";
import type { PatchFileInput, WriteFileMode } from "../computer/computer-executor.ts";
import { validateSkillInput } from "../skills/skill-input-schema.ts";
import { CONTENT_REFERENCE_WINDOW_CHARACTERS } from "../runtime/content-reference.ts";
import { observationHash } from "../runtime/observation-identity.ts";
import type { ObservationSelection } from "../runtime/observation-identity.ts";

const MAX_COMMAND_ARGUMENTS = 200;
const MAX_COMMAND_ARGUMENT_CHARACTERS = 4_096;
const MAX_COMMAND_ARGUMENTS_TOTAL_CHARACTERS = 65_536;
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
const MIN_COMMAND_TIMEOUT_MS = 100;
const MAX_COMMAND_TIMEOUT_MS = 300_000;
const COMMAND_INPUT_SCHEMA = objectSchema(["command", "args"], {
  command: { type: "string", maxLength: 200, description: "Bare executable name, without a path or shell syntax." },
  args: {
    type: "array",
    maxItems: MAX_COMMAND_ARGUMENTS,
    description: "Separate argv values without shell expansion. For generated programs first use computer_write_file, then pass the saved script as args[0], e.g. @workspace/build.py. Use @workspace/path only as a whole argument. Data files cannot be interpreter entrypoints.",
    items: { type: "string", maxLength: MAX_COMMAND_ARGUMENT_CHARACTERS },
  },
  cwd: { type: "string", description: "Omit for workspace scripts and inline code (default .). Use @skills/name only for scripts shipped in that package. Other working directories must be authorized workspace subdirectories or @visible roots." },
  timeoutMs: { type: "integer", minimum: MIN_COMMAND_TIMEOUT_MS, maximum: MAX_COMMAND_TIMEOUT_MS, description: `Milliseconds; defaults to ${DEFAULT_COMMAND_TIMEOUT_MS}.` },
  computationInputs: {
    type: "array",
    minItems: 1,
    maxItems: 32,
    description: "Exact immutable workspace data dependencies in order; exclude executable source, interpreter entrypoint and package scripts. Stdout must be one agentloop.commandComputation/v1 object with matching inputRefs and nonempty facts. Omit for file generation/modification and external-source actions with their own receipt unless they also consume workspace data.",
    items: objectSchema(["path"], {
      path: { type: "string", maxLength: 4_000 },
    }),
  },
  outputBindings: {
    type: "array",
    maxItems: 64,
    description: "Exact possible final paths bound to existing admitted targets; paths for one target form its complete atomic set. Use [] for support-only work. Stdout cannot create targets.",
    items: objectSchema(["targetId", "path"], {
      targetId: { type: "string", minLength: 1, maxLength: 128 },
      path: { type: "string", maxLength: 4_000 },
    }),
  },
});
const JSON_READ_MAX_BYTES = 8_000_000;
const JSON_READ_MAX_QUERIES = 20;
const JSON_READ_MAX_POINTER_LENGTH = 1_000;
const JSON_READ_MAX_ARRAY_LIMIT = 500;
// Leave room for routing and summaries below the 12k model-value boundary.
const JSON_READ_ARRAY_WINDOW_CHARACTERS = 8_000;
const MAX_WRITE_CONTENT_CHARACTERS = 48_000;

interface FileReadInput {
  path: string;
  originalId?: string;
  kind: "original_text" | "text" | "lines" | "characters" | "json" | "metadata" | "tables";
  tableRead?: ReturnType<typeof parseTableRead>;
  expectedSha256?: string;
  offset?: number;
  limit?: number;
  ranges?: Array<{ offset: number; limit?: number }>;
  characterOffset?: number;
  characterLimit?: number;
  queries?: JsonReadQuery[];
  resumeQueries?: JsonReadQuery[];
}

const JSON_QUERY_SCHEMA = objectSchema(["pointer"], {
  pointer: { type: "string", minLength: 0, maxLength: JSON_READ_MAX_POINTER_LENGTH, pattern: "^(?:/|$)",
    description: "Exact RFC 6901 JSON Pointer. Escape each literal ~ in a key as ~0 and each literal / as ~1 before joining tokens with /. Copy sourcePointer from receipts when available. Empty string selects the root. found=false means this selector did not match; inspect the parent keys before concluding that the requested value is absent." },
  itemOffset: { type: "integer", minimum: 0 }, itemCount: { type: "integer", minimum: 1, maximum: JSON_READ_MAX_ARRAY_LIMIT },
  propertyOffset: { type: "integer", minimum: 0 }, propertyCount: { type: "integer", minimum: 1, maximum: 500 },
  characterOffset: { type: "integer", minimum: 0 }, characterCount: { type: "integer", minimum: 1, maximum: 4096 },
});

const FILE_READ_SCHEMA = objectSchema(["path"], {
  path: { type: "string", minLength: 1, maxLength: 4_000, description: "Relative workspace or authorized @skills/<name> path." },
  expectedSha256: { type: "string", pattern: "^[a-f0-9]{64}$", description: "Pin the exact file version; not a patch revision handle." },
  select: { description: "Omit for text. metadata reads physical bytes/hash without binary decoding; lines use 1-based startLine, characters use 0-based offsets. json without queries profiles structure, with queries selects exact values.", oneOf: [
    objectSchema(["kind", "startLine"], {
      kind: { const: "lines" }, startLine: { type: "integer", minimum: 1 }, lineCount: { type: "integer", minimum: 1, maximum: 2_000 },
    }),
    objectSchema(["kind"], {
      kind: { const: "characters" }, characterOffset: { type: "integer", minimum: 0 },
      characterCount: { type: "integer", minimum: 1, maximum: CONTENT_REFERENCE_WINDOW_CHARACTERS },
    }),
    objectSchema(["kind"], {
      kind: { const: "json" }, queries: { type: "array", minItems: 1, maxItems: JSON_READ_MAX_QUERIES,
        items: { $ref: "#/$defs/jsonReadQuery" } },
      resume: { type: "array", maxItems: 64, items: { $ref: "#/$defs/jsonReadQuery" },
        description: "Copy from nextRead to resume the same pinned file after its current omitted value. Each selector is reauthorized; this is not a grant." },
    }),
    objectSchema(["kind"], { kind: { const: "metadata" } }),
    tableReadSchema,
  ] },
});
FILE_READ_SCHEMA.$defs = { jsonReadQuery: JSON_QUERY_SCHEMA };

function assertReadKeys(record: Record<string, unknown>, keys: readonly string[], label: string): void {
  const extra = Object.keys(record).find(key => !keys.includes(key));
  if (extra !== undefined) throw badRequest(`${label}.${extra} is not allowed; choose one read selector and use its named units`);
}

function parseFileRead(value: unknown): FileReadInput {
  const record = requireRecord(value, "computer_read_file arguments");
  assertReadKeys(record, ["path", "expectedSha256", "select", "offset", "limit", "ranges", "characterOffset", "characterLimit"], "arguments");
  const path = requireString(record.path, "path", { max: 4_000 });
  const expectedSha256 = record.expectedSha256 === undefined ? undefined
    : requireString(record.expectedSha256, "expectedSha256", { pattern: /^[a-f0-9]{64}$/u });
  const base = { path, ...(expectedSha256 === undefined ? {} : { expectedSha256 }) };
  const legacy = ["offset", "limit", "ranges", "characterOffset", "characterLimit"].some(key => record[key] !== undefined);
  if (record.select !== undefined) {
    if (legacy) throw badRequest("select cannot be combined with legacy line or character windows");
    const select = requireRecord(record.select, "select");
    if (select.kind === "tables") return { ...base, kind: "tables", tableRead: parseTableRead({ path, sha256: expectedSha256 }, select) };
    if (select.kind === "metadata") {
      assertReadKeys(select, ["kind"], "select");
      return { ...base, kind: "metadata" };
    }
    if (select.kind === "lines") {
      assertReadKeys(select, ["kind", "startLine", "lineCount"], "select");
      return { ...base, kind: "lines", offset: requireBoundedInteger(select.startLine, "select.startLine", 1, Number.MAX_SAFE_INTEGER),
        limit: requireBoundedInteger(select.lineCount ?? 200, "select.lineCount", 1, 2_000) };
    }
    if (select.kind === "characters") {
      assertReadKeys(select, ["kind", "characterOffset", "characterCount"], "select");
      return { ...base, kind: "characters", characterOffset: requireBoundedInteger(select.characterOffset ?? 0, "select.characterOffset", 0, Number.MAX_SAFE_INTEGER),
        characterLimit: requireBoundedInteger(select.characterCount ?? CONTENT_REFERENCE_WINDOW_CHARACTERS, "select.characterCount", 1, CONTENT_REFERENCE_WINDOW_CHARACTERS) };
    }
    if (select.kind === "json") {
      assertReadKeys(select, ["kind", "queries", "resume"], "select");
      const raw = select.queries;
      if (raw !== undefined && (!Array.isArray(raw) || raw.length < 1 || raw.length > JSON_READ_MAX_QUERIES)) throw badRequest("select.queries must have 1 to 20 queries");
      const queries = raw === undefined ? undefined : (raw as unknown[]).map((entry, index) => {
        const query = requireRecord(entry, `select.queries[${index}]`);
        return publicJsonQuery(query, `select.queries[${index}]`);
      });
      if (select.resume !== undefined && (!Array.isArray(select.resume) || select.resume.length > 64)) throw badRequest("select.resume must contain at most 64 selectors");
      const resume = (select.resume as unknown[] | undefined)?.map((value, index) => publicJsonQuery(requireRecord(value, `select.resume[${index}]`), `select.resume[${index}]`));
      return { ...base, kind: "json", queries: parseJsonReadQueries(queries),
        resumeQueries: resume?.length ? parseJsonReadQueries(resume, 64) : undefined };
    }
    throw badRequest("select.kind must be metadata, lines, characters, json or tables");
  }
  // Historical calls remain executable; only the canonical select schema is advertised.
  if (record.characterOffset !== undefined || record.characterLimit !== undefined) {
    if (record.ranges !== undefined || record.offset !== undefined || record.limit !== undefined) throw badRequest("character windows cannot be combined with line windows");
    return { ...base, kind: "characters", characterOffset: requireBoundedInteger(record.characterOffset ?? 0, "characterOffset", 0, Number.MAX_SAFE_INTEGER),
      characterLimit: requireBoundedInteger(record.characterLimit ?? CONTENT_REFERENCE_WINDOW_CHARACTERS, "characterLimit", 1, CONTENT_REFERENCE_WINDOW_CHARACTERS) };
  }
  if (record.ranges !== undefined && (record.offset !== undefined || record.limit !== undefined)) throw badRequest("ranges cannot be combined with offset or limit");
  return { ...base, kind: legacy ? "lines" : "text", offset: optionalPositiveInteger(record.offset, "offset"),
    limit: optionalPositiveInteger(record.limit, "limit"), ranges: parseReadRanges(record.ranges) };
}

function fileReadAssessment(value: unknown): import("../runtime/result-assessment.ts").ResultAssessmentDefinition | undefined {
  const record = value as Record<string, unknown>;
  if (record.schema !== "agentloop.jsonRead/v1" || !Array.isArray(record.queries) || !record.queries.length) return undefined;
  return { kind: "result", selections: [
    { role: "scope", pointer: "/path" }, { role: "scope", pointer: "/sha256" },
    // The selector and continuation describe the actual provided data range.
    { role: "value", pointer: "/queries" }, { role: "caveats", pointer: "/caveats" },
  ] };
}

function fileReadCall(path: string, expectedSha256: string, select: Record<string, unknown>) {
  return { name: "computer_read_file", arguments: { path, expectedSha256, select } };
}

function publicJsonQuery(query: Record<string, unknown>, label: string) {
  assertReadKeys(query, ["pointer", "itemOffset", "itemCount", "propertyOffset", "propertyCount", "characterOffset", "characterCount"], label);
  return { pointer: query.pointer, offset: query.itemOffset, limit: query.itemCount,
    propertyOffset: query.propertyOffset, propertyCount: query.propertyCount,
    characterOffset: query.characterOffset, characterCount: query.characterCount };
}

function sourceSelector(query: JsonReadQuery): JsonSourceQuery {
  return { pointer: query.pointer, ...(query.offset === undefined ? {} : { itemOffset: query.offset }),
    ...(query.limit === undefined ? {} : { itemCount: query.limit }),
    ...(query.propertyOffset === undefined ? {} : { propertyOffset: query.propertyOffset }),
    ...(query.propertyCount === undefined ? {} : { propertyCount: query.propertyCount }),
    ...(query.characterOffset === undefined ? {} : { characterOffset: query.characterOffset }),
    ...(query.characterCount === undefined ? {} : { characterCount: query.characterCount }) };
}

async function readJsonFile(executor: ComputerExecutor, input: FileReadInput, admission?: ToolExecutionContext["readAdmission"]) {
  const file = await executor.readFile(input.path, JSON_READ_MAX_BYTES);
  if (input.expectedSha256 !== undefined && input.expectedSha256 !== file.sha256) throw badRequest("File version changed; read the file again before continuing");
  if (file.contentEncoding === "binary") return { ...file, path: file.resolvedPath ?? input.path, schema: "agentloop.fileObservation/v1", nextRead: null };
  if (file.truncated) throw badRequest(`JSON file exceeds the ${JSON_READ_MAX_BYTES} byte structured read limit`);
  const sha256 = file.sha256;
  if (input.expectedSha256 !== undefined && input.expectedSha256 !== sha256) throw badRequest("File version changed; read the file again before continuing");
  let document: unknown;
  try { document = JSON.parse(file.content); } catch { throw badRequest("path must identify a valid JSON file"); }
  const path = file.resolvedPath ?? input.path;
  const caveats: string[] = [];
  const queries = (input.queries ?? []).map((query, index) => {
    const result = readJsonPointer(document, query, caveats, index);
    const resume = (input.resumeQueries ?? []).map(sourceSelector);
    const next = typeof result.nextOffset === "number" ? { ...sourceSelector(query),
      ...(result.selectionKind === "properties" ? { propertyOffset: result.nextOffset, propertyCount: query.propertyCount ?? 16 }
        : { itemOffset: result.nextOffset, itemCount: query.limit ?? 50 }) }
      : typeof result.nextCharacterOffset === "number" ? { ...sourceSelector(query), characterOffset: result.nextCharacterOffset, characterCount: query.characterCount ?? 4096 } : undefined;
    return { ...result, readState: jsonQueryReadState(result), ...(resume.length ? { resumeQueries: resume } : {}),
      ...(next || resume.length || result.nextOffset !== undefined || result.nextCharacterOffset !== undefined ? {
        nextRead: next ? jsonSourceRead(path, sha256, next, resume)
          : resume.length ? jsonSourceRead(path, sha256, resume[0]!, resume.slice(1)) : null,
      } : {}) };
  });
  const result = { schema: "agentloop.jsonRead/v1", path, ...(file.requestedPath === undefined ? {} : { requestedPath: file.requestedPath }),
    ...(file.revisionId === undefined ? {} : { revisionId: file.revisionId }), bytes: file.bytes, sha256, root: summarizeJsonValue(document), queries, caveats };
  if (!admission) return result;
  // Source bytes stay in the pinned file. Admission chooses complete records
  // before publication, so coverage/continuations describe what was read.
  const allowed = admission.fits ? undefined : admission.take(JSON.stringify(result).length);
  const fits = (value: unknown) => admission.fits ? admission.fits(JSON.stringify(value)) : JSON.stringify(value).length <= allowed!;
  const commit = (value: unknown) => { if (admission.commit && !admission.commit(JSON.stringify(value))) throw badRequest("Context read capacity changed during admission", { reason: "read_capacity_insufficient" }); };
  if (fits(result)) { commit(result); return result; }
  let bounded: any = { ...result, queries: [...queries] };
  for (let index = queries.length - 1; index >= 0 && !fits(bounded); index--) {
    const original: any = queries[index];
    if (!Object.hasOwn(original, "value")) continue;
    if (Array.isArray(original.value)) {
      const value = [...original.value];
      while (value.length && !fits(bounded)) {
        value.pop();
        const nextOffset = (original.offset ?? 0) + value.length;
        bounded.queries[index] = { ...original, value: [...value], returned: value.length, complete: false,
          nextOffset, sourceRange: `${original.sourcePointer || "/"}[${original.offset ?? 0}:${nextOffset}]`,
          nextRead: jsonSourceRead(path, sha256, { pointer: original.sourcePointer, itemOffset: nextOffset, itemCount: original.limit ?? 50 }),
          readState: jsonQueryReadState({ ...original, value, returned: value.length, complete: false, nextOffset }) };
      }
    }
    if (!fits(bounded) || Array.isArray(original.value) && original.value.length > 0 && bounded.queries[index].value?.length === 0) {
      const navigation: Record<string, any> = projectJsonQueryNavigation(result, original, true);
      bounded.queries[index] = { ...navigation, readState: jsonQueryReadState({ ...navigation, valueOmitted: true }) };
    }
  }
  if (!fits(bounded)) throw badRequest("Context read capacity cannot contain the minimum JSON receipt; batch selectors or increase the model window", {
    reason: "read_capacity_insufficient", allowedCharacters: allowed, requiredReceiptCharacters: JSON.stringify(bounded).length,
    path, sha256, sourcePreserved: true });
  commit(bounded);
  return bounded;
}

export const DANGEROUS_COMPUTER_TOOL_NAMES = new Set([
  "convert_artifact",
  "computer_patch_file",
  "computer_write_file",
  "computer_run_command",
  "computer_click",
  "computer_type_text",
  "computer_press_key",
  "computer_navigate",
]);

export function createComputerTools(
  executor: ComputerExecutor,
  driver?: ComputerDriver,
  acceptanceService = new ArtifactAcceptanceService(),
): RuntimeTool<unknown>[] {
  // Keep preflight provenance out of serializable tool arguments. Policies
  // still inspect the actual write content and destination.
  const draftWrites = new WeakMap<object, ToolExecutionContext["grant"]>();
  const tools: RuntimeTool<unknown>[] = [
    {
      scopeRole: "base",
      capabilities: builtinToolCapabilities("workspace_file_read"),
      builtin: true, name: "computer_list_directory",
      effect: "read",
      description: "List entries under the configured workspace root or an authorized read-only @skills/<skill-name> root. path must be relative to an authorized root; absolute paths are rejected.",
      inputSchema: objectSchema(["path"], { path: { type: "string" },
        cursor: { type: "string", description: "Copy nextCursor for the same directory. A null nextCursor ends the listing." } }),
      executionMode: "parallel",
      replaySafe: true,
      parse: value => ({ path: rootPathString(value, "path", 4_000),
        cursor: requireRecord(value).cursor === undefined ? undefined : fieldString(value, "cursor", 256) }),
      execute: async (context, value) => {
        const { path, cursor } = value as { path: string; cursor?: string };
        return executorForContext(executor, context).directoryPage(path, cursor);
      },
    },
    {
      scopeRole: "base",
      capabilities: builtinToolCapabilities("workspace_file_read", "workspace_structured_artifact_read"),
      name: "computer_read_file",
      workspaceOutput: "table_inspection",
      effect: "read",
      // A verified 12000-character window can expand sixfold in JSON escaping.
      // Keep serialization from corrupting a window already bounded by the reader.
      maxResultCharacters: CONTENT_REFERENCE_WINDOW_CHARACTERS * 6 + 32_000,
      description: "Read exact workspace or authorized Skill file windows with version pinning. Use read_result for committed evidence; uploads and visible directories have separate readers. Copy nextRead for omitted values and continuation; preserve revisionId for patches." ,
      inputSchema: FILE_READ_SCHEMA,
      bindInputs(_inputs, grant) {
        const files = grant.selectedFiles ?? [];
        const continuations = files.filter(file => file.continueText);
        if (!files.length) return { inputSchema: FILE_READ_SCHEMA, parse: parseFileRead };
        const { $defs, ...readFile } = FILE_READ_SCHEMA;
        return { inputSchema: !continuations.length ? FILE_READ_SCHEMA : { $defs, oneOf: [readFile,
          objectSchema(["originalTextOffset", ...(continuations.length > 1 ? ["originalId"] : [])], {
            ...(continuations.length > 1 && { originalId: { type: "string", enum: continuations.map(file => file.id) } }),
            originalTextOffset: { type: "integer", minimum: 0, description: "Continue the selected original body at a UTF-16 offset from nextRead." },
            characterCount: { type: "integer", minimum: 1, maximum: CONTENT_REFERENCE_WINDOW_CHARACTERS },
          })] }, parse(value) {
          const args = requireRecord(value);
          if (!Object.hasOwn(args, "originalTextOffset")) {
            const input = parseFileRead(value);
            const matching = files.filter(file => file.path === input.path && (!input.expectedSha256 || input.expectedSha256 === file.sha256));
            if (!files.some(file => file.path === input.path)) return input;
            if (matching.length !== 1) throw badRequest("Conflicting file version or ambiguous selected path");
            const [source] = matching;
            if (input.expectedSha256 && input.expectedSha256 !== source.sha256) throw badRequest("Conflicting file version");
            return parseFileRead({ ...args, expectedSha256: source.sha256 });
          }
          const source = continuations.length === 1 ? continuations[0] : continuations.find(file => file.id === args.originalId);
          if (!source) throw badRequest("No continuation for this selection");
          assertReadKeys(args, ["originalTextOffset", "characterCount", ...(continuations.length > 1 ? ["originalId"] : [])], "arguments");
          return { originalId: source.id, path: source.path, expectedSha256: source.sha256, kind: "original_text",
            characterOffset: requireBoundedInteger(args.originalTextOffset, "originalTextOffset", 0, Number.MAX_SAFE_INTEGER),
            characterLimit: requireBoundedInteger(args.characterCount ?? CONTENT_REFERENCE_WINDOW_CHARACTERS, "characterCount", 1, CONTENT_REFERENCE_WINDOW_CHARACTERS) };
        } };
      },
      executionMode: "parallel",
      replaySafe: true,
      parse: parseFileRead,
      assessmentResult: fileReadAssessment,
      observation: {
        capture: async (context, value) => {
          const input = value as FileReadInput;
          if (input.kind === "original_text") return { capability: "agentloop.file.read", recipeVersion: "original-text/v1",
            implementationVersion: "original-text/v1", arguments: input, dependencies: [],
            sourceScope: { actor: context.grant.actorUserId, runId: context.grant.runId, stepId: context.grant.stepId, file: context.grant.selectedFiles?.find(file => file.id === input.originalId) } };
          return { capability: "agentloop.file.read", recipeVersion: "file-read/v1", implementationVersion: "file-read/v3",
            arguments: input, dependencies: await executorForContext(executor, context).captureInputDependencies([input.path]),
            sourceScope: { kind: "authorized_file", authorization: observationHash({
              planId: context.grant.planId, stepId: context.grant.stepId, workspaceRoot: context.grant.workspaceRoot,
              visibleDirectories: context.grant.visibleDirectories, uploadedSources: context.grant.uploadedSources,
              skillExecutionRoots: context.grant.skillExecutionRoots,
            }) } };
        },
        selections: (_input, result) => {
          const record = result as Record<string, unknown>;
          // This reader owns its protocol: operation/revision/receipt IDs stay
          // in the saved Result, outside observation equivalence.
          const keys = ["tables", "tableCount", "coverage", "queries", "content", "root", "sheets", "bytes", "decoding", "truncated", "totalLines", "offset", "returnedLines", "characterOffset", "returnedCharacters", "nextOffset", "nextCharacterOffset"];
          return keys.filter(key => record[key] !== undefined).map(key => ({ pointer: `/${key}`,
            role: ["truncated", "nextOffset", "nextCharacterOffset", "totalLines"].includes(key) ? "completeness" : "value" } as ObservationSelection));
        },
      },
      execute: async (context, value) => {
        const input = value as FileReadInput;
        const scoped = executorForContext(executor, context);
        if (input.kind === "original_text") {
          const source = context.grant.selectedFiles?.find(file => file.id === input.originalId);
          if (!source?.continueText || source.path !== input.path || source.sha256 !== input.expectedSha256 || !context.readOriginalText)
            throw badRequest("Original source has changed or is unavailable");
          const page = await context.readOriginalText(input.characterOffset!, input.characterLimit!, source.id);
          if (page.path !== source.path || page.sha256 !== source.sha256) throw badRequest("Original version changed");
          const budget = context.readAdmission;
          if (budget && !(budget.commit ? budget.commit(JSON.stringify(page)) : budget.take(page.content.length) >= page.content.length))
            throw badRequest("Reduce characterCount to fit the read budget", { reason: "read_capacity_insufficient" });
          return page;
        }
        if (input.kind === "tables") {
          const result = await readTables(scoped, input.tableRead!);
          const receipt = JSON.stringify(result);
          const budget = context.readAdmission;
          if (budget && (budget.fits && !budget.fits(receipt) || budget.commit && !budget.commit(receipt)
            || !budget.commit && budget.take(receipt.length) < receipt.length))
            throw badRequest("Table window exceeds read capacity. Reduce tableCount or sampleRecords", { reason: "read_capacity_insufficient" });
          return result;
        }
        if (input.kind === "json") return readJsonFile(scoped, input, context.readAdmission);
        if (input.kind === "metadata") {
          const result = await scoped.inspectFile(input.path);
          if (input.expectedSha256 !== undefined && result.sha256 !== input.expectedSha256) throw badRequest("File version changed; read the file again before continuing");
          return { schema: "agentloop.fileObservation/v1", ...result, nextRead: null };
        }
        const characterLimit = (input.kind === "characters" || input.kind === "text") && !context.readAdmission?.fits
          ? context.readAdmission?.take(input.characterLimit ?? CONTENT_REFERENCE_WINDOW_CHARACTERS) : undefined;
        if (characterLimit !== undefined && characterLimit < 1) throw badRequest("Context read capacity exhausted; batch reads or increase the model window", { reason: "read_capacity_insufficient" });
        const result = input.kind === "characters" || characterLimit !== undefined
          ? await scoped.readContentReference(input.path, input.characterOffset ?? 0, characterLimit ?? input.characterLimit!)
          : await scoped.readFile(input.path, undefined, { offset: input.offset, limit: input.limit, ranges: input.ranges });
        const sha256 = result.sha256;
        if (input.expectedSha256 !== undefined && input.expectedSha256 !== sha256) throw badRequest("File version changed; read the file again before continuing");
        const path = "path" in result ? result.path : result.resolvedPath ?? input.path;
        const nextOffset = "nextCharacterOffset" in result ? result.nextCharacterOffset : result.nextOffset;
        let receipt: Record<string, any> = { ...result, path, sha256, nextRead: typeof nextOffset === "number" ? fileReadCall(path, sha256,
          input.kind === "characters" || characterLimit !== undefined
            ? { kind: "characters", characterOffset: nextOffset, characterCount: characterLimit ?? input.characterLimit }
            : { kind: "lines", startLine: nextOffset, lineCount: input.limit ?? 200 }) : null };
        if (context.readAdmission?.fits && context.readAdmission.commit) {
          const admission = context.readAdmission;
          // Lines retain their requested units. A necessary oversized line
          // batch gets an explicit capacity path, never a changed selector.
          if (!admission.fits!(JSON.stringify(receipt)) && input.kind === "lines") throw badRequest("Selected line ranges exceed context read capacity; choose smaller ranges", {
            reason: "read_capacity_insufficient", path, sha256, sourcePreserved: true });
          if (!admission.fits!(JSON.stringify(receipt))) {
            let count = Math.min(input.characterLimit ?? CONTENT_REFERENCE_WINDOW_CHARACTERS, CONTENT_REFERENCE_WINDOW_CHARACTERS);
            do {
              count = Math.floor(count / 2);
              if (count < 1) throw badRequest("Minimum file receipt exceeds context capacity", { reason: "read_capacity_insufficient", path, sha256, sourcePreserved: true });
              const bounded = await scoped.readContentReference(input.path, input.characterOffset ?? 0, count);
              if (bounded.sha256 !== sha256) throw badRequest("File version changed during capacity admission");
              receipt = { ...bounded, path, sha256, nextRead: bounded.nextCharacterOffset === undefined ? null : fileReadCall(path, sha256,
                { kind: "characters", characterOffset: bounded.nextCharacterOffset, characterCount: count }) };
            } while (!admission.fits!(JSON.stringify(receipt)));
          }
          if (!admission.commit!(JSON.stringify(receipt))) throw badRequest("File read capacity changed during admission", { reason: "read_capacity_insufficient" });
        } else if (context.readAdmission && input.kind === "lines") {
          const size = JSON.stringify(receipt).length;
          const allowed = context.readAdmission.take(size);
          if (size > allowed) throw badRequest("Selected line ranges exceed context read capacity; use smaller line ranges or a character window", {
            reason: "read_capacity_insufficient", path, sha256, requiredCharacters: size, allowedCharacters: allowed,
            sourcePreserved: true, selection: { offset: input.offset, limit: input.limit, ranges: input.ranges } });
        }
        return receipt;
      },
    },
    {
      scopeRole: "base",
      capabilities: builtinToolCapabilities("workspace_file_read"),
      builtin: true, name: "computer_find_files",
      effect: "read",
      description: "Find workspace or authorized read-only Skill files by glob before reading them. Enforces root containment and skips .git and node_modules.",
      inputSchema: objectSchema(["pattern"], {
        pattern: { type: "string", description: "Glob supporting *, ** and ?." },
        path: { type: "string", description: "Authorized-root-relative directory; omitted or empty means ." },
        limit: { type: "integer", minimum: 1, maximum: 10_000, description: "Maximum returned matches; defaults to 1000." },
      }),
      executionMode: "parallel",
      replaySafe: true,
      parse: (value) => {
        const record = requireRecord(value, "computer_find_files arguments");
        return {
          path: record.path === undefined || record.path === "" ? "." : requireString(record.path, "path", { max: 4_000 }),
          pattern: requireString(record.pattern, "pattern", { max: 1_000 }),
          limit: optionalPositiveInteger(record.limit, "limit"),
        };
      },
      execute: async (context, value) => {
        const input = value as { path: string; pattern: string; limit?: number };
        return executorForContext(executor, context).findFiles(input.path, input.pattern, { limit: input.limit });
      },
    },
    {
      capabilities: builtinToolCapabilities("artifact_acceptance"),
      builtin: true, name: "verify_artifact_acceptance",
      artifactVerification: acceptanceService.capabilities(),
      effect: "read",
      description: [
        "Produce one aggregate artifact acceptance evidence object for a current file under the workspace root.",
        "This unified evidence entrypoint records artifact_path, artifact_non_empty, artifact_integrity, byte readability and current SHA-256 for existing delivery/version bindings.",
        "artifactKind and profileId are routing labels, not proof of format. Runtime does not parse artifact structure, render documents, test navigation, or attest professional quality. Skills own those checks.",
        "Only actual checks establish evidence. Requested checks without a registered implementation are recorded as skipped_unavailable, never passed. The legacy acceptance verdict describes the scope of recorded checks, not whether the user's task is fulfilled.",
      ].join(" "),
      inputSchema: objectSchema(["artifactPath"], {
        artifactPath: { type: "string" },
        artifactKind: artifactKindSchema(),
        profileId: artifactKindSchema(),
        checks: {
          type: "array",
          maxItems: MAX_ACCEPTANCE_CHECKS,
          items: { type: "string", maxLength: MAX_ACCEPTANCE_CHECK_CHARACTERS },
        },
      }),
      executionMode: "parallel",
      replaySafe: true,
      parse: (value) => {
        const record = requireRecord(value, "verify_artifact_acceptance arguments");
        return {
          artifactPath: requireString(record.artifactPath, "artifactPath", { max: 4_000 }),
          artifactKind: optionalArtifactKind(record.artifactKind, "artifactKind"),
          profileId: optionalArtifactKind(record.profileId, "profileId"),
          checks: parseOptionalStringArray(record.checks, "checks", MAX_ACCEPTANCE_CHECKS, MAX_ACCEPTANCE_CHECK_CHARACTERS),
        };
      },
      execute: async (context, value) => {
        const input = value as {
          artifactPath: string;
          artifactKind?: ArtifactAcceptanceKind;
          profileId?: ArtifactAcceptanceKind;
          checks?: readonly string[];
        };
        const contract = context.grant.evaluationContract;
        const scopedExecutor = executorForContext(executor, context);
        const inspected = contract === undefined ? undefined : await scopedExecutor.inspectFile(input.artifactPath);
        const boundTargetIds = new Set((context.artifactBindings ?? [])
          .filter(binding => binding.path === inspected?.path && binding.sha256 === inspected.sha256)
          .flatMap(binding => [binding.targetId, binding.deliveryTargetId]));
        const requirements = contract?.requirements.filter(requirement => {
          const target = contract.targets.find(target => target.id === requirement.targetId);
          return target !== undefined && (boundTargetIds.has(target.id) || boundTargetIds.has(target.deliveryTargetId ?? target.id));
        }) ?? [];
        const result = await acceptanceService.verify(scopedExecutor, { ...input,
          checks: [...new Set([...(input.checks ?? []), ...requirements.flatMap(requirement => requirement.checks)])],
        }, { signal: context.signal, ...(contract === undefined ? {} : {
          requireDeclaredCapabilities: true,
          ...(requirements.length === 0 ? {} : {
            requiredChecks: [...new Set(requirements.filter(requirement => requirement.criterion.blocking !== false
              && (requirement.method !== "model_judged" || requirement.criterion.checksRequired === true)).flatMap(requirement => requirement.checks))],
          }),
        }) });
        return { ...result, ...(contract === undefined ? {} : { evaluationContractDigest: contract.digest }) };
      },
    },
    {
      scopeRole: "base",
      capabilities: builtinToolCapabilities("workspace_file_read"),
      builtin: true, name: "computer_search_text",
      effect: "read",
      description: "Pure-text search in workspace or authorized read-only Skill files. For structured JSON use computer_read_file; for committed Runtime evidence use read_result.",
      inputSchema: objectSchema(["path", "query"], {
        path: { type: "string", description: "Path relative to an authorized workspace or Skill root." },
        query: { type: "string", description: "Literal text; not a regular expression." },
        maxMatches: { type: "integer", minimum: 1, maximum: 200 },
        contextBefore: { type: "integer", minimum: 0, maximum: 20, description: "Context lines before each match." },
        contextAfter: { type: "integer", minimum: 0, maximum: 20, description: "Context lines after each match." },
      }),
      executionMode: "parallel",
      replaySafe: true,
      parse: (value) => {
        const record = requireRecord(value, "computer_search_text arguments");
        return {
          path: rootPathString(record, "path", 4_000),
          query: requireString(record.query, "query", { max: 2_000 }),
          maxMatches: optionalBoundedInteger(record.maxMatches, "maxMatches", 1, 200),
          contextBefore: optionalBoundedInteger(record.contextBefore, "contextBefore", 0, 20),
          contextAfter: optionalBoundedInteger(record.contextAfter, "contextAfter", 0, 20),
        };
      },
      execute: async (_context, value) => {
        const input = value as { path: string; query: string; maxMatches?: number; contextBefore?: number; contextAfter?: number };
        return executorForContext(executor, _context).searchText(input.path, input.query, {
          maxMatches: input.maxMatches,
          contextBefore: input.contextBefore,
          contextAfter: input.contextAfter,
        });
      },
    },
    ...createTableTools(executor, executorForContext),
    {
      scopeRole: "base",
      capabilities: builtinToolCapabilities("workspace_artifact_write"),
      builtin: true, name: "computer_write_file",
      productionTargets: fileProductionTargets,
      workspaceOutput: "workspace_write",
      createsArtifactsFromContent: true,
      effect: "write",
      boundedContent: {
        field: "content", targetField: "path",
      },
      description: "Write UTF-8 workspace files, including generated script source. Wait for a committed write before executing a script by path." ,
      inputSchema: objectSchema(["path", "mode", "content"], {
        path: { type: "string" },
        mode: { type: "string", enum: ["create", "overwrite", "append"], description: "create requires a new path; overwrite replaces the whole file; append requires an existing file and adds the exact tail with no separator or newline. After a successful chunk, append only new content; never repeat committed bytes." },
        content: { type: "string", maxLength: MAX_WRITE_CONTENT_CHARACTERS, description: "UTF-8 text within the current output budget including JSON escaping. Split large content after each successful receipt; chunks form one file and may have incomplete syntax. Never repeat committed chunks." },
        deliveryTargetId: { type: "string", minLength: 1, maxLength: 128, description: "Existing admitted final target; omit for support files." },
      }),
      bindInputs(_inputs, grant, draft) {
        const ordinary = { inputSchema: this.inputSchema, parse: this.parse };
        if (!draft || draft.name !== "computer_run_command") return ordinary;
        const source = rejectedProgram(executor, draft.arguments);
        if (!source) return ordinary;
        // Only the explicit reference can select these bytes. Keep the rejected
        // command invalid and never infer a write path or execute the source.
        const properties = this.inputSchema.properties as Record<string, unknown>;
        const reference = objectSchema(["fromRejectedCall"], {
          fromRejectedCall: { type: "string", enum: [draft.id], description: "Reuse the complete unexecuted program from this rejected command. Set mode=create, omit deliveryTargetId. Execution is separate." },
        });
        return { inputSchema: { ...this.inputSchema, properties: { ...properties,
          content: { anyOf: [properties.content, reference] } } }, parse(value) {
          const record = requireRecord(value);
          if (typeof record.content !== "object" || record.content === null) return ordinary.parse(value);
          validateSkillInput(record.content, reference, "/content");
          if (record.mode !== "create" || record.deliveryTargetId !== undefined) {
            throw badRequest("A rejected program can only create a new support file. Use mode=create and omit deliveryTargetId.");
          }
          const parsed = ordinary.parse({ ...record, content: source }) as object;
          draftWrites.set(parsed, grant);
          return parsed;
        } };
      },
      executionMode: "exclusive",
      replaySafe: false,
      preflight: async (context, value) => {
        const input = value as { path: string; content: string; mode: WriteFileMode };
        if (draftWrites.has(input) && draftWrites.get(input) !== context.grant) throw badRequest("The rejected program belongs to another grant");
        const scoped = executorForContext(executor, context);
        if (input.mode === "append") await scoped.inspectFile(input.path);
        await scoped.prepareWritableFile(input.path, input.mode === "append" ? "overwrite" : input.mode);
      },
      parse: (value) => {
        const record = requireRecord(value, "computer_write_file arguments");
        if (record.overwrite !== undefined && typeof record.overwrite !== "boolean") {
          throw badRequest("overwrite must be boolean");
        }
        const mode = parseWriteFileMode(record.mode, record.overwrite);
        if (typeof record.content !== "string") {
          if (typeof record.schema === "string" && record.schema.startsWith("agentloop.contextArtifact")) {
            throw badRequest(
              "content must be a string; received a read-only artifact evidence projection, not executable write_file arguments",
            );
          }
          throw badRequest("content must be a string");
        }
        if (record.content.length > MAX_WRITE_CONTENT_CHARACTERS) {
          throw badRequest(`content must contain at most ${MAX_WRITE_CONTENT_CHARACTERS} characters; use mode=append for subsequent chunks`);
        }
        return {
          path: requireString(record.path, "path", { max: 4_000 }),
          content: record.content,
          mode,
          ...(record.deliveryTargetId === undefined ? {} : { deliveryTargetId: requireString(record.deliveryTargetId, "deliveryTargetId", { max: 128 }) }),
        };
      },
      execute: async (_context, value) => {
        const input = value as { path: string; content: string; mode: WriteFileMode; deliveryTargetId?: string };
        const receipt = await executorForContext(executor, _context).writeFile(input.path, input.content, input.mode);
        return {
          ...receipt,
          ...(input.deliveryTargetId === undefined ? {} : { deliveryTargetId: input.deliveryTargetId }),
          artifactReceipt: buildArtifactReceipt("computer_write_file", receipt, {
            writeMode: receipt.mode,
            writtenBytes: receipt.writtenBytes,
          }),
        };
      },
    },
    {
      scopeRole: "base",
      capabilities: builtinToolCapabilities("workspace_artifact_write"),
      builtin: true, name: "computer_patch_file",
      productionTargets: fileProductionTargets,
      workspaceOutput: "workspace_write",
      effect: "write",
      description: "Repair an existing workspace text file atomically with exact revision-bound line hunks. Validation failure leaves the file unchanged. Successful patches return the next revisionId; delivery registration is separate." ,
      inputSchema: objectSchema(["path", "hunks", "baseRevisionId"], {
        path: { type: "string" },
        hunks: {
          type: "array",
          minItems: 1,
          maxItems: 64,
          description: "At most 50000 total expected/replacement characters. Ordered nonoverlapping hunks reference the same pinned revision. Lines preserve exact bytes and contain no newline characters. After failure, review returned patchRecovery before forming new hunks; never swap only the revision handle.",
          items: {
            // Complete branches survive SDK JSON-Schema -> Zod -> provider conversion.
            oneOf: (["startLine", "match"] as const).map(locator => ({
              type: "object", additionalProperties: false,
              required: [locator, "expectedLines", "replacementLines"],
              properties: {
                ...(locator === "startLine"
                  ? { startLine: { type: "integer", minimum: 1, description: "1-based line in the pinned revision; omit match." } }
                  : { match: { type: "string", enum: ["unique"], description: "Find a non-empty expectedLines block occurring exactly once; omit startLine." } }),
                expectedLines: { type: "array", maxItems: 2_000, ...(locator === "match" ? { minItems: 1 } : {}), items: { type: "string", maxLength: 50_000 } },
                replacementLines: { type: "array", maxItems: 2_000, items: { type: "string", maxLength: 50_000 } },
              },
            })),
          },
        },
        baseRevisionId: { type: "string", pattern: "^rev_[a-f0-9]{32}$", description: "Opaque revisionId from reading/writing this exact workspace file in the current Run, never sha256. After stale revision, inspect current content and form new hunks." },
        deliveryTargetId: { type: "string", minLength: 1, maxLength: 128, description: "Existing admitted final target; omit for support files." },
      }),
      executionMode: "exclusive",
      replaySafe: false,
      parse: (value) => {
        const record = requireRecord(value, "computer_patch_file arguments");
        if (record.expectedSha256 !== undefined) {
          throw badRequest("expectedSha256 is not accepted for patches; use the opaque baseRevisionId returned by the server");
        }
        if (record.startLine !== undefined || record.endLine !== undefined || record.replacementLines !== undefined) {
          throw badRequest("root-level startLine, endLine, and replacementLines are not accepted; use explicit hunks with expectedLines");
        }
        return {
          path: requireString(record.path, "path", { max: 4_000 }),
          hunks: requirePatchHunks(record.hunks),
          baseRevisionId: requireString(record.baseRevisionId, "baseRevisionId", { min: 36, max: 36, pattern: /^rev_[a-f0-9]{32}$/u }),
          ...(record.deliveryTargetId === undefined ? {} : { deliveryTargetId: requireString(record.deliveryTargetId, "deliveryTargetId", { max: 128 }) }),
        };
      },
      execute: async (_context, value) => {
        const input = value as PatchFileInput & { deliveryTargetId?: string };
        const receipt = await executorForContext(executor, _context).patchFile(input);
        return {
          ...receipt,
          ...(input.deliveryTargetId === undefined ? {} : { deliveryTargetId: input.deliveryTargetId }),
          artifactReceipt: buildArtifactReceipt("computer_patch_file", {
            path: receipt.path,
            bytes: receipt.after.bytes,
            sha256: receipt.after.sha256,
            characters: receipt.after.characters,
            totalLines: receipt.after.totalLines,
            inspection: receipt.inspection,
          }, {
            writeMode: "patch",
            writtenBytes: input.hunks.reduce(
              (total, hunk) => total + Buffer.byteLength(hunk.replacementLines.join("\n")),
              0,
            ),
            replacementCount: receipt.replacements,
            beforeSha256: receipt.before.sha256,
            afterSha256: receipt.after.sha256,
          }),
        };
      },
    },
    {
      scopeRole: "base",
      capabilities: builtinToolCapabilities("workspace_command_computation", "skill_local_script_execution", "workspace_artifact_write"),
      builtin: true, name: "computer_run_command",
      productionTargets: value => (value as { outputBindings?: { targetId: string }[] }).outputBindings?.map(entry => entry.targetId) ?? [],
      createsArtifactsFromContent: true,
      effect: "write",
      description: "Run an executable without a shell in the authorized standard executor. Inspect exitCode and fileChanges; recover omitted stdout/stderr from its committed Result instead of replaying an action. Unknown effects require reconciliation before retry." ,
      inputSchema: COMMAND_INPUT_SCHEMA,
      assessmentResult: value => (value as { computationReceipt?: { schema?: string } }).computationReceipt?.schema === "agentloop.commandComputationReceipt/v1"
        ? { kind: "result", selections: [
          { role: "value", pointer: "/computationReceipt/facts" },
          { role: "scope", pointer: "/computationReceipt/sourceRefs" },
          { role: "caveats", pointer: "/computationReceipt/caveats" },
        ] } : undefined,
      executionMode: "exclusive",
      replaySafe: false,
      executionTimeoutMs: (value) => (value as { timeoutMs: number }).timeoutMs,
      captureInputDependencies: (context, paths) => executorForContext(executor, context).captureInputDependencies(paths),
      preflight: async (context, value) => executorForContext(executor, context).preflightRunCommand(
        withWorkflowEvidenceBinding(context, value as { command: string; args: string[]; cwd: string; timeoutMs: number; computationInputs?: Array<{ path: string }> }),
      ),
      parse: value => parseCommand(value, executor, []),
      bindInputs: (inputs, grant) => ({
        inputSchema: COMMAND_INPUT_SCHEMA,
        parse: value => parseCommand(value, executor, inputs, grant),
      }),
      execute: async (context, value) => {
        const scoped = executorForContext(executor, context);
        const input = value as ReturnType<typeof parseCommand>;
        const result = await scoped.runCommand({
          ...withWorkflowEvidenceBinding(context, input),
          signal: context.signal,
          beforeLaunch: async () => {
            await revalidateDelegatedSkillAction(context);
            if (!input.script) return;
            try {
              if (!inputStillGranted(input.script, context.grant)) throw badRequest("Workspace script binding is no longer authorized");
              const [current] = await scoped.captureInputDependencies([input.script.source.path]);
              if (current.path !== input.script.source.path || current.sha256 !== input.script.source.sha256) {
                throw badRequest("Workspace script changed after its write receipt. Verify the current file and commit the intended revision before running.", {
                  code: "invalid_tool_argument", phase: "preflight", path: "/args/0", keyword: "script_version_changed",
                  requestedPaths: commandPaths(input.cwd, context.grant, input.script.source.path),
                });
              }
            } catch (error) { throw markActionFailedBeforeEffect(error); }
          },
        });
        const failed = result.exitCode !== 0 || result.timedOut || result.cancelled || result.signal !== null;
        return annotateCommandOutputBindings(context, failed ? {
          ...result,
          executionReceipt: { ...result.executionReceipt,
            paths: commandPaths(input.cwd, context.grant, input.workspaceCandidate) },
        } : result);
      },
    },
  ];
  if (driver !== undefined) tools.push(...createDriverTools(driver));
  return tools;
}

export function executorForContext(executor: ComputerExecutor, context: ToolExecutionContext): ComputerExecutor {
  const delegation = delegatedSkillAction(context);
  const commandRoots: CommandRootMount[] = [
    ...context.grant.skillExecutionRoots.map((root) => ({
      id: root.cwd,
      path: root.path,
      ...(root.invocationMode === "named-actions" && !(delegation?.skillId === root.skillId && delegation.packageHash === root.packageHash)
        ? { executionAccess: "references-only" as const, skillId: root.skillId, packageHash: root.packageHash } : {}),
    })),
    ...context.grant.visibleDirectories.map((root) => ({
      id: `@visible/${root.id}`,
      path: root.path,
    })),
  ];
  if (context.grant.workspaceRoot !== undefined) {
    return executor.withWorkspaceRoot(context.grant.workspaceRoot, { commandRoots, fileRevisionScope: context.grant.runId });
  }
  return executor.withWorkspaceRoot(executor.workspaceRoot, { commandRoots, fileRevisionScope: context.grant.runId });
}

function rejectedProgram(executor: ComputerExecutor, value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const record = value as Record<string, unknown>;
  if (typeof record.command !== "string") return;
  // A misnamed field is never an argv alias. Only an unambiguous source
  // string can be selected for a separate write after the schema rejection.
  const fields = COMMAND_INPUT_SCHEMA.properties as object;
  const candidates = Object.keys(record).filter(key => key === "args" || !Object.hasOwn(fields, key));
  if (candidates.length !== 1) return;
  const argv = record[candidates[0]];
  if (!Array.isArray(argv) || typeof argv[0] !== "string" || executor.commandEntry(record.command, argv)?.kind !== "inline") return;
  const [flag, source] = argv;
  if (argv.length !== 2 || flag === "-p" || flag === "--print" || typeof source !== "string"
    || source.length > MAX_WRITE_CONTENT_CHARACTERS || source.includes("\0")) return;
  return source;
}

// Only grant-relative coordinates. A selected input is not evidence of a read.
function commandPaths(cwd: string, grant?: ToolExecutionContext["grant"], candidate?: string) {
  const files = grant?.selectedFiles ?? [];
  const selected = files.filter(file => file.path.length <= 256 && !posix.isAbsolute(file.path)
    && !file.path.startsWith("@") && !file.path.includes("\\") && !file.path.split("/").includes("..")).slice(0, 6);
  return {
    cwd: cwd.length <= 256 && !cwd.startsWith("/") ? cwd : undefined,
    workspaceCwd: ".",
    selectedWorkspaceInputs: selected.map(file => file.path),
    omittedInputs: files.length - selected.length,
    ...(candidate && candidate.length <= 256 && { writtenWorkspaceScript: candidate }),
    ...(candidate && { entrypoint: "For the written script omit cwd and pass @workspace/<path> as args[0]." }),
    ...(cwd !== "." && { relativePaths: "Relative paths use cwd. Workspace files in code use AGENTLOOP_WORKSPACE_ROOT. @workspace/ is only expanded as a whole argv element." }),
  };
}

function parseCommand(value: unknown, executor: ComputerExecutor, inputs: readonly WorkspaceInput[], grant?: ToolExecutionContext["grant"]) {
  try {
    validateSkillInput(value, COMMAND_INPUT_SCHEMA);
  } catch (error) {
    // Return both independent corrections in one rejection. A possible program
    // is never parsed as an executable command under a misspelled field.
    if (error instanceof AppError && error.details?.code === "invalid_tool_argument" && rejectedProgram(executor, value)) {
      const requested = (value as Record<string, unknown>).cwd;
      if (typeof requested === "string" && requested.startsWith("@skills/")) {
        throw badRequest(error.message, { ...error.details, requestedPaths: commandPaths(requested, grant),
          conflictingField: "/cwd", entrypoint: "Use the workspace for authored programs. Omit cwd." });
      }
    }
    throw error;
  }
  const record = requireRecord(value, "computer_run_command arguments");
  const command = requireString(record.command, "command", { max: 200 });
  const args = commandArguments(record.args);
  const cwd = record.cwd === undefined || record.cwd === "" ? "." : requireString(record.cwd, "cwd", { max: 4_000 });
  const timeoutMs = record.timeoutMs === undefined ? DEFAULT_COMMAND_TIMEOUT_MS : record.timeoutMs;
  if (!Number.isSafeInteger(timeoutMs) || (timeoutMs as number) < MIN_COMMAND_TIMEOUT_MS || (timeoutMs as number) > MAX_COMMAND_TIMEOUT_MS) {
    throw badRequest(`timeoutMs must be an integer between ${MIN_COMMAND_TIMEOUT_MS} and ${MAX_COMMAND_TIMEOUT_MS}`);
  }
  const entry = executor.commandEntry(command, args);
  const path = entry?.kind === "script" ? entry.path : undefined;
  const explicitWorkspace = path?.startsWith("@workspace/");
  const packageRoot = cwd.startsWith("@skills/");
  const relative = path && !posix.isAbsolute(path) ? posix.normalize(explicitWorkspace
    ? path.slice("@workspace/".length) : posix.join(packageRoot || cwd === "@workspace" ? "." : cwd.replace(/^@workspace\//u, ""), path)) : undefined;
  const written = relative && !relative.startsWith("../") ? inputs.findLast(input =>
    input.origin === "workspace_write" && input.source.path === relative) : undefined;
  if (packageRoot && (entry?.kind === "inline" || (explicitWorkspace && written))) {
    throw badRequest("Only bundled scripts use a Skill cwd. Omit cwd for this workspace entrypoint.", {
      ...commandArgumentDiagnostic("/cwd", "entrypoint_root_conflict"), requestedPaths: commandPaths(cwd, grant, written?.source.path),
    });
  }
  // Explicit package selection remains authoritative even for a same-name
  // workspace file. Never fall back to that file if the package launch fails.
  const workspaceCandidate = packageRoot ? written?.source.path : undefined;
  const script = packageRoot ? undefined : written;
  // Qualify an authored entry once. Preserve explicit package, visible and
  // subdirectory semantics and the caller's original argv in the Action.
  if (script && cwd === "." && !explicitWorkspace) args[0] = "@workspace/" + script.source.path;
  return { command, args, cwd, timeoutMs: timeoutMs as number,
    ...(script && { script }), ...(workspaceCandidate && { workspaceCandidate }),
    ...(record.computationInputs === undefined ? {} : { computationInputs: commandComputationInputs(record.computationInputs) }),
    ...(record.outputBindings === undefined ? {} : { outputBindings: commandOutputBindings(record.outputBindings) }),
  };
}

function commandArguments(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > MAX_COMMAND_ARGUMENTS) {
    throw badRequest(`args must be an array with at most ${MAX_COMMAND_ARGUMENTS} entries`);
  }
  let totalCharacters = 0;
  const result = value.map((argument, index) => {
    if (typeof argument !== "string") throw badRequest(`args[${index}] must be a string`);
    if (argument.length > MAX_COMMAND_ARGUMENT_CHARACTERS) {
      throw badRequest(`args[${index}] must contain at most ${MAX_COMMAND_ARGUMENT_CHARACTERS} characters`);
    }
    if (argument.includes("\0")) throw badRequest(`args[${index}] must not contain NUL bytes`, commandArgumentDiagnostic(`/args/${index}`, "nul_character"));
    totalCharacters += argument.length;
    return argument;
  });
  if (totalCharacters > MAX_COMMAND_ARGUMENTS_TOTAL_CHARACTERS) {
    throw badRequest(`args must contain at most ${MAX_COMMAND_ARGUMENTS_TOTAL_CHARACTERS} characters in total`, commandArgumentDiagnostic("/args", "total_size"));
  }
  return result;
}

function commandArgumentDiagnostic(path: string, keyword: string): Record<string, unknown> {
  return { code: "invalid_tool_argument", phase: "prepare", path, keyword,
    executionReceipt: { schema: "agentloop.commandExecutionReceipt/v1", startState: "not_started", completionState: "not_started", effectScope: "none" } };
}

function commandComputationInputs(value: unknown): Array<{ path: string }> {
  if (!Array.isArray(value) || value.length < 1 || value.length > 32) {
    throw badRequest("computationInputs must contain 1-32 immutable file references");
  }
  const seen = new Set<string>();
  return value.map((entry, index) => {
    const record = requireRecord(entry, `computationInputs[${index}]`);
    const path = requireString(record.path, `computationInputs[${index}].path`, { max: 4_000 });
    if (seen.has(path)) throw badRequest(`computationInputs must not repeat path: ${path}`);
    seen.add(path);
    return { path };
  });
}

function fileProductionTargets(input: unknown): string[] {
  const target = (input as { deliveryTargetId?: string }).deliveryTargetId;
  return target ? [target] : [];
}

function commandOutputBindings(value: unknown): Array<{ targetId: string; path: string }> {
  if (!Array.isArray(value) || value.length > 64) throw badRequest("outputBindings must contain at most 64 target/path bindings");
  const seenPaths = new Set<string>();
  return value.map((entry, index) => {
    const record = requireRecord(entry, `outputBindings[${index}]`);
    const targetId = requireString(record.targetId, `outputBindings[${index}].targetId`, { max: 128 });
    const path = requireString(record.path, `outputBindings[${index}].path`, { max: 4_000 });
    if (seenPaths.has(path)) throw badRequest(`outputBindings must not repeat path: ${path}`);
    seenPaths.add(path);
    return { targetId, path };
  });
}

function annotateCommandOutputBindings(
  context: ToolExecutionContext,
  result: Record<string, unknown>,
): Record<string, unknown> {
  const targetIds = context.grant.artifactTargetIds ?? [];
  if (targetIds.length === 0) return result;
  const declared = Array.isArray(result.outputBindings) ? result.outputBindings
    .filter((item): item is { targetId: string; path: string } => item !== null && typeof item === "object"
      && typeof (item as Record<string, unknown>).targetId === "string"
      && typeof (item as Record<string, unknown>).path === "string") : undefined;
  const changes = Array.isArray(result.fileChanges) ? result.fileChanges
    .filter((item): item is { path: string; changeType?: string } => item !== null && typeof item === "object"
      && typeof (item as Record<string, unknown>).path === "string") : [];
  const declaredPaths = new Set((declared ?? []).map((item) => item.path));
  const outputPaths = Array.isArray(result.outputArtifacts) ? result.outputArtifacts.flatMap(value => {
    const item = value as Record<string, unknown>;
    return typeof item?.path === "string" ? [item.path] : [];
  }) : [];
  const observedPaths = [...new Set([...changes.filter((item) => item.changeType !== "deleted").map((item) => item.path), ...outputPaths])];
  const unknownTargetIds = (declared ?? []).map((item) => item.targetId).filter((id) => !targetIds.includes(id));
  const unboundObservedPaths = observedPaths.filter((path) => !declaredPaths.has(path));
  const unobservedDeclaredPaths = (declared ?? []).map((item) => item.path).filter((path) => !observedPaths.includes(path));
  const status = unknownTargetIds.length > 0
    ? "unknown_target"
    : declared === undefined
      ? "omitted"
      : declared.length === 0
        ? "support_only"
        : unobservedDeclaredPaths.length > 0 || unboundObservedPaths.length > 0
          ? "partial"
          : "explicit";
  return {
    ...result,
    deliveryBinding: {
      schema: "agentloop.deliveryBindingObservation/v1",
      status,
      admittedTargetIds: targetIds,
      ...(declared === undefined ? {} : { declaredBindings: declared }),
      observedPaths: [...new Set(observedPaths)],
      ...(unknownTargetIds.length === 0 ? {} : { unknownTargetIds: [...new Set(unknownTargetIds)] }),
      ...(unboundObservedPaths.length === 0 ? {} : { unboundObservedPaths: [...new Set(unboundObservedPaths)] }),
      ...(unobservedDeclaredPaths.length === 0 ? {} : { unobservedDeclaredPaths: [...new Set(unobservedDeclaredPaths)] }),
      guidance: "Unknown or omitted bindings remain observed workspace files, not final delivery targets. They may be verified without changing the Plan. Explicitly select their complete file set for an existing target before delivery; verification alone does not establish purpose or completion.",
    },
  };
}

/**
 * Runtime, never the caller, decides whether this invocation is the exact
 * declared package action allowed to publish workflow evidence.
 */
function withWorkflowEvidenceBinding(
  context: ToolExecutionContext,
  value: { command: string; args: string[]; cwd: string; timeoutMs: number; computationInputs?: Array<{ path: string }>; skillActionBinding?: { skillId: string; packageHash: string; executorId: string; actionId: string } },
): typeof value & { workflowEvidenceInputs?: Array<{ path: string }>; workflowEvidenceBinding?: { skillId: string; skillName: string; executorId: string; actionId: string; producesEvidenceKinds: readonly string[] } } {
  const matches = (context.grant.workflowEvidenceBindings ?? []).filter((candidate) => {
    const action = value.skillActionBinding;
    if (action !== undefined && (candidate.skillId !== action.skillId || candidate.packageHash !== action.packageHash
      || candidate.executorId !== action.executorId || candidate.actionId !== action.actionId)) return false;
    if (candidate.command !== value.command || candidate.cwd !== value.cwd) return false;
    if (value.args.length > candidate.argumentTemplates.length) return false;
    const variables = new Map<string, string>();
    if (!candidate.argumentTemplates.every((template, index) => {
      if (index >= value.args.length) return candidate.optionalArgumentIndexes?.includes(index) === true;
      if (!/^\{\{[^}]+\}\}$/u.test(template)) return value.args[index] === template;
      const previous = variables.get(template);
      if (previous !== undefined && previous !== value.args[index]) return false;
      variables.set(template, value.args[index]!);
      return index > 0;
    })) return false;
    const computationPaths = candidate.computationInputArgumentIndexes.map((index) => value.args[index]!);
    if (computationPaths.length === 0) return value.computationInputs === undefined;
    return value.computationInputs !== undefined
      && computationPaths.length === value.computationInputs.length
      && computationPaths.every((path, index) => path === value.computationInputs![index]!.path);
  });
  if (matches.length > 1) throw badRequest("Command matches multiple package actions; invoke the named Skill action tool", {
    code: "invalid_tool_argument", phase: "prepare", path: "/args", keyword: "ambiguous_package_action",
    executionReceipt: { schema: "agentloop.commandExecutionReceipt/v1", startState: "not_started", completionState: "not_started", effectScope: "none" },
  });
  const binding = matches[0];
  return binding === undefined ? value : {
    ...value,
    workflowEvidenceInputs: binding.evidenceInputArgumentIndexes.map(index => ({ path: value.args[index]! })),
    workflowEvidenceBinding: {
      skillId: binding.skillId,
      skillName: binding.skillName,
      executorId: binding.executorId,
      actionId: binding.actionId,
      producesEvidenceKinds: binding.producesEvidenceKinds,
    },
  };
}

function optionalPositiveInteger(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw badRequest(`${field} must be a positive integer`);
  }
  return value as number;
}

function directoryPath(value: string): string {
  return value === "" || value === "/" ? "." : value;
}

function optionalBoundedInteger(value: unknown, field: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) {
    throw badRequest(`${field} must be an integer between ${min} and ${max}`, {
      code: "invalid_tool_argument",
      path: argumentPath(field),
      received: value,
      expected: {
        type: "integer",
        minimum: min,
        maximum: max,
        ...(field === "contextBefore" || field === "contextAfter" ? { unit: "lines" } : {}),
      },
    });
  }
  return value as number;
}

function parseReadRanges(value: unknown): Array<{ offset: number; limit?: number }> | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.length > 20) {
    throw badRequest("ranges must be an array with 1 to 20 entries");
  }
  return value.map((item, index) => {
    const record = requireRecord(item, `ranges[${index}]`);
    return {
      offset: requireBoundedInteger(record.offset, `ranges[${index}].offset`, 1, Number.MAX_SAFE_INTEGER),
      limit: optionalBoundedInteger(record.limit, `ranges[${index}].limit`, 1, 2_000),
    };
  });
}

interface JsonReadQuery {
  readonly pointer: string;
  readonly offset?: number;
  readonly limit?: number;
  readonly propertyOffset?: number;
  readonly propertyCount?: number;
  readonly characterOffset?: number;
  readonly characterCount?: number;
}

function parseJsonReadQueries(value: unknown, maximum = JSON_READ_MAX_QUERIES): JsonReadQuery[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.length > maximum) {
    throw badRequest(`queries must be an array with 1 to ${JSON_READ_MAX_QUERIES} entries`);
  }
  return value.map((item, index) => {
    const record = requireRecord(item, `queries[${index}]`);
    // JSON Pointer tokens are exact object keys: trimming can change /name<space>
    // or turn a whitespace-only invalid selector into the valid root selector.
    const pointer = record.pointer;
    if (typeof pointer !== "string" || pointer.length > JSON_READ_MAX_POINTER_LENGTH) {
      throw badRequest(`queries[${index}].pointer must be a string of at most ${JSON_READ_MAX_POINTER_LENGTH} characters`);
    }
    if (pointer !== "" && !pointer.startsWith("/")) {
      throw badRequest(`queries[${index}].pointer must be an empty string or a JSON Pointer beginning with /`);
    }
    const modes = [[record.offset, record.limit], [record.propertyOffset, record.propertyCount], [record.characterOffset, record.characterCount]];
    if (modes.filter(values => values.some(value => value !== undefined)).length > 1) throw badRequest("A JSON query chooses only one window unit");
    return {
      pointer,
      offset: optionalBoundedInteger(record.offset, `queries[${index}].offset`, 0, Number.MAX_SAFE_INTEGER),
      limit: optionalBoundedInteger(record.limit, `queries[${index}].limit`, 1, JSON_READ_MAX_ARRAY_LIMIT),
      propertyOffset: optionalBoundedInteger(record.propertyOffset, `queries[${index}].propertyOffset`, 0, Number.MAX_SAFE_INTEGER),
      propertyCount: optionalBoundedInteger(record.propertyCount, `queries[${index}].propertyCount`, 1, 500),
      characterOffset: optionalBoundedInteger(record.characterOffset, `queries[${index}].characterOffset`, 0, Number.MAX_SAFE_INTEGER),
      characterCount: optionalBoundedInteger(record.characterCount, `queries[${index}].characterCount`, 1, 4096),
    };
  });
}

function readJsonPointer(document: unknown, query: JsonReadQuery, caveats: string[], queryIndex: number): {
  /** Pointer into the persisted agentloop.jsonRead/v1 result envelope. */
  readonly resultPointer: string;
  /** Pointer into the source JSON document read from `path`. */
  readonly sourcePointer: string;
  readonly pointer: string;
  readonly found: boolean;
  readonly complete?: boolean;
  readonly summary?: JsonValueSummary;
  readonly value?: unknown;
  readonly offset?: number;
  readonly limit?: number;
  readonly returned?: number;
  readonly totalItems?: number;
  readonly nextOffset?: number | null;
  readonly sourceRange?: string;
  readonly selectionKind?: "properties" | "characters";
  readonly characterOffset?: number;
  readonly nextCharacterOffset?: number | null;
} {
  const selected = selectJsonPointer(document, query.pointer);
  const resultPointer = `/queries/${queryIndex}/value`;
  if (!selected.found) return {
    pointer: query.pointer,
    sourcePointer: query.pointer,
    resultPointer,
    found: false,
  };
  const value = selected.value;
  if (query.characterOffset !== undefined || query.characterCount !== undefined) {
    if (typeof value !== "string") throw badRequest("JSON character windows require a string value");
    const offset = query.characterOffset ?? 0, count = query.characterCount ?? 4096;
    const text = value.slice(offset, offset + count);
    return { pointer: query.pointer, sourcePointer: query.pointer, resultPointer, found: true, selectionKind: "characters",
      value: text, summary: summarizeJsonValue(value), characterOffset: offset,
      nextCharacterOffset: offset + text.length < value.length ? offset + text.length : null,
      complete: offset === 0 && text.length === value.length };
  }
  if (query.propertyOffset !== undefined || query.propertyCount !== undefined) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw badRequest("JSON property windows require an object value");
    const entries = Object.entries(value), offset = query.propertyOffset ?? 0, limit = query.propertyCount ?? 16;
    const window: [string, unknown][] = []; let characters = 2;
    for (const entry of entries.slice(offset, offset + limit)) {
      const size = JSON.stringify(entry).length;
      if (window.length && characters + size > JSON_READ_ARRAY_WINDOW_CHARACTERS) break;
      window.push(entry); characters += size;
    }
    return { pointer: query.pointer, sourcePointer: query.pointer, resultPointer, found: true, selectionKind: "properties",
      value: Object.fromEntries(window), summary: summarizeJsonValue(value), offset, limit, returned: window.length, totalItems: entries.length,
      nextOffset: offset + window.length < entries.length ? offset + window.length : null, complete: offset === 0 && window.length === entries.length };
  }
  if (Array.isArray(value)) {
    const offset = query.offset ?? 0;
    const limit = query.limit ?? 50;
    const window: unknown[] = [];
    let characters = 2;
    for (const item of value.slice(offset, offset + limit)) {
      const itemCharacters = JSON.stringify(item).length + (window.length === 0 ? 0 : 1);
      // One large item still advances. Projection provides exact child reads;
      // individual records are never split or replaced by summaries.
      if (window.length > 0 && characters + itemCharacters > JSON_READ_ARRAY_WINDOW_CHARACTERS) break;
      window.push(item);
      characters += itemCharacters;
    }
    const nextOffset = offset + window.length < value.length ? offset + window.length : null;
    if (window.length < value.length) {
      caveats.push(`Query ${query.pointer || "/"} returned ${window.length} of ${value.length} array items at offset ${offset}; ${nextOffset === null
        ? "no later source items remain. Earlier items are outside this window."
        : `copy nextRead to continue this file version at itemOffset ${nextOffset} only when those missing rows affect the requested answer. A partial page supports only its observed rows; use an authorized computation tool on the pinned source for whole-table counts or grouping rather than reading every row.`}`);
    }
    return {
      pointer: query.pointer,
      sourcePointer: query.pointer,
      resultPointer,
      found: true,
      summary: summarizeJsonValue(value),
      value: window,
      complete: offset === 0 && window.length === value.length,
      offset,
      limit,
      returned: window.length,
      totalItems: value.length,
      nextOffset,
      sourceRange: `${query.pointer || "/"}[${offset}:${offset + window.length}]`,
    };
  }
  // Persist exact selected values. Model projection can omit large content
  // with continuations; read_result must still address the original leaves.
  return {
    pointer: query.pointer,
    sourcePointer: query.pointer,
    resultPointer,
    found: true,
    summary: summarizeJsonValue(value),
    value,
    complete: true,
    sourceRange: query.pointer || "/",
  };
}

function selectJsonPointer(document: unknown, pointer: string): { readonly found: true; readonly value: unknown } | { readonly found: false } {
  if (pointer === "") return { found: true, value: document };
  let cursor = document;
  for (const rawToken of pointer.slice(1).split("/")) {
    const token = rawToken.replace(/~1/gu, "/").replace(/~0/gu, "~");
    if (Array.isArray(cursor)) {
      if (!/^(0|[1-9]\d*)$/u.test(token)) return { found: false };
      const index = Number(token);
      if (index >= cursor.length) return { found: false };
      cursor = cursor[index];
      continue;
    }
    if (typeof cursor !== "object" || cursor === null || !(token in cursor)) return { found: false };
    cursor = (cursor as Record<string, unknown>)[token];
  }
  return { found: true, value: cursor };
}

interface JsonValueSummary {
  readonly type: string;
  readonly keys?: readonly string[];
  readonly omittedKeys?: number;
  readonly length?: number;
  readonly itemSummary?: JsonValueSummary;
  readonly properties?: Record<string, JsonValueSummary>;
}

function summarizeJsonValue(value: unknown, depth = 0): JsonValueSummary {
  if (Array.isArray(value)) {
    return {
      type: "array",
      length: value.length,
      ...(value.length === 0 || depth >= 2 ? {} : { itemSummary: summarizeJsonValue(value[0], depth + 1) }),
    };
  }
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>);
    const keys = entries.map(([key]) => key);
    const shown = entries.slice(0, 30);
    return {
      type: "object",
      keys: keys.slice(0, 60),
      ...(keys.length > 60 ? { omittedKeys: keys.length - 60 } : {}),
      ...(depth >= 2 ? {} : { properties: Object.fromEntries(shown.map(([key, child]) => [key, summarizeJsonValue(child, depth + 1)])) }),
    };
  }
  return { type: value === null ? "null" : typeof value };
}

const MAX_ACCEPTANCE_CHECKS = 50;
const MAX_ACCEPTANCE_CHECK_CHARACTERS = 512;

function artifactKindSchema(): Record<string, unknown> {
  return { type: "string", enum: ARTIFACT_ACCEPTANCE_KINDS };
}

function optionalArtifactKind(value: unknown, field: string): ArtifactAcceptanceKind | undefined {
  if (value === undefined) return undefined;
  const kind = requireString(value, field, { max: 64 });
  if (isArtifactAcceptanceKind(kind)) return kind;
  throw badRequest(`${field} must be one of ${ARTIFACT_ACCEPTANCE_KINDS.join(", ")}`);
}

function parseOptionalStringArray(value: unknown, field: string, maximum: number, itemMaximum = 128): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > maximum) {
    throw badRequest(`${field} must be an array with at most ${maximum} entries`);
  }
  return value.map((item, index) => requireString(item, `${field}[${index}]`, { max: itemMaximum }));
}

function requireBoundedInteger(value: unknown, field: string, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) {
    throw badRequest(`${field} must be an integer between ${min} and ${max}`, {
      code: "invalid_tool_argument",
      path: argumentPath(field),
      received: value,
      expected: {
        type: "integer",
        minimum: min,
        maximum: max,
        ...(field === "contextBefore" || field === "contextAfter" ? { unit: "lines" } : {}),
      },
    });
  }
  return value as number;
}

function argumentPath(field: string): string {
  return `/${field.replace(/\[(\d+)\]/g, "/$1").replaceAll(".", "/")}`;
}

function createDriverTools(driver: ComputerDriver): RuntimeTool<unknown>[] {
  return [
    {
      capabilities: builtinToolCapabilities("custom_tool_call"),
      name: "computer_snapshot",
      effect: "read",
      description: "Capture the current computer screen", inputSchema: objectSchema([], {}),
      executionMode: "exclusive", replaySafe: true, parse: (value) => requireRecord(value),
      execute: async (context) => driver.snapshot(context.signal),
    },
    {
      capabilities: builtinToolCapabilities("custom_tool_call"),
      name: "computer_click",
      effect: "write",
      description: "Click screen coordinates", inputSchema: objectSchema(["x", "y"], { x: { type: "number" }, y: { type: "number" } }),
      executionMode: "exclusive", replaySafe: false,
      parse: (value) => {
        const record = requireRecord(value);
        if (typeof record.x !== "number" || typeof record.y !== "number") throw badRequest("x and y must be numbers");
        return { x: record.x, y: record.y };
      },
      execute: async (context, value) => driver.click(value as { x: number; y: number }, context.signal),
    },
    driverTextTool("computer_type_text", "Type text into the focused computer control", "text", (value, signal) => driver.typeText(value, signal)),
    driverTextTool("computer_press_key", "Press one key in the focused computer control", "key", (value, signal) => driver.pressKey(value, signal)),
    driverTextTool("computer_navigate", "Navigate the controlled browser to an HTTP(S) URL", "url", async (value, signal) => {
      const url = new URL(value);
      if (url.protocol !== "http:" && url.protocol !== "https:") throw badRequest("url must use http or https");
      await driver.navigate(url.toString(), signal);
    }),
  ];
}

function driverTextTool(
  name: string,
  description: string,
  field: string,
  execute: (value: string, signal?: AbortSignal) => Promise<void>,
): RuntimeTool<unknown> {
  return {
    name, effect: "write", description, inputSchema: objectSchema([field], { [field]: { type: "string" } }),
    executionMode: "exclusive", replaySafe: false,
    parse: (value) => ({ [field]: fieldString(value, field, 20_000) }),
    execute: async (context, value) => execute((value as Record<string, string>)[field], context.signal),
  };
}

function fieldString(value: unknown, field: string, max: number): string {
  return requireString(requireRecord(value)[field], field, { max });
}

function rootPathString(value: unknown, field: string, max: number): string {
  const item = requireRecord(value)[field];
  if (typeof item !== "string" || item.length > max) {
    throw badRequest(`${field} must be a string of at most ${max} characters`);
  }
  return directoryPath(item);
}

function parseWriteFileMode(mode: unknown, overwrite: unknown): WriteFileMode {
  if (mode !== undefined && overwrite !== undefined) {
    throw badRequest("mode and overwrite cannot both be set; use exactly one, preferably mode, and remove overwrite");
  }
  if (mode === undefined) return overwrite === true ? "overwrite" : "create";
  if (mode === "create" || mode === "overwrite" || mode === "append") return mode;
  throw badRequest("mode must be one of create, overwrite, or append");
}

function requirePatchHunks(value: unknown): PatchFileInput["hunks"] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 64) {
    throw badRequest("hunks must be an array with between 1 and 64 entries");
  }
  const hunks = value.map((item, index) => {
    const record = requireRecord(item, `hunks[${index}]`);
    const startLine = record.startLine === undefined
      ? undefined
      : requireBoundedInteger(record.startLine, `hunks[${index}].startLine`, 1, Number.MAX_SAFE_INTEGER);
    const match = record.match === undefined
      ? undefined
      : record.match === "unique" ? "unique" : (() => { throw badRequest(`hunks[${index}].match must be unique`); })();
    if (startLine === undefined && match !== "unique") {
      throw badRequest(`hunks[${index}] must provide startLine or match="unique"`);
    }
    if (startLine !== undefined && match !== undefined) {
      throw badRequest(`hunks[${index}] cannot provide both startLine and match`);
    }
    return {
      ...(startLine === undefined ? {} : { startLine }),
      ...(match === undefined ? {} : { match: match as "unique" }),
      expectedLines: requireExactPatchLines(record.expectedLines, `hunks[${index}].expectedLines`),
      replacementLines: requireExactPatchLines(record.replacementLines, `hunks[${index}].replacementLines`),
    };
  });
  const expectedCharacters = hunks.reduce(
    (total, hunk) => total + hunk.expectedLines.reduce((sum, line) => sum + line.length, 0),
    0,
  );
  const replacementCharacters = hunks.reduce(
    (total, hunk) => total + hunk.replacementLines.reduce((sum, line) => sum + line.length, 0),
    0,
  );
  if (expectedCharacters > 50_000) throw badRequest("expectedLines must contain at most 50000 characters in total");
  if (replacementCharacters > 50_000) throw badRequest("replacementLines must contain at most 50000 characters in total");
  return hunks;
}

function requireExactPatchLines(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.length > 2_000) {
    throw badRequest(`${field} must be an array of at most 2000 strings`);
  }
  return value.map((line, index) => {
    if (typeof line !== "string") throw badRequest(`${field}[${index}] must be a string`);
    if (line.length > 50_000) throw badRequest(`${field}[${index}] must contain at most 50000 characters`);
    if (/[\r\n]/u.test(line)) throw badRequest(`${field}[${index}] must not contain line terminators`);
    return line;
  });
}
