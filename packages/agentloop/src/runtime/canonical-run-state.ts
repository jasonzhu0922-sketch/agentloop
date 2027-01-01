import { commitPlanningAdmission } from "../planning/progressive-plan.ts";
import { randomUUID } from "node:crypto";
import { AppError } from "../shared/errors.ts";
import type { ConversationTurnResolution, ExecutionPlan, FailedBoundary, SkillComplianceAssessment, StepEvidence } from "../planning/contracts.ts";
import { understandTask, type StructuredTaskUnderstanding, type ConversationTaskIntent } from "./task-intent.ts";
import type { WorkProductObservationState } from "./work-product-observations.ts";
import type { WorkProductSemantics } from "./work-product-semantics.ts";
import type { RuntimeDeliveryClaim } from "./contracts.ts";
import { resolveTemporalScope, reviseTemporalScope, type RuntimeClock, type ResolvedTemporalScope } from "./runtime-clock.ts";

export type CanonicalRunPhase =
  | "understood"
  | "planned"
  | "executing"
  | "blocked"
  | "ready_for_terminal"
  | "completed"
  | "failed"
  | "cancelled";

/**
 * The review mode is pinned when the Run starts. Both modes require
 * Runtime checks before publication. Only advisory permits model opinions.
 */
export type AssessmentMode = "auto_approve" | "advisory";

export type CanonicalStepStatus = "pending" | "running" | "satisfied" | "repairable" | "blocked" | "retired";

export interface CanonicalRunStateRef {
  readonly stateId: string;
  readonly runId: string;
  readonly intentId: string;
  readonly revision: number;
}

export interface CanonicalGoalGap {
  readonly origin?: "assessment" | "execution_diagnostic";
  readonly id: string;
  readonly stepId?: string;
  readonly targetId?: string;
  readonly status: "open" | "resolved";
  readonly missingEvidenceKinds: readonly string[];
  readonly violatedSkillRequirements: readonly string[];
  readonly evidenceRefs: readonly string[];
  /** The assessor's reuse candidates are distinct from the full evidence provenance. */
  readonly reusableEvidenceRefs?: readonly string[];
  readonly evidenceConcerns?: FailedBoundary["evidenceConcerns"];
  readonly concernResolutions?: SkillComplianceAssessment["concernResolutions"];
  readonly suggestedAction: FailedBoundary["suggestedRepairShape"];
  readonly repairPrerequisite?: FailedBoundary["repairPrerequisite"];
  readonly openedAt: number;
  readonly resolvedAt?: number;
  readonly supersededByMessageId?: string;
  /** Ordered owners of this same unresolved gap; Plan revisions do not reset it. */
  readonly repairStepIds?: readonly string[];
  /** Active leaves sharing this unresolved goal, including recovery prerequisites. */
  readonly repairScopeStepIds?: readonly string[];
  readonly repairAttempts?: number;
  readonly unmetCriteria?: FailedBoundary["unmetCriteria"];
}

export interface CanonicalStepProgress {
  readonly evaluationContractDigest?: string;
  readonly stepId: string;
  readonly targetIds: readonly string[];
  readonly status: CanonicalStepStatus;
  readonly evidenceRefs: readonly string[];
  readonly assessmentId?: string;
  readonly updatedAt: number;
}

export interface CanonicalDeliveryTarget {
  readonly temporalScopeVersion?: number;
  /** Initial late adoption cannot retroactively scope legacy unversioned claims. */
  readonly requiresExplicitTemporalScopeVersion?: boolean;
  /** Admitted result obligations survive replacement of their producing Step. */
  readonly requirements?: readonly import("../planning/contracts.ts").SuccessCriterion[];
  readonly targetId: string;
  readonly purpose: string;
  readonly surface: "conversation" | "workspace_artifact";
  readonly kind?: string;
  readonly format?: string;
  /** Immutable number of requested logical instances; each may realize a file bundle. */
  readonly expectedCount: number;
  readonly ifMatches?: true;
  readonly noMatch?: {
    readonly intentRevision: number;
    readonly planId: string;
    readonly stepId: string;
    readonly skillId: string;
    readonly packageHash: string;
    readonly results: readonly { readonly resultId: string; readonly sha256: string; readonly toolName: string }[];
  };
  readonly terminalRequired: true;
  readonly status: "open" | "accepted";
  readonly ownerStepIds: readonly string[];
  /** Current user-delivery identity, derived from an admitted target binding. */
  readonly artifactBinding?: {
    /** Logical instance, independent of the number of physical files in its bundle. */
    readonly targetId?: string;
    readonly stepId: string;
    readonly declarationId: string;
    readonly path: string;
    readonly versionId: string;
    readonly sha256: string;
    readonly bytes: number;
    readonly observedByToolCallId: string;
    /** Registered snapshots remain valid independently of later workspace writes. */
    readonly registrationToolCallId?: string;
    readonly boundAt: number;
  };
  readonly artifactBindings?: readonly NonNullable<CanonicalDeliveryTarget["artifactBinding"]>[];
  readonly claims: readonly {
    readonly temporalScopeVersion?: number;
    readonly stepId: string;
    readonly assessmentId: string;
    /** Accepted conversation material survives retirement of its producing Step. */
    readonly output?: string;
    readonly evidenceRefs: readonly string[];
    readonly artifact?: RuntimeDeliveryClaim["artifact"];
    readonly artifacts?: RuntimeDeliveryClaim["artifacts"];
    readonly acceptedAt: number;
  }[];
}

export interface CanonicalRunState {
  readonly planningState?: import("../planning/progressive-plan.ts").RunPlanningState;
  /** Historical records remain inspectable; only the current protocol executes. */
  readonly executionProtocol?: { readonly orchestration?: "goal-execution-v1"; readonly workTransitions?: "v1"; readonly planningDraft: "v2"; readonly stepCandidateControl: boolean; readonly candidateDeliveries?: "artifact-ref-v1"; readonly planAdmission?: "progressive-v1"; readonly assessment?: "execution-led-v1" | "result-context-v1"; readonly localDecisions?: "deferred-v1"; readonly domainContext?: { readonly mode: "focused-v1"; readonly extensionId: string } };
  /** Absent on historical snapshots; those snapshots are readable but cannot use an older evaluator. */
  readonly evaluationContractVersion?: "agentloop.goalEvaluationContract/v1";
  /** Historical model-gated records are inspectable but cannot resume. */
  readonly assessmentMode?: AssessmentMode;
  readonly schema: "agentloop.canonicalRunState/v1";
  readonly stateId: string;
  readonly runId: string;
  readonly revision: number;
  readonly phase: CanonicalRunPhase;
  readonly intent: {
    readonly id: string;
    readonly revision: number;
    readonly userInput: string;
    readonly originalUserInput?: string;
    /** Formal user revisions by target. Method and Plan revisions leave these identities intact. */
    readonly goalAmendments?: Readonly<Record<string, string>>;
    readonly amendments?: readonly { readonly messageId: string; readonly seq: number; readonly text: string; readonly explanation: string }[];
    readonly runtimeClock?: RuntimeClock;
    readonly turnResolution?: ConversationTurnResolution;
    readonly understanding: StructuredTaskUnderstanding;
    /** Exact ToolSource identities explicitly required by the user for this Run. */
    readonly requiredToolSourceIds: readonly string[];
    readonly lockedAt: number;
  };
  readonly plan?: {
    readonly id: string;
    readonly version: number;
  };
  readonly steps: Readonly<Record<string, CanonicalStepProgress>>;
  readonly targets: Readonly<Record<string, CanonicalDeliveryTarget>>;
  readonly gaps: readonly CanonicalGoalGap[];
  readonly terminal?: {
    readonly status: "completed" | "failed" | "cancelled";
    readonly reasonCode: string;
    readonly committedAt: number;
  };
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** Use one active business goal across planning routes. Original messages
 * remain user authority. Delivery ownership is bound separately by targetIds. */
export function canonicalTaskGoal(intent: Pick<CanonicalRunState["intent"], "turnResolution" | "userInput">): string {
  return intent.turnResolution?.effectiveGoal ?? intent.userInput;
}

export function createCanonicalRunState(input: {
  readonly executionProtocol?: CanonicalRunState["executionProtocol"];
  /** New Runs default to a recorded automatic approval before terminal commit. */
  readonly assessmentMode?: AssessmentMode;
  readonly runId: string;
  readonly planningState?: import("../planning/progressive-plan.ts").RunPlanningState;
  readonly userInput: string;
  readonly runtimeClock?: RuntimeClock;
  readonly turnResolution?: ConversationTurnResolution;
  readonly understanding: StructuredTaskUnderstanding;
  readonly requiredToolSourceIds?: readonly string[];
  readonly now?: number;
}): CanonicalRunState {
  const now = input.now ?? Date.now();
  const deliverables = input.understanding.deliverables ?? [];
  const targets = Object.fromEntries(deliverables.map((target) => [target.targetId, Object.freeze({
    targetId: target.targetId,
    purpose: target.purpose,
    surface: target.surface,
    ...(target.ifMatches ? { ifMatches: true as const } : {}),
    ...(target.kind === undefined ? {} : { kind: target.kind }),
    ...(target.format === undefined ? {} : { format: target.format }),
    expectedCount: target.expectedArtifactCount,
    terminalRequired: true as const,
    status: "open" as const,
    ownerStepIds: Object.freeze([] as string[]),
    claims: Object.freeze([]),
  })]));
  const gaps = deliverables.map((target) => Object.freeze({
    id: randomUUID(),
    targetId: target.targetId,
    status: "open" as const,
    missingEvidenceKinds: Object.freeze([] as string[]),
    unmetCriteria: Object.freeze([{ criterionId: `delivery_target:${target.targetId}`, targetId: target.targetId,
      status: "unverified" as const, rationale: target.purpose, evidenceRefs: Object.freeze([] as string[]) }]),
    violatedSkillRequirements: Object.freeze([] as string[]),
    evidenceRefs: Object.freeze([] as string[]),
    suggestedAction: "revise_plan" as const,
    openedAt: now,
  }));
  const state: CanonicalRunState = Object.freeze({
    executionProtocol: Object.freeze({ planningDraft: "v2" as const, stepCandidateControl: false, assessment: "execution-led-v1" as const,
      ...input.executionProtocol,
      ...(input.planningState ? { orchestration: "goal-execution-v1" as const, workTransitions: "v1" as const, planAdmission: "progressive-v1" as const } : {}) }),
    ...(input.planningState === undefined ? {} : { planningState: input.planningState }),
    evaluationContractVersion: "agentloop.goalEvaluationContract/v1" as const,
    assessmentMode: input.assessmentMode ?? "advisory",
    schema: "agentloop.canonicalRunState/v1",
    stateId: randomUUID(),
    runId: input.runId,
    revision: 1,
    phase: "understood",
    intent: Object.freeze({
      id: randomUUID(),
      revision: 1 as const,
      userInput: input.userInput,
      ...(input.runtimeClock === undefined ? {} : { runtimeClock: input.runtimeClock }),
      ...(input.turnResolution === undefined ? {} : { turnResolution: input.turnResolution }),
      understanding: input.understanding,
      requiredToolSourceIds: Object.freeze([...new Set((input.requiredToolSourceIds ?? []).map((id) => id.trim()).filter(Boolean))]),
      lockedAt: now,
    }),
    steps: Object.freeze({}),
    targets: Object.freeze(targets),
    gaps: Object.freeze(gaps),
    createdAt: now,
    updatedAt: now,
  });
  assertCanonicalDeliveryTargetInventory(state);
  return state;
}

/**
 * The frozen intent and target inventory are two views of one delivery
 * contract. Reject persisted or manually constructed states that let Planning
 * see a target which canonical progress cannot own.
 */
export function assertCanonicalDeliveryTargetInventory(state: CanonicalRunState): void {
  const deliverables = state.intent.understanding.deliverables ?? [];
  const resolvedDeliverables = state.intent.turnResolution?.taskIntent.deliverables;
  const targets = Object.values(state.targets);
  const duplicateIntentIds = deliverables
    .map((target) => target.targetId)
    .filter((targetId, index, ids) => ids.indexOf(targetId) !== index);
  const intentById = new Map(deliverables.map((target) => [target.targetId, target]));
  const mismatched = targets.filter((target) => {
    const intentTarget = intentById.get(target.targetId);
    return intentTarget === undefined
      || target.purpose !== intentTarget.purpose
      || target.ifMatches !== intentTarget.ifMatches
      || target.ifMatches && (intentTarget.action !== "create" || target.surface !== "workspace_artifact"
        || target.expectedCount !== 1 || !!target.kind || !!target.format)
      || !!target.noMatch && (!target.ifMatches || !!target.artifactBinding || !!target.artifactBindings?.length)
      || target.surface !== intentTarget.surface
      || target.kind !== intentTarget.kind
      || target.format !== intentTarget.format
      || target.expectedCount !== intentTarget.expectedArtifactCount;
  }).map((target) => target.targetId);
  const missing = deliverables.filter((target) => state.targets[target.targetId] === undefined).map((target) => target.targetId);
  const unexpected = targets.filter((target) => !intentById.has(target.targetId)).map((target) => target.targetId);
  const resolutionMismatch = resolvedDeliverables === undefined
    ? []
    : deliveryInventoryMismatchIds(deliverables, resolvedDeliverables);
  if (
    duplicateIntentIds.length === 0
    && missing.length === 0
    && unexpected.length === 0
    && mismatched.length === 0
    && resolutionMismatch.length === 0
  ) return;
  const details = [
    ...(duplicateIntentIds.length === 0 ? [] : [`duplicate intent IDs ${[...new Set(duplicateIntentIds)].join(", ")}`]),
    ...(missing.length === 0 ? [] : [`missing targets ${missing.join(", ")}`]),
    ...(unexpected.length === 0 ? [] : [`unexpected targets ${unexpected.join(", ")}`]),
    ...(mismatched.length === 0 ? [] : [`mismatched targets ${mismatched.join(", ")}`]),
    ...(resolutionMismatch.length === 0 ? [] : [`resolver/understanding mismatch ${resolutionMismatch.join(", ")}`]),
  ];
  throw conflict(`Canonical delivery target inventory contradicts frozen intent: ${details.join("; ")}`);
}

export function changedFormalDeliveryTargets(left: ConversationTaskIntent["deliverables"], right: ConversationTaskIntent["deliverables"]) {
  const formal = (targets: ConversationTaskIntent["deliverables"]) => targets.map(({ recommendedFormat: _advice, ...target }) => target);
  return new Set(deliveryInventoryMismatchIds(formal(left), formal(right)));
}

function deliveryInventoryMismatchIds(
  left: NonNullable<StructuredTaskUnderstanding["deliverables"]>,
  right: NonNullable<StructuredTaskUnderstanding["deliverables"]>,
): string[] {
  const rightById = new Map(right.map((target) => [target.targetId, target]));
  return [...new Set([
    ...left.filter((target) => {
      const peer = rightById.get(target.targetId);
      return peer === undefined
        || peer.purpose !== target.purpose
        || peer.expectedArtifactCount !== target.expectedArtifactCount
        || peer.action !== target.action
        || peer.kind !== target.kind
        || peer.format !== target.format
        || peer.recommendedFormat !== target.recommendedFormat
        || peer.ifMatches !== target.ifMatches
        || peer.surface !== target.surface;
    }).map((target) => target.targetId),
    ...right.filter((target) => !left.some((candidate) => candidate.targetId === target.targetId)).map((target) => target.targetId),
  ])];
}

export function canonicalRunStateRef(state: CanonicalRunState): CanonicalRunStateRef {
  return {
    stateId: state.stateId,
    runId: state.runId,
    intentId: state.intent.id,
    revision: state.revision,
  };
}

/** Mode describes the admitted work, never the chat/file presentation surface. */
function inheritAdmittedExecutionNeed(state: CanonicalRunState, steps: ExecutionPlan["steps"]): CanonicalRunState {
  const resolution = state.intent.turnResolution;
  if (!resolution || resolution.mode !== "reply" || !steps.some(step => step.retiredAt === undefined
      && (step.skillIds.length > 0 || step.requiredCapabilities.some(capability => capability !== "conversation_delivery")))) return state;
  return Object.freeze({ ...state, intent: Object.freeze({ ...state.intent, turnResolution: {
    ...resolution, mode: "execute" as const, taskIntent: { ...resolution.taskIntent, requiresExecution: true },
  } }) });
}

export function bindCanonicalPlan(
  state: CanonicalRunState,
  plan: Pick<ExecutionPlan, "id" | "runId" | "version" | "steps" | "admission" | "roundScope">,
  now = Date.now(),
): CanonicalRunState {
  assertMutable(state);
  assertCanonicalDeliveryTargetInventory(state);
  state = inheritAdmittedExecutionNeed(state, plan.steps);
  if (plan.runId !== state.runId) throw conflict("Canonical state cannot bind a Plan from another Run");
  const steps = Object.fromEntries(plan.steps.map((step) => [step.id, {
    stepId: step.id,
    ...(step.executionBinding.evaluationContract === undefined ? {} : { evaluationContractDigest: step.executionBinding.evaluationContract.digest }),
    targetIds: Object.freeze([...step.executionBinding.targetIds]),
    status: "pending" as const,
    evidenceRefs: Object.freeze([] as string[]),
    updatedAt: now,
  }]));
  return next(state, {
    ...(state.planningState === undefined ? {} : { planningState: commitPlanningAdmission(state, plan) }),
    phase: "planned",
    plan: Object.freeze({ id: plan.id, version: plan.version }),
    steps: Object.freeze(steps),
    targets: bindTargetOwners(state.targets, plan.steps),
  }, now);
}

/** Begins a fresh execution scope while preserving the Run-owned goal and gaps. */
export function beginCanonicalRound(state: CanonicalRunState, now = Date.now()): CanonicalRunState {
  assertMutable(state);
  if (state.phase !== "executing" && state.phase !== "planned") throw conflict("A new Round requires an active completed Plan");
  return next(state, {
    phase: "understood",
    plan: undefined,
    steps: Object.freeze({}),
    targets: Object.freeze(Object.fromEntries(Object.entries(state.targets).map(([targetId, target]) => [targetId,
      target.status === "accepted" ? target : Object.freeze({ ...target, ownerStepIds: Object.freeze([]) }),
    ]))),
  }, now);
}

/** Carry only unchanged, independent accepted claims. Recorded Actions and Results remain immutable. */
export function amendCanonicalIntent(state: CanonicalRunState, input: {
  readonly messageId: string; readonly seq: number; readonly text: string; readonly explanation: string;
  readonly affectedStepIds?: ReadonlySet<string>;
  readonly requiredToolSourceIds?: readonly string[];
  readonly understanding: StructuredTaskUnderstanding;
  readonly turnResolution?: ConversationTurnResolution;
}, now = Date.now()): CanonicalRunState {
  assertMutable(state);
  const fresh = createCanonicalRunState({ runId: state.runId, userInput: state.intent.userInput,
    understanding: input.understanding, ...(input.turnResolution === undefined ? {} : { turnResolution: input.turnResolution }), now });
  const amendments = [...(state.intent.amendments ?? []), { messageId: input.messageId, seq: input.seq, text: input.text, explanation: input.explanation }];
  const originalUserInput = state.intent.originalUserInput ?? state.intent.userInput;
  const retained = new Map<string, CanonicalDeliveryTarget>();
  const before = state.intent.turnResolution;
  const after = input.turnResolution;
  const nextDeliverables = input.understanding.deliverables ?? [];
  const changedGoals = changedFormalDeliveryTargets(state.intent.understanding.deliverables ?? [], nextDeliverables);
  const outcomeChanged = (before?.effectiveGoal ?? state.intent.understanding.task) !== (after?.effectiveGoal ?? input.understanding.task)
    || state.intent.understanding.operation !== input.understanding.operation;
  if (outcomeChanged && changedGoals.size === 0) for (const target of nextDeliverables) changedGoals.add(target.targetId);
  if (outcomeChanged && nextDeliverables.length === 0) changedGoals.add("");
  const goalAmendments = changedGoals.size === 0 ? state.intent.goalAmendments : Object.freeze({
    ...state.intent.goalAmendments, ...Object.fromEntries([...changedGoals].map(id => [id, input.messageId])),
  });
  if (input.affectedStepIds && before && after && JSON.stringify(before.userConstraints) === JSON.stringify(after.userConstraints)) {
    for (const [id, target] of Object.entries(state.targets)) {
      if (changedGoals.has(id) || !fresh.targets[id] || target.status !== "accepted" || !target.claims.length
          || target.claims.some(claim => input.affectedStepIds!.has(claim.stepId))) continue;
      retained.set(id, target);
    }
  }
  const progressed = next(state, {
    phase: state.plan === undefined ? "understood" : state.phase,
    targets: Object.freeze({ ...fresh.targets, ...Object.fromEntries(retained) }),
    steps: Object.freeze(Object.fromEntries(Object.entries(state.steps).map(([id, step]) => [id,
      !input.affectedStepIds || input.affectedStepIds.has(id)
        ? { ...step, evaluationContractDigest: undefined } : step]))),
    // Keep open goal identities/budgets when the target survives the amendment.
    // Superseded Step contracts remain in the historical state revisions.
    gaps: [...state.gaps.filter(gap => gap.targetId === undefined),
      ...state.gaps.filter(gap => gap.targetId !== undefined && fresh.targets[gap.targetId] === undefined).map(gap => ({ ...gap, status: "resolved" as const, resolvedAt: now, supersededByMessageId: input.messageId })),
      ...fresh.gaps.map(gap => {
      const previous = state.gaps.find(old => old.targetId === gap.targetId);
      if (previous && gap.targetId && retained.has(gap.targetId)) return previous;
      return previous === undefined ? gap : { ...gap, id: previous.id, openedAt: previous.openedAt, repairAttempts: previous.repairAttempts };
    })],
  }, now);
  const result: CanonicalRunState = Object.freeze({ ...progressed, intent: { ...state.intent, revision: state.intent.revision + 1, originalUserInput,
      userInput: [originalUserInput, ...amendments.map(item => `User steer ${item.seq}:\n${item.text}`)].join("\n\n"),
      understanding: input.understanding, amendments, ...(goalAmendments === undefined ? {} : { goalAmendments }),
      ...(input.requiredToolSourceIds !== undefined && { requiredToolSourceIds: Object.freeze([...input.requiredToolSourceIds]) }),
      ...(input.turnResolution === undefined ? {} : { turnResolution: input.turnResolution }) } });
  assertCanonicalDeliveryTargetInventory(result);
  return result;
}

/** First adoption is an execution decision, independent of Plan recovery. */
/** A global interpretation covers every target unless the formal intent
 * explicitly limits its applicability. Never infer independence from age. */
function invalidateTemporalClaims(state: CanonicalRunState, scope: ResolvedTemporalScope) {
  const affected = new Set(scope.targetIds ?? Object.keys(state.targets));
  if (!affected.size || [...affected].some(id => !state.targets[id])) throw conflict("Unknown time-dependent target");
  return {
    targets: Object.fromEntries(Object.entries(state.targets).map(([id, target]) => [id, !affected.has(id) ? target : { ...target,
      status: "open" as const, noMatch: undefined, temporalScopeVersion: scope.interpretationVersion ?? 1, requiresExplicitTemporalScopeVersion: true }])),
    gaps: state.gaps.map(gap => gap.targetId === undefined || !affected.has(gap.targetId)
      ? gap : { ...gap, status: "open" as const, resolvedAt: undefined }),
  };
}

export function adoptInitialTemporalScope(state: CanonicalRunState, input: {
  readonly scope: Readonly<Record<string, unknown>>;
  readonly adoption: NonNullable<ResolvedTemporalScope["adoption"]>;
}, now = Date.now()): CanonicalRunState {
  assertMutable(state);
  const turn = state.intent.turnResolution;
  if (!turn || !state.intent.runtimeClock) throw conflict("Temporal adoption requires the persisted Run clock and resolution");
  const pending = turn.pendingTemporalRequirements ?? [];
  const previous = turn.temporalScope;
  const temporalObligations = turn.decisionObligations?.filter(item => item.kind === "temporal_scope" && item.status === "pending") ?? [];
  const authorized = previous ? [previous.expression] : pending.map(item => item.expression);
  const sourceQuotes = previous ? [] : temporalObligations.map(item => item.sourceQuote);
  const expression = String(input.scope.expression);
  if (!authorized.includes(expression) && !sourceQuotes.some(quote => quote.includes(expression))) throw conflict("Select a verbatim time expression from the pending requirement or unresolved decision source");
  const scope = resolveTemporalScope(input.scope, state.intent.runtimeClock, [...authorized, ...sourceQuotes]);
  if (previous) {
    if (previous.startInclusive === scope.startInclusive && previous.endExclusive === scope.endExclusive && previous.timeZone === scope.timeZone) return state;
    throw conflict("An adopted interval requires the explicit temporalScopeRevision protocol");
  }
  if (!input.adoption.evidenceRefs.length) throw conflict("Initial temporal adoption requires authorized evidence");
  const coveredExpressions = pending.filter(item => item.expression === scope.expression).map(item => item.expression);
  const targetIds = pending.find(item => item.expression === scope.expression)?.targetIds;
  const adopted = { ...scope, ...(targetIds ? { targetIds } : {}), adoption: { ...input.adoption, coveredExpressions } };
  const advanced = next(state, invalidateTemporalClaims(state, adopted), now);
  return { ...advanced, intent: { ...state.intent, turnResolution: { ...turn, temporalScope: adopted,
    pendingTemporalRequirements: pending.filter(item => !coveredExpressions.includes(item.expression)),
    ...(temporalObligations.length ? { decisionObligations: (turn.decisionObligations ?? []).filter(item => item.kind !== "temporal_scope") } : {}) } } };
}

/** Resolver correction candidate; the ordinary canonical transaction adopts it with
 * the revised Plan. Prior Results/claims and the immutable clock stay intact. */
export function proposeTemporalScopeRevision(state: CanonicalRunState, revision: NonNullable<import("../planning/contracts.ts").PlanProposal["temporalScopeRevision"]>): CanonicalRunState {
  assertMutable(state);
  const intent = state.intent;
  if (!intent.runtimeClock || !intent.turnResolution) throw conflict("Temporal correction requires the persisted Run clock and resolution");
  const temporalScope = reviseTemporalScope(intent.turnResolution.temporalScope, revision, intent.runtimeClock,
    [intent.userInput, intent.originalUserInput ?? intent.userInput]);
  const rangeChanged = temporalScope.corrections?.at(-1)?.rangeChanged === true;
  return { ...state, intent: { ...intent, turnResolution: { ...intent.turnResolution, temporalScope } },
    ...(rangeChanged ? invalidateTemporalClaims(state, temporalScope) : {}),
  };
}

/** Only invalidated accepted target producers can retire for reassessment. */
export function temporalReassessmentStepIds(state: CanonicalRunState, plan: Pick<ExecutionPlan, "steps">): readonly string[] {
  const scope = state.intent.turnResolution?.temporalScope;
  if (!scope || (!scope.adoption && !scope.corrections?.some(correction => correction.rangeChanged))) return [];
  return plan.steps.filter(step => step.status === "completed" && step.retiredAt === undefined
    && step.executionBinding.targetIds.some(id => state.targets[id]?.status === "open" && state.targets[id]?.temporalScopeVersion === scope.interpretationVersion
      && (scope.corrections?.some(correction => correction.rangeChanged)
        || state.targets[id]!.claims.some(claim => claim.stepId === step.id && claim.temporalScopeVersion === undefined)))).map(step => step.id);
}



export function reviseCanonicalPlan(
  state: CanonicalRunState,
  plan: Pick<ExecutionPlan, "id" | "runId" | "version" | "steps" | "admission" | "roundScope">,
  now = Date.now(),
  repairs: readonly { readonly gapId: string; readonly replacementStepIds: readonly string[] }[] = [],
): CanonicalRunState {
  assertMutable(state);
  if (plan.runId !== state.runId || state.plan?.id !== plan.id) {
    throw conflict("Canonical state cannot bind a revision from another Plan");
  }
  if (new Set(repairs.map((repair) => repair.gapId)).size !== repairs.length
    || repairs.some((repair) => !state.gaps.some((gap) => gap.id === repair.gapId))) {
    throw conflict("GoalGap repair mappings must identify distinct existing gaps");
  }
  state = inheritAdmittedExecutionNeed(state, plan.steps);
  const steps = { ...state.steps };
  for (const step of plan.steps) {
    const current = steps[step.id];
    if (step.retiredAt !== undefined) {
      if (current !== undefined) {
        steps[step.id] = Object.freeze({ ...current, status: "retired" as const, updatedAt: now });
      }
      continue;
    }
    if (current !== undefined) {
      if (step.executionBinding.evaluationContract !== undefined) steps[step.id] = Object.freeze({ ...current,
        evaluationContractDigest: step.executionBinding.evaluationContract.digest });
      continue;
    }
    steps[step.id] = Object.freeze({
      stepId: step.id,
      ...(step.executionBinding.evaluationContract === undefined ? {} : { evaluationContractDigest: step.executionBinding.evaluationContract.digest }),
      targetIds: Object.freeze([...step.executionBinding.targetIds]),
      status: "pending" as const,
      evidenceRefs: Object.freeze([] as string[]),
      updatedAt: now,
    });
  }
  return next(state, {
    ...(state.planningState === undefined ? {} : { planningState: commitPlanningAdmission(state, plan) }),
    phase: "planned",
    plan: Object.freeze({ id: plan.id, version: plan.version }),
    steps: Object.freeze(steps),
    targets: bindTargetOwners(state.targets, plan.steps.filter((step) => step.retiredAt === undefined)),
    gaps: Object.freeze(state.gaps.map((gap) => {
      const repair = repairs.find((item) => item.gapId === gap.id);
      if (repair === undefined) return gap;
      if (gap.status !== "open" || gap.stepId === undefined || steps[gap.stepId]?.status !== "retired"
        || repair.replacementStepIds.length === 0
        || new Set(repair.replacementStepIds).size !== repair.replacementStepIds.length
        || repair.replacementStepIds.some((id) => steps[id] === undefined
          || steps[id].status !== "pending" && steps[id].status !== "running" && steps[id].status !== "satisfied")) {
        throw conflict("GoalGap repair must transfer an open retired-step gap to an admitted pending Step");
      }
      return Object.freeze({ ...gap, stepId: repair.replacementStepIds[0],
        repairAttempts: canonicalGapRepairAttempts(gap) + 1,
        repairScopeStepIds: Object.freeze([...repair.replacementStepIds]),
        repairStepIds: Object.freeze([...new Set([...(gap.repairStepIds ?? [gap.stepId]), ...repair.replacementStepIds])]) });
    })),
  }, now);
}

/** Earlier single-leaf histories encode one repair per additional owner. */
export function canonicalGapRepairAttempts(gap: CanonicalGoalGap): number {
  return gap.repairAttempts ?? Math.max(0, (gap.repairStepIds?.length ?? 1) - 1);
}

/** Continue a rejected leaf under the same Plan. Keep the open gap,
 * failed assessment and its evidence until an independent re-evaluation. */
export function resumeCanonicalRepair(state: CanonicalRunState, stepId: string, gapId: string, now = Date.now()): CanonicalRunState {
  assertMutable(state);
  const step = requiredStep(state, stepId);
  const gap = state.gaps.find(item => item.id === gapId && item.stepId === stepId && item.status === "open");
  if (!gap || step.status !== "repairable" || gap.repairPrerequisite === "external_change")
    throw conflict("Step no longer has this local repair opportunity");
  return next(state, { phase: "executing", steps: replaceStep(state, { ...step, status: "running", updatedAt: now }),
    gaps: state.gaps.map(item => item !== gap ? item : { ...item, repairAttempts: canonicalGapRepairAttempts(item) + 1 }) }, now);
}

export function startCanonicalStep(state: CanonicalRunState, stepId: string, now = Date.now()): CanonicalRunState {
  assertMutable(state);
  const step = requiredStep(state, stepId);
  if (step.status !== "pending" && step.status !== "running") {
    throw conflict(`Canonical Step ${stepId} cannot start from ${step.status}`);
  }
  return next(state, {
    phase: "executing",
    steps: replaceStep(state, { ...step, status: "running", updatedAt: now }),
  }, now);
}

export function recordCanonicalAssessment(
  state: CanonicalRunState,
  assessment: Pick<SkillComplianceAssessment, "id" | "stepId" | "approved" | "criteria" | "failedBoundary" | "concernResolutions" | "evaluationContractDigest">,
  evidence: StepEvidence,
  now = Date.now(),
): CanonicalRunState {
  assertMutable(state);
  if (evidence.deliveryCandidate?.deliveryBindings !== undefined) {
    // Candidate identity and its assessment form one canonical transition.
    const selected = reconcileCanonicalDeliveryTargetBindings(state, { stepId: assessment.stepId, bindings: evidence.deliveryCandidate.deliveryBindings, now });
    state = { ...selected, revision: state.revision };
  }
  const step = requiredStep(state, assessment.stepId);
  if (step.evaluationContractDigest !== undefined && step.evaluationContractDigest !== assessment.evaluationContractDigest) {
    throw conflict("Assessment does not reference this canonical Step evaluation contract");
  }
  const evidenceRefs = canonicalEvidenceRefs(evidence);
  const currentGap = state.gaps.find((gap) => gap.targetId === undefined && (gap.stepId === assessment.stepId || gap.repairScopeStepIds?.includes(assessment.stepId)) && gap.status === "open");
  // Assessment owns the request-matching judgment. Historical evidence
  // concerns remain audit facts, not a second semantic completion gate.
  const acceptedTargetIds = new Set(assessment.criteria
    .filter((criterion) => criterion.satisfied && criterion.targetId !== undefined)
    .map((criterion) => criterion.targetId!)
    .filter((targetId) => state.planningState?.currentAdmission?.mode !== "provisional" && step.targetIds.includes(targetId))
    .filter((targetId) => step.evaluationContractDigest === undefined || assessment.criteria.every(criterion =>
      criterion.blocking !== true || criterion.satisfied || criterion.targetId !== undefined && criterion.targetId !== targetId))
    .filter((targetId) => deliveryClaimMatchesCurrentTargetBinding(
      state.targets[targetId],
      evidence.deliveryCandidate?.deliveryClaims.find((claim) => claim.targetId === targetId),
    )));
  const targets = Object.fromEntries(Object.entries(state.targets).map(([targetId, target]) => {
    if (!acceptedTargetIds.has(targetId)) return [targetId, target];
    // An unchanged accepted realization is inherited. A candidate correction
    // for another target must not append a new claim or replace its output.
    // Binding reconciliation above independently reopens changed versions.
    if (acceptedCanonicalDelivery(target)) return [targetId, target];
    const claim = evidence.deliveryCandidate?.deliveryClaims.find((candidate) => candidate.targetId === targetId);
    const scope = state.intent.turnResolution?.temporalScope;
    const scopeVersion = !scope || scope.targetIds && !scope.targetIds.includes(targetId) ? {}
      : { temporalScopeVersion: scope.interpretationVersion ?? 1 };
    return [targetId, Object.freeze({
      ...target,
      status: "accepted" as const,
      ...scopeVersion,
      claims: Object.freeze([...target.claims, {
        ...scopeVersion,
        stepId: assessment.stepId,
        assessmentId: assessment.id,
        ...(deliverySurface(target) === "conversation" ? { output: evidence.deliveryCandidate!.output } : {}),
        evidenceRefs: target.noMatch
          ? [...new Set([...evidenceRefs, ...target.noMatch.results.map(item => item.resultId)])] : evidenceRefs,
        ...(claim?.artifact === undefined ? {} : { artifact: claim.artifact }),
        ...(claim?.artifacts === undefined ? {} : { artifacts: claim.artifacts }),
        acceptedAt: now,
      }]),
    })];
  }));
  const progressedGaps = state.gaps.map((gap) =>
    gap.status === "open" && gap.targetId !== undefined && acceptedTargetIds.has(gap.targetId)
      ? { ...gap, status: "resolved" as const, resolvedAt: now }
      : gap);
  if (assessment.approved) {
    const resolved = progressedGaps.map((gap) =>
      gap.id === currentGap?.id && (gap.repairScopeStepIds ?? [assessment.stepId]).every((id) =>
        id === assessment.stepId || state.steps[id]?.status === "satisfied")
        ? { ...gap, status: "resolved" as const, resolvedAt: now,
          ...(assessment.concernResolutions === undefined ? {} : { concernResolutions: assessment.concernResolutions.filter((item) => item.gapId === gap.id) }) }
        : gap);
    return next(state, {
      steps: replaceStep(state, {
        ...step,
        status: "satisfied",
        evidenceRefs,
        assessmentId: assessment.id,
        updatedAt: now,
      }),
      targets: Object.freeze(targets),
      gaps: Object.freeze(resolved),
    }, now);
  }
  const boundary = assessment.failedBoundary;
  const status = boundary?.suggestedRepairShape === "ask_user" || boundary?.suggestedRepairShape === "fail"
    ? "blocked" as const
    : "repairable" as const;
  const gap = boundary === undefined ? undefined : Object.freeze({
    origin: "assessment" as const,
    id: currentGap?.id ?? randomUUID(),
    stepId: assessment.stepId,
    status: "open" as const,
    missingEvidenceKinds: Object.freeze([...boundary.missingEvidenceKinds]),
    violatedSkillRequirements: Object.freeze([...boundary.violatedSkillRequirements]),
    evidenceRefs: Object.freeze([...new Set([...(currentGap?.evidenceRefs ?? []), ...boundary.reusableEvidenceRefs, ...evidenceRefs])]),
    reusableEvidenceRefs: Object.freeze([...boundary.reusableEvidenceRefs]),
    ...((boundary.evidenceConcerns ?? currentGap?.evidenceConcerns) === undefined ? {} : {
      evidenceConcerns: Object.freeze([...(currentGap?.evidenceConcerns ?? []), ...(boundary.evidenceConcerns ?? []).filter((concern) =>
        !(currentGap?.evidenceConcerns ?? []).some((prior) => JSON.stringify(prior) === JSON.stringify(concern)))]),
    }),
    suggestedAction: boundary.suggestedRepairShape,
    ...(boundary.repairPrerequisite === undefined ? {} : { repairPrerequisite: boundary.repairPrerequisite }),
    ...(boundary.unmetCriteria === undefined ? {} : { unmetCriteria: Object.freeze([...boundary.unmetCriteria]) }),
    openedAt: currentGap?.openedAt ?? now,
    repairStepIds: currentGap?.repairStepIds ?? Object.freeze([assessment.stepId]),
    repairScopeStepIds: currentGap?.repairScopeStepIds ?? Object.freeze([assessment.stepId]),
    repairAttempts: currentGap === undefined ? 0 : canonicalGapRepairAttempts(currentGap),
  });
  return next(state, {
    phase: status === "blocked" ? "blocked" : "executing",
    steps: replaceStep(state, {
      ...step,
      status,
      evidenceRefs,
      assessmentId: assessment.id,
      updatedAt: now,
    }),
    targets: Object.freeze(targets),
    gaps: Object.freeze(gap === undefined ? progressedGaps
      : currentGap === undefined ? [...progressedGaps, gap]
      : progressedGaps.map((existing) => existing.id === gap.id ? gap : existing)),
  }, now);
}

/** A Runtime stall opens a recovery boundary without manufacturing an
 * Assessment, criterion verdict, or accepted user-delivery claim. */
export function recordCanonicalExecutionDiagnostic(state: CanonicalRunState, boundary: FailedBoundary, now = Date.now()): CanonicalRunState {
  assertMutable(state);
  const step = requiredStep(state, boundary.stepId);
  const current = state.gaps.find(gap => gap.status === "open" && gap.targetId === undefined
    && (gap.stepId === boundary.stepId || gap.repairScopeStepIds?.includes(boundary.stepId)));
  const gap: CanonicalGoalGap = {
    ...current, id: current?.id ?? randomUUID(), origin: "execution_diagnostic", stepId: boundary.stepId,
    status: "open", missingEvidenceKinds: boundary.missingEvidenceKinds,
    violatedSkillRequirements: [...new Set([...(current?.violatedSkillRequirements ?? []), ...boundary.violatedSkillRequirements])],
    ...((boundary.evidenceConcerns ?? current?.evidenceConcerns) === undefined ? {} : {
      evidenceConcerns: [...(current?.evidenceConcerns ?? []), ...(boundary.evidenceConcerns ?? []).filter(concern =>
        !(current?.evidenceConcerns ?? []).some(prior => JSON.stringify(prior) === JSON.stringify(concern)))],
    }),
    evidenceRefs: [...new Set([...(current?.evidenceRefs ?? []), ...boundary.reusableEvidenceRefs])],
    reusableEvidenceRefs: boundary.reusableEvidenceRefs, suggestedAction: boundary.suggestedRepairShape,
    repairPrerequisite: boundary.repairPrerequisite,
    unmetCriteria: [...(current?.unmetCriteria ?? []).filter(item => !boundary.unmetCriteria?.some(next => next.criterionId === item.criterionId)), ...(boundary.unmetCriteria ?? [])],
    openedAt: current?.openedAt ?? now, repairStepIds: current?.repairStepIds ?? [boundary.stepId],
    repairScopeStepIds: current?.repairScopeStepIds ?? [boundary.stepId], repairAttempts: current ? canonicalGapRepairAttempts(current) : 0,
  };
  return next(state, { phase: "executing", steps: replaceStep(state, { ...step, status: "repairable", updatedAt: now }),
    gaps: current ? state.gaps.map(item => item.id === current.id ? gap : item) : [...state.gaps, gap] }, now);
}

/**
 * Reconcile current target/version bindings from committed ActionResult facts.
 * This does not assign ownership or alter the Plan: a single leaf may bind
 * many targets. The input is a partial observation of the Step's work, so an
 * omitted target is left untouched unless its current physical identity was
 * invalidated. Rewriting a bound path clears acceptance for that target until
 * the new current version is explicitly re-bound and accepted.
 */
export function reconcileCanonicalDeliveryTargetBindings(
  state: CanonicalRunState,
  input: {
    readonly stepId: string;
    readonly bindings: NonNullable<WorkProductSemantics["deliveryTargets"]>;
    readonly observations?: WorkProductObservationState;
    /** Complete selection namespace, including invalidated latest selections. */
    readonly selectedTargetIds?: readonly string[];
    readonly now?: number;
  },
): CanonicalRunState {
  assertMutable(state);
  const now = input.now ?? Date.now();
  const byTarget = new Map<string, NonNullable<WorkProductSemantics["deliveryTargets"]>>();
  for (const binding of input.bindings) {
    const key = binding.deliveryTargetId;
    byTarget.set(key, [...(byTarget.get(key) ?? []), binding]);
  }
  let changed = false;
  const targets = Object.fromEntries(Object.entries(state.targets).map(([targetId, target]) => {
    if (target.noMatch && byTarget.has(targetId)) throw conflict("Inline delivery cannot bind a file");
    // Physical identity belongs to the Run, including deliveries whose producer
    // was retired. Any later committed observation can invalidate that identity.
    const currentBindings = target.artifactBindings ?? (target.artifactBinding === undefined ? [] : [target.artifactBinding]);
    const invalidated = currentBindings.some((binding) => {
      if (binding.registrationToolCallId !== undefined) return false;
      const object = input.observations?.objects.find((item) => item.path === binding.path);
      if (object === undefined) return false;
      const version = object.versions.find((item) => item.id === object.currentVersionId);
      // A later write is a new incarnation even with identical bytes or no
      // digest. An ordinary read of the same bytes does not revoke acceptance.
      const rewritten = version?.id !== binding.versionId && input.observations!.observations.some((observation) => version?.observationIds.includes(observation.id)
        && (observation.kind === "created" || observation.kind === "modified")
        && observation.source.toolCallId !== binding.observedByToolCallId);
      return object.presence !== "present" || rewritten
        || version?.sha256 !== undefined && version.sha256 !== binding.sha256
        || version?.bytes !== undefined && version.bytes !== binding.bytes;
    });
    const clearBinding = () => {
      if (currentBindings.length === 0 && target.status === "open") return [targetId, target];
      changed = true;
      return [targetId, Object.freeze({ ...target, status: "open" as const, artifactBinding: undefined, artifactBindings: undefined })];
    };
    if (!target.ownerStepIds.includes(input.stepId)) return invalidated ? clearBinding() : [targetId, target];
    const bindings = byTarget.get(targetId) ?? [];
    if (bindings.length === 0) {
      // A WorkProductSemantics snapshot is a projection of the observations
      // available at this callback, not a replacement instruction for every
      // target owned by the Step.  A command may produce several files while
      // declaring only one output binding, and later verify/read operations do
      // not repeat that binding.  Preserve the current identity unless the
      // physical observation above proved that this target was invalidated.
      return invalidated || input.selectedTargetIds?.some((id) => id === targetId || currentBindings.some((binding) => binding.targetId === id))
        ? clearBinding() : [targetId, target];
    }
    const nextBindings = bindings.map((binding) => ({
      targetId: binding.targetId,
      stepId: input.stepId,
      declarationId: binding.declarationId,
      path: binding.path,
      versionId: binding.versionId,
      sha256: binding.sha256,
      bytes: binding.bytes,
      observedByToolCallId: binding.observedByToolCallId,
      ...(state.executionProtocol?.candidateDeliveries !== "artifact-ref-v1" || binding.registrationToolCallId === undefined
        ? {} : { registrationToolCallId: binding.registrationToolCallId }),
      boundAt: now,
    }));
    const identity = (binding: NonNullable<CanonicalDeliveryTarget["artifactBinding"]>) =>
      JSON.stringify([binding.targetId, binding.stepId, binding.declarationId, binding.path, binding.versionId, binding.sha256, binding.bytes, binding.observedByToolCallId, binding.registrationToolCallId]);
    const current = target.artifactBindings ?? (target.artifactBinding === undefined ? [] : [target.artifactBinding]);
    if (!invalidated && current.length === nextBindings.length
      && current.map(identity).sort().every((value, index) => value === nextBindings.map(identity).sort()[index])) return [targetId, target];
    changed = true;
    return [targetId, Object.freeze({ ...target, status: "open" as const, artifactBinding: Object.freeze(nextBindings[0]!), artifactBindings: Object.freeze(nextBindings.map((binding) => Object.freeze(binding))) })];
  }));
  if (!changed) return state;
  return next(state, {
    targets: Object.freeze(targets),
    gaps: Object.freeze(state.gaps.map((gap) => gap.targetId !== undefined && gap.status === "resolved" && targets[gap.targetId]?.status === "open"
      ? Object.freeze({ ...gap, status: "open" as const, resolvedAt: undefined }) : gap)),
  }, now);
}

export function recordCanonicalStepResult(
  state: CanonicalRunState,
  stepId: string,
  evidence: StepEvidence,
  now = Date.now(),
): CanonicalRunState {
  assertMutable(state);
  const step = requiredStep(state, stepId);
  if (step.status !== "satisfied") {
    throw conflict(`Canonical Step ${stepId} cannot publish a Result before an approved Assessment`);
  }
  return next(state, {
    steps: replaceStep(state, {
      ...step,
      status: "satisfied",
      evidenceRefs: Object.freeze([...new Set([...step.evidenceRefs, ...canonicalEvidenceRefs(evidence)])]),
      updatedAt: now,
    }),
  }, now);
}

export function markCanonicalReadyForTerminal(state: CanonicalRunState, now = Date.now()): CanonicalRunState {
  assertMutable(state);
  if (state.planningState && (state.planningState.currentAdmission?.mode !== "final"
    || state.planningState.obligations.some(o => o.status === "open"))) {
    throw conflict("Canonical completion requires final admission with no open planning obligations");
  }
  const steps = Object.values(state.steps).filter((step) => step.status !== "retired");
  if (steps.length === 0 || steps.some((step) => step.status !== "satisfied")) {
    throw conflict("Canonical state cannot become terminal-ready before every Step is satisfied");
  }
  if (state.gaps.some((gap) => gap.status === "open")) {
    throw conflict("Canonical state cannot become terminal-ready with open GoalGaps");
  }
  if (Object.values(state.targets).some((target) => target.terminalRequired && acceptedCanonicalDelivery(target) === undefined)) {
    throw conflict("Canonical state cannot become terminal-ready before every delivery target is accepted");
  }
  return next(state, { phase: "ready_for_terminal" }, now);
}

function bindTargetOwners(
  targets: CanonicalRunState["targets"],
  steps: readonly Pick<ExecutionPlan["steps"][number], "id" | "executionBinding">[],
): CanonicalRunState["targets"] {
  const owners = new Map<string, string[]>();
  for (const step of steps) {
    for (const targetId of step.executionBinding.targetIds) {
      if (targets[targetId] === undefined) throw conflict(`Plan binds unknown canonical delivery target ${targetId}`);
      owners.set(targetId, [...(owners.get(targetId) ?? []), step.id]);
    }
  }
  return Object.freeze(Object.fromEntries(Object.entries(targets).map(([targetId, target]) => {
    const plannedOwners = owners.get(targetId) ?? [];
    if (acceptedCanonicalDelivery(target) !== undefined) {
      if (plannedOwners.some((id) => !target.ownerStepIds.includes(id))) throw conflict(`Plan cannot reassign accepted delivery target ${targetId}`);
      return [targetId, target];
    }
    const requirements = steps.filter(step => step.executionBinding.targetIds.includes(targetId)).flatMap(step => step.executionBinding.evaluationContract?.requirements
      .filter(requirement => (requirement.targetId === undefined || requirement.targetId === targetId
        || step.executionBinding.artifactTargets?.some(artifact => artifact.id === requirement.targetId && artifact.deliveryTargetId === targetId))
        && (requirement.criterion.targetId === undefined || requirement.criterion.targetId === targetId))
      .map(requirement => ({ ...requirement.criterion, targetId,
        ...(requirement.criterion.basis === undefined ? {} : { basis: { ...requirement.criterion.basis, targetIds: [targetId] } }) })) ?? [])
      .filter(criterion => !criterion.id.startsWith("delivery_target:"));
    return [targetId, Object.freeze({ ...target, ownerStepIds: Object.freeze(plannedOwners),
      ...(requirements.length === 0 ? {} : { requirements: Object.freeze([...new Map([...(target.requirements ?? []), ...requirements]
        .map(criterion => [JSON.stringify(criterion), criterion])).values()]) }) })];
  })));
}

/** The intent and admitted graph stay immutable. Only an applicable, verified
 * Result changes how this individual obligation can be realized. */
export function deliverySurface(target: Pick<CanonicalDeliveryTarget, "surface" | "ifMatches" | "noMatch">) {
  return target.ifMatches && target.noMatch ? "conversation" : target.surface;
}

export function recordNoMatch(state: CanonicalRunState, targetId: string, proof: NonNullable<CanonicalDeliveryTarget["noMatch"]>): CanonicalRunState {
  assertMutable(state);
  const target = state.targets[targetId];
  if (!target?.ifMatches || target.status !== "open" || target.expectedCount !== 1 || target.artifactBinding
    || target.artifactBindings?.length || target.noMatch || target.surface !== "workspace_artifact"
    || !state.steps[proof.stepId]?.targetIds.includes(targetId) || state.plan?.id !== proof.planId
    || proof.intentRevision !== state.intent.revision || proof.results.length < 2 || new Set(proof.results.map(item => item.resultId)).size !== proof.results.length)
    throw conflict("No applicable conditional target for the supplied Results");
  return next(state, { targets: { ...state.targets, [targetId]: { ...target, noMatch: proof } } }, Date.now());
}

/** One delivery ledger, independent of the lifetime of its producing Step. */
export function acceptedCanonicalDelivery(target: CanonicalDeliveryTarget): CanonicalDeliveryTarget["claims"][number] | undefined {
  if (target.status !== "accepted") return undefined;
  return [...target.claims].reverse().find((claim) => claim.assessmentId.length > 0
    && (!target.requiresExplicitTemporalScopeVersion || claim.temporalScopeVersion !== undefined)
    && (target.temporalScopeVersion === undefined || (claim.temporalScopeVersion ?? 1) === target.temporalScopeVersion)
    && (deliverySurface(target) !== "conversation" || (claim.output?.trim().length ?? 0) > 0)
    && deliveryClaimMatchesCurrentTargetBinding(target, { ...claim, targetId: target.targetId }));
}

/** Planning schedules unresolved obligations; accepted realizations remain Run-owned. */
export function canonicalDeliveryPlanScope(state: CanonicalRunState, targetIds: readonly string[] = Object.keys(state.targets)): {
  readonly acceptedTargets: readonly CanonicalDeliveryTarget[];
  readonly outstandingTargets: readonly CanonicalDeliveryTarget[];
} {
  const targets = targetIds.map((id) => {
    const target = state.targets[id];
    if (target === undefined) throw conflict(`Unknown canonical delivery target ${id}`);
    if (target.status === "accepted" && acceptedCanonicalDelivery(target) === undefined) {
      throw conflict(`Accepted delivery target ${id} has no current assessed realization`);
    }
    return target;
  });
  return {
    acceptedTargets: targets.filter((target) => acceptedCanonicalDelivery(target) !== undefined),
    outstandingTargets: targets.filter((target) => acceptedCanonicalDelivery(target) === undefined),
  };
}

export function deliveryClaimMatchesCurrentTargetBinding(
  target: CanonicalDeliveryTarget | undefined,
  claim: RuntimeDeliveryClaim | undefined,
): boolean {
  if (target === undefined || claim === undefined || claim.targetId !== target.targetId) return false;
  const bindings = target.artifactBindings ?? (target.artifactBinding === undefined ? [] : [target.artifactBinding]);
  if (target.noMatch) return target.ifMatches === true && target.noMatch.results.length >= 2
    && bindings.length === 0 && !claim.artifact && !claim.artifacts?.length
    && target.noMatch.results.every(item => claim.evidenceRefs.includes(item.resultId));
  if (bindings.length === 0) return target.surface !== "workspace_artifact";
  const artifacts = claim.artifacts ?? (claim.artifact === undefined ? [] : [claim.artifact]);
  const instances = new Set(bindings.map((binding) => binding.targetId ?? binding.path));
  if (instances.size !== target.expectedCount || artifacts.length !== bindings.length) return false;
  return bindings.every((binding) => artifacts.some((artifact) => artifact.path === binding.path
    && artifact.versionId === binding.versionId
    && artifact.sha256 === binding.sha256
    && artifact.bytes === binding.bytes
    && artifact.observedByToolCallId === binding.observedByToolCallId && (artifact.acceptanceToolCallId.length > 0 || (artifact.registrationToolCallId?.length ?? 0) > 0)));
}

export function commitCanonicalTerminal(
  state: CanonicalRunState,
  terminal: { readonly status: "completed" | "failed" | "cancelled"; readonly reasonCode: string },
  now = Date.now(),
): CanonicalRunState {
  assertMutable(state);
  if (terminal.status === "completed" && state.phase !== "ready_for_terminal") {
    throw conflict("Canonical completion requires ready_for_terminal state");
  }
  return next(state, {
    phase: terminal.status,
    terminal: Object.freeze({ ...terminal, committedAt: now }),
  }, now);
}

function canonicalEvidenceRefs(evidence: StepEvidence): readonly string[] {
  return Object.freeze([...new Set([
    ...evidence.toolCalls.map((toolCall) => toolCall.resultRef?.resultId ?? toolCall.toolCallId),
    ...(evidence.publishedResult === undefined ? [] : [evidence.publishedResult.ref.resultId]),
    ...(evidence.deliveryCandidate?.sourceToolCallIds ?? []),
  ])]);
}

function next(
  state: CanonicalRunState,
  patch: Partial<Omit<CanonicalRunState, "schema" | "stateId" | "runId" | "revision" | "intent" | "createdAt" | "updatedAt">>,
  now: number,
): CanonicalRunState {
  return Object.freeze({ ...state, ...patch, revision: state.revision + 1, updatedAt: now });
}

function replaceStep(state: CanonicalRunState, step: CanonicalStepProgress): Readonly<Record<string, CanonicalStepProgress>> {
  return Object.freeze({ ...state.steps, [step.stepId]: Object.freeze(step) });
}

function requiredStep(state: CanonicalRunState, stepId: string): CanonicalStepProgress {
  const step = state.steps[stepId];
  if (step === undefined) throw conflict(`Canonical state has no Step ${stepId}`);
  return step;
}

function assertMutable(state: CanonicalRunState): void {
  if (state.terminal !== undefined) throw conflict("Canonical terminal state is immutable");
}

function conflict(message: string): AppError {
  return new AppError("CONFLICT", message, 409);
}
