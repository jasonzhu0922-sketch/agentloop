import type {
  AgentLoopMemoryPlugin,
  MemoryApplicationTarget,
  MemoryApplicability,
  MemoryAuthority,
  MemoryIntentCandidate,
  MemoryProjection,
  MemorySensitivity,
} from "@zhujun/agentloop";

export type MemoryKind = "preference" | "fact" | "experience";
export type MemoryTemporalClass = "stable" | "time_bound" | "ephemeral";
export type PreferenceEffect = "default" | "constraint";
export type ExperienceMaturity = "episode" | "pattern" | "procedure" | "template_candidate";
export type MemoryActivation =
  | { readonly mode: "always" }
  | {
      readonly mode: "task_match";
      readonly taskKinds?: readonly string[];
      readonly domains?: readonly string[];
      readonly artifactKinds?: readonly string[];
      readonly sourceKinds?: readonly string[];
    }
  | { readonly mode: "explicit_only" };

export interface MemorySourceRef {
  /** A recorded interpretation is provenance, never independent execution support. */
  readonly authority?: "model_interpretation";
  readonly type:
    | "user_message"
    | "user_setting"
    | "run"
    | "plan"
    | "assessment"
    | "outcome"
    | "action"
    | "event"
    | "user_feedback";
  readonly conversationId?: string;
  readonly messageId?: string;
  readonly runId?: string;
  readonly sourceHash?: string;
  readonly quotedText?: string;
  readonly sourceId?: string;
  readonly resultId?: string;
  readonly pointer?: string;
}

export interface MemoryScope {
  readonly tenantId: string;
  readonly ownerUserId: string;
}

export interface MemoryRunScope extends MemoryScope {
  readonly runId: string;
  readonly conversationId?: string;
  readonly parentRunId?: string;
}

export interface MemoryItem {
  readonly schema: "agentloop.userMemory/v1";
  readonly id: string;
  readonly tenantId: string;
  readonly ownerUserId: string;
  readonly kind: MemoryKind;
  readonly subtype: string;
  readonly canonicalKey?: string;
  readonly status: "active" | "superseded" | "deleted";
  readonly currentRevisionId: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface MemoryRevision {
  readonly schema: "agentloop.userMemoryRevision/v1";
  readonly id: string;
  readonly memoryId: string;
  readonly revision: number;
  readonly authority: MemoryAuthority;
  readonly sensitivity: Exclude<MemorySensitivity, "secret">;
  readonly temporalClass: MemoryTemporalClass;
  readonly preferenceEffect?: PreferenceEffect;
  readonly experienceMaturity?: ExperienceMaturity;
  readonly activation: MemoryActivation;
  readonly applicationTargets: readonly MemoryApplicationTarget[];
  readonly value: Readonly<Record<string, unknown>>;
  readonly contentMarkdown: string;
  readonly applicability: MemoryApplicability;
  readonly confidence: number;
  readonly validFrom: number;
  readonly expiresAt?: number;
  readonly supersedesRevisionId?: string;
  readonly sourceRefs: readonly MemorySourceRef[];
  readonly changeReason: string;
  readonly createdAt: number;
}

export interface MemoryCandidate {
  readonly schema: "agentloop.userMemoryCandidate/v1";
  readonly id: string;
  readonly tenantId: string;
  readonly ownerUserId: string;
  readonly proposedKind: MemoryKind;
  readonly proposedSubtype: string;
  readonly proposedCanonicalKey?: string;
  readonly proposedValue: Readonly<Record<string, unknown>>;
  readonly proposedContentMarkdown: string;
  readonly persistenceIntent: "explicit" | "future_oriented" | "inferred";
  readonly authority: MemoryAuthority;
  readonly sensitivity: MemorySensitivity;
  readonly proposedPreferenceEffect?: PreferenceEffect;
  readonly proposedExperienceMaturity?: ExperienceMaturity;
  readonly activation: MemoryActivation;
  readonly applicationTargets: readonly MemoryApplicationTarget[];
  readonly sourceRefs: readonly MemorySourceRef[];
  readonly confidence: number;
  readonly reason: string;
  readonly decision: "pending" | "accepted" | "confirmation_required" | "rejected";
  /** Optimistic concurrency guard. null asserts that the key is absent. */
  readonly expectedCurrentRevisionId?: string | null;
  readonly proposedApplicability?: MemoryApplicability;
  readonly validFrom?: number;
  readonly expiresAt?: number;
}

export interface MemoryStore {
  invalidateRun(scope: MemoryScope, runId: string, source: MemorySourceRef, now: number): Promise<void>;
  invalidatedRuns(scope: MemoryScope): Promise<readonly string[]>;
  feedbackCursor(sourceId: string): Promise<{ readonly position: number; readonly eventKey: string } | undefined>;
  advanceFeedbackCursor(sourceId: string, cursor: { readonly position: number; readonly eventKey: string }): Promise<void>;
  recordApplicationReview(scope: MemoryScope, review: MemoryApplicationReview): Promise<void>;
  applicationReviews(scope: MemoryScope, runId: string): Promise<readonly MemoryApplicationReview[]>;
  settlementJobs(scope: MemoryScope, runId: string): Promise<readonly MemorySettlementJob[]>;
  recordSettlementAttempt(job: MemorySettlementJob, attempt: SettlementAttempt): Promise<void>;
  settlementAttempts(scope: MemoryScope, runId: string): Promise<readonly SettlementAttempt[]>;
  replaySettlement(scope: MemoryScope, runId: string, now: number): Promise<void>;
  currentEpoch(scope: MemoryScope): Promise<number>;
  active(scope: MemoryScope): Promise<readonly { readonly item: MemoryItem; readonly revision: MemoryRevision }[]>;
  commit(scope: MemoryScope, candidate: MemoryCandidate, now: number): Promise<{
    readonly item: MemoryItem;
    readonly revision: MemoryRevision;
    readonly memoryEpoch: number;
  }>;
  /** All candidates commit together, or none of their revisions/epochs do. */
  commitBatch(scope: MemoryScope, candidates: readonly MemoryCandidate[], now: number): Promise<readonly {
    readonly item: MemoryItem; readonly revision: MemoryRevision; readonly memoryEpoch: number;
  }[]>;
  recordProjection(scope: MemoryScope, projection: MemoryProjection): Promise<void>;
  projections(scope: MemoryScope, runId: string): Promise<readonly MemoryProjection[]>;
  enqueueSettlement(input: { readonly scope: MemoryScope; readonly runId: string; readonly terminalCommitRef: string; readonly now: number }): Promise<{
    readonly kind: "enqueued" | "duplicate";
    readonly settlementJobId: string;
    readonly enqueuedAt: number;
  }>;
  settlementBatchCandidates(input: { readonly minimum: number; readonly maxAttempts: number; readonly now: number; readonly allowedRunIds?: readonly string[]; readonly allowedSettlementJobIds?: readonly string[] }): Promise<readonly { readonly scope: MemoryScope; readonly count: number; readonly oldestEnqueuedAt: number }[]>;
  claimSettlementBatch(input: { readonly scope: MemoryScope; readonly now: number; readonly maxAttempts: number; readonly limit: number; readonly allowedRunIds?: readonly string[]; readonly allowedSettlementJobIds?: readonly string[] }): Promise<readonly MemorySettlementJob[]>;
  claimSettlement(input: { readonly now: number; readonly maxAttempts: number; readonly allowedRunIds?: readonly string[]; readonly allowedSettlementJobIds?: readonly string[] }): Promise<MemorySettlementJob | undefined>;
  discardSettlement(job: MemorySettlementJob): Promise<void>;
  releaseSettlement(job: MemorySettlementJob): Promise<void>;
  finishSettlement(input: {
    readonly job: MemorySettlementJob;
    readonly now: number;
    readonly maxAttempts: number;
    readonly outcome: "succeeded" | "failed";
    readonly error?: string;
  }): Promise<MemorySettlementJob>;
}

/** A retrospective, evidence-linked semantic assessment. This is never
 * Runtime execution authority, a causal benefit estimate, or new support. */
export interface MemoryApplicationReview {
  readonly schema: "agentloop.memoryApplicationReview/v1";
  readonly id: string;
  readonly runId: string;
  readonly terminalCommitRef: string;
  readonly inputHash: string;
  readonly modelKey: string;
  readonly status: "accepted" | "invalid_output" | "model_unavailable";
  readonly applications: readonly {
    readonly projectionId: string;
    readonly memoryRevisionId: string;
    readonly knowledgeId: string;
    readonly adoption: "adopted" | "not_adopted" | "unknown";
    readonly reason: string;
    readonly effect: "supported" | "contradicted" | "unverified";
    readonly stepOrders: readonly number[];
    readonly evidenceRefs: readonly MemorySourceRef[];
  }[];
  readonly errors: readonly string[];
  readonly createdAt: number;
}

/** Rejected optional knowledge is durable audit data, never recalled content. */
export interface SettlementQuarantinedUnit {
  readonly section: "toolUsage" | "failureLessons" | "reusableKnowledge" | "knowledgeRelations";
  readonly index: number;
  readonly content: Readonly<Record<string, unknown>>;
  readonly errors: readonly { readonly path: string; readonly code: string }[];
}

export interface SettlementAttempt {
  readonly stage: "grouping" | "selection" | "extraction" | "fusion" | "settlement";
  readonly schema: string;
  readonly modelKey: string;
  readonly inputHash: string;
  readonly outputHash?: string;
  readonly acceptedOutputHash?: string;
  readonly quarantinedUnits?: readonly SettlementQuarantinedUnit[];
  readonly candidateRevisionIds: readonly string[];
  readonly status: "accepted" | "invalid_output" | "model_unavailable" | "failed";
  readonly errors: readonly { readonly path: string; readonly code: string }[];
  readonly elapsedMs: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  /** Validated grouping checkpoint; never an execution or knowledge claim. */
  readonly partitionInputHash?: string;
  readonly partition?: readonly { readonly caseIds: readonly string[]; readonly rationale: string }[];
  /** Relevance checkpoint over compact historical indexes, not new support. */
  readonly selectionInputHash?: string;
  readonly selection?: readonly { readonly id: string; readonly relevance: number }[];
  /** Validated learning only, never model input, private reasoning or tool bodies.
   * Revalidated against the exact input before a publication/review retry. */
  readonly learning?: Readonly<Record<string, unknown>>;
  readonly learningInputHash?: string;
  /** Validated relation-only comparison over a fixed independent extraction. */
  readonly comparison?: Readonly<Record<string, unknown>>;
}

export type MemorySettlementJobStatus = "queued" | "processing" | "succeeded" | "failed" | "dead_letter";

export interface MemorySettlementJob {
  readonly tenantId: string;
  readonly ownerUserId: string;
  readonly runId: string;
  readonly terminalCommitRef: string;
  readonly settlementJobId: string;
  readonly status: MemorySettlementJobStatus;
  readonly attempts: number;
  readonly lastError?: string;
  readonly nextAttemptAt: number;
  readonly enqueuedAt: number;
}

/**
 * The normalized shape used when a canonical Run is distilled into durable
 * experience. It intentionally mirrors the useful parts of Codex rollout
 * memory: outcome, key steps, reusable knowledge, failure corrections,
 * preference signals, and auditable references are separate fields.
 */
export type ExperienceSettlementPhase = "episode" | "procedure";
export type ExperienceSettlementOutcome = "verified_success" | "failure" | "mixed";

export interface ExperiencePreferenceSignal {
  readonly signal: string;
  readonly kind: "explicit_preference" | "correction" | "constraint";
  readonly sourceRefs: readonly MemorySourceRef[];
}

export interface ExperienceKeyStep {
  readonly order: number;
  readonly objective: string;
  readonly role?: string;
  /** Tools/Skills observed or recommended for this step; suggestions only. */
  readonly toolNames?: readonly string[];
  readonly skillIds?: readonly string[];
  readonly capabilityIds?: readonly string[];
  readonly requiredEvidenceKinds: readonly string[];
  readonly producedEvidenceKinds: readonly string[];
  readonly successCriteria?: readonly string[];
  readonly cautions?: readonly string[];
  readonly conditions?: readonly string[];
  readonly verification?: string;
}

export interface ExperienceToolUsage {
  readonly toolName: string;
  readonly purpose?: string;
  readonly stepOrders: readonly number[];
  readonly sourceRefs: readonly MemorySourceRef[];
}

export interface ExperienceReusableKnowledge {
  readonly standalone?: true;
  readonly kind?: "method" | "scoped_rule" | "decision_rule";
  readonly decisionPolicy?: {
    readonly action: "stop" | "retry" | "change_path";
    readonly alternatives: readonly string[];
    readonly resumeWhen: readonly string[];
  };
  readonly recheckRules?: readonly string[];
  /** Exact resource/version selectors, independent of the parent task family. */
  readonly resourceContext?: readonly { readonly key: string; readonly value: string }[];
  /** A bounded parameterized command, request, query or other operation shape. */
  readonly operation?: string;
  readonly rule: string;
  readonly conditions: readonly string[];
  readonly exclusions: readonly string[];
  /** Structured fields required before this rule may become long-term knowledge. */
  readonly trigger?: string;
  readonly decision?: string;
  readonly rationale?: string;
  readonly action?: string;
  readonly expectedEvidence?: readonly string[];
  readonly sourceRefs: readonly MemorySourceRef[];
}

export interface ExperienceFailureLesson {
  readonly lesson: string;
  readonly doDifferently?: string;
  readonly trigger?: string;
  readonly symptom?: string;
  readonly rootCause?: string;
  readonly causeStatus?: "confirmed" | "inferred" | "unknown";
  readonly nextAction?: string;
  readonly verification?: string;
  readonly applicability?: readonly string[];
  readonly exclusions?: readonly string[];
  readonly sourceRefs: readonly MemorySourceRef[];
}

export interface ExperienceLearningValue {
  readonly status: "actionable" | "insufficient" | "unknown";
  readonly novelty: "new" | "reinforcement" | "none";
  readonly transferability: "task_family" | "run_specific" | "unknown";
  readonly actionChange?: string;
  readonly verification?: string;
}

export interface ExperienceSettlementPattern {
  readonly schema: "agentloop.experienceSettlement/v1";
  readonly phase: ExperienceSettlementPhase;
  readonly outcome: ExperienceSettlementOutcome;
  readonly outcomeReason: string;
  /** Codex-style Task Group fields; populated only after semantic settlement when available. */
  readonly title?: string;
  readonly goalSummary?: string;
  readonly keywords?: readonly string[];
  readonly retrievalQueries?: readonly string[];
  readonly reuseRule?: string;
  readonly recheckRules?: readonly string[];
  readonly reuse?: {
    readonly parameters: readonly { readonly name: string; readonly description: string }[];
    readonly verifiedScope: readonly string[];
    readonly unverifiedScope: readonly string[];
  };
  readonly conflicts?: readonly string[];
  readonly generalizationWarnings?: readonly string[];
  readonly applicability: {
    readonly taskFingerprint: Readonly<Record<string, unknown>>;
    readonly conditions: readonly string[];
    readonly exclusions: readonly string[];
  };
  readonly preferenceSignals: readonly ExperiencePreferenceSignal[];
  /** The generalized, ordered path that was repeatedly verified. */
  readonly classicPath: readonly ExperienceKeyStep[];
  readonly keySteps: readonly ExperienceKeyStep[];
  readonly toolUsage: readonly ExperienceToolUsage[];
  readonly cautions: readonly string[];
  readonly reusableKnowledge: readonly ExperienceReusableKnowledge[];
  readonly failureLessons: readonly ExperienceFailureLesson[];
  readonly learningValue?: ExperienceLearningValue;
  readonly verification: {
    readonly terminalCommitted: boolean;
    readonly assessmentApproved: boolean;
    readonly artifactVerified?: boolean;
    readonly laterCorrected: boolean;
    readonly laterDisputed: boolean;
    readonly evidenceCoverage?: number;
  };
  readonly references: readonly MemorySourceRef[];
}

export interface MemorySettlementEvidence {
  readonly scope: MemoryRunScope;
  readonly runId: string;
  readonly terminalCommitRef: string;
  readonly terminalStatus: "completed" | "failed" | "cancelled";
  readonly taskFingerprint: Readonly<Record<string, unknown>>;
  readonly strategy?: string;
  /** Bounded request, distinct from the Agent's interpreted goal or answer. */
  readonly taskRequest?: Readonly<{ text: string; authority: "user_request"; complete: boolean }>;
  readonly observations?: readonly Readonly<{
    id: string;
    kind: "action" | "assessment" | "recovery" | "delivery" | "decision" | "feedback";
    stepOrder?: number;
    /** Canonical reader-resolved links, not inferred from matching step numbers. */
    relatedObservationIds?: readonly string[];
    toolName?: string;
    status: string;
    summary: string;
    sourceRefs: readonly MemorySourceRef[];
    details?: Readonly<Record<string, unknown>>;
  }>[];
  /** Canonical references, not quoted conclusions. Inherited results never
   * count as a new independent execution merely because the Run ID changed. */
  readonly dependencies?: readonly Readonly<{
    kind: "prior_result" | "memory";
    id: string;
    sourceRunId?: string;
    sourceRefs: readonly MemorySourceRef[];
  }>[];
  readonly coverage?: Readonly<{ totalObservations: number; retainedObservations: number; omittedObservations: number }>;
  readonly evidenceGaps?: readonly string[];
  readonly planSkeleton?: readonly Readonly<Record<string, unknown>>[];
  /** Optional structured facts supplied by a canonical local reader. */
  readonly keySteps?: readonly ExperienceKeyStep[];
  readonly toolUsage?: readonly ExperienceToolUsage[];
  readonly cautions?: readonly string[];
  readonly keyDecisions?: readonly string[];
  readonly successfulRecoveries?: readonly string[];
  readonly failureLessons?: readonly string[];
  readonly failureRemediations?: readonly Readonly<{
    readonly lesson: string;
    readonly doDifferently: string;
    readonly trigger?: string;
    readonly symptom?: string;
    readonly rootCause?: string;
    readonly causeStatus?: "confirmed" | "inferred" | "unknown";
    readonly nextAction?: string;
    readonly verification?: string;
    readonly applicability?: readonly string[];
    readonly exclusions?: readonly string[];
  }>[];
  readonly reusableKnowledge?: readonly Readonly<{
    readonly rule: string;
    readonly conditions?: readonly string[];
    readonly exclusions?: readonly string[];
    readonly trigger?: string;
    readonly decision?: string;
    readonly rationale?: string;
    readonly action?: string;
    readonly expectedEvidence?: readonly string[];
  }>[];
  readonly preferenceSignals?: readonly ExperiencePreferenceSignal[];
  readonly quality: {
    readonly terminalCommitted: boolean;
    readonly assessmentApproved: boolean;
    readonly artifactVerified?: boolean;
    readonly userFeedback?: "positive" | "negative";
    readonly laterCorrected: boolean;
    readonly laterDisputed: boolean;
    readonly evidenceCoverage?: number;
  };
  readonly efficiency?: {
    readonly durationMs: number;
    readonly modelCalls: number;
    readonly toolCalls: number;
    readonly retryCount: number;
  };
  readonly environment?: {
    readonly modelKey?: string;
    readonly skillIds?: readonly string[];
    readonly capabilityIds?: readonly string[];
    readonly runtimeProfile?: string;
  };
  readonly sourceRefs: readonly MemorySourceRef[];
  readonly occurredAt: number;
}

export interface MemorySettlementReader {
  read(input: {
    readonly tenantId: string;
    readonly ownerUserId: string;
    readonly runId: string;
    readonly terminalCommitRef: string;
  }): Promise<MemorySettlementEvidence | undefined>;
}

export interface TaskGroupSearchInput {
  readonly taskFingerprint?: Readonly<Record<string, unknown>>;
  readonly query?: readonly string[];
  readonly limit?: number;
}

export interface TaskGroupSearchResult {
  readonly item: MemoryItem;
  readonly revision: MemoryRevision;
  readonly score: number;
  readonly matchedTerms: readonly string[];
}

/**
 * Local-only semantic compaction boundary. Implementations must route to a
 * device-local model; the Memory package never knows how that model is hosted.
 */
export interface MemorySettlementModel {
  readonly modelKey: string;
  /** Provider-owned completion deadline; use the settlement default when absent. */
  readonly completeTimeoutMs?: number;
  complete(input: {
    readonly runId: string;
    readonly systemPrompt: string;
    readonly input: Readonly<Record<string, unknown>>;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly content: string;
    readonly usage?: { readonly inputTokens?: number; readonly outputTokens?: number };
  }>;
}

export interface MemoryPolicyDecision {
  readonly kind: "accept" | "confirmation_required" | "reject";
  readonly reason: string;
}

export interface MemoryPluginOptions {
  /** Optional method-candidate ranking only. Saved response/human-loop facts
   * and preferences are read locally without this model. No remote fallback. */
  readonly recallModel?: MemorySettlementModel;
  readonly resolveRunScope: (runId: string) => Promise<MemoryRunScope | undefined>;
  /** A durable local store in production; InMemoryMemoryStore is test-only. */
  readonly store: MemoryStore;
  readonly now?: () => number;
  readonly projectionTtlMs?: number;
  readonly resolveExplicitCandidate?: (input: {
    readonly scope: MemoryRunScope;
    readonly messageId: string;
    readonly userText: string;
    readonly candidateId: string;
    readonly memoryIntents?: readonly MemoryIntentCandidate[];
  }) => MemoryCandidate | undefined;
}

export interface UserInteractionProfile {
  readonly revision: number;
  readonly preferredAddress?: string;
  readonly language?: string;
  readonly tone?: Readonly<Record<string, unknown>>;
  readonly verbosity?: string;
  readonly formatting?: Readonly<Record<string, unknown>>;
}

export type { AgentLoopMemoryPlugin, MemoryApplicationTarget, MemoryApplicability, MemoryProjection, MemoryAuthority, MemorySensitivity };
