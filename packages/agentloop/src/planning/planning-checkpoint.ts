import { observationHash } from "../runtime/observation-identity.ts";
import type { TaskSpec } from "./contracts.ts";
import { readPlanDiagnostics, type PlanDiagnostic } from "./plan-diagnostics.ts";

export interface PlanningCheckpoint {
  readonly schema: "agentloop.planningCheckpoint/v1";
  readonly basisDigest: string;
  readonly revision: number;
  readonly candidate: unknown;
  readonly diagnostics: readonly PlanDiagnostic[];
  readonly feedback: string;
}

export function planningBasisDigest(task: TaskSpec): string {
  const { planningCheckpoint: _checkpoint, ...basis } = task;
  const userAuthority = task.userAuthority;
  if (!userAuthority) return observationHash(basis);
  // A positive planner confirmation authorizes another attempt; it does not
  // amend the goal, constraints, grants, or rejected candidate's decision basis.
  const humanLoopAnswers = userAuthority.humanLoopAnswers.filter(answer =>
    !(answer.origin === "planner" && answer.resumeMode === "recovery_review"
      && answer.question.kind === "confirmation" && answer.question.responseType === "confirm" && answer.value === true));
  return observationHash({ ...basis, userAuthority: { ...userAuthority, humanLoopAnswers } });
}

/** Rejected drafts stay in the existing event ledger. They never become an
 * admitted Plan, a native executed tool exchange, or a user-visible result. */
export function planningCheckpointFromEvents(events: readonly { type: string; data: Readonly<Record<string, unknown>> }[]): PlanningCheckpoint | undefined {
  let latestRevision = 0;
  let incomplete: PlanningCheckpoint | undefined;
  for (const event of [...events].reverse()) {
    if (["plan.admitted", "planning.outcome_plan.admitted"].includes(event.type)) return undefined;
    if (!["planning.draft.rejected", "planning.draft.received"].includes(event.type)) continue;
    if (Number.isSafeInteger(event.data.revision)) latestRevision = Math.max(latestRevision, Number(event.data.revision));
    if (event.data.privatePlanDraft === undefined) {
      if (incomplete === undefined && typeof event.data.basisDigest === "string" && latestRevision > 0) incomplete = {
        schema: "agentloop.planningCheckpoint/v1", basisDigest: event.data.basisDigest, revision: latestRevision, candidate: undefined,
        diagnostics: [], feedback: "The previous planning response was incomplete; submit a complete draft within the remaining budget.",
      };
      continue;
    }
    const { privatePlanDraft: candidate, basisDigest, revision, feedback } = event.data;
    const diagnostics = readPlanDiagnostics({ planDiagnostics: event.data.diagnostics ?? [] });
    if (candidate === undefined || typeof basisDigest !== "string" || !Number.isSafeInteger(revision) || Number(revision) < 1
      || feedback !== undefined && typeof feedback !== "string" || diagnostics === undefined) return undefined;
    return { schema: "agentloop.planningCheckpoint/v1", basisDigest, revision: latestRevision, candidate, diagnostics, feedback: typeof feedback === "string" ? feedback : "Candidate received before validation" };
  }
  return incomplete;
}

export function planCandidateProgressKey(value: unknown): string {
  const substantive = (item: unknown): unknown => Array.isArray(item) ? item.map(substantive)
    : item && typeof item === "object" ? Object.fromEntries(Object.entries(item).filter(([key]) => key !== "rationale" && key !== "reason")
      .map(([key, entry]) => [key, substantive(entry)])) : item;
  return observationHash(substantive(value));
}
