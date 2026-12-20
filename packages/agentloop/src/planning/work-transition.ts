import { z } from "zod";
import { randomUUID } from "node:crypto";
import { AppError } from "../shared/errors.ts";
import type { ExecutionPlan, PlanProposal, PlanStep } from "./contracts.ts";
import type { AgentLoopToolEvidence, ModelMessage, ModelToolDefinition } from "../runtime/contracts.ts";
import type { CanonicalRunStateRef } from "../runtime/canonical-run-state.ts";
import type { RuntimeResultRef } from "../runtime/runtime-result.ts";

export const skillSelectionIds = (minimum: 0 | 1) => z.array(z.string().trim().min(1).max(128)).min(minimum).max(20)
  .refine(ids => new Set(ids).size === ids.length, "Select each Skill once");
export const WORK_TRANSITION_SCHEMA = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("select_skills"), skillIds: skillSelectionIds(1) }),
  z.strictObject({ kind: z.literal("replan"), reason: z.string().trim().min(1).max(2000) }),
]);
export type WorkTransitionRequest = z.infer<typeof WORK_TRANSITION_SCHEMA>;
export interface WorkTransitionBasis { readonly canonical: CanonicalRunStateRef; readonly planVersion: number; readonly stepId: string }
export interface WorkTransitionContext {
  // A verified application observation is internal. It is never accepted
  // by the model-facing work transition schema.
  readonly request: WorkTransitionRequest | { kind: "empty_result"; resultId: string; skillId: string; sourceResultIds: readonly string[] }; readonly callId: string; readonly basis: WorkTransitionBasis;
  readonly messages: readonly ModelMessage[]; readonly toolEvidence: readonly AgentLoopToolEvidence[]; readonly modelSteps: number;
}
export interface WorkTransitionControl {
  /** Frozen for the model request. No version, authority or target copies are requested from the model. */
  currentBasis(): WorkTransitionBasis;
  apply(context: WorkTransitionContext): Promise<void>;
  afterCommit?(context: Omit<WorkTransitionContext, "request" | "callId">, latest: readonly AgentLoopToolEvidence[]): Promise<boolean>;
}
export const WORK_TRANSITION_TOOL: ModelToolDefinition = {
  name: "request_work_transition",
  description: "Change the current work boundary. Select additional available Skills, or request planning of real dependencies/handoffs with a concrete reason. Use this control alone. Ordinary tool/parameter/method choices stay in the current work. This request grants no authority. To finish the current Step or advance to already scheduled work, return its result as text or submit_step_candidate; Runtime assesses, publishes and advances the existing graph. Replan only when that graph must change.",
  inputSchema: z.toJSONSchema(WORK_TRANSITION_SCHEMA, { target: "draft-7" }),
};
export function parseWorkTransition(value: unknown): WorkTransitionRequest {
  const parsed = WORK_TRANSITION_SCHEMA.safeParse(value);
  if (!parsed.success) throw new AppError("BAD_REQUEST", parsed.error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; "), 422);
  return parsed.data;
}

export function skillTransitionProposal(input: { plan: ExecutionPlan; step: PlanStep; skillIds: readonly string[];
  availableSkillIds: ReadonlySet<string>; inputResults: readonly RuntimeResultRef[] }): PlanProposal {
  const { plan, step } = input;
  if (input.skillIds.some(id => !input.availableSkillIds.has(id))) throw new AppError("TOOL_POLICY_DENIED", "Requested Skill is outside the current Run grant or is no longer available", 403);
  const added = input.skillIds.filter(id => !step.skillIds.includes(id));
  if (!added.length) throw new AppError("BAD_REQUEST", "These Skills are already selected; load/use their current authorized instructions instead", 422);
  // Only unfinished dependants need new identities; completed facts are retained by reference.
  const replaced = new Map<string, string>([[step.id, `work-${randomUUID()}`]]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const candidate of plan.steps.filter(item => item.retiredAt === undefined && !replaced.has(item.id))) {
      if (candidate.dependencies.some(id => replaced.has(id)) || candidate.parentId && replaced.has(candidate.parentId)) {
        if (candidate.status === "completed") throw new AppError("CONFLICT", "Completed work cannot depend on a changing unfinished scope", 409);
        replaced.set(candidate.id, `work-${randomUUID()}`); changed = true;
      }
    }
  }
  const steps = plan.steps.filter(item => replaced.has(item.id)).map(item => ({
    id: replaced.get(item.id)!, kind: item.kind, objective: item.objective, role: item.role,
    ...(item.parentId ? { parentId: replaced.get(item.parentId) ?? item.parentId } : {}),
    dependencies: item.dependencies.map(id => replaced.get(id) ?? id),
    skillIds: item.id === step.id ? [...item.skillIds, ...added] : item.skillIds,
    requiredCapabilities: item.requiredCapabilities, sourceConstraint: item.sourceConstraint,
    targetIds: item.executionBinding.targetIds, evidenceContract: item.evidenceContract, successCriteria: item.successCriteria.filter(criterion => !criterion.id.startsWith("delivery_target:") && !["round_completion", "round_progress"].includes(criterion.id)),
    executionContexts: item.executionBinding.executionContexts,
    inputResultRefs: item.id === step.id ? [...new Map([...(item.executionBinding.inputResultRefs ?? []), ...input.inputResults].map(ref => [ref.resultId, ref])).values()]
      : item.executionBinding.inputResultRefs,
  }));
  return { goal: plan.goal, shape: "recovery_patch", basePlanVersion: plan.version,
    selectedSkillIds: [...new Set([...plan.selectedSkillIds, ...added])], steps,
    retainedStepIds: plan.steps.filter(item => item.retiredAt === undefined && !replaced.has(item.id)).map(item => item.id),
    ...(plan.roundScope ? { roundScope: plan.roundScope } : {}) };
}
