import { selectedUploadIds } from "./selected-inputs.ts";
import type { TaskSpec } from "./contracts.ts";
import { planningInputFacts } from "./selected-inputs.ts";
import { AppError } from "../shared/errors.ts";
import { intentQuestion, parsePlanningInput } from "./input-control.ts";
export { PLANNING_INPUT_TOOL, INTENT_INPUT_TOOL, parsePlanningInput } from "./input-control.ts";

type MaterialContext = { readonly userInput: string; readonly hasCandidates: boolean };

export function requirePlanningInput(value: unknown, phase: "intent" | "plan" = "plan", task?: TaskSpec,
  intent?: MaterialContext): never {
  const parsed = parsePlanningInput(phase === "intent" ? intentQuestion(value) : value);
  const schema = parsed.requirement.responseSchema;
  const asksFiles = schema.type === "form" && schema.fields.some(field => field.valueType === "source_files");
  if (asksFiles || parsed.reason === "missing_input") {
    const facts = task && planningInputFacts(task);
    const bound = facts?.selectedFiles?.length
      || facts?.observations?.some(item => item.selected) || selectedUploadIds(task?.canonicalState.intent.turnResolution)?.length;
    const refs = parsed.requirement.evidenceRefs;
    const gaps = task?.canonicalState.gaps.filter(gap => gap.status === "open" && gap.repairPrerequisite === "external_change"
      && (!gap.targetId || !task.targetScopeIds || task.targetScopeIds.includes(gap.targetId))) ?? [];
    const issued = new Set(gaps.flatMap(gap => [gap.id, "gap:" + gap.id]));
    const quote = (value as { additionalMaterialQuote?: unknown }).additionalMaterialQuote;
    const original = task?.canonicalState.intent.userInput ?? intent?.userInput;
    const separate = typeof quote === "string" && quote.trim().length > 0 && original?.includes(quote.trim());
    const invalid = refs.some(ref => (ref.startsWith("gap:") || ref.startsWith("goal:")) && !issued.has(ref));
    if (invalid || quote !== undefined && !separate || (bound || intent?.hasCandidates) && !separate && !refs.some(ref => issued.has(ref))) {
      throw new AppError("PLANNING_ERROR", invalid ? "Use only issued references for open material gaps."
        : "Check the existing sources or use the bound input in execution. For a separate new upload supply additionalMaterialQuote from the current user.",
        422, { materialRequestRejected: true, boundInput: Boolean(bound) });
    }
  }
  throw new AppError("HUMAN_LOOP_REQUIRED", "Planning awaits a required user prerequisite", 409,
    { planningInput: true, phase, ...parsed });
}
