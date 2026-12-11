import type { ExecutionPlan } from "./contracts.ts";
import { parseRoundScope } from "./round-scope.ts";
import { assertPlanAdmissionMetadata } from "./progressive-plan.ts";
import { AppError } from "../shared/errors.ts";

export function parsePlanStorageMetadata(json: string | undefined): Pick<ExecutionPlan, "roundScope" | "admission"> {
  if (json === undefined) return {};
  const value = JSON.parse(json);
  if (value?.schema === "agentloop.planStorageMetadata/v1") {
    if (!value.admission) throw new AppError("PLAN_NOT_ADMITTED", "Plan storage metadata is missing admission", 422);
    assertPlanAdmissionMetadata(value.admission);
    return { roundScope: parseRoundScope(value.roundScope), admission: value.admission };
  }
  // Original strict-v1 representation remains readable and writable.
  return { roundScope: parseRoundScope(value) };
}
export function encodePlanStorageMetadata(plan: Pick<ExecutionPlan, "roundScope" | "admission">): string | undefined {
  if (plan.admission) {
    assertPlanAdmissionMetadata(plan.admission);
    return JSON.stringify({ schema: "agentloop.planStorageMetadata/v1", roundScope: plan.roundScope ?? null, admission: plan.admission });
  }
  return plan.roundScope === undefined ? undefined : JSON.stringify(plan.roundScope);
}
