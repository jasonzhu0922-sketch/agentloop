import { badRequest } from "./errors.ts";

export type HumanLoopKind = "selection" | "input" | "confirmation" | "approval";
export type HumanLoopOrigin = "skill" | "tool" | "planner" | "assessor" | "recovery";
export type HumanLoopStatus = "open" | "answered" | "superseded" | "cancelled" | "expired";

export type HumanLoopResponseSchema =
  | { readonly type: "select"; readonly minSelections: number; readonly maxSelections: number; readonly options: readonly { readonly id: string; readonly label: string; readonly description?: string; readonly evidenceRefs?: readonly string[]; readonly identityRefs?: readonly string[] }[] }
  | { readonly type: "form"; readonly fields: readonly { readonly id: string; readonly label: string; readonly valueType: "text" | "textarea" | "date" | "number" | "file_ref" | "source_files"; readonly minFiles?: number; readonly maxFiles?: number; readonly required: boolean; readonly description?: string; readonly maxLength?: number }[] }
  | { readonly type: "confirm"; readonly acceptLabel: string; readonly rejectLabel: string; readonly requireReasonOnReject?: boolean };

export const dateRangeFields = [
  { id: "startDate", label: "开始日期（含）", valueType: "date", required: true },
  { id: "endDate", label: "结束日期（含）", valueType: "date", required: true },
] as const;

export interface HumanLoopRequirement {
  readonly kind: HumanLoopKind;
  readonly title: string;
  readonly prompt: string;
  readonly rationale: string;
  readonly evidenceRefs: readonly string[];
  readonly responseSchema: HumanLoopResponseSchema;
  readonly resume: { readonly mode: "continue_step" | "replan_step" | "recovery_review" | "run_input"; readonly targetStepId?: string };
}

/**
 * Returns a typed requirement only when it is safe to persist as a HIL
 * request. Runtime control-signal producers use this before a signal crosses
 * a compacted tool-result boundary.
 */
export function humanLoopRequirementFromUnknown(value: unknown): HumanLoopRequirement | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  try {
    validateRequirement(value as HumanLoopRequirement);
    return value as HumanLoopRequirement;
  } catch {
    return undefined;
  }
}

export function validateRequirement(value: HumanLoopRequirement): void {
  if (!["selection", "input", "confirmation", "approval"].includes(value.kind)) throw badRequest("Invalid Human-in-the-Loop kind");
  for (const text of [value.title, value.prompt, value.rationale]) if (typeof text !== "string" || !text.trim() || text.length > 10_000) throw badRequest("Human-in-the-Loop text is invalid");
  if (!Array.isArray(value.evidenceRefs) || value.evidenceRefs.length > 50 || value.evidenceRefs.some((x) => typeof x !== "string" || !x)) throw badRequest("Human-in-the-Loop evidenceRefs are invalid");
  const schema = value.responseSchema;
  if (!schema || !["select", "form", "confirm"].includes(schema.type)) throw badRequest("Human-in-the-Loop responseSchema is invalid");
  if (schema.type === "select" && (
    !Array.isArray(schema.options)
    || schema.options.length === 0
    || !Number.isInteger(schema.minSelections)
    || !Number.isInteger(schema.maxSelections)
    || schema.minSelections < 0
    || schema.maxSelections < schema.minSelections
    || schema.maxSelections > schema.options.length
    || schema.options.some((option) =>
      !option
      || typeof option.id !== "string"
      || !option.id
      || typeof option.label !== "string"
      || !option.label
      || (option.identityRefs !== undefined && (!Array.isArray(option.identityRefs)
        || option.identityRefs.some((ref: unknown) => typeof ref !== "string" || !ref)))
    )
  )) throw badRequest("Human-in-the-Loop select schema is invalid");
  if (schema.type === "form" && (!Array.isArray(schema.fields) || schema.fields.length === 0 || schema.fields.some((field) => !field || typeof field.id !== "string" || !field.id || typeof field.label !== "string" || !field.label || typeof field.required !== "boolean" || !["text", "textarea", "date", "number", "file_ref", "source_files"].includes(field.valueType)))) throw badRequest("Human-in-the-Loop form schema is invalid");
  if (schema.type === "form" && schema.fields.some(field => field.valueType === "source_files" && (
    !Number.isSafeInteger(field.minFiles ?? (field.required ? 1 : 0)) || !Number.isSafeInteger(field.maxFiles ?? 20)
    || (field.minFiles ?? (field.required ? 1 : 0)) < (field.required ? 1 : 0) || (field.maxFiles ?? 20) < 1 || (field.maxFiles ?? 20) > 20
    || (field.maxFiles ?? 20) < (field.minFiles ?? (field.required ? 1 : 0))))) throw badRequest("Invalid source file count");
  if (schema.type === "confirm" && (!schema.acceptLabel || !schema.rejectLabel)) throw badRequest("Human-in-the-Loop confirm schema is invalid");
  const resume = value.resume;
  if (!resume || !["continue_step", "replan_step", "recovery_review", "run_input"].includes(resume.mode) || (resume.targetStepId !== undefined && (typeof resume.targetStepId !== "string" || !resume.targetStepId))) throw badRequest("Human-in-the-Loop resume is invalid");
}

export const humanLoopInputSchema = {
      type: "object", additionalProperties: false,
      required: ["kind", "title", "prompt", "rationale", "evidenceRefs", "responseSchema", "resume"],
      properties: {
        kind: { type: "string", enum: ["selection", "input", "confirmation", "approval"] },
        title: { type: "string" }, prompt: { type: "string" }, rationale: { type: "string" },
        evidenceRefs: { type: "array", items: { type: "string" } },
        responseSchema: {
          description: "HIL response protocol, not JSON Schema; choose select, form or confirm.",
          oneOf: [
            {
              type: "object", additionalProperties: false,
              required: ["type", "minSelections", "maxSelections", "options"],
              properties: {
                type: { type: "string", enum: ["select"] },
                minSelections: { type: "integer", minimum: 0 },
                maxSelections: { type: "integer", minimum: 0 },
                options: {
                  type: "array", minItems: 1,
                  items: {
                    type: "object", additionalProperties: false,
                    required: ["id", "label"],
                    properties: {
                      id: { type: "string", minLength: 1 },
                      label: { type: "string", minLength: 1 },
                      description: { type: "string" },
                      evidenceRefs: { type: "array", items: { type: "string" } },
                      identityRefs: { type: "array", items: { type: "string" } },
                    },
                  },
                },
              },
            },
            {
              type: "object", additionalProperties: false,
              required: ["type", "fields"],
              properties: {
                type: { type: "string", enum: ["form"] },
                fields: {
                  type: "array", minItems: 1,
                  items: {
                    type: "object", additionalProperties: false,
                    required: ["id", "label", "valueType", "required"],
                    properties: {
                      id: { type: "string", minLength: 1 },
                      label: { type: "string", minLength: 1 },
                      valueType: { type: "string", enum: ["text", "textarea", "date", "number", "file_ref", "source_files"], description: "source_files accepts actual user uploads; file_ref accepts an existing reference or path and does not upload a file." },
                      fileCount: { type: "integer", minimum: 1, maximum: 20,
                        description: "Declare the exact number of required input files once when the user specifies a fixed count. Use only with required=true. Runtime derives both validation bounds; omit for an unspecified count." },
                      required: { type: "boolean" },
                      description: { type: "string" },
                      maxLength: { type: "integer", minimum: 1 },
                    },
                  },
                },
              },
            },
            {
              type: "object", additionalProperties: false,
              required: ["type", "acceptLabel", "rejectLabel"],
              properties: {
                type: { type: "string", enum: ["confirm"] },
                acceptLabel: { type: "string", minLength: 1 },
                rejectLabel: { type: "string", minLength: 1 },
                requireReasonOnReject: { type: "boolean" },
              },
            },
          ],
        },
        resume: {
          type: "object", additionalProperties: false,
          required: ["mode"],
          properties: {
            mode: { type: "string", enum: ["continue_step", "replan_step", "recovery_review"], description: "Normally continue_step; use the continuation mode required by the active workflow." },
            targetStepId: { type: "string", minLength: 1 },
          },
        },
      },
    } as const;

/** Both model controls use the same upload/count protocol. Persist only the
 * derived response schema; existing producers may continue supplying bounds. */
export function parseHumanLoopToolInput(input: unknown): HumanLoopRequirement {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw badRequest("Human-in-the-Loop request is invalid");
  const value = input as Record<string, unknown>;
  const response = value.responseSchema as { type?: string; fields?: Record<string, unknown>[] } | undefined;
  const responseSchema = response?.type === "form" && Array.isArray(response.fields) ? { ...response,
    fields: response.fields.map(entry => {
      if (!entry || typeof entry !== "object") throw badRequest("Human-in-the-Loop field is invalid");
      const { fileCount, ...field } = entry;
      if (fileCount === undefined) return field;
      if (field.valueType !== "source_files" || !Number.isSafeInteger(fileCount) || Number(fileCount) < 1
        || Number(fileCount) > 20 || field.required !== true || field.minFiles !== undefined || field.maxFiles !== undefined) {
        throw badRequest("Exact fileCount requires a required source_files field and a count from 1 to 20 without duplicate bounds");
      }
      return { ...field, minFiles: fileCount, maxFiles: fileCount };
    }) } : response;
  const requirement = humanLoopRequirementFromUnknown({ ...value, responseSchema });
  if (!requirement) throw badRequest("Human-in-the-Loop request is invalid");
  return requirement;
}
