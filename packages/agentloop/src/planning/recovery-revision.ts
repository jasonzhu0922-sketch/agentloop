import { AppError } from "../shared/errors.ts";
import type { ExecutionPlan, PlanProposal } from "./contracts.ts";
import type { RuntimeResultRecord } from "../runtime/runtime-result.ts";

/** Reconstruct a complete remaining graph; history is carried by Runtime. */
export function buildRecoveryRevision(proposal: PlanProposal, current: ExecutionPlan,
  availableResults: readonly RuntimeResultRecord[] = [], reassessmentStepIds: readonly string[] = []): PlanProposal {
  if (proposal.replan !== true) throw new AppError("PLAN_NOT_ADMITTED", "Local Plan revision is retired; submit a complete goal replan", 422,
    { recoveryStage: "structure", reason: "retired_local_revision" });
  if (proposal.basePlanVersion !== undefined && proposal.basePlanVersion !== current.version) {
    throw new AppError("PLAN_NOT_ADMITTED", "Replan basis is stale", 422);
  }
  const completed = current.steps.filter(step => step.retiredAt === undefined && step.status === "completed" && !reassessmentStepIds.includes(step.id));
  const completedIds = new Set(completed.map(step => step.id));
  const producerByResult = new Map(availableResults.filter(result => result.producer.planId === current.id
    && result.producer.stepId !== undefined && completedIds.has(result.producer.stepId))
    .map(result => [result.ref.resultId, result.producer.stepId!]));
  const proposalIds = new Set(proposal.steps.map(step => step.id));
  if (proposalIds.size !== proposal.steps.length || proposal.steps.some(step => current.steps.some(old => old.id === step.id))) {
    throw new AppError("PLAN_NOT_ADMITTED", "A replan requires unique new Step identities", 422, { recoveryStage: "structure" });
  }
  const steps = proposal.steps.map(step => ({ ...step, dependencies: [...new Set([...step.dependencies,
    ...(step.inputResultRefs ?? []).flatMap(ref => producerByResult.has(ref.resultId) ? [producerByResult.get(ref.resultId)!] : []),
  ])] }));
  const graph = new Map([...completed.map(step => [step.id, step.dependencies] as const), ...steps.map(step => [step.id, step.dependencies] as const)]);
  const visiting = new Set<string>(), visited = new Set<string>();
  const visit = (id: string): void => {
    if (visiting.has(id)) throw new AppError("PLAN_NOT_ADMITTED", "Replan dependency graph contains a cycle", 422, { recoveryStage: "structure" });
    if (visited.has(id)) return;
    visiting.add(id);for (const dependency of graph.get(id) ?? []) if (graph.has(dependency)) visit(dependency);
    visiting.delete(id);visited.add(id);
  };
  for (const id of graph.keys()) visit(id);
  return { ...proposal, basePlanVersion: current.version, retainedStepIds: completed.map(step => step.id), steps };
}
