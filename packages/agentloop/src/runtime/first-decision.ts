import { z } from "zod";
import type { ModelResponse, ModelToolDefinition, RuntimeContextSnapshot } from "./contracts.ts";
import { selectionTool, selectionSchema, type MethodSelection } from "../planning/method-selection.ts";
import { isRuntimeContextEcho } from "./internal-runtime-markup.ts";

const direct = z.strictObject({ output: z.string().trim().min(1) });
const answer: ModelToolDefinition = {
  name: "submit_step_candidate",
  description: "Deliver a complete self-contained text answer now, only when the submission alone suffices. This choice declares no required file, source, lookup, user-specified method, memory change, time binding or external action. Otherwise choose work or resolve the necessary constraints.",
  inputSchema: z.toJSONSchema(direct, { target: "draft-7" }),
};

export interface FirstDecision {
  resolutionInput: Record<string, unknown>;
  methods?: MethodSelection;
  candidate?: ModelResponse;
}

/** Only selectors from the current authorized catalog. No operation schemas or execution authority. */
export function firstDecisionOptions({ skillIds, capabilityIds }: MethodSelection, resolver: ModelToolDefinition) {
  const selection = selectionTool({ skillIds, capabilityIds });
  const schema = selection.inputSchema as { properties: Record<string, Record<string, unknown>> };
  const decisions = (["skillIds", "capabilityIds"] as const).filter(key =>
    (key === "skillIds" ? skillIds : capabilityIds).length > 0);
  // Omission is not an explicit decision to use only base operations.
  for (const key of decisions) delete schema.properties[key].default;
  const evidence = z.enum(["none", "lookup_lite", "source_grounded", "strict_user_source"]);
  const work: ModelToolDefinition = {
    ...selection,
    description: "Start execution for a clear request with a chat result, including lookups. Choose the needed capability IDs or Skills from the catalog now. Use empty arrays for base operations.",
    inputSchema: { ...schema, required: [...decisions, "evidenceStrategy"], properties: { ...schema.properties,
      evidenceStrategy: { type: "string", enum: evidence.options } } },
  };
  // A new, independent submission has no historical inputs to select, no
  // directory binding and no prior scope to revise. Keep one file inventory.
  const semantic = resolver.inputSchema as { required: string[]; properties: Record<string, unknown> };
  const { scopeChanges, inputMode, sourceBinding, relation, ...properties } = semantic.properties;
  const resolve: ModelToolDefinition = { ...resolver,
    description: "Resolve additional user constraints only: file inventory, distinct deliverables, time expressions, explicitly mandated methods, memory or unresolved conditions. For ordinary lookups use select_methods.",
    inputSchema: { ...semantic, properties, required: semantic.required.filter(key => key !== "effectiveGoal") },
  };
  const controls = [resolve, answer, work];
  return {
    controls,
    capabilityIds: new Set(capabilityIds),
    read(response: ModelResponse, input: string, context: RuntimeContextSnapshot): FirstDecision | { feedback: string } | undefined {
      if (response.toolCalls.length !== 1 || response.finishReason !== "tool_calls") return;
      const [call] = response.toolCalls;
      const common = { effectiveGoal: input, requiredCapabilityReferences: [], taskIntent: { deliverables: [] } };
      if (call.name === answer.name) {
        const parsed = direct.safeParse(call.arguments);
        if (!parsed.success) return { feedback: "submit_step_candidate accepts only /output, a nonempty text answer. Use resolution for file delivery or other obligations." };
        if (isRuntimeContextEcho(parsed.data.output, context)) return { feedback: "Do not reproduce internal context in /output." };
        return { resolutionInput: { ...common, mode: "reply", evidenceStrategy: "none" }, candidate: response };
      }
      if (call.name === resolver.name && call.arguments && typeof call.arguments === "object" && !Array.isArray(call.arguments)) {
        return { resolutionInput: { effectiveGoal: input, ...call.arguments } };
      }
      if (call.name !== work.name) return;
      const args = call.arguments;
      const parsed = selectionSchema.extend({ evidenceStrategy: evidence }).safeParse(args);
      if (!parsed.success) return { feedback: parsed.error.issues.map(issue =>
        "select_methods/" + issue.path.join("/") + ": " + issue.message).join("\n") };
      const { evidenceStrategy, ...choice } = parsed.data;
      for (const key of decisions) {
        if (!Object.hasOwn(args as object, key)) return { feedback: "select_methods/" + key + " requires an explicit choice. Select IDs or [] for none." };
        const ids = key === "skillIds" ? skillIds : capabilityIds;
        const invalid = choice[key].findIndex(id => !ids.includes(id));
        if (invalid !== -1) return { feedback: "select_methods/" + key + "/" + invalid + " must come from the current catalog." };
      }
      if (!skillIds.length && choice.skillIds.length || !capabilityIds.length && choice.capabilityIds.length)
        return { feedback: "Only methods from the current catalog are available." };
      return { resolutionInput: { ...common, mode: "execute", evidenceStrategy }, methods: choice };
    },
  };
}
