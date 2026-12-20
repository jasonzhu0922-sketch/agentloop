import { AppError } from "../shared/errors.ts";
import type { ModelInvocation } from "../runtime/contracts.ts";

/** Untrusted model output, retained verbatim for repair, never an assessment. */
export interface AssessmentRepairState {
  readonly draft: unknown;
  readonly validationError: string;
  readonly validationDetails?: Readonly<Record<string, unknown>>;
}

const ROOT_FIELDS = ["criteria", "skills", "claimDependencies", "feedback", "failedBoundary", "concernResolutions"] as const;
const RESULT_ROOT_FIELDS = ["criteria", "feedback", "repairPrerequisite"] as const;
const rootFields = (state: AssessmentRepairState): readonly string[] => state.validationDetails?.expectedProtocol === "result-context-v1" ? RESULT_ROOT_FIELDS : ROOT_FIELDS;
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const stable = (value: any): any => Array.isArray(value) ? value.map(stable)
  : object(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;

/** Shape only. Never decode a string/wrapper into an approved assessment. */
export function assessmentRootIssue(value: unknown, fields: readonly string[] = ROOT_FIELDS): Readonly<Record<string, unknown>> | undefined {
  const unexpectedFields = object(value) ? Object.keys(value).filter(key => !fields.includes(key)) : [];
  if (object(value) && unexpectedFields.length === 0 && (Object.hasOwn(value, "criteria") || Object.hasOwn(value, "skills"))) return;
  return { repairScope: "root", expectedFields: fields,
    actualType: value === null ? "null" : Array.isArray(value) ? "array" : typeof value,
    ...(unexpectedFields.length ? { unexpectedFields } : {}),
    instruction: `Resubmit one root JSON object using submit_assessment with ${fields.join(", ")} directly at the root. Preserve existing judgments; never wrap them in arguments or a JSON string.` };
}

/** Upgrade diagnostics from old checkpoints against their actual retained draft. */
export function assessmentRepairDetails(state: AssessmentRepairState): Readonly<Record<string, unknown>> | undefined {
  const root = assessmentRootIssue(state.draft, rootFields(state));
  if (root) return { ...state.validationDetails, ...root };
  for (const field of (rootFields(state) === RESULT_ROOT_FIELDS ? ["criteria"] : ["criteria", "skills"])) if (!Array.isArray((state.draft as Record<string, unknown>)[field])) {
    return { ...state.validationDetails, repairScope: "field", field, expectedType: "array",
      actualType: (state.draft as Record<string, unknown>)[field] === null ? "null" : typeof (state.draft as Record<string, unknown>)[field] };
  }
  return state.validationDetails;
}

export function assessmentRepairFingerprint(state: AssessmentRepairState): string {
  return JSON.stringify(stable({ draft: state.draft, validationError: state.validationError,
    details: assessmentRepairDetails(state), path: assessmentRepairPath(state) }));
}

export function sameAssessmentValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(stable(left)) === JSON.stringify(stable(right));
}

export function assessmentRepairPath(state: AssessmentRepairState): string | undefined {
  const details = assessmentRepairDetails(state);
  if (details?.repairScope === "root") return;
  // Anchored legacy compatibility only. New validation supplies an exact field;
  // a combined error must never choose its first word as the repair target.
  const field = typeof details?.field === "string" ? details.field
    : state.validationError.match(/^(?:Invalid assessment: )?((?:criteria|skills|claimDependencies|concernResolutions|failedBoundary)(?:\[\d+\]|\.[A-Za-z]+)*)\s+(?!and\b)/)?.[1];
  if (!field || !/^(criteria|skills|claimDependencies|concernResolutions|failedBoundary)(?:\[\d+\]|\.[A-Za-z]+)*$/.test(field)) return;
  return "/" + field.replace(/\[(\d+)\]/g, ".$1").split(".").join("/");
}

export function assessmentRepairTool(state: AssessmentRepairState, submission?: ModelInvocation["tools"][number]): ModelInvocation["tools"][number] | undefined {
  const path = assessmentRepairPath(state);
  if (!path || state.draft === null || typeof state.draft !== "object" || Array.isArray(state.draft)) return;
  let schema: any = submission?.inputSchema;
  for (const part of path.slice(1).split("/")) {
    if (schema?.anyOf) schema = schema.anyOf.find((branch: any) => /^\d+$/.test(part) ? branch.items : branch.properties?.[part]);
    schema = /^\d+$/.test(part) ? schema?.items : schema?.properties?.[part];
  }
  // Missing schema is not permission to replace an arbitrary tree. A malformed
  // checkpoint path needs root resubmission instead of an unconstrained patch.
  if (submission && !schema) return;
  return { name: "repair_assessment", strict: true,
    description: "Correct only the rejected field of the retained assessment. All other fields and judgments are preserved by Runtime. The replacement is JSON text, not executable code. Runtime revalidates the entire assessment. Required replacement schema: " + JSON.stringify(schema ?? {}),
    inputSchema: { type: "object", additionalProperties: false, required: ["path", "replacementJson"], properties: {
      path: { type: "string", enum: [path] },
      replacementJson: { type: "string", description: "JSON encoding of the corrected field value matching its required schema. Preserve real judgments, claims, dependencies and evidence; empty values are valid only when the field's semantics and supplied facts allow them." },
    } },
  };
}

export function applyAssessmentRepair(state: AssessmentRepairState, value: unknown): unknown {
  const expected = assessmentRepairPath(state);
  const patch = value as Record<string, unknown> | null;
  if (!expected || !patch || patch.path !== expected || typeof patch.replacementJson !== "string") {
    throw new AppError("ASSESSMENT_ERROR", "Assessment repair must replace exactly the reported field", 422);
  }
  let replacement: unknown;
  try { replacement = JSON.parse(patch.replacementJson); }
  catch { throw new AppError("ASSESSMENT_ERROR", "Assessment repair replacementJson must contain valid JSON", 422); }
  const draft = structuredClone(state.draft) as Record<string, unknown>;
  const parts = expected.slice(1).split("/");
  let parent: any = draft;
  for (const part of parts.slice(0, -1)) {
    if (!parent || typeof parent !== "object" || !Object.hasOwn(parent, part)) {
      throw new AppError("ASSESSMENT_ERROR", "Assessment repair parent is absent; resubmit the original structure", 422);
    }
    parent = parent[part];
  }
  if (!parent || typeof parent !== "object") throw new AppError("ASSESSMENT_ERROR", "Assessment repair parent must be an object", 422);
  parent[parts.at(-1)!] = replacement;
  return draft;
}

/** Legacy adapters may still submit a whole object. Accept it only when its
 * sole change is at the same authorized field; production requests force the
 * patch tool. This preserves the old adapter interface without allowing a
 * retry to silently alter unrelated judgments. */
export function checkedAssessmentResubmission(state: AssessmentRepairState, submitted: unknown): unknown {
  const path = assessmentRepairPath(state)!;
  let replacement: any = submitted;
  for (const part of path.slice(1).split("/")) replacement = replacement?.[part];
  if (replacement === undefined) throw new AppError("ASSESSMENT_ERROR", "Assessment repair must supply the reported field", 422);
  const repaired = applyAssessmentRepair(state, { path, replacementJson: JSON.stringify(replacement) });
  if (JSON.stringify(stable(repaired)) !== JSON.stringify(stable(submitted)))
    throw new AppError("ASSESSMENT_ERROR", "Assessment repair cannot change unrelated fields or substantive judgments", 422);
  return repaired;
}

/** Moving a wrapper to the root does not authorize rewriting fields already
 * present at the root. Any remaining local defect is repaired on its own turn. */
export function checkedAssessmentRootResubmission(state: AssessmentRepairState, submitted: unknown): unknown {
  const issue = assessmentRootIssue(submitted, rootFields(state));
  if (issue) throw new AppError("ASSESSMENT_ERROR", "Root structure repair must submit a direct assessment object", 422,
    { ...issue, rootRepairRejected: true });
  if (!object(state.draft) || !object(submitted)) return submitted;
  const hasRootShape = (field: string, value: unknown) => field === "feedback" || field === "repairPrerequisite" ? typeof value === "string"
    : field === "failedBoundary" ? value === null || object(value) : Array.isArray(value);
  for (const field of rootFields(state)) if (Object.hasOwn(state.draft, field) && hasRootShape(field, state.draft[field])
    && JSON.stringify(stable(state.draft[field])) !== JSON.stringify(stable(submitted[field]))) {
    throw new AppError("ASSESSMENT_ERROR", "Root structure repair cannot change retained assessment fields", 422, {
      repairScope: "root", rootRepairRejected: true, preservedField: field,
    });
  }
  return submitted;
}
