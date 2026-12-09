import { isDeepStrictEqual } from "node:util";
import type { JsonSchema } from "../runtime/contracts.ts";
import { badRequest } from "../shared/errors.ts";

const TYPES = new Set(["null", "string", "number", "integer", "boolean", "object", "array"]);
const COMMON = ["type", "description", "enum", "$defs"];
const KEYWORDS: Record<string, readonly string[]> = {
  null: [], string: ["minLength", "maxLength"], number: ["minimum", "maximum"], integer: ["minimum", "maximum"],
  boolean: [], object: ["properties", "required", "additionalProperties", "minProperties", "maxProperties"],
  array: ["items", "minItems", "maxItems"],
};
function types(schema: JsonSchema): string[] { return Array.isArray(schema.type) ? schema.type as string[] : [schema.type as string]; }
function resolveRef(schema: JsonSchema, root: JsonSchema): JsonSchema {
  const seen = new Set<unknown>();
  while (schema.$ref !== undefined) {
    if (seen.has(schema)) throw new Error("Cyclic Skill schema alias");
    seen.add(schema);
    const ref = schema.$ref;
    if (typeof ref !== "string" || !ref.startsWith("#/") || /~(?![01])/u.test(ref)) throw new Error("Skill schema refs must be local JSON Pointers");
    let value: unknown = root;
    for (const token of ref.slice(2).split("/").map(part => part.replace(/~1/gu, "/").replace(/~0/gu, "~"))) {
      if (!isRecord(value) || !Object.hasOwn(value, token)) throw new Error("Unresolved Skill schema ref");
      value = value[token];
    }
    if (!isRecord(value)) throw new Error("Skill schema ref must resolve to a schema");
    schema = value;
  }
  return schema;
}
export function assertSkillInputSchema(value: unknown, path: string, depth = 0): asserts value is JsonSchema {
  const root = value as JsonSchema;
  function check(value: unknown, path: string, depth: number): void {
    if (depth > 12 || !isRecord(value)) throw new Error(`${path}: expected a supported typed JSON Schema (maximum depth 12)`);
    if (value.$ref !== undefined) {
      if (Object.keys(value).some(key => key !== "$ref" && key !== "description")) throw new Error(`${path}: refs cannot override their target`);
      const target = resolveRef(value, root);
      if (!types(target).length || types(target).some(type => !TYPES.has(type))) throw new Error(`${path}: ref must target a typed schema`);
      if (value.description !== undefined && typeof value.description !== "string") throw new Error(`${path}/description: expected string`);
      return;
    }
    const allowed = types(value);
    if (!allowed.length || allowed.some(type => !TYPES.has(type)) || new Set(allowed).size !== allowed.length) throw new Error(`${path}: unsupported schema type`);
    for (const key of Object.keys(value)) if (![...COMMON, ...allowed.flatMap(type => KEYWORDS[type]!)].includes(key)) throw new Error(`${path}/${pointerToken(key)}: unsupported schema keyword`);
    if (value.description !== undefined && typeof value.description !== "string") throw new Error(`${path}/description: expected string`);
    for (const key of ["minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties"]) {
      if (value[key] !== undefined && (!Number.isSafeInteger(value[key]) || (value[key] as number) < 0)) throw new Error(`${path}/${key}: expected nonnegative safe integer`);
    }
    for (const key of ["minimum", "maximum"]) if (value[key] !== undefined && (typeof value[key] !== "number" || !Number.isFinite(value[key]))) throw new Error(`${path}/${key}: expected finite number`);
    for (const [min, max] of [["minimum", "maximum"], ["minLength", "maxLength"], ["minItems", "maxItems"], ["minProperties", "maxProperties"]]) {
      if (typeof value[min!] === "number" && typeof value[max!] === "number" && (value[min!] as number) > (value[max!] as number)) throw new Error(`${path}: ${min} exceeds ${max}`);
    }
    if (value.enum !== undefined && (!Array.isArray(value.enum) || value.enum.length === 0 || value.enum.length > 64)) throw new Error(`${path}/enum: expected 1-64 values`);
    if (allowed.includes("object")) {
      if (!isRecord(value.properties) || !(value.additionalProperties === false || isRecord(value.additionalProperties))) throw new Error(`${path}: objects require properties and additionalProperties=false or an explicit schema`);
      if (!Array.isArray(value.required) || value.required.some(key => typeof key !== "string" || !Object.hasOwn(value.properties as object, key)) || new Set(value.required).size !== value.required.length) throw new Error(`${path}/required: expected unique declared property names`);
      for (const [key, schema] of Object.entries(value.properties)) check(schema, `${path}/properties/${pointerToken(key)}`, depth + 1);
      if (isRecord(value.additionalProperties)) check(value.additionalProperties, `${path}/additionalProperties`, depth + 1);
    }
    if (allowed.includes("array")) check(value.items, `${path}/items`, depth + 1);
    if (value.$defs !== undefined) {
      if (!isRecord(value.$defs)) throw new Error(`${path}/$defs: expected definitions`);
      for (const [key, schema] of Object.entries(value.$defs)) check(schema, `${path}/$defs/${pointerToken(key)}`, depth + 1);
    }
    if (Array.isArray(value.enum) && value.enum.some((entry, index, entries) => entries.slice(0, index).some(other => isDeepStrictEqual(entry, other)))) throw new Error(`${path}/enum: duplicate value`);
    for (const entry of (value.enum as unknown[] | undefined) ?? []) {
      const { enum: ignored, ...withoutEnum } = value;
      if (collectIssues(entry, withoutEnum, root, path).issues.length) throw new Error(`${path}/enum: value does not satisfy schema`);
    }
  }
  check(value, path, depth);
}

/** Rebase input-local refs when nesting a package schema in a named tool. */
export function materializeSkillInputSchema(schema: JsonSchema, inputName: string): JsonSchema {
  const visit = (value: JsonSchema): JsonSchema => Object.fromEntries(Object.entries(value).map(([key, item]) => {
    if (key === "$ref" && typeof item === "string") return [key, `#/properties/${pointerToken(inputName)}/${item.slice(2)}`];
    if ((key === "items" || key === "additionalProperties") && isRecord(item)) return [key, visit(item)];
    if ((key === "properties" || key === "$defs") && isRecord(item)) return [key, Object.fromEntries(Object.entries(item).map(([name, nested]) => [name, visit(nested as JsonSchema)]))];
    return [key, item];
  }));
  return visit(schema) as JsonSchema;
}

function matches(value: unknown, type: string): boolean {
  return type === "null" ? value === null : type === "object" ? isRecord(value) : type === "array" ? Array.isArray(value)
    : type === "integer" ? Number.isSafeInteger(value)
    : type === "number" ? typeof value === "number" && Number.isFinite(value) && (Number.isInteger(value) ? Number.isSafeInteger(value) : true)
    : typeof value === type;
}
function collectIssues(value: unknown, schema: JsonSchema, root: JsonSchema, path: string) {
  const issues: Record<string, unknown>[] = []; let visited = 0, truncated = false;
  const add = (path: string, keyword: string, details: Record<string, unknown> = {}) => {
    if (issues.length < 64) issues.push({ path, keyword, ...details }); else truncated = true;
  };
  const walk = (value: unknown, input: JsonSchema, path: string, depth: number): void => {
    if (depth > 128 || ++visited > 50_000) { add(path, "validation_budget"); return; }
    const schema = resolveRef(input, root), allowed = types(schema), type = allowed.find(type => matches(value, type));
    const expected = {...(schema.description ? {instruction:schema.description} : {}), expectedType: allowed.length === 1 ? allowed[0] : allowed,
      ...(schema.properties ? {allowed_fields: Object.keys(schema.properties as object), required_fields: schema.required} : {}),
      ...(schema.enum ? {allowed_values: schema.enum} : {})};
    if (!type) { add(path, "type", {...expected, actualType: value === undefined ? "missing" : value === null ? "null" : Array.isArray(value) ? "array" : typeof value}); return; }
    if (schema.enum !== undefined && !(schema.enum as unknown[]).some(item => isDeepStrictEqual(item, value))) add(path, "enum", expected);
    const bounds = (value: number, min: string, max: string) => {
      if (typeof schema[min] === "number" && value < schema[min]) add(path, min, {[min]:schema[min]});
      if (typeof schema[max] === "number" && value > schema[max]) add(path, max, {[max]:schema[max]});
    };
    if (type === "object") {
      const record = value as Record<string, unknown>, properties = schema.properties as Record<string, JsonSchema>;
      for (const key of schema.required as string[]) if (!Object.hasOwn(record, key)) add(`${path}/${pointerToken(key)}`, "required", {...expected, expectedType:properties[key]!.type, actualType:"missing"});
      for (const key of Object.keys(record)) {
        const target = Object.hasOwn(properties, key) ? properties[key] : (isRecord(schema.additionalProperties) ? schema.additionalProperties : undefined);
        if (!target) add(`${path}/${pointerToken(key)}`, "additional_property", expected);
        else walk(record[key], target, `${path}/${pointerToken(key)}`, depth + 1);
      }
      bounds(Object.keys(record).length, "minProperties", "maxProperties");
    }
    if (type === "array") {
      bounds((value as unknown[]).length, "minItems", "maxItems");
      for (const [index, item] of (value as unknown[]).entries()) {
        if (visited > 50_000) break;
        walk(item, schema.items as JsonSchema, `${path}/${index}`, depth + 1);
      }
    }
    if (type === "string") bounds(Array.from(value as string).length, "minLength", "maxLength");
    if (type === "number" || type === "integer") bounds(value as number, "minimum", "maximum");
  };
  walk(value, schema, path, 0);
  return {issues, truncated};
}
export function validateSkillInput(value: unknown, schema: JsonSchema, path = ""): void {
  const {issues, truncated} = collectIssues(value, schema, schema, path);
  if (!issues.length) return;
  const first = issues[0]!;
  throw badRequest(`Invalid parameter at ${first.path || "/"}: ${first.keyword}`, {
    code: "invalid_tool_argument", phase: "prepare", ...first, issues, issues_truncated: truncated,
    recovery:"repair_arguments", context_refresh_required:false,
    executionReceipt: { schema: "agentloop.commandExecutionReceipt/v1", startState: "not_started", completionState: "not_started", effectScope: "none" },
  });
}
export function pointerToken(value: string): string { return value.replace(/~/gu, "~0").replace(/\//gu, "~1"); }
function isRecord(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
