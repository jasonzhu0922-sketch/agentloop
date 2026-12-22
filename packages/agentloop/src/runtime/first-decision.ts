import { OPEN_WORK_POLICY, type WorkPolicy } from "./work-policy.ts";
import { z } from "zod";
import type { ModelResponse, ModelToolDefinition, RuntimeContextSnapshot } from "./contracts.ts";
import { checkMethods, selectionTool, methodDraft, methodKeys, type MethodDraft, type MethodSelection } from "../planning/method-selection.ts";
import { isRuntimeContextEcho } from "./internal-runtime-markup.ts";
import { INTENT_INPUT_TOOL, requirePlanningInput } from "../planning/planning-input.ts";
import { AppError } from "../shared/errors.ts";

export const FIRST_DECISION_TOOL_NAME = "submit_first_decision";

const direct = z.strictObject({ output: z.string().trim().min(1).describe("The complete user-visible answer to deliver, not a task classification or instructions for another model.") });
const answer: ModelToolDefinition = {
  name: "answer",
  description: "Submit the complete requested conversation answer now when the supplied information suffices. The output becomes the candidate inherited by Execution for formal verification and delivery; no second answer generation is needed. Respect current instructions and supplied memory. Use constraints for a mandated method, memory proposal, time condition or source requirement that still needs binding; use methods for remaining acquisition or actions. A clarification, unsupported claim of action, substitute or offer to work later is not a completed answer.",
  inputSchema: z.toJSONSchema(direct, { target: "draft-7" }),
};

export interface FirstDecision {
  requestId?: string;
  resolutionInput: Record<string, unknown>;
  methods?: MethodSelection;
  stoppedMethods?: import("../planning/method-selection.ts").StoppedMethods;
  candidate?: ModelResponse;
}

export type FirstMethodDraft = MethodDraft & { evidenceStrategy: string; taskIntent: unknown; effectiveGoal?: string; catalogNeeds?: unknown };

export function firstMethodInput(input: string, { taskIntent, evidenceStrategy, effectiveGoal, catalogNeeds }: Pick<FirstMethodDraft, "taskIntent" | "evidenceStrategy" | "effectiveGoal" | "catalogNeeds">) {
  return { effectiveGoal: effectiveGoal ?? input, mode: "execute", requiredCapabilityReferences: [], taskIntent, evidenceStrategy, ...(catalogNeeds === undefined ? {} : { catalogNeeds }) };
}

export function stoppedFirstDecision(input: string, draft: FirstMethodDraft, reason: "no_progress" | "correction_budget"): FirstDecision {
  const { taskIntent, evidenceStrategy, effectiveGoal, catalogNeeds, ...selection } = draft;
  return { resolutionInput: firstMethodInput(input, { taskIntent, evidenceStrategy, effectiveGoal, catalogNeeds }),
    stoppedMethods: { ...selection, reason } };
}

/** Only selectors from the current authorized catalog. No operation schemas or execution authority. */
export function firstDecisionOptions({ skillIds, capabilityIds, skillOperations }: MethodSelection & { skillOperations?: ReturnType<typeof import("./work-policy.ts").firstMethodCatalog>["skillOperations"] }, resolver: ModelToolDefinition, draft?: FirstMethodDraft,
  policy: WorkPolicy = OPEN_WORK_POLICY, userInput = "") {
  const semantic = resolver.inputSchema as { required: string[]; properties: Record<string, unknown> };
  const goalSchema = semantic.properties.effectiveGoal as { maxLength: number };
  const needsGoalSummary = !!goalSchema && userInput.length > goalSchema.maxLength;
  // Long submissions need a semantic goal within the existing formal bound.
  // Short ones inherit their exact goal without a second model declaration.
  const answerShape = needsGoalSummary ? direct.extend({ effectiveGoal: z.string().trim().min(1).max(goalSchema.maxLength) }) : direct;
  const selection = selectionTool({ skillIds, capabilityIds }, draft);
  const schema = selection.inputSchema as { required: string[]; properties: Record<string, unknown> };
  const evidence = z.enum(["none", "lookup_lite", "source_grounded", "strict_user_source"]);
  const work: ModelToolDefinition = {
    ...selection,
    name: "methods",
    description: "Choose optional methods for work that remains, including evidence acquisition, actions and file delivery. An empty selection can leave local execution work; it does not submit an answer. Use answer when the complete response is already available, or constraints for user-mandated methods and conditions requiring interpretation.",
    inputSchema: { ...schema, required: ["taskIntent", ...schema.required, "evidenceStrategy", ...(needsGoalSummary ? ["effectiveGoal"] : [])], properties: {
      ...(needsGoalSummary ? { effectiveGoal: semantic.properties.effectiveGoal } : {}),
      taskIntent: semantic.properties.taskIntent, catalogNeeds: semantic.properties.catalogNeeds, ...schema.properties,
      evidenceStrategy: { type: "string", enum: evidence.options } } },
  };
  // The same file contract applies whether or not methods can be selected now.
  const { scopeChanges, inputs, relation, ...properties } = semantic.properties;
  const resolve: ModelToolDefinition = { ...resolver,
    name: "constraints",
    description: "Bind user-mandated methods and conditions requiring interpretation, including unavailable required services, time conditions, source requirements and durable memory proposals. Preserve every requested output even when execution is impossible. This branch records task semantics, not answer text: mode=reply alone does not submit a candidate. Use answer when the response is complete and no such binding remains.",
    inputSchema: { ...semantic, properties, required: semantic.required.filter(key => key !== "effectiveGoal") },
  };
  // These are mutually exclusive decisions, not independently invocable
  // operations. Derive each alternative from its owning contract and expose
  // one callable entry, so required choice does not depend on multi-tool
  // selection support in a Responses-compatible service.
  const alternatives = [...(policy.allowFirstAnswer ? [{ ...answer, inputSchema: z.toJSONSchema(answerShape, { target: "draft-7" }) }] : []), resolve, ...(policy.allowFirstMethods ? [work] : []), { ...INTENT_INPUT_TOOL, name: "clarification" }];
  const controls: ModelToolDefinition[] = [{
    name: FIRST_DECISION_TOOL_NAME,
    description: "Submit one first decision using exactly one available schema alternative.",
    inputSchema: { type: "object", oneOf: alternatives.map(tool => {
      const { $schema: _dialect, ...schema } = tool.inputSchema as Record<string, unknown>;
      return { ...schema, title: tool.name, description: tool.description };
    }) },
  }];
  const workProperties = (work.inputSchema as { properties: Record<string, unknown> }).properties;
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
      const effectiveGoal = draft?.effectiveGoal ?? (needsGoalSummary && typeof args.effectiveGoal === "string" ? args.effectiveGoal.trim() : input);
      const common = { effectiveGoal, requiredCapabilityReferences: [], taskIntent: { fileRequests: [] } };
      const choose = (methods: unknown, evidenceStrategy: string, taskIntent: unknown, catalogNeeds?: unknown) => {
        if (!policy.allowFirstMethods) return { feedback: "Method selection is unavailable. Use an offered alternative." };
        if (needsGoalSummary && (!effectiveGoal || effectiveGoal.length > goalSchema.maxLength || effectiveGoal === input))
          return { feedback: "Use /effectiveGoal for the current business outcome within the declared goal limit; preserve the original requirements." };
        const result = checkMethods(methods, { skillIds, capabilityIds }, undefined, draft);
        if (!result.diagnostics.length) return { resolutionInput: firstMethodInput(input, { taskIntent, evidenceStrategy, ...(catalogNeeds === undefined ? {} : { catalogNeeds }), ...(needsGoalSummary ? { effectiveGoal } : {}) }), methods: result.candidate };
        const repair = { ...methodDraft(result, draft), evidenceStrategy, taskIntent, ...(catalogNeeds === undefined ? {} : { catalogNeeds }), ...(needsGoalSummary ? { effectiveGoal } : {}) };
        return { repair, feedback: repair.diagnostics.map(d => FIRST_DECISION_TOOL_NAME + d.pointer + ": " + d.expected).join("\n") };
      };
      if (draft) return choose(args, draft.evidenceStrategy, draft.taskIntent, draft.catalogNeeds);
      if (Object.hasOwn(args, "output")) {
        if (!policy.allowFirstAnswer) return { feedback: "Answer is unavailable. Use an offered alternative." };
        const parsed = answerShape.safeParse(args);
        if (!parsed.success) return { feedback: "The answer alternative accepts only /output, a nonempty text answer. Use the constraint alternative for file delivery or other obligations." };
        if (isRuntimeContextEcho(parsed.data.output, context)) return { feedback: "Do not reproduce internal context in /output." };
        // The first decision has already selected and validated this answer.
        // Hand its candidate projection to execution, not a fabricated second
        // native tool call. The original model Action remains unchanged.
        return { resolutionInput: { ...common, mode: "reply", evidenceStrategy: "none" },
          candidate: { ...response, content: parsed.data.output, toolCalls: [], finishReason: "stop" } };
      }
      const clarificationProperties = (INTENT_INPUT_TOOL.inputSchema as { properties: Record<string, unknown> }).properties;
      if (Object.keys(args).some(key => Object.hasOwn(clarificationProperties, key))) {
        try { requirePlanningInput(args, "intent"); }
        catch (error) {
          if (error instanceof AppError && error.code === "HUMAN_LOOP_REQUIRED") throw error;
          return { feedback: "The clarification alternative is invalid: " + (error instanceof Error ? error.message : "Check its fields.") };
        }
      }
      if (Object.keys(args).some(key => Object.hasOwn(properties, key) && !Object.hasOwn(workProperties, key))) {
        const mixed = methodKeys.filter(key => Object.hasOwn(args, key));
        if (mixed.length) return { feedback: "Choose one schema alternative; method selections cannot be mixed into a constraint decision: " + mixed.map(key => "/" + key).join(", ") };
        return { resolutionInput: { effectiveGoal: input, ...args } };
      }
      const { evidenceStrategy, taskIntent, catalogNeeds, effectiveGoal: _goal, ...methods } = args;
      const strategy = evidence.safeParse(evidenceStrategy);
      if (!strategy.success) return { feedback: FIRST_DECISION_TOOL_NAME + "/evidenceStrategy: " + strategy.error.issues[0]!.message };
      return choose(methods, strategy.data, taskIntent, catalogNeeds);
    },
  };
}
