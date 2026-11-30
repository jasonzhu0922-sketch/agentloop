import { isDeepStrictEqual } from "node:util";
import type { JsonSchema } from "../runtime/contracts.ts";
import { badRequest } from "../shared/errors.ts";

const TYPES = new Set(["string", "number", "integer", "boolean", "object", "array"]);
const COMMON = ["type", "description", "enum"];
const KEYWORDS: Record<string, readonly string[]> = {
  string: ["minLength", "maxLength"], number: ["minimum", "maximum"], integer: ["minimum", "maximum"],
  boolean: [], object: ["properties", "required", "additionalProperties", "minProperties", "maxProperties"],
  array: ["items", "minItems", "maxItems"],
};
export function assertSkillInputSchema(value: unknown, path: string, depth = 0): asserts value is JsonSchema {
  if (depth > 12 || !isRecord(value) || !TYPES.has(String(value.type))) throw new Error(`${path}: expected a supported typed JSON Schema (maximum depth 12)`);
  const type = value.type as string;
  for (const key of Object.keys(value)) if (![...COMMON, ...KEYWORDS[type]!].includes(key)) throw new Error(`${path}/${pointerToken(key)}: unsupported schema keyword`);
  if (value.description !== undefined && typeof value.description !== "string") throw new Error(`${path}/description: expected string`);
  for (const key of ["minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties"]) {
    if (value[key] !== undefined && (!Number.isSafeInteger(value[key]) || (value[key] as number) < 0)) throw new Error(`${path}/${key}: expected nonnegative safe integer`);
  }
  for (const key of ["minimum", "maximum"]) if (value[key] !== undefined && (typeof value[key] !== "number" || !Number.isFinite(value[key]))) throw new Error(`${path}/${key}: expected finite number`);
  for (const [min, max] of [["minimum", "maximum"], ["minLength", "maxLength"], ["minItems", "maxItems"], ["minProperties", "maxProperties"]]) {
    if (typeof value[min!] === "number" && typeof value[max!] === "number" && (value[min!] as number) > (value[max!] as number)) throw new Error(`${path}: ${min} exceeds ${max}`);
  }
  if (value.enum !== undefined && (!Array.isArray(value.enum) || value.enum.length === 0 || value.enum.length > 64)) throw new Error(`${path}/enum: expected 1-64 values`);
  if (type === "object") {
    if (!isRecord(value.properties) || value.additionalProperties !== false) throw new Error(`${path}: objects require properties and additionalProperties=false`);
    if (!Array.isArray(value.required) || value.required.some(key => typeof key !== "string" || !Object.hasOwn(value.properties as object, key)) || new Set(value.required).size !== value.required.length) throw new Error(`${path}/required: expected unique declared property names`);
    for (const [key, schema] of Object.entries(value.properties)) assertSkillInputSchema(schema, `${path}/properties/${pointerToken(key)}`, depth + 1);
  }
  if (type === "array") assertSkillInputSchema(value.items, `${path}/items`, depth + 1);
  if (Array.isArray(value.enum) && value.enum.some((entry, index, entries) => entries.slice(0, index).some(other => isDeepStrictEqual(entry, other)))) throw new Error(`${path}/enum: duplicate value`);
  for (const entry of (value.enum as unknown[] | undefined) ?? []) {
    const { enum: ignored, ...withoutEnum } = value;
    try { validateSkillInput(entry, withoutEnum, path); } catch { throw new Error(`${path}/enum: value does not satisfy schema`); }
  }
}

export function validateSkillInput(value: unknown, schema: JsonSchema, path = ""): void {
  const type = schema.type as string;
  const valid = type === "object" ? isRecord(value) : type === "array" ? Array.isArray(value)
    : type === "integer" ? Number.isSafeInteger(value)
    : type === "number" ? typeof value === "number" && Number.isFinite(value) && (Number.isInteger(value) ? Number.isSafeInteger(value) : true)
    : typeof value === type;
  if (!valid) fail(path, "type", type, value === undefined ? "missing" : value === null ? "null" : Array.isArray(value) ? "array" : typeof value);
  if (schema.enum !== undefined && !(schema.enum as unknown[]).some(item => isDeepStrictEqual(item, value))) fail(path, "enum", type);
  if (type === "object") {
    const record = value as Record<string, unknown>;
    const properties = schema.properties as Record<string, JsonSchema>;
    for (const key of schema.required as string[]) if (!Object.hasOwn(record, key)) fail(`${path}/${pointerToken(key)}`, "required", properties[key]!.type as string, "missing");
    for (const key of Object.keys(record)) {
      if (!Object.hasOwn(properties, key)) fail(`${path}/${pointerToken(key)}`, "additional_property");
      validateSkillInput(record[key], properties[key]!, `${path}/${pointerToken(key)}`);
    }
    bounds(Object.keys(record).length, schema, "minProperties", "maxProperties", path);
  }
  if (type === "array") {
    bounds((value as unknown[]).length, schema, "minItems", "maxItems", path);
    (value as unknown[]).forEach((item, index) => validateSkillInput(item, schema.items as JsonSchema, `${path}/${index}`));
  }
  if (type === "string") bounds(Array.from(value as string).length, schema, "minLength", "maxLength", path);
  if (type === "number" || type === "integer") bounds(value as number, schema, "minimum", "maximum", path);
}
function bounds(value: number, schema: JsonSchema, min: string, max: string, path: string): void {
  if (typeof schema[min] === "number" && value < schema[min]) fail(path, min);
  if (typeof schema[max] === "number" && value > schema[max]) fail(path, max);
}
function fail(path: string, keyword: string, expectedType?: string, actualType?: string): never {
  throw badRequest(`Invalid parameter at ${path || "/"}: ${keyword}`, {
    code: "invalid_tool_argument", phase: "prepare", path, keyword,
    ...(expectedType === undefined ? {} : { expectedType }), ...(actualType === undefined ? {} : { actualType }),
    executionReceipt: { schema: "agentloop.commandExecutionReceipt/v1", startState: "not_started", completionState: "not_started", effectScope: "none" },
  });
}
export function pointerToken(value: string): string { return value.replace(/~/gu, "~0").replace(/\//gu, "~1"); }
function isRecord(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
