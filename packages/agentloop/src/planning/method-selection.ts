import { z } from "zod";
import type { ModelToolDefinition } from "../shared/model-tool-definition.ts";
import { applyPlanFieldEdits, boundedPlanDiagnostics, planDiagnosticAt, type PlanDiagnostic } from "./plan-diagnostics.ts";

const skillSelectionIds = (minimum: 0 | 1) => z.array(z.string().trim().min(1).max(128)).min(minimum).max(20)
  .refine(ids => new Set(ids).size === ids.length, "Select each Skill once");
export const selectionSchema = z.strictObject({
  skillIds: skillSelectionIds(0).default([]).describe("IDs from skills for specialized workflows. Use [] when direct tools suffice."),
  capabilityIds: z.array(z.string().trim().min(1)).refine(ids => new Set(ids).size === ids.length).default([])
    .describe("IDs from capabilities needed to perform the task or obtain evidence, even when the user names no provider. Use [] if none are needed."),
});
const selectMethods: ModelToolDefinition = {
  name: "select_methods",
  description: "Choose additional methods only. Required bindings are already applied. Supply every offered array, using [] for none.",
  inputSchema: z.toJSONSchema(selectionSchema, { target: "draft-7" }),
};

export type MethodSelection = z.output<typeof selectionSchema>;
export const methodKeys = selectionSchema.keyof().options;
type MethodKey = keyof MethodSelection;
export interface MethodDraft {
  candidate: MethodSelection;
  diagnostics: readonly PlanDiagnostic[];
  revision: number;
  remainingConflicts: number;
  conflictCounts?: Record<string, number>;
}

export type StoppedMethods = MethodDraft & { reason: "no_progress" | "correction_budget" };

/** A rejected array is indivisible. Its valid members are repair context,
 * never a decision. Closed siblings still need the current catalog check. */
export function independentMethods(draft: Pick<MethodDraft, "candidate" | "diagnostics">): Partial<MethodSelection> {
  const result: Partial<MethodSelection> = {};
  for (const key of methodKeys) {
    if (!draft.diagnostics.some(issue => issue.allowedPaths.includes(key))) result[key] = draft.candidate[key];
  }
  return result;
}

/** Track the full conflict count even when only samples fit in the event. */
export function methodDraft({ candidate, diagnostics }: ReturnType<typeof checkMethods>, previous?: MethodDraft): MethodDraft {
  const issues = boundedPlanDiagnostics([
    ...methodKeys.flatMap(key => diagnostics.filter(d => d.allowedPaths.includes(key)).slice(0, 7)),
    ...diagnostics.filter(d => !d.allowedPaths.length).slice(0, 2),
  ]) ?? [];
  const conflictCounts: Record<string, number> = {};
  for (const d of diagnostics) {
    const key = JSON.stringify([d.code, ...d.allowedPaths]);
    conflictCounts[key] = (conflictCounts[key] ?? 0) + 1;
  }
  return { candidate, diagnostics: issues, conflictCounts, revision: (previous?.revision ?? 0) + 1, remainingConflicts: diagnostics.length };
}

export function methodProgress(previous: MethodDraft, next: MethodDraft) {
  // Count by rule and editable decision before bounding diagnostic samples.
  if (!next.remainingConflicts) return previous.remainingConflicts > 0;
  return next.remainingConflicts < previous.remainingConflicts && !!previous.conflictCounts && !!next.conflictCounts
    && Object.entries(next.conflictCounts).every(([key, count]) => count <= (previous.conflictCounts![key] ?? 0));
}

function openFields(ids: MethodSelection, draft?: MethodDraft) {
  return methodKeys.filter(key => ids[key].length && (!draft || draft.diagnostics.some(d => d.allowedPaths.includes(key))));
}

export function selectionTool(ids: MethodSelection, draft?: MethodDraft): ModelToolDefinition {
  const schema = structuredClone(selectMethods.inputSchema) as Record<string, any>;
  const fields = openFields(ids, draft);
  schema.required = fields;
  for (const key of methodKeys) {
    if (!fields.includes(key)) delete schema.properties[key];
    else {
      const field = schema.properties[key];
      delete field.default;
      field.items.enum = ids[key];
      field.uniqueItems = true;
    }
  }
  return { ...selectMethods, inputSchema: schema, ...(draft && { description: fields.length
    ? "Replace each offered array in full. Use [] for none. Other decisions are retained."
    : "Submit {} to remove the invalid extra fields. All valid choices and required bindings remain." }) };
}

/** The validator owns the editable decision. Preserve item locations for
 * diagnostics, but replace a selection as one array, never by set union. */
export function checkMethods(value: unknown, ids: MethodSelection,
  fixed: MethodSelection = { skillIds: [], capabilityIds: [] }, draft?: MethodDraft) {
  const candidate: MethodSelection = { skillIds: [], capabilityIds: [] };
  const diagnostics: PlanDiagnostic[] = [];
  const fields = openFields(ids, draft);
  const record = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  const extra = record && Object.keys(record).some(key => !methodKeys.some(name => name === key));
  if (!record || extra) diagnostics.push({ ...planDiagnosticAt([], value, "Submit only the fields in select_methods."),
    code: "METHOD_SHAPE", allowedPaths: [] });
  let redundant = 0;
  const submitted = { ...record };
  for (const key of methodKeys) {
    if (!Object.hasOwn(submitted, key)) continue;
    const array = submitted[key];
    if (Array.isArray(array)) {
      if (!ids[key].length && !array.length) redundant++;
      // Retain indices until validation. Never normalize names or aliases.
      redundant += array.filter(id => fixed[key].includes(id)).length;
    }
    if (draft && !fields.includes(key) && !(Array.isArray(array)
      && (!ids[key].length || array.length > 0) && array.every(id => fixed[key].includes(id)))) {
      diagnostics.push({ ...planDiagnosticAt([key], array, "Omit this field. Only the offered decisions may change."),
        code: "METHOD_CLOSED", allowedPaths: [] });
    }
  }
  const permitted = fields.map(key => planDiagnosticAt([key], undefined, "Replace this selection"));
  const merged = draft && fields.length ? applyPlanFieldEdits(draft.candidate, draft.revision, permitted, {
    expectedRevision: draft.revision, edits: fields.map(key => ({ pointer: "/" + key, value: submitted[key] })),
  }) as Record<string, unknown> : draft?.candidate ?? submitted;
  for (const key of methodKeys) {
    const raw = merged[key];
    const issue = (code: string, actual: unknown, expected: string, index?: number) => diagnostics.push({
      ...planDiagnosticAt(index === undefined ? [key] : [key, index], actual, expected), code, allowedPaths: [key],
      ...(typeof actual === "string" && { actualType: "string(length=" + actual.length + ")" }),
    });
    if (!Array.isArray(raw)) {
      if (raw !== undefined || ids[key].length) issue(raw === undefined ? "METHOD_MISSING" : "METHOD_SHAPE", raw,
        ids[key].length ? "Submit an array of offered IDs or [] for none." : "Omit this field.");
      continue;
    }
    const seen = new Set<string>();
    const offered = new Set(ids[key]);
    for (const [index, id] of raw.entries()) {
      if (fixed[key].includes(id)) continue;
      if (!offered.has(id)) {
        const other = key === "skillIds" ? "capabilityIds" : "skillIds";
        issue(ids[other].includes(id) || fixed[other].includes(id) ? "METHOD_WRONG_CATEGORY" : "METHOD_OUTSIDE", id,
          ids[key].length ? "ID outside current candidates. Replace with an offered ID or omit the item." : "ID outside current candidates. Omit this field.", index);
      } else if (seen.has(id)) issue("METHOD_DUPLICATE", id, "Select each ID once.", index);
      else {
        seen.add(id);
        candidate[key].push(id);
      }
    }
    if (!selectionSchema.shape[key].safeParse(candidate[key]).success) issue("METHOD_SHAPE", raw, "Respect the selection limits in the schema.");
  }
  return { candidate, diagnostics, redundant };
}
