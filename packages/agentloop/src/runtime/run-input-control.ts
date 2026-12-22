import { AppError } from "../shared/errors.ts";
import { nullableJsonSchema } from "../shared/json-schema.ts";
import { RESOLVER_TASK_INTENT_SCHEMA } from "./resolver-delivery-schema.ts";
import { resolverControl, type ResolverCandidateIds, type ResolverInputChoice } from "./resolver-control.ts";
import { RESOLVER_TIME_REQUIREMENTS_SCHEMA } from "./resolver-time-schema.ts";

const kinds = ["amend", "progress_question", "clarify", "cancel"] as const;

export type RunInputDraft = { readonly explanation: string } & (
  | { readonly kind: Exclude<typeof kinds[number], "amend"> }
  | { readonly kind: "amend"; readonly effectiveGoal: string; readonly userConstraints: readonly string[];
      readonly taskIntent: Record<string, unknown> | null; readonly detachPriorGoal?: true; readonly inputs?: "keep" | readonly ResolverInputChoice[]; readonly timeRequirements?: readonly unknown[] }
);

/** Only offered IDs can be selected. Runtime resolves the current submission
 * and binds delivery requirements against the previous committed decision. */
export function runInputControl(ready: readonly string[], history?: ResolverCandidateIds, directories: readonly string[] = [], inheritsGoal = false, currentUploadIds: readonly string[] = []) {
  const choices = history ?? { goals: new Set<string>(), files: new Set<string>(), workspace: new Set<string>(), results: new Set<string>() };
  const ids = new Set([...ready, ...choices.files, ...choices.results, ...choices.workspace, ...directories]);
  const inputs = (resolverControl({ choices, uploads: ready, currentUploadIds, visibleDirectoryIds: directories }).inputSchema.properties as Record<string, object>).inputs;
  const properties = {
    kind: { type: "string", enum: kinds, description: "A change of subject requires amend even if the operation stays the same." },
    explanation: { type: "string", minLength: 1, maxLength: 8000 },
    effectiveGoal: { type: ["string", "null"], minLength: 1, maxLength: 16000,
      description: "For amend, state the current operation and subject. Otherwise omit or use null." },
    userConstraints: nullableJsonSchema({ type: "array", items: { type: "string", maxLength: 4000 } }),
    taskIntent: { description: "For amend, null preserves the delivery inventory and an object replaces it in full. Otherwise omit or use null.",
      anyOf: [{ type: "null" }, RESOLVER_TASK_INTENT_SCHEMA] },
    timeRequirements: RESOLVER_TIME_REQUIREMENTS_SCHEMA,
    ...(inheritsGoal ? { detachPriorGoal: { const: true,
      description: "Only if the user rejects the previously selected goal. A material change alone does not cancel inherited requirements." } } : {}),
    ...(ids.size ? { inputs: { description: "Retain the bound inputs by default. Supply the complete changed selection when replacing materials.",
      anyOf: [{ const: "keep" }, { ...inputs, minItems: 1 }] } } : {}),
  };
  const requiredForAmend = ["effectiveGoal", "userConstraints", "taskIntent"];
  const tool = { name: "submit_run_input_decision", description: "Submit a semantic input decision; no execution authority.",
    inputSchema: { type: "object", additionalProperties: false, required: ["kind", "explanation"], properties,
      anyOf: [
        { properties: { kind: { const: "amend" }, effectiveGoal: { type: "string" }, userConstraints: { type: "array" } },
          required: requiredForAmend },
        { properties: { kind: { enum: kinds.slice(1) }, effectiveGoal: { type: "null" }, userConstraints: { type: "null" },
          taskIntent: { type: "null" }, ...(ids.size && { inputs: { const: "keep" } }), ...(inheritsGoal && { detachPriorGoal: false }), timeRequirements: false } },
      ] } };
  function parse(raw: unknown): RunInputDraft {
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).some(key => !Object.hasOwn(properties, key)))
      throw new AppError("PLANNING_ERROR", "Use only fields from the current input decision control.", 422);
    const { kind, explanation, effectiveGoal, userConstraints, taskIntent, inputs, timeRequirements } = raw as Record<string, unknown>;
    const detach = (raw as Record<string, unknown>).detachPriorGoal;
    if (detach !== undefined && (detach !== true || !inheritsGoal || kind !== "amend"))
      throw new AppError("PLANNING_ERROR", "Only an amendment can detach an inherited goal.", 422);
    const selectedKind = kinds.find(option => option === kind);
    if (!selectedKind || typeof explanation !== "string" || !explanation.trim() || explanation.length > properties.explanation.maxLength)
      throw new AppError("PLANNING_ERROR", "Input decision is malformed", 422);
    if (selectedKind !== "amend") {
      if (effectiveGoal != null || userConstraints != null || taskIntent != null || timeRequirements !== undefined || inputs !== undefined && inputs !== "keep")
        throw new AppError("PLANNING_ERROR", "Only amend can change the goal, constraints, inputs or delivery.", 422);
      return { kind: selectedKind, explanation };
    }
    if (requiredForAmend.some(key => !Object.hasOwn(raw, key)) || typeof effectiveGoal !== "string" || !effectiveGoal.trim()
        || effectiveGoal.length > properties.effectiveGoal.maxLength || !Array.isArray(userConstraints)
        || userConstraints.some(item => typeof item !== "string" || item.length > properties.userConstraints.anyOf[0].items.maxLength)
        || taskIntent !== null && (!taskIntent || typeof taskIntent !== "object" || Array.isArray(taskIntent)))
      throw new AppError("PLANNING_ERROR", "An amendment requires " + requiredForAmend.join(", ") + ".", 422);
    const change = { kind: selectedKind, explanation, effectiveGoal, userConstraints,
      taskIntent: taskIntent as Record<string, unknown> | null } as const;
    if (timeRequirements !== undefined && (!Array.isArray(timeRequirements) || !timeRequirements.length))
      throw new AppError("PLANNING_ERROR", "Supply only changed time requirements.", 422);
    if (inputs !== undefined && inputs !== "keep" && (!Array.isArray(inputs) || !inputs.length
        || inputs.some(item => !ids.has(item?.id)) || new Set(inputs.map(item => item.id)).size !== inputs.length))
      throw new AppError("PLANNING_ERROR", "Select each changed input from the issued candidates once.", 422);
    return { ...change, ...(detach && { detachPriorGoal: true as const }), ...(inputs !== undefined && { inputs }), ...(timeRequirements && { timeRequirements }) };
  }
  return { tool, parse };
}
