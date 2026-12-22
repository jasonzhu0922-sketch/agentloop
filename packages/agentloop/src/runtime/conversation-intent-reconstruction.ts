import type { ConversationWorkingSet } from "../planning/contracts.ts";

/** Read-only history for semantic reconstruction; it grants no execution authority. */
export function conversationReconstructionContext(
  workset: ConversationWorkingSet | undefined,
  goalCandidateIds: ReadonlyMap<string, string>,
) {
  const plans = workset?.planCursors ?? [];
  return {
    schema: "agentloop.conversationHistoryReconstruction/v1",
    totalRunCount: workset?.runCount ?? 0,
    includedRunCount: goalCandidateIds.size,
    historyTruncated: (workset?.runCount ?? 0) > goalCandidateIds.size,
    // Array order is the durable conversation order, not selector numbering.
    chronology: (workset?.priorRuns ?? []).map((run) => ({
      goalCandidateId: goalCandidateIds.get(run.runId), status: run.status, input: run.input,
    })),
    priorPlans: plans.map((plan) => ({
      goalCandidateId: goalCandidateIds.get(plan.runId), goal: plan.goal, status: plan.status,
      stepCount: plan.steps.length, stepsTruncated: plan.steps.length > 32,
      steps: plan.steps.slice(0, 32).map((step) => ({
        id: step.id, objective: step.objective, status: step.status, dependencies: step.dependencies,
        ...(step.error === undefined ? {} : { error: step.error }),
      })),
    })),
    outcomeRelations: (workset?.outcomeRelations ?? []).map((edge) => ({
      goalCandidateId: goalCandidateIds.get(edge.runId),
      targetGoalCandidateId: goalCandidateIds.get(edge.targetRunId), relation: edge.relation, state: edge.state,
    })),
    resultPolicy: "Only publishedResults under a producer are published Result candidates. Plan completion text, failure text, and truncated summaries are not replacements for a bound Result.",
  };
}
