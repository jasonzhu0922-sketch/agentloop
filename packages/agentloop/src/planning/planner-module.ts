import type { PlannerModule, PlannerView, PlannerPreparation, PlannerCorrection } from "../module-api/planner.ts";
import type { TaskSpec } from "./contracts.ts";
import { canonicalDeliveryPlanScope, canonicalTaskGoal } from "../runtime/canonical-run-state.ts";
import { decisionView, freeze } from "../runtime/decision-view.ts";
import type { WorkPolicy } from "../runtime/work-policy.ts";
import { AppError } from "../shared/errors.ts";

export function bindPlanner(module: PlannerModule, policy: WorkPolicy): PlannerModule {
  const d = module?.descriptor;
  if (!d || typeof module.prepare !== "function" || d.contract !== "methods/v1+planDraft/v2+turnInputs/v3"
      || typeof d.id !== "string" || !d.id.trim() || typeof d.version !== "string" || !d.version.trim()
      || !["deterministic", "model"].includes(d.kind) || !Array.isArray(d.purposes)
      || !d.purposes.includes("work_graph") || (policy.allowFirstMethods && !d.purposes.includes("methods")))
    throw new TypeError("An explicit Planner supporting the enabled methods/v1+planDraft/v2+turnInputs/v3 decisions is required");
  return freeze({ descriptor: { id: d.id, version: d.version, contract: d.contract,
    kind: d.kind, purposes: [...d.purposes] }, prepare: module.prepare.bind(module) });
}

function invalid(): never {
  throw new AppError("PLANNING_ERROR", "Invalid Planner preparation for the current purpose", 422,
    { initialPlanningTechnicalFailure: true, reason: "invalid_planner_preparation" });
}

export function preparePlanner(module: PlannerModule, task: TaskSpec, purpose: PlannerView["purpose"],
  facts: PlannerView["facts"], correction?: PlannerCorrection): PlannerPreparation {
  if (!module.descriptor.purposes.includes(purpose)) invalid();
  const scope = task.planningPurpose === "work_transition" || task.planningPurpose === "revision"
    ? task.planningPurpose : task.priorRoundResult ? "next_round" : "initial";
  const view: PlannerView = { scope, purpose, facts,
    userText: task.userAuthority?.originalUserInput ?? task.canonicalState.intent.userInput,
    goal: canonicalTaskGoal(task.canonicalState.intent),
    targetIds: canonicalDeliveryPlanScope(task.canonicalState, task.targetScopeIds).outstandingTargets.map(t => t.targetId),
    skills: task.availableSkills.map(({ id, name, description }) => ({ id, name, description })),
  };
  let result: PlannerPreparation;
  try {
    result = structuredClone(module.prepare(decisionView(view), decisionView(correction && {
      candidate: correction.candidate, diagnostics: correction.diagnostics, feedback: correction.feedback,
    })));
  } catch { invalid(); }
  if (!result || Object.keys(result).length !== 2) invalid();
  if (result.kind === "model" && module.descriptor.kind === "model") {
    const prompt = result.prompt;
    if (typeof prompt?.instructions !== "string" || !prompt.instructions.trim()
        || Object.keys(prompt).some(key => key !== "instructions" && (key !== "contractLines" || purpose !== "work_graph"))
        || prompt.contractLines !== undefined && (!Array.isArray(prompt.contractLines)
          || prompt.contractLines.some(line => typeof line !== "string" || !line.trim()))) invalid();
    return result;
  }
  if (result.kind !== "proposal" || module.descriptor.kind !== "deterministic"
      || !result.proposal || typeof result.proposal !== "object" || Array.isArray(result.proposal)
      || (purpose === "work_graph") !== ("schema" in result.proposal)) invalid();
  return result;
}
