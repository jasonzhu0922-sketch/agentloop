/** Protocol values only. Inputs and errors are validated by Runtime. */
export { planDiagnosticAt, planDiagnostic, applyPlanFieldEdits, type PlanDiagnostic } from "../planning/plan-diagnostics.ts";
export type { HumanLoopRequirement, HumanLoopResponseSchema } from "../shared/human-loop-input.ts";
export type Preparation<D, P> =
  | { readonly kind: "proposal"; readonly proposal: D }
  | { readonly kind: "model"; readonly prompt: P };

export interface DecisionIdentity {
  readonly id: string;
  readonly version: string;
  readonly kind: "deterministic" | "model";
}
