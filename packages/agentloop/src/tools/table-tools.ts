import { createHash } from "node:crypto";
import { badRequest } from "../shared/errors.ts";
import { requireRecord, requireString } from "../shared/validation.ts";
import type { ComputerExecutor } from "../computer/computer-executor.ts";
import type { RuntimeTool, ToolExecutionContext } from "./tool-registry.ts";

const MAX_BYTES = 8_000_000;
const MAX_TABLES = 200;
const MAX_WINDOW = 12_000;
const obj = (required: string[], properties: Record<string, unknown>) => ({ type: "object", additionalProperties: false, required, properties });
const int = (minimum: number, maximum?: number) => ({ type: "integer", minimum, ...(maximum === undefined ? {} : { maximum }) });
const pointerSchema = { type: "string", maxLength: 2000, pattern: "^(?:/|$)" };
const sourceSchema = (pinned: boolean) => obj(pinned ? ["path", "sha256"] : ["path"], {
  path: { type: "string", minLength: 1, maxLength: 4000 }, sha256: { type: "string", pattern: "^[a-f0-9]{64}$" },
});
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
type Operation = "count" | "sum" | "average" | "min" | "max";
type Query = { operation: Operation; field?: string; groupBy?: string; order?: "asc" | "desc"; maxGroups?: number;
  where?: Array<{ field: string; equals: string | number | boolean | null }> };
type Table = { selection: Selection; name?: string; sourceRange?: string; fields: string[];
  records: Record<string, unknown>[]; totalRecords: number; inputComplete: boolean };
type Input = { source: Source; tables?: Selection[]; tableOffset?: number; tableCount?: number; sampleRecords?: number; queries?: Query[] };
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
  if (compute && sha256 === undefined) throw badRequest("source.sha256 is required; copy source and selections from computer_inspect_table");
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
    const queries = r.queries.map(v => {
      const q = requireRecord(v, "query"); keys(q, ["operation", "field", "groupBy", "where", "order", "maxGroups"], "query");
      if (!["count", "sum", "average", "min", "max"].includes(String(q.operation))) throw badRequest("unsupported table operation");
      const f = q.field === undefined ? undefined : field(q.field), groupBy = q.groupBy === undefined ? undefined : field(q.groupBy);
      if (q.operation !== "count" && f === undefined) throw badRequest("field is required for numeric operations");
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
  const selections = input.tables ?? discover(document);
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
  return { name: "computer_inspect_table", arguments: { source, ...(input.tables === undefined ? {} : { tables: input.tables }),
    tableOffset, tableCount: input.tableCount, sampleRecords: input.sampleRecords } };
}
function calculate(query: Query, records: Record<string, unknown>[]) {
  const missingCount = query.field === undefined ? 0 : records.filter(r => !Object.hasOwn(r, query.field!)).length;
  const nullCount = query.field === undefined ? 0 : records.filter(r => r[query.field!] === null).length;
  const values = query.field === undefined ? [] : records.map(r => Object.hasOwn(r, query.field!) ? r[query.field!] : undefined);
  const numeric = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  const nonNumericCount = values.filter(v => v !== undefined && v !== null && !(typeof v === "number" && Number.isFinite(v))).length;
  let value: number | null;
  if (query.operation === "count") value = query.field === undefined ? records.length : values.filter(v => v !== undefined && v !== null).length;
  else if (!numeric.length) value = null;
  else if (query.operation === "sum" || query.operation === "average") value = numeric.reduce((n, v) => n + v, 0) / (query.operation === "average" ? numeric.length : 1);
  else value = numeric.reduce((n, v) => query.operation === "min" ? Math.min(n, v) : Math.max(n, v));
  if (value !== null && !Number.isFinite(value)) throw badRequest("Numeric computation exceeds the finite number range");
  return { value, recordCount: records.length, ...(query.field === undefined ? {} : { missingCount, nullCount,
    ...(query.operation === "count" ? {} : { numericValueCount: numeric.length, nonNumericCount }) }) };
}
function scalar(v: unknown): boolean { return v === null || ["string", "number", "boolean"].includes(typeof v); }

export function createTableTools(executor: ComputerExecutor, scoped: (executor: ComputerExecutor, context: ToolExecutionContext) => ComputerExecutor): RuntimeTool<unknown>[] {
  return [{
    name: "computer_inspect_table", effect: "read", executionMode: "parallel", replaySafe: true, maxResultCharacters: 120_000,
    description: "Inspect table structure and samples, without statistics. Copy source and selections for computation; nextRead pages tables. Nested arrays need pointers; valuePointer unwraps each row.",
    inputSchema: obj(["source"], { source: sourceSchema(false), tables: tablesSchema, tableOffset: int(0), tableCount: int(1, MAX_TABLES), sampleRecords: int(0, 5) }),
    parse: value => parse(value, false),
    execute: async (context, value) => {
      const input = value as Input, data = await load(scoped(executor, context), input);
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
    },
  }, {
    name: "computer_compute_table", effect: "write", executionMode: "parallel", replaySafe: true, maxResultCharacters: 120_000,
    description: "Compute over explicit version-pinned arrays. count(field) counts non-null values. Numeric operations report exclusions. resultArtifact stores full output; nextRead reads omitted values. Coverage separates stored input, processing and returned data.",
    inputSchema: obj(["source", "tables", "queries"], { source: sourceSchema(true), tables: tablesSchema,
      queries: { type: "array", minItems: 1, maxItems: 20, items: obj(["operation"], {
        operation: { type: "string", enum: ["count", "sum", "average", "min", "max"] }, field: { type: "string", minLength: 1, maxLength: 512 },
        groupBy: { type: "string", minLength: 1, maxLength: 512 }, order: { enum: ["asc", "desc"] }, maxGroups: int(1, 500),
        where: { type: "array", maxItems: 20, items: obj(["field", "equals"], { field: { type: "string", minLength: 1, maxLength: 512 }, equals: { type: ["string", "number", "boolean", "null"] } }) },
      }) } }),
    parse: value => parse(value, true),
    execute: async (context, value) => {
      const input = value as Input, exec = scoped(executor, context), data = await load(exec, input);
      const rows = data.tables.flatMap(t => t.records);
      const full = input.queries!.map((query, queryIndex) => {
        const fields = [query.field, query.groupBy, ...(query.where ?? []).map(f => f.field)].filter((v): v is string => v !== undefined);
        for (const table of data.tables) for (const f of fields) if (!table.fields.includes(f)) throw badRequest("Field " + JSON.stringify(f) + " is absent from selected table " + table.selection.pointer);
        const matched = rows.filter(row => (query.where ?? []).every(f => Object.hasOwn(row, f.field) && row[f.field] === f.equals));
        const base = { queryIndex, ...query, inputRecordCount: rows.length, matchedRecordCount: matched.length };
        if (query.groupBy === undefined) return { ...base, ...calculate(query, matched) };
        const groups = new Map<string, { value: unknown; valueState: "missing" | "present"; rows: Record<string, unknown>[] }>();
        for (const row of matched) {
          const present = Object.hasOwn(row, query.groupBy), value = present ? row[query.groupBy] : null;
          if (!scalar(value)) throw badRequest("groupBy requires JSON scalar values");
          const key = String(present) + ":" + typeof value + ":" + JSON.stringify(value);
          const group = groups.get(key) ?? { value, valueState: present ? "present" : "missing", rows: [] }; group.rows.push(row); groups.set(key, group);
        }
        const values = [...groups.values()].map(group => ({ group: group.value, valueState: group.valueState, ...calculate(query, group.rows) }));
        values.sort((a, b) => {
          if (a.value === null || b.value === null) return a.value === b.value ? 0 : a.value === null ? 1 : -1;
          return (query.order === "asc" ? 1 : -1) * (a.value - b.value) || JSON.stringify(a.group).localeCompare(JSON.stringify(b.group));
        });
        return { ...base, groups: values, groupCount: values.length };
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
        ...full.flatMap((r, i) => ("groups" in r ? r.groups : [r]).some(p => "nonNumericCount" in p && p.nonNumericCount > 0)
          ? ["Query " + i + " excludes non-numeric values; inspect exclusion counts."] : [])];
      const content = JSON.stringify({ schema: "agentloop.tableComputationData/v1", source: data.source, tables: input.tables,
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
      return { schema: "agentloop.tableComputation/v1", source: data.source, tables: input.tables, coverage: cov, results: pagedResults, resultArtifact, caveats,
        evidenceReceipt: { ...evidence, receiptId: digest, facts: [{ kind: "table_computation", coverage: cov, resultArtifact }] } };
    },
  }];
}
