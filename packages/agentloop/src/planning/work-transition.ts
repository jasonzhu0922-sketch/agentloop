import { z } from "zod";
import { randomUUID } from "node:crypto";
import { AppError } from "../shared/errors.ts";
import type { ExecutionPlan, PlanProposal, PlanStep } from "./contracts.ts";
import type { AgentLoopToolEvidence, ModelMessage, ModelToolDefinition } from "../runtime/contracts.ts";
import type { CanonicalRunStateRef } from "../runtime/canonical-run-state.ts";
import type { RuntimeResultRef } from "../runtime/runtime-result.ts";

import { selectionSchema } from "./method-selection.ts";
import { isMethodCapability } from "./capability-catalog.ts";

const sourceConflict = z.strictObject({
  kind: z.literal("report_semantic_conflict"),
  userQuote: z.string().trim().min(1).max(500).describe("Exact user clause identifying the requested source."),
  evidenceQuote: z.string().trim().min(1).max(500).describe("Exact text in a committed source read that contradicts the selected upload."),
  reason: z.string().trim().min(1).max(500).describe("Explain the contradiction. Do not propose a replacement."),
});
const scopeConflict = z.strictObject({
  kind: z.literal("report_semantic_conflict"),
  pointers: z.array(z.string().regex(/^\/inputs\/\d+\/scopes\/\d+$/)).min(1).refine(values => new Set(values).size === values.length).describe("Select the disputed content obligations together from offered canonical paths. Runtime binds their sources, versions and user clauses."),
  reason: z.string().trim().min(1).max(500).describe("Explain why this interpretation conflicts with the user request and observed work. Missing evidence alone is not a semantic conflict. Do not decide the correction."),
});
const temporalConflict = z.strictObject({
  kind: z.literal("report_semantic_conflict"),
  pointers: z.array(z.literal("/temporalScope")).length(1).describe("Return the adopted time interpretation to its original Resolver. Runtime binds its current version and user authority."),
  reason: z.string().trim().min(1).max(500).describe("Explain the contradiction with the user requirement or authorized evidence. Empty results alone do not change the time scope. Do not propose new dates."),
});
const conflict = z.union([sourceConflict, scopeConflict, temporalConflict]);
export const WORK_TRANSITION_SCHEMA = z.union([
  selectionSchema.extend({ kind: z.literal("select_methods") }),
  z.strictObject({ kind: z.literal("replan"), reason: z.string().trim().min(1).max(2000) }),
  conflict,
]);
export type WorkTransitionRequest = z.infer<typeof WORK_TRANSITION_SCHEMA>;
export interface WorkTransitionBasis { readonly canonical: CanonicalRunStateRef; readonly planVersion: number; readonly stepId: string }
export interface WorkTransitionContext {
  readonly request: WorkTransitionRequest; readonly callId: string; readonly basis: WorkTransitionBasis;
  readonly messages: readonly ModelMessage[]; readonly toolEvidence: readonly AgentLoopToolEvidence[]; readonly modelSteps: number;
}
export interface WorkTransitionControl {
  readonly reviewUpload?: boolean;
  readonly reviewTemporalScope?: boolean;
  readonly reviewUploadScopes?: readonly string[];
  readonly allowReplan?: boolean;
  /** Frozen for the model request. No version, authority or target copies are requested from the model. */
  currentBasis(): WorkTransitionBasis;
  apply(context: WorkTransitionContext): Promise<void>;
}
export const WORK_TRANSITION_TOOL: ModelToolDefinition = {
  name: "request_work_transition",
  description: "Change the current work boundary. Select the complete next set of optional Skills and business capabilities (include any to keep, mandatory bindings persist), or request planning of real dependencies/handoffs with a concrete reason. Use this control alone. Ordinary tool/parameter/method choices stay in the current work. This request grants no authority. To finish the current Step or advance to already scheduled work, return its result as text or submit_step_candidate; Runtime assesses, publishes and advances the existing graph. Replan only when that graph must change.",
  inputSchema: z.toJSONSchema(z.union([WORK_TRANSITION_SCHEMA.options[0], WORK_TRANSITION_SCHEMA.options[1]]), { target: "draft-7" }),
};
export const METHOD_TRANSITION_TOOL: ModelToolDefinition = {
  name: WORK_TRANSITION_TOOL.name,
  description: "Change optional methods within current work. Include all methods to keep. Required bindings persist.",
  inputSchema: z.toJSONSchema(WORK_TRANSITION_SCHEMA.options[0], { target: "draft-7" }),
};
export function transitionTool(control: WorkTransitionControl, calls: readonly AgentLoopToolEvidence[]) {
  const base = control.allowReplan === false ? METHOD_TRANSITION_TOOL : WORK_TRANSITION_TOOL;
  const conflicts: z.ZodType[] = [];
  if (control.reviewUpload && calls.some(c => c.toolName === "read_source" && c.operationStatus === "succeeded" && c.resultRef && !c.isError))
    conflicts.push(sourceConflict);
  if (control.reviewUploadScopes?.length && calls.some(c => c.operationStatus === "succeeded" && c.resultRef && !c.isError))
    conflicts.push(scopeConflict.extend({ pointers: z.array(z.enum(control.reviewUploadScopes as [string, ...string[]])).min(1).max(control.reviewUploadScopes.length) }));
  if (control.reviewTemporalScope) conflicts.push(temporalConflict);
  if (!conflicts.length) return base;
  return { ...base, inputSchema: z.toJSONSchema(z.union([
    WORK_TRANSITION_SCHEMA.options[0], ...(control.allowReplan === false ? [] : [WORK_TRANSITION_SCHEMA.options[1]]), ...conflicts,
  ]), { target: "draft-7" }) };
}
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
  const missingSkillIds = input.skillIds.filter(id => !input.availableSkillIds.has(id));
  if (missingSkillIds.length) throw new AppError("TOOL_POLICY_DENIED",
    "Skill IDs unavailable under the current grant: " + missingSkillIds.join(", "), 403, { missingSkillIds });
  const missing = input.capabilityIds.filter(id => !isMethodCapability(id) || !input.availableCapabilityIds.has(id));
  if (missing.length) throw new AppError("TOOL_POLICY_DENIED", "Business capabilities outside the granted source scope: " + missing.join(", "), 403,
    { missingCapabilityIds: missing, stepId: step.id });
  const skills = [...new Set([...(input.fixedSkillIds ?? []), ...input.skillIds])];
  const capabilities = [...new Set([...step.requiredCapabilities.filter(id => !isMethodCapability(id)),
    ...(input.fixedCapabilityIds ?? []), ...input.capabilityIds])];
  const same = (before: readonly string[], after: string[]) => before.length === after.length && before.every(id => after.includes(id));
  if (same(step.skillIds, skills) && same(step.requiredCapabilities, capabilities))
    throw new AppError("BAD_REQUEST", "The requested methods are already selected", 422);
  return replaceCurrentWork({ plan, step, skills, capabilities, inputResults: input.inputResults });
}

/** A source correction is global to its canonical role. A peer that already
 * started may have effects or completed facts, so never rewrite it implicitly. */
export function pendingUploadPeers(plan: ExecutionPlan, step: PlanStep, sourceId: string) {
  const peers = plan.steps.filter(s => s.retiredAt === undefined && s.id !== step.id
    && s.executionBinding.requiredUploadedSourceIds?.includes(sourceId));
  return peers.every(s => s.status === "pending" && s.startedAt === undefined) ? peers : undefined;
}

export function replaceCurrentWork(input: { plan: ExecutionPlan; step: PlanStep; skills: readonly string[];
  capabilities: readonly string[]; inputResults: readonly RuntimeResultRef[]; upload?: { from: string; to: string }; scopeSourceIds?: readonly string[] }): PlanProposal {
  const { plan, step, skills, capabilities, upload } = input;
  // Only unfinished dependants need new identities; completed facts are retained by reference.
  const replaced = new Map<string, string>([[step.id, `work-${randomUUID()}`]]);
  for (const sourceId of [...new Set([...(upload ? [upload.from] : []), ...(input.scopeSourceIds ?? [])])]) {
    const peers = pendingUploadPeers(plan, step, sourceId);
    if (!peers) throw new AppError("CONFLICT", "A consumer already started with the disputed input decision", 409);
    for (const peer of peers) if (!replaced.has(peer.id)) replaced.set(peer.id, `work-${randomUUID()}`);
  }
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
    requiredCapabilities: item.id === step.id ? capabilities : item.requiredCapabilities, sourceConstraint: {
      ...(item.executionBinding.requiredToolSourceIds && { requiredToolSourceIds: item.executionBinding.requiredToolSourceIds }),
      ...(item.executionBinding.requiredVisibleDirectoryIds && { requiredVisibleDirectoryIds: item.executionBinding.requiredVisibleDirectoryIds }),
      ...(item.executionBinding.requiredUploadedSourceIds && {
        requiredUploadedSourceIds: item.executionBinding.requiredUploadedSourceIds.map(id => upload && id === upload.from ? upload.to : id),
      }),
    },
    targetIds: item.executionBinding.targetIds, evidenceContract: item.evidenceContract, successCriteria: item.successCriteria.filter(criterion => !criterion.id.startsWith("delivery_target:") && !["round_completion", "round_progress"].includes(criterion.id)),
    executionContexts: item.executionBinding.executionContexts,
    fileInputIds: item.executionBinding.fileInputIds,
    inputResultRefs: item.id === step.id ? [...new Map([...(item.executionBinding.inputResultRefs ?? []), ...input.inputResults].map(ref => [ref.resultId, ref])).values()]
      : item.executionBinding.inputResultRefs,
  }));
  return { goal: plan.goal, shape: "recovery_patch", basePlanVersion: plan.version,
    selectedSkillIds: [...new Set([...plan.steps.filter(item => item.retiredAt === undefined && !replaced.has(item.id))
      .flatMap(item => item.skillIds), ...steps.flatMap(item => item.skillIds)])], steps,
    retainedStepIds: plan.steps.filter(item => item.retiredAt === undefined && !replaced.has(item.id)).map(item => item.id),
    ...(plan.roundScope ? { roundScope: plan.roundScope } : {}) };
}
