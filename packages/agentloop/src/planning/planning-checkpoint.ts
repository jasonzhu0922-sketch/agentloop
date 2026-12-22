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
  readonly graphRequested?: true;
  readonly admissionRejected?: true;
  /** A sent request can outlive its last saved candidate. */
  readonly dispatchedTurn?: number;
  readonly graphStop?: "no_strategy" | "repeated_failure" | "budget_exhausted";
  /** Method drafts have a distinct decision scope and consume the same turn budget. */
  readonly methodSelection?: { turn: number; remainingConflicts: number; conflictCounts?: Record<string, number>; stop?: "no_progress" | "correction_budget" };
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
  let methodRequest: PlanningCheckpoint | undefined;
  let graphRequest: { basisDigest: string; turn: number } | undefined;
  let graphStop: PlanningCheckpoint["graphStop"];
  const graph = (checkpoint: PlanningCheckpoint): PlanningCheckpoint => ({
    ...checkpoint,
    ...(graphRequest?.basisDigest === checkpoint.basisDigest && { dispatchedTurn: graphRequest.turn }),
    ...(graphStop && { graphStop }),
  });
  let incomplete: PlanningCheckpoint | undefined;
  for (const event of [...events].reverse()) {
    // A preview pass is not a transaction committing a Plan. Revalidate the
    // received candidate until the actual admission boundary is visible.
    if (event.type === "plan.admitted" || event.type === "human_loop.answered") break;
    if (event.type === "planning.turn.started" && event.data.purpose === "method_selection") {
      if (graphRequest || incomplete) break;
      const { turn, basisDigest } = event.data;
      if (!Number.isSafeInteger(turn) || Number(turn) < 1 || typeof basisDigest !== "string") continue;
      if (methodRequest && methodRequest.basisDigest !== basisDigest) break;
      // A request spends a turn but creates neither a candidate nor an edit revision.
      methodRequest ??= { schema: "agentloop.planningCheckpoint/v1", basisDigest, revision: 0,
        dispatchedTurn: Number(turn), candidate: undefined, diagnostics: [], feedback: "",
        methodSelection: { turn: 0, remainingConflicts: 0 } };
      continue;
    }
    if (methodRequest && (event.type === "planning.graph.requested" ||
      (event.type === "planning.draft.rejected" || event.type === "planning.draft.received") &&
      (event.data.basisDigest !== methodRequest.basisDigest || event.data.purpose !== "method_selection"))) break;
    if (!graphRequest && event.type === "planning.repair.decided") {
      const decision = event.data.decision;
      if (decision === "no_strategy" || decision === "repeated_failure" || decision === "budget_exhausted")
        graphStop = decision;
    }
    if (event.type === "planning.turn.started" && event.data.purpose === "work_graph"
        && !graphRequest && typeof event.data.basisDigest === "string" && Number.isSafeInteger(event.data.turn)) {
      graphRequest = { basisDigest: event.data.basisDigest, turn: Number(event.data.turn) };
    }
    if (event.type === "planning.graph.requested") {
      if (incomplete) return graph(incomplete);
      const { turn, basisDigest } = event.data;
      if (!Number.isSafeInteger(turn) || Number(turn) <= 0 || typeof basisDigest !== "string") return undefined;
      return graph({ schema: "agentloop.planningCheckpoint/v1", basisDigest, graphRequested: true,
        revision: Number(turn), candidate: undefined, diagnostics: [], feedback: "" });
    }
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
    const checkpoint: PlanningCheckpoint = { schema: "agentloop.planningCheckpoint/v1", basisDigest, revision: latestRevision,
      candidate, diagnostics, feedback: typeof feedback === "string" ? feedback : "Candidate received before validation" };
    if (event.data.purpose !== "method_selection") return graph(checkpoint);
    const { turn, reason, remainingConflicts, conflictCounts } = event.data;
    if (conflictCounts !== undefined && (!conflictCounts || typeof conflictCounts !== "object" || Array.isArray(conflictCounts)
      || Object.values(conflictCounts).some(n => !Number.isSafeInteger(n) || n < 1)
      || Object.values(conflictCounts).reduce((n, value) => n + value, 0) !== remainingConflicts)) return undefined;
    if (!Number.isSafeInteger(turn) || Number(turn) < 0 || revision !== latestRevision
      || !Number.isSafeInteger(remainingConflicts) || Number(remainingConflicts) < diagnostics.length
      || (event.type === "planning.draft.rejected" ? !diagnostics.length : remainingConflicts !== 0)) return undefined;
    return { ...checkpoint, ...(methodRequest && { dispatchedTurn: methodRequest.dispatchedTurn }), methodSelection: { turn: Number(turn), remainingConflicts: Number(remainingConflicts), conflictCounts: conflictCounts as Record<string, number> | undefined,
      ...(reason === "no_progress" || reason === "correction_budget" ? { stop: reason } : {}) } };
  }
  if (methodRequest) return methodRequest;
  if (incomplete) return graph(incomplete);
  if (graphRequest) return graph({ schema: "agentloop.planningCheckpoint/v1", basisDigest: graphRequest.basisDigest,
    revision: graphRequest.turn, graphRequested: true, candidate: undefined, diagnostics: [], feedback: "" });
  return undefined;
}

export function planCandidateProgressKey(value: unknown): string {
  const substantive = (item: unknown): unknown => Array.isArray(item) ? item.map(substantive)
    : item && typeof item === "object" ? Object.fromEntries(Object.entries(item).filter(([key]) => key !== "rationale" && key !== "reason")
      .map(([key, entry]) => [key, substantive(entry)])) : item;
  return observationHash(substantive(value));
}
