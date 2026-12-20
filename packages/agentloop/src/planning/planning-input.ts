import { z } from "zod";
import { createHumanLoopTool, parseHumanLoopToolInput } from "../tools/human-loop-tool.ts";
import { AppError, badRequest } from "../shared/errors.ts";

// A planning control outcome, never an executable Step or a grant. Runtime
// supplies the continuation; the model selects only the missing user decision.
const schema = structuredClone(createHumanLoopTool().inputSchema) as Record<string, any>;
schema.required = schema.required.filter((key: string) => key !== "resume");
delete schema.properties.resume;
schema.required.push("reason");
schema.properties.reason = { type: "string", enum: ["missing_input", "missing_decision", "missing_authorization"] };
export const PLANNING_INPUT_TOOL = {
  name: "request_planning_input",
  description: "Pause before admission for a required user input, decision or authorization. Ask only the blocking prerequisite; use defaults for optional preferences. Do not ask for facts an authorized capability can obtain. Request existing consent/connection setup, never credentials; a response cannot override backend policy.",
  inputSchema: schema,
} as const;
/** Resolve a user's intended outcome without designing a production form.
 * The presentation fields, option IDs and continuation belong to Runtime. */
const label = z.string().trim().min(1).max(10000);
const clarification = z.strictObject({
  subject: label.describe("The ambiguous goal or object in the user's words."),
  question: label,
  rationale: label.describe("Which interpretations of the request would lead to different outcomes?"),
  answer: z.union([
    z.strictObject({ choices: z.array(label).min(2) }),
    z.strictObject({ acceptLabel: label, rejectLabel: label }).describe("Only for an explicit user request to confirm."),
    z.strictObject({ originalFiles: z.union([z.number().int().min(1).max(20), z.literal("unspecified")]) })
      .describe("Only for missing original files the user explicitly wants to supply. Give the requested count when specified."),
  ]).optional().describe("Omit for a free-text clarification."),
});
export const INTENT_INPUT_TOOL = {
  name: "clarify_goal",
  description: "Ask which materially different goal or object the user means. Resolve an identifiable goal directly, including when production inputs or access remain unknown.",
  inputSchema: z.toJSONSchema(clarification, { target: "draft-7" }),
} as const;

function intentQuestion(value: unknown) {
  const { subject: title, question: prompt, rationale, answer } = clarification.parse(value);
  const base = { title, prompt, rationale, reason: "missing_decision", evidenceRefs: [] };
  if (answer && "choices" in answer) return { ...base, kind: "selection", responseSchema: {
    type: "select", minSelections: 1, maxSelections: 1,
    options: answer.choices.map((label, index) => ({ id: String(index + 1), label })),
  } };
  if (answer && "acceptLabel" in answer) return { ...base, kind: "confirmation", responseSchema: { type: "confirm", ...answer } };
  const files = answer?.originalFiles;
  return { ...base, reason: files ? "missing_input" : "missing_decision", kind: "input", responseSchema: {
    type: "form", fields: [{ id: "answer", label: title, required: true, valueType: files ? "source_files" : "textarea",
      ...(typeof files === "number" ? { fileCount: files } : {}) }],
  } };
}

export function parsePlanningInput(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw badRequest("Planning input request must be an object");
  const { reason, ...rest } = value as Record<string, unknown>;
  if (!["missing_input", "missing_decision", "missing_authorization"].includes(String(reason))) throw badRequest("Planning input reason is invalid");
  const requirement = parseHumanLoopToolInput({ ...rest, resume: { mode: "recovery_review" } });
  return { reason: reason as "missing_input" | "missing_decision" | "missing_authorization", requirement };
}
export function requirePlanningInput(value: unknown, phase: "intent" | "plan" = "plan"): never {
  throw new AppError("HUMAN_LOOP_REQUIRED", "Planning awaits a required user prerequisite", 409,
    { planningInput: true, phase, ...parsePlanningInput(phase === "intent" ? intentQuestion(value) : value) });
}
