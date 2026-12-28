import type { JsonSchema, ModelToolCall, ModelToolDefinition } from "./contracts.ts";

function record(value: unknown): value is JsonSchema {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// JSON.parse discards duplicate names (including escaped aliases). Count member
// separators outside strings and compare with the surviving own properties.
function memberCount(text: string) {
  let quoted = false, count = 0;
  for (let i = 0; i < text.length; i++) {
    if (quoted && text[i] === "\\") i++;
    else if (text[i] === '"') quoted = !quoted;
    else if (!quoted && text[i] === ":") count++;
  }
  return count;
}

function decode(text: string, type: unknown): unknown {
  if (type !== "object" && type !== "array" || !text.trimStart().startsWith(type === "array" ? "[" : "{")) return text;
  try {
    let members = 0;
    const value = JSON.parse(text, (_key: string, item: unknown, context?: { source?: string }) => {
      if (record(item)) members += Object.keys(item).length;
      // Node 26 provides the original token. Skip noncanonical numbers too:
      // recovering an object is not permission to round the provider's values.
      if (typeof item === "number" && (!Number.isFinite(item) || Number.isInteger(item) && !Number.isSafeInteger(item)
          || String(item) !== context?.source)) throw new Error("Uncertain number");
      return item;
    });
    return members === memberCount(text) ? value : text;
  } catch {
    return text;
  }
}

// Only eliminate impossible alternatives. Never select a branch by trying
// conversions, field names from a particular tool, or order in the schema.
function possible(branch: unknown, value: JsonSchema): boolean {
  if (!record(branch)) return branch !== false;
  if (Array.isArray(branch.required) && branch.required.some(k => typeof k === "string" && !Object.hasOwn(value, k))) return false;
  const fields = record(branch.properties) ? branch.properties : {};
  for (const [key, item] of Object.entries(value)) {
    if (!Object.hasOwn(fields, key)) {
      if (branch.additionalProperties === false && !branch.patternProperties) return false;
      continue;
    }
    const field = fields[key];
    if (typeof item !== "string" || !record(field)) continue;
    if (typeof field.const === "string" && field.const !== item) return false;
    if (Array.isArray(field.enum) && field.enum.every(v => typeof v === "string") && !field.enum.includes(item)) return false;
  }
  return true;
}

export function decodeToolContainers<T extends ModelToolCall>(call: T, tools: readonly ModelToolDefinition[]) {
  const offered = tools.filter(t => t.name === call.name);
  let count = 0;
  function visit(value: unknown, schema: unknown, depth: number): unknown {
    if (!record(schema) || depth > 32) return value;
    if (depth && typeof value === "string") {
      const restored = decode(value, schema.type);
      if (restored === value) return value;
      count++;
      value = restored;
    }
    if (Array.isArray(value)) {
      if (!record(schema.items) || schema.prefixItems) return value;
      return value.map(item => visit(item, schema.items, depth + 1));
    }
    if (!record(value)) return value;
    const alternatives = schema.oneOf ?? schema.anyOf;
    let fields = record(schema.properties) ? schema.properties : {};
    if (Array.isArray(alternatives)) {
      const viable = alternatives.filter(branch => possible(branch, value as JsonSchema));
      if (viable.length !== 1 || !record(viable[0])) return value;
      // A parent declaration is unconditional. An empty branch property
      // merely admits a shared field (e.g. a time window).
      if (record(viable[0].properties)) fields = { ...viable[0].properties, ...fields };
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) =>
      [key, Object.hasOwn(fields, key) ? visit(item, fields[key], depth + 1) : item]));
  }
  const args = offered.length === 1 ? visit(call.arguments, offered[0].inputSchema, 0) : call.arguments;
  return { call: count ? { ...call, arguments: args } : call, count };
}
