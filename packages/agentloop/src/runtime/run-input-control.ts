import { RESOLVER_CONSTRAINTS_SCHEMA } from "./resolver-constraints.ts";
import { AppError } from "../shared/errors.ts";
import { RESOLVER_METHODS_SCHEMA } from "./method-references.ts";
import { parseCapabilityReferenceEntries } from "../planning/capability-references.ts";
import type { RequiredCapabilityReference } from "../planning/capability-references.ts";
import { resolverControl, type ResolverCandidateIds, type ResolverInputChoice } from "./resolver-control.ts";
import { resolverTimeSchema } from "./resolver-time-schema.ts";

const kinds = ["amend", "progress_question", "clarify", "cancel"] as const;

export type RunInputDraft = { readonly explanation: string } & (
  | { readonly kind: Exclude<typeof kinds[number], "amend"> }
  | { readonly kind: "amend"; readonly goalChange?: { readonly outcome: string; readonly clauseIds: readonly string[] }; readonly userConstraints?: unknown;
      readonly taskIntent?: Record<string, unknown>; readonly requiredCapabilityReferences?: readonly (RequiredCapabilityReference & { readonly instructionQuote?: string })[]; readonly detachPriorGoal?: true; readonly inputs?: "keep" | readonly ResolverInputChoice[]; readonly timeRequirements?: readonly unknown[] }
);

/** Only offered IDs can be selected. Runtime resolves the current submission
 * and binds delivery requirements against the previous committed decision. */
export function runInputControl(ready: readonly string[], history?: ResolverCandidateIds, directories: readonly string[] = [], inheritsGoal = false, currentUploadIds: readonly string[] = [], userClauseIds: readonly string[] = [], conditionalDelivery = false, fixedPeriods?: readonly string[]) {
  const choices = history ?? { goals: new Set<string>(), files: new Set<string>(), workspace: new Set<string>(), results: new Set<string>() };
  const ids = new Set([...ready, ...choices.files, ...choices.results, ...choices.workspace, ...directories]);
  const { inputs, taskIntent } = resolverControl({ choices, uploads: ready, currentUploadIds, visibleDirectoryIds: directories, conditionalDelivery }).inputSchema.properties as Record<string, object>;
  const time = resolverTimeSchema(false, fixedPeriods);
  const properties = {
    kind: { type: "string", enum: kinds, description: "A change of subject requires amend even if the operation stays the same." },
    explanation: { type: "string", minLength: 1, maxLength: 8000 },
    goalChange: { type: "object", additionalProperties: false, required: ["outcome", "clauseIds"],
      description: "Replacement outcome only when the requested subject, outcome or business scope changes. Presentation, execution constraints, input choices and delivery changes have their own fields.",
      properties: {
        outcome: { type: "string", minLength: 1, maxLength: 16000 },
        clauseIds: { type: "array", minItems: 1, uniqueItems: true, items: {
          type: "string", ...(userClauseIds.length ? { enum: userClauseIds } : { pattern: "^u[1-9][0-9]*$" }),
          description: "Current user clause establishing the outcome change. Do not also add it as a constraint.",
        } },
      } },
    userConstraints: RESOLVER_CONSTRAINTS_SCHEMA,
    taskIntent: { ...taskIntent, description: "Only when delivery changes: complete replacement fileRequests and conversationOutputs. Omit to inherit all delivery identities. Never copy canonical deliverables into this proposal." },
    requiredCapabilityReferences: { ...RESOLVER_METHODS_SCHEMA,
      description: "Only when the user changes mandatory methods, supply the complete retained and changed requirements. Omit to inherit. Use [] only when the user removes all mandatory methods. This does not select optional methods or grant permission." },
    timeRequirements: { ...time, minItems: 1, items: { ...time.items, properties: { ...time.items.properties,
      expression: { ...time.items.properties.expression, description: "Quote the changed condition from the current user message." },
    } } },
    ...(inheritsGoal ? { detachPriorGoal: { const: true,
      description: "Only if the user rejects the previously selected goal. A material change alone does not cancel inherited requirements." } } : {}),
    ...(ids.size ? { inputs: { description: "Retain the bound inputs by default. Supply the complete changed selection when replacing materials.",
      anyOf: [{ const: "keep" }, { ...inputs, minItems: 1 }] } } : {}),
  };
  const changeFields = ["goalChange", "userConstraints", "taskIntent", "requiredCapabilityReferences", "timeRequirements", "inputs", "detachPriorGoal"];
  const tool = { name: "submit_run_input_decision", description: "Submit changed semantics; Runtime inherits unchanged facts. No execution authority.",
    inputSchema: { type: "object", additionalProperties: false, required: ["kind", "explanation"], properties,
      anyOf: [
        { properties: { kind: { const: "amend" } }, anyOf: changeFields.filter(key => Object.hasOwn(properties, key)).map(key => ({ required: [key] })) },
        // Closed, non-amending decisions have just these two fields. Boolean
        // property schemas are rejected by some providers before inference.
        { type: "object", additionalProperties: false, properties: {
          kind: { enum: kinds.slice(1) }, explanation: { type: "string" },
        } },
      ] } };

  function parse(raw: unknown): RunInputDraft {
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).some(key => !Object.hasOwn(properties, key)))
      throw new AppError("PLANNING_ERROR", "Use only fields from the current input decision control.", 422);
    const { kind, explanation, goalChange, userConstraints, taskIntent, inputs, timeRequirements, requiredCapabilityReferences } = raw as Record<string, unknown>;
    const detach = (raw as Record<string, unknown>).detachPriorGoal;
    if (detach !== undefined && (detach !== true || !inheritsGoal || kind !== "amend"))
      throw new AppError("PLANNING_ERROR", "Only an amendment can detach an inherited goal.", 422);
    const selectedKind = kinds.find(option => option === kind);
    if (!selectedKind || typeof explanation !== "string" || !explanation.trim() || explanation.length > properties.explanation.maxLength)
      throw new AppError("PLANNING_ERROR", "Input decision is malformed", 422);
    if (selectedKind !== "amend") {
      if (goalChange !== undefined || userConstraints !== undefined || taskIntent !== undefined || requiredCapabilityReferences !== undefined || timeRequirements !== undefined || inputs !== undefined && inputs !== "keep")
        throw new AppError("PLANNING_ERROR", "Only amend can change the goal, constraints, inputs or delivery.", 422);
      return { kind: selectedKind, explanation };
    }
    if (!changeFields.some(key => Object.hasOwn(raw, key))
        || Object.hasOwn(raw, "taskIntent") && (!taskIntent || typeof taskIntent !== "object" || Array.isArray(taskIntent)))
      throw new AppError("PLANNING_ERROR", "An amendment supplies only changed fields; omit unchanged fields. Null is not an inheritance instruction.", 422);
    let goal: Extract<RunInputDraft, { kind: "amend" }>["goalChange"];
    if (goalChange !== undefined) {
      const change = goalChange as Record<string, unknown> | null;
      if (!change || typeof change !== "object" || Object.keys(change).length !== 2
        || typeof change.outcome !== "string" || !change.outcome.trim() || change.outcome.length > properties.goalChange.properties.outcome.maxLength
        || !Array.isArray(change.clauseIds) || !change.clauseIds.length || new Set(change.clauseIds).size !== change.clauseIds.length
        || change.clauseIds.some(id => typeof id !== "string" || !/^u[1-9][0-9]*$/.test(id) || (userClauseIds.length > 0 && !userClauseIds.includes(id)))) {
        throw new AppError("PLANNING_ERROR", "Use goalChange.outcome and its current user clause IDs only for a change to the requested outcome or scope.", 422);
      }
      goal = { outcome: change.outcome, clauseIds: change.clauseIds };
    }
    const methods = requiredCapabilityReferences === undefined ? undefined : parseCapabilityReferenceEntries(requiredCapabilityReferences);
    if (requiredCapabilityReferences !== undefined && methods === undefined)
      throw new AppError("PLANNING_ERROR", "Use the declared mandatory method reference contract.", 422);
    const groundedMethods = methods?.map((method, index) => {
      const rawMethod = (requiredCapabilityReferences as Record<string, unknown>[])[index]!;
      if (Object.keys(rawMethod).some(key => !["kind", "reference", "instructionQuote"].includes(key))
        || rawMethod.instructionQuote !== undefined && (typeof rawMethod.instructionQuote !== "string" || !rawMethod.instructionQuote.trim() || rawMethod.instructionQuote.length > 500))
        throw new AppError("PLANNING_ERROR", "Quote a named mandatory method using its declared fields.", 422);
      return { ...method, ...(typeof rawMethod.instructionQuote === "string" && { instructionQuote: rawMethod.instructionQuote }) };
    });
    const change = { kind: selectedKind, explanation,
      ...(goal !== undefined && { goalChange: goal }),
      ...(userConstraints !== undefined && { userConstraints }),
      ...(taskIntent !== undefined && { taskIntent: taskIntent as Record<string, unknown> }) } as const;
    if (timeRequirements !== undefined && (!Array.isArray(timeRequirements) || !timeRequirements.length))
      throw new AppError("PLANNING_ERROR", "Supply only changed time requirements.", 422);
    if (inputs !== undefined && inputs !== "keep" && (!Array.isArray(inputs) || !inputs.length
        || inputs.some(item => !ids.has(item?.id)) || new Set(inputs.map(item => item.id)).size !== inputs.length))
      throw new AppError("PLANNING_ERROR", "Select each changed input from the issued candidates once.", 422);
    return { ...change, ...(groundedMethods !== undefined && { requiredCapabilityReferences: groundedMethods }), ...(detach && { detachPriorGoal: true as const }), ...(inputs !== undefined && { inputs }), ...(timeRequirements && { timeRequirements }) };
  }
  return { tool, parse };
}
