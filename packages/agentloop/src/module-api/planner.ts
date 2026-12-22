export { PLAN_DRAFT_V2_SCHEMA, PLAN_DRAFT_V2_TOOL, DELIVERY_PLAN_DRAFT_V2_TOOL,
  type PlanDraftV2Input } from "../planning/plan-draft.ts";
export { selectionSchema, type MethodSelection } from "../planning/method-selection.ts";
export { PLANNING_INPUT_TOOL, parsePlanningInput } from "../planning/input-control.ts";

import type { DecisionIdentity, Preparation } from "./shared.ts";
import type { MethodSelection } from "../planning/method-selection.ts";
import type { PlanDraftV2Input } from "../planning/plan-draft.ts";
import type { PlanDiagnostic } from "../planning/plan-diagnostics.ts";

export type PlannerPurpose = "methods" | "work_graph";
export interface PlannerDescriptor extends DecisionIdentity {
  readonly contract: "methods/v1+planDraft/v2+turnInputs/v3";
  readonly purposes: readonly PlannerPurpose[];
}
export interface PlannerView {
  readonly purpose: PlannerPurpose;
  readonly scope: "initial" | "next_round" | "revision" | "work_transition";
  readonly userText: string;
  readonly goal: string;
  readonly targetIds: readonly string[];
  readonly facts: Readonly<Record<string, unknown>>;
  readonly skills: readonly { readonly id: string; readonly name: string; readonly description: string }[];
}
export interface PlannerCorrection {
  readonly candidate?: unknown;
  readonly diagnostics?: readonly PlanDiagnostic[];
  readonly feedback?: string;
}
export type PlannerCandidate = MethodSelection | PlanDraftV2Input;
export type PlannerPreparation = Preparation<PlannerCandidate, {
  readonly instructions: string;
  readonly contractLines?: readonly string[];
}>;
export interface PlannerModule {
  readonly descriptor: PlannerDescriptor;
  prepare(view: PlannerView, correction?: PlannerCorrection): PlannerPreparation;
}
