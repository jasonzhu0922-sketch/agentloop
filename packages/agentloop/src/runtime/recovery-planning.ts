import { activationPrerequisiteMet, unsatisfiedToolCapabilities, unresolvedToolSourceIds } from "../planning/step-execution-binding.ts";
import { resolveCapabilityRequirements } from "../planning/capability-requirements.ts";
import type { ExecutionPlan, PlanProposal, PlanningToolSummary } from "../planning/contracts.ts";
import type { CanonicalGoalGap, CanonicalRunState } from "./canonical-run-state.ts";
import type { RuntimeActionRecord } from "./runtime-action-repository.ts";

/** Historical decision records remain readable; new continuation submits only Runtime-bound resume_step. */
export type RecoveryDecisionKind = "resume_step" | "revise_plan" | "ask_user" | "fail";

export interface RecoveryDecisionProposal {
  readonly actionId: string;
  readonly expectedActionRevision: number;
  readonly decision: RecoveryDecisionKind;
  readonly rationale: string;
  readonly evidenceRefs: readonly string[];
  readonly planRevision?: PlanProposal;
  readonly question?: string;
}

export interface ExecutionCheckpointInput {
  readonly action: RuntimeActionRecord;
  readonly plan?: ExecutionPlan;
  readonly canonicalState: CanonicalRunState;
  readonly availableTools?: readonly PlanningToolSummary[];
  readonly availableSkills?: readonly { readonly id: string; readonly contentHash?: string; readonly package?: { readonly packageHash: string } }[];
}

export function recoveryContinuationStepIds(current: ExecutionPlan, revised: ExecutionPlan, gap: Pick<CanonicalGoalGap, "stepId" | "repairScopeStepIds">): readonly string[] {
  const priorScope = new Set(gap.repairScopeStepIds ?? (gap.stepId === undefined ? [] : [gap.stepId]));
  const candidates = revised.steps.filter(step => step.kind === "leaf" && step.retiredAt === undefined
    && (!current.steps.some(old => old.id === step.id) || priorScope.has(step.id)));
  const affectedTargets = new Set(current.steps.filter(step => priorScope.has(step.id)).flatMap(step => step.executionBinding.targetIds));
  // Acquisition-only boundaries have no delivery ownership. Their replacement
  // graph is the local continuation and must be assessed as a whole.
  if (affectedTargets.size === 0) return candidates.map(step => step.id);
  const seeds = candidates.filter(step => step.executionBinding.targetIds.some(id => affectedTargets.has(id)));
  if (seeds.length === 0) return [];
  const scope = new Set(seeds.map(step => step.id));
  const byId = new Map(candidates.map(step => [step.id, step]));
  const visit = (id: string) => {
    for (const dependency of byId.get(id)?.dependencies ?? []) {
      if (!byId.has(dependency) || scope.has(dependency)) continue;
      scope.add(dependency); visit(dependency);
    }
  };
  seeds.forEach(step => visit(step.id));
  return candidates.filter(step => scope.has(step.id)).map(step => step.id);
}

export function canResumeWork(input: ExecutionCheckpointInput): boolean {
  const step = input.plan?.steps.find(item => item.id === input.action.stepId && item.retiredAt === undefined);
  if (!step || input.action.planId !== input.plan?.id) return false;
  const binding = step.executionBinding;
  const selected = (input.availableSkills ?? []).filter(skill => step.skillIds.includes(skill.id));
  const tools = (input.availableTools ?? []).filter(tool => activationPrerequisiteMet(tool, selected));
  const live = new Set(tools.map(tool => tool.name));
  const bound = binding.resolvedToolNames.filter(name => live.has(name));
  if (step.skillIds.some(id => !input.availableSkills?.some(skill => skill.id === id))
    || unsatisfiedToolCapabilities(binding.requiredCapabilities, new Set(bound), tools, binding.requiredToolSourceIds).length
    || unresolvedToolSourceIds(binding.requiredToolSourceIds ?? [], bound, tools).length) return false;
  if (binding.schema === "agentloop.stepExecutionBinding/v2") {
    const named = resolveCapabilityRequirements((input.canonicalState.intent.turnResolution?.requiredCapabilityReferences ?? [])
      .filter(ref => ref.kind !== "skill"), [], tools);
    if (named.missing.length || named.toolNames.some(name => !bound.includes(name))) return false;
  }
  return step.status === "running";
}

export function recordedPlanProgress(plan: ExecutionPlan) {
  return { id: plan.id, version: plan.version, goal: plan.goal, selectedSkillIds: plan.selectedSkillIds,
    steps: plan.steps.map(step => ({ id: step.id, status: step.status, retiredAt: step.retiredAt,
      objective: step.objective, dependencies: step.dependencies,
      ...(step.sourceConstraint === undefined ? {} : { sourceConstraint: step.sourceConstraint }),
      ...(step.evidenceContract === undefined ? {} : { evidenceContract: step.evidenceContract }),
      executionBinding: { targetIds: step.executionBinding.targetIds, inputResultRefs: step.executionBinding.inputResultRefs },
      publishedResultId: step.evidence?.publishedResult?.ref.resultId })),
    note: "Recorded progress and Result lineage, not obligations for the new graph. Current user authority, canonical delivery requirements determine remaining work.",
  };
}

/** No age-based omission: every recorded Action remains represented.
 * Exact payloads stay with their durable Result and authorized reader. */
export function recordedActionProgress(actions: readonly RuntimeActionRecord[]) {
  return actions.map(action => ({ id: action.id, stepId: action.stepId, kind: action.kind, state: action.state,

    toolName: action.metadata.toolName, errorCode: action.errorCode }));
}
