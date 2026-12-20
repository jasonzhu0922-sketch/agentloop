import { badRequest } from "../shared/errors.ts";
import type { ExecutionPlan, PlanProposal, PlanStep } from "./contracts.ts";

export function isLeafStep(step: PlanStep): boolean {
  return step.kind === "leaf";
}

export function activeLeafSteps(plan: ExecutionPlan): PlanStep[] {
  return plan.steps.filter((step) => isLeafStep(step) && step.retiredAt === undefined);
}

export function isPlanLeafComplete(plan: ExecutionPlan): boolean {
  return activeLeafSteps(plan).every((step) => step.status === "completed");
}

export function dependsOnStep(stepId: string, ancestorId: string, steps: readonly PlanProposal["steps"][number][], visited = new Set<string>()): boolean {
  if (visited.has(stepId)) return false;
  visited.add(stepId);
  const step = steps.find((candidate) => candidate.id === stepId);
  return step?.dependencies.some((id) => id === ancestorId || dependsOnStep(id, ancestorId, steps, visited)) === true;
}

/** Older hosts sent an empty array on every step. A pending nonempty legacy
 * declaration needs an explicit migration before it can be admitted. */
export function withoutLegacyRequiredFacts<T extends object>(step: T): T {
  if (!("requiredFacts" in step)) return step;
  const { requiredFacts, ...current } = step;
  if (!Array.isArray(requiredFacts) || requiredFacts.length > 0) {
    throw badRequest("Migrate the retired requiredFacts field: keep source selection in inputs and requested outcomes in the objective or acceptance criteria.");
  }
  return current as T;
}
