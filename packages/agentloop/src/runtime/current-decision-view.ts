import { createHash } from "node:crypto";
import { currentCanonicalGapsForStep } from "./current-canonical-context.ts";
import { projectEvidenceDecisionForPrompt } from "./evidence-decision-projection.ts";
import { remainingFileWork } from "./candidate-deliveries.ts";
import { observationFact } from "./observation-identity.ts";
import { deliverySurface, canonicalGapRepairAttempts, canonicalRunStateRef, type CanonicalRunState, type CanonicalRunStateRef, type CanonicalGoalGap } from "./canonical-run-state.ts";
import type { ContentReference } from "./content-reference.ts";
import type { AgentLoopToolEvidence } from "./contracts.ts";
import type { StepSemanticFrame } from "./step-semantic-frame.ts";
import type { RuntimeStepEvidenceState } from "./tool-progress-policy.ts";
import type { WorkProductObservationState } from "./work-product-observations.ts";
import type { WorkProductSemantics } from "./work-product-semantics.ts";
import type { WorkProductDeliveryTarget } from "./work-product-semantics.ts";
import { parseJsonRecord } from "./tool-result-evidence.ts";
import { unreadRuntimeResultRefs, type RuntimeResultBinding, type RuntimeResultRef } from "./runtime-result.ts";

/**
 * A snapshot of the authoritative Run at a decision boundary. The caller
 * supplies the latest committed state, including assessments and open gaps.
 */
export interface CurrentDecisionContext {
  readonly hasSupplementalUploads?: boolean;
  readonly canonicalState: CanonicalRunState;
  /** Reference to the current admitted owner record, never reconstructed from Prompt text. */
  readonly step?: import("../planning/contracts.ts").PlanStep;
  readonly stepId: string;
  readonly boundResults?: import("./bound-result-preparation.ts").BoundResultPreparation;
}

export function currentBoundResults(runId: string, context: CurrentDecisionContext | undefined, bindings: readonly RuntimeResultBinding[]) {
  const prepared = context?.boundResults;
  const plan = context?.canonicalState.plan;
  return prepared?.origin === "runtime_input" && prepared.scope.runId === runId
    && prepared.scope.planId === plan?.id && prepared.scope.planVersion === plan.version
    && prepared.scope.stepId === context?.stepId
    && prepared.bindingDigest === createHash("sha256").update(JSON.stringify(bindings)).digest("hex")
    ? prepared : undefined;
}

export interface WorkProductDiagnosticFact {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly diagnosticPreview: string;
  /** Exact inputs observed by a structured producer; no prose inference. */
  readonly sourceRefs?: readonly { readonly path: string; readonly sha256: string }[];
}

/** Complete facts, derived from committed events before any prompt truncation. */
export interface CurrentDecisionWorkProductFacts {
  readonly observations: WorkProductObservationState;
  readonly semantics: WorkProductSemantics;
  readonly diagnostics: readonly WorkProductDiagnosticFact[];
  readonly admittedDeliveryTargets?: readonly WorkProductDeliveryTarget[];
  readonly fullStateRef?: ContentReference;
}

export type CurrentDiagnosticApplicability = "current" | "historical" | "unknown";

export interface CandidateReadiness {
  /** Ready to ask Assessment, never authority to publish or finish a Run. */
  readonly readyForAssessment: boolean;
  readonly blockedBy: readonly ("unread_results" | "missing_tool_evidence" | "unbound_delivery_target" | "pending_computation" | "recovery_decision")[];
}

export interface CurrentDecisionView {
  readonly schema: "agentloop.currentDecisionView/v1";
  readonly identity: {
    readonly runId: string;
    readonly stepId: string;
    readonly planId?: string;
    readonly planVersion?: number;
    readonly canonicalState?: CanonicalRunStateRef;
    readonly eventWatermark: number | null;
    readonly reducerVersion: "v1";
    /** Includes audit revisions and event watermark; useful for traceability. */
    readonly viewId: string;
    /** Excludes assessment bookkeeping and irrelevant event order. */
    readonly decisionBasisDigest: string;
  };
  readonly contract: {
    readonly resultBindings: readonly RuntimeResultBinding[];
    readonly phaseRole?: StepSemanticFrame["phaseRole"];
    readonly evidenceMode?: StepSemanticFrame["evidenceMode"];
    readonly completionBoundary: readonly string[];
  };
  readonly evidence?: RuntimeStepEvidenceState;
  readonly workProducts: {
    readonly objects: readonly {
      readonly path: string;
      readonly presence: "present" | "deleted" | "unknown";
      readonly currentVersionId?: string;
      readonly registeredArtifactRefs?: readonly string[];
      readonly bytes?: number;
      readonly sha256?: string;
      readonly observedBy?: string;
      readonly role: string;
      readonly deliveryRelevant?: boolean;
      readonly checks: readonly { readonly id: string; readonly status: string; readonly binding: "current" | "historical" | "unknown" }[];
    }[];
    readonly issues: readonly {
      readonly issueId?: string;
      readonly path: string;
      readonly versionId: string;
      readonly applicability: "current" | "historical";
      readonly claimedStatus?: "open" | "resolved";
      readonly resolutionSupport: "none" | "successful_operation" | "version_scoped_check";
      readonly pendingActions: readonly string[];
      readonly evidenceToolCallIds: readonly string[];
    }[];
    readonly diagnostics: readonly (WorkProductDiagnosticFact & {
      readonly applicability: CurrentDiagnosticApplicability;
      readonly binding: "declared_version" | "unbound";
    })[];
    readonly deliveryTargets: readonly {
      readonly targetId: string;
      readonly deliveryTargetId: string;
      readonly purpose: string;
      readonly kind?: string;
      readonly format?: string;
      readonly path: string;
      readonly versionId: string;
      readonly bytes: number;
      readonly sha256: string;
      readonly observedByToolCallId: string;
      readonly registeredArtifactRef?: string;
    }[];
    readonly rejectedDeclarationCount: number;
    readonly fullStateRef?: ContentReference;
  };
  readonly currentGap: {
    readonly verifiedNoMatches?: readonly { targetId: string; deliver: "inline"; resultIds: readonly string[] }[];
    readonly unreadResultRefs: readonly RuntimeResultRef[];
    readonly unboundDeliveryTargetIds: readonly string[];
    /** Derived per instance. This does not grant tools or change assessment eligibility. */
    readonly fileWork?: readonly Pick<ReturnType<typeof remainingFileWork>[number], "targetId" | "action">[];
    /** Open assessed gaps owned by this Step or its canonical repair scope. */
    readonly assessmentGaps: readonly CanonicalGoalGap[];
    /** These gaps already have an admitted replacement scope executing this Step. */
    readonly repairInProgressGapIds: readonly string[];
    readonly receipts: {
      readonly missingRequiredEvidenceKinds: readonly string[];
      readonly missingToolEvidenceKinds: readonly string[];
      readonly failedEvidenceKinds: readonly string[];
    };
  };
  readonly candidateReadiness: CandidateReadiness;
}

/** Model-safe projection. Its truncation never changes the full view or basis digest. */
export interface CurrentDecisionViewProjection {
  readonly schema: "agentloop.currentDecisionViewProjection/v1";
  readonly identity: CurrentDecisionView["identity"];
  readonly contract: CurrentDecisionView["contract"];
  readonly evidence?: {
    readonly sourceEvidence?: RuntimeStepEvidenceState["sourceEvidence"];
    readonly requiredEvidenceKinds: readonly string[];
    readonly satisfiedEvidenceKinds: readonly string[];
    readonly caveatedEvidenceKinds: readonly string[];
    readonly failedEvidenceKinds: readonly string[];
    readonly missingRequiredEvidenceKinds: readonly string[];
    readonly pendingCandidateEvidenceKinds: readonly string[];
    readonly missingToolEvidenceKinds: readonly string[];
    readonly workProduct: RuntimeStepEvidenceState["workProduct"];
    /** Receipt readiness is not a judgment that the requested facts are established. */
    readonly instruction: string;
    readonly evidenceDecision?: RuntimeStepEvidenceState["evidenceDecision"];
    readonly pendingComputation?: RuntimeStepEvidenceState["pendingComputation"];
    readonly evidenceProducingToolNames: readonly string[];
    readonly requiredWorkflowAction?: RuntimeStepEvidenceState["requiredWorkflowAction"];
  };
  readonly workProducts: {
    readonly currentObjects: readonly CurrentDecisionView["workProducts"]["objects"][number][];
    readonly deletedObjects: readonly CurrentDecisionView["workProducts"]["objects"][number][];
    readonly currentIssues: readonly CurrentDecisionView["workProducts"]["issues"][number][];
    readonly diagnostics: readonly CurrentDecisionView["workProducts"]["diagnostics"][number][];
    readonly deliveryTargets: readonly CurrentDecisionView["workProducts"]["deliveryTargets"][number][];
    readonly counts: { readonly objects: number; readonly issues: number; readonly diagnostics: number; readonly rejectedDeclarations: number };
    readonly omitted: { readonly objects: number; readonly issues: number; readonly diagnostics: number };
    readonly fullStateRef?: ContentReference;
  };
  readonly currentGap: Omit<CurrentDecisionView["currentGap"], "assessmentGaps"> & {
    readonly assessmentGaps: readonly Omit<CanonicalGoalGap, "suggestedAction" | "repairScopeStepIds" | "repairStepIds">[];
  };
  readonly candidateReadiness: CandidateReadiness;
  readonly instruction: string;
}

export function deriveCurrentDecisionView(input: {
  readonly runId: string;
  readonly resultBindings?: readonly RuntimeResultBinding[];
  /** Older embedded loops may retain the legacy target selector without a snapshot store. */
  readonly artifactRegistrationAvailable?: boolean;
  readonly context?: CurrentDecisionContext;
  readonly stepSemanticFrame?: Pick<StepSemanticFrame, "phaseRole" | "evidenceMode" | "completionBoundary">;
  readonly evidence?: RuntimeStepEvidenceState;
  /**
   * Committed Tool facts are part of the decision basis even when no progress
   * policy currently classifies them. This is a set of facts, not a call
   * counter: an identical repeated observation does not manufacture progress.
   */
  readonly toolEvidence?: readonly AgentLoopToolEvidence[];
  readonly workProducts?: CurrentDecisionWorkProductFacts;
}): CurrentDecisionView {
  const relevantPaths = new Set([
    ...(input.workProducts?.semantics.deliverySelections ?? []).flatMap(selection => selection.selectedPaths ?? selection.bindings.map(binding => binding.path)),
    ...(input.workProducts?.observations.operations ?? []).filter(operation => operation.status === "succeeded").flatMap(operation => operation.formalOutputPaths ?? []),
  ]);
  const objects = input.workProducts === undefined ? [] : currentObjects(input.workProducts).map(object => ({ ...object,
    ...(relevantPaths.has(object.path) ? { deliveryRelevant: true } : {}),
  }));
  const issues = input.workProducts?.semantics.issues ?? [];
  const issueByEvidence = new Map<string, (typeof issues)[number]>();
  for (const issue of issues) {
    for (const toolCallId of issue.evidenceToolCallIds) issueByEvidence.set(toolCallId, issue);
  }
  const diagnostics = (input.workProducts?.diagnostics ?? []).map((diagnostic) => {
    const issue = issueByEvidence.get(diagnostic.toolCallId);
    const sources = diagnostic.sourceRefs?.map(ref => ({ ref, object: objects.find(object => object.path === ref.path) }));
    const inputChanged = sources?.some(({ ref, object }) => object?.presence === "deleted"
      || object?.sha256 !== undefined && object.sha256 !== ref.sha256);
    const allInputsCurrent = sources?.length && sources.every(({ ref, object }) => object?.presence === "present" && object.sha256 === ref.sha256);
    return {
      ...diagnostic,
      applicability: issue?.applicability ?? (inputChanged ? "historical" : allInputsCurrent ? "current" : "unknown") as CurrentDiagnosticApplicability,
      binding: issue === undefined && !sources?.length ? "unbound" as const : "declared_version" as const,
    };
  });
  const contract = {
    resultBindings: input.resultBindings ?? [],
    ...(input.stepSemanticFrame?.phaseRole === undefined ? {} : { phaseRole: input.stepSemanticFrame.phaseRole }),
    ...(input.stepSemanticFrame?.evidenceMode === undefined ? {} : { evidenceMode: input.stepSemanticFrame.evidenceMode }),
    completionBoundary: input.stepSemanticFrame?.completionBoundary ?? [],
  };
  const deliveryTargets = deliveryTargetView(input.workProducts, input.context?.canonicalState, input.context?.stepId);
  const unboundDeliveryTargetIds = (input.workProducts?.admittedDeliveryTargets ?? [])
    .filter((target) => !deliveryTargets.some((binding) => binding.targetId === target.targetId && binding.versionId.length > 0))
    .map((target) => target.targetId).sort();
  const fileWork = input.workProducts && input.artifactRegistrationAvailable
    ? remainingFileWork(input.workProducts.admittedDeliveryTargets ?? [],
      input.workProducts.semantics.deliveryTargets ?? [], input.workProducts.observations)
      .map(({ targetId, action }) => ({ targetId, action }))
    : [];
  const productWriters = new Set([
    ...(input.toolEvidence ?? []).filter(item => ["computer_write_file", "computer_patch_file", "register_artifacts"].includes(item.toolName)
      && !item.isError && item.operationStatus === "succeeded").map(item => item.toolCallId),
    ...(input.workProducts?.observations.observations ?? []).filter(item => ["computer_write_file", "computer_patch_file", "register_artifacts"].includes(item.source.toolName))
      .map(item => item.source.toolCallId),
  ]);
  const basis = {
    runId: input.runId,
    stepId: input.context?.stepId ?? "unknown",
    plan: input.context?.canonicalState.plan,
    contract,
    evidence: evidenceBasis(input.evidence),
    toolFacts: decisionToolFacts(input.toolEvidence),
    objects: objects.filter(object => object.role !== "unknown" || relevantPaths.has(object.path) || object.checks.length > 0
      || object.observedBy !== undefined && productWriters.has(object.observedBy))
      .map((object) => ({ path: object.path, presence: object.presence, currentVersionId: object.currentVersionId,
      sha256: object.sha256, checks: object.checks })),
    issues: issues.map((issue) => ({ id: issue.issueId, path: issue.path, versionId: issue.versionId,
      applicability: issue.applicability, claimedStatus: issue.claimedStatus, resolutionSupport: issue.resolutionSupport,
      pendingActions: issue.pendingActions, evidenceToolCallIds: issue.evidenceToolCallIds })),
    diagnostics: diagnostics.map(({ toolCallId, applicability, binding }) => ({ toolCallId, applicability, binding })),
    deliveryTargets,
    unboundDeliveryTargetIds,
  };
  const decisionBasisDigest = digest(basis);
  const eventWatermark = input.workProducts?.observations.throughSeq ?? null;
  const state = input.context?.canonicalState;
  const stateRef = state === undefined ? undefined : canonicalRunStateRef(state);
  const identity = {
    runId: input.runId,
    stepId: basis.stepId,
    ...(state?.plan === undefined ? {} : { planId: state.plan.id, planVersion: state.plan.version }),
    ...(stateRef === undefined ? {} : { canonicalState: stateRef }),
    eventWatermark,
    reducerVersion: "v1" as const,
    decisionBasisDigest,
    viewId: digest({ decisionBasisDigest, eventWatermark, canonicalState: stateRef }),
  };
  const evidence = input.evidence;
  const assessmentGaps = state === undefined ? [] : currentCanonicalGapsForStep(state, input.context!.stepId);
  const stepStatus = state?.steps[basis.stepId]?.status;
  const repairInProgressGapIds = assessmentGaps.filter((gap) => canonicalGapRepairAttempts(gap) > 0
    && (gap.repairScopeStepIds ?? [gap.stepId]).includes(basis.stepId)
    && (stepStatus === "pending" || stepStatus === "running")).map((gap) => gap.id);
  const awaitingDecision = assessmentGaps.filter((gap) => !repairInProgressGapIds.includes(gap.id));
  const prepared = currentBoundResults(input.runId, input.context, contract.resultBindings);
  const unreadResultRefs = unreadRuntimeResultRefs(contract.resultBindings, input.toolEvidence ?? [])
    .filter(ref => !prepared || !prepared.entries.some(entry => entry.result.resultId === ref.resultId && entry.integrity === "verified"));
  const blockedBy: CandidateReadiness["blockedBy"][number][] = [];
  const receiptBlockers = evidence?.evidenceDecision?.assessmentBlockers;
  if (unreadResultRefs.length > 0) blockedBy.push("unread_results");
  if (receiptBlockers === undefined ? (evidence?.missingToolEvidenceKinds.length ?? 0) > 0
    : receiptBlockers.some(blocker => blocker.kind !== "pending_computation")) blockedBy.push("missing_tool_evidence");
  if (unboundDeliveryTargetIds.length > 0) blockedBy.push("unbound_delivery_target");
  if (receiptBlockers === undefined ? evidence?.pendingComputation !== undefined
    : receiptBlockers.some(blocker => blocker.kind === "pending_computation")) blockedBy.push("pending_computation");
  if (awaitingDecision.some(gap => gap.suggestedAction !== "repair_leaf" || gap.missingEvidenceKinds.length > 0
    || gap.repairPrerequisite === "new_observation" || gap.repairPrerequisite === "external_change")) blockedBy.push("recovery_decision");
  return {
    schema: "agentloop.currentDecisionView/v1",
    identity,
    contract,
    ...(evidence === undefined ? {} : { evidence }),
    workProducts: {
      objects,
      issues: issues.map((issue) => ({ issueId: issue.issueId, path: issue.path, versionId: issue.versionId,
        applicability: issue.applicability, claimedStatus: issue.claimedStatus, resolutionSupport: issue.resolutionSupport,
        pendingActions: issue.pendingActions, evidenceToolCallIds: issue.evidenceToolCallIds })),
      diagnostics,
      deliveryTargets,
      rejectedDeclarationCount: input.workProducts?.semantics.rejected.length ?? 0,
      ...(input.workProducts?.fullStateRef === undefined ? {} : { fullStateRef: input.workProducts.fullStateRef }),
    },
    currentGap: {
      ...verifiedNoMatches(input.context),
      unreadResultRefs,
      unboundDeliveryTargetIds,
      ...(fileWork.length ? { fileWork } : {}),
      assessmentGaps,
      repairInProgressGapIds,
      receipts: {
        missingRequiredEvidenceKinds: evidence?.missingRequiredEvidenceKinds ?? [],
        missingToolEvidenceKinds: evidence?.missingToolEvidenceKinds ?? [],
        failedEvidenceKinds: evidence?.failedEvidenceKinds ?? [],
      },
    },
    candidateReadiness: { readyForAssessment: blockedBy.length === 0, blockedBy },
  };
}

function verifiedNoMatches(context: CurrentDecisionContext | undefined) {
  if (!context) return {};
  const { canonicalState: state, stepId } = context;
  const verifiedNoMatches = state.steps[stepId]?.targetIds.flatMap(targetId => {
    const proof = state.targets[targetId]?.noMatch;
    return proof ? [{ targetId, deliver: "inline" as const, resultIds: proof.results.map(item => item.resultId) }] : [];
  });
  return verifiedNoMatches?.length ? { verifiedNoMatches } : {};
}

export const CURRENT_DECISION_VIEW_INSTRUCTION = "Compare currentGap and actual receipts with the user requirements. Read unreadResultRefs with read_result(resultId) before synthesis; metadata and drafts are not Result content. Receipts establish operations, not answer coverage. Only Assessment closes assessmentGaps. For repairInProgressGapIds, execute the current admitted completionBoundary rather than repeating plan revision or doing downstream work. Reuse sufficient evidence; acquire only missing facts. Reuse matching registration receipts. For unregistered files select the intended versions with register_artifacts. Registration does not establish business correctness. When submit_step_candidate supports deliveries, select registered artifactRefs only for unresolved file targets. Runtime inherits the existing bindings. Conversation targets require the requested result in output, not a file-target mapping or registration summary. Use fileWork to address missing files, registrations or selections within current permissions. File presence alone is not delivery intent. Tools remain within the Run grant. Historical/unbound diagnostics are audit evidence, not current blockers or proof that a current file is faulty.";

export function projectCurrentDecisionView(view: CurrentDecisionView): CurrentDecisionViewProjection {
  const boundPaths = new Set(view.workProducts.deliveryTargets.map(binding => binding.path));
  const issuePaths = new Set(view.workProducts.issues.filter(issue => issue.applicability === "current").map(issue => issue.path));
  const priority = (object: CurrentDecisionView["workProducts"]["objects"][number]) =>
    boundPaths.has(object.path) || object.deliveryRelevant ? 4 : issuePaths.has(object.path) ? 3
      : object.checks.length > 0 ? 2 : object.role !== "unknown" ? 1 : 0;
  const currentObjects = view.workProducts.objects.filter((object) => object.presence === "present")
    .sort((a, b) => priority(b) - priority(a));
  const currentIssues = view.workProducts.issues.filter((issue) => issue.applicability === "current");
  const diagnostics = view.workProducts.diagnostics.filter((diagnostic) => diagnostic.applicability !== "historical");
  const objects = currentObjects.slice(0, 12);
  const issues = currentIssues.slice(0, 6);
  const displayedDiagnostics = diagnostics.slice(0, 6);
  return {
    schema: "agentloop.currentDecisionViewProjection/v1",
    identity: view.identity,
    contract: view.contract,
    ...(view.evidence === undefined ? {} : { evidence: {
      requiredEvidenceKinds: view.evidence.requiredEvidenceKinds,
      ...(view.evidence.sourceEvidence === undefined ? {} : { sourceEvidence: view.evidence.sourceEvidence }),
      satisfiedEvidenceKinds: view.evidence.satisfiedEvidenceKinds,
      caveatedEvidenceKinds: view.evidence.caveatedEvidenceKinds,
      failedEvidenceKinds: view.evidence.failedEvidenceKinds,
      missingRequiredEvidenceKinds: view.evidence.missingRequiredEvidenceKinds,
      pendingCandidateEvidenceKinds: view.evidence.pendingCandidateEvidenceKinds,
      missingToolEvidenceKinds: view.evidence.missingToolEvidenceKinds,
      workProduct: view.evidence.workProduct,
      instruction: view.evidence.instruction,
      ...(view.evidence.evidenceDecision === undefined ? {} : { evidenceDecision: projectEvidenceDecisionForPrompt(view.evidence.evidenceDecision) }),
      ...(view.evidence.pendingComputation === undefined ? {} : { pendingComputation: view.evidence.pendingComputation }),
      evidenceProducingToolNames: view.evidence.evidenceProducingToolNames,
      ...(view.evidence.requiredWorkflowAction === undefined ? {} : { requiredWorkflowAction: view.evidence.requiredWorkflowAction }),
    } }),
    workProducts: {
      currentObjects: objects,
      deletedObjects: view.workProducts.objects.filter(object => object.presence === "deleted"),
      currentIssues: issues,
      diagnostics: displayedDiagnostics,
      deliveryTargets: view.workProducts.deliveryTargets,
      counts: { objects: currentObjects.length, issues: currentIssues.length, diagnostics: diagnostics.length,
        rejectedDeclarations: view.workProducts.rejectedDeclarationCount },
      omitted: { objects: currentObjects.length - objects.length, issues: currentIssues.length - issues.length,
        diagnostics: diagnostics.length - displayedDiagnostics.length },
      ...(view.workProducts.fullStateRef === undefined ? {} : { fullStateRef: view.workProducts.fullStateRef }),
    },
    currentGap: { ...view.currentGap, assessmentGaps: view.currentGap.assessmentGaps.map(
      ({ suggestedAction, repairScopeStepIds, repairStepIds, ...facts }) => facts) },
    candidateReadiness: view.candidateReadiness,
    instruction: CURRENT_DECISION_VIEW_INSTRUCTION,
  };
}

function currentObjects(facts: CurrentDecisionWorkProductFacts): CurrentDecisionView["workProducts"]["objects"] {
  const roles = new Map(facts.semantics.roles.map((role) => [role.path, role]));
  return facts.observations.objects.map((object) => {
    const version = object.versions.find((candidate) => candidate.id === object.currentVersionId);
    const observation = facts.observations.observations.find((candidate) => candidate.id === version?.observationIds.at(-1));
    return {
      path: object.path,
      presence: object.presence,
      ...(facts.observations.observations.some(item => item.path === object.path && item.artifactRef) ? {
        registeredArtifactRefs: [...new Set(facts.observations.observations.filter(item => item.path === object.path && item.artifactRef).map(item => item.artifactRef!))],
      } : {}),
      ...(object.currentVersionId === undefined ? {} : { currentVersionId: object.currentVersionId }),
      ...(version?.bytes === undefined ? {} : { bytes: version.bytes }),
      ...(version?.sha256 === undefined ? {} : { sha256: version.sha256 }),
      ...(observation === undefined ? {} : { observedBy: observation.source.toolCallId }),
      role: roles.get(object.path)?.role ?? "unknown",
      checks: object.checks.filter(check => check.binding !== "historical").map((check) => ({ id: check.id, status: check.status, binding: check.binding })),
    };
  }).sort((left, right) => left.path.localeCompare(right.path, "en"));
}

export function deliveryTargetView(
  facts: CurrentDecisionWorkProductFacts | undefined,
  canonicalState?: CanonicalRunState,
  stepId?: string,
): CurrentDecisionView["workProducts"]["deliveryTargets"] {
  if (facts === undefined) return [];
  const bindings = facts.semantics.deliveryTargets ?? [];
  const admitted = facts.admittedDeliveryTargets ?? (stepId === undefined ? [] : (canonicalState?.steps[stepId]?.targetIds ?? [])
    .flatMap((targetId) => {
      const target = canonicalState?.targets[targetId];
      return !target || deliverySurface(target) !== "workspace_artifact" ? [] : [{
        targetId: target.targetId,
        deliveryTargetId: target.targetId,
        purpose: target.purpose,
        kind: target.kind,
        ...(target.format === undefined ? {} : { format: target.format }),
      }];
    }));
  return admitted.flatMap((target) => {
    const members = bindings.filter((binding) => binding.targetId === target.targetId);
    return (members.length > 0 ? members : [undefined]).map((binding) => {
      const object = binding && facts.observations.objects.find(item => item.path === binding.path);
      const version = object?.presence === "present" && object.currentVersionId === binding?.versionId
        ? object.versions.find(item => item.id === binding?.versionId) : undefined;
      const registration = version && facts.observations.observations.findLast(item => version.observationIds.includes(item.id)
        && item.source.toolName === "register_artifacts" && item.operationStatus === "succeeded"
        && item.artifactRef && item.sha256 === binding?.sha256 && item.bytes === binding?.bytes);
      return {
        targetId: target.targetId, deliveryTargetId: target.deliveryTargetId ?? target.targetId,
        purpose: target.purpose, kind: target.kind,
        ...(target.format === undefined ? {} : { format: target.format }),
        path: binding?.path ?? "", versionId: binding?.versionId ?? "", bytes: binding?.bytes ?? 0,
        sha256: binding?.sha256 ?? "", observedByToolCallId: binding?.observedByToolCallId ?? "",
        ...(registration?.artifactRef ? { registeredArtifactRef: registration.artifactRef } : {}),
      };
    });
  });
}

function evidenceBasis(evidence: RuntimeStepEvidenceState | undefined): unknown {
  if (evidence === undefined) return undefined;
  return {
    required: evidence.requiredEvidenceKinds,
    satisfied: evidence.satisfiedEvidenceKinds,
    caveated: evidence.caveatedEvidenceKinds,
    failed: evidence.failedEvidenceKinds,
    missing: evidence.missingRequiredEvidenceKinds,
    missingTool: evidence.missingToolEvidenceKinds,
    pendingComputation: evidence.pendingComputation,
    workProduct: evidence.workProduct,
  };
}

/**
 * Reduce committed operations to their semantic outcome. Deliberately omit the
 * call id and retain unique normalized facts: retrying the exact same result
 * is not a decision-basis transition, while a new observed result is.
 */
function decisionToolFacts(evidence: readonly AgentLoopToolEvidence[] | undefined): readonly Record<string, unknown>[] {
  if (evidence === undefined) return [];
  const facts = evidence.flatMap(item => { const fact = observationFact(item); return fact ? [fact] : []; });
  const unique = new Map(facts.map((fact) => [JSON.stringify(fact), fact]));
  return [...unique.entries()]
    .sort(([left], [right]) => left.localeCompare(right, "en"))
    .map(([, fact]) => fact);
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
