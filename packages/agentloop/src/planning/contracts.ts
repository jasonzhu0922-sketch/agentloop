import type { RequiredCapabilityReference } from "./capability-references.ts";
export type { RequiredCapabilityReference } from "./capability-references.ts";
import type { PrivateSkill } from "../skills/skill-service.ts";
import type { RuntimeDeliveryCandidate, RuntimeEventSink, UploadedSourceSummary } from "../runtime/contracts.ts";
import type { SourceNeed } from "../runtime/dynamic-prompt.ts";
import type { ConversationTaskIntent } from "../runtime/task-intent.ts";
import type { RuntimeResultBinding, RuntimeResultCard, RuntimeResultRecord, RuntimeResultRef } from "../runtime/runtime-result.ts";
import type { RuntimeTool, ToolCapability, ToolSourceDescriptor } from "../tools/tool-registry.ts";
import type { AssessmentEvidenceBundles } from "./runtime-evidence-bundle.ts";
import type { CanonicalRunState, CanonicalRunStateRef } from "../runtime/canonical-run-state.ts";
import type { CurrentTurnMemoryCommitState, InteractionMemoryProjection, MemoryIntentCandidate, MemoryProjection } from "../runtime/memory-plugin.ts";

export type PlanStatus = "pending" | "admitted" | "running" | "completed" | "failed";
export type PlanStepStatus = "pending" | "running" | "completed" | "failed";
export type PlanStepKind = "leaf" | "milestone";
export type RefinementState =
  | "not_refinable"
  | "pending_facts"
  | "ready_to_refine"
  | "refining"
  | "refined";
export type OutcomePlanShape =
  | "single_leaf"
  | "fact_then_produce"
  | "multi_deliverable"
  | "pipeline"
  | "recovery_patch";
export type SkillRole = "primary_builder" | "source_provider" | "support" | "qa";
export type OutcomeLeafRole = "fact_acquisition" | "produce" | "deliver" | "repair";
import type { EvidenceKind } from "./evidence-kinds.ts";
export { EVIDENCE_KINDS, type EvidenceKind } from "./evidence-kinds.ts";
export type CaveatPolicy =
  | "none"
  | "mark_unverified_facts"
  | "strict_fail_on_missing_source";
export type SourceKind =
  | "api"
  | "database"
  | "dataset"
  | "document"
  | "repository"
  | "rubric"
  | "uploaded_source"
  | "visible_directory"
  | "workspace_file"
  | "web"
  | "runtime_result"
  | "conversation_workset"
  | "generated_artifact";
export type CapabilitySideEffect =
  | "none"
  | "workspace_read"
  | "workspace_write"
  | "external_read"
  | "external_write";
export type CapabilityRisk = "low" | "medium" | "high";

export interface SelectedSkillRole {
  readonly skillId: string;
  readonly role: SkillRole;
  readonly reason: string;
}

export interface EvidenceContract {
  readonly requiredKinds: readonly EvidenceKind[];
  readonly caveatPolicy: CaveatPolicy;
}

/**
 * A concrete artifact obligation for one Plan leaf.  It deliberately names a
 * target, not a producer: a leaf may adopt a compatible, provenance-bearing
 * artifact from an earlier step instead of recreating it.
 */
export interface ArtifactTarget {
  readonly id: string;
  /** Canonical user-delivery family this concrete artifact instance fulfills. */
  readonly deliveryTargetId?: string;
  /** Server-frozen user-visible purpose; a Planner binding cannot rewrite it. */
  readonly purpose?: string;
  readonly kind?: string;
  readonly format?: string;
  readonly terminalRequired: boolean;
}

export interface PlanningCapability {
  readonly artifactVerification?: readonly import("../acceptance/verification-capabilities.ts").ArtifactVerificationCapability[];
  readonly id: string;
  readonly category?: string;
  readonly label?: string;
  readonly description?: string;
  readonly sourceIds?: readonly string[];
  readonly produces: readonly EvidenceKind[];
  readonly sourceKinds: readonly SourceKind[];
  readonly sideEffect: CapabilitySideEffect;
  readonly risk: CapabilityRisk;
  readonly constraints?: readonly string[];
}

export interface StepExecutionBinding {
  readonly executionContexts?: readonly import("./execution-context.ts").HostExecutionContext[];
  readonly evaluationContract?: import("./evaluation-contract.ts").GoalEvaluationContract;
  readonly schema: "agentloop.stepExecutionBinding/v1";
  /** Consumes the original file selected by the canonical turn. No permission or replacement path. */
  readonly fileInputIds?: readonly string[];
  /** Explicit committed Results selected for this leaf and validated by Runtime. */
  readonly inputResultRefs?: readonly RuntimeResultRef[];
  readonly requiredCapabilities: readonly string[];
  readonly resolvedToolNames: readonly string[];
  readonly evidenceProducers: readonly StepEvidenceProducerBinding[];
  readonly sourceKinds: readonly SourceKind[];
  readonly sideEffect: CapabilitySideEffect;
  readonly evidenceKinds: readonly EvidenceKind[];
  /** Canonical user-deliverable identities owned by this Step. */
  readonly targetIds: readonly string[];
  /** Structured work-product targets assessed by this leaf. */
  readonly artifactTargets?: readonly ArtifactTarget[];
  /** Registered ToolSource identifiers, such as an MCP provider key. */
  readonly requiredToolSourceIds?: readonly string[];
  /** Concrete uploaded source identifiers authorized for this step. */
  readonly requiredUploadedSourceIds?: readonly string[];
  /** Concrete visible-directory identifiers authorized for this step. */
  readonly requiredVisibleDirectoryIds?: readonly string[];
}

/** A distinct version prevents old hosts from treating an unselected method as an empty fixed binding. */
export type RuntimeStepExecutionBinding = StepExecutionBinding | (Omit<StepExecutionBinding, "schema" | "sideEffect"> & {
  readonly schema: "agentloop.stepExecutionBinding/v2";
  readonly methodSelection: { readonly kind: "at_dispatch"; readonly intentId: string; readonly intentRevision: number };
  readonly sideEffect: "unknown";
});

export interface StepEvidenceProducerBinding {
  readonly evidenceKind: EvidenceKind;
  readonly capabilityId: string;
  readonly resolvedToolNames: readonly string[];
  /** A command-backed provider must publish the declaring Skill's authenticated workflow receipt. */
  readonly skillId?: string;
  readonly executorId?: string;
  readonly actionId?: string;
}

export interface TaskSpec {
  /** An unadmitted choice from this invocation. Recheck against the Planner's actual candidates. */
  readonly proposedMethods?: import("./method-selection.ts").MethodSelection;
  /** An exhausted first decision cannot restart selection through the Planner. */
  readonly stoppedMethods?: import("./method-selection.ts").StoppedMethods;
  /** Host-owned request for on-demand graph planning, not a new user goal. */
  readonly planningPurpose?: "work_transition" | "revision" | "replan";
  /** Derived from the persisted current Round; a work transition cannot change its completion scope. */
  readonly workTransitionScope?: RoundScope;
  /** Exact committed input identities available for selection; not an input grant. */
  readonly availableResults?: readonly import("../runtime/runtime-result.ts").RuntimeResultCard[];
  readonly planAdmissionPolicy?: import("./progressive-plan.ts").PlanAdmissionPolicy;
  /** Runtime checkpoint for interrupted planning, reused only for an identical decision basis. */
  readonly planningCheckpoint?: import("./planning-checkpoint.ts").PlanningCheckpoint;
  /** Host-authoritative scoped bindings/advice; never model-authored or appended to objective. */
  readonly executionContexts?: readonly import("./execution-context.ts").HostExecutionContext[];
  readonly runId: string;
  /** The single Run-owned state read by Planner and every downstream phase. */
  readonly canonicalState: CanonicalRunState;
  readonly userAuthority?: import("../runtime/user-authority.ts").RuntimeUserAuthorityContext;
  readonly availableSkills: readonly PrivateSkill[];
  /** Runtime-resolved explicitly required Skill IDs, not a grant or a catalog hint.
   * Absent when the source resolution predates capability-reference recording. */
  readonly explicitlyRequiredSkillIds?: readonly string[];
  /** Candidate roles for Planner review. Only the admitted Step binds Skills. */
  readonly selectedSkillRoles?: readonly SelectedSkillRole[];
  /**
   * Skills bound by accepted completed steps in this conversation. They are
   * candidates for the Planner's multi-turn continuation decision, never a
   * mandate to reuse an unrelated prior capability.
   */
  readonly continuationSkillIds?: readonly string[];
  readonly availableToolNames: readonly string[];
  readonly availableTools?: readonly PlanningToolSummary[];
  readonly availableCapabilities?: readonly PlanningCapability[];
  readonly workspaceFacts?: PlanningWorkspaceFacts;
  readonly visibleDirectories?: readonly PlanningVisibleDirectory[];
  readonly sources?: readonly UploadedSourceSummary[];
  /**
   * Use the deterministic direct-answer Plan, retaining Run-authorized Tools.
   * Any required evidence acquisition uses outcome planning so its providers
   * are selected and bound before execution, independently of delivery mode.
   */
  readonly responseOnly?: boolean;
  /**
   * Persisted cross-turn semantic state for follow-up execution requests. This
   * is built from canonical Run facts, not model prose or UI transcript text.
   */
  readonly conversationWorkingSet?: ConversationWorkingSet;
  /**
   * Host-owned planning facts and advisory knowledge. These are read-only
   * Planner inputs; they do not register callbacks, admit a Plan or claim completion.
   */
  readonly planningExtensionContexts?: readonly PlanningExtensionContext[];
  /**
   * A bounded, authorization-preserving catalog used only after Admission
   * proves that the first proposal lacks a producer for required evidence.
   * These entries are not part of the first-round relevance recommendation.
   */
  /** Planner-only projection compiled by an optional Local Agent Memory plugin. */
  readonly memoryProjection?: MemoryProjection;
  /** Server-owned Results handed from the immediately completed Round. */
  readonly roundResultBindings?: readonly RuntimeResultBinding[];
  /** Verified receipts indexed by the Result whose consumer may reuse them. */
  readonly reusableResultEvidence?: readonly {
    readonly result: RuntimeResultRef;
    readonly evidenceKinds: readonly EvidenceKind[];
    readonly toolSourceIds: readonly string[];
    readonly uploadedSourceId?: string;
  }[];
  /** Server-owned summary of the immediately completed Round. It is context, not completion authority. */
  readonly priorRoundResult?: RoundResultCard;
  /** Canonical delivery targets this Round is allowed to own. */
  readonly targetScopeIds?: readonly string[];
}

export interface RoundResultCard {
  readonly schema: "agentloop.roundResultCard/v1";
  readonly roundNumber: number;
  readonly planId: string;
  readonly planVersion: number;
  readonly outputSummary: string;
  readonly decision: {
    readonly kind: "next_round";
    readonly openGapIds: readonly string[];
    readonly openTargetIds: readonly string[];
  };
  readonly resultRefs: readonly RuntimeResultRef[];
}


export type ConversationTurnMode = "reply" | "execute" | "clarify";
export type ConversationTurnRelation = keyof typeof import("../runtime/resolver-control.ts").turnRelations;

export type SelectedFileInput = (
  | ({ readonly kind: "prior_artifact" } & ConversationArtifactReference)
  | { readonly kind: "workspace_file"; readonly path: string; readonly sha256: string; readonly bytes: number }
) & { readonly editTargets?: readonly string[] };

/**
 * The model's single semantic decision about how this turn obtains facts.
 * `bound_visible_sources` is deliberately distinct from generic source
 * grounding: it means the model selected Runtime-issued visible-directory
 * candidates as the primary task input.
 */
export type ConversationEvidenceStrategy =
  | "none"
  | "lookup_lite"
  | "source_grounded"
  | "strict_user_source"
  | "bound_visible_sources";

/**
 * A source selection is meaningful only over opaque Runtime candidates. A
 * visible-directory grant is permission to inspect, not an implicit input.
 */
export interface ConversationSourceBinding {
  readonly mode: "none" | "primary_data";
  readonly visibleDirectoryIds: readonly string[];
}


/** A user-requested semantic requirement, kept separate from the execution Plan. */
export interface StructuredUserRequirement {
  readonly id: string;
  readonly kind: "scope" | "constraint" | "acceptance";
  readonly statement: string;
  /** Inferred items inform planning but cannot create a blocking user obligation. */
  readonly basis: "explicit" | "inferred";
}

export interface UploadOperation {
  readonly kind: "all_text" | "all_tables" | "aggregate" | "grouped_aggregate";
  readonly quote: string;
}

/** One accepted use of a concrete source. References are never read grants. */
export type TurnInput = (
  | { readonly kind: "result"; readonly result: RuntimeResultRef; readonly payloadSha256?: string }
  | SelectedFileInput
  | { readonly kind: "upload"; readonly id: string; readonly sha256?: string; readonly scopes?: readonly UploadOperation[]; readonly editTargets?: readonly string[] }
  | { readonly kind: "visible_directory"; readonly id: string; readonly editTargets?: readonly string[] }
) & { readonly quote?: string };

export interface ConversationTurnResolution {
  readonly schema: "agentloop.conversationTurnResolution/v3";
  readonly mode: ConversationTurnMode;
  readonly relation: ConversationTurnRelation;
  readonly targetRunId?: string;
  readonly inputs: readonly TurnInput[];
  readonly effectiveGoal: string;
  /** Optional only for persisted legacy resolutions; new resolver outputs include this field. */
  readonly requirements?: readonly StructuredUserRequirement[];
  /**
   * The resolver's structured interpretation of the user goal.  This is
   * semantic input to Task Understanding, not a permission grant; Runtime
   * still validates references and Admission still validates capabilities.
   */
  readonly taskIntent: ConversationTaskIntent;
  /** Current decision's descriptive input selection, made once by Resolver. */
  readonly catalogNeeds?: import("../runtime/catalog-needs.ts").CatalogNeeds;
  readonly evidenceStrategy: ConversationEvidenceStrategy;
  /** Runtime-derived invariant of evidenceStrategy; the model never chooses it independently. */
  readonly evidenceDemand: SourceNeed;
  readonly userConstraints: readonly string[];
  /** An explicit empty list lets Plan select methods. Named requirements remain binding even when unavailable. */
  readonly memoryAction: "none" | "commit";
  /** Model proposals only; the Local Memory plugin validates and commits them. */
  readonly memoryIntents: readonly MemoryIntentCandidate[];
  readonly temporalRoles?: readonly import("../runtime/runtime-clock.ts").TemporalRole[];
  /** Derived time bounds are not explicit user constraints. */
  readonly temporalScope?: import("../runtime/runtime-clock.ts").ResolvedTemporalScope;
  /** Exact authorized time requirements awaiting domain evidence; never means unfiltered. */
  readonly pendingTemporalRequirements?: readonly import("../runtime/runtime-clock.ts").PendingTemporalRequirement[];
  /** Local semantic decisions kept open when their proposal needs later evidence or repair. */
  readonly decisionObligations?: readonly DeferredDecisionObligation[];
  /** Latest-user scope amendments; absent in legacy history. Never inferred from a format. */
  readonly scopeChanges?: readonly (
    | { readonly dimension: "temporal"; readonly removedRoles?: readonly string[]; readonly sourceQuote?: string }
    | { readonly dimension: "subject" | "definition" | "refresh"; readonly sourceQuote: string }
  )[];
  /** Runtime-authored lineage, separate from the quote and calculated interval. */
  readonly temporalScopeInheritance?: { readonly resultId: string; readonly producerRunId: string; readonly sourceRunId: string; readonly viaRunIds: readonly string[] };
  /** Recurring user condition, independent of any continuous date range. */
  readonly recurringTime?: import("../runtime/runtime-clock.ts").RecurringTimeCondition;
  /** Explicit execution requirements, independent of catalog availability.
   * [] means no resource was explicitly required; absent preserves legacy resolution. */
  readonly requiredCapabilityReferences?: readonly RequiredCapabilityReference[];
  readonly source: "model" | "model_guarded" | "deterministic";
}

/** Generic, source-bound decision state. It records a proposal and diagnostics without treating it as adopted. */
export interface DeferredDecisionObligation {
  readonly kind: string;
  readonly status: "pending";
  readonly sourceQuote: string;
  readonly proposal: unknown;
  readonly diagnostics: readonly import("./plan-diagnostics.ts").PlanDiagnostic[];
  readonly resolutionBoundary: string;
}

export interface ConversationArtifactReference {
  readonly sha256?: string;
  readonly runId: string;
  readonly path: string;
  readonly directoryVersion?: string;
}

export interface ConversationArtifactDirectory extends ConversationArtifactReference {
  readonly directoryVersion: string;
  readonly fileCount: number;
}

export interface PlanningExtensionContext {
  /** Advisory host knowledge is also relevant to independent method selection. */
  readonly advisory?: true;
  readonly schema: "agentloop.planningExtensionContext/v1";
  readonly extensionName: string;
  readonly kind: string;
  readonly content: unknown;
}

export interface PlanningWorkspaceFacts {
  readonly schema: "planning.workspaceFacts/v1";
  readonly kind: "conversation_workspace" | "workspace_root";
  readonly rootLabel: string;
  readonly state: "empty" | "has_entries" | "unavailable";
  readonly entryCount?: number;
  readonly sampleEntries?: readonly string[];
  readonly visibleDirectoryCount: number;
  readonly sourceCount?: number;
  readonly guidance: string;
}

export interface ConversationWorkingSet {
  readonly directoryCounts?: Readonly<Record<string, number>>;
  readonly artifactCounts?: Readonly<Record<string, number>>;
  readonly artifactDirectories?: readonly ConversationArtifactDirectory[];
  /** Search-derived current file locators. Not published Results, evidence or grants. */
  readonly workspaceSourceCandidates?: readonly {
    readonly fileCandidateId?: string;
    readonly path: string;
    readonly sha256?: string;
    readonly contentCoverage: "complete" | "partial" | "metadata_only";
  }[];
  /** Optional stable alias ordering for incrementally discovered historical goals; never authority. */
  readonly goalCandidateRunIds?: readonly string[];
  readonly schema: "conversation.workset/v1";
  readonly conversationId: string;
  readonly runCount: number;
  /** Original user requests survive even when a Run never produced a Plan. */
  readonly priorRuns?: readonly {
    /** Absolute position in the conversation index, independent of paging aliases. */
    readonly position?: number;
    /** Producer proof for the entire published Result membership, never a read grant. */
    readonly resultCatalogVersion?: string;
    /** Derived from an interrupted first resolution. Missing history is not proof. */
    readonly unresolvedRequest?: true;
    readonly runId: string;
    readonly input: string;
    readonly status: "running" | "completed" | "failed" | "cancelled";
  }[];
  readonly activeGoal?: ConversationActiveGoal;
  readonly planCursors: readonly ConversationPlanCursor[];
  /** Canonical turn intents persisted by prior Runs, keyed by their owning Run. */
  readonly resolvedIntents?: readonly ConversationResolvedIntent[];
  /** Historical choices are scoped evidence, never authority for a new Run. */
  readonly userDecisions?: readonly {
    readonly runId: string;
    readonly requestId: string;
    readonly eventSeq: number;
    readonly priorGoal: string;
    readonly question: string;
    readonly selectedOptions?: readonly { readonly id: string; readonly label: string; readonly identityRefs?: readonly string[] }[];
    readonly confirmed?: boolean;
    readonly requiresConfirmation: true;
  }[];
  /** Process and capability lineage for completed steps; never result content. */
  readonly completedStepContexts?: readonly ConversationStepContext[];
  /**
   * Active formal Runtime Results. A completed Run contributes its Run Result;
   * a Run without a published Run Result contributes its already-published
   * Step Results. Cards are bounded views of the same Result identity.
   */
  readonly resultCards?: readonly RuntimeResultCard[];
  readonly reusableArtifacts: readonly ConversationReusableArtifact[];
  readonly failedBoundaries: readonly ConversationFailedBoundary[];
  /** Append-only semantic links; historical terminal records remain immutable. */
  readonly outcomeRelations?: readonly ConversationOutcomeRelation[];
  readonly recommendedCapabilities: ConversationRecommendedCapabilities;
  readonly evidenceLedger?: ConversationEvidenceLedger;
  readonly resumeSuggestion?: string;
}

export interface ConversationResolvedIntent {
  readonly runId: string;
  readonly resolution: ConversationTurnResolution;
  /** Derived from the initial formal event, only for Results lacking production metadata. */
  readonly initialTemporalInterpretation?: Pick<ConversationTurnResolution, "temporalScope" | "recurringTime" | "pendingTemporalRequirements" | "temporalRoles">;
}

export interface ConversationOutcomeRelation {
  readonly runId: string;
  readonly targetRunId: string;
  readonly relation: "correct_prior" | "refine_prior" | "challenge_prior";
  readonly state: "disputed" | "superseded";
}

export interface ConversationEvidenceLedger {
  readonly schema: "conversation.evidenceLedger/v1";
  readonly sourceSummaries: readonly ConversationSourceSummary[];
}

export interface ConversationSourceSummary {
  readonly runId: string;
  readonly planId: string;
  readonly stepId: string;
  readonly schema: "agentloop.sourceSummaryCandidate/v1";
  readonly coveredTopics: readonly string[];
  readonly facts: readonly ConversationSourceFact[];
  readonly missingOrUnverified: readonly string[];
  readonly recommendedNextStep?: string;
}

export interface ConversationSourceFact {
  readonly claim: string;
  readonly sourceRefs: readonly ConversationSourceReference[];
  readonly confidence?: string;
}

export interface ConversationSourceReference {
  readonly sourceRefId?: string;
  readonly url?: string;
  readonly published?: string;
  readonly accessed?: string;
}

export interface ConversationActiveGoal {
  readonly runId: string;
  readonly planId?: string;
  readonly goal: string;
  readonly status: PlanStatus | "failed" | "cancelled";
  readonly unfinished: boolean;
  readonly reasonCode?: string;
}

export interface ConversationPlanCursor {
  readonly runId: string;
  readonly planId: string;
  /** Immutable user-authored Run input; older serialized fixtures may omit it. */
  readonly input?: string;
  readonly goal: string;
  readonly status: PlanStatus;
  readonly selectedSkillIds: readonly string[];
  readonly steps: readonly ConversationPlanStepCursor[];
}

export interface ConversationPlanStepCursor {
  readonly id: string;
  readonly kind?: PlanStepKind;
  readonly position: number;
  readonly status: PlanStepStatus;
  readonly objective: string;
  readonly dependencies: readonly string[];
  readonly skillIds: readonly string[];
  readonly requiredCapabilities: readonly string[];
  readonly executionBinding: RuntimeStepExecutionBinding;
  readonly error?: string;
}

export interface ConversationStepContext {
  readonly runId: string;
  readonly planId: string;
  readonly stepId: string;
  readonly role?: OutcomeLeafRole;
  readonly objective: string;
  /**
   * Canonical bindings of the completed step.  A follow-up may still need the
   * same Skill even though this step is no longer unfinished.
   */
  readonly skillIds: readonly string[];
  readonly requiredCapabilities: readonly string[];
}

export interface ConversationReusableArtifact {
  readonly deliveryRole?: "final" | "process";
  /** Historical facts for this exact version. Neither grants access nor accepts a new target. */
  readonly registered?: boolean;
  readonly checkFailed?: true;
  readonly verification?: { readonly file: "verified" | "unverified"; readonly result: "accepted" | "unverified" };
  readonly targetIds?: readonly string[];
  readonly sha256?: string;
  readonly runId: string;
  readonly path: string;
  readonly name: string;
  readonly bytes: number;
  readonly mimeType: string;
  readonly sourceTool: string;
  readonly sourceToolCallId?: string;
  readonly sourcePlanStepId?: string;
  readonly sourceSkillIds?: readonly string[];
  readonly sourceCapabilities?: readonly string[];
  readonly reusable: boolean;
}

export interface ConversationFailedBoundary {
  readonly runId: string;
  readonly planId?: string;
  readonly stepId?: string;
  readonly code?: string;
  readonly message?: string;
  readonly reasonCode?: string;
  readonly category: "provider" | "planning" | "assessment" | "tool" | "runtime" | "cancelled" | "unknown";
}

export interface ConversationRecommendedCapabilities {
  readonly skillIds: readonly string[];
  readonly capabilityIds: readonly string[];
}

export interface PlanningVisibleDirectory {
  readonly id: string;
  readonly name: string;
  readonly path: string;
}

export interface PlanningToolSummary {
  /** Registered prerequisite only. Activation and grant are checked again at use. */
  readonly requiresSkillActivation?: RuntimeTool["requiresSkillActivation"];
  readonly providesTemporalDefinition?: RuntimeTool["providesTemporalDefinition"];
  readonly scopeRole?: RuntimeTool["scopeRole"];
  readonly requiredInputs?: readonly string[];
  readonly capabilities?: readonly ToolCapability[];
  readonly createsArtifactsFromContent?: boolean;
  readonly artifactVerification?: readonly import("../acceptance/verification-capabilities.ts").ArtifactVerificationCapability[];
  readonly name: string;
  readonly description: string;
  readonly effect?: "read" | "write";
  readonly dangerous?: boolean;
  readonly source?: ToolSourceDescriptor;
}

export interface SourceConstraint {
  readonly requiredToolSourceIds?: readonly string[];
  readonly requiredUploadedSourceIds?: readonly string[];
  readonly requiredVisibleDirectoryIds?: readonly string[];
}

/** A condition's authority, bound to the existing canonical intent/targets. */
export interface CriterionBasis {
  readonly kind: "user_requirement" | "necessary_condition" | "execution_method";
  readonly intentId: string;
  readonly targetIds: readonly string[];
  /** Runtime-bound canonical effective goal; never authored by the model. */
  readonly requirement: string;
  readonly rationale: string;
}

export interface SuccessCriterion {
  /** Registered deterministic checks for this criterion; never prose aliases. */
  readonly checks?: readonly string[];
  /** Runtime-bound pre-delivery verification obligation, separate from semantic request matching. */
  readonly checksRequired?: boolean;
  readonly id: string;
  /** Canonical delivery target whose acceptance this criterion controls. */
  readonly targetId?: string;
  readonly description: string;
  readonly source: "task" | "planner";
  readonly basis?: CriterionBasis;
  /**
   * Selects the assessment method, not a required source channel.
   * The v2 compiler marks result properties model_judged and receipt checks deterministic.
   */
  readonly verification?: "deterministic" | "model_judged" | "decision_context";
  /** A non-blocking criterion is retained as an honest completion caveat. */
  readonly blocking?: boolean;
}

export interface PlanStepProposal {
  readonly executionContexts?: readonly import("./execution-context.ts").HostExecutionContext[];
  readonly id: string;
  /** Consumes the original file selected by the canonical turn. No permission or replacement path. */
  readonly fileInputIds?: readonly string[];
  /** Select existing Results; this declaration cannot create read authority. */
  readonly inputResultRefs?: readonly RuntimeResultRef[];
  readonly kind?: PlanStepKind;
  readonly parentId?: string;
  /** Local business purpose. Owned delivery obligations come from the admitted targetIds. */
  readonly objective: string;
  readonly dependencies: readonly string[];
  readonly role?: OutcomeLeafRole;
  readonly refinementState?: RefinementState;
  readonly skillIds: readonly string[];
  readonly requiredCapabilities: readonly string[];
  readonly sourceConstraint?: SourceConstraint;
  /** Bindings to server-owned requested targets. Model output may only name these IDs. */
  readonly targetIds?: readonly string[];
  readonly evidenceContract?: EvidenceContract;
  readonly successCriteria: readonly SuccessCriterion[];
}

export interface PlanProposal {
  /** Proposal context. Admission binds ExecutionPlan.goal from the current canonical intent. */
  readonly goal: string;
  /** Optional for legacy full proposals; reference-based changes require it. */
  readonly basePlanVersion?: number;
  readonly temporalScopeRevision?: {
    readonly expectedVersion: number;
    readonly scope: Readonly<Record<string, unknown>>;
    readonly reason: string;
    readonly evidenceRefs: readonly string[];
  };
  readonly schema?: "agentloop.outcomePlan/v2";
  readonly shape?: OutcomePlanShape;
  /** Full remaining-work replanning mode; Runtime binds it at the work-transition boundary. */
  readonly replan?: boolean;
  readonly selectedSkillRoles?: readonly SelectedSkillRole[];
  readonly selectedSkillIds: readonly string[];
  readonly steps: readonly PlanStepProposal[];
  /** References to persisted immutable Steps, never model-authored copies. */
  readonly retainedStepIds?: readonly string[];
  /** Explicit current-Round boundary; omission means the full requested target scope. */
  readonly roundScope?: RoundScope;
}

export interface LegacyRoundScope {
  readonly kind: "delivery" | "prerequisite";
  readonly targetIds: readonly string[];
  readonly purpose: string;
  readonly completionBoundary: string;
  readonly continuation: string;
}

/** v2 separates support from delivery ownership; v1 remains unchanged. */
export interface ExplorationRoundScope {
  readonly schema: "agentloop.roundScope/v2";
  readonly kind: "exploration";
  readonly supportsTargetIds: readonly string[];
  readonly purpose: string;
  readonly completionBoundary: string;
  readonly continuation: string;
  readonly stopCondition: string;
}
export type RoundScope = LegacyRoundScope | ExplorationRoundScope;

export interface PlanStep extends PlanStepProposal {
  readonly kind: PlanStepKind;
  readonly position: number;
  readonly status: PlanStepStatus;
  readonly refinementState: RefinementState;
  readonly requiredCapabilities: readonly string[];
  readonly executionBinding: RuntimeStepExecutionBinding;
  readonly output?: string;
  readonly evidence?: StepEvidence;
  readonly error?: string;
  readonly startedAt?: number;
  readonly finishedAt?: number;
  readonly retiredAt?: number;
  readonly retirementReason?: string;
}

export interface ExecutionPlan {
  readonly id: string;
  readonly runId: string;
  readonly version: number;
  readonly goal: string;
  readonly selectedSkillIds: readonly string[];
  /** Identity of the Run-owned state that admitted this Plan. */
  readonly canonicalStateRef: CanonicalRunStateRef;
  /** Explicit, persisted Runtime Result inputs selected for this Plan. */
  readonly resultBindings?: readonly RuntimeResultBinding[];
  readonly roundScope?: RoundScope;
  readonly admission?: import("./progressive-plan.ts").PlanAdmissionMetadata;
  readonly status: PlanStatus;
  readonly steps: readonly PlanStep[];
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ToolEvidence {
  readonly toolReceipt?: import("../runtime/tool-output-protocol.ts").ToolReceipt;
  readonly runtimeObservation?: import("../runtime/observation-identity.ts").RuntimeObservation;
  readonly invokedToolName?: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly resultRef?: RuntimeResultRef;
  readonly invocationStatus?: "completed" | "failed" | "rejected";
  readonly operationStatus?: "succeeded" | "failed" | "unknown";
  readonly exitCode?: number | null;
  readonly isError: boolean;
  readonly failurePhase?: "prepare" | "execute" | "operation" | "runtime";
  readonly result: string;
  /** Runtime-authenticated result facts, persisted with the Step evidence. */
  readonly admittedEvidenceKinds?: readonly string[];
  /** Runtime execution-failure identity retained across context and Plan recovery. */
  readonly executionFailure?: {
    readonly schema: "agentloop.executionFailure/v1";
    readonly operationFingerprint: string;
    readonly failureFamilyFingerprint: string;
    readonly failureClass: import("../runtime/execution-failure-guard.ts").ExecutionFailureClass;
    readonly gapId?: string;
    readonly state: import("../runtime/execution-failure-guard.ts").ExecutionCircuitState;
    readonly decision: import("../runtime/execution-failure-guard.ts").ExecutionGuardDecision;
    readonly materialProgress: boolean;
  };
}

export interface StepEvidence {
  readonly reviewSnapshot?: import("../runtime/step-lifecycle.ts").StepReviewSnapshot;
  readonly candidateOutput: string;
  readonly boundResultInputs?: import("../runtime/bound-result-preparation.ts").BoundResultPreparation;
  readonly boundResultEvidence?: import("../runtime/bound-result-preparation.ts").BoundResultPreparation;
  /** Formal Runtime publication created only after this candidate is assessed. */
  readonly publishedResult?: RuntimeResultRecord;
  readonly deliveryCandidate?: RuntimeDeliveryCandidate;
  readonly toolCalls: readonly ToolEvidence[];
  readonly modelSteps: number;
  readonly completionCaveat?: CompletionCaveat;
}

export interface CompletionCaveat {
  readonly reason: "deferred_validation" | "process_caveat" | "repair_limit" | "evidence_boundary" | "unverified_decision_binding" | "unverified_quality";
  readonly feedback: string;
}

export interface CriterionAssessment {
  readonly reason?: "missing_evidence" | "stale_evidence" | "verifier_unavailable" | "verifier_execution_failed" | "observed_violation" | "contradictory_evidence";
  readonly criterionId: string;
  /** Copied from the admitted criterion; the assessor cannot invent target ownership. */
  readonly targetId?: string;
  readonly satisfied: boolean;
  /** `unverified` is distinct from a demonstrated contradiction. */
  readonly status?: "satisfied" | "unverified" | "conflict";
  /** Admitted blocking, except that unsupported user obligations remain advisory. */
  readonly blocking?: boolean;
  readonly rationale: string;
  readonly evidenceRefs: readonly string[];
  /** An unsupported addition to the user request, retained as an advisory observation. */
  readonly contractIssue?: string;
}

export interface DecisionBindingAssessment {
  readonly decisionId: string;
  readonly status: "satisfied" | "unverified" | "conflict";
  readonly blocking: boolean;
  readonly rationale: string;
  readonly evidenceRefs: readonly string[];
}

export interface SkillAssessment {
  readonly skillId: string;
  /** Original model reference when a unique bound Skill name was resolved to skillId. */
  readonly submittedSkillReference?: string;
  readonly status?: "followed" | "skipped_unavailable" | "process_caveat" | "not_followed" | "not_assessed";
  readonly followed: boolean;
  readonly rationale: string;
  readonly evidenceRefs: readonly string[];
}

/** A neutral dependency map for independently checkable claims in the
 * completion candidate. The assessor owns interpretation; Runtime validates
 * only supplied identities, scope references, and current artifact versions. */
export interface ClaimDependencyAssessment {
  readonly claimId: string;
  readonly claim: string;
  readonly material: boolean;
  readonly status: "supported" | "unverified" | "conflict";
  readonly evidenceRefs: readonly string[];
  readonly scope: {
    readonly description: string;
    readonly evidenceRefs: readonly string[];
  };
  readonly versions: readonly {
    readonly path: string;
    readonly versionId: string;
    readonly artifactRef?: string;
    readonly identityKind?: "workspace_current" | "registered_snapshot";
  }[];
}

export type SuggestedRepairShape = "repair_leaf" | "revise_plan" | "ask_user" | "fail";

/** An assessor observation and its proposed explanation are not the same fact. */
export interface EvidenceConcern {
  readonly observation: string;
  readonly evidenceRefs: readonly string[];
  readonly hypothesis: string;
  readonly affectedEvidenceRefs: readonly string[];
}

export interface EvidenceConcernResolution {
  readonly gapId: string;
  readonly concernIndex: number;
  readonly status: "resolved" | "unresolved";
  readonly rationale: string;
  readonly evidenceRefs: readonly string[];
}

export interface FailedBoundary {
  readonly stepId: string;
  readonly missingEvidenceKinds: readonly string[];
  readonly violatedSkillRequirements: readonly string[];
  readonly reusableEvidenceRefs: readonly string[];
  readonly suggestedRepairShape: SuggestedRepairShape;
  /** What must change before another candidate can address this gap. Recovery
   * still owns path selection; this observation neither grants nor stops work. */
  readonly repairPrerequisite?: "existing_evidence" | "new_observation" | "external_change";
  readonly evidenceConcerns?: readonly EvidenceConcern[];
  /** Exact unmet result conditions and explanations, not receipt labels. */
  readonly unmetCriteria?: readonly {
    readonly reason?: CriterionAssessment["reason"];
    readonly criterionId: string;
    readonly targetId?: string;
    readonly status: "unverified" | "conflict";
    readonly rationale: string;
    readonly evidenceRefs: readonly string[];
    readonly contractIssue?: string;
  }[];
}

export type AssessmentProfileId =
  | "deterministic"
  | "evidence_gate"
  | "lookup_lite"
  | "source_grounded"
  | "result_judged"
  | "risk_sensitive";

export type AssessmentMethod = "rule" | "model";

export interface SkillComplianceAssessment {
  /** Advisory Action references for inspection only. They cannot authorize publication. */
  readonly reviewActionIds?: readonly string[];
  /** Runtime-bound delivery snapshot, never supplied by the model. */
  readonly reviewBinding?: {
    readonly snapshot: import("../runtime/step-lifecycle.ts").StepReviewSnapshot;
    readonly candidateDigest: string;
  };
  readonly evaluationContractDigest?: string;
  /** Runtime digest tying the published candidate and delivery identities to this Assessment. */
  readonly publicationIdentityDigest?: string;
  readonly id: string;
  readonly planId: string;
  readonly stepId: string;
  readonly attempt: number;
  readonly assessmentProfile?: AssessmentProfileId;
  readonly assessmentMethod?: AssessmentMethod;
  /** Distinguishes a selected automatic policy from evidence based Assessment. */
  readonly approvalPolicy?: "auto_approve" | "execution" | "assessed";
  readonly approved: boolean;
  readonly criteria: readonly CriterionAssessment[];
  /** Server-owned HIL commitments evaluated alongside, not after, Assessment. */
  readonly decisionBindings?: readonly DecisionBindingAssessment[];
  readonly skills: readonly SkillAssessment[];
  /** Present on new model assessments; omitted only for legacy persisted or
   * externally injected assessments. */
  readonly claimDependencies?: readonly ClaimDependencyAssessment[];
  /** Runtime-resolved identities, independent of request-local aliases/encoding. */
  readonly boundResultAssessment?: { readonly schema: "agentloop.boundResultAssessment/v1"; readonly execution: import("../runtime/bound-result-preparation.ts").BoundResultPreparation; readonly evidence: import("../runtime/bound-result-preparation.ts").BoundResultPreparation; readonly candidateDigest: string };
  readonly evidenceReferenceAudit?: import("./assessment-evidence-references.ts").AssessmentEvidenceReferenceAudit;
  readonly concernResolutions?: readonly EvidenceConcernResolution[];
  readonly evidenceDigest: string;
  readonly feedback: string;
  readonly failedBoundary?: FailedBoundary;
  readonly createdAt: number;
}

export interface PlanningDriver {
  /** Optional stable Host identity for resuming technical correction across reopen. */
  readonly identity?: import("../module-api/shared.ts").DecisionIdentity;
  /** Correct an unadmitted candidate. This is initial planning, never Plan revision. */
  repair?(task: TaskSpec, failure: import("./initial-planning.ts").InitialPlanningFailure, signal?: AbortSignal, emit?: RuntimeEventSink, checkAccess?: () => Promise<void>): Promise<PlanProposal>;
  plan(task: TaskSpec, signal?: AbortSignal, emit?: RuntimeEventSink, checkAccess?: () => Promise<void>): Promise<PlanProposal>;
}

export interface StepAssessmentInput {
  /** User-submitted objects and the separately selected historical input. */
  readonly currentUserAttachments?: readonly { readonly id: string; readonly name: string }[];
  readonly priorArtifactInputs?: readonly ({ readonly path: string; readonly sha256: string; readonly content: string; readonly truncated: boolean }
    | { readonly path: string; readonly directoryVersion: string; readonly scope: string; readonly registeredFiles: readonly { readonly path: string; readonly sha256: string; readonly bytes: number }[] })[];
  /** Actual authorized result values and their producer-owned scope; excludes execution history. */
  readonly resultSet?: import("../runtime/result-assessment.ts").AssessmentResultSet;
  /** Runtime-read selected immutable artifact content; a bounded view, never a business pass. */
  readonly resultContents?: readonly { readonly path: string; readonly sha256: string; readonly content: string; readonly truncated: boolean }[];
  readonly reviewSnapshot?: import("../runtime/step-lifecycle.ts").StepReviewSnapshot;
  readonly reviewContents?: readonly {
    readonly path: string; readonly sha256: string; readonly content: string; readonly truncated: boolean;
  }[];
  readonly runId: string;
  readonly planId: string;
  readonly step: PlanStep;
  /** The same Run-owned state used by Planning, Admission, execution, and TerminalCommitter. */
  readonly canonicalState: CanonicalRunState;
  /** Runtime-derived target format for a workspace-artifact Step. */
  readonly expectedArtifactKind?: string;
  /** Exact format resolved from the admitted task semantics. */
  readonly expectedArtifactFormat?: string;
  /** Current leaf's structured artifact obligations, including adopted artifacts. */
  readonly artifactTargets?: readonly ArtifactTarget[];
  readonly skills: readonly PrivateSkill[];
  readonly evidence: StepEvidence;
  readonly modelEvidence?: StepEvidence;
  readonly contextReads?: {
    readonly definitions: readonly import("../runtime/contracts.ts").ModelToolDefinition[];
    readonly execute: (call: import("../runtime/contracts.ts").ModelToolCall, signal?: AbortSignal) => Promise<string>;
    /** Host-owned bindings appended only after successful authorized reads. */
    readonly sources?: readonly import("./assessment-evidence-references.ts").AssessmentReadSource[];
  };
  readonly decisionWorkingSet?: import("../runtime/decision-working-set.ts").DecisionWorkingSet;
  readonly currentDecisionView?: import("../runtime/current-decision-view.ts").CurrentDecisionViewProjection;
  /** Host-only complete, authorized artifact inventory. Prompt directories may be truncated. */
  readonly artifactFacts?: import("../runtime/artifact-reference.ts").AssessmentArtifactFacts;
  readonly verifiedArchives?: readonly { path: string; sha256: string; files: number; uncompressedBytes: number; matchedRegisteredFiles?: number }[];
  /** Server-authored ordered lifecycle for the cited Tool evidence. A later
   * event can establish only later state; it never rewrites an earlier call's
   * prerequisites or outcome. */
  readonly evidenceTimeline?: readonly PersistedEvidenceTimelineEntry[];
  /**
   * Server-authorized profile facts already supplied to this response-only
   * execution turn. Assessment may use them as evidence for the same reply.
   */
  readonly confirmedResponseMemory?: Pick<InteractionMemoryProjection, "memoryRevisionIds" | "retrievalReasons" | "facts">;
  /** Authoritative persistence outcome for a durable-memory request in this turn. */
  readonly currentTurnMemoryCommit?: CurrentTurnMemoryCommitState;
  readonly contextSummary?: string;
  /** Runtime-observed coverage gap; its significance is judged against the user's goal. */
  readonly temporalEvidenceGap?: string;
  readonly assessmentProfile?: AssessmentProfileId;
  /** Server-verified Runtime Result evidence bundles. Tool labels remain advisory. */
  readonly runtimeEvidenceBundles?: AssessmentEvidenceBundles;
  /**
   * Frozen server-authored capability metadata. It can support a reply about
   * its explicit scope, but never attests that a service operation succeeded
   * or that any user business data was read.
   */
  readonly runtimeCapabilitySnapshot?: import("../runtime/capability-snapshot.ts").RuntimeCapabilitySnapshot;
  /** The same descriptive Skill metadata supplied to the response turn; not activated Skills or execution authority. */
  readonly runtimeSkillCatalog?: readonly Pick<PrivateSkill, "id" | "name" | "description">[];
  /** Server-authored availability of the exact requested capability-knowledge scope. */
  readonly runtimeCapabilityInventory?: {
    readonly requestedScope: import("../runtime/capability-snapshot.ts").RuntimeCapabilitySnapshotScope;
    readonly availability: "available" | "not_provided";
  };
  /** The admission-pinned professional guidance snapshot for this Plan. */
  readonly practiceProfiles?: readonly import("../runtime/practice-profiles.ts").PracticeProfileSelection[];
  /** This candidate has an artifact/source-receipt shape mismatch for holistic assessment. */
  readonly holisticSourceContractMismatch?: boolean;
  readonly attempt: number;
  readonly decisionLedger?: readonly import("../runtime/decision-ledger.ts").RuntimeDecisionCommit[];
  readonly userAuthority?: import("../runtime/user-authority.ts").RuntimeUserAuthorityContext;
  /** Step/decision-bound actions whose exact authenticated receipt is required. */
  readonly workflowEvidenceActions?: readonly import("../runtime/tool-progress-policy.ts").RuntimeWorkflowEvidenceAction[];
}

export interface StepAssessor {
  assess(input: StepAssessmentInput, signal?: AbortSignal, emit?: RuntimeEventSink): Promise<SkillComplianceAssessment>;
}

export interface PersistedEvidenceTimelineEntry {
  readonly seq: number;
  readonly createdAt: number;
  readonly type: string;
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly data: Readonly<Record<string, unknown>>;
}

export interface PlanRevisionAssessment {
  readonly approved: boolean;
  readonly feedback: string;
  readonly evidenceRefs: readonly string[];
}
