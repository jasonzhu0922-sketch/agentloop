import { createHash } from "node:crypto";
import type { FailedBoundary } from "../planning/contracts.ts";
import { deliverySurface, type CanonicalDeliveryTarget } from "./canonical-run-state.ts";
import type { CurrentDecisionView } from "./current-decision-view.ts";

export const REPEATED_OBSERVATION = "unchanged_observation_after_synthesis_request";

/** Internal control handoff. This is neither a published Result nor an
 * assertion that a file or a user goal has passed semantic assessment. */
export interface StepReviewSnapshot {
  readonly schema: "agentloop.stepReviewSnapshot/v1";
  readonly jsonReadState?: import("./decision-working-set.ts").DecisionWorkingSet["jsonReadState"];
  readonly id: string;
  readonly purpose: "delivery_review" | "execution_diagnostic";
  readonly reason: string;
  readonly identity: CurrentDecisionView["identity"];
  readonly targets: CurrentDecisionView["workProducts"]["deliveryTargets"];
  readonly gap: CurrentDecisionView["currentGap"];
  readonly intent?: { readonly id: string; readonly revision: number };
}

/** Readiness permits asking Execution for text. Only the normal candidate
 * path can establish whether that answer meets the requested coverage. */
export function canRequestConversationCandidate(view: CurrentDecisionView, targets: readonly CanonicalDeliveryTarget[]): boolean {
  const { assessmentGaps, receipts } = view.currentGap;
  return targets.length > 0 && targets.every(target => deliverySurface(target) === "conversation"
      && target.status === "open" && target.ownerStepIds.includes(view.identity.stepId))
    && view.workProducts.deliveryTargets.length === 0 && view.candidateReadiness.readyForAssessment
    && assessmentGaps.length === 0 && receipts.missingToolEvidenceKinds.length === 0 && receipts.failedEvidenceKinds.length === 0;
}

export function freezeStepReview(view: CurrentDecisionView, reason: string, intent?: StepReviewSnapshot["intent"],
  hasConversationDelivery = false): StepReviewSnapshot {
  const purpose: StepReviewSnapshot["purpose"] = view.candidateReadiness.readyForAssessment && view.workProducts.deliveryTargets.length > 0
    && !hasConversationDelivery ? "delivery_review" : "execution_diagnostic";
  const basis = { purpose, reason, ...(intent === undefined ? {} : { intent }), identity: view.identity,
    targets: view.workProducts.deliveryTargets, gap: view.currentGap };
  const identity = { runId: view.identity.runId, planId: view.identity.planId, planVersion: view.identity.planVersion,
    stepId: view.identity.stepId, decisionBasisDigest: view.identity.decisionBasisDigest };
  return { schema: "agentloop.stepReviewSnapshot/v1", id: createHash("sha256").update(JSON.stringify({
    purpose, intent, identity, targets: view.workProducts.deliveryTargets.map(target => [target.targetId, target.path, target.versionId, target.sha256]),
  })).digest("hex"), ...basis };
}

export function executionStallBoundary(snapshot: StepReviewSnapshot, refs: readonly string[],
  rejectedCallIds: readonly string[] = []): FailedBoundary {
  return {
    stepId: snapshot.identity.stepId, missingEvidenceKinds: snapshot.gap.receipts.missingToolEvidenceKinds,
    violatedSkillRequirements: [], reusableEvidenceRefs: [...new Set(refs)],
    suggestedRepairShape: snapshot.reason === REPEATED_OBSERVATION ? "fail" : "repair_leaf",
    repairPrerequisite: "existing_evidence",
    unmetCriteria: [{ criterionId: snapshot.reason === "repeated_prepare_rejection" ? "valid_tool_invocation" : "execution_progress", status: "unverified",
      evidenceRefs: snapshot.reason === "repeated_prepare_rejection" ? [...rejectedCallIds] : [...new Set(refs)],
      rationale: `Execution stalled (${snapshot.reason}). Review the current inputs, source binding and work before selecting a changed strategy.`,
      contractIssue: snapshot.reason === "repeated_prepare_rejection"
        ? "The required operation never executed because its arguments failed Tool schema validation."
        : "Runtime execution diagnostic; no semantic assessment of the current deliverable was performed." }],
  };
}

export function reviewDeliveryText(snapshot: StepReviewSnapshot, userInput: string): string {
  const chinese = /[\u3400-\u9fff]/u.test(userInput);
  return [chinese ? "本次生成的文件：" : "Files generated for this request:",
    ...snapshot.targets.map(target => `- ${target.path}`)].join("\n");
}
