import { z } from "zod";
import { randomUUID } from "node:crypto";
import { AppError } from "../shared/errors.ts";
import type { ExecutionPlan, PlanProposal, PlanStep } from "./contracts.ts";
import type { AgentLoopToolEvidence, ModelMessage, ModelToolDefinition } from "../runtime/contracts.ts";
import type { CanonicalRunStateRef } from "../runtime/canonical-run-state.ts";
import type { RuntimeResultRef } from "../runtime/runtime-result.ts";

import { selectionSchema } from "./method-selection.ts";
import { isMethodCapability } from "./capability-catalog.ts";

export const WORK_TRANSITION_SCHEMA = z.discriminatedUnion("kind", [
  selectionSchema.extend({ kind: z.literal("select_methods") }),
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
  description: "Change the current work boundary. Select the complete next set of optional Skills and business capabilities (include any to keep, mandatory bindings persist), or request planning of real dependencies/handoffs with a concrete reason. Use this control alone. Ordinary tool/parameter/method choices stay in the current work. This request grants no authority. To finish the current Step or advance to already scheduled work, return its result as text or submit_step_candidate; Runtime assesses, publishes and advances the existing graph. Replan only when that graph must change.",
  inputSchema: z.toJSONSchema(WORK_TRANSITION_SCHEMA, { target: "draft-7" }),
};
export function parseWorkTransition(value: unknown): WorkTransitionRequest {
  const parsed = WORK_TRANSITION_SCHEMA.safeParse(value);
  if (!parsed.success) throw new AppError("BAD_REQUEST", parsed.error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; "), 422);
  if (parsed.data.kind === "select_methods" && !parsed.data.skillIds.length && !parsed.data.capabilityIds.length)
    throw new AppError("BAD_REQUEST", "Select at least one method to change current work", 422);
  return parsed.data;
}

export function methodTransitionProposal(input: { plan: ExecutionPlan; step: PlanStep; skillIds: readonly string[];
  capabilityIds: readonly string[]; availableCapabilityIds: ReadonlySet<string>;
  fixedSkillIds?: readonly string[]; fixedCapabilityIds?: readonly string[];
  availableSkillIds: ReadonlySet<string>; inputResults: readonly RuntimeResultRef[] }): PlanProposal {
  const { plan, step } = input;
  if (input.skillIds.some(id => !input.availableSkillIds.has(id))) throw new AppError("TOOL_POLICY_DENIED", "Requested Skill is outside the current Run grant or is no longer available", 403);
  const missing = input.capabilityIds.filter(id => !isMethodCapability(id) || !input.availableCapabilityIds.has(id));
  if (missing.length) throw new AppError("TOOL_POLICY_DENIED", "Business capabilities outside the granted source scope: " + missing.join(", "), 403,
    { missingCapabilityIds: missing, stepId: step.id });
  const skills = [...new Set([...(input.fixedSkillIds ?? []), ...input.skillIds])];
  const capabilities = [...new Set([...step.requiredCapabilities.filter(id => !isMethodCapability(id)),
    ...(input.fixedCapabilityIds ?? []), ...input.capabilityIds])];
  const same = (before: readonly string[], after: string[]) => before.length === after.length && before.every(id => after.includes(id));
  if (same(step.skillIds, skills) && same(step.requiredCapabilities, capabilities))
    throw new AppError("BAD_REQUEST", "The requested methods are already selected", 422);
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
    skillIds: item.id === step.id ? skills : item.skillIds,
    requiredCapabilities: item.id === step.id ? capabilities : item.requiredCapabilities, sourceConstraint: item.sourceConstraint,
    targetIds: item.executionBinding.targetIds, evidenceContract: item.evidenceContract, successCriteria: item.successCriteria.filter(criterion => !criterion.id.startsWith("delivery_target:") && !["round_completion", "round_progress"].includes(criterion.id)),
    executionContexts: item.executionBinding.executionContexts,
    inputResultRefs: item.id === step.id ? [...new Map([...(item.executionBinding.inputResultRefs ?? []), ...input.inputResults].map(ref => [ref.resultId, ref])).values()]
      : item.executionBinding.inputResultRefs,
  }));
  return { goal: plan.goal, shape: "recovery_patch", basePlanVersion: plan.version,
    selectedSkillIds: [...new Set([...plan.steps.filter(item => item.retiredAt === undefined && !replaced.has(item.id))
      .flatMap(item => item.skillIds), ...steps.flatMap(item => item.skillIds)])], steps,
    retainedStepIds: plan.steps.filter(item => item.retiredAt === undefined && !replaced.has(item.id)).map(item => item.id),
    ...(plan.roundScope ? { roundScope: plan.roundScope } : {}) };
}
