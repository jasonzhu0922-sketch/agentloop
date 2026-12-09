import { AppError, badRequest } from "../shared/errors.ts";

/** Produced at the parser/validator boundary, never inferred from error prose. */
export interface PlanDiagnostic {
  readonly code: string;
  readonly stage: "parse" | "compile" | "admission";
  readonly path: string;
  readonly pointer: string;
  readonly expected: string;
  readonly actualType: string;
  readonly allowedPaths: readonly string[];
  /** Validator-selected collection member may be removed, retaining every sibling. */
  readonly removable?: boolean;
}

export function planDiagnostic(path: string, value: unknown, expected: string, allowedPaths: readonly string[] = [path]): PlanDiagnostic {
  return { code: "INVALID_PLAN_FIELD", stage: "parse", path,
    pointer: "/" + path.replace(/\[(\d+)\]/gu, ".$1").split(".").map(key => key.replaceAll("~", "~0").replaceAll("/", "~1")).join("/"),
    expected, actualType: value === null ? "null" : Array.isArray(value) ? "array" : typeof value, allowedPaths };
}

/** Parser paths retain exact property names, including dots and pointer escapes. */
export function planDiagnosticAt(parts: readonly PropertyKey[], value: unknown, expected: string): PlanDiagnostic {
  const path = parts.map((part, index) => typeof part === "number" ? `[${part}]` : `${index ? "." : ""}${String(part)}`).join("");
  return { ...planDiagnostic(path, value, expected),
    pointer: "/" + parts.map(key => String(key).replaceAll("~", "~0").replaceAll("/", "~1")).join("/") };
}

export function parsePlanField<T>(path: string, value: unknown, expected: string, parse: () => T, allowedPaths?: readonly string[]): T {
  try { return parse(); }
  catch (error) {
    if (!(error instanceof AppError) || error.details?.planDiagnostics !== undefined) throw error;
    throw new AppError(error.code, error.message, error.status, { ...error.details,
      planDiagnostics: [planDiagnostic(path, value, expected, allowedPaths)] });
  }
}

/** Collect independent shape errors together; semantic validation still follows. */
export function assertPlanFields(checks: readonly { path: string; value: unknown; expected: string; valid: boolean; allowedPaths?: readonly string[] }[]): void {
  const invalid = checks.filter(check => !check.valid);
  if (invalid.length) throw badRequest(invalid.map(check => `${check.path} must be ${check.expected}`).join("; "), {
    planDiagnostics: invalid.map(check => planDiagnostic(check.path, check.value, check.expected, check.allowedPaths)),
  });
}

export function readPlanDiagnostics(details: Readonly<Record<string, unknown>> | undefined): readonly PlanDiagnostic[] | undefined {
  const value = details?.planDiagnostics;
  return Array.isArray(value) && value.every(item => item && typeof item.path === "string" && typeof item.pointer === "string"
    && Array.isArray(item.allowedPaths) && item.allowedPaths.every((path: unknown) => typeof path === "string")
    && (item.removable === undefined || typeof item.removable === "boolean")) ? value : undefined;
}

export const PLAN_FIELD_CORRECTION_TOOL = {
  name: "submit_plan_field_correction",
  description: "Correct only diagnosed JSON pointers in the rejected versioned draft. Provide value to replace that field, or remove=true to delete an optional field or a collection member explicitly marked removable. Array indices refer to the original candidate. Every other decision is retained exactly; the merged candidate is compiled and admitted again.",
  inputSchema: { type: "object", additionalProperties: false, required: ["expectedRevision", "edits"], properties: {
    expectedRevision: { type: "integer", minimum: 1 },
    edits: { type: "array", minItems: 1, maxItems: 100, items: { type: "object", additionalProperties: false,
      required: ["pointer"], properties: { pointer: { type: "string" }, value: {}, remove: { type: "boolean" } } } },
  } },
} as const;

/** Only validator-selected fields can be edited. Array removal requires an
 * explicit diagnostic and uses original indices, never shifting later edits. */
export function applyPlanFieldEdits(candidate: unknown, revision: number, diagnostics: readonly PlanDiagnostic[], value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw badRequest("Expected plan field correction");
  const record = value as Record<string, unknown>;
  if (record.expectedRevision !== revision || Object.keys(record).some(key => !["expectedRevision", "edits"].includes(key))
    || !Array.isArray(record.edits) || !record.edits.length || record.edits.length > 100) throw badRequest("Invalid or stale plan field correction");
  const allowed = new Set(diagnostics.filter(item => item.allowedPaths.includes(item.path)).map(item => item.pointer));
  const removable = new Set(diagnostics.filter(item => item.removable && item.allowedPaths.includes(item.path)).map(item => item.pointer));
  const removableArrayParents = new Map<string, Set<number>>();
  for (const pointer of removable) {
    const match = /^(.*)\/(0|[1-9]\d*)$/u.exec(pointer);
    if (!match) continue;
    const indices = removableArrayParents.get(match[1]!) ?? new Set<number>();
    indices.add(Number(match[2]));
    removableArrayParents.set(match[1]!, indices);
  }
  const seen = new Set<string>();
  const copy = structuredClone(candidate);
  const removals: { parent: unknown[]; index: number }[] = [];
  for (const edit of record.edits) {
    const parentArrayRemoval = typeof edit?.pointer === "string" ? removableArrayParents.get(edit.pointer) : undefined;
    if (!edit || typeof edit !== "object" || Object.keys(edit).some(key => !["pointer", "value", "remove"].includes(key))
      || edit.remove !== undefined && typeof edit.remove !== "boolean"
      || (edit.remove === true ? Object.hasOwn(edit, "value") : !Object.hasOwn(edit, "value"))
      || (!allowed.has(edit.pointer) && parentArrayRemoval === undefined) || [...seen].some(pointer => pointer === edit.pointer
        || pointer.startsWith(edit.pointer + "/") || edit.pointer.startsWith(pointer + "/"))) throw badRequest("Correction changes an undeclared field");
    seen.add(edit.pointer);
    const parts = (edit.pointer as string).slice(1).split("/").map(part => part.replaceAll("~1", "/").replaceAll("~0", "~"));
    if (parts.some(key => !key || ["__proto__", "prototype", "constructor"].includes(key))) throw badRequest("Invalid correction pointer");
    let parent = copy as Record<string, unknown>;
    for (const key of parts.slice(0, -1)) {
      if (!parent || typeof parent !== "object" || !Object.hasOwn(parent, key)) throw badRequest("Correction parent does not exist");
      parent = parent[key] as Record<string, unknown>;
    }
    if (!parent || typeof parent !== "object") throw badRequest("Correction parent is not an object");
    const key = parts.at(-1)!;
    if (parentArrayRemoval !== undefined) {
      const array = parent[key];
      if (Array.isArray(parent) || !Array.isArray(array) || parentArrayRemoval.size !== array.length
        || array.some((_, index) => !parentArrayRemoval.has(index))) {
        throw badRequest("Correction cannot replace an array containing undiagnosed members");
      }
      if (edit.remove === true) delete parent[key];
      else if (Array.isArray(edit.value) && edit.value.length === 0) parent[key] = [];
      else throw badRequest("A diagnosed removable array may only be cleared or removed as a whole");
      continue;
    }
    if (Array.isArray(parent) && (!/^(0|[1-9]\d*)$/u.test(key) || Number(key) >= parent.length)) throw badRequest("Correction cannot resize arrays");
    if (edit.remove === true) {
      if (Array.isArray(parent)) {
        if (!removable.has(edit.pointer)) throw badRequest("Correction cannot remove this array element");
        removals.push({ parent, index: Number(key) });
      } else delete parent[key];
    } else parent[key] = structuredClone(edit.value);
  }
  for (const { parent, index } of removals.sort((a, b) => b.index - a.index)) parent.splice(index, 1);
  return copy;
}
