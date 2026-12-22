import { z } from "zod";
import { dateRangeFields, humanLoopInputSchema, parseHumanLoopToolInput } from "../shared/human-loop-input.ts";
import { badRequest } from "../shared/errors.ts";

// A planning control outcome, never an executable Step or a grant. Runtime
// supplies the continuation; the model selects only the missing user decision.
const schema = structuredClone(humanLoopInputSchema) as Record<string, any>;
schema.required = schema.required.filter((key: string) => key !== "resume");
delete schema.properties.resume;
schema.required.push("reason");
schema.properties.reason = { type: "string", enum: ["missing_input", "missing_decision", "missing_authorization"] };
const additionalMaterial = "When existing inputs are present, quote the user's exact request to supply separate new material. Never use for a missing preview or an unread original.";
schema.properties.additionalMaterialQuote = { type: "string", minLength: 1, maxLength: 2000, description: additionalMaterial };
export const PLANNING_INPUT_TOOL = {
  name: "request_planning_input",
  description: "Pause before admission for a required user input, decision or authorization. Ask only the blocking prerequisite; use defaults for optional preferences. Do not ask for facts an authorized capability can obtain. Request existing consent/connection setup, never credentials; a response cannot override backend policy.",
  inputSchema: schema,
} as const;
/** Resolve a user's intended outcome without designing a production form.
 * The presentation fields, option IDs and continuation belong to Runtime. */
const label = z.string().trim().min(1).max(10000);
export const clarification = z.strictObject({
  additionalMaterialQuote: z.string().trim().min(1).max(2000).optional().describe(additionalMaterial),
  subject: label.describe("The goal, object or required time choice in the user's words."),
  question: label,
  rationale: label.describe("Which interpretations of the request would lead to different outcomes?"),
  responseFormat: z.union([
    z.strictObject({ valueType: z.enum(["date", "date_range", "text"]) })
      .describe("One calendar date, an inclusive range of dates, or a written answer."),
    z.strictObject({ choices: z.array(label).min(2) }),
    z.strictObject({ acceptLabel: label, rejectLabel: label }).describe("Only for an explicit user request to confirm."),
    z.strictObject({ originalFiles: z.union([z.number().int().min(1).max(20), z.literal("unspecified")]) })
      .describe("Only for missing original files the user explicitly wants to supply. Give the requested count when specified."),
  ]).optional().describe("Omit for a free-text clarification."),
});
export const INTENT_INPUT_TOOL = {
  name: "clarify_goal",
  description: "Ask the user to decide a blocking ambiguity in the goal, object or required time. If the user must specify or confirm a date or range, ask here before execution. Leave optional preferences open.",
  inputSchema: z.toJSONSchema(clarification, { target: "draft-7" }),
} as const;

export function intentQuestion(value: unknown) {
  const { subject: title, question: prompt, rationale, responseFormat } = clarification.parse(value);
  const base = { title, prompt, rationale, reason: "missing_decision", evidenceRefs: [] };
  if (responseFormat && "choices" in responseFormat) return { ...base, kind: "selection", responseSchema: {
    type: "select", minSelections: 1, maxSelections: 1,
    options: responseFormat.choices.map((label, index) => ({ id: String(index + 1), label })),
  } };
  if (responseFormat && "acceptLabel" in responseFormat) return { ...base, kind: "confirmation", responseSchema: { type: "confirm", ...responseFormat } };
  if (responseFormat && "valueType" in responseFormat) {
    const type = responseFormat.valueType;
    return { ...base, kind: "input", responseSchema: { type: "form", fields: type === "date_range"
      ? dateRangeFields : [{ id: "answer", label: title, required: true, valueType: type === "date" ? "date" : "textarea" }] } };
  }
  const files = responseFormat?.originalFiles;
  return { ...base, reason: files ? "missing_input" : "missing_decision", kind: "input", responseSchema: {
    type: "form", fields: [{ id: "answer", label: title, required: true, valueType: files ? "source_files" : "textarea",
      ...(typeof files === "number" ? { fileCount: files } : {}) }],
  } };
}

export function parsePlanningInput(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw badRequest("Planning input request must be an object");
  const { reason, additionalMaterialQuote: _quote, ...rest } = value as Record<string, unknown>;
  if (!["missing_input", "missing_decision", "missing_authorization"].includes(String(reason))) throw badRequest("Planning input reason is invalid");
  const requirement = parseHumanLoopToolInput({ ...rest, resume: { mode: "recovery_review" } });
  return { reason: reason as "missing_input" | "missing_decision" | "missing_authorization", requirement };
}
