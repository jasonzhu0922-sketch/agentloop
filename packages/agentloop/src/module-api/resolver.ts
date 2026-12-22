export { resolverControl, type ResolverCandidateIds, type ResolverInputChoice } from "../runtime/resolver-control.ts";
export { RESOLVER_TASK_INTENT_SCHEMA } from "../runtime/resolver-delivery-schema.ts";
export { RESOLVER_TIME_REQUIREMENTS_SCHEMA } from "../runtime/resolver-time-schema.ts";
export { RESOLVER_METHODS_SCHEMA } from "../runtime/method-references.ts";
export { applyResolverFieldEdits, type ResolverCheckpoint } from "../runtime/resolver-edits.ts";
export { clarification, INTENT_INPUT_TOOL } from "../planning/input-control.ts";
export { runInputControl, type RunInputDraft } from "../runtime/run-input-control.ts";

import type { DecisionIdentity, Preparation } from "./shared.ts";
import type { RunInputDraft } from "../runtime/run-input-control.ts";
import type { PlanDiagnostic } from "../planning/plan-diagnostics.ts";
import type { z } from "zod";
import type { clarification } from "../planning/input-control.ts";

export type ResolverPurpose = "first_decision" | "conversation" | "run_input" | "input_conflict";
export interface ResolverDescriptor extends DecisionIdentity {
  readonly contract: "resolver/v4";
  readonly purposes: readonly ResolverPurpose[];
}
export interface ResolverView {
  readonly purpose: ResolverPurpose;
  readonly userText: string;
  readonly facts: Readonly<Record<string, unknown>>;
  readonly attachments?: readonly { readonly id: string; readonly name: string }[];
  readonly history?: readonly { readonly role: "user" | "assistant"; readonly content: string }[];
  readonly hasHistory: boolean;
  readonly reconstructing: boolean;
  readonly historyReviewOnly: boolean;
}
export interface ResolverCorrection {
  readonly candidate?: unknown;
  readonly diagnostics?: readonly PlanDiagnostic[];
  readonly feedback?: string;
}
export type ResolverCandidate =
  | { readonly control: "resolve_conversation_turn"; readonly arguments: Readonly<Record<string, unknown>> & {
      readonly effectiveGoal: string; readonly taskIntent: Readonly<Record<string, unknown>>;
      readonly inputs?: readonly import("../runtime/resolver-control.ts").ResolverInputChoice[];
    } }
  | { readonly control: "clarify_goal"; readonly arguments: z.input<typeof clarification> }
  | { readonly control: "submit_run_input_decision"; readonly arguments: RunInputDraft };

export type ResolverPreparation = Preparation<ResolverCandidate, { readonly instructions: string }>;
export interface ResolverModule {
  readonly descriptor: ResolverDescriptor;
  prepare(view: ResolverView, correction?: ResolverCorrection): ResolverPreparation;
}
