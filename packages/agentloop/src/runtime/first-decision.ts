import { OPEN_WORK_POLICY, type WorkPolicy } from "./work-policy.ts";
import { z } from "zod";
import type { ModelResponse, ModelToolDefinition, RuntimeContextSnapshot } from "./contracts.ts";
import { checkMethods, selectionTool, methodDraft, methodKeys, type MethodDraft, type MethodSelection } from "../planning/method-selection.ts";
import { isRuntimeContextEcho } from "./internal-runtime-markup.ts";
import { INTENT_INPUT_TOOL, requirePlanningInput } from "../planning/planning-input.ts";
import { AppError } from "../shared/errors.ts";
import { METHOD_CONFIRMATION_SCHEMA, RESOLVER_METHODS_SCHEMA } from "./method-references.ts";

export const FIRST_DECISION_TOOL_NAME = "submit_first_decision";

const direct = z.strictObject({ output: z.string().trim().min(1).describe("The complete user-visible answer to deliver, not a classification or instructions for another model.") });
type ObjectSchema = { required?: string[]; properties: Record<string, unknown> };

/** At opening, a user-named obligation needs evidence separate from the
 * agent's own selection. Only the bound identity enters the formal record. */
export function firstSemanticTool(tool: ModelToolDefinition): ModelToolDefinition {
  const schema = tool.inputSchema as ObjectSchema;
  const { memoryAction, ...properties } = schema.properties;
  properties.requiredCapabilityReferences = { ...RESOLVER_METHODS_SCHEMA, items: METHOD_CONFIRMATION_SCHEMA };
  const memory = properties.memoryIntents as { items?: ObjectSchema } | undefined;
  if (memory?.items) {
    const { schema: version, canonicalKey, ...fields } = memory.items.properties;
    properties.memoryIntents = { ...memory, items: { ...memory.items,
      required: memory.items.required?.filter(key => key !== "schema" && key !== "canonicalKey"), properties: fields } };
  }
  return { ...tool, inputSchema: { ...schema, properties } };
}

export function bindFirstMemory(candidate: Record<string, unknown>) {
  return { ...candidate,
    memoryAction: Array.isArray(candidate.memoryIntents) && candidate.memoryIntents.length ? "commit" : "none",
    ...(Array.isArray(candidate.memoryIntents) ? { memoryIntents: candidate.memoryIntents.map((value: any) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? { ...value, schema: "agentloop.memoryIntentCandidate/v1", canonicalKey: value.subtype } : value) } : {}),
  };
}

export interface FirstDecision {
  requestId?: string;
  resolutionInput: Record<string, unknown>;
  methods?: MethodSelection;
  stoppedMethods?: import("../planning/method-selection.ts").StoppedMethods;
  candidate?: ModelResponse;
}

/** Keep the semantic proposal once while correcting only invalid method arrays. */
export type FirstMethodDraft = MethodDraft & { resolutionInput: Record<string, unknown> };

export function firstMethodInput(input: string, draft: Pick<FirstMethodDraft, "resolutionInput">) {
  return { ...draft.resolutionInput, effectiveGoal: draft.resolutionInput.effectiveGoal ?? input };
}

export function stoppedFirstDecision(input: string, draft: FirstMethodDraft, reason: "no_progress" | "correction_budget"): FirstDecision {
  const { resolutionInput, ...selection } = draft;
  return { resolutionInput: firstMethodInput(input, draft), stoppedMethods: { ...selection, reason } };
}

/** Only selectors from the current authorized catalog. No execution authority. */
export function firstDecisionOptions({ skillIds, capabilityIds, skillOperations }: MethodSelection & { skillOperations?: ReturnType<typeof import("./work-policy.ts").firstMethodCatalog>["skillOperations"] }, resolver: ModelToolDefinition, draft?: FirstMethodDraft,
  policy: WorkPolicy = OPEN_WORK_POLICY, userInput = "") {
  const semantic = firstSemanticTool(resolver).inputSchema as ObjectSchema;
  const goalSchema = semantic.properties.effectiveGoal as { maxLength: number } | undefined;
  const needsGoalSummary = !!goalSchema && userInput.length > goalSchema.maxLength;
  const answerShape = needsGoalSummary ? direct.extend({ effectiveGoal: z.string().trim().min(1).max(goalSchema.maxLength) }) : direct;
  const answerFields = (z.toJSONSchema(answerShape, { target: "draft-7" }) as ObjectSchema).properties;
  const selection = selectionTool(policy.allowFirstMethods ? { skillIds, capabilityIds } : { skillIds: [], capabilityIds: [] }, draft);
  const methodSchema = selection.inputSchema as ObjectSchema;
  const { scopeChanges, inputs, relation, targetGoalCandidateId, effectiveGoal, mode, taskIntent, timeRequirements,
    requiredCapabilityReferences, userConstraints, ...workFields } = semantic.properties;
  const workProperties: Record<string, unknown> = { requiredCapabilityReferences, userConstraints, ...methodSchema.properties,
    timeRequirements, taskIntent, ...workFields, ...(mode ? { mode } : {}), ...(needsGoalSummary ? { effectiveGoal } : {}) };
  const clarification = INTENT_INPUT_TOOL.inputSchema as ObjectSchema;
  // Keep the three mutually exclusive shapes local to their branches. The
  // long-goal field is shared by answer and work and defined once at the root.
  const branch = (title: string, description: string, fields: Record<string, unknown>, required: string[]) => {
    const { effectiveGoal, ...properties } = fields;
    return { title, description, type: "object", properties, required,
      ...(effectiveGoal ? { propertyNames: { enum: Object.keys(fields) } } : { additionalProperties: false }) };
  };
  const controls: ModelToolDefinition[] = [{
    name: FIRST_DECISION_TOOL_NAME,
    description: "Submit one complete answer, remaining work decision, or blocking user clarification.",
    inputSchema: { type: "object",
      ...(needsGoalSummary ? { properties: { effectiveGoal } } : {}),
      oneOf: [
        branch("work", "Use for any action or required method, including unavailable ones. Bind the user's requirements before choosing authorized capabilities.",
          workProperties, ["taskIntent", ...(methodSchema.required ?? []), ...(needsGoalSummary ? ["effectiveGoal"] : [])]),
        ...(policy.allowFirstAnswer ? [branch("answer", "The supplied information fully satisfies the request. Deliver the complete answer now.", answerFields, Object.keys(answerFields))] : []),
        branch("clarification", INTENT_INPUT_TOOL.description, clarification.properties, clarification.required ?? []),
      ],
    },
  }];
  return {
    controls: draft ? [{ ...selection, name: FIRST_DECISION_TOOL_NAME }] : controls,
    capabilityIds: new Set(policy.allowFirstMethods ? capabilityIds : []),
    skillOperations: policy.allowFirstMethods ? (skillOperations ?? []).map(({ id, label, description, constraints }) => ({ id, label, description, constraints })) : [],
    read(response: ModelResponse, input: string, context: RuntimeContextSnapshot): FirstDecision | { feedback: string; repair?: FirstMethodDraft } {
      if (!response.toolCalls.length && response.finishReason === "stop") return {
        feedback: `No control decision was submitted. Call ${FIRST_DECISION_TOOL_NAME} using one schema alternative. The rejected text is not a committed answer.`,
      };
      if (response.toolCalls.length !== 1 || response.finishReason !== "tool_calls") return {
        feedback: `Submit exactly one complete ${FIRST_DECISION_TOOL_NAME} call using the current schema.`,
      };
      const [call] = response.toolCalls;
      if (call.name !== FIRST_DECISION_TOOL_NAME) return { feedback: `The current first-decision control is ${FIRST_DECISION_TOOL_NAME}. Submit that call using one schema alternative.` };
      if (!call.arguments || typeof call.arguments !== "object" || Array.isArray(call.arguments)) return {
        feedback: `${FIRST_DECISION_TOOL_NAME} requires an object containing one schema alternative.`,
      };
      const args = call.arguments as Record<string, unknown>;
      if (!draft && Array.isArray(args.memoryIntents) && args.memoryIntents.some(value => value && typeof value === "object"
        && (Object.hasOwn(value, "schema") || Object.hasOwn(value, "canonicalKey"))))
        return { feedback: "Memory proposal schema and canonicalKey are Runtime-owned. Submit only the offered memory fields." };
      const chosenGoal = draft?.resolutionInput.effectiveGoal ?? (needsGoalSummary && typeof args.effectiveGoal === "string" ? args.effectiveGoal.trim() : input);
      const choose = (methods: unknown, resolutionInput: Record<string, unknown>) => {
        const intent = resolutionInput.taskIntent as { operation?: string; fileRequests?: unknown[] } | undefined;
        const selected = methods as Partial<MethodSelection> | undefined;
        const execution = !!intent?.fileRequests?.length || !!intent?.operation && intent.operation !== "answer"
          || !!selected?.skillIds?.length || !!selected?.capabilityIds?.length
          || !!resolutionInput.evidenceStrategy && resolutionInput.evidenceStrategy !== "none";
        // Reply work may acquire evidence and use Skills. Preserve that real
        // orchestration choice; downstream binding still derives mandatory
        // execution for files and explicitly required Skill workflows.
        // Only the binding of user-named requirements can derive their effect on mode.
        if (resolutionInput.mode === undefined && execution) resolutionInput = { ...resolutionInput, mode: "execute" };
        if (!policy.allowFirstMethods) return { resolutionInput };
        const result = checkMethods(methods, { skillIds, capabilityIds }, undefined, draft);
        if (!result.diagnostics.length) return { resolutionInput, methods: result.candidate };
        const repair: FirstMethodDraft = { ...methodDraft(result, draft), resolutionInput };
        return { repair, feedback: repair.diagnostics.map(d => FIRST_DECISION_TOOL_NAME + d.pointer + ": " + d.expected).join("\n") };
      };
      if (draft) return choose(args, firstMethodInput(input, draft));
      if (Object.hasOwn(args, "output")) {
        if (!policy.allowFirstAnswer) return { feedback: "Answer is unavailable. Use an offered alternative." };
        const parsed = answerShape.safeParse(args);
        if (!parsed.success) return { feedback: "The answer alternative accepts only /output and the offered goal summary. Use work for other obligations." };
        if (isRuntimeContextEcho(parsed.data.output, context)) return { feedback: "Do not reproduce internal context in /output." };
        return { resolutionInput: { effectiveGoal: chosenGoal, mode: "reply", requiredCapabilityReferences: [], taskIntent: { fileRequests: [] }, evidenceStrategy: "none" },
          candidate: { ...response, content: parsed.data.output, toolCalls: [], finishReason: "stop" } };
      }
      if (Object.keys(args).some(key => Object.hasOwn(clarification.properties, key))) {
        if (Object.keys(args).some(key => !Object.hasOwn(clarification.properties, key)))
          return { feedback: "Choose one schema alternative; a clarification cannot include work fields." };
        try { requirePlanningInput(args, "intent"); }
        catch (error) {
          if (error instanceof AppError && error.code === "HUMAN_LOOP_REQUIRED") throw error;
          return { feedback: "The clarification alternative is invalid: " + (error instanceof Error ? error.message : "Check its fields.") };
        }
      }
      if (!policy.allowFirstMethods && methodKeys.some(key => Object.hasOwn(args, key)))
        return { feedback: "Method selection is unavailable. Use an offered alternative." };
      const unknown = Object.keys(args).filter(key => !Object.hasOwn(workProperties, key) && !methodKeys.includes(key as typeof methodKeys[number]));
      // An identifiable work proposal can retain its methods and semantic choices
      // while the binder diagnoses extraneous fields. Never pass through a field
      // hidden from this opening but meaningful to the wider conversation control.
      if (unknown.length && (!args.taskIntent || unknown.some(key => Object.hasOwn(semantic.properties, key) || key === "memoryAction"))) return { feedback: `Unknown work fields: ${unknown.map(key => "/" + key).join(", ")}. Use the current schema; Runtime derives short goals and memory bookkeeping.` };
      if (needsGoalSummary && (typeof chosenGoal !== "string" || !chosenGoal || chosenGoal.length > goalSchema!.maxLength || chosenGoal === input))
        return { feedback: "Use /effectiveGoal for the current business outcome within the declared goal limit; preserve the original requirements." };
      const { skillIds: skills, capabilityIds: capabilities, ...resolutionInput } = args;
      return choose({ ...(skills === undefined ? {} : { skillIds: skills }), ...(capabilities === undefined ? {} : { capabilityIds: capabilities }) },
        { ...resolutionInput, effectiveGoal: chosenGoal });
    },
  };
}
