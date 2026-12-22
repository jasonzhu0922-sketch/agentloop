import { builtinToolCapabilities } from "../planning/capability-catalog.ts";
import { objectJsonSchema as obj } from "../shared/json-schema.ts";
import { createHash } from "node:crypto";
import { badRequest } from "../shared/errors.ts";
import { requireRecord, requireString } from "../shared/validation.ts";
import { observationHash } from "../runtime/observation-identity.ts";
import { inputStillGranted, type WorkspaceInput } from "../runtime/workspace-inputs.ts";
import type { ComputerExecutor } from "../computer/computer-executor.ts";
import type { RuntimeTool, ToolExecutionContext } from "./tool-registry.ts";

const MAX_BYTES = 8_000_000;
const MAX_TABLES = 200;
const MAX_WINDOW = 12_000;
const int = (minimum: number, maximum?: number) => ({ type: "integer", minimum, ...(maximum === undefined ? {} : { maximum }) });
const pointerSchema = { type: "string", maxLength: 2000, pattern: "^(?:/|$)" };
const tablesSchema = { type: "array", minItems: 1, maxItems: MAX_TABLES, items: obj(["pointer"], {
  pointer: pointerSchema, valuePointer: pointerSchema, itemOffset: int(0), itemCount: int(1),
}) };
export interface TableSourceRef { path: string; sha256?: string }
export interface TableSelection { pointer: string; valuePointer?: string; itemOffset?: number; itemCount?: number }
/** Optional neutral document envelope; explicit selectors also work on arbitrary JSON arrays. */
export interface TableDataDocument {
  schema: "agentloop.tableData/v1";
  complete?: boolean;
  truncated?: boolean;
  caveats?: string[];
  tables: Array<{ name?: string; sourceRange?: string; columns?: Array<string | { name: string }>;
    records: Record<string, unknown>[]; recordCount?: number; complete?: boolean; truncated?: boolean }>;
}
type Source = TableSourceRef;
type Selection = TableSelection;
const operations = ["count_distinct", "count_rows", "count_non_null", "sum", "average", "min", "max"] as const;
type Operation = typeof operations[number];
type Query = { operation: Operation; field?: string; groupBy?: string | string[]; order?: "asc" | "desc"; maxGroups?: number;
  where?: Array<{ field: string; equals: string | number | boolean | null }> };
type Table = { selection: Selection; name?: string; sourceRange?: string; fields: string[];
  records: Record<string, unknown>[]; totalRecords: number; inputComplete: boolean };
type Input = { binding?: WorkspaceInput; source: Source; tables?: Selection[]; tableOffset?: number; tableCount?: number; sampleRecords?: number; queries?: Query[] };
function record(v: unknown): v is Record<string, unknown> { return v !== null && typeof v === "object" && !Array.isArray(v); }
function keys(r: Record<string, unknown>, allowed: string[], label: string) {
  const key = Object.keys(r).find(k => !allowed.includes(k));
  if (key !== undefined) throw badRequest(label + "." + key + " is not allowed");
}
function bound(v: unknown, label: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(v) || (v as number) < min || (v as number) > max) throw badRequest(label + " must be an integer between " + min + " and " + max);
  return v as number;
}
function pointer(v: unknown): string {
  if (typeof v !== "string" || v.length > 2000 || (v !== "" && !v.startsWith("/")) || /~(?![01])/u.test(v)) throw badRequest("Expected an exact JSON Pointer");
  return v;
}
function select(document: unknown, path: string): unknown {
  if (path === "") return document;
  let value = document;
  for (const raw of path.slice(1).split("/")) {
    const token = raw.replace(/~1/gu, "/").replace(/~0/gu, "~");
    if (value === null || typeof value !== "object" || !Object.hasOwn(value, token)
      || (Array.isArray(value) && !/^(0|[1-9][0-9]*)$/u.test(token))) throw badRequest("JSON Pointer does not exist: " + path);
    value = (value as Record<string, unknown>)[token];
  }
  return value;
}
function field(v: unknown): string {
  if (typeof v !== "string" || v.length < 1 || v.length > 512) throw badRequest("field must contain 1 to 512 characters");
  return v;
}
function parse(value: unknown, compute: boolean): Input {
  const r = requireRecord(value, "table arguments");
  keys(r, compute ? ["source", "tables", "queries"] : ["source", "tables", "tableOffset", "tableCount", "sampleRecords"], "arguments");
  const s = requireRecord(r.source, "source"); keys(s, ["path", "sha256"], "source");
  const path = requireString(s.path, "source.path", { max: 4000 });
  const sha256 = s.sha256 === undefined ? undefined : requireString(s.sha256, "source.sha256", { pattern: /^[a-f0-9]{64}$/u });
  if (compute && sha256 === undefined) throw badRequest("A versioned table input is required");
  let tables: Selection[] | undefined;
  if (r.tables !== undefined) {
    if (!Array.isArray(r.tables) || !r.tables.length || r.tables.length > MAX_TABLES) throw badRequest("tables must select 1 to 200 source arrays");
    tables = r.tables.map(v => {
      const t = requireRecord(v, "table"); keys(t, ["pointer", "valuePointer", "itemOffset", "itemCount"], "table");
      return { pointer: pointer(t.pointer), ...(t.valuePointer === undefined ? {} : { valuePointer: pointer(t.valuePointer) }),
        ...(t.itemOffset === undefined ? {} : { itemOffset: bound(t.itemOffset, "itemOffset", 0) }),
        ...(t.itemCount === undefined ? {} : { itemCount: bound(t.itemCount, "itemCount", 1) }) };
    });
    for (let i = 0; i < tables.length; i++) for (let j = 0; j < i; j++) {
      const a = tables[i], b = tables[j];
      if (a.pointer === b.pointer && Math.max(a.itemOffset ?? 0, b.itemOffset ?? 0)
        < Math.min((a.itemOffset ?? 0) + (a.itemCount ?? Infinity), (b.itemOffset ?? 0) + (b.itemCount ?? Infinity))) throw badRequest("tables contains overlapping source ranges");
    }
  }
  if (JSON.stringify(tables ?? []).length > MAX_WINDOW) throw badRequest("Table selections exceed the 12000 character request window; split independent selections");
  if (compute && tables === undefined) throw badRequest("tables is required; computation never selects or combines tables implicitly");
  if (compute) {
    if (!Array.isArray(r.queries) || !r.queries.length || r.queries.length > 20) throw badRequest("queries must contain 1 to 20 operations");
    const queries = r.queries.map((v, index) => {
      const q = requireRecord(v, "query"); keys(q, ["operation", "field", "groupBy", "where", "order", "maxGroups"], "query");
      if (!operations.some(op => op === q.operation)) throw badRequest("queries[].operation must be one of " + operations.join(", "));
      const f = q.field === undefined ? undefined : field(q.field), groupBy = q.groupBy === undefined ? undefined : Array.isArray(q.groupBy)
        ? q.groupBy.map(field) : field(q.groupBy);
      if (Array.isArray(groupBy) && (!groupBy.length || groupBy.length > 20 || new Set(groupBy).size !== groupBy.length))
        throw badRequest(`queries[${index}].groupBy must contain 1 to 20 distinct fields`);
      if (q.operation === "count_rows" && f !== undefined) throw badRequest(`queries[${index}].field: count_rows takes no field. Remove field and preserve groupBy and where.`);
      if (q.operation !== "count_rows" && f === undefined) throw badRequest(`queries[${index}].field is required for ${q.operation}`);
      if (groupBy === undefined && (q.order !== undefined || q.maxGroups !== undefined)) throw badRequest("order and maxGroups require groupBy");
      if (q.order !== undefined && q.order !== "asc" && q.order !== "desc") throw badRequest("order must be asc or desc");
      if (q.where !== undefined && (!Array.isArray(q.where) || q.where.length > 20)) throw badRequest("where must contain at most 20 filters");
      const where = (q.where as unknown[] | undefined)?.map(v => {
        const f = requireRecord(v, "where"); keys(f, ["field", "equals"], "where");
        if (!(f.equals === null || typeof f.equals === "string" || typeof f.equals === "boolean" || typeof f.equals === "number" && Number.isFinite(f.equals))) throw badRequest("where.equals must be a JSON scalar");
        return { field: field(f.field), equals: f.equals as string | number | boolean | null };
      });
      return { operation: q.operation as Operation, ...(f === undefined ? {} : { field: f }), ...(groupBy === undefined ? {} : { groupBy }),
        ...(where === undefined ? {} : { where }), ...(q.order === undefined ? {} : { order: q.order as "asc" | "desc" }),
        ...(q.maxGroups === undefined ? {} : { maxGroups: bound(q.maxGroups, "maxGroups", 1, 500) }) };
    });
    if (JSON.stringify(queries).length > MAX_WINDOW) throw badRequest("Queries exceed the 12000 character request window; split independent computations");
    return { source: { path, ...(sha256 === undefined ? {} : { sha256 }) }, tables, queries };
  }
  return { source: { path, ...(sha256 === undefined ? {} : { sha256 }) }, tables,
    tableOffset: bound(r.tableOffset ?? 0, "tableOffset", 0), tableCount: bound(r.tableCount ?? 50, "tableCount", 1, MAX_TABLES),
    sampleRecords: bound(r.sampleRecords ?? 2, "sampleRecords", 0, 5) };
}

/** File-format adapters supply neutral array selections; computation has no source-specific branch. */
function discover(document: unknown): Selection[] {
  if (Array.isArray(document)) return [{ pointer: "" }];
  if (record(document) && document.schema === "agentloop.tableData/v1" && Array.isArray(document.tables)) {
    return document.tables.map((_, i) => ({ pointer: "/tables/" + i + "/records" }));
  }
  if (record(document) && document.schema === "agentloop.visibleTableExtraction/v1" && Array.isArray(document.files)) {
    return document.files.flatMap((file, fi) => {
      if (!record(file) || !Array.isArray(file.sheets)) throw badRequest("extraction files must declare sheets");
      return file.sheets.map((_, si) => ({ pointer: "/files/" + fi + "/sheets/" + si + "/records", valuePointer: "/values" }));
    });
  }
  throw badRequest("Supply tables with exact pointers to object arrays, or use a root object array or agentloop.tableData/v1");
}
function loadTable(document: unknown, selection: Selection): Table {
  const values = select(document, selection.pointer);
  if (!Array.isArray(values)) throw badRequest("table.pointer must select an array: " + selection.pointer);
  const offset = selection.itemOffset ?? 0;
  if (offset > values.length) throw badRequest("table.itemOffset exceeds the source array length");
  const end = Math.min(values.length, offset + (selection.itemCount ?? values.length));
  const records = values.slice(offset, end).map((row, i) => {
    const value = selection.valuePointer === undefined ? row : select(row, selection.valuePointer);
    if (!record(value)) throw badRequest("Table row " + (offset + i) + " must be an object; set valuePointer for wrapped records");
    return value;
  });
  const parent = selection.pointer === "" ? undefined : select(document, selection.pointer.slice(0, selection.pointer.lastIndexOf("/")));
  const knownFormat = record(document) && ["agentloop.tableData/v1", "agentloop.visibleTableExtraction/v1"].includes(String(document.schema));
  const declaredFields = knownFormat && record(parent) && Array.isArray(parent.columns) ? parent.columns.map(column =>
    typeof column === "string" ? column : record(column) && typeof column.name === "string" ? column.name : undefined).filter((v): v is string => v !== undefined) : [];
  const fields = [...new Set([...declaredFields, ...records.flatMap(row => Object.keys(row))])];
  // Generic arrays promise only the explicitly selected stored extent. Never infer upstream acquisition completeness.
  const incomplete = (v: unknown) => record(v) && (v.truncated === true || v.complete === false);
  const extraction = record(document) && document.schema === "agentloop.visibleTableExtraction/v1";
  const filePointer = extraction ? selection.pointer.match(/^\/files\/\d+(?=\/)/u)?.[0] : undefined;
  const file = filePointer === undefined ? undefined : select(document, filePointer);
  const declaredCount = knownFormat && record(parent) ? parent.recordCount : undefined;
  const inputComplete = !knownFormat || (!incomplete(parent) && !incomplete(document) && !incomplete(file)
    && !(typeof declaredCount === "number" && declaredCount !== values.length)
    && !(extraction && typeof document.requested === "number" && typeof document.returned === "number" && document.returned < document.requested));
  return { selection, ...(knownFormat && record(parent) && typeof parent.name === "string" ? { name: parent.name } : {}),
    ...(knownFormat && record(parent) && typeof parent.sourceRange === "string" ? { sourceRange: parent.sourceRange } : {}),
    fields, records, totalRecords: values.length, inputComplete };
}
async function load(executor: ComputerExecutor, input: Input) {
  const file = await executor.readFile(input.source.path, MAX_BYTES);
  if (file.truncated) throw badRequest("Table source exceeds the 8000000 byte limit");
  if (input.source.sha256 !== undefined && input.source.sha256 !== file.sha256) throw badRequest("Table source version changed; inspect again before continuing");
  let document: unknown; try { document = JSON.parse(file.content); } catch { throw badRequest("Table source must be valid JSON"); }
  // The producer owns the row shape even when an explicit range is selected.
  // Never combine parent columns with the keys of an arbitrary wrapper.
  const typed = record(document) && (document.schema === "agentloop.visibleTableExtraction/v1" || document.schema === "agentloop.tableData/v1");
  const declared = typed ? discover(document) : undefined;
  const selections = input.tables?.map(selection => {
    if (!declared) return selection;
    const shape = declared.find(item => item.pointer === selection.pointer);
    if (!shape) throw badRequest("table.pointer must select a declared records array");
    if (selection.valuePointer !== undefined && selection.valuePointer !== shape.valuePointer)
      throw badRequest("table.valuePointer conflicts with the declared record format");
    return { ...selection, ...shape };
  }) ?? declared ?? discover(document);
  return { source: { path: file.resolvedPath ?? input.source.path, sha256: file.sha256 },
    tables: selections.map(selection => loadTable(document, selection)),
    caveats: record(document) && ["agentloop.tableData/v1", "agentloop.visibleTableExtraction/v1"].includes(String(document.schema))
      && Array.isArray(document.caveats) ? document.caveats.filter((v): v is string => typeof v === "string") : [] };
}
function coverage(source: Source, tables: Table[], processing: "structure" | "records", returned: number, total: number) {
  return { schema: "agentloop.tableCoverage/v1", source,
    input: { scope: "selected_stored_arrays", complete: tables.every(t => t.inputComplete), tables: tables.map(t => ({ ...t.selection,
      totalRecords: t.totalRecords, selectedRecords: t.records.length, complete: t.inputComplete })) },
    processing: { scope: processing, complete: true, processedRecords: processing === "records" ? tables.reduce((n, t) => n + t.records.length, 0) : 0 },
    returned: { scope: processing === "structure" ? "table_catalog" : "query_values", complete: returned === total, returnedItems: returned, totalItems: total } };
}
function selectedTables(tables: Table[], offset: number, count: number): Table[] { return tables.slice(offset, offset + count); }
function receipt(source: Source, scope: ReturnType<typeof coverage>, caveats: string[], kind: string) {
  const full = scope.input.complete && scope.processing.complete && (scope.processing.scope === "records" || scope.returned.complete);
  return { schema: "agentloop.toolEvidenceReceipt/v1", sourceType: kind,
    receiptId: createHash("sha256").update(JSON.stringify({ source, scope, kind })).digest("hex"),
    sourceRefs: [{ ...source, tables: scope.input.tables }], facts: [{ kind, coverage: scope }], caveats,
    evidenceKinds: { satisfied: ["source_summary", "schema_summary", "record_counts", ...(full ? ["table_coverage"] : [])],
      caveated: [...(!full ? ["table_coverage"] : []), ...(caveats.length ? ["explicit_caveats"] : [])], failed: [] } };
}
function inspectCall(source: Source, input: Input, tableOffset: number) {
  return { name: "computer_read_file", arguments: { path: source.path, expectedSha256: source.sha256, select: { kind: "tables", ...(input.tables === undefined ? {} : { tables: input.tables }),
    tableOffset, tableCount: input.tableCount, sampleRecords: input.sampleRecords } } };
}
function calculate(query: Query, records: Record<string, unknown>[]) {
  const missingCount = query.field === undefined ? 0 : records.filter(r => !Object.hasOwn(r, query.field!)).length;
  const nullCount = query.field === undefined ? 0 : records.filter(r => r[query.field!] === null).length;
  const values = query.field === undefined ? [] : records.map(r => Object.hasOwn(r, query.field!) ? r[query.field!] : undefined);
  const numeric = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  const nonNumericCount = values.filter(v => v !== undefined && v !== null && !(typeof v === "number" && Number.isFinite(v))).length;
  let value: number | null;
  const count = query.operation === "count_rows" || query.operation === "count_non_null" || query.operation === "count_distinct";
  if (count) {
    const present = values.filter(v => v !== undefined && v !== null);
    const distinctNonNullCount = query.field !== undefined && present.every(scalar) ? new Set(present).size : undefined;
    if (query.operation === "count_distinct" && distinctNonNullCount === undefined) throw badRequest("count_distinct requires scalar values");
    return { value: query.operation === "count_distinct" ? distinctNonNullCount! : query.field === undefined ? records.length : present.length,
      unit: query.operation === "count_distinct" ? "distinct_non_null_values" : query.field === undefined ? "rows" : "rows_with_non_null_field",
      recordCount: records.length, ...(query.field === undefined ? {} : { missingCount, nullCount, distinctNonNullCount }) };
  }
  const sum = (query.operation === "sum" || query.operation === "average") && numeric.length
    ? numeric.reduce((n, v) => n + v, 0) : null;
  if (!numeric.length) value = null;
  else if (sum !== null) value = query.operation === "average" ? sum / numeric.length : sum;
  else value = numeric.reduce((n, v) => query.operation === "min" ? Math.min(n, v) : Math.max(n, v));
  if (value !== null && !Number.isFinite(value)) throw badRequest("Numeric computation exceeds the finite number range");
  return { value, ...(query.operation === "average" ? { sum } : {}), recordCount: records.length, missingCount, nullCount, numericValueCount: numeric.length, nonNumericCount };
}
function scalar(v: unknown): boolean { return v === null || ["string", "number", "boolean"].includes(typeof v); }

export const tableReadSchema = obj(["kind"], { kind: { const: "tables",
  description: "Discover JSON record arrays and bounded samples when no table structure has been provided." },
  tables: tablesSchema, tableOffset: int(0), tableCount: int(1, MAX_TABLES), sampleRecords: int(0, 5) });

export function parseTableRead(source: Source, selector: Record<string, unknown>) {
  const { kind, ...options } = selector;
  keys(options, ["tables", "tableOffset", "tableCount", "sampleRecords"], "select");
  return parse({ source, ...options }, false);
}

export async function readTables(executor: ComputerExecutor, input: Input) {
  const data = await load(executor, input);
  const offset = input.tableOffset!, count = input.tableCount!;
  if (offset > data.tables.length) throw badRequest("tableOffset exceeds the table catalog length");
  let budget = MAX_WINDOW;
  const returned: Array<Record<string, unknown>> = [];
  for (const table of data.tables.slice(offset, offset + count)) {
    const item = { selection: table.selection, name: table.name !== undefined && table.name.length <= 512 ? table.name : undefined, sourceRange: table.sourceRange !== undefined && table.sourceRange.length <= 512 ? table.sourceRange : undefined,
      recordCount: table.totalRecords, selectedRecordCount: table.records.length, inputComplete: table.inputComplete,
      fields: table.fields.slice(0, 80).map(name => ({ name, types: [...new Set(table.records.filter(row => Object.hasOwn(row, name)).map(row =>
        row[name] === null ? "null" : Array.isArray(row[name]) ? "array" : typeof row[name]))] })),
      fieldCount: table.fields.length, fieldsComplete: table.fields.length <= 80,
      sampleRecords: table.records.slice(0, input.sampleRecords).map(row => {
        const text = JSON.stringify(row); return text.length <= 2000 ? { value: row, complete: true } : { preview: text.slice(0, 2000), complete: false };
      }) };
    // Omit whole fields/samples with explicit markers; never truncate exact field keys.
    if (JSON.stringify(item).length > budget && returned.length > 0) break;
    while (JSON.stringify(item).length > budget && item.sampleRecords.length) item.sampleRecords.pop();
    while (JSON.stringify(item).length > budget && item.fields.length) item.fields.pop();
    item.fieldsComplete = item.fields.length === table.fields.length;
    const bounded = { ...item, returnedSampleRecords: item.sampleRecords.length,
      samplesComplete: item.sampleRecords.every(sample => sample.complete) && item.sampleRecords.length === Math.min(table.records.length, input.sampleRecords!) };
    returned.push(bounded); budget -= JSON.stringify(bounded).length;
  }
  const cov = coverage(data.source, selectedTables(data.tables, offset, returned.length), "structure", returned.length, data.tables.length);
  const caveats = [...data.caveats, ...(!cov.input.complete ? ["Input is incomplete; scope is limited to selected stored arrays."] : [])];
  return { schema: "agentloop.tableInspection/v1", source: data.source, tableCount: data.tables.length, tables: returned, coverage: cov,
    nextRead: offset + returned.length < data.tables.length ? inspectCall(data.source, input, offset + returned.length) : null,
    caveats, evidenceReceipt: receipt(data.source, cov, caveats, "table_inspection") };
}

const groupOptions = {
  groupBy: { description: "Exact grouping field, or ordered fields for observed combinations. No Cartesian combinations are invented.", oneOf: [
    { type: "string", minLength: 1, maxLength: 512 },
    { type: "array", minItems: 1, maxItems: 20, uniqueItems: true, items: { type: "string", minLength: 1, maxLength: 512 } },
  ] },
  order: { type: "string", enum: ["asc", "desc"] }, maxGroups: int(1, 500),
  where: { type: "array", maxItems: 20, items: obj(["field", "equals"], {
    field: { type: "string", minLength: 1, maxLength: 512 }, equals: { type: ["string", "number", "boolean", "null"] },
  }) },
};
const queryFields = {
  queries: { type: "array", minItems: 1, maxItems: 20, items: { oneOf: [
    obj(["operation"], {
      operation: { type: "string", enum: ["count_rows"], description: "Count all selected records, including repeated values." },
      ...groupOptions,
    }),
    obj(["operation", "field"], {
      operation: { type: "string", enum: operations.filter(op => op !== "count_rows"),
        description: "For entity counts use count_distinct on the identifying field. count_non_null counts records with a non-null field." },
      field: { type: "string", minLength: 1, maxLength: 512, description: "Exact field name." },
      ...groupOptions,
    }),
  ] } },
};

function bindTableQueries(inputs: readonly WorkspaceInput[]) {
  const choices = inputs.flatMap(input => input.tables.map(table => ({
    key: createHash("sha256").update(JSON.stringify([input.resultId, input.source, table.id, table.selection])).digest("hex").slice(0, 16),
    input, table,
  })));
  if (!choices.length || new Set(choices.map(c => c.key)).size !== choices.length) return undefined;
  const unique = choices.length === 1 && choices[0].input.catalogComplete;
  const inputSchema = unique ? obj(["queries"], queryFields) : obj(["tableIds", "queries"], {
    tableIds: { type: "array", minItems: 1, maxItems: MAX_TABLES, uniqueItems: true,
      description: "Choose records from one version. Multiple selections combine rows. " +
        JSON.stringify(choices.map(({ key, table, input }) => ({ key, name: table.name,
          resultId: input.resultId ?? input.source.path, offset: table.selection.itemOffset, count: table.selection.itemCount }))),
      items: { type: "string", enum: choices.map(choice => choice.key) } },
    ...queryFields,
  });
  return { inputSchema, parse(value: unknown) {
    const args = requireRecord(value, "arguments");
    keys(args, unique ? ["queries"] : ["tableIds", "queries"], "arguments");
    const ids = unique ? [choices[0].key] : args.tableIds;
    if (!Array.isArray(ids) || !ids.length || ids.length > MAX_TABLES || new Set(ids).size !== ids.length)
      throw badRequest("tableIds must select distinct current tables");
    const selected = ids.map(id => {
      const choice = choices.find(c => c.key === id);
      if (!choice) throw badRequest("tableIds contains an unavailable table");
      return choice;
    });
    const binding = selected[0].input;
    if (selected.some(c => c.input !== binding)) throw badRequest("Select tables from the same input Result");
    return { ...parse({ source: binding.source, tables: selected.map(c => c.table.selection), queries: args.queries }, true), binding };
  } };
}

const computationSelections = [
  { role: "value", pointer: "/results" }, { role: "scope", pointer: "/source" },
  { role: "completeness", pointer: "/coverage" }, { role: "caveats", pointer: "/caveats" },
  { role: "scope", pointer: "/resultArtifact" },
] as const;

export function createTableTools(executor: ComputerExecutor, scoped: (executor: ComputerExecutor, context: ToolExecutionContext) => ComputerExecutor): RuntimeTool<unknown>[] {
  return [{
    scopeRole: "base",
    capabilities: builtinToolCapabilities("workspace_table_computation"),
    name: "computer_compute_table", effect: "write", executionMode: "parallel", replaySafe: true, maxResultCharacters: 120_000,
    assessmentResult: { kind: "result", selections: computationSelections },
    observation: {
      async capture(context, value) {
        const { binding, source, tables, queries } = value as Input;
        if (!binding || !inputStillGranted(binding, context.grant)) throw badRequest("Table input permission changed");
        const dependencies = await scoped(executor, context).captureInputDependencies([source.path]);
        if (dependencies[0]?.sha256 !== binding.source.sha256) throw badRequest("Table source version changed; inspect again before continuing");
        return { capability: "workspace_table_computation", recipeVersion: "table-computation/v1", implementationVersion: "table-computation/v1",
          arguments: { tables, queries }, dependencies,
          sourceScope: { kind: binding.origin, resultId: binding.resultId,
            authorization: observationHash({ planId: context.grant.planId, stepId: context.grant.stepId,
              workspaceRoot: context.grant.workspaceRoot, producer: binding.producer, boundScope: binding.boundScope,
              uploaded: binding.uploaded, rootId: binding.rootId }) } };
      },
      selections: computationSelections,
    },
    description: "Aggregate bound records using optional grouping fields and equality filters. Average includes sum, recordCount, numericValueCount and exclusions. Grouped averages include population totals and groupMeanRange (highest minus lowest unrounded mean across all numeric groups).",
    inputSchema: obj(["queries"], queryFields),
    bindInputs: bindTableQueries,
    parse: () => { throw badRequest("No committed table input"); },
    preflight: async (context, value) => {
      const { binding } = value as Input;
      if (!binding || !inputStillGranted(binding, context.grant)) throw badRequest("Table input permission changed");
    },
    execute: async (context, value) => {
      const input = value as Input, exec = scoped(executor, context), data = await load(exec, input);
      const rows = data.tables.flatMap(t => t.records);
      const tables = data.tables.map(t => t.selection);
      const full = input.queries!.map((query, queryIndex) => {
        const grouping = query.groupBy === undefined ? [] : Array.isArray(query.groupBy) ? query.groupBy : [query.groupBy];
        const fields = [query.field, ...grouping, ...(query.where ?? []).map(f => f.field)].filter((v): v is string => v !== undefined);
        for (const table of data.tables) for (const f of fields) if (!table.fields.includes(f)) throw badRequest("Field " + JSON.stringify(f) + " is absent from selected table " + table.selection.pointer);
        const matched = rows.filter(row => (query.where ?? []).every(f => Object.hasOwn(row, f.field) && row[f.field] === f.equals));
        const base = { queryIndex, ...query, inputRecordCount: rows.length, matchedRecordCount: matched.length };
        if (query.groupBy === undefined) return { ...base, ...calculate(query, matched) };
        const groups = new Map<string, { value: unknown; valueState: "missing" | "present" | ("missing" | "present")[]; rows: Record<string, unknown>[] }>();
        const included = query.where?.length ? new Set(matched) : undefined;
        for (const row of rows) {
          const parts = grouping.map(name => ({ present: Object.hasOwn(row, name), value: Object.hasOwn(row, name) ? row[name] : null }));
          if (parts.some(part => !scalar(part.value))) {
            if (included && !included.has(row)) continue;
            throw badRequest("groupBy requires JSON scalar values");
          }
          const key = JSON.stringify(parts.map(part => [part.present, typeof part.value, part.value]));
          const value = Array.isArray(query.groupBy) ? parts.map(part => part.value) : parts[0].value;
          const valueState = Array.isArray(query.groupBy) ? parts.map(part => part.present ? "present" as const : "missing" as const)
            : parts[0].present ? "present" as const : "missing" as const;
          const group = groups.get(key) ?? { value, valueState, rows: [] };
          if (!included || included.has(row)) group.rows.push(row);
          groups.set(key, group);
        }
        // No matching record is different from a measured zero or a missing
        // value. Keep this scope separate from result groups and pagination.
        const absent = [...groups.values()].filter(g => !g.rows.length);
        const sample = absent.slice(0, 20).map(g => ({ group: g.value, valueState: g.valueState }));
        const excluded = absent.length && JSON.stringify(sample).length <= 1000 ? sample : [];
        const values = [...groups.values()].filter(g => g.rows.length)
          .map(group => ({ group: group.value, valueState: group.valueState, ...calculate(query, group.rows) }));
        values.sort((a, b) => {
          if (a.value === null || b.value === null) return a.value === b.value ? 0 : a.value === null ? 1 : -1;
          return (query.order === "asc" ? 1 : -1) * (a.value - b.value) || JSON.stringify(a.group).localeCompare(JSON.stringify(b.group));
        });
        // Distinct memberships overlap and group means have unequal valid
        // denominators. Compute the population from the same filtered rows.
        const population = query.operation === "count_distinct" || query.operation === "count_non_null" || query.operation === "average"
          ? calculate(query, matched) : undefined;
        // Compute before rounding and pagination. Null groups have no mean.
        const means = query.operation === "average" ? values.filter(item => item.value !== null) : [];
        const range = means.length > 1 ? Math.abs(means[0]!.value! - means.at(-1)!.value!) : undefined;
        return { ...base, ...(population ? { acrossAllGroups: population } : {}),
          ...(range !== undefined && Number.isFinite(range) ? { groupMeanRange: range } : {}),
          ...(absent.length ? { groupsWithoutMatchingRows: { count: absent.length, sample: excluded, complete: excluded.length === absent.length } } : {}),
          groups: values, groupCount: values.length };
      });
      const fullItems = full.reduce((n, r) => n + ("groups" in r ? r.groups.length : 1), 0);
      let budget = MAX_WINDOW;
      const results = full.map((r, i) => {
        if ("groups" in r) {
          const groups: typeof r.groups = []; for (const group of r.groups.slice(0, input.queries![i].maxGroups ?? 500)) {
            const size = JSON.stringify(group).length; if (size > budget) break; groups.push(group); budget -= size;
          }
          return { ...r, groups, returnedComplete: groups.length === r.groups.length, resultPointer: "/results/" + i, groupsPointer: "/results/" + i + "/groups" };
        }
        const size = JSON.stringify(r).length; const keep = size <= budget; if (keep) budget -= size;
        return keep ? { ...r, returnedComplete: true, resultPointer: "/results/" + i } : { queryIndex: i, returnedComplete: false, resultPointer: "/results/" + i };
      });
      const returnedItems = results.reduce((n, r) => n + ("groups" in r ? r.groups.length : r.returnedComplete ? 1 : 0), 0);
      const cov = coverage(data.source, data.tables, "records", returnedItems, fullItems);
      const caveats = [...data.caveats, ...(!cov.input.complete ? ["Input is incomplete; calculations cover selected stored records only."] : []),
        ...full.flatMap((r, i) => {
          if (!("acrossAllGroups" in r) || !r.acrossAllGroups || !("distinctNonNullCount" in r.acrossAllGroups)) return [];
          const distinct = r.acrossAllGroups.distinctNonNullCount;
          if (distinct === undefined) return [];
          const memberships = r.groups.reduce((n, g) => n + ("distinctNonNullCount" in g ? g.distinctNonNullCount ?? 0 : 0), 0);
          return memberships > distinct ? ["Query " + i + ": distinct values overlap across groups. Group counts are not additive."] : [];
        }),
        ...full.flatMap((r, i) => ("groups" in r ? r.groups : [r]).some(p => "nonNumericCount" in p && p.nonNumericCount > 0)
          ? ["Query " + i + " excludes non-numeric values; inspect exclusion counts."] : [])];
      const content = JSON.stringify({ schema: "agentloop.tableComputationData/v1", source: data.source, tables,
        coverage: { ...cov, returned: { scope: "query_values", complete: true, returnedItems: fullItems, totalItems: fullItems } }, results: full, caveats });
      if (Buffer.byteLength(content) > MAX_BYTES) throw badRequest("Computed output exceeds the 8000000 byte readable artifact limit; narrow tables or split queries");
      const digest = createHash("sha256").update(content).digest("hex");
      const stored = await exec.writeFile(".agentloop/table-computations/" + digest.slice(0, 2) + "/" + digest + ".json", content, "overwrite");
      const resultArtifact = { path: stored.path, sha256: stored.sha256, resultsPointer: "/results" };
      const pagedResults = results.map(result => ({ ...result, nextRead: result.returnedComplete ? null : {
        name: "computer_read_file",
        arguments: { path: stored.path, expectedSha256: stored.sha256, select: {
          kind: "json", queries: [{ pointer: "groupsPointer" in result ? result.groupsPointer : result.resultPointer,
            ...("groups" in result ? { itemOffset: result.groups.length, itemCount: 50 } : {}) }],
        } },
      } }));
      const evidence = receipt(data.source, cov, caveats, "table_computation");
      return { schema: "agentloop.tableComputation/v1", source: data.source, tables, coverage: cov, results: pagedResults, resultArtifact, caveats,
        evidenceReceipt: { ...evidence, receiptId: digest, facts: [{ kind: "table_computation", coverage: cov, resultArtifact }] } };
    },
  }];
}
