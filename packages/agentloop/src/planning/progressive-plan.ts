import { randomUUID } from "node:crypto";
import { AppError } from "../shared/errors.ts";
import type { CanonicalRunState } from "../runtime/canonical-run-state.ts";
import type { ExecutionPlan } from "./contracts.ts";

export type PlanAdmissionPolicy = "strict-v1" | "progressive-v1";
export interface ProgressivePlanningOptions {
  readonly policy: "progressive-v1";
  /** Deployment assertion: no older execution host can access this storage/queue. */
  readonly executionIsolation: "exclusive-storage-v1";
  readonly maxRounds: number;
  readonly maxPlanningCalls: number;
  readonly maxStepExecutions: number;
}
export interface PlanningObligation {
  readonly id: string;
  readonly code: "target_not_scheduled";
  readonly intentId: string;
  readonly intentRevision: number;
  readonly targetId: string;
  readonly status: "open" | "resolved" | "superseded";
  readonly observation: { readonly producerStepIds: readonly string[]; readonly supportsTargetIds: readonly string[]; readonly question: string;
    readonly completionBoundary: string; readonly continuation: string; readonly stopCondition: string };
  readonly resolution?: { readonly planId: string; readonly planVersion: number };
}
export interface PlanAdmissionMetadata {
  readonly schema: "agentloop.planAdmission/v1";
  readonly policy: "progressive-v1";
  readonly mode: "final" | "provisional";
  readonly planningStateRevision: number;
  readonly executableStepIds: readonly string[];
  readonly obligationIds: readonly string[];
}
export interface RunPlanningState {
  readonly schema: "agentloop.runPlanningState/v1";
  readonly policy: "progressive-v1";
  readonly revision: number;
  readonly limits: { readonly maxRounds: number; readonly maxPlanningCalls: number; readonly maxStepExecutions: number };
  readonly obligations: readonly PlanningObligation[];
  readonly currentAdmission?: PlanAdmissionMetadata;
}
export function createRunPlanningState(options: ProgressivePlanningOptions): RunPlanningState {
  if (options.policy !== "progressive-v1" || options.executionIsolation !== "exclusive-storage-v1") fail("Progressive planning requires exclusive storage and explicit protocol support");
  for (const value of [options.maxRounds, options.maxPlanningCalls, options.maxStepExecutions]) {
    if (!Number.isSafeInteger(value) || value < 1 || value > 10000) fail("Progressive planning requires bounded positive Run budgets");
  }
  return { schema: "agentloop.runPlanningState/v1", policy: options.policy, revision: 1,
    limits: { maxRounds: options.maxRounds, maxPlanningCalls: options.maxPlanningCalls, maxStepExecutions: options.maxStepExecutions }, obligations: [] };
}
export function assertRunPlanningState(state: RunPlanningState): void {
  if (!state || state.schema !== "agentloop.runPlanningState/v1" || state.policy !== "progressive-v1"
    || !Number.isSafeInteger(state.revision) || state.revision < 1 || !state.limits
    || Object.keys(state.limits).sort().join(",") !== "maxPlanningCalls,maxRounds,maxStepExecutions" || Object.values(state.limits).some(n => !Number.isSafeInteger(n) || n < 1 || n > 10000)
    || !Array.isArray(state.obligations) || state.obligations.length > 10000
    || new Set(state.obligations.map(o => o.id)).size !== state.obligations.length) fail("Invalid persisted progressive planning state");
  for (const o of state.obligations) {
    if (!o || o.code !== "target_not_scheduled" || !["open", "resolved", "superseded"].includes(o.status)
      || typeof o.id !== "string" || !o.id || typeof o.intentId !== "string" || !o.intentId || typeof o.targetId !== "string" || !o.targetId || !Number.isSafeInteger(o.intentRevision) || o.intentRevision < 1
      || !o.observation || !Array.isArray(o.observation.supportsTargetIds) || !o.observation.supportsTargetIds.length || o.observation.supportsTargetIds.some(id => typeof id !== "string" || !id) || !Array.isArray(o.observation.producerStepIds) || !o.observation.producerStepIds.length
      || [o.observation.question, o.observation.completionBoundary, o.observation.continuation, o.observation.stopCondition].some(s => typeof s !== "string" || !s.trim() || s.length > 4000)
      || o.observation.producerStepIds.some(id => typeof id !== "string" || !id)
      || o.status === "resolved" && (!o.resolution?.planId || !Number.isSafeInteger(o.resolution.planVersion) || o.resolution.planVersion < 1)) fail("Invalid persisted planning obligation");
  }
  if (state.currentAdmission) {
    assertPlanAdmissionMetadata(state.currentAdmission);
    if (state.currentAdmission.planningStateRevision !== state.revision
      || state.currentAdmission.obligationIds.some(id => !state.obligations.some(o => o.id === id))) fail("Planning admission has invalid state references");
  }
}
export function assertPlanAdmissionMetadata(value: PlanAdmissionMetadata): void {
  if (!value || value.schema !== "agentloop.planAdmission/v1" || value.policy !== "progressive-v1"
    || !["final", "provisional"].includes(value.mode) || !Number.isSafeInteger(value.planningStateRevision) || value.planningStateRevision < 2
    || !Array.isArray(value.executableStepIds) || !value.executableStepIds.length || value.executableStepIds.length > 1000
    || value.executableStepIds.some(s => typeof s !== "string" || !s) || new Set(value.executableStepIds).size !== value.executableStepIds.length
    || !Array.isArray(value.obligationIds) || value.obligationIds.some(s => typeof s !== "string" || !s)
    || new Set(value.obligationIds).size !== value.obligationIds.length
    || value.mode === "provisional" && !value.obligationIds.length) fail("Invalid Plan admission metadata");
}
/** Admission only proposes metadata; canonical binding is the transactional owner. */
export function planningAdmission(state: CanonicalRunState, provisional: boolean, stepIds: readonly string[]): PlanAdmissionMetadata | undefined {
  const planning = state.planningState;
  if (!planning) { if (provisional) fail("Exploration requires Runtime progressive-v1 authority"); return undefined; }
  assertRunPlanningState(planning);
  return { schema: "agentloop.planAdmission/v1", policy: "progressive-v1", mode: provisional ? "provisional" : "final",
    planningStateRevision: planning.revision + 1, executableStepIds: stepIds,
    // Precheck is pure; only the committed admission proposal owns these identities.
    obligationIds: provisional ? Object.values(state.targets).filter(t => t.status !== "accepted").map(t =>
      planning.obligations.find(o => o.targetId === t.targetId && o.intentId === state.intent.id
        && o.intentRevision === state.intent.revision && o.status === "open")?.id ?? `po_${randomUUID()}`) : [] };
}
export function commitPlanningAdmission(state: CanonicalRunState, plan: Pick<ExecutionPlan, "id" | "version" | "steps" | "admission" | "roundScope">): RunPlanningState {
  const planning = state.planningState!;
  assertRunPlanningState(planning);
  const metadata = plan.admission;
  if (!metadata) fail("Progressive Run cannot bind a Plan with missing admission metadata");
  assertPlanAdmissionMetadata(metadata);
  if (metadata.planningStateRevision !== planning.revision + 1) fail("Planning admission version is stale");
  const leaves = plan.steps.filter(s => s.kind === "leaf" && s.retiredAt === undefined);
  if (JSON.stringify([...metadata.executableStepIds].sort()) !== JSON.stringify(leaves.map(s => s.id).sort())) fail("Admission execution scope differs from Plan leaves");
  const exploration = plan.roundScope;
  if (state.plan && state.plan.id !== plan.id) fail("A new progressive Plan requires the next Round boundary");
  if (state.plan?.id === plan.id && planning.currentAdmission?.mode !== metadata.mode) fail("Admission mode changes require a new Plan in a new Round");
  if (metadata.mode === "provisional" && (exploration?.kind !== "exploration" || leaves.some(s => s.executionBinding.targetIds.length))) fail("Provisional Plan cannot own final targets");
  if (metadata.mode === "final" && exploration?.kind === "exploration") fail("Exploration cannot acquire final admission");
  const scheduled = new Set(leaves.flatMap(s => s.executionBinding.targetIds));
  const obligations: PlanningObligation[] = planning.obligations.map(o => {
    if (o.status !== "open") return o;
    if (o.intentId !== state.intent.id || o.intentRevision !== state.intent.revision || !state.targets[o.targetId]) return { ...o, status: "superseded" };
    if (metadata.mode === "final" && scheduled.has(o.targetId)) return { ...o, status: "resolved", resolution: { planId: plan.id, planVersion: plan.version } };
    return o;
  });
  if (metadata.mode === "provisional" && exploration?.kind === "exploration") {
    const targets = Object.values(state.targets).filter(t => t.status !== "accepted");
    if (targets.length !== metadata.obligationIds.length) fail("Admission lost open target obligations");
    targets.forEach((t, i) => {
      const previous = obligations.find(o => o.id === metadata.obligationIds[i]);
      if (previous && (previous.status !== "open" || previous.targetId !== t.targetId)) fail("Obligation identity cannot be reassigned");
      if (previous) obligations[obligations.indexOf(previous)] = { ...previous, observation: {
        producerStepIds: metadata.executableStepIds, supportsTargetIds: exploration.supportsTargetIds, question: exploration.purpose,
        completionBoundary: exploration.completionBoundary, continuation: exploration.continuation, stopCondition: exploration.stopCondition,
      } };
      if (!previous) obligations.push({ id: metadata.obligationIds[i]!, code: "target_not_scheduled", intentId: state.intent.id,
        intentRevision: state.intent.revision, targetId: t.targetId, status: "open",
        observation: { producerStepIds: metadata.executableStepIds, supportsTargetIds: exploration.supportsTargetIds, question: exploration.purpose,
          completionBoundary: exploration.completionBoundary, continuation: exploration.continuation, stopCondition: exploration.stopCondition } });
    });
  }
  return { ...planning, revision: metadata.planningStateRevision, obligations, currentAdmission: metadata };
}
export function assertPlanningExecution(state: CanonicalRunState, plan: ExecutionPlan): void {
  if (plan.steps.some(step => step.retiredAt === undefined && step.requiredCapabilities.some(capability => capability.startsWith("skill_source_provider."))))
    throw new AppError("CONFLICT", "Aggregated Skill source bindings have retired. Preserve these Results and re-admit work from current operation declarations; do not infer a producer or replay its action.", 409,
      { reason: "retired_execution_protocol", requiredProtocol: "skill_operation" });

  if (!state.planningState) { if (plan.admission || plan.roundScope?.kind === "exploration") fail("Progressive Plan has no Run planning authority"); return; }
  assertRunPlanningState(state.planningState);
  if (!plan.admission || JSON.stringify(plan.admission) !== JSON.stringify(state.planningState.currentAdmission)) fail("Plan admission does not match current planning state");
  assertPlanAdmissionMetadata(plan.admission);
  const ids = plan.steps.filter(s => s.kind === "leaf" && s.retiredAt === undefined).map(s => s.id).sort();
  if (JSON.stringify(ids) !== JSON.stringify([...plan.admission.executableStepIds].sort())) fail("Execution cannot exceed admitted scope");
  if (plan.admission.mode === "provisional" && plan.steps.some(s => s.retiredAt === undefined && s.executionBinding.targetIds.length)) fail("Provisional Plan cannot accept targets");
}
function fail(message: string): never { throw new AppError("PLAN_NOT_ADMITTED", message, 422); }
