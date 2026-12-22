import { createHash } from "node:crypto";
import type { ConversationWorkingSet } from "../planning/contracts.ts";

/** Candidate aliases are presentation addresses, never Result identities or grants. */
export function conversationGoalRunIds(workset: ConversationWorkingSet | undefined): readonly string[] {
  if (!workset) return [];
  return workset.goalCandidateRunIds ?? [...new Set([
    ...workset.planCursors.map(cursor => cursor.runId), ...(workset.resolvedIntents ?? []).map(item => item.runId),
    ...workset.failedBoundaries.map(boundary => boundary.runId), ...(workset.activeGoal ? [workset.activeGoal.runId] : []),
    ...(workset.priorRuns ?? []).map(run => run.runId),
  ])];
}


export function resultCatalogVersion(cards: NonNullable<ConversationWorkingSet["resultCards"]>) {
  if (cards.some(card => !card.payloadSha256)) return undefined;
  const members = cards.map(({ result, producer, kind, payloadSha256 }) =>
    JSON.stringify([producer.runId, producer.planId, producer.stepId, kind, result.resultId, payloadSha256]));
  return createHash("sha256").update(JSON.stringify(members.sort())).digest("hex");
}

export function hasCompleteResultCatalog(workset: ConversationWorkingSet, runId: string) {
  const proof = workset.priorRuns?.find(run => run.runId === runId)?.resultCatalogVersion;
  return !!proof && proof === resultCatalogVersion(workset.resultCards?.filter(c => c.producer.runId === runId) ?? []);
}
