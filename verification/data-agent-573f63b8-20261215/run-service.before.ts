import { observeDecisionInputs } from "./decision-input-observation.ts";
import { encodeSelectedContext } from "./selected-context-encoding.ts";
import { assembleStageContext } from "./stage-context-assembly.ts";
import { committedDecisionRecords } from "./committed-decision-records.ts";
import { deriveJsonReadSelections } from "./json-read-state.ts";
import { deliveryTargetSelectionIds } from "./delivery-target-selection.ts";
import { planningCheckpointFromEvents } from "../planning/planning-checkpoint.ts";
import { InitialPlanning } from "../planning/initial-planning.ts";
import { appendDynamicPromptSection, renderPromptBlocks } from "./prompt-sections.ts";
import { bindNativeContextSources, contextValueSource } from "./context-presentation.ts";
import { recoverySkillLoads } from "./skill-activation.ts";
import { readPlanDiagnostics, planDiagnostic, applyPlanFieldEdits, type PlanDiagnostic } from "../planning/plan-diagnostics.ts";
import { PLANNING_INPUT_TOOL, requirePlanningInput } from "../planning/planning-input.ts";
import { adoptInitialTemporalScope, proposeTemporalScopeRevision, temporalReassessmentStepIds } from "./canonical-run-state.ts";
import { assertPromptLayout, withPromptLayout } from "./prompt-configuration.ts";
import { INTERNAL_INFORMATION_POLICY } from "./internal-information-policy.ts";
import { publicDeliveryText } from "./internal-runtime-markup.ts";
import { estimateModelInputTokens } from "./model-input-budget.ts";
import { observationHash } from "./observation-identity.ts";
import { resolverRepairMessages, RESOLVER_CORRECTION_TOOL, resolverCheckpointFromEvents, type ResolverCheckpoint } from "./resolver-repair.ts";
import { assessmentArtifactFacts } from "./artifact-reference.ts";
import { AssessmentCheckpoints, ASSESSMENT_INCOMPLETE, type AssessmentCheckpoint, type IncompleteAssessment } from "./assessment-checkpoint.ts";
import { ArtifactRegistrationService } from "./artifact-registration.ts";
import { createArtifactRegistrationTool } from "../tools/artifact-registration-tool.ts";
import { FileRuntimeArchiveStore, type RuntimeArchiveStore } from "../storage/runtime-record-maintenance.ts";
import { selectRecoveryResultInputs } from "./recovery-result-selection.ts";
import { uploadedSourceObservation } from "./source-evidence.ts";
import { executionStallBoundary } from "./step-lifecycle.ts";
import { prepareBoundResults, withBoundResultContext, boundResultsAvailable, recordBoundResultWindow } from "./bound-result-preparation.ts";
import { selectRecoveryWorkProducts, refreshRecoveryWorkProducts, recoveryWorkProductPaths } from "./recovery-work-products.ts";
import { DELIVERY_BINDING_CAPABILITY } from "../tools/delivery-binding-tool.ts";
import { DurableRunEventSubscriptions } from "./durable-run-event-subscription.ts";
import { RedisRunEventJournal } from "./redis-run-event-journal.ts";
import { readRunEvents } from "../storage/run-event-store.ts";
import { createHash, randomUUID } from "node:crypto";
import { isMemoryApplicability, MEMORY_APPLICABILITY_SCHEMA } from "./memory-plugin.ts";
import { RunInputRepository, type RunInputMessage } from "./run-input-repository.ts";
import { decideRunInput } from "./run-input-decision.ts";
import { EVIDENCE_KINDS as importedEvidenceKinds } from "../planning/contracts.ts";
import { setTimeout as waitForInputOwner } from "node:timers/promises";
import { promises as fs } from "node:fs";
import { basename, isAbsolute, resolve } from "node:path";
import { ComputerExecutor } from "../computer/computer-executor.ts";
import { runtimeExecutorOptions, type RuntimeExecutorConfiguration } from "../computer/runtime-executor.ts";
import type { ComputerDriver } from "../computer/computer-driver.ts";
import { ArtifactAcceptanceService } from "../acceptance/artifact-acceptance.ts";
import { assertCurrentArtifactBytes } from "../planning/evaluation-contract.ts";
import type { ArtifactAcceptanceProvider } from "../acceptance/artifact-acceptance-provider.ts";
import { admitPlan, bindRequiredSkillCompanions, reusableSourceEvidenceKindsForTurn } from "../planning/admission.ts";
import { assertPlanningExecution, createRunPlanningState, type ProgressivePlanningOptions } from "../planning/progressive-plan.ts";
import { AutoApprovedStepAssessor, enforceAdmittedAssessment, ModelStepAssessor, ProfiledRuleStepAssessor } from "../planning/assessor.ts";
import { AssessmentEvidenceBundleVerifier } from "../planning/runtime-evidence-bundle.ts";
import { parseRequiredCapabilityReferences, resolveCapabilityRequirements, unavailableCapabilityOutput } from "../planning/capability-requirements.ts";
import type {
  AssessmentProfileId,
  ConversationStepContext,
  ConversationFailedBoundary,
  ConversationReusableArtifact,
  ConversationSourceFact,
  ConversationSourceReference,
  ConversationSourceSummary,
  ConversationTurnRelation,
  ConversationTurnInputMode,
  ConversationTurnResolution,
  ConversationEvidenceStrategy,
  ConversationSourceBinding,
  ConversationWorkingSet,
  ExecutionPlan,
  FailedBoundary,
  PlanningWorkspaceFacts,
  PlanProposal,
  PlanStepProposal,
  Planner,
  PlanRevisionAssessor,
  PlanningToolSummary,
  PlanningExtensionContext,
  SelectedSkillRole,
  RoundResultCard,
  SkillComplianceAssessment,
  StepAssessor,
  StepEvidence,
  SuccessCriterion,
  StructuredUserRequirement,
  TaskSpec,
  ToolEvidence,
} from "../planning/contracts.ts";
import { mergeRuntimeResultBindings, parseRuntimeResult, parseRuntimeResultRef, runtimeResultBindingsForConversationTurn } from "./runtime-result.ts";
import { ContextCompactionStore } from "./context-compaction-store.ts";
import { clarifyUnresolvedConversationHistory, CONVERSATION_RECONSTRUCTION_PROMPT, conversationReconstructionContext } from "./conversation-intent-reconstruction.ts";
import type {
  PlanAdmissionObservation,
  PlanningExtension,
  PlanningExtensionInput,
  PlanningExtensionProposalSource,
  RuntimeOutcomeObservation,
} from "../planning/extensions.ts";
import { ModelPlanner, DEFAULT_MAX_PLANNING_TURNS } from "../planning/planner.ts";
import { PlanRepository } from "../planning/plan-repository.ts";
import { activeLeafSteps, isPlanLeafComplete } from "../planning/plan-utils.ts";
import { DependencyScheduler } from "../planning/scheduler.ts";
import {
  planningCapabilitiesFromTools,
  planningCapabilitiesForSelectedSkills,
  planningCapabilitiesFromSkills,
  requiredToolSourceIdsForConversationTurn,
  stepHasSourceKind,
  stepHasTool,
  stepResolvedToolNames,
  stepUsesTool,
} from "../planning/step-execution-binding.ts";
import { buildSkillReferenceMap } from "../skills/skill-identity.ts";
import { readSkillExecutionManifest } from "../skills/skill-execution-manifest.ts";
import { bindSkillInvocationRoots, pinnedSkillInvocationBindings, directStepToolNames, type SkillInvocationBinding } from "./skill-invocation-policy.ts";
import { createSkillActionTools } from "../tools/skill-action-tools.ts";
import type { PrivateSkill, SkillService } from "../skills/skill-service.ts";
import type { SkillLoadDiagnostic } from "../skills/skill-directory.ts";
import { hasSkillSourceContract } from "../skills/agentloop-metadata.ts";
import { runtimePersistence, type RuntimePersistence, type RuntimePersistenceInput } from "../storage/runtime-records.ts";
import { assembleRuntimeEventPersistence } from "./runtime-event-persistence.ts";
import { RunRepository, type RunRow } from "../storage/repositories/run-repository.ts";
import { SourceRepository, sourceSummary } from "../storage/repositories/source-repository.ts";
import { AppError, forbidden, notFound } from "../shared/errors.ts";
import { artifactFormatFamilyForPath, canonicalArtifactFormatFamily, isConcreteArtifactFormat, semanticArtifactFamily } from "../shared/artifact-format.ts";
import { optionalPositiveInteger, requireRecord, requireString } from "../shared/validation.ts";
import { runAgentLoop, type ToolStepConvergenceContext } from "./agent-loop.ts";
import { sameDomainContextUpdate, validateDomainContextUpdate, type DomainContextMode, type DomainContextProvider, type DomainContextUpdate,
  type DomainContextWriteResult } from "./domain-context.ts";
import { completeWithRequestTelemetry } from "./model-streaming.ts";
import { createCapabilityGrant } from "./capability-grant.ts";
import { buildDynamicSystemPromptRepresentation, buildDynamicSystemPrompt, buildTaskProfile, formatPracticePromptAugmentation, type ArtifactKind, type DynamicPromptProfile, type TaskProfile } from "./dynamic-prompt.ts";
import { resolvePracticeProfileResolution, type PracticeProfileCatalog, type PracticeProfileResolution } from "./practice-profiles.ts";
import { buildStepRuntimeContextSnapshot, buildStepToolProgressPolicy } from "./execution-context-policy.ts";
import { planningMemoryPromptAugmentation } from "./memory-guidance.ts";
import {
  createRuntimeCapabilitySnapshot,
  freezeRuntimeCapabilitySnapshot,
  requestedRuntimeCapabilityScope,
  type RuntimeCapabilitySnapshot,
} from "./capability-snapshot.ts";
import { deriveStepSemanticFrame } from "./step-semantic-frame.ts";
import { observeSourceFamiliesFromToolEvidence } from "./source-family-observation.ts";
import type { StepExecutionStrategy } from "./step-execution-strategy.ts";
import { artifactKindForReference, classifyTaskIntent, explicitArtifactKindsFromIntent, requestedArtifactKindsFromIntent, requestsArtifactBuildFromIntent, requestsPriorArtifactChange, understandTask, type ConversationTaskIntent, type StructuredTaskUnderstanding } from "./task-intent.ts";
import type {
  CapabilityGrant,
  AgentLoopToolEvidence,
  ModelAdapter,
  ModelInvocation,
  ModelMessage,
  ModelRequestLogContext,
  ModelResponse,
  ModelRetryReporter,
  ModelStreamSink,
  ModelToolDefinition,
  RuntimeContextSnapshot,
  RuntimeEvent,
  SkillExecutionRootGrant,
  RuntimePromptAugmentation,
  UploadedSourceSummary,
  VisibleDirectoryGrant,
} from "./contracts.ts";
import { SourceIntakeService } from "./source-intake-service.ts";
import { RuntimeWorkspaceService } from "./runtime-workspace-service.ts";
import {
  assertNoDuplicateTools,
  composeRunTools,
  createCoreTools,
  createSourceTools,
  createVisibleDirectoryTools,
  createSkillLoader,
  DANGEROUS_COMPUTER_TOOL_NAMES,
  SKILL_LOADER_TOOL_NAME,
  skillExecutionCwd,
  ToolRegistry,
  type RuntimeTool,
} from "../tools/index.ts";
import type { ToolExecutionPlugin } from "../tools/tool-execution-plugin.ts";
import { TerminalCommitter } from "./terminal-committer.ts";
import { completedToolEffectState, failedResultEffectState } from "./action-effect.ts";
import { buildRecoveryRevision } from "../planning/recovery-revision.ts";
import { StepResultCommitter } from "./step-result-committer.ts";
import { stepPublicationIdentityDigest } from "./step-publication-identity.ts";
import { RunOutcomeRepository } from "../storage/repositories/outcome-repository.ts";
import { CompletionFailure, partialOutputForFailure } from "./completion-failure.ts";
import { RuntimeActionRepository, type RuntimeActionRecord } from "./runtime-action-repository.ts";
import { RuntimeResultRepository } from "./runtime-result-repository.ts";
import { toolNamesForConversationMode } from "./conversation-tool-policy.ts";
import { createRuntimeResult, type RuntimeResultRef, type RuntimeResultRecord } from "./runtime-result.ts";
import { RunCheckpointRepository, type RunCheckpointRecord } from "./run-checkpoint-repository.ts";
import { RunRoundRepository } from "./run-round-repository.ts";
import { PlanningBudgetRepository } from "./planning-budget-repository.ts";
import { PlanningRecoveryRepository } from "./planning-recovery-repository.ts";
import { HumanLoopRepository, validateHumanLoopResponse, type HumanLoopRequest, type HumanLoopResponse, type HumanLoopRequirement } from "./human-loop.ts";
import {
  ModelPlanRevisionAssessor,
  ModelRecoveryPlanner,
  recoveryContinuationStepIds,
  recoveryRevisionCorrection, recoveryRejectionProgressKey,
  type RecoveryDecisionProposal,
  type RecoveryPlanner,
  type RecoveryPlannerInput,
  type RecoveryRevisionFeedback,
} from "./recovery-planning.ts";
import {
  RecoveryRepository,
  type PlanRevisionAssessmentRecord,
  type RecoveryDecisionRecord,
  type RecoveryEventLogSink,
  type RecoveryUserResponse,
  type RunRecoveryState,
} from "./recovery-repository.ts";
import { committedToolHandoffs } from './tool-result-handoff.ts';
import { reconstructRecoveryTranscript, selectRecoveryExchanges } from "./recovery-transcript.ts";
import { reconstructExecutionFailureGuardState } from "./execution-failure-guard.ts";
import { inlineChartPresentationWarning, validateInlineCharts } from "./inline-chart-contract.ts";
import { parseOutputBudgetState } from "./tool-content-budget.ts";
import { assessDecisionBindings, decisionCommitsFromEvents, type RuntimeDecisionCommit } from "./decision-ledger.ts";
import { acceptedHumanLoopUserTexts, buildUserAuthorityContext, USER_AUTHORITY_INSTRUCTION, USER_DELIVERY_SCOPE_INSTRUCTION, type RuntimeUserAuthorityContext } from "./user-authority.ts";
import {
  requiredSkillWorkflowEvidenceBindings,
  resolveOperationBindings,
  resolveSkillWorkflowEvidenceBindings,
} from "./decision-binding.ts";
import { classifyToolOperationOutcome, toolOperationFailureCode } from "./tool-operation-outcome.ts";
import { RunEventBatchQueue, BATCHED_OBSERVATION_EVENTS, type RunEventBatchOptions } from "./run-event-batch-queue.ts";
import { appendRunEvents } from "../storage/repositories/run-event-sequencer.ts";
import { RunEventHub, type LiveRunProgress, type LiveRunEvent } from "./run-event-hub.ts";
import {
  artifactPathsFromCommandFileChanges,
  artifactPathsMentionedInCommandOutput,
  collectProcessArtifacts,
  previewProcessArtifactContent,
  type ProcessArtifact,
  type ProcessArtifactPreview,
} from "./process-artifacts.ts";
import { RuntimeArtifactQueryService } from "./runtime-artifact-query-service.ts";
import { RuntimeCommandOutputQueryService } from "./runtime-command-output-query-service.ts";
import { RuntimeToolArgumentsQueryService } from "./runtime-tool-arguments-query-service.ts";
import { RuntimeConversationWorkingSetQueryService, type ConversationWorkingSetRun } from "./runtime-conversation-working-set-query-service.ts";
import { RuntimeOutcomeQueryService, type RuntimeOutcomeProjection } from "./runtime-outcome-query-service.ts";
import { RuntimePlanQueryService } from "./runtime-plan-query-service.ts";
import { RuntimeEventQueryService, publicRunEvent, type StoredRunEvent } from "./runtime-event-query-service.ts";
import { RuntimeActionQueryService } from "./runtime-action-query-service.ts";
import { RuntimeHostRunProjectionQueryService, type RuntimeHostRunProjection } from "./runtime-host-run-projection-query-service.ts";
import { ToolArgumentsReferenceStore, type ToolArgumentsContent } from "./tool-arguments-reference-store.ts";
import { executionOperationProfile } from "./operation-profiles.ts";
import {
  amendCanonicalIntent,
  bindCanonicalPlan,
  beginCanonicalRound,
  canonicalRunStateRef,
  acceptedCanonicalDelivery,
  createCanonicalRunState,
  reconcileCanonicalDeliveryTargetBindings,
  recordCanonicalAssessment,
  recordCanonicalExecutionDiagnostic,
  recordCanonicalStepResult,
  reviseCanonicalPlan,
  startCanonicalStep,
  type CanonicalGoalGap,
  canonicalGapRepairAttempts,
  type CanonicalRunState,
  type AssessmentMode,
} from "./canonical-run-state.ts";
import { CanonicalRunStateRepository } from "./canonical-run-state-repository.ts";
import { WorkProductContext } from "./work-product-context.ts";
import { deriveCurrentDecisionView, projectCurrentDecisionView } from "./current-decision-view.ts";
import type { AgentLoopMemoryPlugin, CurrentTurnMemoryCommitState, ExplicitMemoryCommitResult, InteractionMemoryProjection, MemoryIntentCandidate, PlanningMemoryProjection } from "./memory-plugin.ts";
import { TemporalScopeFieldError, effectiveTemporalContext, parseDeferredDecisionObligations, parsePendingTemporalRequirements, assertNoInferredCalendarDates, createRuntimeClock, parseRecurringTimeCondition, parseResolvedTemporalScope, resolveTemporalScope, withRuntimeClock, type RuntimeClock, type ResolvedTemporalScope, type RecurringTimeCondition, type PendingTemporalRequirement, TEMPORAL_SCOPE_SPEC_SCHEMA } from "./runtime-clock.ts";
import { temporalEvidenceGap } from "./temporal-evidence.ts";
import { CONVERSATION_TASK_INTENT_SCHEMA, parseConversationTaskIntent } from "./conversation-task-intent.ts";
import { decideRoundProgress } from "./round-progress.ts";
import {
  createRuntimePerformanceDiagnosticsFromEnvironment,
  currentRuntimePerformanceContext,
  currentRuntimePerformanceDiagnostics,
  runtimePerformanceSpan,
  withRuntimePerformanceContext,
  type RuntimePerformanceDiagnostics,
} from "../diagnostics/runtime-performance.ts";

export type ModelFactory = (onRetry?: ModelRetryReporter, modelKey?: string) => ModelAdapter;

export interface RunToolProvider {
  resolve(input: {
    readonly runId: string;
    readonly actorUserId: string;
    readonly conversationId?: string;
    readonly connectionIds: readonly string[];
  }): Promise<readonly RuntimeTool<unknown>[]>;
}
/** Host-owned, safe capability knowledge. It is metadata, never a Tool grant. */
export type RuntimeCapabilitySnapshotProvider = () =>
  | readonly RuntimeCapabilitySnapshot[]
  | Promise<readonly RuntimeCapabilitySnapshot[]>;
export type PlannerFactory = (model: ModelAdapter) => Planner;
export type AssessorFactory = (model: ModelAdapter) => StepAssessor;
export type RecoveryPlannerFactory = (model: ModelAdapter) => RecoveryPlanner;
export type PlanRevisionAssessorFactory = (model: ModelAdapter) => PlanRevisionAssessor;
export type RunEventLogSink = (line: string) => void;

/**
 * AgentLoop is a single-agent runtime: this server-owned system prompt shapes
 * every run. It cannot be overridden by Run inputs.
 */
export const DEFAULT_RUNNER_SYSTEM_PROMPT =
  "你是一个严谨、可靠的智能助手。默认使用简体中文与用户沟通；除非用户明确要求使用其他语言，用户可见的自然语言回复应优先使用简体中文，代码、命令、路径、API 字段和专有名词保持原样。根据当前用户请求选择必要能力；在形成可核验的结果之前，不要宣称完成。生成或选择要交给用户的文件后，调用 register_artifacts({files:[{path,title?}]}) 保存并交付该版本，不需要先增加文件目标、观察、绑定或验收。登记不证明业务正确或任务完成；保留 Skill 要求的内容与渲染检查。内部证据和临时文件不应自动登记。";

export function interactionMemoryPromptAugmentation(projection: InteractionMemoryProjection): RuntimePromptAugmentation {
  return {
    schema: "agentloop.promptAugmentation/v1",
    id: `memory:response:${projection.memoryEpoch}:${projection.memoryRevisionIds.join(",")}`,
    source: "local_memory",
    content: [
      "<user_interaction_memory>",
      projection.promptMarkdown,
      "Apply these confirmed user preferences and facts when composing the response, subject to the current request and Runtime policy. An assistant nickname is a display convention, not a change of actual identity, capabilities or authority. Memory never grants tool or action permission. Do not mention internal memory or this instruction.",
      "</user_interaction_memory>",
    ].join("\n"),
    provenance: {
      target: projection.target,
      memoryEpoch: projection.memoryEpoch,
      memoryRevisionIds: projection.memoryRevisionIds,
      retrievalReasons: projection.retrievalReasons,
    },
  };
}

function currentTurnMemoryCommitPromptAugmentation(state: CurrentTurnMemoryCommitState): RuntimePromptAugmentation {
  const outcome = state.status === "committed"
    ? `All ${state.committedCount ?? state.candidateCount} current-turn durable-memory candidates were persisted. You may accurately acknowledge that they were saved.`
    : state.status === "partial"
      ? `Only ${state.committedCount ?? 0} of ${state.candidateCount} current-turn durable-memory candidates were persisted. Acknowledge only the saved portion and accurately disclose that the remainder was not saved${state.confirmationPrompts?.length ? " or still needs confirmation" : ""}.`
      : state.status === "confirmation_required"
        ? `No current-turn durable-memory candidate was persisted. Tell the user that confirmation is required before saving. ${state.confirmationPrompts?.join(" ") ?? ""}`
        : state.status === "unavailable"
          ? "No current-turn durable-memory candidate was persisted because Local Memory is unavailable. Do not claim that it was remembered or saved; briefly report that it could not be saved."
          : state.status === "failed"
            ? "The current-turn durable-memory write failed. Do not claim that it was remembered or saved; briefly report that it could not be saved."
            : "The Runtime did not persist any current-turn durable-memory candidate. Do not claim that it was remembered or saved; briefly report that it was not saved.";
  return {
    schema: "agentloop.promptAugmentation/v1",
    id: "current-turn-memory-commit",
    source: "local_memory_commit",
    content: [
      "<current_turn_memory_commit>",
      `status: ${state.status}`,
      outcome,
      "This Runtime-owned status is authoritative for persistence claims in the current response. Do not expose internal field names.",
      "</current_turn_memory_commit>",
    ].join("\n"),
    provenance: {
      status: state.status,
      candidateCount: state.candidateCount,
      ...(state.committedCount === undefined ? {} : { committedCount: state.committedCount }),
    },
  };
}

function currentTurnMemoryCommitState(
  candidateCount: number,
  result: ExplicitMemoryCommitResult,
): CurrentTurnMemoryCommitState {
  if (result.kind === "confirmation_required") {
    return { status: "confirmation_required", candidateCount, confirmationPrompts: [result.prompt] };
  }
  if (result.kind === "not_applicable") return { status: "not_saved", candidateCount };
  const committedCount = result.receipt.committedCount ?? candidateCount;
  const confirmationPrompts = result.pendingConfirmations?.map((item) => item.prompt);
  const partial = committedCount < candidateCount || (confirmationPrompts?.length ?? 0) > 0;
  return {
    status: partial ? "partial" : "committed",
    candidateCount,
    committedCount,
    ...(confirmationPrompts === undefined || confirmationPrompts.length === 0 ? {} : { confirmationPrompts }),
  };
}

export function memorySettlementCommitRef(runId: string, outcome: RuntimeOutcomeProjection): string {
  return outcome.result?.ref.resultId ?? `${runId}:${outcome.committedAt}`;
}

/** Server-wide default model-turn budget per Plan step. */
export const DEFAULT_MAX_STEPS = 32;
/** Hard ceiling for a deployment-configured model-turn budget per Plan step. */
export const MAX_SUPPORTED_STEP_TURNS = 256;
/** Maximum number of goal-level Rounds before the Run is terminally failed. */
export const DEFAULT_MAX_ROUNDS = 8;
export const MAX_SUPPORTED_ROUNDS = 64;

const MAX_UPLOADED_SOURCE_FULL_COVERAGE_CONVERGENCE_CHUNKS = 10;
/** Covers result persistence after a Tool's own declared execution budget. */
const TOOL_ACTION_COMMIT_GRACE_MS = 15_000;
/** One unresolved canonical gap cannot acquire a fresh budget by changing Step ids. */
const MAX_AUTOMATIC_REPAIRS_PER_GAP = 2;
/** Candidate corrections share one durable budget, including parser failures. */
const MAX_RECOVERY_PROPOSALS = 3;

export interface RunRecord {
  /** Candidate content is unapproved and must be displayed as a draft. */
  readonly assessment?: IncompleteAssessment;
  readonly id: string;
  readonly ownerUserId: string;
  readonly conversationId?: string;
  readonly parentRunId?: string;
  readonly depth: number;
  readonly allowDangerousTools: boolean;
  readonly modelKey?: string;
  readonly status: "running" | "completed" | "failed" | "cancelled";
  readonly input: string;
  readonly output?: string;
  readonly errorCode?: string;
  readonly createdAt: number;
  readonly finishedAt?: number;
  readonly sources?: readonly UploadedSourceSummary[];
}

export interface HostRunProjection extends RuntimeHostRunProjection<RunRecord> {}

export interface CommandOutputContent {
  readonly toolCallId: string;
  readonly stream: "stdout" | "stderr";
  readonly content: string;
  readonly path?: string;
  readonly sha256?: string;
  readonly bytes?: number;
  readonly characters?: number;
}

export type { ToolArgumentsContent } from "./tool-arguments-reference-store.ts";

export interface ConversationSummary {
  readonly id: string;
  readonly title: string;
  readonly visibleDirectories: readonly string[];
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly runCount: number;
  readonly lastStatus: RunRecord["status"] | null;
}

export interface ConversationListPage {
  readonly conversations: readonly ConversationSummary[];
  readonly hasMore: boolean;
  readonly nextOffset?: number;
}

export type { StoredRunEvent } from "./runtime-event-query-service.ts";

interface ExecuteOptions {
  readonly allowDangerousTools: boolean;
  readonly conversationId?: string;
  readonly modelKey?: string;
  readonly visibleDirectories: readonly string[];
  readonly sourceIds: readonly string[];
  readonly connectorConnectionIds: readonly string[];
}

interface ContinuationOptions {
  readonly parentRunId: string;
  readonly depth: number;
  readonly checkpointId: string;
}

interface PlanningRecoveryContext {
  readonly schema: "agentloop.planningRecoveryContext/v1";
  readonly progressivePlanning?: ProgressivePlanningOptions;
  readonly executionProtocol?: CanonicalRunState["executionProtocol"];
  readonly conversationEntry: boolean;
  readonly runtimeClock: RuntimeClock;
  readonly conversationHistory?: readonly ModelMessage[];
  readonly conversationWorkingSet?: ConversationWorkingSet;
  readonly sourceIds: readonly string[];
  readonly sourceVersions: readonly { readonly id: string; readonly sha256: string }[];
  readonly connectorConnectionIds: readonly string[];
  readonly allowedToolNames?: readonly string[];
  readonly allowedSkillIds?: readonly string[];
  readonly skillVersions?: readonly { readonly id: string; readonly contentHash: string; readonly packageHash?: string }[];
  readonly roundResultBindings?: readonly import("./runtime-result.ts").RuntimeResultBinding[];
  readonly targetScopeIds?: readonly string[];
  readonly priorRoundResult?: RoundResultCard;
}

export interface RecoveryDetail {
  readonly state?: RunRecoveryState;
  readonly action?: RuntimeActionRecord;
  readonly decisions: readonly RecoveryDecisionRecord[];
  readonly planRevisionAssessments: readonly PlanRevisionAssessmentRecord[];
  readonly userResponses: readonly RecoveryUserResponse[];
}

/** Trusted embedding hook. Write only through this RunService's database;
 * called inside the Run/source transaction, before execution or notifications.
 * Throwing rolls back Run creation. Never perform network or filesystem work here.
 */
export interface RunStartPersistence {
  persist(run: { readonly id: string; readonly ownerUserId: string; readonly conversationId?: string }): Promise<void>;
}

export interface RuntimeToolCapability {
  readonly name: string;
  readonly dangerous: boolean;
  readonly description: string;
  readonly scope: "run" | "step";
  /** Discovery only; current grants and host execution plugins remain authoritative. */
  readonly availability: "registered" | "admitted_artifact_targets";
}

export class RunService {
  private readonly continuations = new Map<string, Set<Promise<unknown>>>();
  private readonly executionIdle = new Map<string, Promise<void>>();
  private readonly database: RuntimePersistence;
  private readonly executionRuntimeId?: string;
  private readonly runs: RunRepository;
  private readonly rounds: RunRoundRepository;
  private readonly planningBudgets: PlanningBudgetRepository;
  private readonly planningRecovery: PlanningRecoveryRepository;
  private readonly skills: SkillService;
  private readonly skillInvocationBindings: readonly SkillInvocationBinding[];
  private readonly allowDirectWorkspaceCommands: boolean;
  private readonly modelFactory: ModelFactory;
  private readonly plannerFactory: PlannerFactory;
  private readonly usesDefaultPlanner: boolean;
  private readonly planningMaxTurns?: number;
  private readonly assessorFactory: AssessorFactory;
  private readonly defaultAssessmentPolicyEnabled: boolean;
  private readonly recoveryPlannerFactory: RecoveryPlannerFactory;
  private readonly planRevisionAssessorFactory: PlanRevisionAssessorFactory;
  private readonly systemPrompt: string;
  private readonly maxSteps: number;
  private readonly contextPolicy?: import("./context-assembler.ts").ContextPolicy;
  private readonly stepCandidateControl: boolean;
  private readonly deferLocalDecisions: boolean;
  private readonly assessmentProtocol: "legacy" | "result-context-v1";
  private readonly planningDraftProtocol: "v1" | "v2";
  private readonly maxRounds: number;
  private readonly progressivePlanning?: ProgressivePlanningOptions;
  private readonly defaultModelKey?: string;
  private readonly requireExplicitModel: boolean;
  private allowedModelKeys?: ReadonlySet<string>;
  private readonly workspaceRoot: string;
  private readonly sourceStorageRoot: string;
  private readonly ownerScopedWorkspace: boolean;
  private readonly workspace: RuntimeWorkspaceService;
  private readonly coreTools: readonly RuntimeTool<unknown>[];
  /** Resolves Run-scoped Connector tools without exposing Connector persistence to the kernel. */
  private readonly runToolProvider?: RunToolProvider;
  private readonly runtimeCapabilitySnapshotProvider?: RuntimeCapabilitySnapshotProvider;
  private readonly timeZone?: string;
  private readonly clock: () => number;
  private readonly connectorConnectionIdsByRunId = new Map<string, readonly string[]>();
  private readonly plans: PlanRepository;
  private readonly canonicalStates: CanonicalRunStateRepository;
  private readonly sources: SourceRepository;
  private readonly sourceIntake: SourceIntakeService;
  private readonly scheduler = new DependencyScheduler();
  private readonly terminal: TerminalCommitter;
  private readonly stepResults: StepResultCommitter;
  private readonly actions: RuntimeActionRepository;
  private readonly results: RuntimeResultRepository;
  private readonly assessmentEvidenceBundles: AssessmentEvidenceBundleVerifier;
  private readonly checkpoints: RunCheckpointRepository;
  private readonly recovery: RecoveryRepository;
  private readonly humanLoops: HumanLoopRepository;
  private readonly artifactQueries: RuntimeArtifactQueryService;
  private readonly artifactRegistrations: ArtifactRegistrationService;
  private readonly commandOutputQueries: RuntimeCommandOutputQueryService;
  private readonly toolArgumentsQueries: RuntimeToolArgumentsQueryService;
  private readonly conversationWorkingSets: RuntimeConversationWorkingSetQueryService;
  private readonly outcomeQueries: RuntimeOutcomeQueryService;
  private readonly planQueries: RuntimePlanQueryService;
  private readonly eventQueries: RuntimeEventQueryService;
  private readonly actionQueries: RuntimeActionQueryService;
  private readonly hostRunQueries: RuntimeHostRunProjectionQueryService<RunRecord>;
  private readonly eventHub = new RunEventHub();
  private readonly eventSubscriptions: DurableRunEventSubscriptions;
  private readonly progressListeners = new Map<string, Set<(event: LiveRunProgress) => void>>();
  private readonly eventBatchQueue?: RunEventBatchQueue;
  private readonly eventJournal?: RedisRunEventJournal;
  private readonly runEventLogSink?: RunEventLogSink;
  private readonly performanceDiagnostics?: RuntimePerformanceDiagnostics;
  private readonly skillLoadDiagnostics?: readonly SkillLoadDiagnostic[];
  private readonly activeRunControllers = new Map<string, AbortController>();
  /** Provider waits can stop for Steer without cancelling dispatched Tool effects. */
  private readonly executionModelControllers = new Map<string, Set<AbortController>>();
  private readonly planningExtensions: readonly PlanningExtension[];
  private readonly domainContextMode: DomainContextMode;
  private readonly domainContextProvider?: DomainContextProvider;
  private readonly stepExecutionStrategy?: StepExecutionStrategy;
  private readonly toolExecutionPlugins: readonly ToolExecutionPlugin[];
  private readonly practiceProfileCatalog?: PracticeProfileCatalog;
  private readonly memory?: AgentLoopMemoryPlugin;
  private readonly assessmentMode: AssessmentMode;
  private readonly executionContractEncoding: "inline" | "references";
  readonly executorBinding?: { readonly id: string; readonly backend: RuntimeExecutorConfiguration["backend"]["kind"] };

  constructor(options: {
    /** Controlled rollout for newly created Runs; persisted Runs retain their version. */
    /** New Runs default to auto approval; set model to retain model adjudication. */
    assessmentMode?: AssessmentMode;
    /** Opt-in same-request encoding only; formal contracts and old defaults remain intact. */
    executionContractEncoding?: "inline" | "references";
    database: RuntimePersistenceInput;
    /** Stable deployment partition. Control commands must reach the persisted executor; no automatic takeover. */
    executionRuntimeId?: string;
    skills: SkillService;
    /** Explicit trial policy, bound to immutable package identity. Old packages retain their interfaces. */
    skillInvocationBindings?: readonly SkillInvocationBinding[];
    /** Retain direct workspace commands in otherwise named-action-only steps. */
    allowDirectWorkspaceCommands?: boolean;
    /** Host-discovered packages excluded before they could reach SkillService. */
    skillLoadDiagnostics?: readonly SkillLoadDiagnostic[];
    modelFactory: ModelFactory;
    /** Runtime-wide prefix layout, shared by every model profile and phase. */
    promptLayout?: import("./contracts.ts").PromptLayout;
    /** Host-owned controlled capacity rollout; omitted retains legacy behavior. */
    contextPolicy?: import("./context-assembler.ts").ContextPolicy;
    /** Bounded Planner contract-repair turns for the default ModelPlanner. */
    maxPlanningTurns?: number;
    planningDraftProtocol?: "v1" | "v2";
    progressivePlanning?: ProgressivePlanningOptions;
    stepCandidateControl?: boolean;
    /** Opt-in for new Runs; the persisted protocol pins restart/recovery behavior. */
    deferLocalDecisions?: boolean;
    /** Pinned for new Runs only; old Runs/checkpoints retain their original protocol. */
    assessmentProtocol?: "legacy" | "result-context-v1";
    plannerFactory?: PlannerFactory;
    assessorFactory?: AssessorFactory;
    recoveryPlannerFactory?: RecoveryPlannerFactory;
    planRevisionAssessorFactory?: PlanRevisionAssessorFactory;
    workspaceRoot?: string;
    /** Immutable uploaded-source storage. It may be Runtime-owned even when the work workspace is shared. */
    sourceStorageRoot?: string;
    /** Namespace workspaces and uploaded-source storage by authenticated owner. */
    ownerScopedWorkspace?: boolean;
    computerDriver?: ComputerDriver;
    acceptanceProviders?: readonly ArtifactAcceptanceProvider[];
    /** Shared with RuntimeHistoryView/maintenance; acknowledged snapshots must be immediately readable. */
    artifactArchiveStore?: RuntimeArchiveStore;
    runtimeExecutor?: RuntimeExecutorConfiguration;
    computerExecutableAliases?: Readonly<Record<string, string>>;
    computerCommandEnvironment?: Readonly<Record<string, string>>;
    computerCommandRunner?: import("../computer/computer-executor.ts").HostCommandRunner;
    computerCommandSandbox?: import("../computer/command-sandbox.ts").CommandSandboxPolicy;
    tools?: readonly RuntimeTool<unknown>[];
    /** Optional Run-scoped Connector tool resolver supplied by the host application. */
    runToolProvider?: RunToolProvider;
    /** Optional host-owned configured/catalog capability metadata; this does not grant Tool execution. */
    runtimeCapabilitySnapshotProvider?: RuntimeCapabilitySnapshotProvider;
    /** Local runtimes default to the device's IANA zone; cloud hosts may configure the user's zone. */
    timeZone?: string;
    clock?: () => number;
    systemPrompt?: string;
    /** Bounded model-turn budget per executable Plan step. */
    maxSteps?: number;
    /** Bounded goal-level Round budget; each Round owns one admitted Plan. */
    maxRounds?: number;
    defaultModelKey?: string;
    /** Reject model-less Run creation before persisting or admitting execution. */
    requireExplicitModel?: boolean;
    modelKeys?: readonly string[];
    runEventLogSink?: RunEventLogSink;
    /** A sequenced durable outbox isolates all event writes; legacy batching buffers observations only. */
    eventBatching?: RunEventBatchOptions;
    /** Independent, best-effort Runtime performance diagnostics. Never persisted as Run events. */
    performanceDiagnostics?: RuntimePerformanceDiagnostics;
    planningExtensions?: readonly PlanningExtension[];
    /** Opt-in for newly created Runs; the selected mode is persisted on CanonicalRunState. */
    domainContextMode?: DomainContextMode;
    /** Host-owned domain projection provider. Required when focused mode is enabled. */
    domainContextProvider?: DomainContextProvider;
    stepExecutionStrategy?: StepExecutionStrategy;
    toolExecutionPlugins?: readonly ToolExecutionPlugin[];
    /** Deployment-owned guidance profiles. They cannot grant capabilities or completion authority. */
    practiceProfileCatalog?: PracticeProfileCatalog;
    /** Optional Local Agent-only Memory SPI. Cloud Runtime hosts leave this unset. */
    memory?: AgentLoopMemoryPlugin;
  }) {
    this.database = runtimePersistence(options.database);
    this.executionRuntimeId = options.executionRuntimeId;
    this.skills = options.skills;
    this.skillInvocationBindings = Object.freeze((options.skillInvocationBindings ?? []).map(binding => {
      if (!binding.skillId || !/^[a-f0-9]{64}$/u.test(binding.packageHash) || !["named-actions", "mixed"].includes(binding.mode)) throw new TypeError("Invalid Skill invocation binding");
      return Object.freeze({ ...binding });
    }));
    if (new Set(this.skillInvocationBindings.map(binding => binding.skillId)).size !== this.skillInvocationBindings.length) throw new TypeError("Duplicate Skill invocation binding");
    this.allowDirectWorkspaceCommands = options.allowDirectWorkspaceCommands === true;
    this.executionContractEncoding = options.executionContractEncoding ?? "inline";
    if (!["inline", "references"].includes(this.executionContractEncoding)) throw new TypeError("Invalid execution contract encoding");
    const promptLayout = options.promptLayout;
    const modelFactory = options.modelFactory;
    if (promptLayout !== undefined) assertPromptLayout(promptLayout);
    this.modelFactory = (...args) => withPromptLayout(modelFactory(...args), promptLayout);
    this.runToolProvider = options.runToolProvider;
    this.runtimeCapabilitySnapshotProvider = options.runtimeCapabilitySnapshotProvider;
    this.timeZone = options.timeZone;
    this.clock = options.clock ?? Date.now;
    this.plannerFactory = options.plannerFactory ?? ((model) => new ModelPlanner(model, {
      draftProtocol: options.planningDraftProtocol ?? "v2",
      ...(options.maxPlanningTurns === undefined ? {} : { maxPlanningTurns: options.maxPlanningTurns }),
    }));
    this.usesDefaultPlanner = options.plannerFactory === undefined;
    this.planningMaxTurns = options.maxPlanningTurns;
    this.defaultAssessmentPolicyEnabled = options.assessorFactory === undefined;
    this.assessorFactory = options.assessorFactory ?? ((model) => new ModelStepAssessor(model));
    this.recoveryPlannerFactory = options.recoveryPlannerFactory ?? ((model) => new ModelRecoveryPlanner(model));
    this.planRevisionAssessorFactory = options.planRevisionAssessorFactory ?? ((model) => new ModelPlanRevisionAssessor(model));
    this.systemPrompt = options.systemPrompt ?? DEFAULT_RUNNER_SYSTEM_PROMPT;
    this.maxSteps = stepTurnLimit(options.maxSteps);
    this.contextPolicy = options.contextPolicy;
    this.stepCandidateControl = options.stepCandidateControl === true;
    this.deferLocalDecisions = options.deferLocalDecisions === true;
    if (options.assessmentProtocol !== undefined && !["legacy", "result-context-v1"].includes(options.assessmentProtocol)) {
      throw new TypeError("assessmentProtocol must be legacy or result-context-v1");
    }
    this.assessmentProtocol = options.assessmentProtocol ?? "result-context-v1";
    this.planningDraftProtocol = options.planningDraftProtocol ?? "v2";
    this.maxRounds = roundLimit(options.maxRounds);
    this.progressivePlanning = options.progressivePlanning === undefined ? undefined : Object.freeze({ ...options.progressivePlanning });
    if (options.progressivePlanning) createRunPlanningState(options.progressivePlanning);
    this.defaultModelKey = options.defaultModelKey;
    this.requireExplicitModel = options.requireExplicitModel === true;
    if (options.assessmentMode !== undefined && options.assessmentMode !== "auto_approve" && options.assessmentMode !== "model") {
      throw new TypeError("assessmentMode must be auto_approve or model");
    }
    this.assessmentMode = options.assessmentMode ?? "auto_approve";
    if (options.progressivePlanning && this.assessmentMode !== "model") {
      throw new TypeError("progressive-v1 requires explicit model assessment; automatic approval cannot validate provisional work or progress");
    }
    this.allowedModelKeys = options.modelKeys === undefined ? undefined : new Set(options.modelKeys);
    const skillReadOnlyRoots = [
      ...options.skills.skillDirectories,
      ...(options.skills.packageStoreRoot === undefined ? [] : [options.skills.packageStoreRoot]),
    ];
    if (options.runtimeExecutor && [options.computerExecutableAliases, options.computerCommandEnvironment,
      options.computerCommandRunner, options.computerCommandSandbox].some(value => value !== undefined)) {
      throw new TypeError("runtime_executor_legacy_configuration_conflict");
    }
    if (options.runtimeExecutor && options.executionRuntimeId && options.runtimeExecutor.id !== options.executionRuntimeId) {
      throw new TypeError("runtime_executor_instance_mismatch");
    }
    this.executorBinding = options.runtimeExecutor ? Object.freeze({ id: options.runtimeExecutor.id, backend: options.runtimeExecutor.backend.kind }) : undefined;
    const computerExecutor = new ComputerExecutor(options.workspaceRoot ?? process.cwd(), {
      executableAliases: options.computerExecutableAliases,
      commandEnvironment: options.computerCommandEnvironment,
      commandRunner: options.computerCommandRunner,
      commandSandbox: options.computerCommandSandbox,
      ...(options.runtimeExecutor ? runtimeExecutorOptions(options.runtimeExecutor) : {}),
      readOnlyRoots: [...skillReadOnlyRoots, ...(options.runtimeExecutor?.readOnlyRoots ?? [])],
    });
    this.workspaceRoot = computerExecutor.workspaceRoot;
    this.sourceStorageRoot = options.sourceStorageRoot ?? this.workspaceRoot;
    this.ownerScopedWorkspace = options.ownerScopedWorkspace === true;
    this.workspace = new RuntimeWorkspaceService(this.workspaceRoot, { ownerScoped: this.ownerScopedWorkspace });
    const acceptanceService = new ArtifactAcceptanceService({
      providers: options.acceptanceProviders,
    });
    this.runs = new RunRepository(options.database);
    this.eventSubscriptions = new DurableRunEventSubscriptions((runId, after) => this.runs.eventsByRunAfter(runId, after));
    this.rounds = new RunRoundRepository(options.database);
    this.planningBudgets = new PlanningBudgetRepository(options.database);
    this.planningRecovery = new PlanningRecoveryRepository(options.database);
    this.eventQueries = new RuntimeEventQueryService({
      runs: this.runs,
      authorizeRun: async (actorUserId, runId) => { await this.get(actorUserId, runId); },
    });
    this.plans = new PlanRepository(options.database);
    this.canonicalStates = new CanonicalRunStateRepository(options.database);
    this.planQueries = new RuntimePlanQueryService({ plans: this.plans, rounds: this.rounds, run: async (actorUserId, runId) => await this.get(actorUserId, runId) });
    this.stepResults = new StepResultCommitter(this.plans, new RuntimeResultRepository(options.database));
    this.sources = new SourceRepository(options.database);
    const eventPersistence = assembleRuntimeEventPersistence(options.database, options.eventBatching, (runId, seq, event) => {
      this.eventHub.publish(runId, publicRunEvent({ seq, ...event }));
      this.logRunEvent(runId, seq, event, event.createdAt);
    }, (runId, error) => {
      this.activeRunControllers.get(runId)?.abort(error);
      this.publishProgress(runId, { type: "runtime.persistence_failed", createdAt: Date.now(), data: { code: "EVENT_PERSISTENCE_FAILED" } });
    });
    this.eventJournal = eventPersistence.journal;
    this.eventBatchQueue = eventPersistence.queue;
    this.actions = new RuntimeActionRepository(options.database, runId => this.eventJournal ? Promise.resolve() : this.flushRunEvents(runId));
    this.actionQueries = new RuntimeActionQueryService({
      actions: this.actions,
      authorizeRun: async (actorUserId, runId) => { await this.get(actorUserId, runId); },
    });
    this.results = new RuntimeResultRepository(options.database);
    this.assessmentEvidenceBundles = new AssessmentEvidenceBundleVerifier(this.results);
    this.outcomeQueries = new RuntimeOutcomeQueryService(options.database, this.results);
    this.artifactRegistrations = new ArtifactRegistrationService(options.database,
      options.artifactArchiveStore ?? new FileRuntimeArchiveStore(resolve(this.workspaceRoot, ".agentloop", "artifact-archive")), this.clock);
    this.coreTools = createCoreTools({
      executor: computerExecutor,
      driver: options.computerDriver,
      acceptanceService,
      results: this.results,
      executionInsights: options.memory !== undefined,
      ...(options.memory ? { memoryRecall: { memory: options.memory, authorizeRun: async (actorUserId: string, runId: string) => { await this.get(actorUserId, runId); } } } : {}),
      pluginTools: [createArtifactRegistrationTool(this.artifactRegistrations, async (owner, runId) => {
        const run = await this.get(owner, runId);
        return { workspaceRoot: this.runWorkspaceRoot(run) };
      }), ...(options.tools ?? [])],
    });
    this.sourceIntake = new SourceIntakeService(this.sources, this.sourceStorageRoot, { ownerScopedStorage: this.ownerScopedWorkspace });
    this.humanLoops = new HumanLoopRepository(options.database);
    this.artifactQueries = new RuntimeArtifactQueryService({
      registrations: this.artifactRegistrations,
      canonicalState: (runId) => this.canonicalStates.getOptional(runId),
      run: (actorUserId, runId) => this.get(actorUserId, runId),
      events: (actorUserId, runId) => this.events(actorUserId, runId),
      workspaceRoot: (run) => this.runWorkspaceRoot(run),
    });
    this.commandOutputQueries = new RuntimeCommandOutputQueryService({
      run: (actorUserId, runId) => this.get(actorUserId, runId),
      events: (actorUserId, runId) => this.events(actorUserId, runId),
      workspaceRoot: (run) => this.runWorkspaceRoot(run),
    });
    this.toolArgumentsQueries = new RuntimeToolArgumentsQueryService({
      run: (actorUserId, runId) => this.get(actorUserId, runId),
      events: (actorUserId, runId) => this.events(actorUserId, runId),
      // References are written by the Runtime's server-owned event projector.
      // Authorization comes from `run`; the reference store remains under this server root.
      store: () => new ToolArgumentsReferenceStore(this.workspaceRoot),
    });
    this.conversationWorkingSets = new RuntimeConversationWorkingSetQueryService({
      runs: async (conversationId) => (await this.runs.topLevelRunsInConversation(conversationId)).map((run): ConversationWorkingSetRun => ({
        id: run.id, status: run.status, input: run.input, ownerUserId: run.owner_user_id,
        ...(run.conversation_id === null ? {} : { conversationId: run.conversation_id }),
        createdAt: run.created_at, ...(run.error_code === null ? {} : { errorCode: run.error_code }),
      })),
      events: async (runId) => await this.runtimeEvents(runId),
      answers: async (runId) => await this.humanLoops.answers(runId),
      outcome: async (runId) => await this.outcomeForRun(runId),
      plan: async (runId) => await optionalPlanByRun(this.plans, runId),
      reusableArtifacts: async (run, events, plan) => await this.conversationReusableArtifacts(run, events, plan),
      turnResolution: conversationTurnResolutionFromEvents,
      canonicalTurnResolution: async runId => (await this.canonicalStates.getOptional(runId))?.intent.turnResolution,
      failedBoundary: failureBoundaryForRun,
      sourceSummary: conversationSourceSummaryFromStep,
      stepContext: conversationStepContext,
      resumeSuggestion: buildResumeSuggestion,
    });
    this.hostRunQueries = new RuntimeHostRunProjectionQueryService({
      run: async (actorUserId, runId) => await this.get(actorUserId, runId),
      plan: async (actorUserId, runId) => await this.planQueries.hostProjection(actorUserId, runId),
      rounds: async (actorUserId, runId) => await this.planQueries.roundHistory(actorUserId, runId),
      outcome: async (runId) => await this.outcomeForRun(runId),
      artifacts: async (actorUserId, runId) => await this.processArtifacts(actorUserId, runId),
      events: async (actorUserId, runId) => await this.events(actorUserId, runId),
    });
    this.terminal = new TerminalCommitter(
      this.plans,
      new RunOutcomeRepository(options.database),
      this.humanLoops,
      this.canonicalStates,
      options.database,
      this.maxRounds,
      async (runId) => this.enqueueMemorySettlement(runId, (event) => this.appendRunEvent(runId, event)),
      async plan => {
        const run = await this.runs.get(plan.runId);
        if (run === undefined) throw new AppError("NOT_FOUND", "Run missing at artifact commit", 404);
        const executor = new ComputerExecutor(this.runWorkspaceRoot({ ownerUserId: run.owner_user_id,
          ...(run.conversation_id === null ? {} : { conversationId: run.conversation_id }) }));
        const snapshots = await this.artifactRegistrations.list(run.owner_user_id, run.id);
        const registeredSnapshot = async (identity: { path: string; sha256: string; bytes: number }) => {
          const artifact = snapshots.find(saved => saved.path === identity.path && saved.sha256 === identity.sha256 && saved.bytes === identity.bytes);
          if (!artifact) return undefined;
          await this.artifactRegistrations.read(artifact);
          return { path: artifact.path, sha256: artifact.sha256!, bytes: artifact.bytes };
        };
        for (const step of plan.steps) if (step.retiredAt === undefined && step.executionBinding.evaluationContract !== undefined && step.evidence !== undefined) {
          await assertCurrentArtifactBytes(step.executionBinding.evaluationContract, step.evidence, executor, async artifact => await registeredSnapshot(artifact) !== undefined);
        }
        for (const step of plan.steps) if (step.retiredAt === undefined && step.evidence?.reviewSnapshot) {
          for (const target of step.evidence.reviewSnapshot.targets) {
            const current = await registeredSnapshot(target) ?? await executor.inspectFile(target.path);
            if (current.sha256 !== target.sha256 || current.bytes !== target.bytes) {
              throw new AppError("ASSESSMENT_ERROR", "Reviewed artifact changed before terminal delivery", 409);
            }
          }
        }
      },
    );
    this.checkpoints = new RunCheckpointRepository(options.database);
    this.runEventLogSink = options.runEventLogSink;
    this.performanceDiagnostics = options.performanceDiagnostics ?? createRuntimePerformanceDiagnosticsFromEnvironment();
    this.skillLoadDiagnostics = options.skillLoadDiagnostics;
    const recoveryEventLogSink: RecoveryEventLogSink = (event) => {
      if (!this.eventJournal) this.logRunEvent(event.runId, event.seq, { type: event.type, data: event.data }, event.createdAt);
    };
    this.recovery = new RecoveryRepository(options.database, recoveryEventLogSink);
    this.planningExtensions = options.planningExtensions ?? [];
    this.domainContextMode = options.domainContextMode ?? "off";
    this.domainContextProvider = options.domainContextProvider;
    if (this.domainContextMode === "focused" && this.domainContextProvider === undefined) {
      throw new TypeError("domainContextProvider is required when domainContextMode is focused");
    }
    this.stepExecutionStrategy = options.stepExecutionStrategy;
    this.toolExecutionPlugins = Object.freeze([...(options.toolExecutionPlugins ?? [])]);
    this.practiceProfileCatalog = options.practiceProfileCatalog;
    this.memory = options.memory;
  }

  /** Update the server-owned model catalog after a Runtime configuration reload. */
  setModelKeys(modelKeys: readonly string[] | undefined): void {
    this.allowedModelKeys = modelKeys === undefined ? undefined : new Set(modelKeys);
  }

  /** Read-only configured inventory. This is not a Run grant or a model tool catalog. */
  configuredToolCatalog(): { name: string; description: string; availability: "configured" | "skill" | "uploaded_source" | "visible_directory" }[] {
    const summarize = (tools: readonly RuntimeTool<unknown>[], availability: "configured" | "skill" | "uploaded_source" | "visible_directory") =>
      tools.map(({ name, description }) => ({ name, description, availability }));
    return [
      ...summarize(this.coreTools, "configured"),
      ...summarize([createSkillLoader([])], "skill"),
      ...summarize(createSourceTools(this.sources), "uploaded_source"),
      ...summarize(createVisibleDirectoryTools(), "visible_directory"),
    ];
  }

  async execute(
    actorUserId: string,
    inputValue: unknown,
    optionsValue?: unknown,
  ): Promise<RunRecord> {
    const input = requireString(inputValue, "input", { max: 200_000 });
    const options = parseExecuteOptions(optionsValue);
    return this.executeInternal(actorUserId, input, options, false);
  }

  /**
   * Execute one user-authored conversational turn. The Runtime, rather than
   * its callers, owns the reply-versus-execution decision for this entry.
   */
  async executeConversation(
    actorUserId: string,
    inputValue: unknown,
    optionsValue?: unknown,
  ): Promise<RunRecord> {
    const input = requireString(inputValue, "input", { max: 200_000 });
    const options = parseExecuteOptions(optionsValue);
    return this.executeInternal(actorUserId, input, options, true);
  }

  async start(
    actorUserId: string,
    inputValue: unknown,
    optionsValue?: unknown,
  ): Promise<RunRecord> {
    return this.startInternal(actorUserId, inputValue, optionsValue, false);
  }

  /** Start one user-authored conversational turn without exposing intent policy to callers. */
  async startConversation(
    actorUserId: string,
    inputValue: unknown,
    optionsValue?: unknown,
    persistence?: RunStartPersistence,
  ): Promise<RunRecord> {
    return this.startInternal(actorUserId, inputValue, optionsValue, true, persistence);
  }

  /** Process-local execution liveness, separate from persisted/human-paused status. */
  isRunExecuting(runId: string): boolean { return this.activeRunControllers.has(runId); }

  /** Settles after a start/startConversation execution has unwound, including cancellation. */
  private whenExecutionIdle(runId: string): Promise<void> { return this.executionIdle.get(runId) ?? Promise.resolve(); }
  async whenRunIdle(runId: string): Promise<void> {
    for (;;) {
      const pending = [...(this.continuations.get(runId) ?? []), ...(this.executionIdle.has(runId) ? [this.executionIdle.get(runId)!] : [])];
      if (!pending.length) return;
      await Promise.allSettled(pending);
    }
  }
  private trackRunContinuation(runId: string, operation: Promise<unknown>): void {
    let pending = this.continuations.get(runId);
    if (!pending) this.continuations.set(runId, pending = new Set());
    pending.add(operation);
    const done = () => { pending!.delete(operation); if (!pending!.size) this.continuations.delete(runId); };
    void operation.then(done, () => { done(); this.publishProgress(runId, { type: "runtime.continuation_failed", createdAt: this.clock(), data: { code: "CONTINUATION_FAILED" } }); });
  }

  private async startInternal(
    actorUserId: string,
    inputValue: unknown,
    optionsValue: unknown,
    conversationEntry: boolean,
    persistence?: RunStartPersistence,
  ): Promise<RunRecord> {
    const input = requireString(inputValue, "input", { max: 200_000 });
    const options = parseExecuteOptions(optionsValue);
    let returned = false;
    let startedId: string | undefined;
    let finish!: () => void;
    const idle = new Promise<void>(resolve => { finish = resolve; });
    const created = new Promise<RunRecord>((resolve, reject) => {
      void this.executeInternal(
        actorUserId,
        input,
        options,
        conversationEntry,
        (run) => {
          startedId = run.id;
          this.executionIdle.set(run.id, idle);
          returned = true;
          resolve(run);
        },
        undefined,
        persistence,
      ).catch((error) => {
        if (!returned) reject(error);
        else if (process.env.AGENTLOOP_DEBUG_ERRORS === "1") console.error(error);
      }).finally(() => {
        if (startedId !== undefined) this.executionIdle.delete(startedId);
        finish();
      });
    });
    return created;
  }

  /** Ensure a Router-owned conversation id exists before a Runtime starts a Run. */
  async ensureConversation(actorUserId: string, conversationId: string, input: string): Promise<void> {
    await this.runs.ensureConversation({
      id: requireString(conversationId, "conversationId"),
      ownerUserId: actorUserId,
      title: titleFromInput(requireString(input, "input")),
      now: Date.now(),
    });
  }

  async get(actorUserId: string, runId: string): Promise<RunRecord> {
    const row = await this.runs.getByOwner(runId, actorUserId);
    if (row === undefined) throw notFound("Run");
    return this.toRunRecordWithSources(row);
  }

  /**
   * Append a bounded reference to host-owned domain state for an opted-in Run.
   * Failure is reported to the caller and never changes the Run's Tool result
   * or execution outcome. The full external state remains in the host store.
   */
  async writeDomainContextState(actorUserId: string, update: DomainContextUpdate): Promise<DomainContextWriteResult> {
    try {
      const run = await this.get(actorUserId, update.runId);
      if (run.status !== "running" || this.domainContextProvider === undefined) return { accepted: false, reason: "disabled" };
      await this.assertExecutionOwner(update.runId);
      const state = await this.canonicalStates.getOptional(update.runId);
      if (state?.executionProtocol?.domainContext?.mode !== "focused-v1") return { accepted: false, reason: "disabled" };
      if (state.executionProtocol.domainContext.extensionId !== this.domainContextProvider.extensionId) return { accepted: false, reason: "scope_rejected" };
      if ((update.scope.intentId !== undefined && update.scope.intentId !== state.intent.id) || update.scope.runId !== update.runId) {
        return { accepted: false, reason: "scope_rejected" };
      }
      const validated = validateDomainContextUpdate(update, { extensionId: this.domainContextProvider.extensionId,
        runId: update.runId, scope: update.scope, allowHistoricalScope: true });
      const existing = (await this.runtimeEvents(update.runId)).find(event => event.type === "domain_context.updated"
        && event.data.extensionId === validated.extensionId && event.data.updateId === validated.updateId);
      if (existing) return sameDomainContextUpdate(existing.data as unknown as DomainContextUpdate, validated)
        ? { accepted: true } : { accepted: false, reason: "update_rejected" };
      await this.appendRunEvent(update.runId, { type: "domain_context.updated",
        data: validated as unknown as Readonly<Record<string, unknown>> });
      return { accepted: true };
    } catch {
      return { accepted: false, reason: "persistence_failed" };
    }
  }

  private async recoveryScope(runIds?: readonly string[]): Promise<string[] | undefined> {
    if (this.executionRuntimeId === undefined) return runIds === undefined ? undefined : [...new Set(runIds)];
    if (runIds !== undefined) {
      for (const id of runIds) await this.assertExecutionOwner(id);
      return [...new Set(runIds)];
    }
    const ids = new Set((await this.database.records.find("runtime_executors", { runtime_id: this.executionRuntimeId })).map(row => row.remote_run_id));
    for (const id of ids) for (const child of await this.database.records.find("runs", { parent_run_id: id })) ids.add(child.id);
    return [...ids];
  }

  private async assertExecutionOwner(runId: string): Promise<void> {
    this.assertPlanningHost(await this.canonicalStates.getOptional(runId));
    if (this.executionRuntimeId === undefined) return;
    // Child Runs inherit their root executor; the immutable ledger is created
    // in the admission transaction, not acquired through a writer lease.
    const visited = new Set<string>();
    let current: string | null = runId;
    while (current !== null && !visited.has(current)) {
      visited.add(current);
      const owner = (await this.database.records.find("runtime_executors", { remote_run_id: current }))[0];
      if (owner) {
        if (owner.runtime_id !== this.executionRuntimeId) throw new AppError("CONFLICT", "Run control must be routed to its execution Runtime", 409,
          { reason: "runtime_execution_owner_mismatch", runtimeId: owner.runtime_id, runId });
        return;
      }
      current = (await this.runs.get(current))?.parent_run_id ?? null;
    }
  }

  async submitInput(actorUserId: string, runId: string, input: { requestId: string; text: string }): Promise<RunInputMessage> {
    await this.get(actorUserId, runId);
    await this.assertExecutionOwner(runId);
    const message = await new RunInputRepository(this.database).accept(actorUserId, runId, input);
    if (message.status === "accepted" || message.status === "processing") {
      for (const controller of this.executionModelControllers.get(runId) ?? []) {
        controller.abort(new AppError("STEER_PENDING", "Run has unprocessed user input", 409));
      }
    }
    if (!this.isRunExecuting(runId)) void this.drainPausedInputs(actorUserId, runId).catch(async error => {
      if (error instanceof AppError && error.code === "CANCELLED") await this.cancel(actorUserId, runId);
      else await this.appendRunEvent(runId, { type: "run.input.processing_failed", data: { messageId: message.id, code: error instanceof AppError ? error.code : "INTERNAL_ERROR" } });
    });
    return message;
  }

  async inputMessages(actorUserId: string, runId: string, afterSeq = 0): Promise<RunInputMessage[]> {
    await this.get(actorUserId, runId);
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) throw new AppError("BAD_REQUEST", "Invalid message cursor", 400);
    return await new RunInputRepository(this.database).list(runId, afterSeq);
  }

  private steerInterruptibleModel(runId: string, model: ModelAdapter): ModelAdapter {
    const invoke = async (invocation: ModelInvocation, signal: AbortSignal | undefined,
      call: (signal?: AbortSignal) => Promise<ModelResponse>): Promise<ModelResponse> => {
      if (invocation.phase !== "execution") return call(signal);
      const controller = new AbortController();
      const controllers = this.executionModelControllers.get(runId) ?? new Set<AbortController>();
      controllers.add(controller);
      this.executionModelControllers.set(runId, controllers);
      try {
        await new RunInputRepository(this.database).checkpoint(runId);
        const response = await call(signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal]));
        if (controller.signal.aborted) throw controller.signal.reason;
        return response;
      } catch (error) {
        if (controller.signal.aborted && !signal?.aborted) {
          await this.appendRunEvent(runId, { type: "model.request.interrupted", data: { phase: "execution", reason: "steer_pending" } });
          throw controller.signal.reason;
        }
        throw error;
      } finally {
        controllers.delete(controller);
        if (controllers.size === 0) this.executionModelControllers.delete(runId);
      }
    };
    return {
      limits: model.limits, completeTimeoutMs: model.completeTimeoutMs, operationTimeoutMs: model.operationTimeoutMs,
      reasoningVisibility: model.reasoningVisibility,
      completedExchangePolicy: model.completedExchangePolicy,
      reasoningHistoryPolicy: model.reasoningHistoryPolicy,
      estimateInputTokens: model.estimateInputTokens?.bind(model), requestLogContext: model.requestLogContext?.bind(model),
      complete: (request, signal) => invoke(request, signal, combined => model.complete(request, combined)),
      ...(model.streamComplete === undefined ? {} : {
        streamComplete: (request: ModelInvocation, sink: import("./contracts.ts").ModelStreamSink, signal?: AbortSignal) =>
          invoke(request, signal, combined => model.streamComplete!(request, sink, combined)),
      }),
    };
  }

  async checkpointForRun(actorUserId: string, runId: string): Promise<RunCheckpointRecord | undefined> {
    await this.get(actorUserId, runId);
    return this.checkpoints.getByRun(runId);
  }

  async startFromCheckpoint(actorUserId: string, checkpointId: string): Promise<RunRecord> {
    const checkpoint = await this.checkpoints.get(requireString(checkpointId, "checkpointId"));
    if (checkpoint === undefined) throw notFound("Run checkpoint");
    const parent = await this.get(actorUserId, checkpoint.runId);
    if (parent.status !== "failed" || parent.errorCode !== "EXECUTION_AUTHORITY_LOST") {
      throw new AppError("CONFLICT", "Checkpoint can only continue a Run that lost execution authority", 409);
    }
    await this.checkpoints.claim(checkpoint.id);
    const visibleDirectories = (await this.runs.visibleDirectoriesForRun(parent.id)).map((item) => item.path);
    const sourceIds = (await this.sources.listByRun(parent.id)).map((item) => item.id);
    const connectorConnectionIds = await this.connectorConnectionIdsFromEvents(parent.id);
    const options: ExecuteOptions = {
      allowDangerousTools: parent.allowDangerousTools,
      ...(parent.conversationId === undefined ? {} : { conversationId: parent.conversationId }),
      ...(parent.modelKey === undefined ? {} : { modelKey: parent.modelKey }),
      visibleDirectories,
      sourceIds,
      connectorConnectionIds,
    };
    let returned = false;
    const created = new Promise<RunRecord>((resolve, reject) => {
      void this.executeInternal(
        actorUserId,
        parent.input,
        options,
        false,
        (run) => {
          returned = true;
          void this.checkpoints.attachChild(checkpoint.id, run.id)
            .then(() => resolve(run), reject);
        },
        { parentRunId: parent.id, depth: parent.depth + 1, checkpointId: checkpoint.id },
      ).catch(async (error) => {
        if (!returned) {
          await this.checkpoints.releaseClaim(checkpoint.id);
          reject(error);
        } else if (process.env.AGENTLOOP_DEBUG_ERRORS === "1") console.error(error);
      });
    });
    return created;
  }

  async currentHumanLoop(actorUserId: string, runId: string): Promise<HumanLoopRequest | undefined> {
    if ((await this.get(actorUserId, runId)).status !== "running") return undefined;
    return this.humanLoops.current(runId);
  }

  async humanLoopHistory(actorUserId: string, runId: string): Promise<HumanLoopRequest[]> {
    await this.get(actorUserId, runId);
    return this.humanLoops.list(runId);
  }

  private async userAuthority(runId: string, state: CanonicalRunState): Promise<RuntimeUserAuthorityContext> {
    const [humanLoopAnswers, rows] = await Promise.all([this.humanLoops.answers(runId),
      readRunEvents(this.database, runId, "decision.committed"),
    ]);
    const events = (rows as Array<{ type: string; payload_json: string }>).map(row => ({ type: row.type,
      data: JSON.parse(row.payload_json) as Record<string, unknown> }));
    return buildUserAuthorityContext({ userInput: state.intent.userInput, intent: state.intent,
      humanLoopAnswers, decisionLedger: decisionCommitsFromEvents(events) });
  }

  async respondHumanLoop(actorUserId: string, runId: string, requestId: string, value: unknown, expectedRevision: unknown): Promise<HumanLoopResponse> {
    await this.get(actorUserId, runId);
    await this.assertExecutionOwner(runId);
    if ((await this.get(actorUserId, runId)).status !== "running") throw new AppError("CONFLICT", "Run is no longer accepting Human-in-the-Loop responses", 409);
    const revision = optionalPositiveInteger(expectedRevision, "expectedRevision", 1, Number.MAX_SAFE_INTEGER);
    if (revision === undefined) throw new AppError("BAD_REQUEST", "expectedRevision is required", 400);
    const request = await this.humanLoops.current(runId);
    if (request?.id !== requestId) throw new AppError("CONFLICT", "Human-in-the-Loop request is no longer open", 409);
    validateHumanLoopResponse(request.responseSchema, value);
    const fields = request.responseSchema.type === "form" ? request.responseSchema.fields : [];
    const answers = optionalRecord(value);
    const sourceIds = [...new Set(fields.filter(field => field.valueType === "source_files")
      .flatMap(field => answers[field.id] as string[]))];
    const bindSources = async () => {
      if (!sourceIds.length) return [];
      const run = await this.get(actorUserId, runId);
      if (!run.conversationId) throw new AppError("CONFLICT", "Human-in-the-Loop uploads require a conversation", 409);
      return this.sources.bindRunSources({ ownerUserId: actorUserId, conversationId: run.conversationId,
        runId, sourceIds, createdAt: this.clock() });
    };
    if (request.resume.mode === "run_input") {
      let response!: HumanLoopResponse;
      await this.database.transaction(async () => {
        response = await this.humanLoops.respond({ requestId, runId, actorUserId, expectedRevision: revision, value });
        const original = (await new RunInputRepository(this.database).list(runId)).find(message => request.evidenceRefs.includes(message.id));
        if (original === undefined) throw new AppError("CONFLICT", "Input clarification lost its message reference", 409);
        await new RunInputRepository(this.database).accept(actorUserId, runId, { requestId: `hil_${response.id}`,
          text: String(optionalRecord(response.value).clarification) });
        if (request.planId === undefined) await this.planningRecovery.resumeInput(runId, requestId, this.clock());
      });
      this.trackRunContinuation(runId, this.resumeInputClarification(actorUserId, runId, request.planId).catch(async error => {
        if (error instanceof AppError && error.code === "HUMAN_LOOP_REQUIRED") return;
        if (error instanceof AppError && error.code === "CANCELLED") await this.cancel(actorUserId, runId);
        else {
          await this.terminal.commitStopped({ runId, ...(request.planId === undefined ? {} : { planId: request.planId }), status: "failed", reasonCode: error instanceof AppError ? error.code : "INTERNAL_ERROR" });
          await this.appendRunEvent(runId, { type: "run.failed", data: { runId, code: error instanceof AppError ? error.code : "INTERNAL_ERROR" } });
        }
      }));
      return response;
    }
    if (request.origin === "planner") {
      let response!: HumanLoopResponse;
      await this.database.transaction(async () => {
        const recovery = await this.planningRecovery.get(runId);
        if (recovery?.state !== "waiting" || recovery.request_id !== requestId || recovery.failure_phase === null || request.actionId === undefined) {
          throw new AppError("CONFLICT", "Planning recovery is no longer actionable", 409);
        }
        if (recovery.error_code === "PLANNING_INPUT_REQUIRED") {
          const run = await this.get(actorUserId, runId);
          if (!run.conversationId) throw new AppError("CONFLICT", "Planning input requires a conversation", 409);
          const added = await bindSources();
          const context = JSON.parse(recovery.context_json) as PlanningRecoveryContext;
          const versions = new Map(context.sourceVersions.map(source => [source.id, source]));
          for (const row of added) versions.set(row.id, { id: row.id, sha256: row.sha256 });
          await this.planningRecovery.supplyInput(runId, requestId, { ...context,
            sourceIds: [...new Set([...context.sourceIds, ...sourceIds])], sourceVersions: [...versions.values()],
            allowedToolNames: [...new Set([...(context.allowedToolNames ?? []),
              ...(sourceIds.length ? createSourceTools(this.sources).map(tool => tool.name) : [])])],
          }, this.clock());
          // Emit the accepted answer only after source ownership/readiness has
          // been checked. Invalid input must not produce an answered event.
          response = await this.humanLoops.respond({ requestId, runId, actorUserId, expectedRevision: revision, value });
          await this.planningBudgets.grantInputContinuation(runId, this.clock(), recovery.failure_phase,
            recovery.failure_phase === "intent" ? CONVERSATION_TURN_RESOLUTION_ATTEMPTS : (this.planningMaxTurns ?? DEFAULT_MAX_PLANNING_TURNS));
        } else {
          await bindSources();
          response = await this.humanLoops.respond({ requestId, runId, actorUserId, expectedRevision: revision, value });
          if (!isRejectedRecoveryConfirmation(response.value)) {
            await this.planningRecovery.claim(runId, requestId, this.clock());
            await this.planningBudgets.grantRetry(runId, this.clock(), recovery.failure_phase);
          }
        }
      });
      if (isRejectedRecoveryConfirmation(response.value)) {
        await this.cancel(actorUserId, runId);
      } else {
        this.trackRunContinuation(runId, this.resumePlanningRun(actorUserId, runId).catch(async (error) => {
          if (process.env.AGENTLOOP_DEBUG_ERRORS === "1") console.error(error);
          await this.appendRunEvent(runId, { type: "planning.resume_failed", data: { code: error instanceof AppError ? error.code : "INTERNAL_ERROR" } });
        }));
      }
      return response;
    }
    if (request.origin === "recovery") {
      const recoveryState = await this.recovery.state(runId);
      if (recoveryState?.state !== "waiting_user" || recoveryState.actionId !== request.actionId) {
        throw new AppError("CONFLICT", "Recovery Human-in-the-Loop request is no longer actionable", 409);
      }
    }
    const response = await this.database.transaction(async () => {
      await bindSources();
      return this.humanLoops.respond({ requestId, runId, actorUserId, expectedRevision: revision, value });
    });
    // Recovery Planner `ask_user` is a durable recovery decision, not a
    // replay-safe Step HIL. Persist the validated answer into the recovery
    // ledger first, then let the planner decide whether to resume, revise, or
    // ask again. This keeps the user interaction on the canonical HIL path
    // without silently treating a recovery question as `resume_step`.
    if (request.origin === "recovery") {
      await this.recovery.submitUserResponse(runId, JSON.stringify(response.value));
      // A recovery-review confirmation has two terminal user choices. The
      // negative choice is not missing authorization to retry later: it is an
      // explicit instruction to stop this Run.
      if (request.responseSchema.type === "confirm" && isRejectedRecoveryConfirmation(response.value)) {
        await this.cancel(actorUserId, runId);
        return response;
      }
      this.trackRunContinuation(runId, this.advanceRecovery(actorUserId, runId).catch(async (error) => {
        if (process.env.AGENTLOOP_DEBUG_ERRORS === "1") console.error(error);
        await this.appendRunEvent(runId, {
          type: "human_loop.resume_failed",
          data: { requestId, code: error instanceof AppError ? error.code : "INTERNAL_ERROR" },
        });
      }));
      return response;
    }
    if (request.actionId !== undefined) {
      const action = (await this.actions.list(runId)).find((item) => item.id === request.actionId);
      if (action !== undefined && action.state === "recovery_required") {
        const decision = await this.recovery.submit(runId, {
          actionId: action.id,
          expectedActionRevision: action.revision,
          decision: "resume_step",
          rationale: "A validated Human-in-the-Loop response is available for the interrupted Step.",
          evidenceRefs: [request.id, response.id],
        });
        await this.recovery.admit(decision.id, { kind: "ready_to_resume" });
        this.trackRunContinuation(runId, this.resumeRecovery(actorUserId, runId).catch(async (error) => {
          if (process.env.AGENTLOOP_DEBUG_ERRORS === "1") console.error(error);
          await this.appendRunEvent(runId, {
            type: "human_loop.resume_failed",
            data: { requestId, code: error instanceof AppError ? error.code : "INTERNAL_ERROR" },
          });
        }));
      }
    }
    return response;
  }

  private async resumePlanningRun(actorUserId: string, runId: string, existingLeaseToken?: string): Promise<void> {
    await this.whenExecutionIdle(runId);
    const run = await this.get(actorUserId, runId);
    const recovery = await this.planningRecovery.get(runId);
    if (run.status !== "running" || recovery?.state !== "resuming") return;
    const canonical = await this.canonicalStates.getOptional(runId);
    const storedContext = JSON.parse(recovery.context_json) as PlanningRecoveryContext;
    this.assertPlanningHost(canonical, storedContext);
    const leaseToken = existingLeaseToken ?? randomUUID();
    const leaseDuration = 60_000;
    if (existingLeaseToken === undefined && !await this.planningRecovery.acquireLease(runId, leaseToken, Date.now(), leaseDuration)) return;
    const heartbeat = setInterval(() => {
      void this.planningRecovery.renewLease(runId, leaseToken, Date.now(), leaseDuration).catch(() => false).then((renewed) => {
        if (!renewed) void this.planningRecovery.get(runId).then((state) => {
          if (state?.state === "resuming") this.activeRunControllers.get(runId)?.abort();
        });
      });
    }, 20_000);
    heartbeat.unref();
    try {
      const context = JSON.parse(recovery.context_json) as PlanningRecoveryContext;
      if (context.schema !== "agentloop.planningRecoveryContext/v1" || run.conversationId === undefined) {
        throw new AppError("CONFLICT", "Planning recovery context is invalid", 409);
      }
      const options: ExecuteOptions = {
        allowDangerousTools: run.allowDangerousTools,
        conversationId: run.conversationId,
        ...(run.modelKey === undefined ? {} : { modelKey: run.modelKey }),
        visibleDirectories: [], sourceIds: [], connectorConnectionIds: context.connectorConnectionIds,
      };
      await this.executeInternal(actorUserId, run.input, options, context.conversationEntry, undefined, undefined, undefined, { runId, context, leaseToken });
    } catch (error) {
      const latest = await this.planningRecovery.get(runId);
      if ((await this.runs.get(runId))?.status === "running" && latest?.state === "resuming" && latest.lease_token === leaseToken && (latest.lease_until ?? 0) > Date.now()) {
        await this.terminal.commitStopped({ runId, status: "failed", reasonCode: error instanceof AppError ? error.code : "INTERNAL_ERROR" });
        await this.appendRunEvent(runId, { type: "run.failed", data: { runId, code: error instanceof AppError ? error.code : "INTERNAL_ERROR", message: "Planning recovery could not continue." } });
      }
      throw error;
    } finally {
      clearInterval(heartbeat);
    }
  }

  async hostRun(actorUserId: string, runId: string): Promise<HostRunProjection> {
    return await this.hostRunQueries.read(actorUserId, runId);
  }

  async cancel(actorUserId: string, runId: string): Promise<RunRecord> {
    const run = await this.get(actorUserId, runId);
    if (run.status !== "running") return run;
    await this.assertExecutionOwner(runId);
    const plan = await optionalPlanByRun(this.plans, runId);
    const controller = this.activeRunControllers.get(runId);
    const aborted = controller !== undefined;
    await this.actions.cancelDispatchedForRun(runId);
    if (plan !== undefined) {
      for (const step of plan.steps) {
        if (step.status === "running") await this.plans.failStep(plan.id, step.id, "Run was cancelled by the user");
      }
    }
    await this.terminal.commitStopped({
      runId,
      ...(plan === undefined ? {} : { planId: plan.id }),
      status: "cancelled",
      reasonCode: "user_cancelled",
    });
    await this.appendRunEvent(runId, {
      type: "run.cancellation_requested",
      data: { runId, actorUserId, abortedActiveExecution: aborted },
    });
    await this.appendRunEvent(runId, {
      type: "run.cancelled",
      data: {
        runId,
        ...(plan === undefined ? {} : { planId: plan.id }),
        code: "CANCELLED",
        message: "Run was cancelled by the user",
      },
    });
    controller?.abort();
    return this.get(actorUserId, runId);
  }

  /** Most-recent-first run history for one user, bounded for the conversation list. */
  async list(actorUserId: string, limitValue?: unknown): Promise<RunRecord[]> {
    const limit = optionalPositiveInteger(limitValue, "limit", 200, 500);
    const rows = await this.runs.listByOwner(actorUserId, limit);
    return Promise.all(rows.map((row) => this.toRunRecordWithSources(row)));
  }

  /** Most-recently-updated conversations for one user, for the sidebar. */
  async listConversations(actorUserId: string): Promise<ConversationSummary[]>;
  async listConversations(
    actorUserId: string,
    page: { readonly limit: number; readonly offset: number },
  ): Promise<ConversationListPage>;
  async listConversations(
    actorUserId: string,
    page?: { readonly limit: number; readonly offset: number },
  ): Promise<ConversationSummary[] | ConversationListPage> {
    const rows = await this.runs.listConversationSummaries(
      actorUserId,
      page === undefined ? undefined : { limit: page.limit + 1, offset: page.offset },
    );
    const visibleRows = page === undefined ? rows : rows.slice(0, page.limit);
    const summaries: ConversationSummary[] = [];
    for (const row of visibleRows) {
      const last = await this.runs.lastTopLevelStatus(row.id);
      summaries.push(toConversationSummary(row, row.run_count, last?.status ?? null));
    }
    if (page === undefined) return summaries;
    const hasMore = rows.length > page.limit;
    return {
      conversations: summaries,
      hasMore,
      ...(hasMore ? { nextOffset: page.offset + summaries.length } : {}),
    };
  }

  /** One conversation plus its top-level turns in chronological order. */
  async getConversation(actorUserId: string, conversationId: string): Promise<{
    conversation: ConversationSummary;
    runs: RunRecord[];
  }> {
    const conversation = await this.runs.findConversation(actorUserId, conversationId);
    if (conversation === undefined) throw notFound("Conversation");
    const rows = await this.runs.topLevelRunsInConversation(conversationId);
    const last = await this.runs.lastTopLevelStatus(conversationId);
    return {
      conversation: toConversationSummary(conversation, rows.length, last?.status ?? null),
      runs: await Promise.all(rows.map((row) => this.toRunRecordWithSources(row))),
    };
  }

  async updateConversationVisibleDirectories(
    actorUserId: string,
    conversationId: string,
    paths: unknown,
  ): Promise<ConversationSummary> {
    const visibleDirectories = await resolveVisibleDirectories(parseVisibleDirectoryPaths(paths));
    const row = await this.runs.setConversationVisibleDirectories(
      actorUserId,
      conversationId,
      visibleDirectories.map((item) => item.path),
      Date.now(),
    );
    const last = await this.runs.lastTopLevelStatus(conversationId);
    return toConversationSummary(
      row,
      (await this.runs.topLevelRunsInConversation(conversationId)).length,
      last?.status ?? null,
    );
  }

  async uploadSource(
    actorUserId: string,
    input: { originalName: string; mimeType?: string; content: Buffer; conversationId?: string },
  ): Promise<UploadedSourceSummary> {
    if (input.conversationId !== undefined) {
      const conversation = await this.runs.findConversation(actorUserId, input.conversationId);
      if (conversation === undefined) throw notFound("Conversation");
    }
    return this.sourceIntake.upload({
      ownerUserId: actorUserId,
      originalName: input.originalName,
      mimeType: input.mimeType,
      content: input.content,
      ...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
    });
  }

  async source(actorUserId: string, sourceId: string): Promise<UploadedSourceSummary> {
    return this.sourceIntake.summary(await this.sources.requireByOwner(actorUserId, sourceId));
  }

  async deleteConversation(actorUserId: string, conversationId: string): Promise<void> {
    // Startup recovery is executor-scoped. Deletion must never reconcile other live hosts.
    await this.runs.deleteConversation(actorUserId, conversationId);
  }

  private async resolveConversation(
    actorUserId: string,
    input: string,
    requestedId: string | undefined,
  ): Promise<string> {
    if (requestedId !== undefined) {
      const row = await this.runs.findConversation(actorUserId, requestedId);
      if (row === undefined) throw notFound("Conversation");
      await this.runs.touchConversation(requestedId, Date.now());
      return requestedId;
    }
    const id = randomUUID();
    const now = Date.now();
    await this.runs.insertConversation({ id, ownerUserId: actorUserId, title: titleFromInput(input), createdAt: now });
    return id;
  }

  private async conversationHistory(conversationId: string): Promise<ModelMessage[]> {
    const rows = await this.runs.conversationTranscript(conversationId);
    const messages: ModelMessage[] = [];
    for (const row of rows) {
      messages.push({ role: "user", content: row.input });
      if (row.output !== null) messages.push({ role: "assistant", content: row.output });
    }
    return capConversationHistory(messages);
  }

  private async conversationReusableArtifacts(
    run: ConversationWorkingSetRun,
    events: readonly StoredRunEvent[],
    plan: ExecutionPlan | undefined,
  ): Promise<ConversationReusableArtifact[]> {
    const sourceByPath = artifactSourceByPath(events, await this.actions.list(run.id));
    const artifacts = await collectProcessArtifacts({
      runId: run.id,
      workspaceRoot: this.runWorkspaceRoot(run),
      runCreatedAt: run.createdAt,
      events,
      canonicalState: await this.canonicalStates.getOptional(run.id),
    });
    return artifacts.map((artifact) => {
      const source = artifactSourceForPath(sourceByPath, artifact.path);
      const sourcePlanStep = plan?.steps.find((step) => source?.stepId !== undefined && step.id === source.stepId && step.retiredAt === undefined);
      const sourceSkillIds = sourcePlanStep?.skillIds ?? [];
      const sourceCapabilities = sourcePlanStep?.requiredCapabilities ?? [];
      return {
        runId: run.id,
        path: artifact.path,
        name: artifact.name,
        bytes: artifact.bytes,
        mimeType: artifact.mimeType,
        sourceTool: artifact.sourceTool,
        ...(source?.toolCallId === undefined ? {} : { sourceToolCallId: source.toolCallId }),
        ...(source?.stepId === undefined ? {} : { sourcePlanStepId: source.stepId }),
        ...(sourceSkillIds.length === 0 ? {} : { sourceSkillIds }),
        ...(sourceCapabilities.length === 0 ? {} : { sourceCapabilities }),
        reusable: true,
      };
    });
  }

  private async buildConversationWorkingSet(conversationId: string): Promise<ConversationWorkingSet | undefined> {
    return await this.conversationWorkingSets.build(conversationId);
  }

  private runWorkspaceRoot(run: Pick<RunRecord, "ownerUserId" | "conversationId">): string {
    return this.workspace.forRun(run);
  }

  private async toRunRecordWithSources(row: RunRow): Promise<RunRecord> {
    const sources = await Promise.all(
      (await this.sources.listByRun(row.id)).map((source) => this.sourceIntake.summary(source)),
    );
    const run = toRunRecord(row, sources);
    const pending = row.status === "running" ? await new AssessmentCheckpoints(this.database).pending(row.id) : undefined;
    return pending === undefined ? run : { ...run, assessment: {
      status: "incomplete", label: "评估未完成", checkpointId: pending.id, stepId: pending.checkpoint.stepId,
      candidateOutput: publicDeliveryText(pending.checkpoint.candidate.output), feedback: pending.checkpoint.feedback, retryable: true,
      retrying: pending.retrying,
    } };
  }

  async plan(actorUserId: string, runId: string): Promise<{
    state: "pending" | "available" | "unavailable";
    plan: ExecutionPlan;
    assessments: SkillComplianceAssessment[];
  }> {
    const projection = await this.planQueries.read(actorUserId, runId);
    // Preserve the pre-existing public mutable-array contract without giving
    // callers a reference to the read-model projection's collection.
    return { ...projection, assessments: [...projection.assessments] };
  }

  async roundHistory(actorUserId: string, runId: string): Promise<readonly import("./run-round-repository.ts").RoundHistoryEntry[]> {
    return await this.planQueries.roundHistory(actorUserId, runId);
  }

  async events(actorUserId: string, runId: string): Promise<StoredRunEvent[]> {
    return await this.eventQueries.list(actorUserId, runId);
  }

  async eventsAfter(actorUserId: string, runId: string, afterSeq: number): Promise<StoredRunEvent[]> {
    return await this.eventQueries.listAfter(actorUserId, runId, afterSeq);
  }

  async latestEvent(actorUserId: string, runId: string): Promise<StoredRunEvent | undefined> {
    return await this.eventQueries.latest(actorUserId, runId);
  }

  private async runtimeEvents(runId: string): Promise<StoredRunEvent[]> {
    return await this.eventQueries.storedForRun(runId);
  }

  private async restoreToolResultHandoffs(actorUserId: string, runId: string, planId: string, stepId: string): Promise<void> {
    // Owner, plan and source Step are checked by the existing Result repository.
    const events = await this.runtimeEvents(runId);
    const results = await this.results.listPlanResults({ runId, planId, actorUserId });
    const actions = await this.actions.list(runId);
    for (const event of committedToolHandoffs({ runId, planId, stepId, events, results, actions })) await this.appendRunEvent(runId, event);
  }

  private async outcomeForRun(runId: string): Promise<RuntimeOutcomeProjection | undefined> {
    return await this.outcomeQueries.read(runId);
  }

  /** Enqueue only after the canonical terminal commit has succeeded. */
  private async enqueueMemorySettlement(runId: string, emit?: (event: RuntimeEvent) => Promise<void>): Promise<void> {
    if (this.memory === undefined) return;
    try {
      const outcome = await this.outcomeForRun(runId);
      if (outcome === undefined) throw new AppError("NOT_FOUND", `Run outcome ${runId} is not available for Memory settlement`, 404);
      const terminalCommitRef = memorySettlementCommitRef(runId, outcome);
      const receipt = await this.memory.enqueueSettlement({ runId, terminalCommitRef });
      if (emit !== undefined) await emit({ type: "memory.settlement_enqueued", data: receipt as unknown as Readonly<Record<string, unknown>> });
    } catch (error) {
      if (emit !== undefined) await emit({ type: "memory.settlement_enqueue_failed", data: { runId, message: error instanceof Error ? error.message : String(error) } });
    }
  }

  /**
   * Conversation artifacts are derived from this Run's successful tool
   * receipts and revalidated inside the workspace. Once the conversation
   * candidate is approved, user-facing files are projected as final products;
   * Run Outcome remains a separate control-plane status.
   */
  async processArtifacts(actorUserId: string, runId: string): Promise<ProcessArtifact[]> {
    return await this.artifactQueries.list(actorUserId, runId);
  }

  async readProcessArtifact(actorUserId: string, runId: string, artifactId: string): Promise<{
    artifact: ProcessArtifact;
    content: Buffer;
  }> {
    return await this.artifactQueries.read(actorUserId, runId, artifactId);
  }

  async previewProcessArtifact(actorUserId: string, runId: string, artifactId: string): Promise<ProcessArtifactPreview> {
    return await this.artifactQueries.preview(actorUserId, runId, artifactId);
  }

  private async reviewArtifactContents(actorUserId: string, runId: string,
    snapshot: import("./step-lifecycle.ts").StepReviewSnapshot): Promise<NonNullable<import("../planning/contracts.ts").StepAssessmentInput["reviewContents"]>> {
    return this.selectedArtifactContents(actorUserId, runId, snapshot.targets, () => {
      throw new AppError("STEP_NOT_COMPLETED", "Review artifact changed after its snapshot", 422, {
        origin: "execution_diagnostic", reason: "review_artifact_changed", repairExhausted: true, reviewSnapshot: snapshot,
        failedBoundary: executionStallBoundary(snapshot, snapshot.targets.map(target => target.observedByToolCallId)),
      });
    });
  }

  private async selectedArtifactContents(actorUserId: string, runId: string,
    targets: readonly { readonly path: string; readonly sha256: string }[], onChanged?: () => never): Promise<NonNullable<import("../planning/contracts.ts").StepAssessmentInput["resultContents"]>> {
    const artifacts = await this.processArtifacts(actorUserId, runId);
    const contents: { path: string; sha256: string; content: string; truncated: boolean }[] = [];
    let remaining = 48_000;
    for (const target of targets) {
      const artifact = artifacts.find(item => item.path === target.path && item.sha256 === target.sha256);
      if (!artifact) continue;
      if (remaining <= 0) {
        contents.push({ path: target.path, sha256: target.sha256, content: "", truncated: true });
        continue;
      }
      const { content } = await this.readProcessArtifact(actorUserId, runId, artifact.id);
      if (createHash("sha256").update(content).digest("hex") !== target.sha256) {
        if (onChanged) onChanged();
        throw new AppError("ASSESSMENT_ERROR", "Selected artifact content does not match its registered version", 409);
      }
      const preview = previewProcessArtifactContent(artifact, content);
      const text = preview.kind === "text" ? preview.text : preview.kind === "docx" ? preview.paragraphs.join("\n")
        : preview.kind === "xlsx" ? JSON.stringify(preview.sheets)
        : preview.kind === "pptx" ? JSON.stringify(preview.slides.map(slide => ({ index: slide.index, title: slide.title, paragraphs: slide.paragraphs }))) : "";
      const take = Math.max(0, Math.min(remaining, text.length));
      contents.push({ path: target.path, sha256: target.sha256, content: text.slice(0, take),
        truncated: take < text.length || ("truncated" in preview && preview.truncated === true)
          || preview.kind === "xlsx" && preview.sheets.some(sheet => sheet.truncated) });
      remaining -= take;
    }
    return contents;
  }

  async readCommandOutput(
    actorUserId: string,
    runId: string,
    toolCallId: string,
    stream: "stdout" | "stderr",
  ): Promise<CommandOutputContent> {
    return await this.commandOutputQueries.read(actorUserId, runId, toolCallId, stream);
  }

  async readToolArguments(
    actorUserId: string,
    runId: string,
    toolCallId: string,
  ): Promise<ToolArgumentsContent> {
    return await this.toolArgumentsQueries.read(actorUserId, runId, toolCallId);
  }

  /** Transient observation channel. No durable seq; never use as a replay cursor. */
  subscribeRunProgress(runId: string, listener: (event: LiveRunProgress) => void): () => void {
    let listeners = this.progressListeners.get(runId);
    if (!listeners) { listeners = new Set(); this.progressListeners.set(runId, listeners); }
    listeners.add(listener);
    return () => { listeners!.delete(listener); if (!listeners!.size) this.progressListeners.delete(runId); };
  }

  private publishProgress(runId: string, event: LiveRunProgress): void {
    const projected = publicRunEvent({ ...event, seq: 0 });
    const { seq: _seq, ...progress } = projected;
    for (const listener of [...(this.progressListeners.get(runId) ?? [])]) {
      try { listener(progress); } catch { /* Observers cannot fail execution. */ }
    }
  }

  async flushRunEvents(runId: string): Promise<void> { if (this.eventJournal) await this.eventJournal.flush(); else await this.eventBatchQueue?.flush(runId); }
  async initializeRunEvents(): Promise<void> { await (this.eventJournal?.ready ?? this.eventBatchQueue?.ready); }
  async closeRunEvents(): Promise<void> { this.eventSubscriptions.close(); if (this.eventJournal) await this.eventJournal.close(); else await this.eventBatchQueue?.close(); }

  /** Subscribe to live run events as they are durably appended. */
  subscribeRunEvents(runId: string, listener: (event: LiveRunEvent) => void, afterSeq = 0): () => void {
    return this.eventSubscriptions.subscribe(runId, afterSeq,
      row => {
        const deliver = () => listener(publicRunEvent({ seq: row.seq, type: row.type, data: JSON.parse(row.payload_json), createdAt: row.created_at }));
        if (this.performanceDiagnostics) this.performanceDiagnostics.runWithContext({ runId }, () => this.performanceDiagnostics!.spanSync("event.deliver", { category: "event_callback", eventType: row.type, seq: row.seq }, deliver));
        else deliver();
      },
      poll => this.eventHub.subscribe(runId, poll),
      () => this.publishProgress(runId, { type: "runtime.subscription_failed", createdAt: Date.now(), data: { code: "EVENT_SUBSCRIPTION_FAILED" } }));
  }

  async actionsForRun(actorUserId: string, runId: string): Promise<RuntimeActionRecord[]> {
    return await this.actionQueries.list(actorUserId, runId);
  }

  async recoveryForRun(actorUserId: string, runId: string): Promise<RecoveryDetail> {
    await this.get(actorUserId, runId);
    const state = await this.recovery.state(runId);
    const action = state === undefined
      ? undefined
      : (await this.actions.list(runId)).find((item) => item.id === state.actionId);
    return {
      ...(state === undefined ? {} : { state }),
      ...(action === undefined ? {} : { action }),
      decisions: await this.recovery.list(runId),
      planRevisionAssessments: await this.recovery.planRevisionAssessments(runId),
      userResponses: await this.recovery.userResponses(runId),
    };
  }

  async advanceRecovery(actorUserId: string, runId: string): Promise<RecoveryDetail> {
    await this.get(actorUserId, runId);
    await this.assertExecutionOwner(runId);
    if (this.isRunExecuting(runId)) throw new AppError("CONFLICT", "Run is already executing", 409);
    const controller = new AbortController();
    this.activeRunControllers.set(runId, controller);
    let release!: () => void;
    this.executionIdle.set(runId, new Promise<void>(resolve => { release = resolve; }));
    try {
      return await this.advanceRecoveryOnce(actorUserId, runId);
    } finally {
      if (this.activeRunControllers.get(runId) === controller) this.activeRunControllers.delete(runId);
      this.executionIdle.delete(runId);
      release();
    }
  }

  private async advanceRecoveryOnce(actorUserId: string, runId: string): Promise<RecoveryDetail> {
    const run = await this.get(actorUserId, runId);
    if (run.assessment) throw new AppError("CONFLICT", "Assessment is incomplete; retry the saved assessment instead of replanning", 409);
    if (run.status !== "running") throw new AppError("CONFLICT", "Only a running Run can advance recovery", 409);
    const state = await this.recovery.state(runId);
    if (state === undefined || state.state !== "waiting_recovery") {
      throw new AppError("CONFLICT", "Run is not waiting for a recovery decision", 409);
    }
    const action = (await this.actions.list(runId)).find((item) => item.id === state.actionId);
    if (action === undefined || action.state !== "recovery_required") {
      throw new AppError("CONFLICT", "Recovery Action is no longer available", 409);
    }
    if (action.metadata.reason === "assessment_continuation") {
      const decision = await this.recovery.submit(runId, { actionId: action.id, expectedActionRevision: action.revision,
        decision: "resume_step", rationale: "Continue the remaining Plan after the saved candidate passed assessment.", evidenceRefs: [] });
      await this.recovery.admit(decision.id, { kind: "ready_to_resume" });
      return this.recoveryForRun(actorUserId, runId);
    }

    const currentRound = (await this.rounds.list(runId)).at(-1);
    const existingPlan = currentRound?.status === "planning" && currentRound.planId === undefined
      ? undefined : await optionalPlanByRun(this.plans, runId);
    if (existingPlan === undefined) {
      // No execution graph has been admitted. Continue the saved initial
      // planning transaction, not the Step/Plan revision decision protocol.
      if (action.planId !== undefined || action.stepId !== undefined || (await this.unresolvedUnsafeEffects(runId, undefined)).length) {
        throw new AppError("CONFLICT", "Initial planning cannot replay an Action with unresolved execution effects", 409);
      }
      await this.planningRecovery.resumeInterrupted(runId, this.clock());
      await this.appendRunEvent(runId, { type: "planning.initial.recovery_routed", data: { actionId: action.id,
        boundary: "initial_plan", admittedPlan: false } });
      // advanceRecovery owns the current execution lock. The existing
      // continuation waits for its release before taking the planning lease.
      this.trackRunContinuation(runId, this.resumePlanningRun(actorUserId, runId).catch(async error => {
        await this.appendRunEvent(runId, { type: "planning.resume_failed", data: { code: error instanceof AppError ? error.code : "INTERNAL_ERROR" } });
      }));
      return this.recoveryForRun(actorUserId, runId);
    }
    const actionScope = { planId: action.planId, stepId: action.stepId };
    const model = new ActionTrackedModel(
      this.modelFactory(this.retryReporter(runId), run.modelKey),
      this.actions,
      runId,
      () => actionScope,
      (await this.canonicalStates.getOptional(runId))?.intent.runtimeClock ?? createRuntimeClock(run.createdAt, this.timeZone),
      (await this.canonicalStates.getOptional(runId))?.intent.turnResolution?.temporalScope,
      (await this.canonicalStates.getOptional(runId))?.intent.turnResolution?.recurringTime,
    );
    const currentPlan = existingPlan;
    const events = await this.events(actorUserId, runId);
    const userResponses = await this.recovery.userResponses(runId);
    const canonicalState = await this.canonicalStates.get(runId);
    const failedBoundary = failedBoundaryFromRecoveryAction(action, canonicalState);
    const recoveryResults = currentPlan === undefined ? [] : await this.results.listPlanResults({ runId, planId: currentPlan.id, actorUserId });
    const initialProposal = failedBoundaryRecoveryDecision(
      action,
      currentPlan,
      failedBoundary,
      observedReceiptShapes(events, failedBoundary?.reusableEvidenceRefs ?? []),
      recoveryResults,
      canonicalState,
    );
    const { decision, prepared } = await this.coordinateRecoveryDecision({
      actorUserId, run, action, currentPlan, model, failedBoundary, initialProposal, userResponses,
    });
    try {
      switch (decision.decision) {
        case "resume_step":
          if (action.replayPolicy === "unsafe") {
            throw new AppError("TOOL_POLICY_DENIED", "Unsafe Recovery Action cannot be resumed without explicit new execution", 409);
          }
          await this.recovery.admit(decision.id, { kind: "ready_to_resume" });
          break;
        case "ask_user":
          await this.recovery.admit(decision.id, { kind: "waiting_user", question: decision.question });
          await this.persistRecoveryHumanLoopPause({
            runId,
            ...(currentPlan === undefined ? {} : { planId: currentPlan.id }),
            ...(action.stepId === undefined ? {} : { stepId: action.stepId }),
            actionId: action.id,
            question: decision.question,
            rationale: decision.rationale,
            evidenceRefs: decision.evidenceRefs,
          });
          break;
        case "fail":
          await this.recovery.admit(decision.id);
          await this.terminal.commitStopped({
            runId,
            ...(currentPlan === undefined ? {} : { planId: currentPlan.id }),
            status: "failed",
            reasonCode: "recovery_planner_failed",
          });
          break;
        case "revise_plan":
          await this.applyPlanRevisionRecovery({
            actorUserId, run, action, decision, currentPlan: currentPlan!, model, prepared: prepared!,
            setActionStep: stepId => { actionScope.stepId = stepId; },
          });
          break;
      }
    } catch (error) {
      await this.rejectRecoveryDecision(decision.id, error);
      throw error;
    }
    return this.recoveryForRun(actorUserId, runId);
  }

  async respondRecovery(actorUserId: string, runId: string, responseValue: unknown): Promise<RecoveryDetail> {
    await this.get(actorUserId, runId);
    await this.assertExecutionOwner(runId);
    await this.get(actorUserId, runId);
    const response = requireString(responseValue, "response", { max: 20_000 });
    await this.recovery.submitUserResponse(runId, response);
    return this.recoveryForRun(actorUserId, runId);
  }

  /** Reassess the saved candidate, with authorized history reads only. This
   * entrance never plans, regenerates a reply, executes SQL or advances a leaf. */
  async retryAssessment(actorUserId: string, runId: string): Promise<RunRecord> {
    const run = await this.get(actorUserId, runId);
    await this.assertExecutionOwner(runId);
    if (run.status !== "running" || this.isRunExecuting(runId)) throw new AppError("CONFLICT", "Run cannot retry assessment while executing or terminal", 409);
    const checkpoints = new AssessmentCheckpoints(this.database);
    const pending = await checkpoints.pending(runId);
    if (!pending) throw new AppError("CONFLICT", "Run has no incomplete assessment", 409);
    const token = await checkpoints.claim(runId, pending.id);
    const controller = new AbortController();
    this.activeRunControllers.set(runId, controller);
    let release!: () => void;
    this.executionIdle.set(runId, new Promise<void>(resolve => { release = resolve; }));
    const timer = setInterval(() => { void checkpoints.renew(runId, pending.id, token).catch(error => controller.abort(error)); }, 15_000);
    let checkpointClosed = false;
    const emit = async (event: RuntimeEvent) => {
      controller.signal.throwIfAborted();
      await checkpoints.renew(runId, pending.id, token);
      await this.appendRunEvent(runId, event);
    };
    try {
      const checkpoint = pending.checkpoint;
      const plan = await this.plans.getByRun(runId);
      const catalog = await this.recoveryExecutionCatalog(actorUserId, run);
      const state = catalog.canonicalState;
      if (plan.id !== checkpoint.planId || plan.version !== checkpoint.planVersion
        || state.intent.revision !== checkpoint.intentRevision || state.assessmentMode === "auto_approve"
        || !plan.steps.some(step => step.id === checkpoint.stepId && ["running", "completed"].includes(step.status) && step.retiredAt === undefined)) {
        throw new AppError("CONFLICT", "Saved assessment scope changed; the candidate cannot be approved by assessment-only retry", 409);
      }
      for (const skill of checkpoint.skillHashes) {
        if (!catalog.privateSkills.some(current => current.id === skill.id && current.contentHash === skill.contentHash))
          throw new AppError("CONFLICT", "A saved assessment Skill changed or is unavailable", 409);
      }
      await this.skills.assertIntegrity(catalog.privateSkills.filter(skill => checkpoint.skillHashes.some(saved => saved.id === skill.id)));
      const workspaceRoot = this.runWorkspaceRoot(run);
      const executor = new ComputerExecutor(workspaceRoot);
      for (const object of checkpoint.candidate.fullDecisionView?.workProducts.objects ?? []) {
        if (object.presence !== "present" || !object.sha256 || object.registeredArtifactRefs?.length) continue;
        const current = await executor.inspectFile(object.path).catch(() => undefined);
        if (!current || current.sha256 !== object.sha256) throw new AppError("CONFLICT", "Saved workspace evidence changed; assessment-only retry cannot refresh it", 409);
      }
      // Snapshots remain immutable; a claim about current workspace bytes
      // cannot reuse an earlier hash after an external edit.
      for (const target of checkpoint.candidate.reviewSnapshot?.targets ?? []) {
        const current = await executor.inspectFile(target.path).catch(() => undefined);
        if (!current || current.sha256 !== target.sha256) throw new AppError("CONFLICT", "Saved assessment artifact changed; refresh its evidence before retry", 409);
      }
      const step = plan.steps.find(step => step.id === checkpoint.stepId)!;
      if (step.status === "completed" && (step.evidence?.candidateOutput !== checkpoint.candidate.output
        || !(await this.plans.assessments(plan.id)).filter(assessment => assessment.stepId === step.id).at(-1)?.approved))
        throw new AppError("CONFLICT", "Published Step does not match the saved assessed candidate", 409);
      if (step.executionBinding.evaluationContract) await assertCurrentArtifactBytes(step.executionBinding.evaluationContract, {
        candidateOutput: checkpoint.candidate.output, deliveryCandidate: checkpoint.candidate.deliveryCandidate,
        toolCalls: checkpoint.candidate.toolEvidence, modelSteps: checkpoint.candidate.modelSteps,
      }, executor, async artifact => (await this.artifactRegistrations.assessmentSnapshots(actorUserId, runId))
        .some(snapshot => snapshot.path === artifact.path && snapshot.sha256 === artifact.sha256 && snapshot.integrity === "verified"));
      const grant = createCapabilityGrant({ actorUserId, runId, depth: run.depth, workspaceRoot,
        ...(run.conversationId === undefined ? {} : { conversationId: run.conversationId }),
        visibleDirectories: catalog.visibleDirectories, uploadedSources: catalog.sources,
        allowedToolNames: [...catalog.availableToolNames], allowedSkillIds: catalog.privateSkills.map(skill => skill.id) });
      const model = new ActionTrackedModel(this.modelFactory(this.retryReporter(runId), run.modelKey), this.actions, runId,
        () => ({ planId: plan.id, stepId: checkpoint.stepId }), state.intent.runtimeClock,
        state.intent.turnResolution?.temporalScope, state.intent.turnResolution?.recurringTime);
      await emit({ type: "assessment.retry.started", data: { checkpointId: pending.id, planId: plan.id, stepId: checkpoint.stepId } });
      const assessedPlan = step.status === "completed" ? plan : await this.executePlanStepsOnce({ actorUserId, runId, plan, canonicalState: state,
        privateSkills: catalog.privateSkills, rootGrant: grant, model, assessor: this.assessorFactory(model),
        defaultAssessmentPolicyEnabled: false, registry: new ToolRegistry(catalog.allTools, { plugins: this.toolExecutionPlugins }),
        visibleDirectories: catalog.visibleDirectories, sources: catalog.sources, emit, signal: controller.signal,
        assessmentRetry: checkpoint, onStepChanged: () => {} });
      await checkpoints.renew(runId, pending.id, token);
      clearInterval(timer);
      await checkpoints.complete(runId, pending.id, token);
      checkpointClosed = true;
      if (isPlanLeafComplete(assessedPlan)) {
        const output = finalPlanOutput(assessedPlan, await this.canonicalStates.get(runId));
        const reasonCode = await commitCompletedPlan(this.terminal, await this.plans.assessments(plan.id), assessedPlan, runId, output);
        await this.appendRunEvent(runId, { type: "terminal.delivery_committed", data: { runId, planId: plan.id, output, reasonCode } });
        await this.appendRunEvent(runId, { type: "run.completed", data: { runId, planId: plan.id, output, assessmentRetried: true } });
      } else {
        const next = this.scheduler.nextReady(assessedPlan);
        await this.actions.requireRecoveryReview({ runId, planId: plan.id, stepId: next?.id, reason: "assessment_continuation", replayPolicy: "safe" });
      }
      await this.appendRunEvent(runId, { type: "assessment.retry.completed", data: { checkpointId: pending.id, approved: true } });
      return this.get(actorUserId, runId);
    } catch (error) {
      clearInterval(timer);
      if (!(error instanceof AppError && error.details?.assessmentCompleted === true)) await checkpoints.release(runId, pending.id, token);
      if (error instanceof AppError && error.details?.assessmentIncomplete === true) {
        await this.appendRunEvent(runId, { type: "assessment.retry.interrupted", data: {
          checkpointId: pending.id, message: "评估未完成，候选答案与证据已保留，可再次只重试评估。",
        } });
        return this.get(actorUserId, runId);
      }
      if (checkpointClosed && (await this.get(actorUserId, runId)).status === "running") {
        await checkpoints.save(runId, { ...pending.checkpoint, feedback: error instanceof Error ? error.message : "Assessment completion interrupted" });
      }
      if (error instanceof AppError && error.details?.assessmentCompleted === true) {
        clearInterval(timer);
        await checkpoints.complete(runId, pending.id, token);
        await this.plans.failStep(pending.checkpoint.planId, pending.checkpoint.stepId, error.message);
        const output = "评估未通过，以下为未获确认的候选答案：\n\n" + pending.checkpoint.candidate.output;
        await this.terminal.commitStopped({ runId, planId: pending.checkpoint.planId, status: "failed", reasonCode: error.code, output });
        await this.appendRunEvent(runId, { type: "run.failed", data: { runId, code: error.code, message: error.message, output } });
        return this.get(actorUserId, runId);
      }
      await this.appendRunEvent(runId, { type: "assessment.retry.interrupted", data: { checkpointId: pending.id,
        message: error instanceof Error ? error.message : "Assessment retry interrupted" } });
      throw error;
    } finally {
      clearInterval(timer);
      await checkpoints.release(runId, pending.id, token);
      if (this.activeRunControllers.get(runId) === controller) this.activeRunControllers.delete(runId);
      this.executionIdle.delete(runId);
      release();
    }
  }

  async resumeRecovery(actorUserId: string, runId: string): Promise<RunRecord> {
    await this.get(actorUserId, runId);
    if (await new AssessmentCheckpoints(this.database).pending(runId)) return this.retryAssessment(actorUserId, runId);
    await this.assertExecutionOwner(runId);
    const run = await this.get(actorUserId, runId);
    if (run.status !== "running") throw new AppError("CONFLICT", "Only a running Run can resume recovery", 409);
    const state = await this.recovery.state(runId);
    if (state?.state !== "ready_to_resume") {
      throw new AppError("CONFLICT", "Run is not ready to resume", 409);
    }
    const action = (await this.actions.list(runId)).find((item) => item.id === state.actionId);
    if (
      action === undefined
      || action.state !== "recovery_required"
      || (action.replayPolicy !== "safe" && action.replayPolicy !== "idempotent")
      || action.planId === undefined
      || action.stepId === undefined
    ) {
      throw new AppError("TOOL_POLICY_DENIED", "Recovery Action cannot be resumed as a safe Plan step", 409);
    }
    const plan = await this.plans.getByRun(runId);
    if (plan.id !== action.planId) throw new AppError("CONFLICT", "Recovery Action belongs to a different Plan", 409);
    const targetStep = plan.steps.find((step) => step.id === action.stepId);
    if (targetStep === undefined || targetStep.retiredAt !== undefined || (targetStep.status !== "running"
      && !(targetStep.status === "pending" && action.metadata.reason === "assessment_continuation"))) {
      throw new AppError("CONFLICT", "Recovery Action does not target a running effective Plan step", 409);
    }
    const runWorkspaceRoot = run.conversationId === undefined
      ? await this.workspace.ensureOwnerWorkspace(run.ownerUserId)
      : await this.workspace.ensureConversationWorkspace(run.ownerUserId, run.conversationId);

    await this.restoreToolResultHandoffs(actorUserId, runId, plan.id, targetStep.id);
    const transcript = reconstructRecoveryTranscript({
      userInput: run.input,
      stepId: targetStep.id,
      events: await this.resolveToolArgumentReferences(await this.runtimeEvents(runId)),
    });
    const privateSkills = await this.skills.resolveForConversation(actorUserId);
    const visibleDirectories = await this.runs.visibleDirectoriesForRun(runId);
    const sources = (await this.sources.listByRun(runId)).map(sourceSummary);
    const allTools = composeRunTools({
      coreTools: this.coreTools,
      sourceRepository: this.sources,
      privateSkills,
      visibleDirectories,
      uploadedSources: sources,
      additionalTools: await this.connectorToolsForRun({
        runId,
        actorUserId,
        conversationId: run.conversationId,
        connectionIds: this.connectorConnectionIdsByRunId.get(runId) ?? [],
      }),
    });
    assertNoDuplicateTools(allTools);
    const canonicalState = await this.canonicalStates.get(runId);
    const allowedToolNames = toolNamesForConversationMode(canonicalState.intent.turnResolution?.mode, allTools
      .map((tool) => tool.name)
      .filter((name) => run.allowDangerousTools || !DANGEROUS_COMPUTER_TOOL_NAMES.has(name)));
    const rootGrant = createCapabilityGrant({
      actorUserId,
      runId,
      ...(run.conversationId === undefined ? {} : { conversationId: run.conversationId }),
      depth: run.depth,
      workspaceRoot: runWorkspaceRoot,
      visibleDirectories,
      uploadedSources: sources,
      allowedToolNames,
      allowedSkillIds: privateSkills.map((skill) => skill.id),
    });
    const actionScope: { planId?: string; stepId?: string } = { planId: plan.id, stepId: targetStep.id };
    const model = new ActionTrackedModel(
      this.modelFactory(this.retryReporter(runId), run.modelKey),
      this.actions,
      runId,
      () => actionScope,
      (await this.canonicalStates.getOptional(runId))?.intent.runtimeClock ?? createRuntimeClock(run.createdAt, this.timeZone),
      (await this.canonicalStates.getOptional(runId))?.intent.turnResolution?.temporalScope,
      (await this.canonicalStates.getOptional(runId))?.intent.turnResolution?.recurringTime,
    );
    const assessor = this.assessorFactory(model);
    const emit = async (event: RuntimeEvent): Promise<void> => this.appendRunEvent(runId, event);
    let resumeStarted = false;
    try {
      await this.recovery.beginResume(runId, action.id);
      resumeStarted = true;
      const resumedPlan = await this.executePlanSteps({
        actorUserId,
        runId,
        privateSkills,
        rootGrant,
        plan,
        canonicalState,
        model,
        assessor,
        defaultAssessmentPolicyEnabled: this.defaultAssessmentPolicyEnabled,
        registry: new ToolRegistry(allTools, { plugins: this.toolExecutionPlugins }),
        emit,
        visibleDirectories,
        sources,
        ...(run.conversationId === undefined
          ? {}
          : { conversationHistory: await this.conversationHistory(run.conversationId) }),
        initialRecovery: {
          resumeStepId: targetStep.id,
          steps: new Map([[targetStep.id, transcript]]),
        },
        onStepChanged: (stepId) => { actionScope.stepId = stepId; },
      });
      const completion = await this.finishPlanAfterInputs(actorUserId, runId, resumedPlan, emit);
      if (completion.nextRound) {
        if (action.kind === "recovery_review") await this.actions.resolveRecoveryReview(action.id);
        return this.get(actorUserId, runId);
      }
      const { output, reasonCode } = completion;
      // The answered HIL and its recovery review describe the same completed
      // continuation. Close the review before projecting completion so no
      // stale recovery state can be mistaken for an outstanding HIL.
      if (action.kind === "recovery_review") await this.actions.resolveRecoveryReview(action.id);
      await emit({
        type: "terminal.delivery_committed",
        data: { runId, planId: resumedPlan.id, output, reasonCode, recovered: true },
      });
      await emit({ type: "run.completed", data: { runId, planId: resumedPlan.id, output, recovered: true } });
      return this.get(actorUserId, runId);
    } catch (error) {
      if (resumeStarted && (await this.get(actorUserId, runId)).status === "running") {
        if (error instanceof AppError && error.details?.reason === 'tool_result_handoff_failed') {
          if (action.kind === 'recovery_review') await this.actions.resolveRecoveryReview(action.id);
          if (await this.pauseToolResultHandoffRecovery({ runId, planId: plan.id, stepId: actionScope.stepId, error }))
            return this.get(actorUserId, runId);
        }
        if (await this.repairFailedExecution({
          actorUserId, runId, planId: plan.id, stepId: actionScope.stepId, error,
          completedRecoveryActionId: action.kind === "recovery_review" ? action.id : undefined,
        })) return this.get(actorUserId, runId);
        if (error instanceof CompletionFailure) {
          const output = await error.report();
          if ((await this.get(actorUserId, runId)).status !== "running") return this.get(actorUserId, runId);
          await this.terminal.commitStopped({ runId, planId: plan.id, status: "failed", reasonCode: error.code, output });
          await emit({ type: "run.failed", data: { runId, planId: plan.id, code: error.code, message: error.message, output, recovered: true } });
          return this.get(actorUserId, runId);
        }
        if (error instanceof AppError && error.code === "HUMAN_LOOP_REQUIRED" && actionScope.stepId !== undefined) {
          await this.persistHumanLoopPause({
            runId,
            planId: plan.id,
            stepId: actionScope.stepId,
            requirement: error.details?.requirement,
            sourceToolCallId: error.details?.sourceToolCallId,
            emit,
            completedRecoveryActionId: action.kind === "recovery_review" ? action.id : undefined,
          });
          return this.get(actorUserId, runId);
        }
        if (error instanceof AppError && error.code === "ASSESSMENT_ERROR") {
          // A terminal protocol violation is not unanswered user input. Do
          // not restore the answered-HIL recovery review and mislabel it as a
          // HIL resume failure.
          await this.terminal.commitStopped({
            runId,
            planId: plan.id,
            status: "failed",
            reasonCode: error.code,
          });
          await emit({ type: "run.failed", data: { runId, planId: plan.id, code: error.code, message: error.message, recovered: true } });
          return this.get(actorUserId, runId);
        }
        const reason = error instanceof AppError ? error.code : "INTERNAL_ERROR";
        await this.recovery.restoreRecovery(runId, action.id, reason);
      }
      throw error;
    }
  }

  /**
   * A Human-in-the-Loop pause is a durable Runtime state. Both the initial
   * execution and a resumed Step use this path so a later pause is not reduced
   * to a recovery error with no request the user can answer.
   */
  private async persistHumanLoopPause(input: {
    readonly runId: string;
    readonly planId: string;
    readonly stepId: string;
    readonly requirement: unknown;
    readonly sourceToolCallId: unknown;
    readonly emit: (event: RuntimeEvent) => Promise<void>;
    /** The resumed Recovery Action that this newly requested pause supersedes. */
    readonly completedRecoveryActionId?: string;
  }): Promise<void> {
    if (input.requirement === undefined || typeof input.requirement !== "object" || Array.isArray(input.requirement)) {
      throw new AppError("INTERNAL_ERROR", "Human-in-the-Loop request was not structured", 500);
    }
    const actionInput = {
      runId: input.runId,
      planId: input.planId,
      stepId: input.stepId,
      metadata: { sourceToolCallId: input.sourceToolCallId },
    };
    const action = input.completedRecoveryActionId === undefined
      ? await this.actions.requireHumanLoopResume(actionInput)
      : await this.actions.replaceRecoveryReviewWithHumanLoopResume({
        ...actionInput,
        previousActionId: input.completedRecoveryActionId,
      });
    const request = await this.humanLoops.create({
      ...(input.requirement as HumanLoopRequirement),
      runId: input.runId,
      planId: input.planId,
      stepId: input.stepId,
      actionId: action.id,
      origin: "tool",
    });
    // Carry the persisted request snapshot so an active SSE connection (and
    // durable replay) can render the required interaction without a second
    // best-effort lookup.
    await input.emit({
      type: "run.waiting_user",
      data: {
        runId: input.runId,
        planId: input.planId,
        stepId: input.stepId,
        requestId: request.id,
        kind: request.kind,
        request,
      },
    });
  }

  /**
   * Recovery Planner questions use the same durable HIL request contract as
   * tool-originated pauses. Recovery state remains authoritative for the
   * planner, while the request snapshot gives the browser a typed action and
   * a revisioned response path.
   */
  private async persistRecoveryHumanLoopPause(input: {
    readonly runId: string;
    readonly planId?: string;
    readonly stepId?: string;
    readonly actionId: string;
    readonly question?: string;
    readonly rationale: string;
    readonly evidenceRefs: readonly string[];
  }): Promise<void> {
    const request = await this.humanLoops.create({
      runId: input.runId,
      ...(input.planId === undefined ? {} : { planId: input.planId }),
      ...(input.stepId === undefined ? {} : { stepId: input.stepId }),
      actionId: input.actionId,
      origin: "recovery",
      kind: "approval",
      title: "需要确认恢复操作",
      prompt: input.question ?? "Runtime 需要你的确认才能继续恢复此 Run。",
      rationale: input.rationale,
      // The recovery decision remains the complete audit record. A HIL
      // request is an interactive projection with a stricter reference
      // contract, so it must never turn an otherwise valid recovery into a
      // malformed control signal merely because the evidence set is large.
      evidenceRefs: boundedHumanLoopEvidenceRefs(input.evidenceRefs),
      responseSchema: {
        type: "confirm",
        acceptLabel: "确认并继续",
        rejectLabel: "拒绝并停止",
      },
      resume: { mode: "recovery_review", ...(input.stepId === undefined ? {} : { targetStepId: input.stepId }) },
    });
    await this.appendRunEvent(input.runId, {
      type: "run.waiting_user",
      data: {
        runId: input.runId,
        ...(input.planId === undefined ? {} : { planId: input.planId }),
        ...(input.stepId === undefined ? {} : { stepId: input.stepId }),
        actionId: input.actionId,
        requestId: request.id,
        kind: request.kind,
        request,
      },
    });
  }

  toolCatalog(): RuntimeToolCapability[] {
    return [...this.coreTools.map((tool) => ({
      name: tool.name,
      dangerous: DANGEROUS_COMPUTER_TOOL_NAMES.has(tool.name),
      description: tool.description, scope: "run" as const, availability: "registered" as const,
    })), DELIVERY_BINDING_CAPABILITY];
  }

  /**
   * Reconcile interrupted work. Multi-Runtime Hosts pass their durable
   * executor-owned Run IDs; the single-process app omits the scope and keeps
   * the historical global reconciliation behavior.
   */
  async reconcileInterruptedRuns(runIds?: readonly string[]): Promise<number> {
    const scopedRunIds = await this.recoveryScope(runIds);
    if (scopedRunIds !== undefined && scopedRunIds.length === 0) return 0;
    let reconciled = 0;
    const pausedAssessments: Array<{ run_id: string; owner_user_id: string; metadata_json: string }> = [];
    for (const run of await this.runningRunRows(scopedRunIds)) {
      const recovery = (await this.database.records.find("run_recovery_states", { run_id: run.id, state: "waiting_recovery" }))[0];
      if (!recovery) continue;
      const action = (await this.database.records.find("runtime_actions", { id: recovery.action_id, state: "recovery_required" }))[0];
      if (action) pausedAssessments.push({ run_id: run.id, owner_user_id: run.owner_user_id, metadata_json: action.metadata_json });
    }
    for (const paused of pausedAssessments) {
      if (stringField(JSON.parse(paused.metadata_json) as unknown, "reason") !== "assessment_failed_boundary") continue;
      try {
        await this.advanceRecovery(paused.owner_user_id, paused.run_id);
      } catch (error) {
        const run = await this.get(paused.owner_user_id, paused.run_id);
        if (run.status === "running") {
          let plan: ExecutionPlan | undefined;
          try {
            plan = await this.plans.getByRun(paused.run_id);
          } catch (planError) {
            if (!(planError instanceof AppError) || planError.code !== "NOT_FOUND") throw planError;
          }
          const code = error instanceof AppError ? error.code : "ASSESSMENT_REPAIR_FAILED";
          await this.terminal.commitStopped({
            runId: paused.run_id,
            ...(plan === undefined ? {} : { planId: plan.id }),
            status: "failed",
            reasonCode: code,
          });
          await this.appendRunEvent(paused.run_id, {
            type: "run.failed",
            data: {
              runId: paused.run_id,
              ...(plan === undefined ? {} : { planId: plan.id }),
              code,
              message: error instanceof Error ? error.message : "Assessment repair failed",
            },
          });
        }
      }
      reconciled += 1;
    }
    reconciled += await this.reconcilePlanningRecoveries(scopedRunIds);
    const interrupted = await this.actions.reconcileRunningRuns(scopedRunIds);
    for (const item of interrupted) {
      const run = await this.runs.get(item.runId);
      if (run === undefined || run.status !== "running") continue;
      const savedAssessment = await new AssessmentCheckpoints(this.database).pending(item.runId);
      const interruptedAction = item.actionId === undefined ? undefined : (await this.actions.list(item.runId)).find(action => action.id === item.actionId);
      if (savedAssessment && interruptedAction?.replayPolicy === "safe" && interruptedAction.metadata.phase === "assessment"
        && interruptedAction.planId === savedAssessment.checkpoint.planId && interruptedAction.stepId === savedAssessment.checkpoint.stepId) {
        await this.appendRunEvent(item.runId, { type: "assessment.retry.interrupted", data: {
          checkpointId: savedAssessment.id, message: "Assessment worker was interrupted; the saved candidate remains available for assessment-only retry.",
        } });
        reconciled += 1;
        continue;
      }
      let plan: ExecutionPlan | undefined;
      try {
        plan = await this.plans.getByRun(item.runId);
      } catch (error) {
        if (!(error instanceof AppError) || error.code !== "NOT_FOUND") throw error;
      }
      const events = await this.events(run.owner_user_id, item.runId);
      const checkpoint = await this.checkpoints.create({
        runId: item.runId,
        ...(plan === undefined ? {} : { planId: plan.id }),
        ...(item.actionId === undefined ? {} : { actionId: item.actionId }),
        snapshot: {
          schema: "agentloop.runCheckpoint/v1",
          reason: "execution_authority_lost",
          interruption: item,
          ...(plan === undefined ? {} : { plan }),
          lastEventSeq: events.at(-1)?.seq ?? 0,
          confirmedActionIds: (await this.actions.list(item.runId))
            .filter((action) => action.state === "succeeded")
            .map((action) => action.id),
        },
      });
      await this.terminal.commitStopped({
        runId: item.runId,
        ...(plan === undefined ? {} : { planId: plan.id }),
        status: "failed",
        reasonCode: "EXECUTION_AUTHORITY_LOST",
      });
      this.activeRunControllers.get(item.runId)?.abort();
      await this.appendRunEvent(item.runId, {
        type: "run.checkpoint_created",
        data: { runId: item.runId, checkpointId: checkpoint.id, reason: checkpoint.reason },
      });
      await this.appendRunEvent(item.runId, {
        type: "run.failed",
        data: {
          runId: item.runId,
          ...(plan === undefined ? {} : { planId: plan.id }),
          code: "EXECUTION_AUTHORITY_LOST",
          message: "Runtime execution authority was lost; start a new Run from the persisted checkpoint.",
          checkpointId: checkpoint.id,
        },
      });
      reconciled += 1;
    }
    return reconciled + await this.reconcileRunInputs(scopedRunIds);
  }

  async reconcileRunInputs(runIds?: readonly string[]): Promise<number> {
    const scopedRunIds = await this.recoveryScope(runIds);
    if (scopedRunIds?.length === 0) return 0;
    let reconciled = 0;
    const pending: RunRow[] = [];
    for (const run of await this.runningRunRows(scopedRunIds)) {
      const control = (await this.database.records.find("run_input_controls", { run_id: run.id }))[0];
      if (control && control.received_seq > control.consumed_seq && (control.lease_until === null || control.lease_until <= Date.now())) pending.push(run);
    }
    for (const run of pending) {
      if (this.isRunExecuting(run.id) || !await this.humanLoops.hasOpen(run.id)) continue;
      try { await this.drainPausedInputs(run.owner_user_id, run.id); reconciled++; }
      catch (error) {
        if (error instanceof AppError && error.code === "CANCELLED") await this.cancel(run.owner_user_id, run.id);
        else await this.appendRunEvent(run.id, { type: "run.input.processing_failed", data: { code: error instanceof AppError ? error.code : "INTERNAL_ERROR" } });
      }
    }
    return reconciled;
  }

  async reconcilePlanningRecoveries(runIds?: readonly string[]): Promise<number> {
    const scopedRunIds = await this.recoveryScope(runIds);
    if (scopedRunIds !== undefined && scopedRunIds.length === 0) return 0;
    let reconciled = 0;
    const interruptedPlanning: Array<{ run_id: string; owner_user_id: string }> = [];
    for (const run of await this.runningRunRows(scopedRunIds)) {
      const recovery = (await this.database.records.find("run_planning_recovery", { run_id: run.id, state: "resuming" }))[0];
      if (recovery && (recovery.lease_until === null || recovery.lease_until <= Date.now())) interruptedPlanning.push({ run_id: run.id, owner_user_id: run.owner_user_id });
    }
    for (const item of interruptedPlanning) {
      if (this.activeRunControllers.has(item.run_id)) continue;
      const now = Date.now();
      const active = (await this.database.records.find("runtime_actions", { run_id: item.run_id, state: "dispatched" }))
        .find(row => Number(row.deadline_at) > now && Number(row.lease_until) > now);
      if (active !== undefined) continue;
      await this.database.records.update("runtime_actions", { run_id: item.run_id, state: "dispatched", plan_id: null }, row =>
        (row.kind === "planning" || row.kind === "model_turn") && ((row.deadline_at !== null && row.deadline_at <= now) || (row.lease_until !== null && row.lease_until <= now)) ?
          { state: "failed" as const, error_code: "PLANNING_RETRY_INTERRUPTED", effect_state: "unknown" as const, lease_until: null, revision: row.revision + 1, updated_at: now, closed_at: now } : undefined);
      void this.resumePlanningRun(item.owner_user_id, item.run_id).catch((error) => {
        if (process.env.AGENTLOOP_DEBUG_ERRORS === "1") console.error(error);
      });
      reconciled += 1;
    }
    return reconciled;
  }

  private async runningRunRows(runIds?: readonly string[]): Promise<RunRow[]> {
    return runIds === undefined ? await this.database.records.find("runs", { status: "running" }) :
      (await Promise.all(runIds.map(id => this.database.records.find("runs", { id, status: "running" })))).flat();
  }

  private async connectorToolsForRun(input: {
    readonly runId: string;
    readonly actorUserId: string;
    readonly conversationId?: string;
    readonly connectionIds: readonly string[];
  }): Promise<readonly RuntimeTool<unknown>[]> {
    if (this.runToolProvider === undefined) return [];
    const connectionIds = input.connectionIds.length > 0
      ? input.connectionIds
      : await this.connectorConnectionIdsFromEvents(input.runId);
    if (connectionIds.length === 0) return [];
    return await this.runToolProvider.resolve({ ...input, connectionIds });
  }

  private async connectorConnectionIdsFromEvents(runId: string): Promise<readonly string[]> {
    const started = (await this.runtimeEvents(runId)).find((event) => event.type === "run.started");
    const raw = started?.data.connectorConnectionIds;
    if (!Array.isArray(raw)) return [];
    return raw.filter((value): value is string => typeof value === "string");
  }

  private resolveRunModelKey(requestedModelKey: string | undefined): string | undefined {
    if (this.requireExplicitModel && (requestedModelKey === undefined || requestedModelKey.trim().length === 0)) {
      throw new AppError("BAD_REQUEST", "model_required", 400);
    }
    const modelKey = requestedModelKey ?? this.defaultModelKey;
    if (modelKey === undefined) return undefined;
    if (this.allowedModelKeys !== undefined && !this.allowedModelKeys.has(modelKey)) {
      throw new AppError("BAD_REQUEST", `Unknown modelKey: ${modelKey}`, 400);
    }
    return modelKey;
  }

  private async executeInternal(
    actorUserId: string,
    input: string,
    executeOptions: ExecuteOptions,
    conversationEntry: boolean,
    onRunStarted?: (run: RunRecord) => void,
    continuation?: ContinuationOptions,
    persistence?: RunStartPersistence,
    resumePlanning?: { readonly runId: string; readonly context: PlanningRecoveryContext; readonly leaseToken: string },
  ): Promise<RunRecord> {
    const runId = resumePlanning?.runId ?? randomUUID();
    const diagnostics = this.performanceDiagnostics ?? currentRuntimePerformanceDiagnostics();
    const run = async () => await withRuntimePerformanceContext({ runId }, async () => {
      try {
        return await runtimePerformanceSpan("run.total", { category: "run" }, async () =>
          await this.executeInternalWithDiagnostics(
            actorUserId, input, executeOptions, conversationEntry, onRunStarted, continuation, persistence, resumePlanning, runId,
          ));
      } finally {
        await this.eventBatchQueue?.release(runId);
        await diagnostics?.finishRun(runId, {
          kernelVersion: "0.1.0",
          ...(this.database.diagnostics?.() ?? {}),
          ...(executeOptions.modelKey === undefined ? {} : { modelKey: executeOptions.modelKey }),
          evidenceBoundary: "inclusive_client_and_runtime_spans;overlap_and_backpressure_are_not_subtracted_as_pure_provider_or_tool_time",
        });
      }
    });
    return diagnostics === undefined ? await run() : await diagnostics.runWithContext({ runId }, run);
  }

  /** Flushes only the independent performance channel; formal Runtime persistence is unchanged. */
  async closePerformanceDiagnostics(): Promise<void> {
    await this.performanceDiagnostics?.close();
  }

  private async executeInternalWithDiagnostics(
    actorUserId: string,
    input: string,
    executeOptions: ExecuteOptions,
    conversationEntry: boolean,
    onRunStarted?: (run: RunRecord) => void,
    continuation?: ContinuationOptions,
    persistence?: RunStartPersistence,
    resumePlanning?: { readonly runId: string; readonly context: PlanningRecoveryContext; readonly leaseToken: string },
    assignedRunId?: string,
  ): Promise<RunRecord> {
    const runId = resumePlanning?.runId ?? assignedRunId ?? randomUUID();
    const runController = new AbortController();
    const modelKey = this.resolveRunModelKey(executeOptions.modelKey);
    const requestedVisibleDirectories = await resolveVisibleDirectories(executeOptions.visibleDirectories);
    const conversationId = resumePlanning === undefined
      ? await this.resolveConversation(actorUserId, input, executeOptions.conversationId)
      : requireString(executeOptions.conversationId, "conversationId");
    const conversation = await this.runs.findConversation(actorUserId, conversationId);
    if (conversation === undefined) throw notFound("Conversation");
    const boundVisibleDirectories = resumePlanning === undefined
      ? await resolveVisibleDirectories(conversationVisibleDirectoryPaths(conversation))
      : await this.runs.visibleDirectoriesForRun(runId);
    const visibleDirectories = mergeVisibleDirectories(boundVisibleDirectories, requestedVisibleDirectories);
    if (resumePlanning === undefined && requestedVisibleDirectories.length > 0) {
      await this.runs.setConversationVisibleDirectories(
        actorUserId,
        conversationId,
        visibleDirectories.map((item) => item.path),
        Date.now(),
      );
    }
    const runWorkspaceRoot = conversationId === undefined
      ? await this.workspace.ensureOwnerWorkspace(actorUserId)
      : await this.workspace.ensureConversationWorkspace(actorUserId, conversationId);
    const conversationHistory = resumePlanning !== undefined ? resumePlanning.context.conversationHistory : conversationId === undefined
      ? undefined
      : await this.conversationHistory(conversationId);
    const conversationWorkingSet = resumePlanning !== undefined ? resumePlanning.context.conversationWorkingSet : conversationId === undefined
      ? undefined
      : await this.buildConversationWorkingSet(conversationId);
    const createdAt = this.clock();
    const runtimeClock = resumePlanning?.context.runtimeClock ?? createRuntimeClock(createdAt, this.timeZone);
    let availableSources: UploadedSourceSummary[] = [];
    let planningRecoveryContext!: PlanningRecoveryContext;
    if (resumePlanning === undefined) await this.database.transaction(async () => {
      await this.runs.insertRun({
        id: runId,
        ownerUserId: actorUserId,
        conversationId,
        ...(continuation === undefined ? {} : {
          parentRunId: continuation.parentRunId,
          depth: continuation.depth,
        }),
        allowDangerousTools: executeOptions.allowDangerousTools,
        ...(modelKey === undefined ? {} : { modelKey }),
        input,
        createdAt,
      });
      await this.rounds.createInitial(runId, createdAt);
      await this.sources.bindRunSources({
        ownerUserId: actorUserId,
        conversationId,
        runId,
        sourceIds: executeOptions.sourceIds,
        createdAt,
      });
      await this.runs.bindRunVisibleDirectories({ runId, visibleDirectories });
      availableSources = mergeUploadedSources(await Promise.all(
        (await this.sources.listForConversation(actorUserId, conversationId)).map((row) => this.sourceIntake.summary(row)),
      ));
      planningRecoveryContext = {
        schema: "agentloop.planningRecoveryContext/v1", conversationEntry, runtimeClock,
        ...(this.progressivePlanning ? { progressivePlanning: { ...this.progressivePlanning } } : {}),
        executionProtocol: { planningDraft: this.planningDraftProtocol, stepCandidateControl: this.stepCandidateControl,
          ...(this.deferLocalDecisions ? { localDecisions: "deferred-v1" as const } : {}),
          ...(this.domainContextMode === "focused" ? { domainContext: { mode: "focused-v1" as const,
            extensionId: this.domainContextProvider!.extensionId } } : {}),
          ...(this.assessmentProtocol === "legacy" ? {} : { assessment: "result-context-v1" as const }),
          ...(this.stepCandidateControl ? { candidateDeliveries: "artifact-ref-v1" as const } : {}),
          ...(this.progressivePlanning === undefined ? {} : { planAdmission: "progressive-v1" as const }) },
        ...(conversationHistory === undefined ? {} : { conversationHistory }),
        ...(conversationWorkingSet === undefined ? {} : { conversationWorkingSet }),
        sourceIds: availableSources.map((source) => source.id),
        sourceVersions: availableSources.map((source) => ({ id: source.id, sha256: source.sha256 })),
        connectorConnectionIds: executeOptions.connectorConnectionIds,
      };
      await this.planningRecovery.create(runId, planningRecoveryContext, createdAt);
      await persistence?.persist({ id: runId, ownerUserId: actorUserId, conversationId });
    });
    // A newly inserted Run has an empty event ledger. Seed the durable event
    // journal so its first accepted event does not make a remote MAX(seq)
    // round trip. Resumed/legacy Runs still reconcile their floor lazily.
    if (resumePlanning === undefined) await this.database.eventStore?.seedRun?.(runId, 0);
    if (resumePlanning !== undefined) {
      planningRecoveryContext = resumePlanning.context;
      const currentSources = mergeUploadedSources(await Promise.all(
        (await this.sources.listForConversation(actorUserId, conversationId)).map((row) => this.sourceIntake.summary(row)),
      ));
      availableSources = currentSources.filter((source) => resumePlanning.context.sourceIds.includes(source.id));
      if (availableSources.length !== resumePlanning.context.sourceIds.length) throw new AppError("CONFLICT", "Original planning sources are no longer available", 409);
      if (!Array.isArray(resumePlanning.context.sourceVersions)
        || availableSources.some((source) => !resumePlanning.context.sourceVersions.some((version) => version.id === source.id && version.sha256 === source.sha256))) {
        throw new AppError("CONFLICT", "Original planning source versions have changed", 409);
      }
    }
    this.activeRunControllers.set(runId, runController);
    this.connectorConnectionIdsByRunId.set(runId, executeOptions.connectorConnectionIds);

    const emit = async (event: RuntimeEvent): Promise<void> => {
      await this.appendRunEvent(runId, event);
    };
    if (resumePlanning === undefined) await emit({
      type: "run.started",
      data: {
        runId,
        actorUserId,
        runtimeClock,
        ...(this.executorBinding ? { runtimeExecutor: this.executorBinding } : {}),
        depth: continuation?.depth ?? 0,
        ...(continuation === undefined ? {} : {
          parentRunId: continuation.parentRunId,
          checkpointId: continuation.checkpointId,
          continuation: true,
        }),
        allowDangerousTools: executeOptions.allowDangerousTools,
        ...(modelKey === undefined ? {} : { modelKey }),
        ...(conversationId === undefined ? {} : { conversationId }),
        workspaceRoot: runWorkspaceRoot,
        visibleDirectories,
        sources: availableSources.map((source) => sourceEventSummary(source)),
        ...(executeOptions.connectorConnectionIds.length === 0
          ? {}
          : { connectorConnectionIds: executeOptions.connectorConnectionIds }),
      },
    });
    onRunStarted?.(await this.get(actorUserId, runId));

    let planId: string | undefined;
    let runningStepId: string | undefined;
    let admittedPlanSource: PlanningExtensionProposalSource | undefined;
    try {
      await throwIfRunCancelled(this.runs, runId, runController.signal);
      const rawModel = this.modelFactory(this.retryReporter(runId), modelKey);
      // The conversational intent resolver is the first model operation after
      // run.started. Track it with the same durable Action/lease contract as
      // planning and execution so a slow resolver cannot look like an
      // actionless, abandoned Run to a Runtime Host's reconciliation pass.
      const actionScope: { planId?: string; stepId?: string } = {};
      const model = new ActionTrackedModel(rawModel, this.actions, runId, () => actionScope, runtimeClock);
      model.observePreparedRequests(async (invocation, actionId, requestPurpose) => {
        if (invocation.phase !== "planning") return;
        const purpose = invocation.plannerRequest === true ? "planning"
          : requestPurpose === "conversation_turn_resolver" ? "intent"
          : requestPurpose === "conversation_history_reconstruction" ? "intent_reconstruction" : undefined;
        if (purpose === undefined) return;
        const started = performance.now();
        try {
          const [requests, answers, rows] = await Promise.all([
            this.humanLoops.list(runId), this.humanLoops.answers(runId), this.sources.listByRun(runId),
          ]);
          const observation = observeDecisionInputs({ runId, requests, answers,
            stageSources: availableSources,
            currentSources: rows.map(row => ({ id: row.id, sha256: row.sha256, status: row.status })),
          });
          await emit({ type: "context.decision_inputs.observed", data: { ...observation,
            requestId: invocation.runId, actionId, phase: invocation.phase,
            purpose,
            durationMs: performance.now() - started,
          } });
        } catch {
          // Observation must not make an otherwise valid model operation fail.
          // An unavailable observation is not a zero or a complete snapshot.
          await emit({ type: "context.decision_inputs.unavailable", data: {
            mode: "shadow", boundary: "prepared", requestId: invocation.runId, actionId, phase: invocation.phase, purpose,
          } }).catch(() => {});
        }
      });
      if (this.skills.skillDirectories.length > 0) {
        await this.skills.refreshSkillDirectory();
      }
      const currentSkills = await this.skills.resolveForConversation(actorUserId);
      // Loading failures are Run evidence as well as operational diagnostics.
      // Publish only a user-facing explanation, never package-controlled error
      // bodies or local source paths. Valid Skills remain available to the Run.
      for (const diagnostic of [...(this.skillLoadDiagnostics ?? []), ...this.skills.loadDiagnostics()]) {
        await emit({ type: "skill.load.failed", data: {
          code: diagnostic.code, stage: diagnostic.stage,
          ...(diagnostic.skillName === undefined ? {} : { skillName: diagnostic.skillName }),
          message: `${diagnostic.skillName ? `Skill「${diagnostic.skillName}」` : "一个 Skill"}加载失败，已隔离，本轮无法使用。请在设置中检查或重新导入。`,
        } });
      }
      const privateSkills = resumePlanning?.context.allowedSkillIds === undefined ? currentSkills
        : currentSkills.filter((skill) => resumePlanning.context.allowedSkillIds!.includes(skill.id));
      currentRuntimePerformanceDiagnostics()?.instant("run.environment", {
        category: "run_environment",
        skillVersions: privateSkills.map((skill) => ({ id: skill.id, contentHash: skill.contentHash,
          ...(skill.package === undefined ? {} : { packageHash: skill.package.packageHash }) })),
      });
      if (resumePlanning !== undefined) {
        if (!Array.isArray(resumePlanning.context.allowedSkillIds)) throw new AppError("CONFLICT",
          "Planning recovery is missing its original Skill authorization scope", 409, { validationBoundary: "planning_authorization_snapshot" });
        const previous = resumePlanning.context.skillVersions;
        const changed = privateSkills.filter(skill => !previous?.some(version => version.id === skill.id
          && version.contentHash === skill.contentHash && version.packageHash === skill.package?.packageHash));
        const removed = (resumePlanning.context.allowedSkillIds ?? []).filter(id => !privateSkills.some(skill => skill.id === id));
        if (previous === undefined || changed.length || removed.length) {
          // A rejected planning draft has no executable authority to pin. Rebase
          // on the current authorized catalog, within the original Run ceiling;
          // never revive revoked Skills or load old bodies to preserve a draft.
          // ModelPlanner revalidates saved candidates and their decision basis.
          planningRecoveryContext = { ...planningRecoveryContext, allowedSkillIds: privateSkills.map(skill => skill.id),
            skillVersions: privateSkills.map(skill => ({ id: skill.id, contentHash: skill.contentHash,
              ...(skill.package === undefined ? {} : { packageHash: skill.package.packageHash }) })) };
          await this.planningRecovery.updateContext(runId, planningRecoveryContext, this.clock());
          await emit({ type: "planning.catalog.rebased", data: { reason: previous === undefined ? "legacy_catalog" : "current_authorized_catalog",
            changedCount: changed.length, removedCount: removed.length,
            changedSkillIds: changed.slice(0, 32).map(skill => skill.id), removedSkillIds: removed.slice(0, 32),
            originalAuthorizationCeilingPreserved: true, planningBudgetPreserved: true } });
        }
      }
      let priorPreferences: InteractionMemoryProjection["preferences"];
      if (conversationEntry && this.memory !== undefined) {
        try {
          const prior = await this.memory.recall({ runId, target: "response", stepContext: { goal: input }, budget: { maxItems: 12, maxTokens: 1_200 },
            onDiagnostic: async diagnostic => { await emit({ type: "memory.recall.assessed", data: { target: "response", phase: "intent", ...diagnostic } }); } });
          if (prior?.target === "response") {
            priorPreferences = prior.preferences;
            await emit({ type: "memory.recalled", data: { target: prior.target, phase: "intent", projectionId: prior.id, memoryRevisionIds: prior.memoryRevisionIds } });
          }
        } catch (error) {
          await emit({ type: "memory.recall_failed", data: { runId, target: "response", phase: "intent", message: error instanceof Error ? error.message : String(error) } });
        }
      }
      // Intent resolution needs the same authorized capability metadata as
      // Planner. Materialization discovers tools; it does not invoke them.
      // Resolve Run-scoped providers once so intent and execution see the same
      // selected connections, including an explicitly empty selection.
      const connectorTools = await this.connectorToolsForRun({
        runId,
        actorUserId,
        conversationId,
        connectionIds: executeOptions.connectorConnectionIds,
      });
      const intentTools = composeRunTools({
        coreTools: this.coreTools,
        sourceRepository: this.sources,
        privateSkills,
        visibleDirectories,
        uploadedSources: availableSources,
        additionalTools: connectorTools,
      });
      assertNoDuplicateTools(intentTools);
      const intentToolNames = new Set(intentTools.filter((tool) =>
        executeOptions.allowDangerousTools || !DANGEROUS_COMPUTER_TOOL_NAMES.has(tool.name)
      ).map((tool) => tool.name).filter((name) => resumePlanning?.context.allowedToolNames === undefined || resumePlanning.context.allowedToolNames.includes(name)));
      if (resumePlanning === undefined) {
        planningRecoveryContext = { ...planningRecoveryContext, allowedToolNames: [...intentToolNames], allowedSkillIds: privateSkills.map((skill) => skill.id),
          skillVersions: privateSkills.map((skill) => ({ id: skill.id, contentHash: skill.contentHash,
            ...(skill.package === undefined ? {} : { packageHash: skill.package.packageHash }) })) };
        await this.planningRecovery.updateContext(runId, planningRecoveryContext, this.clock());
      }
      // Capture source metadata before intent resolution. These are immutable
      // knowledge documents, not executable catalogs or grants.
      const runCapabilitySnapshot = createRuntimeCapabilitySnapshot(
        intentTools.filter((tool) => intentToolNames.has(tool.name)),
        Date.parse(runtimeClock.anchorDateTimeIso),
      );
      const hostCapabilitySnapshots = this.runtimeCapabilitySnapshotProvider === undefined
        ? []
        : (await this.runtimeCapabilitySnapshotProvider()).map((snapshot) =>
          freezeRuntimeCapabilitySnapshot(snapshot, Date.parse(runtimeClock.anchorDateTimeIso)));
      const runtimeCapabilitySnapshots = [runCapabilitySnapshot, ...hostCapabilitySnapshots];
      for (const snapshot of runtimeCapabilitySnapshots) {
        await emit({ type: "runtime.capability_snapshot.created", data: { snapshot } });
      }
      const existingCanonicalState = resumePlanning === undefined ? undefined : await this.canonicalStates.getOptional(runId);
      let turnResolution: ConversationTurnResolution | undefined = existingCanonicalState?.intent.turnResolution;
      const resumeEvents = resumePlanning === undefined || existingCanonicalState !== undefined
        ? undefined : await this.runtimeEvents(runId);
      const turnResolutionWasPersisted = resumePlanning !== undefined
        && (existingCanonicalState?.intent.turnResolution !== undefined
          || resumeEvents?.some(event => event.type === "conversation.turn.resolved") === true);
      if (turnResolution === undefined && conversationEntry && resumeEvents !== undefined) {
        turnResolution = conversationTurnResolutionFromEvents(resumeEvents);
      }
      if (conversationEntry && existingCanonicalState === undefined) {
        if (turnResolution !== undefined) {
          await emit({ type: "conversation.turn.resolution.reused", data: { source: "persisted_event", mode: turnResolution.mode,
            relation: turnResolution.relation, preservesPlanningBasis: true } });
        } else {
        try {
          const recovery = resumePlanning === undefined ? undefined : await this.planningRecovery.get(runId);
          const retryRequestId = recovery?.failure_phase === "intent" && recovery.state === "resuming"
            && recovery.error_code === "PLANNING_ERROR" ? recovery.request_id : undefined;
          turnResolution = await resolveConversationTurn(
            model,
            emit,
            input,
            conversationHistory,
            {
              runId,
              visibleDirectories,
              sources: availableSources,
              humanLoopAnswers: await this.humanLoops.answers(runId),
              conversationWorkingSet,
              availableSkills: privateSkills,
              ...(priorPreferences === undefined ? {} : { priorPreferences }),
              availableTools: toolSummaries(intentTools, intentToolNames),
              runtimeCapabilitySnapshots,
              deferLocalDecisions: planningRecoveryContext.executionProtocol?.localDecisions === "deferred-v1",
              runtimeClock,
            },
            runController.signal,
            resumeEvents ?? [], retryRequestId ?? undefined,
          );
        } catch (error) {
          if (error instanceof AppError && error.code === "PLANNING_ERROR") {
            await emit({
              type: "planning.intent.failed",
              data: { stage: "intent_resolution", errorCode: error.code },
            });
          }
          throw error;
        }
        }
      }
      if (turnResolution?.mode === "clarify") {
        // Guarded reconstruction may still identify an unresolved target after
        // exhausting its selector repairs. It is a pending task, not a reply Plan.
        throw new AppError("HUMAN_LOOP_REQUIRED", "The requested target needs user clarification", 409, {
          planningInput: true, phase: "intent", reason: "missing_decision", requirement: {
            kind: "input", title: "需要明确处理对象", prompt: "请说明要继续处理的是哪项内容，或补充对应材料。",
            rationale: "现有信息还不能可靠确定本次任务应使用的具体对象。原始任务会保留。", evidenceRefs: [],
            responseSchema: { type: "form", fields: [
              { id: "clarification", label: "补充说明", valueType: "textarea", required: true },
              { id: "sources", label: "对应材料（选填）", valueType: "source_files", required: false, minFiles: 0, maxFiles: 20 },
            ] }, resume: { mode: "recovery_review" },
          },
        });
      }
      // The direct-answer shortcut is valid only when no evidence acquisition
      // is required. Delivery mode and catalog contents cannot decide whether
      // to skip capability planning: every acquisition path must let Planner
      // select its providers and Admission bind them before execution.
      const responseOnly = turnResolution !== undefined && turnResolution.mode !== "execute"
        && turnResolution.evidenceDemand === "none";
      const requestedCapabilityScope = requestedRuntimeCapabilityScope(input);
      const runtimeCapabilitySnapshot = requestedCapabilityScope === undefined
        // Replies already receive descriptive Skill metadata. Always preserve
        // the corresponding Run facts too, even for an ordinary capability
        // question without explicit scope vocabulary. Broader requests still
        // require their exact host-supplied scope; they never fall back here.
        ? turnResolution?.mode === "reply" ? runCapabilitySnapshot : undefined
        : runtimeCapabilitySnapshots.find((snapshot) => snapshot.scope === requestedCapabilityScope);
      const runtimeCapabilityInventory = requestedCapabilityScope === undefined ? undefined : {
        requestedScope: requestedCapabilityScope,
        availability: runtimeCapabilitySnapshot === undefined ? "not_provided" as const : "available" as const,
      };
      const replyNeedsCapabilityInventory = turnResolution?.mode === "reply";
      model.setTemporalScope(turnResolution?.temporalScope, turnResolution?.recurringTime, turnResolution?.pendingTemporalRequirements, turnResolution?.decisionObligations);
      await throwIfRunCancelled(this.runs, runId, runController.signal);
      if (conversationEntry && !turnResolutionWasPersisted) {
        await emit({
          type: "conversation.turn.resolved",
          data: turnResolution as unknown as Readonly<Record<string, unknown>>,
        });
        await emit({
          type: "conversation.intent.classified",
          data: {
            kind: turnResolution?.mode === "execute" ? "execute" : "reply",
          },
        });
        if (
          turnResolution?.targetRunId !== undefined
          && (turnResolution.relation === "correct_prior" || turnResolution.relation === "challenge_prior")
        ) {
          await emit({
            type: "conversation.outcome.disputed",
            data: {
              runId,
              targetRunId: turnResolution.targetRunId,
              relation: turnResolution.relation,
            },
          });
        }
      }
      // Resolve the turn before Memory intake. The resolver's candidate is
      // model-authored evidence only; the Local Memory plugin applies the
      // deterministic privacy/schema policy and writes the receipt.
      let currentTurnMemoryCommit: CurrentTurnMemoryCommitState | undefined;
      const previousMemoryEvents = resumePlanning === undefined ? [] : await this.runtimeEvents(runId);
      const previousMemoryOutcome = previousMemoryEvents.find((event) => event.type === "memory.explicit_commit_outcome");
      const previousMemoryCommit = previousMemoryEvents.find((event) => event.type === "memory.explicit_commit");
      if (resumePlanning !== undefined && (existingCanonicalState !== undefined || previousMemoryOutcome !== undefined || previousMemoryCommit !== undefined)) {
        if (previousMemoryOutcome !== undefined) currentTurnMemoryCommit = previousMemoryOutcome.data as unknown as CurrentTurnMemoryCommitState;
        else if (previousMemoryCommit !== undefined && turnResolution?.memoryAction === "commit") {
          currentTurnMemoryCommit = currentTurnMemoryCommitState(turnResolution.memoryIntents.length, previousMemoryCommit.data as unknown as ExplicitMemoryCommitResult);
        }
      } else if (this.memory !== undefined) {
        try {
          const memoryCommit = await this.memory.commitExplicit({
            runId,
            messageId: runId,
            userText: input,
            ...(turnResolution === undefined ? {} : { memoryIntents: turnResolution.memoryIntents }),
          });
          await emit({ type: "memory.explicit_commit", data: memoryCommit as unknown as Readonly<Record<string, unknown>> });
          if (turnResolution?.memoryAction === "commit") {
            currentTurnMemoryCommit = currentTurnMemoryCommitState(turnResolution.memoryIntents.length, memoryCommit);
          }
        } catch (error) {
          // Memory is an optional Local Agent projection. A persistence failure
          // must not change the canonical Run outcome or silently become a
          // cloud-side fallback.
          await emit({ type: "memory.commit_failed", data: { runId, message: error instanceof Error ? error.message : String(error) } });
          if (turnResolution?.memoryAction === "commit") {
            currentTurnMemoryCommit = { status: "failed", candidateCount: turnResolution.memoryIntents.length };
          }
        }
      } else if (turnResolution?.memoryAction === "commit") {
        currentTurnMemoryCommit = { status: "unavailable", candidateCount: turnResolution.memoryIntents.length };
      }
      if (currentTurnMemoryCommit !== undefined) {
        await emit({
          type: "memory.explicit_commit_outcome",
          data: currentTurnMemoryCommit as unknown as Readonly<Record<string, unknown>>,
        });
      }
      // A reply-only turn does not require Skills, but it must not erase the
      // Runtime's authorized capability catalog. The catalog stays inert in
      // capabilityRecovery; the reply Plan still receives no Skills or Tools.
      const discoveredByName = new Map(this.skills.discovered().map((skill) => [skill.name, skill]));
      for (const skill of privateSkills) {
        if (skill.sourceKind !== "package" || skill.package === undefined) continue;
        const discovered = discoveredByName.get(skill.name);
        if (
          discovered !== undefined
          && discovered.packageHash === skill.package.packageHash
        ) {
          await emit({
            type: "skill.directory.resolved",
            data: {
              skillId: skill.id,
              name: skill.name,
              packageHash: discovered.packageHash,
              packageRoot: skill.package.root,
              ...(discovered.sourceUrl === undefined ? {} : {
                sourceUrl: discovered.sourceUrl,
                sourceRevision: discovered.sourceRevision,
              }),
            },
          });
        }
        await emit({
          type: "skill.package.verified",
          data: {
            phase: "run-start",
            skillId: skill.id,
            packageHash: skill.package.packageHash,
            fileCount: skill.package.fileCount,
            totalBytes: skill.package.totalBytes,
            ...(skill.package.url === undefined ? {} : {
              sourceUrl: skill.package.url,
              sourceRevision: skill.package.revision,
            }),
          },
        });
      }

      const allTools = composeRunTools({
        coreTools: this.coreTools,
        sourceRepository: this.sources,
        privateSkills,
        visibleDirectories,
        uploadedSources: availableSources,
        additionalTools: connectorTools,
      });
      assertNoDuplicateTools(allTools);
      const catalogToolNames = [...allTools.map((tool) => tool.name)].filter((name) =>
          (executeOptions.allowDangerousTools || !DANGEROUS_COMPUTER_TOOL_NAMES.has(name))
          && (resumePlanning?.context.allowedToolNames === undefined || resumePlanning.context.allowedToolNames.includes(name))
        );
      const allowedToolNames = toolNamesForConversationMode(turnResolution?.mode, catalogToolNames);
      // Persist the effective Run boundary, not the pre-resolution catalog.
      // HIL, Steer and restarts retain the Run authorization, independently of reply mode.
      planningRecoveryContext = { ...planningRecoveryContext, allowedToolNames };
      await this.planningRecovery.updateContext(runId, planningRecoveryContext, this.clock());
      const effectiveGoal = turnResolution?.effectiveGoal ?? input;
      // Visible directories are capabilities offered to the resolver, never
      // implicit task input.  Only its atomic source binding is propagated to
      // planning, admission, and the prompt profile selection.
      const planningVisibleDirectories = turnResolution?.mode === "reply"
        ? visibleDirectories
        : visibleDirectoriesForTurn(turnResolution, visibleDirectories);
      const targetArtifact = turnResolution?.targetArtifact === undefined
        ? undefined
        : conversationWorkingSet?.reusableArtifacts.find((artifact) =>
          artifact.reusable
          && artifact.runId === turnResolution.targetArtifact!.runId
          && artifact.path === turnResolution.targetArtifact!.path,
        );
      const baseTaskUnderstanding = understandTask({
        // The resolver supplies a self-contained goal, while the immutable
        // latest user input preserves delivery verbs that a paraphrase may
        // weaken (for example, "generate a Markdown file" -> "present as Markdown").
        objective: effectiveGoal === input ? effectiveGoal : `${effectiveGoal}\n${input}`,
        userConstraints: turnResolution?.userConstraints,
        toolNames: allowedToolNames,
        skillNames: privateSkills.map((skill) => skill.name),
        evidenceDemand: turnResolution?.evidenceDemand,
        resolvedTaskIntent: turnResolution?.taskIntent,
        responseOnly,
        uploadedSources: availableSources,
        ...(targetArtifact === undefined ? {} : {
          sourceArtifactKind: artifactKindForReference(targetArtifact),
        }),
      });
      const initialPracticeResolution = resolvePracticeProfileResolution(this.practiceProfileCatalog, baseTaskUnderstanding, {
        selectionPoint: "task_understanding",
      });
      const selectedPracticeProfiles = initialPracticeResolution.guidanceInjected
        ? initialPracticeResolution.profiles
        : [];
      const taskUnderstanding = existingCanonicalState?.intent.understanding ?? {
        ...baseTaskUnderstanding,
        ...(selectedPracticeProfiles.length === 0 ? {} : { practiceProfiles: selectedPracticeProfiles }),
      };
      if (this.practiceProfileCatalog !== undefined) {
        await emit({
          type: "practice_profile.resolved",
          data: practiceProfileResolutionEventData(initialPracticeResolution),
        });
      }
      const planningAllowedToolNames = responseOnly
        ? allowedToolNames
        : turnResolution === undefined || planningVisibleDirectories.length > 0
        ? allowedToolNames
        : allowedToolNames.filter((name) => !isVisibleDirectoryToolName(name));
      const allowedToolSummaries = toolSummaries(allTools, new Set(planningAllowedToolNames));
      const requiredToolSourceIds = requiredToolSourceIdsForConversationTurn({
        input,
        effectiveGoal,
        allowedTools: allowedToolSummaries,
        resolution: turnResolution,
        workset: conversationWorkingSet,
      });
      let canonicalState = existingCanonicalState ?? await this.canonicalStates.create(createCanonicalRunState({
        executionProtocol: planningRecoveryContext.executionProtocol ?? { planningDraft: "v1", stepCandidateControl: false },
        ...(planningRecoveryContext.progressivePlanning === undefined ? {} : { planningState: createRunPlanningState(planningRecoveryContext.progressivePlanning) }),
        assessmentMode: this.assessmentMode,
        runId,
        userInput: input,
        runtimeClock,
        ...(turnResolution === undefined ? {} : { turnResolution }),
        understanding: taskUnderstanding,
        requiredToolSourceIds,
      }));
      if (existingCanonicalState === undefined) await emit({
        type: "canonical_run_state.initialized",
        data: {
          stateId: canonicalState.stateId,
          intentId: canonicalState.intent.id,
          revision: canonicalState.revision,
        },
      });
      let explicitlyRequiredSkillIds: readonly string[] = [];
      {
        const reusesPriorSource = turnResolution?.inputMode === "prior_result"
          && turnResolution.targetResult !== undefined && turnResolution.evidenceDemand === "none";
        const availability = resolveCapabilityRequirements(
          (canonicalState.intent.turnResolution?.requiredCapabilityReferences ?? [])
            .filter((item) => !reusesPriorSource || item.kind === "skill"),
          responseOnly ? [] : privateSkills,
          allowedToolSummaries,
        );
        explicitlyRequiredSkillIds = availability.skillIds;
        if (availability.missing.length > 0) {
          const output = unavailableCapabilityOutput(availability.missing, input);
          await emit({
            type: "planning.capability.unavailable",
            data: { missingCapabilities: availability.missing },
          });
          await throwIfRunCancelled(this.runs, runId, runController.signal);
          await this.terminal.commitStopped({ runId, status: "failed", reasonCode: "CAPABILITY_UNAVAILABLE", output });
          await emit({
            type: "run.failed",
            data: { runId, code: "CAPABILITY_UNAVAILABLE", message: "Required capabilities are unavailable on this Runtime", output,
              details: { missingCapabilities: availability.missing } },
          });
          return this.get(actorUserId, runId);
        }
      }
      const rootGrant = createCapabilityGrant({
        actorUserId,
        runId,
        ...(conversationId === undefined ? {} : { conversationId }),
        depth: 0,
        workspaceRoot: runWorkspaceRoot,
        visibleDirectories: planningVisibleDirectories,
        uploadedSources: availableSources,
        allowedToolNames,
        allowedSkillIds: privateSkills.map((skill) => skill.id),
      });

      // Recall historical planning guidance before Skill selection. Memory can
      // nominate currently available Skills as relevance hints, but the
      // selector still owns current-task semantics and never treats Memory as
      // an authorization or capability grant.
      let memoryProjection;
      let responseMemoryProjection: InteractionMemoryProjection | undefined;
      if (this.memory !== undefined) {
        try {
          const memoryTarget = responseOnly ? "response" as const : "planner" as const;
          memoryProjection = await this.memory.recall({
            runId,
            target: memoryTarget,
            stepContext: { goal: turnResolution?.effectiveGoal ?? input },
            taskFingerprint: {
              taskKind: taskUnderstanding.operation,
              domain: taskUnderstanding.operationProfiles[0],
              artifactKind: taskUnderstanding.deliverable.kind,
              sourceKind: taskUnderstanding.evidence.sourceKinds[0],
            },
            budget: { maxItems: 12, maxTokens: 1_200 },
            onDiagnostic: async diagnostic => { await emit({ type: "memory.recall.assessed", data: { target: memoryTarget, ...diagnostic } }); },
          });
          if (memoryProjection) await emit({ type: "memory.recalled", data: { target: memoryProjection.target, projectionId: memoryProjection.id, memoryRevisionIds: memoryProjection.memoryRevisionIds } });
          if (memoryProjection?.target === "response") responseMemoryProjection = memoryProjection;
        } catch (error) {
          await emit({ type: "memory.recall_failed", data: { runId, target: responseOnly ? "response" : "planner", message: error instanceof Error ? error.message : String(error) } });
        }
        if (!responseOnly) {
          try {
            const projection = await this.memory.recall({
              runId,
              target: "response",
              stepContext: { goal: turnResolution?.effectiveGoal ?? input },
              taskFingerprint: {
                taskKind: taskUnderstanding.operation,
                domain: taskUnderstanding.operationProfiles[0],
                artifactKind: taskUnderstanding.deliverable.kind,
                sourceKind: taskUnderstanding.evidence.sourceKinds[0],
              },
              budget: { maxItems: 12, maxTokens: 1_200 },
              onDiagnostic: async diagnostic => { await emit({ type: "memory.recall.assessed", data: { target: "response", ...diagnostic } }); },
            });
            if (projection) await emit({ type: "memory.recalled", data: { target: projection.target, projectionId: projection.id, memoryRevisionIds: projection.memoryRevisionIds } });
            if (projection?.target === "response") responseMemoryProjection = projection;
          } catch (error) {
            await emit({ type: "memory.recall_failed", data: { runId, target: "response", message: error instanceof Error ? error.message : String(error) } });
          }
        }
      }

      // Prior Skills remain in the catalog as continuation context, but they
      // are not preselected execution dependencies. The latest task goal
      // alone determines this turn's candidate roles; the Planner can still
      // select a retained Skill when its current task and handoffs justify it.
      const continuationSkillIds = responseOnly
        ? []
        : (conversationWorkingSet?.recommendedCapabilities.skillIds ?? [])
          .filter((skillId) => privateSkills.some((skill) => skill.id === skillId));
      const planningSkillRoles = responseOnly ? [] : selectPlanningSkillRoles(
        privateSkills,
        taskUnderstanding,
        [],
        availableSources,
        memoryProjection?.target === "planner" ? memoryProjection : undefined,
      );
      const planningSkills = [...new Map([
        // Explicit user requirements are authoritative even when a package
        // lacks optional role metadata or does not score in lexical recall.
        ...privateSkills
          .filter((skill) => explicitlyRequiredSkillIds.includes(skill.id))
          .map((skill) => [skill.id, skill] as const),
        ...planningSkillRoles.map((item) => [item.skill.id, item.skill] as const),
        ...smallPlanningCatalog(privateSkills).map((skill) => [skill.id, skill] as const),
        ...privateSkills
          .filter((skill) => continuationSkillIds.includes(skill.id))
          .map((skill) => [skill.id, skill] as const),
      ]).values()];
      if (!responseOnly) {
        await emit({
          type: "planning.task.understood",
          data: taskUnderstanding as unknown as Readonly<Record<string, unknown>>,
        });
        await emit({
          type: "planning.skills.selected",
          data: {
            selectedCount: planningSkills.length,
            skills: planningSkills.map((skill) => ({ id: skill.id, name: skill.name })),
          },
        });
        await emit({
          type: "planning.skills.role_selected",
          data: {
            selectedCount: planningSkillRoles.length,
            skills: planningSkillRoles.map((item) => ({
              id: item.skill.id,
              name: item.skill.name,
              role: item.selection.role,
              reason: item.selection.reason,
            })),
          },
        });
      }
      const planningWorkspace = await planningWorkspaceFacts(runWorkspaceRoot, planningVisibleDirectories, conversationId, availableSources);
      const reusableRoundEvidence = await this.priorRoundEvidenceForPlanning(runId, resumePlanning?.context.roundResultBindings ?? []);
      ({ state: canonicalState } = await this.processRunInputs({ actorUserId, runId, model, canonicalState, privateSkills, rootGrant, visibleDirectories, sources: availableSources, signal: runController.signal }));
      const planningTask: TaskSpec = {
        ...(canonicalState.planningState === undefined ? {} : { planAdmissionPolicy: canonicalState.planningState.policy }),
        runId,
        canonicalState,
        availableSkills: planningSkills,
        ...(canonicalState.intent.turnResolution?.requiredCapabilityReferences === undefined
          || canonicalState.intent.turnResolution.relation !== "new_goal"
            && conversationWorkingSet?.resolvedIntents?.find(item => item.runId === canonicalState.intent.turnResolution?.targetRunId)?.resolution.requiredCapabilityReferences === undefined
          ? {} : { explicitlyRequiredSkillIds }),
        reusableRoundEvidence,
        selectedSkillRoles: planningSkillRoles.map((item) => item.selection),
        ...(continuationSkillIds.length === 0 ? {} : { continuationSkillIds }),
        availableToolNames: planningAllowedToolNames,
        availableTools: allowedToolSummaries,
        availableCapabilities: [
          ...planningCapabilitiesFromTools(allowedToolSummaries, availableSources),
          ...planningCapabilitiesFromSkills(planningSkills),
        ],
        capabilityRecovery: {
          // Recovery repairs missing bindings within the same relevant source
          // catalog; a generic evidence-kind gap cannot recall unrelated domains.
          availableSkills: planningSkills,
          availableCapabilities: [
            ...planningCapabilitiesFromTools(toolSummaries(allTools, new Set(catalogToolNames)), availableSources),
            ...planningCapabilitiesFromSkills(planningSkills),
          ],
        },
        workspaceFacts: planningWorkspace,
        visibleDirectories: planningVisibleDirectories,
        sources: availableSources,
        ...(responseOnly ? { responseOnly: true } : {}),
        ...(conversationHistory === undefined ? {} : { conversationHistory }),
        ...(conversationWorkingSet === undefined ? {} : { conversationWorkingSet }),
        ...(memoryProjection === undefined ? {} : { memoryProjection }),
        ...(resumePlanning?.context.roundResultBindings === undefined ? {} : { roundResultBindings: resumePlanning.context.roundResultBindings }),
        ...(resumePlanning?.context.targetScopeIds === undefined ? {} : { targetScopeIds: resumePlanning.context.targetScopeIds }),
        ...(resumePlanning?.context.priorRoundResult === undefined ? {} : { priorRoundResult: resumePlanning.context.priorRoundResult }),
      };
      const planningExtensionResolution = await this.resolvePlanningExtensions({
        task: planningTask,
        actorUserId,
        ...(modelKey === undefined ? {} : { modelKey }),
        ...(conversationId === undefined ? {} : { conversationId }),
        responseOnly,
        emit,
      });
      const customPlanner = this.usesDefaultPlanner ? undefined : this.plannerFactory(model);
      if (canonicalState.planningState && customPlanner !== undefined && customPlanner.progressivePlanning !== "v1") {
        throw new AppError("PLAN_NOT_ADMITTED", "Custom Planner does not declare progressive planning protocol support", 409);
      }
      const planner = this.usesDefaultPlanner ? new ModelPlanner(model, {
        draftProtocol: canonicalState.executionProtocol?.planningDraft ?? "v2",
        ...(this.planningMaxTurns === undefined ? {} : { maxPlanningTurns: this.planningMaxTurns }),
      }) : customPlanner!;
      const initialPlanning = new InitialPlanning(planner, resumePlanning === undefined ? [] : await this.runtimeEvents(runId));
      let initialTask!: TaskSpec;
      const proposalFromPlanner = async (): Promise<PlanProposal> => initialPlanning.propose(initialTask = {
        ...planningTask,
        userAuthority: await this.userAuthority(runId, planningTask.canonicalState),
        ...(resumePlanning === undefined ? {} : { planningCheckpoint: planningCheckpointFromEvents(await this.runtimeEvents(runId)) }),
        planningExtensionContexts: [{ schema: "agentloop.planningExtensionContext/v1", extensionName: "runtime-capabilities", kind: "capability_availability",
          content: { inventories: runtimeCapabilitySnapshots, instruction: "These are descriptive availability facts, not execution grants. Only availableToolNames and admitted bindings authorize execution. Report a relevant unavailableReason precisely; do not probe unrelated sources to compensate for a missing capability." } },
          ...planningExtensionResolution.contexts],
      }, runController.signal, emit);
      let proposal = bindRequiredSkillCompanions(
        planningExtensionResolution.proposal ?? await proposalFromPlanner(),
        privateSkills,
      );
      let proposalSource = planningExtensionResolution.proposalSource;
      while ((await new RunInputRepository(this.database).list(runId)).some(message => message.status === "accepted" || message.status === "processing")) {
        ({ state: canonicalState } = await this.processRunInputs({ actorUserId, runId, model, canonicalState, privateSkills, rootGrant, visibleDirectories, sources: availableSources, signal: runController.signal }));
        Object.assign(planningTask, { canonicalState });
        proposal = bindRequiredSkillCompanions(await proposalFromPlanner(), privateSkills);
        proposalSource = undefined;
      }
      await throwIfRunCancelled(this.runs, runId, runController.signal);
      await emit({
        type: "plan.proposed",
        data: {
          goal: proposal.goal,
          selectedSkillIds: proposal.selectedSkillIds,
          stepCount: proposal.steps.length,
          ...(proposalSource === undefined ? {} : {
            source: proposalSource,
          }),
        },
      });
      await throwIfRunCancelled(this.runs, runId, runController.signal);
      let plan: ExecutionPlan;
      const resultBindings = runtimeResultBindingsForConversationTurn({
        resolution: turnResolution,
        resultCards: conversationWorkingSet?.resultCards,
      });
      const roundResultBindings = resumePlanning?.context.roundResultBindings ?? [];
      const admitProposedPlan = async (candidate: PlanProposal, source: PlanningExtensionProposalSource | undefined): Promise<ExecutionPlan> => {
        const openTargetScopeIds = Object.values(canonicalState.targets).filter(target => target.status !== "accepted").map(target => target.targetId);
        try {
          return admitPlan({
            runId,
            proposal: candidate,
            availableSkills: privateSkills,
            availableToolNames: rootGrant.allowedToolNames,
            availableTools: allowedToolSummaries,
            availableCapabilities: planningCapabilitiesForAdmittedProposal(candidate, privateSkills, allowedToolSummaries, availableSources),
            availableUploadedSourceIds: availableSources.map((source) => source.id),
            availableVisibleDirectoryIds: planningVisibleDirectories.map((directory) => directory.id),
            reusableEvidenceKinds: [...reusableRoundEvidence.kinds, ...reusableSourceEvidenceKindsForTurn(conversationWorkingSet, turnResolution)],
            reusableToolSourceIds: reusableRoundEvidence.toolSourceIds,
            ...(resultBindings.length === 0 && roundResultBindings.length === 0 ? {} : { resultBindings: mergeRuntimeResultBindings(roundResultBindings, resultBindings) }),
            ...(resumePlanning?.context.targetScopeIds !== undefined
              ? { targetScopeIds: resumePlanning.context.targetScopeIds }
              : (openTargetScopeIds.length === Object.keys(canonicalState.targets).length ? {} : { targetScopeIds: openTargetScopeIds })),
            canonicalState,
            admissionPolicy: canonicalState.planningState?.policy,
          });
        } catch (error) {
          await emit({
            type: "planning.final_admission.failed",
            data: {
              stage: "final_admission",
              errorCode: error instanceof AppError ? error.code : "INTERNAL_ERROR",
              ...(source === undefined ? {} : { source }),
            },
          });
          throw error;
        }
      };
      for (;;) {
        try {
          try {
            plan = await admitProposedPlan(proposal, proposalSource);
          } catch (error) {
            await this.notifyPlanningExtensionsAfterAdmission({
              runId,
              proposal,
              admitted: false,
              ...(proposalSource === undefined ? {} : {
                source: proposalSource,
              }),
              errorCode: error instanceof AppError ? error.code : "PLAN_NOT_ADMITTED",
              errorMessage: error instanceof Error ? error.message : "Plan was not admitted",
            }, emit);
            if (planningExtensionResolution.proposal === undefined) {
              if (!(error instanceof AppError) || !["PLAN_NOT_ADMITTED", "PLANNING_ERROR"].includes(error.code)) throw error;
              proposal = bindRequiredSkillCompanions(await initialPlanning.reject(initialTask, proposal, error, runController.signal, emit), privateSkills);
              proposalSource = undefined;
              continue;
            }
            await emit({
              type: "planning.extension.plan_admission_failed",
              data: {
                source: planningExtensionResolution.proposalSource,
                message: error instanceof Error ? error.message : "Plan was not admitted",
              },
            });
            proposal = bindRequiredSkillCompanions(await proposalFromPlanner(), privateSkills);
            proposalSource = undefined;
            await throwIfRunCancelled(this.runs, runId, runController.signal);
            await emit({
              type: "plan.proposed",
              data: { goal: proposal.goal, selectedSkillIds: proposal.selectedSkillIds, stepCount: proposal.steps.length },
            });
            plan = await admitProposedPlan(proposal, undefined);
          }
          const planBoundState = bindCanonicalPlan(canonicalState, plan);
          await this.database.transaction(async () => {
            await new RunInputRepository(this.database).assertDrained(runId);
            if (resumePlanning !== undefined) await this.planningRecovery.guardLease(runId, resumePlanning.leaseToken, Date.now());
            plan = await this.plans.create(plan);
            canonicalState = await this.canonicalStates.commit({
              expectedRevision: canonicalState.revision,
              state: planBoundState,
              reason: "plan_admitted",
            });
            await this.rounds.bindPlan(runId, plan.id, this.clock());
            if (resumePlanning === undefined) {
              await this.planningRecovery.finish(runId, "completed", this.clock());
            } else {
              await this.planningRecovery.finishLease(runId, resumePlanning.leaseToken, Date.now());
              const recoveryAction = (await this.actions.list(runId)).find((action) => action.kind === "recovery_review" && action.state === "recovery_required");
              if (recoveryAction !== undefined) await this.actions.resolveRecoveryReview(recoveryAction.id);
              await this.database.records.remove("run_recovery_states", { run_id: runId });
            }
          });
          break;
        } catch (error) {
          if (!(error instanceof AppError) || error.code !== "STEER_PENDING") throw error;
          ({ state: canonicalState } = await this.processRunInputs({ actorUserId, runId, model, canonicalState, privateSkills, rootGrant, visibleDirectories, sources: availableSources, signal: runController.signal }));
          Object.assign(planningTask, { canonicalState });
          proposal = bindRequiredSkillCompanions(await proposalFromPlanner(), privateSkills);
          proposalSource = undefined;
        }
      }
      planId = plan.id;
      actionScope.planId = plan.id;
      admittedPlanSource = proposalSource;
      await this.notifyPlanningExtensionsAfterAdmission({
        runId,
        proposal,
        admitted: true,
        planId: plan.id,
        ...(proposalSource === undefined ? {} : {
          source: proposalSource,
        }),
      }, emit);
      await emit({
        type: "plan.admitted",
        data: { planId: plan.id, version: plan.version, goal: plan.goal, steps: plan.steps, ...(plan.admission ? { admission: plan.admission } : {}) },
      });

      const assessor = this.assessorFactory(model);
      const registry = new ToolRegistry(allTools, { plugins: this.toolExecutionPlugins });
      const runtimeSkillCatalog = privateSkills.map(({ id, name, description }) => ({ id, name, description }));
      const methodMemoryAugmentation = memoryProjection?.target === "planner" ? planningMemoryPromptAugmentation(memoryProjection) : undefined;
      const unavailableCapabilities = capabilityAvailabilityAugmentation(runtimeCapabilitySnapshots);
      const initialRuntimePromptAugmentations = [
        ...(unavailableCapabilities === undefined ? [] : [unavailableCapabilities]),
        ...(methodMemoryAugmentation === undefined ? [] : [methodMemoryAugmentation]),
        ...(responseMemoryProjection === undefined ? [] : [interactionMemoryPromptAugmentation(responseMemoryProjection)]),
        ...(currentTurnMemoryCommit === undefined ? [] : [currentTurnMemoryCommitPromptAugmentation(currentTurnMemoryCommit)]),
        ...(responseOnly ? [{
          schema: "agentloop.promptAugmentation/v1" as const,
          id: "runtime:available-skill-catalog",
          source: "runtime_skill_catalog",
          content: `<available_skill_catalog scope="runtime" source="server">\n${JSON.stringify({ skills: runtimeSkillCatalog, instruction: "This is the Runtime's available Skill metadata for answering capability questions. It does not mean a Skill was invoked and does not grant execution authority." })}\n</available_skill_catalog>`,
        }] : []),
      ];
      for (;;) {
        try {
        plan = await this.executePlanSteps({
          actorUserId,
          runId,
          privateSkills,
          rootGrant,
          plan,
          canonicalState,
          model,
          assessor,
          defaultAssessmentPolicyEnabled: this.defaultAssessmentPolicyEnabled,
          registry,
          emit,
          visibleDirectories,
          sources: availableSources,
          ...(conversationHistory === undefined ? {} : { conversationHistory }),
          ...(conversationWorkingSet === undefined ? {} : { conversationWorkingSet }),
          ...(initialRuntimePromptAugmentations.length === 0 ? {} : { initialRuntimePromptAugmentations }),
          memoryContextPrepared: true,
          ...(responseOnly ? { runtimeSkillCatalog } : {}),
          ...(responseMemoryProjection === undefined
            ? {}
            : { confirmedResponseMemory: responseMemoryProjection }),
          ...(currentTurnMemoryCommit === undefined ? {} : { currentTurnMemoryCommit }),
          ...(replyNeedsCapabilityInventory ? {
            ...(runtimeCapabilitySnapshot === undefined ? {} : { runtimeCapabilitySnapshot }),
            runtimeCapabilityInventory,
          } : {}),
          signal: runController.signal,
          onStepChanged: (stepId) => {
            runningStepId = stepId;
            actionScope.stepId = stepId;
          },
        });

        await throwIfRunCancelled(this.runs, runId, runController.signal);
        const completion = await this.finishPlanAfterInputs(actorUserId, runId, plan, emit);
        if (completion.nextRound) return this.get(actorUserId, runId);
        plan = completion.plan;
        const output = completion.output;
        const reasonCode = completion.reasonCode;
        await this.notifyPlanningExtensionsAfterOutcome({
          runId,
          status: "completed",
          planId: plan.id,
          output,
          reasonCode,
          ...(admittedPlanSource === undefined ? {} : { source: admittedPlanSource }),
        }, emit);
        await emit({
          type: "terminal.delivery_committed",
          data: { runId, planId: plan.id, output, reasonCode },
        });
        if (
          turnResolution?.targetRunId !== undefined
          && (
            turnResolution.relation === "correct_prior"
            || turnResolution.relation === "refine_prior"
            || turnResolution.relation === "challenge_prior"
          )
        ) {
          await emit({
            type: "conversation.outcome.superseded",
            data: {
              runId,
              targetRunId: turnResolution.targetRunId,
              relation: turnResolution.relation,
            },
          });
        }
        await emit({ type: "run.completed", data: { runId, planId: plan.id, output } });
        return this.get(actorUserId, runId);
        } catch (error) {
          if (!(error instanceof AppError) || error.code !== "STEER_PENDING") throw error;
          canonicalState = await this.canonicalStates.get(runId);
          plan = await this.plans.get(plan.id);
        }
      }
    } catch (error) {
      if (process.env.AGENTLOOP_DEBUG_ERRORS === "1") console.error(error);
      const appError = error instanceof AppError
        ? error
        : new AppError("INTERNAL_ERROR", "Run failed", 500);
      if (resumePlanning !== undefined) {
        const lease = await this.planningRecovery.get(runId);
        if (lease?.state === "resuming" && (lease.lease_token !== resumePlanning.leaseToken || (lease.lease_until ?? 0) <= Date.now())) {
          return this.get(actorUserId, runId);
        }
      }
      if ((await this.runs.get(runId))?.status === "running") {
        if (planId === undefined && appError.code === "HUMAN_LOOP_REQUIRED" && appError.details?.planningInput === true) {
          const requirement = appError.details.requirement as HumanLoopRequirement;
          let request!: HumanLoopRequest;
          await this.database.transaction(async () => {
            const phase = appError.details?.phase === "intent" ? "intent" : "plan";
            const action = await this.actions.requireHumanLoopResume({ runId, metadata: { phase, inputReason: appError.details?.reason } });
            request = await this.humanLoops.create({ ...requirement, runId, actionId: action.id, origin: "planner" });
            await this.planningRecovery.wait(runId, phase, "PLANNING_INPUT_REQUIRED", request.id, this.clock());
          });
          await emit({ type: "run.waiting_user", data: { runId, requestId: request.id, kind: request.kind,
            reason: appError.details.reason, phase: appError.details.phase === "intent" ? "intent" : "planning", request } });
          return this.get(actorUserId, runId);
        }
        if (appError.code === "HUMAN_LOOP_REQUIRED" && appError.details?.inputMessageId !== undefined) return this.get(actorUserId, runId);
        const isNextRoundPlanning = resumePlanning?.context.priorRoundResult !== undefined;
        if (planId === undefined && appError.details?.initialPlanningTechnicalFailure !== true
          && appError.details?.planningCorrectionExhausted !== true
          && (appError.code === "PLANNING_ERROR" || appError.code === "PLAN_NOT_ADMITTED")
          && (resumePlanning === undefined || isNextRoundPlanning)) {
          const recovery = await this.planningRecovery.get(runId);
          const phase = await this.canonicalStates.getOptional(runId) === undefined ? "intent" : "plan";
          const table = phase === "intent" ? "run_intent_budgets" : "run_planning_budgets";
          const budget = (await this.database.records.find(table, { run_id: runId }))[0];
          const recoverableState = resumePlanning === undefined ? recovery?.state === "prepared" : recovery?.state === "resuming";
          if (recoverableState && recovery?.resume_attempts === 0 && budget !== undefined
            && planningRecoveryContext.allowedToolNames !== undefined) {
            let request!: HumanLoopRequest;
            await this.database.transaction(async () => {
              const action = await this.actions.requireHumanLoopResume({ runId, metadata: { phase, reasonCode: appError.code } });
              request = await this.humanLoops.create({
                runId, actionId: action.id, origin: "planner", kind: "confirmation",
                title: isNextRoundPlanning ? "下一轮方案暂未生成" : "执行方案暂未生成",
                prompt: isNextRoundPlanning ? "上一轮已完成，但下一轮方案暂未生成。是否使用一次额外尝试继续？" : "系统未能形成可执行方案。是否再次尝试？",
                rationale: "再次尝试会使用额外的模型调用；原任务、已完成轮次和授权范围保持不变。",
                evidenceRefs: [], responseSchema: { type: "confirm", acceptLabel: "再次尝试", rejectLabel: "停止任务" },
                resume: { mode: "recovery_review" },
              });
              await this.planningRecovery.wait(runId, phase, appError.code, request.id, this.clock());
            });
            if (isNextRoundPlanning) {
              await emit({ type: "round.next.failed", data: {
                runId,
                code: appError.code,
                recoverable: true,
              } });
            }
            await emit({ type: "run.waiting_user", data: { runId, requestId: request.id, kind: request.kind, request } });
            return this.get(actorUserId, runId);
          }
        }
        if (appError.code === "HUMAN_LOOP_REQUIRED" && planId !== undefined && runningStepId !== undefined) {
          await this.persistHumanLoopPause({
            runId,
            planId,
            stepId: runningStepId,
            requirement: appError.details?.requirement,
            sourceToolCallId: appError.details?.sourceToolCallId,
            emit,
          });
          return this.get(actorUserId, runId);
        }
        if (await this.repairFailedExecution({ actorUserId, runId, planId, stepId: runningStepId, error: appError })) {
          return this.get(actorUserId, runId);
        }
        if (await this.pauseToolResultHandoffRecovery({ runId, planId, stepId: runningStepId, error: appError })) return this.get(actorUserId, runId);
        if (await this.pauseSafeModelStreamRecovery({
          runId,
          planId,
          stepId: runningStepId,
          error: appError,
        })) {
          return this.get(actorUserId, runId);
        }
        if (planId !== undefined && runningStepId !== undefined) {
          await this.plans.failStep(planId, runningStepId, appError.message);
        }
        const status = appError.code === "CANCELLED" ? "cancelled" : "failed";
        const output = status === "failed" ? await partialOutputForFailure(appError) : undefined;
        if ((await this.runs.get(runId))?.status !== "running") return this.get(actorUserId, runId);
        await this.terminal.commitStopped({ runId, planId, status, reasonCode: appError.code, output });
        await this.notifyPlanningExtensionsAfterOutcome({
          runId,
          status,
          ...(planId === undefined ? {} : { planId }),
          reasonCode: appError.code,
          ...(admittedPlanSource === undefined ? {} : { source: admittedPlanSource }),
        }, emit);
        await emit({
          type: status === "cancelled" ? "run.cancelled" : "run.failed",
          data: {
            runId,
            planId,
            code: appError.code,
            message: appError.message,
            ...(output === undefined ? {} : { output }),
            ...(appError.details === undefined ? {} : { details: appError.details }),
          },
        });
      }
      throw new AppError(appError.code, appError.message, appError.status, {
        ...(appError.details ?? {}),
        runId,
      });
    } finally {
      if (this.activeRunControllers.get(runId) === runController) {
        this.activeRunControllers.delete(runId);
      }
    }
  }

  /** Every completion entrance shares the same input fence, including recovery and HIL. */
  private async finishPlanAfterInputs(actorUserId: string, runId: string, initialPlan: ExecutionPlan,
    emit: (event: RuntimeEvent) => Promise<void>): Promise<{ plan: ExecutionPlan; output: string; reasonCode: string; nextRound: boolean }> {
    if (!this.eventJournal) await this.flushRunEvents(runId);
    let plan = initialPlan;
    for (;;) {
      const output = finalPlanOutput(plan, await this.canonicalStates.get(runId));
      try {
        await new RunInputRepository(this.database).checkpoint(runId);
        if (await this.advanceRoundIfNeeded(actorUserId, runId, plan, output, emit)) return { plan, output, reasonCode: "next_round", nextRound: true };
        const reasonCode = await commitCompletedPlan(this.terminal, await this.plans.assessments(plan.id), plan, runId, output);
        return { plan, output, reasonCode, nextRound: false };
      } catch (error) {
        if (!(error instanceof AppError) || error.code !== "STEER_PENDING") throw error;
        const run = await this.get(actorUserId, runId);
        const state = await this.canonicalStates.get(runId);
        const contextRow = await this.planningRecovery.get(runId);
        if (contextRow === undefined) throw new AppError("CONFLICT", "Steer continuation requires the admitted Run context", 409);
        const context = JSON.parse(contextRow.context_json) as PlanningRecoveryContext;
        const visibleDirectories = await this.runs.visibleDirectoriesForRun(runId);
        const sources = (await this.sources.listByRun(runId)).map(sourceSummary);
        const privateSkills = (await this.skills.resolveForConversation(actorUserId)).filter(skill => context.allowedSkillIds?.includes(skill.id));
        const allTools = composeRunTools({ coreTools: this.coreTools, sourceRepository: this.sources, privateSkills, visibleDirectories, uploadedSources: sources,
          additionalTools: await this.connectorToolsForRun({ runId, actorUserId, conversationId: run.conversationId, connectionIds: context.connectorConnectionIds }) });
        const workspaceRoot = run.conversationId === undefined ? await this.workspace.ensureOwnerWorkspace(actorUserId)
          : await this.workspace.ensureConversationWorkspace(actorUserId, run.conversationId);
        const rootGrant = createCapabilityGrant({ actorUserId, runId, ...(run.conversationId === undefined ? {} : { conversationId: run.conversationId }),
          depth: run.depth, workspaceRoot, visibleDirectories, uploadedSources: sources, allowedToolNames: context.allowedToolNames ?? [], allowedSkillIds: privateSkills.map(skill => skill.id) });
        const scope: { planId?: string; stepId?: string } = { planId: plan.id };
        const model = new ActionTrackedModel(this.modelFactory(this.retryReporter(runId), run.modelKey), this.actions, runId, () => scope,
          state.intent.runtimeClock, state.intent.turnResolution?.temporalScope, state.intent.turnResolution?.recurringTime);
        plan = await this.executePlanSteps({ actorUserId, runId, privateSkills, rootGrant, plan: await this.plans.get(plan.id), canonicalState: state,
          model, assessor: this.assessorFactory(model), defaultAssessmentPolicyEnabled: this.defaultAssessmentPolicyEnabled,
          registry: new ToolRegistry(allTools, { plugins: this.toolExecutionPlugins }), visibleDirectories, sources, emit,
          signal: this.activeRunControllers.get(runId)?.signal,
          onStepChanged: stepId => { scope.stepId = stepId; } });
      }
    }
  }

  private assertPlanningHost(state: CanonicalRunState | undefined, context?: PlanningRecoveryContext): void {
    const progressive = state?.planningState;
    const snapshot = context?.progressivePlanning;
    const marker = state?.executionProtocol?.planAdmission ?? context?.executionProtocol?.planAdmission;
    if (!progressive && !snapshot && marker === undefined) return;
    if (marker !== "progressive-v1" || !this.progressivePlanning || (!progressive && !snapshot)) {
      throw new AppError("CONFLICT", "Run requires a progressive-capable isolated execution host", 409);
    }
    if (snapshot) {
      const snap = createRunPlanningState(snapshot);
      if (state && (!progressive || JSON.stringify(progressive.limits) !== JSON.stringify(snap.limits))) {
        throw new AppError("CONFLICT", "Planning recovery configuration differs from the Run authority", 409);
      }
    }
    const limits = progressive?.limits ?? snapshot!;
    if (this.progressivePlanning.executionIsolation !== "exclusive-storage-v1"
      || this.progressivePlanning.maxRounds !== limits.maxRounds
      || this.progressivePlanning.maxPlanningCalls !== limits.maxPlanningCalls
      || this.progressivePlanning.maxStepExecutions !== limits.maxStepExecutions) {
      throw new AppError("CONFLICT", "Run progressive budgets differ from the configured host", 409);
    }
  }

  private async advanceRoundIfNeeded(actorUserId: string, runId: string, plan: ExecutionPlan, output: string,
    emit: (event: RuntimeEvent) => Promise<void>): Promise<boolean> {
      const currentCanonicalState = await this.canonicalStates.get(runId);
      const progress = decideRoundProgress(plan, currentCanonicalState);
      if (progress.kind === "next_round") {
        const roundNumber = await this.rounds.roundForPlan(runId, plan.id);
        const recovery = await this.planningRecovery.get(runId);
        if (recovery === undefined) throw new AppError("CONFLICT", "Planning context is missing before next Round", 409);
        const context = JSON.parse(recovery.context_json) as PlanningRecoveryContext;
        const nextContext: PlanningRecoveryContext = {
          ...context,
          roundResultBindings: [...(context.roundResultBindings ?? []), ...plan.steps.filter((step) => step.retiredAt === undefined && step.evidence?.publishedResult !== undefined).map((step) => ({
            schema: "agentloop.resultBinding/v1" as const,
            result: step.evidence!.publishedResult!.ref,
            relation: "continue_prior" as const,
          }))],
          targetScopeIds: progress.openTargetIds,
          priorRoundResult: {
            schema: "agentloop.roundResultCard/v1",
            roundNumber,
            planId: plan.id,
            planVersion: plan.version,
            outputSummary: output.slice(0, 8_000),
            decision: {
              kind: "next_round",
              openGapIds: progress.openGapIds,
              openTargetIds: progress.openTargetIds,
            },
            resultRefs: plan.steps.flatMap((step) => step.retiredAt === undefined && step.evidence?.publishedResult !== undefined
              ? [step.evidence.publishedResult.ref] : []),
          },
        };
        const nextCanonicalState = beginCanonicalRound(currentCanonicalState, Date.now());
        try {
          await this.terminal.commitRound(runId, plan.id, output, progress, nextCanonicalState, nextContext);
        } catch (error) {
          await emit({ type: "round.next.failed", data: {
            runId,
            roundNumber: roundNumber + 1,
            code: error instanceof AppError ? error.code : "INTERNAL_ERROR",
          } });
          throw error;
        }
        const leaseToken = randomUUID();
        if (!await this.planningRecovery.acquireLease(runId, leaseToken, Date.now(), 60_000)) {
          throw new AppError("CONFLICT", "Next Round planning lease could not be acquired", 409);
        }
        await emit({ type: "round.completed", data: { runId, planId: plan.id, roundNumber, decision: progress } });
        void this.resumePlanningRun(actorUserId, runId, leaseToken).catch(async (error) => {
          await this.appendRunEvent(runId, { type: "round.next.failed", data: { runId, code: error instanceof AppError ? error.code : "INTERNAL_ERROR" } });
        });
        await emit({ type: "round.next.started", data: { runId, roundNumber: roundNumber + 1, targetScopeIds: progress.openTargetIds } });
        return true;
      }
      return false;
  }

  private async priorRoundEvidenceForPlanning(runId: string, bindings: readonly import("./runtime-result.ts").RuntimeResultBinding[]): Promise<NonNullable<TaskSpec["reusableRoundEvidence"]>> {
    if (bindings.length === 0) return { kinds: [], toolSourceIds: [] };
    const boundIds = new Set(bindings.map(binding => binding.result.resultId));
    const committedIds = new Set((await this.rounds.history(runId)).flatMap(round => round.result?.steps.map(step => step.result.resultId) ?? []));
    const kinds = new Set<import("../planning/contracts.ts").EvidenceKind>();
    const sources = new Set<string>();
    for (const plan of await this.plans.listByRun(runId)) for (const step of plan.steps) {
      const result = step.evidence?.publishedResult;
      if (step.status !== "completed" || result === undefined || !boundIds.has(result.ref.resultId) || !committedIds.has(result.ref.resultId)) continue;
      const observed = step.evidence!.toolCalls.filter(call => !call.isError).flatMap(call => call.admittedEvidenceKinds ?? []);
      for (const kind of observed) if ((importedEvidenceKinds as readonly string[]).includes(kind)) kinds.add(kind as import("../planning/contracts.ts").EvidenceKind);
      if (observed.length > 0) for (const id of step.executionBinding.requiredToolSourceIds ?? []) sources.add(id);
    }
    return { kinds: [...kinds], toolSourceIds: [...sources] };
  }

  private async resolvePlanningExtensions(input: {
    task: TaskSpec;
    actorUserId: string;
    responseOnly: boolean;
    modelKey?: string;
    conversationId?: string;
    emit: (event: RuntimeEvent) => Promise<void>;
  }): Promise<{
    proposal?: PlanProposal;
    proposalSource?: PlanningExtensionProposalSource;
    contexts: PlanningExtensionContext[];
  }> {
    if (this.planningExtensions.length === 0) return { contexts: [] };
    const contexts: PlanningExtensionContext[] = [];
    for (const extension of this.planningExtensions) {
      try {
        const extensionInput: PlanningExtensionInput = {
          actorUserId: input.actorUserId,
          canonicalState: input.task.canonicalState,
          responseOnly: input.responseOnly,
          ...(input.modelKey === undefined ? {} : { modelKey: input.modelKey }),
          ...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
          availableSkills: input.task.availableSkills,
          selectedSkillRoles: input.task.selectedSkillRoles ?? [],
          availableToolNames: input.task.availableToolNames,
          availableTools: input.task.availableTools ?? input.task.availableToolNames.map((name) => ({ name, description: "" })),
          ...(input.task.workspaceFacts === undefined ? {} : { workspaceFacts: input.task.workspaceFacts }),
          visibleDirectories: input.task.visibleDirectories ?? [],
          sources: input.task.sources ?? [],
          ...(input.task.conversationWorkingSet === undefined ? {} : { conversationWorkingSet: input.task.conversationWorkingSet }),
        };
        const decision = await extension.beforePlanning(extensionInput);
        await input.emit({
          type: "planning.extension.decision",
          data: {
            extensionName: extension.name,
            kind: decision.kind,
            ...(decision.kind === "planner_context" ? planningExtensionContextTelemetry(decision.context) : {}),
            ...(decision.kind === "plan_proposal" ? {
              templateId: decision.source.templateId,
              score: decision.source.score,
              stepCount: decision.proposal.steps.length,
            } : {}),
          },
        });
        if (decision.kind === "planner_context") {
          contexts.push(decision.context);
          continue;
        }
        if (decision.kind === "plan_proposal") {
          return {
            proposal: decision.proposal,
            proposalSource: decision.source,
            contexts,
          };
        }
      } catch (error) {
        await input.emit({
          type: "planning.extension.failed",
          data: {
            extensionName: extension.name,
            message: error instanceof Error ? error.message : "Planning extension failed",
          },
        });
      }
    }
    return { contexts };
  }

  private async notifyPlanningExtensionsAfterAdmission(
    observation: PlanAdmissionObservation,
    emit: (event: RuntimeEvent) => Promise<void>,
  ): Promise<void> {
    for (const extension of this.planningExtensions) {
      if (extension.afterPlanAdmission === undefined) continue;
      try {
        await extension.afterPlanAdmission(observation);
      } catch (error) {
        await emit({
          type: "planning.extension.feedback_failed",
          data: {
            extensionName: extension.name,
            phase: "afterPlanAdmission",
            message: error instanceof Error ? error.message : "Planning extension feedback failed",
          },
        });
      }
    }
  }

  private async notifyPlanningExtensionsAfterOutcome(
    observation: RuntimeOutcomeObservation,
    emit: (event: RuntimeEvent) => Promise<void>,
  ): Promise<void> {
    for (const extension of this.planningExtensions) {
      if (extension.afterOutcome === undefined) continue;
      try {
        await extension.afterOutcome(observation);
      } catch (error) {
        await emit({
          type: "planning.extension.feedback_failed",
          data: {
            extensionName: extension.name,
            phase: "afterOutcome",
            message: error instanceof Error ? error.message : "Planning extension feedback failed",
          },
        });
      }
    }
  }

  private async drainPausedInputs(actorUserId: string, runId: string): Promise<void> {
    if (this.isRunExecuting(runId) || !await this.humanLoops.hasOpen(runId)) return;
    const run = await this.get(actorUserId, runId);
    if (run.status !== "running") return;
    const state = await this.canonicalStates.getOptional(runId);
    if (state === undefined) return;
    const privateSkills = await this.skills.resolveForConversation(actorUserId);
    const visibleDirectories = await this.runs.visibleDirectoriesForRun(runId);
    const sources = (await this.sources.listByRun(runId)).map(sourceSummary);
    const contextRow = await this.planningRecovery.get(runId);
    const context = contextRow === undefined ? undefined : JSON.parse(contextRow.context_json) as PlanningRecoveryContext;
    const workspaceRoot = run.conversationId === undefined ? await this.workspace.ensureOwnerWorkspace(actorUserId)
      : await this.workspace.ensureConversationWorkspace(actorUserId, run.conversationId);
    const rootGrant = createCapabilityGrant({ actorUserId, runId, ...(run.conversationId === undefined ? {} : { conversationId: run.conversationId }),
      depth: run.depth, workspaceRoot, visibleDirectories, uploadedSources: sources,
      allowedToolNames: context?.allowedToolNames ?? [], allowedSkillIds: context?.allowedSkillIds ?? [] });
    const model = new ActionTrackedModel(this.modelFactory(this.retryReporter(runId), run.modelKey), this.actions, runId, () => ({}),
      state.intent.runtimeClock, state.intent.turnResolution?.temporalScope, state.intent.turnResolution?.recurringTime);
    const plan = await optionalPlanByRun(this.plans, runId);
    if (this.isRunExecuting(runId)) return;
    const controller = new AbortController();
    this.activeRunControllers.set(runId, controller);
    let release!: () => void;
    this.executionIdle.set(runId, new Promise<void>(resolve => { release = resolve; }));
    try {
      await this.processRunInputs({ actorUserId, runId, model, canonicalState: state, privateSkills, rootGrant, visibleDirectories, sources,
        plan, signal: controller.signal });
    } finally {
      if (this.activeRunControllers.get(runId) === controller) this.activeRunControllers.delete(runId);
      this.executionIdle.delete(runId); release();
    }
  }

  private async resumeInputClarification(actorUserId: string, runId: string, planId?: string): Promise<void> {
    await this.whenExecutionIdle(runId);
    if (planId === undefined) return this.resumePlanningRun(actorUserId, runId);
    if (this.isRunExecuting(runId)) throw new AppError("CONFLICT", "Run is already executing", 409);
    const controller = new AbortController();
    this.activeRunControllers.set(runId, controller);
    let release!: () => void;
    this.executionIdle.set(runId, new Promise<void>(resolve => { release = resolve; }));
    try {
      const emit = (event: RuntimeEvent) => this.appendRunEvent(runId, event);
      const completion = await this.finishPlanAfterInputs(actorUserId, runId, await this.plans.get(planId), emit);
      if (!completion.nextRound) {
        await emit({ type: "terminal.delivery_committed", data: { runId, planId, output: completion.output, reasonCode: completion.reasonCode } });
        await emit({ type: "run.completed", data: { runId, planId, output: completion.output } });
      }
    } finally {
      if (this.activeRunControllers.get(runId) === controller) this.activeRunControllers.delete(runId);
      this.executionIdle.delete(runId); release();
    }
  }

  private async processRunInputs(input: {
    actorUserId: string; runId: string; model: ModelAdapter; canonicalState: CanonicalRunState;
    privateSkills: readonly PrivateSkill[]; rootGrant: CapabilityGrant;
    visibleDirectories: readonly VisibleDirectoryGrant[]; sources: readonly UploadedSourceSummary[];
    plan?: ExecutionPlan; signal?: AbortSignal;
  }): Promise<{ state: CanonicalRunState; plan?: ExecutionPlan }> {
    const queue = new RunInputRepository(this.database), token = randomUUID();
    let state = await this.canonicalStates.get(input.runId), plan = input.plan;
    for (;;) {
      let message: RunInputMessage | undefined;
      try { message = await queue.claim(input.runId, token); }
      catch (error) {
        if (!(error instanceof AppError) || error.code !== "CONFLICT") throw error;
        throwIfAbortSignal(input.signal);
        await waitForInputOwner(100, undefined, { signal: input.signal });
        continue;
      }
      if (message === undefined) return { state, ...(plan === undefined ? {} : { plan }) };
      const heartbeat = setInterval(() => { void queue.renew(input.runId, token).catch(() => undefined); }, 30_000);
      heartbeat.unref();
      try {
        state = await this.canonicalStates.get(input.runId);
        const baseState = state, basePlan = plan;
        const events = await this.runtimeEvents(input.runId);
        const actions = await this.actions.list(input.runId);
        const humanLoop = await this.humanLoops.current(input.runId);
        const response = message.requestId.startsWith("hil_") ? (await this.database.records.find("human_loop_responses", { id: message.requestId.slice(4), run_id: input.runId }))[0] : undefined;
        const clarification = response === undefined ? undefined : (await this.database.records.find("human_loop_requests", { id: response.request_id, status: "answered" }))[0];
        const clarificationSource = clarification === undefined ? undefined : {
          question: clarification.prompt,
          originalMessages: (await queue.list(input.runId)).filter(prior => (JSON.parse(clarification.evidence_refs_json) as string[]).includes(prior.id)),
        };
        let actionId = "";
        await this.actions.execute({ runId: input.runId, ...(plan === undefined ? {} : { planId: plan.id }),
          kind: "planning", replayPolicy: "safe", deadlineMs: 900_000,
          metadata: { purpose: "steer", messageId: message.id, canonicalRevision: state.revision }, onDispatched: action => { actionId = action.id; },
        }, async () => {
          const decisionFeedback: { feedback: string; decision?: unknown }[] = [];
          let decision: Awaited<ReturnType<typeof decideRunInput>> | undefined;
          const capabilityInventories = events.filter(event => event.type === "runtime.capability_snapshot.created").map(event => event.data.snapshot);
          for (let attempt = 1; attempt <= 3; attempt++) {
            try {
              decision = await decideRunInput({ model: input.model, message, state, feedback: decisionFeedback,
                evidence: { plan: plan === undefined ? undefined : { id: plan.id, version: plan.version, goal: plan.goal,
                  steps: plan.steps.filter(step => step.retiredAt === undefined).map(step => ({ id: step.id, objective: step.objective, status: step.status,
                    result: step.evidence?.publishedResult === undefined ? undefined : { ref: step.evidence.publishedResult.ref, content: step.evidence.publishedResult.payload.content.slice(0, 2400) } })) },
                  actions: actions.slice(-80).map(action => ({ id: action.id, stepId: action.stepId, kind: action.kind, state: action.state, effectState: action.effectState,
                    toolName: action.metadata.toolName, errorCode: action.errorCode })), humanLoop, clarificationSource,
                  runtimeCapabilityInventories: capabilityInventories,
                  recentEvents: events.slice(-40).map(event => ({ seq: event.seq, type: event.type })) }, signal: input.signal });
              break;
            } catch (error) {
              if (!(error instanceof AppError) || error.code !== "PLANNING_ERROR") throw error;
              const failure = { feedback: error.message, ...(error.details?.decision === undefined ? {} : { decision: error.details.decision }) };
              decisionFeedback.push(failure);
              await this.appendRunEvent(input.runId, { type: "run.input.decision_attempt_failed", data: { messageId: message.id, attempt, code: error.code, ...failure } });
            }
          }
          decision ??= { kind: "clarify", explanation: "补充要求已保留，但未能完成后续执行要求的解析，执行已暂停。请确认希望如何继续。" };
          if (humanLoop !== undefined && decision.kind !== "answer" && decision.kind !== "cancel") decision = {
            kind: "clarify", explanation: `已有待回答问题，请通过该问题的回答入口处理。${decision.explanation}`,
          };
          if (decision.kind === "cancel") {
            await queue.finish(message, token, "applied", { kind: "cancel", explanation: decision.explanation, canonicalRevision: state.revision });
            throw new AppError("CANCELLED", "User requested cancellation through Steer", 409);
          }
          if (decision.kind !== "amend") {
            let request: HumanLoopRequest | undefined;
            await queue.finish(message, token, decision.kind === "answer" ? "answered" : "needs_clarification",
              { kind: decision.kind, explanation: decision.explanation, canonicalRevision: state.revision }, async () => {
                if (decision.kind !== "clarify" || humanLoop !== undefined) return;
                request = await this.humanLoops.create({ runId: input.runId, ...(plan === undefined ? {} : { planId: plan.id }),
                  origin: "assessor", kind: "input", title: "需要澄清补充要求", prompt: decision.explanation,
                  rationale: "执行将在确认补充要求后继续。补充消息不会扩大原有授权。", evidenceRefs: [message.id],
                  responseSchema: { type: "form", fields: [{ id: "clarification", label: "补充说明", valueType: "textarea", required: true, maxLength: 4000 }] },
                  resume: { mode: "run_input" } });
                if (plan === undefined) await this.planningRecovery.wait(input.runId, "plan", "RUN_INPUT_CLARIFICATION", request.id, this.clock());
              });
            if (request !== undefined) {
              await this.appendRunEvent(input.runId, { type: "run.waiting_user", data: { runId: input.runId, requestId: request.id, kind: request.kind, request } });
              throw new AppError("HUMAN_LOOP_REQUIRED", decision.explanation, 409, { inputMessageId: message.id });
            }
            return;
          }
          const intent = parseConversationTaskIntent(decision.taskIntent);
          if (intent === undefined || intent.deliverables.length === 0) throw new AppError("PLANNING_ERROR", "Steer must preserve a valid complete delivery inventory", 422);
          const understanding = understandTask({ objective: decision.effectiveGoal!, userConstraints: decision.userConstraints,
            evidenceDemand: state.intent.understanding.evidence.need, resolvedTaskIntent: intent });
          const turnResolution = state.intent.turnResolution === undefined ? undefined : { ...state.intent.turnResolution,
            effectiveGoal: decision.effectiveGoal!, taskIntent: intent, userConstraints: decision.userConstraints! };
          const amended = amendCanonicalIntent(state, { messageId: message.id, seq: message.seq, text: message.text,
            explanation: decision.explanation, understanding, ...(turnResolution === undefined ? {} : { turnResolution }) });
          let admitted: ExecutionPlan | undefined;
          let retiredStepIds: string[] = [];
          if (basePlan !== undefined) {
            const allTools = composeRunTools({ coreTools: this.coreTools, sourceRepository: this.sources, privateSkills: input.privateSkills,
              visibleDirectories: input.visibleDirectories, uploadedSources: input.sources,
              additionalTools: await this.connectorToolsForRun({ runId: input.runId, actorUserId: input.actorUserId,
                conversationId: input.rootGrant.conversationId, connectionIds: this.connectorConnectionIdsByRunId.get(input.runId) ?? [] }),
            });
            const tools = toolSummaries(allTools, input.rootGrant.allowedToolNames);
            const completed = basePlan.steps.filter(step => step.status === "completed" && step.evidence?.publishedResult !== undefined);
            const bindings = [...(basePlan.resultBindings ?? []), ...completed.map(step => ({ schema: "agentloop.resultBinding/v1" as const,
              result: step.evidence!.publishedResult!.ref, relation: "continue_prior" as const }))];
            const toolSourceIds = [...new Set(completed.flatMap(step => (step.executionBinding.requiredToolSourceIds ?? [])))];
            const kinds = [...new Set(completed.flatMap(step => step.evidence!.toolCalls.filter(call => !call.isError).flatMap(call => call.admittedEvidenceKinds ?? [])))].filter((kind): kind is import("../planning/contracts.ts").EvidenceKind => (importedEvidenceKinds as readonly string[]).includes(kind));
            const retired = basePlan.steps.filter(step => step.retiredAt === undefined).map(step => step.id);
            const revisionFeedback: { feedback: string; evidenceRefs: readonly string[]; proposal?: PlanProposal }[] = [];
            const requiredSkillIds = resolveCapabilityRequirements(turnResolution?.requiredCapabilityReferences ?? [], input.privateSkills, tools).skillIds;
            const revisedSkillRoles = selectPlanningSkillRoles(input.privateSkills, understanding, requiredSkillIds, input.sources);
            const revisedSkills = [...new Map([...revisedSkillRoles.map(item => item.skill),
              ...smallPlanningCatalog(input.privateSkills)].map(skill => [skill.id, skill])).values()];
            for (let attempt = 1; attempt <= 3; attempt++) {
              try {
                const proposal = await this.plannerFactory(input.model).plan({ runId: input.runId, canonicalState: amended, planAdmissionPolicy: amended.planningState?.policy,
                  userAuthority: await this.userAuthority(input.runId, amended),
                  availableSkills: revisedSkills, selectedSkillRoles: revisedSkillRoles.map(item => item.selection),
                  availableToolNames: [...input.rootGrant.allowedToolNames], availableTools: tools,
                  availableCapabilities: [...planningCapabilitiesFromTools(tools, input.sources), ...planningCapabilitiesFromSkills(revisedSkills)],
                  visibleDirectories: input.visibleDirectories, sources: input.sources, roundResultBindings: bindings,
                  reusableRoundEvidence: { kinds, toolSourceIds }, planningExtensionContexts: [{ schema: "agentloop.planningExtensionContext/v1",
                    extensionName: "runtime-input", kind: "steer", content: { message, previousPlan: basePlan,
                    actions, revisionFeedback, runtimeCapabilityInventories: capabilityInventories,
                    instruction: "Plan only the remaining work under the amended intent. Previous Steps are archived; reuse their published Results and recorded Tool receipts. Never repeat a confirmed external action or assume an unknown action succeeded. Address the independent assessment feedback from previous revision attempts. Capability inventories describe availability, not new execution authority; when a relevant capability is unavailable, explain the recorded reason rather than exploring unrelated sources." } }],
                }, input.signal, event => this.appendRunEvent(input.runId, event));
                // New contracts have new identities. Archived completed facts remain readable through explicit bindings.
                const prefix = `steer${message.seq}.`;
                const namespaced = { ...proposal, steps: proposal.steps.map(step => ({ ...step, id: prefix + step.id,
                  ...(step.parentId === undefined ? {} : { parentId: prefix + step.parentId }), dependencies: step.dependencies.map(id => prefix + id) })) };
                admitted = admitPlan({ runId: input.runId, proposal: bindRequiredSkillCompanions(namespaced, input.privateSkills), canonicalState: amended, admissionPolicy: amended.planningState?.policy,
                  availableSkills: input.privateSkills, availableToolNames: input.rootGrant.allowedToolNames, availableTools: tools,
                  availableCapabilities: planningCapabilitiesForAdmittedProposal(namespaced, input.privateSkills, tools, input.sources),
                  availableUploadedSourceIds: input.sources.map(source => source.id), availableVisibleDirectoryIds: input.visibleDirectories.map(directory => directory.id),
                  resultBindings: bindings, reusableEvidenceKinds: kinds, reusableToolSourceIds: toolSourceIds,
                });
                const assessment = await this.planRevisionAssessorFactory(input.model).assess({ runId: input.runId, userInput: amended.intent.userInput,
                  canonicalState: amended, currentPlan: basePlan, proposal: namespaced, retiredStepIds: retired,
                  userAuthority: await this.userAuthority(input.runId, amended),
                  recoveryAction: { id: actionId, kind: "planning", replayPolicy: "safe", metadata: { reason: "steer", messageId: message.id,
                    unresolvedActionEffects: await this.unresolvedUnsafeEffects(input.runId, basePlan.id) } } });
                await this.appendRunEvent(input.runId, { type: "plan.steer_revision_assessed", data: {
                  messageId: message.id, planId: basePlan.id, attempt, approved: assessment.approved,
                  feedback: assessment.feedback, evidenceRefs: assessment.evidenceRefs, proposal: namespaced,
                } });
                if (assessment.approved) { retiredStepIds = retired; break; }
                admitted = undefined;
                revisionFeedback.push({ feedback: assessment.feedback, evidenceRefs: assessment.evidenceRefs, proposal: namespaced });
              } catch (error) {
                if (!(error instanceof AppError) || !["PLANNING_ERROR", "PLAN_NOT_ADMITTED", "ASSESSMENT_ERROR"].includes(error.code)) throw error;
                admitted = undefined;
                revisionFeedback.push({ feedback: error.message, evidenceRefs: [] });
                await this.appendRunEvent(input.runId, { type: "plan.steer_revision_attempt_failed", data: {
                  messageId: message.id, planId: basePlan.id, attempt, code: error.code, feedback: error.message,
                } });
              }
            }
            if (admitted === undefined) {
              const explanation = "我已收到您的补充要求，但多次调整后仍未能确认后续计划满足要求，执行已暂停。请补充说明希望如何继续，或要求我重新尝试。";
              let request: HumanLoopRequest | undefined;
              await queue.finish(message, token, "needs_clarification", { kind: "clarify", explanation,
                reason: "steer_revision_not_approved", assessments: revisionFeedback.map(({ feedback, evidenceRefs }) => ({ feedback, evidenceRefs })) }, async () => {
                request = await this.humanLoops.create({ runId: input.runId, planId: basePlan.id,
                  origin: "assessor", kind: "input", title: "需要确认如何继续", prompt: explanation,
                  rationale: "补充要求已保留；在后续计划确认前不会继续执行原计划。", evidenceRefs: [message.id],
                  responseSchema: { type: "form", fields: [{ id: "clarification", label: "如何继续", valueType: "textarea", required: true, maxLength: 4000 }] },
                  resume: { mode: "run_input" } });
              });
              await this.appendRunEvent(input.runId, { type: "run.waiting_user", data: { runId: input.runId, requestId: request!.id, kind: request!.kind, request } });
              throw new AppError("HUMAN_LOOP_REQUIRED", explanation, 409, { inputMessageId: message.id });
            }
          }
          await queue.finish(message, token, "applied", { kind: "amend", explanation: decision.explanation,
            basedOnCanonicalRevision: baseState.revision, intentRevision: amended.intent.revision,
            ...(basePlan === undefined ? {} : { planId: basePlan.id, planVersion: basePlan.version + 1 }) }, async () => {
            state = await this.canonicalStates.commit({ expectedRevision: baseState.revision, state: amended, reason: `steer:${message.id}` });
            if (basePlan !== undefined && admitted !== undefined) {
              plan = await this.plans.revise({ planId: basePlan.id, proposal: admitted, retiredStepIds,
                reason: decision.explanation, actionId, steerMessageId: message.id });
              state = await this.canonicalStates.commit({ expectedRevision: state.revision,
                state: reviseCanonicalPlan(state, plan, Date.now(), state.gaps.filter(gap => gap.status === "open" && gap.targetId === undefined && gap.stepId !== undefined).map(gap => ({ gapId: gap.id, replacementStepIds: plan!.steps.filter(step => step.retiredAt === undefined && step.kind === "leaf").map(step => step.id) }))), reason: `steer_plan:${message.id}` });
            }
          });
        });
      } finally { clearInterval(heartbeat); await queue.release(input.runId, token); }
    }
  }

  /** Rebuild advisory memory through the plugin's current owner/revision,
   * validity and applicability fences. Recovery transcripts do not carry
   * the system augmentations from the suspended execution segment. */
  private async restoreExecutionMemory(input: Parameters<RunService["executePlanStepsOnce"]>[0]): Promise<Parameters<RunService["executePlanStepsOnce"]>[0]> {
    const augmentations = (input.initialRuntimePromptAugmentations ?? []).filter(item => item.source !== "local_memory");
    if (!augmentations.some(item => item.source === "runtime_capability_availability")) {
      const snapshots = (await this.runtimeEvents(input.runId)).filter(event => event.type === "runtime.capability_snapshot.created")
        .map(event => event.data.snapshot as unknown as RuntimeCapabilitySnapshot);
      const availability = capabilityAvailabilityAugmentation(snapshots);
      if (availability !== undefined) augmentations.push(availability);
    }
    let confirmedResponseMemory: InteractionMemoryProjection | undefined;
    if (this.memory !== undefined) {
      const understanding = input.canonicalState.intent.understanding;
      for (const target of ["planner", "response"] as const) {
        try {
          const projection = await this.memory.recall({ runId: input.runId, target,
            stepContext: { goal: input.canonicalState.intent.turnResolution?.effectiveGoal ?? input.plan.goal },
            taskFingerprint: { taskKind: understanding.operation, domain: understanding.operationProfiles[0],
              artifactKind: understanding.deliverable.kind, sourceKind: understanding.evidence.sourceKinds[0] },
            budget: { maxItems: 12, maxTokens: 1_200 },
            onDiagnostic: async diagnostic => { await input.emit({ type: "memory.recall.assessed", data: { target, phase: "execution_resume", ...diagnostic } }); },
          });
          if (!projection) continue;
          await input.emit({ type: "memory.recalled", data: { target: projection.target, phase: "execution_resume",
            projectionId: projection.id, memoryRevisionIds: projection.memoryRevisionIds } });
          if (projection.target === "planner") {
            const method = planningMemoryPromptAugmentation(projection);
            if (method) augmentations.push(method);
          } else if (projection.target === "response") {
            confirmedResponseMemory = projection;
            augmentations.push(interactionMemoryPromptAugmentation(projection));
          }
        } catch (error) {
          await input.emit({ type: "memory.recall_failed", data: { runId: input.runId, target, phase: "execution_resume",
            message: error instanceof Error ? error.message : String(error) } });
        }
      }
    }
    return { ...input, initialRuntimePromptAugmentations: augmentations, confirmedResponseMemory, memoryContextPrepared: true };
  }

  private async executePlanSteps(input: Parameters<RunService["executePlanStepsOnce"]>[0]): Promise<ExecutionPlan> {
    const existingController = this.activeRunControllers.get(input.runId);
    const controller = existingController ?? new AbortController();
    if (existingController === undefined) this.activeRunControllers.set(input.runId, controller);
    let current = { ...input, signal: input.signal === undefined ? controller.signal : AbortSignal.any([input.signal, controller.signal]) };
    let refreshMemory = input.initialRecovery !== undefined || input.memoryContextPrepared !== true;
    try {
      for (;;) {
        try {
          await new RunInputRepository(this.database).checkpoint(input.runId);
          if (refreshMemory) {
            current = { ...current, ...await this.restoreExecutionMemory(current) };
            refreshMemory = false;
          }
          return await this.executePlanStepsOnce(current);
        } catch (error) {
          if (!(error instanceof AppError) || error.code !== "STEER_PENDING") throw error;
          const result = await this.processRunInputs({ ...current, plan: await this.plans.get(current.plan.id) });
          const events = await this.resolveToolArgumentReferences(await this.runtimeEvents(input.runId));
          const transcripts = result.plan!.steps.filter(step => step.retiredAt !== undefined || step.status === "running").map(step =>
            reconstructRecoveryTranscript({ userInput: result.state.intent.userInput, stepId: step.id, events }));
          const toolEvidence = [...new Map(transcripts.flatMap(item => item.toolEvidence).map(item => [item.toolCallId, item])).values()];
          current = { ...current, plan: result.plan!, canonicalState: result.state,
            initialRecovery: {
              ...(result.plan!.steps.find(step => step.retiredAt === undefined && step.status === "running") === undefined ? {} : { resumeStepId: result.plan!.steps.find(step => step.retiredAt === undefined && step.status === "running")!.id }),
              steps: new Map(result.plan!.steps.filter(step => step.retiredAt === undefined && step.status !== "completed").map(step => [step.id, {
                messages: [{ role: "user" as const, content: result.state.intent.userInput }, ...transcripts.flatMap(item => item.messages.slice(1))],
                toolEvidence, facts: { inputRevision: result.state.intent.revision },
              }])),
            },
          };
          refreshMemory = true;
        }
      }
    } finally {
      if (existingController === undefined && this.activeRunControllers.get(input.runId) === controller) {
        this.activeRunControllers.delete(input.runId);
      }
    }
  }

  private async executePlanStepsOnce(input: {
    /** Only rejudge the exact saved candidate; never enter the execution model loop. */
    assessmentRetry?: AssessmentCheckpoint;
    actorUserId: string;
    runId: string;
    privateSkills: readonly PrivateSkill[];
    rootGrant: CapabilityGrant;
    plan: ExecutionPlan;
    canonicalState: CanonicalRunState;
    model: ModelAdapter;
    assessor: StepAssessor;
    defaultAssessmentPolicyEnabled: boolean;
    registry: ToolRegistry;
    emit: (event: RuntimeEvent) => Promise<void>;
    visibleDirectories: readonly VisibleDirectoryGrant[];
    sources: readonly UploadedSourceSummary[];
    conversationHistory?: readonly ModelMessage[];
    conversationWorkingSet?: ConversationWorkingSet;
    initialRuntimePromptAugmentations?: readonly RuntimePromptAugmentation[];
    memoryContextPrepared?: boolean;
    confirmedResponseMemory?: InteractionMemoryProjection;
    currentTurnMemoryCommit?: CurrentTurnMemoryCommitState;
    /** Informational, frozen source metadata for a response-only capability reply. */
    runtimeCapabilitySnapshot?: RuntimeCapabilitySnapshot;
    runtimeSkillCatalog?: readonly Pick<PrivateSkill, "id" | "name" | "description">[];
    /** Availability of the requested capability-knowledge scope; it never grants a Tool. */
    runtimeCapabilityInventory?: {
      readonly requestedScope: import("./capability-snapshot.ts").RuntimeCapabilitySnapshotScope;
      readonly availability: "available" | "not_provided";
    };
    initialRecovery?: Readonly<{
      resumeStepId?: string;
      steps: ReadonlyMap<string, Readonly<{
        messages: readonly ModelMessage[];
        workProductEvents?: readonly RuntimeEvent[];
        toolEvidence: readonly AgentLoopToolEvidence[];
        toolCallUsage?: readonly Pick<AgentLoopToolEvidence, "toolCallId" | "toolName">[];
        facts: Readonly<{
          candidateRejections?: readonly { readonly output: string; readonly feedback: string }[];
          [key: string]: unknown;
        }>;
      }>>;
    }>;
    onStepChanged: (stepId: string | undefined) => void;
    signal?: AbortSignal;
  }): Promise<ExecutionPlan> {
    let plan = input.plan;
    let canonicalState = input.canonicalState;
    this.assertPlanningHost(canonicalState);
    assertPlanningExecution(canonicalState, input.plan);
    if (canonicalState.evaluationContractVersion !== "agentloop.goalEvaluationContract/v1") {
      throw new AppError("ASSESSMENT_ERROR", "This historical Run has no goal evaluation contract; start a new Run", 409,
        { reason: "evaluation_contract_required", runId: input.runId });
    }
    let turnResolution = canonicalState.intent.turnResolution;
    const refreshTemporalProjection = () => {
      turnResolution = canonicalState.intent.turnResolution;
      if (input.model instanceof ActionTrackedModel) input.model.setTemporalScope(turnResolution?.temporalScope, turnResolution?.recurringTime, turnResolution?.pendingTemporalRequirements, turnResolution?.decisionObligations);
    };
    refreshTemporalProjection();
    if (
      plan.canonicalStateRef.stateId !== canonicalState.stateId
      || plan.canonicalStateRef.intentId !== canonicalState.intent.id
      || plan.canonicalStateRef.runId !== canonicalState.runId
    ) {
      throw new AppError("CONFLICT", "Plan and Canonical Run State identities do not match", 409);
    }
    let forcedStepId = input.assessmentRetry?.stepId ?? input.initialRecovery?.resumeStepId;
    while (!isPlanLeafComplete(plan)) {
      await new RunInputRepository(this.database).checkpoint(input.runId);
      if (forcedStepId === undefined) this.scheduler.assertProgressPossible(plan);
      const step = forcedStepId === undefined
        ? this.scheduler.nextReady(plan)
        : plan.steps.find((item) => item.id === forcedStepId && item.retiredAt === undefined);
      forcedStepId = undefined;
      if (step === undefined) break;
      if (step.status !== "pending" && step.status !== "running") {
        throw new AppError("CONFLICT", `Plan step ${step.id} cannot be resumed from ${step.status}`, 409);
      }
      input.onStepChanged(step.id);
      if (step.status === "pending") {
        await this.database.transaction(async () => {
          plan = await this.plans.startStep(plan.id, step.id);
          const startedState = startCanonicalStep(canonicalState, step.id);
          canonicalState = await this.canonicalStates.commit({
            expectedRevision: canonicalState.revision,
            state: startedState,
            reason: "step_started",
          });
        });
      }
      const activeStep = plan.steps.find((item) => item.id === step.id)!;
      const skillsByReference = buildSkillReferenceMap(input.privateSkills);
      const stepSkills = activeStep.skillIds.map((skillId) => {
        const skill = skillsByReference.get(skillId);
        if (skill === undefined) throw new AppError("PLAN_NOT_ADMITTED", `Skill ${skillId} disappeared`, 409);
        return skill;
      });
      const stepSkillIds = stepSkills.map((skill) => skill.id);
      await this.skills.assertIntegrity(stepSkills);
      if (input.initialRecovery !== undefined) await this.restoreToolResultHandoffs(input.actorUserId, input.runId, plan.id, activeStep.id);
      const priorStepEvents = await this.runtimeEvents(input.runId);
      const skillExecutionRoots = bindSkillInvocationRoots(stepSkills, this.skillInvocationBindings,
        pinnedSkillInvocationBindings(priorStepEvents, plan.id, activeStep.id));
      let recovery = input.initialRecovery?.steps.get(activeStep.id);
      // Rebuild carries from the journal after a process restart as well as an in-process revision.
      if (recovery === undefined) {
        const events = priorStepEvents;
        if (events.some(event => event.type === "recovery.work_products_carried" && event.data.stepId === activeStep.id)) {
          recovery = reconstructRecoveryTranscript({ userInput: canonicalState.intent.userInput, stepId: activeStep.id, events });
        }
      }
      const userAuthority = await this.userAuthority(input.runId, canonicalState);
      const decisionLedger = userAuthority.decisionLedger;
      const skillManifests = new Map<string, Awaited<ReturnType<typeof readSkillExecutionManifest>>>();
      for (const skill of stepSkills) {
        if (skill.package === undefined) continue;
        skillManifests.set(skill.id, await readSkillExecutionManifest(skill.package.root));
      }
      const resolvedOperationBindings = resolveOperationBindings({
        skills: stepSkills,
        manifests: skillManifests,
        decisionLedger,
        planId: plan.id,
        stepId: activeStep.id,
      });
      const workflowEvidenceBindings = resolveSkillWorkflowEvidenceBindings({
        skills: stepSkills,
        manifests: skillManifests,
      });
      const workflowEvidenceActions = skillWorkflowEvidenceActions({
        bindings: requiredSkillWorkflowEvidenceBindings({
          available: workflowEvidenceBindings,
          resolvedOperations: resolvedOperationBindings,
        }),
        requiredEvidenceKinds: activeStep.evidenceContract?.requiredKinds ?? [],
      });
      // The Run grant is the execution authorization boundary. A Plan leaf
      // describes the current objective and its evidence contract, but must
      // not revoke a Tool that the user already authorized for the Run.
      // Resource and Skill grants below remain leaf-scoped.
      const stepAllowedToolNames = [...input.rootGrant.allowedToolNames].filter((name) =>
        name !== SKILL_LOADER_TOOL_NAME || stepSkillIds.length > 0
      );
      const stepVisibleDirectories = visibleDirectoriesForStep(
        input.visibleDirectories,
        activeStep.executionBinding.requiredVisibleDirectoryIds,
      );
      // Supplement an explicit source selection from accepted answers in this
      // question's scope, while leaving the admitted Plan unchanged.
      const supplementalSourceIds = userAuthority.humanLoopAnswers
        .filter(answer => (answer.planId === undefined || answer.planId === plan.id)
          && (answer.stepId === undefined || answer.stepId === activeStep.id))
        .flatMap(answer => (answer.question.fields ?? []).filter(field => field.valueType === "source_files")
          .flatMap(field => optionalRecord(answer.value)[field.id] as string[]));
      const requiredSourceIds = activeStep.executionBinding.requiredUploadedSourceIds;
      const stepSources = uploadedSourcesForStep(input.sources, requiredSourceIds?.length
        ? [...new Set([...requiredSourceIds, ...supplementalSourceIds])] : requiredSourceIds);
      const stepDeliverySelectionIds = deliveryTargetSelectionIds((activeStep.executionBinding.artifactTargets ?? []).map(target => ({ ...target, targetId: target.id })));
      const actionTools = input.rootGrant.allowedToolNames.has("computer_run_command") ? createSkillActionTools({
        commandTool: input.registry.getTool("computer_run_command"),
        skills: stepSkills,
        manifests: skillManifests,
        deliveryTargetIds: stepDeliverySelectionIds,
        scope: { actorUserId: input.actorUserId, runId: input.runId, planId: plan.id, stepId: activeStep.id },
      }) : [];
      for (const root of skillExecutionRoots) {
        if (root.invocationMode === "named-actions" && !(skillManifests.get(root.skillId)?.length)) {
          throw new AppError("SKILL_PACKAGE_INVALID", "Named-action Skill requires an execution manifest", 422, { skillId: root.skillId });
        }
      }
      const temporalEvidenceIds = new Set<string>();
      const temporalControl: RuntimeTool<{ scope: Readonly<Record<string, unknown>>; evidenceRefs: readonly string[]; expectedRevision: number }> = {
        name: "resolve_temporal_scope", effect: "read", replaySafe: true, executionMode: "exclusive", publishesRuntimeResult: false,
        description: "Adopt this Run's pending continuous interval using authorized domain evidence. Submit only scope and formal Result IDs, separately from other calls and without _agentloopContext. Runtime binds identity, clock and revision. An existing different interval needs explicit recovery revision.",
        inputSchema: { type: "object", additionalProperties: false, required: ["scope", "evidenceRefs"], properties: {
          scope: TEMPORAL_SCOPE_SPEC_SCHEMA,
          evidenceRefs: { type: "array", minItems: 1, maxItems: 16, uniqueItems: true, items: { type: "string", minLength: 1, maxLength: 200 } },
        } },
        isAvailableInGrant: () => ((canonicalState.intent.turnResolution?.pendingTemporalRequirements?.length ?? 0) > 0
          || canonicalState.intent.turnResolution?.decisionObligations?.some(item => item.kind === "temporal_scope" && item.status === "pending") === true)
          && temporalEvidenceIds.size > 0 && (activeStep.executionBinding.targetIds.length > 0 || activeStep.role === "fact_acquisition"),
        parse: value => {
          const args = optionalRecord(value);
          if (Object.keys(args).some(key => key !== "scope" && key !== "evidenceRefs") || !args.scope || typeof args.scope !== "object" || Array.isArray(args.scope)
            || !Array.isArray(args.evidenceRefs) || !args.evidenceRefs.length || args.evidenceRefs.length > 16
            || args.evidenceRefs.some(ref => typeof ref !== "string" || !ref || ref.length > 200) || new Set(args.evidenceRefs).size !== args.evidenceRefs.length)
            throw new AppError("BAD_REQUEST", "Expected only scope and 1–16 unique formal evidence Result IDs", 422);
          try {
            const turn = canonicalState.intent.turnResolution;
            resolveTemporalScope(args.scope, canonicalState.intent.runtimeClock!, [
              ...(turn?.pendingTemporalRequirements?.map(item => item.expression) ?? []),
              ...(turn?.decisionObligations?.filter(item => item.kind === "temporal_scope").map(item => item.sourceQuote) ?? []),
            ]);
          } catch (error) {
            if (error instanceof TemporalScopeFieldError) throw new AppError("BAD_REQUEST", error.message, 422, {
              planDiagnostics: error.diagnostics.map(d => ({ ...d, path: d.path.replace(/^temporalScope/u, "scope"),
                pointer: d.pointer.replace(/^\/temporalScope/u, "/scope"), allowedPaths: d.allowedPaths.map(path => path.replace(/^temporalScope/u, "scope")) })),
            });
            throw error;
          }
          return { scope: args.scope as Record<string, unknown>, evidenceRefs: args.evidenceRefs as string[], expectedRevision: canonicalState.revision };
        },
        execute: async (context, selection) => {
          if (!context.execution?.actionId) throw new AppError("CONFLICT", "Temporal adoption requires its Runtime Action", 409);
          if (context.grant.runId !== input.runId || context.grant.planId !== plan.id || context.grant.stepId !== activeStep.id)
            throw new AppError("TOOL_POLICY_DENIED", "Temporal adoption is outside the current execution scope", 403);
          const eventTime = Date.now();
          let event: RuntimeEvent | undefined, seq: number | undefined;
          try {
            canonicalState = await this.database.transaction(async () => {
              const current = await this.canonicalStates.get(input.runId);
              // Readability is rechecked at commit; a prior receipt is never a grant.
              for (const resultId of selection.evidenceRefs) {
                const record = await this.results.readAuthorized({ resultId, runId: input.runId, planId: plan.id, stepId: activeStep.id,
                  actorUserId: input.actorUserId, conversationId: stepGrant.conversationId });
                if (!temporalEvidenceIds.has(resultId) || !record || !parseRuntimeResult(record)
                  || record.kind === "tool" && (!record.producer.toolName || !stepGrant.allowedToolNames.has(record.producer.toolName)
                    || stepRegistry.getTool(record.producer.toolName)?.isAvailableInGrant?.(stepGrant) === false))
                  throw new AppError("TOOL_POLICY_DENIED", "Temporal evidence is unavailable, unselected or no longer authorized", 403, { resultId });
              }
              const adopted = adoptInitialTemporalScope(current, { scope: selection.scope, adoption: {
                planId: plan.id, stepId: activeStep.id, actionId: context.execution!.actionId,
                evidenceRefs: selection.evidenceRefs, coveredExpressions: [],
              } }, eventTime);
              if (adopted === current) return current;
              if (current.revision !== selection.expectedRevision) throw new AppError("CONFLICT", "Canonical revision changed before temporal adoption; read current state", 409);
              const committed = await this.canonicalStates.commit({ expectedRevision: current.revision, state: adopted, reason: "initial_temporal_scope_adopted" });
              event = { type: "runtime.temporal_scope.adopted", data: { planId: plan.id, stepId: activeStep.id, actionId: context.execution!.actionId,
                canonicalStateId: committed.stateId, canonicalRevision: committed.revision, interpretationVersion: 1,
                evidenceRefs: selection.evidenceRefs, coveredPendingCount: committed.intent.turnResolution!.temporalScope!.adoption!.coveredExpressions.length } };
              seq = await this.runs.appendEvent(input.runId, { ...event, createdAt: eventTime });
              return committed;
            });
          } catch (error) {
            if (error instanceof AppError && error.code === "CONFLICT") { canonicalState = await this.canonicalStates.get(input.runId); refreshTemporalProjection(); }
            if (error instanceof TemporalScopeFieldError) throw new AppError("BAD_REQUEST", error.message, 422, {
              planDiagnostics: error.diagnostics.map(d => ({ ...d, path: d.path.replace(/^temporalScope/u, "scope"),
                pointer: d.pointer.replace(/^\/temporalScope/u, "/scope"), allowedPaths: d.allowedPaths.map(path => path.replace(/^temporalScope/u, "scope")) })),
            });
            throw error;
          }
          refreshTemporalProjection();
          if (event && seq !== undefined && !this.eventJournal) {
            this.eventHub.publish(input.runId, publicRunEvent({ seq, type: event.type, data: event.data, createdAt: eventTime }));
            this.logRunEvent(input.runId, seq, event, eventTime);
          }
          return { status: "succeeded", temporalContext: effectiveTemporalContext(canonicalState) };
        },
      };
      const hasPendingTemporalScope = (canonicalState.intent.turnResolution?.pendingTemporalRequirements?.length ?? 0) > 0
        || canonicalState.intent.turnResolution?.decisionObligations?.some(item => item.kind === "temporal_scope" && item.status === "pending") === true;
      const temporalTools = hasPendingTemporalScope ? [temporalControl] : [];
      const stepRegistry = input.registry.withTools([...actionTools, ...temporalTools]).withTemporalContext(() => effectiveTemporalContext(canonicalState));
      const stepGrant = createCapabilityGrant({
        actorUserId: input.actorUserId,
        runId: input.runId,
        planId: plan.id,
        stepId: activeStep.id,
        ...(input.rootGrant.conversationId === undefined ? {} : { conversationId: input.rootGrant.conversationId }),
        depth: input.rootGrant.depth,
        ...(input.rootGrant.workspaceRoot === undefined ? {} : { workspaceRoot: input.rootGrant.workspaceRoot }),
        visibleDirectories: stepVisibleDirectories,
        uploadedSources: stepSources,
        skillExecutionRoots,
        resolvedOperationBindings,
        workflowEvidenceBindings,
        artifactTargetIds: stepDeliverySelectionIds,
        evaluationContract: activeStep.executionBinding.evaluationContract,
        executionContexts: activeStep.executionBinding.executionContexts,
        allowedToolNames: [...stepAllowedToolNames, ...actionTools.map(tool => tool.name), ...temporalTools.map(tool => tool.name)],
        directToolNames: directStepToolNames([...stepAllowedToolNames, ...actionTools.map(tool => tool.name), ...temporalTools.map(tool => tool.name)],
          skillExecutionRoots, stepVisibleDirectories.length > 0, this.allowDirectWorkspaceCommands),
        allowedSkillIds: stepSkillIds,
      });
      await input.emit({
        type: input.assessmentRetry ? "step.assessment_started" : "plan.step.started",
        data: {
          planId: plan.id,
          stepId: activeStep.id,
          skillIds: stepSkillIds,
          toolNames: [...stepGrant.allowedToolNames],
          directToolNames: [...(stepGrant.directToolNames ?? stepGrant.allowedToolNames)],
          requiredCapabilities: activeStep.requiredCapabilities,
          executionBinding: activeStep.executionBinding,
          ...(skillExecutionRoots.length === 0 ? {} : {
            skillExecutionRoots: skillExecutionRoots.map((root) => ({
              id: root.id,
              skillId: root.skillId,
              name: root.name,
              cwd: root.cwd,
              ...(root.invocationMode === undefined ? {} : { invocationMode: root.invocationMode, packageHash: root.packageHash }),
            })),
          }),
          ...(recovery === undefined ? {} : { recovered: true }),
        },
      });
      if (recovery?.workProductEvents !== undefined) {
        const journal = await this.runtimeEvents(input.runId);
        if (!journal.some(event => event.type === "recovery.work_products_carried" && event.data.stepId === activeStep.id)) {
          await input.emit({ type: "recovery.work_products_carried", data: { stepId: activeStep.id,
            planId: plan.id, workspaceId: input.rootGrant.workspaceRoot ?? this.workspaceRoot,
            events: recovery.workProductEvents, messages: recovery.messages, toolEvidence: recovery.toolEvidence } });
        }
      }
      if (recovery?.workProductEvents !== undefined) {
        const refreshed = await refreshRecoveryWorkProducts({ workspaceRoot: input.rootGrant.workspaceRoot ?? this.workspaceRoot,
          paths: recoveryWorkProductPaths(recovery.workProductEvents, input.runId, input.rootGrant.workspaceRoot ?? this.workspaceRoot),
          stepId: activeStep.id });
        for (const event of refreshed) await input.emit(event);
        recovery = { ...recovery, workProductEvents: [...recovery.workProductEvents, ...refreshed] };
      }
      let assessmentAttempt = (await this.plans.assessments(plan.id))
        .filter((assessment) => assessment.stepId === activeStep.id).length;
      const assessedCandidates = new Map<string, SkillComplianceAssessment>();
      const fileOutputStep = stepRequiresFileOutput(activeStep);
      const lookupEvidenceStep = !fileOutputStep && (
        stepCanConvergeFromLookupEvidence(activeStep)
        || stepAllowsSourceSummaryCandidateConvergence(activeStep)
      );
      const stepTaskProfile = executionTaskProfileForStep(activeStep, stepSkills, canonicalState.intent.understanding);
      const expectedArtifactFormat = executionArtifactFormatForStep(activeStep);
      const stepSemanticFrame = deriveStepSemanticFrame({
        step: activeStep,
        plan,
        skills: stepSkills,
        visibleDirectories: stepVisibleDirectories,
        sources: stepSources,
        taskProfile: stepTaskProfile,
        operationProfileId: stepTaskProfile.operations[0]?.id,
        requiresFileOutput: fileOutputStep,
        conversationWorkingSet: input.conversationWorkingSet,
      });
      const stepProgressPolicy = buildStepToolProgressPolicy({
        step: activeStep,
        uploadedSources: stepSources,
        requiresFileOutput: fileOutputStep,
        taskProfile: stepTaskProfile,
        ...(expectedArtifactFormat === undefined ? {} : { expectedArtifactFormat }),
        ...(activeStep.executionBinding.artifactTargets === undefined ? {} : { artifactTargets: activeStep.executionBinding.artifactTargets }),
        workflowEvidenceActions,
      });
      // A delivery leaf may be deliberately tool-free: its direct dependency
      // already acquired the source facts (including an empty-result receipt).
      // Keep that receipt in the assessment evidence, rather than requiring
      // the delivery leaf to re-acquire it or treating an honest no-data report
      // as an incomplete, recoverable execution.
      const dependencyToolEvidence = directDependencyToolEvidence(activeStep, plan);
      const conversationToolEvidence = conversationEvidenceToolEvidence(
        input.conversationWorkingSet,
        turnResolution,
        activeStep,
      );
      let inheritedAssessmentToolEvidence = mergeAssessmentToolEvidence(
        dependencyToolEvidence,
        conversationToolEvidence,
      );
      if (conversationToolEvidence.length > 0) {
        await input.emit({
          type: "conversation.evidence.reused",
          data: {
            planId: plan.id,
            stepId: activeStep.id,
            targetRunId: turnResolution?.targetRunId,
            evidenceRefs: conversationToolEvidence.map((item) => item.toolCallId),
          },
        });
      }
      const refreshEvidence: AgentLoopToolEvidence[] = (recovery?.workProductEvents ?? []).flatMap(event =>
        event.type !== "recovery.work_product_observed" ? [] : [{ toolCallId: String(event.data.toolCallId),
          toolName: "kernel_recovery_observe_file", result: JSON.stringify(event.data.observation), isError: false,
          invocationStatus: "completed" as const, operationStatus: "succeeded" as const }]);
      let initialToolEvidence = mergeAssessmentToolEvidence(
        mergeAssessmentToolEvidence(recovery?.toolEvidence ?? [], conversationToolEvidence), refreshEvidence,
      );
      // A visible directory is intentionally not preclassified from its path.
      // Only a committed structured source summary/extraction can refine the
      // task's observed input families for the next model turn.
      const discoveredSourceKinds = new Set<string>(canonicalState.intent.understanding.evidence.sourceKinds);
      const selectedPracticeProfileIds = new Set<string>((stepTaskProfile.practices ?? []).map((profile) => profile.id));
      const persistedDeliveryBindingKeys = new Set<string>();
      const persistedUnboundDeliveryKeys = new Set<string>();
      // A provider's rendering is an observation. The Agent decides whether
      // it covers its owned fact result or the user's requested answer.
      const requiresSourceBackedSynthesis = (activeStep.role === "fact_acquisition"
        || activeStep.requiredCapabilities.includes("conversation_delivery"))
        && !fileOutputStep
        && (stepNeedsReusableSourceEvidence(activeStep)
          || stepSkills.some((skill) => hasSkillSourceContract(skill.agentLoop)));
      // Runtime prerequisites and semantic assessments share one durable
      // rejection boundary. Recovery must never observe a rejection whose
      // canonical Gap (or assessment record) has not committed.
      const commitAssessment = async (assessment: SkillComplianceAssessment, evidence: StepEvidence): Promise<void> => {
        canonicalState = await this.database.transaction(async () => {
          await this.plans.saveAssessment(assessment);
          return this.canonicalStates.commit({
            expectedRevision: canonicalState.revision,
            state: recordCanonicalAssessment(canonicalState, assessment, evidence),
            reason: assessment.approved ? "step_assessment_approved" : "step_assessment_rejected",
          });
        });
      };
      const boundResultInputs = await prepareBoundResults({ repository: this.results, plan, step: activeStep,
        origin: "runtime_input", actorUserId: stepGrant.actorUserId, conversationId: stepGrant.conversationId,
        budgetCharacters: Math.min(24_000, Math.floor(input.model.limits.contextWindowTokens / 2)) });
      const missingDeclaredInputs = boundResultInputs.entries.filter(entry => entry.integrity !== "verified"
        && activeStep.executionBinding.inputResultRefs?.some(ref => ref.resultId === entry.result.resultId));
      if (missingDeclaredInputs.length) throw new AppError("STEP_NOT_COMPLETED", "Declared execution inputs are no longer readable", 422, {
        stage: "bound_result_preparation", stepId: activeStep.id,
        unavailableResultRefs: missingDeclaredInputs.map(entry => entry.result), reason: "input_unavailable",
      });
      const boundToolEvidence: AgentLoopToolEvidence[] = [];
      for (const entry of boundResultInputs.entries) {
        if (entry.integrity !== "verified") continue;
        const record = await this.results.readAuthorized({ ...boundResultInputs.scope, resultId: entry.result.resultId });
        if (!record || record.payload.sha256 !== entry.version || record.kind !== "tool"
          || !record.producer.toolName || !record.producer.toolCallId) continue;
        // Preserve the original producer. Binding an input never turns it
        // into an invocation of the new Step, or into approved work.
        const source = uploadedSourceObservation(record.producer.toolName, record.payload.content);
        if (!source || !stepSources.some(upload => upload.id === source.sourceId && upload.sha256 === source.sourceSha256)) continue;
        boundToolEvidence.push({ toolCallId: record.producer.toolCallId, toolName: record.producer.toolName,
          result: record.payload.content, resultRef: record.ref, isError: false,
          invocationStatus: "completed", operationStatus: "succeeded" });
      }
      if (hasPendingTemporalScope) {
        const candidates = new Set([...(await this.results.listPlanResults({ runId: input.runId, planId: plan.id, actorUserId: input.actorUserId })).map(record => record.ref.resultId),
          ...boundResultInputs.entries.filter(entry => entry.integrity === "verified").map(entry => entry.result.resultId)]);
        for (const resultId of candidates) {
          const record = await this.results.readAuthorized({ ...boundResultInputs.scope, resultId });
          if (record && parseRuntimeResult(record) && (record.kind !== "tool" || classifyToolOperationOutcome(JSON.parse(record.payload.contentFormat === "json" ? record.payload.content : "null")).status === "succeeded")) temporalEvidenceIds.add(resultId);
        }
      }
      initialToolEvidence = mergeAssessmentToolEvidence(initialToolEvidence, boundToolEvidence);
      inheritedAssessmentToolEvidence = mergeAssessmentToolEvidence(inheritedAssessmentToolEvidence, boundToolEvidence);
      await input.emit({ type: "runtime.bound_results.prepared", data: { ...boundResultInputs, entries: boundResultInputs.entries.map(({ windows, ...entry }) => ({ ...entry, windows: windows.map(({ content, ...window }) => window) })) } });
      let lastBoundAssessment: SkillComplianceAssessment["boundResultAssessment"];
      let lastReviewSnapshot: import("./step-lifecycle.ts").StepReviewSnapshot | undefined;
      const failureScopeGap = canonicalState.gaps.find(gap => gap.status === "open"
        && (gap.stepId === activeStep.id || gap.repairStepIds?.includes(activeStep.id) === true
          || gap.repairScopeStepIds?.includes(activeStep.id) === true));
      // Repair leaves inherit the same failure budget even when the failed
      // Tool evidence itself is not part of the new Step's input selection.
      const executionFailureGuardState = failureScopeGap === undefined ? undefined : reconstructExecutionFailureGuardState(
        await this.runtimeEvents(input.runId),
        {
          gapId: failureScopeGap.id,
          stepIds: [failureScopeGap.stepId, ...(failureScopeGap.repairStepIds ?? []), ...(failureScopeGap.repairScopeStepIds ?? [])]
            .filter((stepId): stepId is string => stepId !== undefined),
        },
      );
      const finalConversationDelivery = !activeLeafSteps(plan).some((step) => step.dependencies.includes(activeStep.id));
      const domainContextMode = canonicalState.executionProtocol?.domainContext?.mode === "focused-v1" ? "focused" : "off";
      const initialDomainContextUpdates: DomainContextUpdate[] = domainContextMode === "focused"
        ? (await this.runtimeEvents(input.runId)).flatMap(event => event.type === "domain_context.updated"
          ? [event.data as unknown as DomainContextUpdate] : []) : [];
      const loopOptions: import("./agent-loop.ts").AgentLoopOptions = {
        contextPolicy: this.contextPolicy,
        domainContextMode,
        ...(canonicalState.executionProtocol?.domainContext?.mode === "focused-v1" && this.domainContextProvider !== undefined
          ? { domainContextProvider: this.domainContextProvider } : {}),
        ...(initialDomainContextUpdates.length === 0 ? {} : { initialDomainContextUpdates }),
        stepCandidateControl: canonicalState.executionProtocol?.stepCandidateControl === true && canonicalState.intent.turnResolution?.mode !== "clarify",
        candidateDeliveryProtocol: canonicalState.executionProtocol?.candidateDeliveries,
        runId: input.runId,
        ...(executionFailureGuardState === undefined ? {} : { initialExecutionFailureGuardState: executionFailureGuardState }),
        currentDecisionContext: () => ({
          canonicalState,
          stepId: activeStep.id,
          boundResults: boundResultInputs,
        }),
        // File-producing leaves must keep the same delivery-target reducer after
        // a HIL/recovery pause. Otherwise the resumed step can produce and
        // verify artifacts while the canonical targets remain open.
        deliveryTargets: activeStep.executionBinding.targetIds.map((id) => canonicalState.targets[id]!),
        ...{
          workProductContext: {
            goalId: `${plan.id}:v${plan.version}:${activeStep.id}`,
            goal: activeStep.objective,
            workspaceId: input.rootGrant.workspaceRoot ?? this.workspaceRoot,
            ...(activeStep.executionBinding.artifactTargets === undefined ? {} : {
              deliveryTargets: activeStep.executionBinding.artifactTargets.map((target) => ({
                targetId: target.id,
                ...(target.deliveryTargetId === undefined ? {} : { deliveryTargetId: target.deliveryTargetId }),
                purpose: target.purpose ?? target.id,
                kind: target.kind,
                ...(target.format === undefined ? {} : { format: target.format }),
              })),
            }),
            storeSnapshot: (content: string) => new ComputerExecutor(input.rootGrant.workspaceRoot ?? this.workspaceRoot).storeContentReference(content),
          },
          onWorkProductDeliveryTargets: async (bindings, observations, selectedTargetIds) => {
            const admittedTargetIds = new Set(stepDeliverySelectionIds);
            const unbound = observations.observations.filter((observation) => observation.operationStatus === "succeeded"
              && (observation.kind === "created" || observation.kind === "modified")
              && ((observation.deliveryTargetId !== undefined && !admittedTargetIds.has(observation.deliveryTargetId))
                || observation.deliveryBindingStatus !== undefined
                  && observation.deliveryBindingStatus !== "explicit"
                  && observation.deliveryBindingStatus !== "support_only"
                  && !bindings.some((binding) => binding.targetId === observation.deliveryTargetId
                    && binding.path === observation.path && binding.sha256 === observation.sha256))
              && !persistedUnboundDeliveryKeys.has(`${observation.source.toolCallId}\u0000${observation.path}\u0000${observation.sha256 ?? ""}`));
            if (unbound.length > 0) {
              unbound.forEach((observation) => persistedUnboundDeliveryKeys.add(`${observation.source.toolCallId}\u0000${observation.path}\u0000${observation.sha256 ?? ""}`));
              await this.appendRunEvent(input.runId, {
                type: "artifact.delivery_binding.unbound",
                data: {
                  schema: "agentloop.deliveryBinding/v1",
                  planId: plan.id,
                  planVersion: plan.version,
                  stepId: activeStep.id,
                  resolution: "observed_files_without_delivery_selection",
                  diagnostics: unbound.map((observation) => ({
                    reason: observation.deliveryTargetId !== undefined && !admittedTargetIds.has(observation.deliveryTargetId)
                      ? "target_not_admitted" : observation.deliveryTargetId === undefined ? "output_not_selected" : "binding_incomplete",
                    requestedTargetId: observation.deliveryTargetId,
                    bindingStatus: observation.deliveryBindingStatus,
                    path: observation.path,
                    bytes: observation.bytes,
                    sha256: observation.sha256,
                    observedByToolCallId: observation.source.toolCallId,
                    message: "File observation is preserved. Verification is independent of target selection; delivery requires an explicit current file set and Assessment.",
                  })),
                },
              });
            }
            const newlyObserved = bindings.filter((binding) => binding.bindingAuthority === "runtime"
              && !persistedDeliveryBindingKeys.has(`${binding.targetId}\u0000${binding.path}\u0000${binding.versionId}`));
            if (newlyObserved.length > 0) {
              newlyObserved.forEach((binding) => persistedDeliveryBindingKeys.add(`${binding.targetId}\u0000${binding.path}\u0000${binding.versionId}`));
              const sourceToolCallIds = [...new Set(newlyObserved.map((binding) => binding.observedByToolCallId))];
              await this.appendRunEvent(input.runId, {
                type: "artifact.delivery_binding.observed",
                data: {
                  schema: "agentloop.deliveryBinding/v1",
                  planId: plan.id,
                  planVersion: plan.version,
                  stepId: activeStep.id,
                  sourceToolCallIds,
                  resolution: "explicit_output_binding",
                  bindings: newlyObserved.map((binding) => ({
                    targetId: binding.targetId,
                    deliveryTargetId: binding.deliveryTargetId,
                    path: binding.path,
                    versionId: binding.versionId,
                    bytes: binding.bytes,
                    sha256: binding.sha256,
                    observedByToolCallId: binding.observedByToolCallId,
                  })),
                },
              });
            }
            const reconciled = reconcileCanonicalDeliveryTargetBindings(canonicalState, {
              stepId: activeStep.id,
              bindings,
              observations,
              ...(selectedTargetIds === undefined ? {} : { selectedTargetIds }),
            });
            if (reconciled === canonicalState) return;
            canonicalState = await this.canonicalStates.commit({
              expectedRevision: canonicalState.revision,
              state: reconciled,
              reason: "delivery_target_binding_updated",
            });
          },
        },
        ...buildStepPrompt(
          this.systemPrompt,
          stepTaskProfile,
          turnResolution?.mode === "clarify",
          finalConversationDelivery,
        ),
        stepSemanticFrame,
        ...(requiresSourceBackedSynthesis ? { requireStructuredCandidateSynthesis: true } : {}),
        ...(stepTaskProfile.artifactAction === "modify"
          ? { artifactWritePolicy: "overwrite_observed_existing" as const }
          : {}),
        runtimeContext: withBoundResultContext(recovery === undefined
          ? buildStepRuntimeContext(
            activeStep,
            plan,
            stepSkills,
            input.rootGrant.workspaceRoot ?? this.workspaceRoot,
            stepVisibleDirectories,
            stepSources,
            skillExecutionRoots,
            stepTaskProfile,
            input.conversationWorkingSet,
            decisionLedger,
            resolvedOperationBindings,
            input.runtimeCapabilitySnapshot,
            input.runtimeCapabilityInventory,
            userAuthority,
            this.executionContractEncoding,
          )
          : buildRecoveredStepRuntimeContext(
            activeStep,
            plan,
            stepSkills,
            input.rootGrant.workspaceRoot ?? this.workspaceRoot,
            recovery.facts,
            stepVisibleDirectories,
            stepSources,
            skillExecutionRoots,
            stepTaskProfile,
            input.conversationWorkingSet,
            decisionLedger,
            resolvedOperationBindings,
            input.runtimeCapabilitySnapshot,
            input.runtimeCapabilityInventory,
            userAuthority,
            this.executionContractEncoding,
          ), boundResultInputs),
        input: canonicalState.intent.userInput,
        ...(input.conversationHistory === undefined ? {} : { conversationHistory: input.conversationHistory }),
        ...(recovery === undefined ? {} : {
          initialMessages: recovery.messages,
          initialWorkProductEvents: recovery.workProductEvents,
          initialCandidateRejections: recovery.facts.candidateRejections,
          initialOutputBudgetState: parseOutputBudgetState(recovery.facts.outputBudgetState),
        }),
        ...(initialToolEvidence.length === 0 ? {} : { initialToolEvidence }),
        ...(recovery?.toolCallUsage === undefined ? {} : { initialToolCallUsage: recovery.toolCallUsage }),
        ...(input.initialRuntimePromptAugmentations === undefined ? {} : {
          initialRuntimePromptAugmentations: input.initialRuntimePromptAugmentations,
        }),
        ...(this.practiceProfileCatalog === undefined ? {} : {
          enrichRuntimeContext: async ({ latestToolEvidence }) => {
            const observation = observeSourceFamiliesFromToolEvidence(latestToolEvidence);
            const newlyObservedSourceKinds = observation.sourceKinds
              .filter((kind) => !discoveredSourceKinds.has(kind));
            if (newlyObservedSourceKinds.length === 0) return undefined;
            for (const kind of newlyObservedSourceKinds) discoveredSourceKinds.add(kind);
            await input.emit({
              type: "source_fact.observed",
              data: {
                schema: observation.schema,
                planId: plan.id,
                stepId: activeStep.id,
                sourceKinds: newlyObservedSourceKinds,
                inputFamilies: observation.inputFamilies,
                sourceToolCallIds: observation.sourceToolCallIds,
              },
            });
            const refinedTaskUnderstanding = taskUnderstandingWithObservedSourceKinds(canonicalState.intent.understanding, discoveredSourceKinds);
            if (refinedTaskUnderstanding === undefined) return undefined;
            const resolution = resolvePracticeProfileResolution(this.practiceProfileCatalog, refinedTaskUnderstanding, {
              selectionPoint: "source_discovery",
              excludedProfileIds: [...selectedPracticeProfileIds],
            });
            await input.emit({
              type: "practice_profile.resolved",
              data: practiceProfileResolutionEventData(resolution, {
                planId: plan.id,
                stepId: activeStep.id,
                observedSourceKinds: newlyObservedSourceKinds,
              }),
            });
            for (const profile of resolution.profiles) selectedPracticeProfileIds.add(profile.id);
            if (!resolution.guidanceInjected) return undefined;
            return {
              augmentations: resolution.profiles
                .filter((profile) => profile.guidance.instructions.length > 0)
                .map((profile) => ({
                  schema: "agentloop.promptAugmentation/v1" as const,
                  id: `practice_profile:${profile.id}:${profile.version}:${profile.contentHash}`,
                  source: "practice_profile",
                  content: formatPracticePromptAugmentation([profile]),
                  provenance: {
                    selectionPoint: "source_discovery",
                    profile: { id: profile.id, version: profile.version, contentHash: profile.contentHash, reason: profile.reason },
                    sourceKinds: newlyObservedSourceKinds,
                    sourceToolCallIds: observation.sourceToolCallIds,
                  },
                })),
            };
          },
        }),
        checkpoint: () => new RunInputRepository(this.database).checkpoint(input.runId),
        model: this.steerInterruptibleModel(input.runId, input.model),
        tools: stepRegistry,
        grant: stepGrant,
        availableSkills: stepSkills,
        maxSteps: this.maxSteps,
        initialModelSteps: (await this.actions.list(input.runId)).filter(action => action.kind === "model_turn" && action.planId === plan.id && action.stepId === activeStep.id).length,
        ...(this.stepExecutionStrategy === undefined ? {} : { stepExecutionStrategy: this.stepExecutionStrategy }),
        ...(lookupEvidenceStep ? {
          toolCallLimits: {
            websearch: Math.min(
              MAX_WEB_SEARCHES_PER_PLAN_STEP,
              Math.max(0, stepTaskProfile.researchPolicy?.maxSearches ?? MAX_WEB_SEARCHES_PER_PLAN_STEP),
            ),
            webfetch: Math.max(0, stepTaskProfile.researchPolicy?.maxFetches ?? 5),
          },
        } : {}),
        candidateRepairGraceSteps: CANDIDATE_REPAIR_GRACE_STEPS,
        ...(stepProgressPolicy === undefined ? {} : { progressPolicy: stepProgressPolicy }),
        ...(fileOutputStep
          ? { convergenceGraceSteps: DEFAULT_FILE_OUTPUT_CONVERGENCE_GRACE_STEPS }
          : {}),
        ...(requiresSourceBackedSynthesis && activeStep.role !== "fact_acquisition" ? {
          convergencePrompt: SOURCE_EVIDENCE_DELIVERY_CONVERGENCE_PROMPT,
        } : lookupEvidenceStep && stepAllowsSourceSummaryCandidateConvergence(activeStep) ? {
          convergencePrompt: SOURCE_SUMMARY_CONVERGENCE_PROMPT,
          convergenceMaxOutputTokens: SOURCE_SUMMARY_CONVERGENCE_MAX_OUTPUT_TOKENS,
        } : {}),
        ...(lookupEvidenceStep
          && !stepAllowsSourceSummaryCandidateConvergence(activeStep)
          && stepUsesUploadedSourceEvidence(activeStep) ? {
            convergencePrompt: SOURCE_EVIDENCE_DELIVERY_CONVERGENCE_PROMPT,
          } : {}),
        ...(fileOutputStep ? {
          shouldUseFinalConvergence: (context) => shouldUseFinalFileConvergence(activeStep, context),
        } : lookupEvidenceStep && !requiresSourceBackedSynthesis ? {
          shouldConvergeAfterToolStep: (context) => shouldConvergeAfterLookupEvidence(activeStep, context, input.sources),
        } : {}),
        emit: input.emit,
        signal: input.signal,
        actionTracker: {
          executeToolCall: async <T>(toolAction, operation) => {
            const executionTemporalContext = effectiveTemporalContext(canonicalState);
            let resultRef: RuntimeResultRef | undefined;
            let dispatched: RuntimeActionRecord | undefined;
            const publishesRuntimeResult = toolAction.publishesRuntimeResult;
            const value = await this.actions.execute<T>({
              runId: input.runId,
              planId: plan.id,
              stepId: activeStep.id,
              kind: "tool_call",
              replayPolicy: toolAction.replaySafe ? "safe" : "unsafe",
              deadlineMs: toolActionDeadlineMs(toolAction.timeoutMs),
              metadata: {
                toolCallId: toolAction.toolCallId,
                toolName: toolAction.toolName,
                modelStep: toolAction.step,
              },
              resultFailureCode: toolOperationFailureCode,
              onDispatched: action => { dispatched = action; },
              resultFailureEffectState: failedResultEffectState,
              ...(publishesRuntimeResult ? { prepareResult: async (result, action) => {
                const runtimeResult = createRuntimeResult({
                  temporalContext: executionTemporalContext,
                  kind: "tool",
                  producer: {
                    actionId: action.id,
                    runId: input.runId,
                    planId: plan.id,
                    stepId: activeStep.id,
                    toolCallId: toolAction.toolCallId,
                    toolName: toolAction.toolName,
                  },
                  value: result,
                  publication: { status: "committed" },
                });
                resultRef = runtimeResult.ref;
                return runtimeResult;
              } } : {}),
            }, () => operation(dispatched ? { actionId: dispatched.id, attempt: dispatched.attempt, fence: dispatched.fence,
              effectState: 'unknown', replayPolicy: dispatched.replayPolicy } : undefined));
            const status = classifyToolOperationOutcome(value).status;
            if (resultRef && status === "succeeded") temporalEvidenceIds.add(resultRef.resultId);
            return { value, ...(resultRef === undefined ? {} : { resultRef }),
              ...(dispatched ? { execution: { actionId: dispatched.id, attempt: dispatched.attempt, fence: dispatched.fence,
                effectState: completedToolEffectState(value, status), replayPolicy: dispatched.replayPolicy } } : {}) };
          },
        },
        deferFailureReport: true,
        failureReportContext: () => this.latestFailureReportContext(input.runId),
        evaluateCandidate: async (candidate) => {
          if (finalConversationDelivery) {
            const chartWarning = inlineChartPresentationWarning(validateInlineCharts(candidate.output));
            if (chartWarning !== undefined) {
              await input.emit({ type: "candidate.presentation_warning", data: {
                step: candidate.modelSteps,
                output: candidate.output,
                message: chartWarning,
                surface: "inline_chart",
              } });
            }
          }
          const pendingTime = canonicalState.intent.turnResolution?.pendingTemporalRequirements ?? [];
          const unresolvedTemporalDecision = canonicalState.intent.turnResolution?.decisionObligations?.some(item => item.kind === "temporal_scope" && item.status === "pending") === true;
          if ((pendingTime.length || unresolvedTemporalDecision) && activeStep.executionBinding.targetIds.length) return {
            approved: false, requiresEvidenceProgress: true,
            feedback: "The user's time requirement is still pending. Obtain relevant domain definitions and use resolve_temporal_scope with readable Result IDs before submitting a covered answer. If a user decision is missing, request HIL.",
          };
          const invalidatedSteps = temporalReassessmentStepIds(canonicalState, plan);
          if (invalidatedSteps.length) throw new AppError("STEP_NOT_COMPLETED", "The adopted interval requires reassessment of prior completed producers", 422, {
            reason: "temporal_scope_requires_reassessment", repairExhausted: true,
            failedBoundary: { stepId: activeStep.id, missingEvidenceKinds: [], violatedSkillRequirements: [],
              reusableEvidenceRefs: canonicalState.intent.turnResolution?.temporalScope?.adoption?.evidenceRefs ?? [], suggestedRepairShape: "revise_plan" },
          });
          const useAutomaticApproval = canonicalState.assessmentMode === "auto_approve";
          lastReviewSnapshot = candidate.reviewSnapshot;
          await new RunInputRepository(this.database).checkpoint(input.runId);
          if (!useAutomaticApproval && candidate.reviewSnapshot !== undefined) {
            const unknown = await this.unresolvedUnsafeEffects(input.runId, plan.id, activeStep.id);
            if (unknown.length > 0) throw new AppError("STEP_NOT_COMPLETED", "An unresolved external effect must be reconciled before reviewing delivery", 422, {
              origin: "execution_diagnostic", reason: "unresolved_action_effect", repairExhausted: true,
              reviewSnapshot: candidate.reviewSnapshot, failedBoundary: {
                stepId: activeStep.id, missingEvidenceKinds: [], violatedSkillRequirements: [],
                reusableEvidenceRefs: candidate.toolEvidence.flatMap(item => item.resultRef ? [item.resultRef.resultId] : []),
                suggestedRepairShape: "revise_plan", repairPrerequisite: "external_change",
              },
            });
          }
          assessmentAttempt += 1;
          const evidence: StepEvidence = {
            ...(candidate.reviewSnapshot === undefined ? {} : { reviewSnapshot: candidate.reviewSnapshot }),
            candidateOutput: candidate.output,
            deliveryCandidate: candidate.deliveryCandidate,
            toolCalls: mergeAssessmentToolEvidence(inheritedAssessmentToolEvidence, candidate.toolEvidence),
            modelSteps: candidate.modelSteps,
          };
          const boundResultEvidence = await prepareBoundResults({ repository: this.results, plan, step: activeStep,
            origin: "assessment_evidence", actorUserId: stepGrant.actorUserId, conversationId: stepGrant.conversationId,
            budgetCharacters: Math.min(48_000, Math.floor(input.model.limits.contextWindowTokens)) });
          Object.assign(evidence, { boundResultInputs, boundResultEvidence });
          await input.emit({ type: "runtime.bound_results.prepared", data: { ...boundResultEvidence, entries: boundResultEvidence.entries.map(({ windows, ...entry }) => ({ ...entry, windows: windows.map(({ content, ...window }) => window) })) } });
          const activatedStepSkills = activatedSkillsForAssessment(stepSkills, candidate.activatedSkillNames);
          const temporalScopeGap = ((canonicalState.intent.turnResolution?.pendingTemporalRequirements?.length ?? 0) > 0
            || canonicalState.intent.turnResolution?.decisionObligations?.some(item => item.kind === "temporal_scope" && item.status === "pending") === true)
            && activeStep.executionBinding.targetIds.length > 0
            ? "The requested time interval remains pending. Obtain authorized definitions and adopt it with resolve_temporal_scope before delivering a covered answer."
            : temporalEvidenceGap(canonicalState.intent.turnResolution?.temporalScope, evidence.toolCalls.map((call) => call.result));
          if (temporalScopeGap !== undefined) {
            await input.emit({
              type: "candidate.temporal_scope_gap_observed",
              data: {
                planId: plan.id,
                stepId: activeStep.id,
                attempt: assessmentAttempt,
                temporalScope: canonicalState.intent.turnResolution?.temporalScope,
                feedback: temporalScopeGap,
              },
            });
          }
          const holisticSourceContractMismatch = sourceContractNeedsHolisticAssessment(activeStep, evidence);
          const assessmentProfile = selectAssessmentProfile(activeStep, evidence, holisticSourceContractMismatch);
          const openEvidenceConcerns = canonicalState.gaps.filter((gap) => gap.status === "open" && gap.stepId !== undefined
            && (gap.stepId === activeStep.id || gap.repairScopeStepIds?.includes(activeStep.id)) && (gap.evidenceConcerns?.length ?? 0) > 0)
            .map((gap) => ({ gapId: gap.id, evidenceConcerns: gap.evidenceConcerns }));
          // Legacy states predate the pinned policy and keep their original
          // model-assessment semantics after a host upgrade.
          const assessmentMode = canonicalState.assessmentMode;
          // The old profile shortcut is retained only for an unpinned legacy
          // state. An explicit `model` mode must actually invoke the model.
          const useProfiledRuleAssessor = assessmentMode === undefined && candidate.reviewSnapshot === undefined && temporalScopeGap === undefined && input.defaultAssessmentPolicyEnabled
            && boundResultEvidence.entries.length === 0 && openEvidenceConcerns.length === 0 && isProfiledRuleAssessmentProfile(assessmentProfile);
          const assessor = useAutomaticApproval
            ? new AutoApprovedStepAssessor()
            : useProfiledRuleAssessor
            ? new ProfiledRuleStepAssessor(assessmentProfile)
            : input.assessor;
          const modelEvidence: StepEvidence = {
            candidateOutput: candidate.output,
            deliveryCandidate: candidate.deliveryCandidate,
            toolCalls: candidate.projectedToolEvidence,
            modelSteps: candidate.modelSteps,
          };
          const assessmentSignature = stepAssessmentSignature({
            stepId: activeStep.id,
            assessmentProfile,
            ...(candidate.decisionBasisDigest === undefined ? {} : { decisionBasisDigest: candidate.decisionBasisDigest }),
            ...(canonicalState.intent.understanding.practiceProfiles === undefined ? {} : { practiceProfiles: canonicalState.intent.understanding.practiceProfiles }),
            activatedSkills: activatedStepSkills,
            evidence,
            modelEvidence,
            decisionWorkingSet: candidate.decisionWorkingSet,
            openEvidenceConcerns,
            ...(temporalScopeGap === undefined ? {} : { temporalEvidenceGap: temporalScopeGap }),
            ...(input.runtimeCapabilitySnapshot === undefined ? {} : { runtimeCapabilitySnapshot: input.runtimeCapabilitySnapshot }),
            ...(input.runtimeSkillCatalog === undefined ? {} : { runtimeSkillCatalog: input.runtimeSkillCatalog }),
            ...(input.runtimeCapabilityInventory === undefined ? {} : { runtimeCapabilityInventory: input.runtimeCapabilityInventory }),
            decisionLedger,
            userAuthority,
          });
          const reusedAssessment = assessedCandidates.get(assessmentSignature);
          if (reusedAssessment !== undefined && boundResultEvidence.entries.length === 0) {
            await input.emit({
              type: "skill.compliance.assessment_reused",
              data: {
                planId: plan.id,
                stepId: activeStep.id,
                attempt: assessmentAttempt,
                originalAttempt: reusedAssessment.attempt,
                assessmentProfile: reusedAssessment.assessmentProfile,
                assessmentMethod: reusedAssessment.assessmentMethod,
                approved: reusedAssessment.approved,
                feedback: reusedAssessment.feedback,
                ...(reusedAssessment.failedBoundary === undefined ? {} : { failedBoundary: reusedAssessment.failedBoundary }),
              },
            });
            if (!reusedAssessment.approved && reusedAssessment.failedBoundary !== undefined) {
              await input.emit({
                type: "assessment.failed_boundary",
                data: {
                  planId: plan.id,
                  stepId: activeStep.id,
                  attempt: assessmentAttempt,
                  originalAttempt: reusedAssessment.attempt,
                  failedBoundary: reusedAssessment.failedBoundary,
                },
              });
            }
            return {
              approved: reusedAssessment.approved,
              approvalPolicy: reusedAssessment.approvalPolicy ?? "assessed",
              assessmentMethod: reusedAssessment.assessmentMethod,
              skillQaPerformed: reusedAssessment.skills.some(skill => skill.status !== "not_assessed"),
              feedback: reusedAssessment.feedback,
              requiresEvidenceProgress: requiresEvidenceProgressAfterAssessment(reusedAssessment),
              ...(reusedAssessment.failedBoundary === undefined ? {} : { failedBoundary: reusedAssessment.failedBoundary }),
              assessmentReused: true,
            };
          }
          const runtimeEvidenceBundles = await this.assessmentEvidenceBundles.verify({
            runId: input.runId,
            planId: plan.id,
            stepId: activeStep.id,
            actorUserId: input.rootGrant.actorUserId,
            ...(input.rootGrant.conversationId === undefined ? {} : { conversationId: input.rootGrant.conversationId }),
            toolCalls: evidence.toolCalls,
          });
          const assessmentReadSources: import("../planning/assessment-evidence-references.ts").AssessmentReadSource[] = [];
          for (const entry of boundResultEvidence.entries) {
            if (entry.integrity !== "verified" || !entry.producer) continue;
            assessmentReadSources.push({ readOrigin: "assessment_evidence", resultId: entry.result.resultId, producer: entry.producer,
              ...(entry.producer.toolCallId ? { toolCallId: entry.producer.toolCallId } : {}),
              read: { resultId: entry.result.resultId, view: "result", characterOffset: 0,
                characterLimit: entry.windows[0]?.end ?? 0 } });
          }
          const bindAssessmentRead = async (args: Record<string, unknown>, readOrigin: "execution_model_read" | "assessment_model_read" = "assessment_model_read") => {
            const view = String(args.view ?? "result");
            const source = await this.results.readSourceForViewAuthorized({ resultId: String(args.resultId), view,
              runId: input.runId, planId: plan.id, stepId: activeStep.id, actorUserId: stepGrant.actorUserId,
              conversationId: stepGrant.conversationId,
              toolCallId: typeof args.toolCallId === "string" ? args.toolCallId : undefined,
              assistantEventSeq: typeof args.assistantEventSeq === "number" ? args.assistantEventSeq : undefined });
            if (source) assessmentReadSources.push({ readOrigin, resultId: source.ref.resultId,
              ...(source.producer.toolCallId ? { toolCallId: source.producer.toolCallId } : {}), producer: source.producer,
              read: { resultId: String(args.resultId), view,
                ...Object.fromEntries(["pointer", "characterOffset", "characterLimit", "offset", "limit", "assistantEventSeq"]
                  .filter(key => args[key] !== undefined).map(key => [key, args[key]])) } });
          };
          const assessmentEvents = await this.eventQueries.storedForRun(input.runId);
          const successfulReads = new Set(evidence.toolCalls.filter(call => call.toolName === "read_result" && !call.isError
            && call.operationStatus !== "failed" && call.invocationStatus !== "failed" && call.invocationStatus !== "rejected").map(call => call.toolCallId));
          // These are Runtime read receipts, not business payload self-reports.
          // Reauthorize in the current Step, including explicitly bound inputs.
          let readEventPlanId: unknown, readEventStepId: unknown;
          for (const event of assessmentEvents) {
            const data = event.data;
            if (event.type === "plan.step.started") { readEventPlanId = data.planId; readEventStepId = data.stepId; }
            if (event.type !== "context.history.read") continue;
            if (!data || data.phase !== "execution" || !successfulReads.has(String(data.toolCallId))) continue;
            if ((data.runId ?? input.runId) !== input.runId || (data.planId ?? readEventPlanId) !== plan.id
              || (data.stepId ?? readEventStepId) !== activeStep.id) continue;
            const selection = data.selection as Record<string, unknown> | undefined;
            if (!selection && data.view !== undefined && data.view !== "result") continue;
            await bindAssessmentRead(selection ?? { resultId: data.resultId, view: data.view }, "execution_model_read");
          }
          // Assessment reads are Actions too. After interruption, recover their
          // original selectors from acknowledged receipts, then reauthorize;
          // no current alias table or body-declared source is consulted.
          for (const action of await this.actions.list(input.runId)) {
            if (action.planId !== plan.id || action.stepId !== activeStep.id || action.state !== "succeeded"
              || action.metadata.phase !== "assessment" || action.metadata.toolName !== "read_result"
              || !isPlainRecord(action.metadata.arguments)) continue;
            await bindAssessmentRead(action.metadata.arguments);
          }
          let artifactFacts = assessmentArtifactFacts(input.runId, candidate.fullDecisionView,
            await this.artifactRegistrations.assessmentSnapshots(input.actorUserId, input.runId));
          if (candidate.deliveryCandidate?.deliveryBindings !== undefined) {
            const unavailable = candidate.deliveryCandidate.deliveryBindings.filter(binding => !artifactFacts.registeredSnapshots.some(snapshot =>
              snapshot.integrity === "verified" && snapshot.path === binding.path && snapshot.sha256 === binding.sha256 && snapshot.bytes === binding.bytes));
            if (unavailable.length) return { approved: false, feedback: `Registered snapshots are unavailable for ${unavailable.map(binding => binding.targetId).join(", ")}. Existing files and candidate remain preserved; resolve snapshot availability before resubmitting.` };
          }
          if (input.assessmentRetry) {
            const executor = new ComputerExecutor(input.rootGrant.workspaceRoot ?? this.workspaceRoot);
            const current = await Promise.all(artifactFacts.liveVersions.map(async version => {
              const observed = candidate.fullDecisionView?.workProducts.objects.find(object => object.path === version.path);
              const inspected = await executor.inspectFile(version.path).catch(() => undefined);
              return observed?.sha256 && inspected?.sha256 === observed.sha256 ? version : undefined;
            }));
            artifactFacts = { ...artifactFacts, liveVersions: current.filter((version): version is NonNullable<typeof version> => version !== undefined) };
          }
          // The existing canonical candidate transition is previewed for the
          // assessor, then committed with its decision by recordCanonicalAssessment.
          // No result-context state or independent target ledger is created.
          const assessmentCanonicalState = candidate.deliveryCandidate?.deliveryBindings === undefined ? canonicalState
            : { ...reconcileCanonicalDeliveryTargetBindings(canonicalState, { stepId: activeStep.id, bindings: candidate.deliveryCandidate.deliveryBindings }), revision: canonicalState.revision };
          const assessmentInput = {
            ...(canonicalState.executionProtocol?.assessment !== "result-context-v1" || useAutomaticApproval ? {} : {
              resultContents: await this.selectedArtifactContents(input.actorUserId, input.runId,
                activeStep.executionBinding.targetIds.flatMap(id => {
                  const target = assessmentCanonicalState.targets[id];
                  return target?.artifactBindings ?? (target?.artifactBinding ? [target.artifactBinding] : []);
                })),
            }),
            ...(input.assessmentRetry?.repair === undefined ? {} : { assessmentRepair: input.assessmentRetry.repair }),
            ...(!useAutomaticApproval && candidate.reviewSnapshot !== undefined ? {
              reviewSnapshot: candidate.reviewSnapshot,
              reviewContents: await this.reviewArtifactContents(input.actorUserId, input.runId, candidate.reviewSnapshot),
            } : {}),
            runId: input.runId,
            planId: plan.id,
            step: activeStep,
            canonicalState: assessmentCanonicalState,
            ...(stepTaskProfile.artifactKind === "none" ? {} : { expectedArtifactKind: stepTaskProfile.artifactKind }),
            ...(expectedArtifactFormat === undefined ? {} : { expectedArtifactFormat }),
            ...(activeStep.executionBinding.artifactTargets === undefined ? {} : { artifactTargets: activeStep.executionBinding.artifactTargets }),
            skills: activatedStepSkills,
            evidence,
            modelEvidence,
            decisionWorkingSet: candidate.decisionWorkingSet,
            currentDecisionView: candidate.currentDecisionView,
            artifactFacts,
            ...(candidate.decisionWorkingSet?.history === undefined && boundResultEvidence.entries.length === 0 && assessmentReadSources.length === 0 ? {} : {
              contextReads: {
                sources: assessmentReadSources,
                definitions: candidate.decisionWorkingSet?.history === undefined && boundResultEvidence.entries.length === 0 ? []
                  : input.registry.materialize(stepGrant).definitions.filter(tool => tool.name === "read_result"),
                execute: async (call: import("./contracts.ts").ModelToolCall, signal?: AbortSignal) => {
                  if (call.name !== "read_result") throw new AppError("TOOL_POLICY_DENIED", "Assessment can only read existing evidence", 403);
                  const prepared = input.registry.materialize(stepGrant).prepare(call);
                  const value = await this.actions.execute({
                    runId: input.runId, planId: plan.id, stepId: activeStep.id, kind: "tool_call", replayPolicy: "safe",
                    deadlineMs: toolActionDeadlineMs(undefined),
                    metadata: { phase: "assessment", toolName: call.name, toolCallId: call.id, arguments: call.arguments },
                  }, () => prepared.execute({ grant: stepGrant, signal }));
                  // Bind from canonical producer records after the reader's
                  // own authorization succeeds, never from returned body text.
                  await recordBoundResultWindow(this.results, boundResultEvidence, call.arguments as Record<string, unknown>, value);
                  await bindAssessmentRead(call.arguments as Record<string, unknown>);
                  return JSON.stringify(value);
                },
              },
            }),
            evidenceTimeline: persistedEvidenceTimeline(
              assessmentEvents,
              [...new Set([
                ...candidate.projectedToolEvidence.map(call => call.toolCallId),
                ...(candidate.decisionWorkingSet?.currentDecision?.evidence ?? []).map(ref => ref.toolCallId),
                ...(candidate.decisionWorkingSet?.currentDecision ? [candidate.decisionWorkingSet.currentDecision.source.toolCallId] : []),
                ...(candidate.decisionWorkingSet?.parallelDecisions ?? []).flatMap(frame => [frame.source.toolCallId, ...frame.evidence.map(ref => ref.toolCallId)]),
                ...(candidate.decisionWorkingSet?.items ?? []).flatMap(item => item.evidence.map(ref => ref.toolCallId)),
                ...(candidate.currentDecisionView?.workProducts.currentObjects ?? []).flatMap(object => object.observedBy === undefined ? [] : [object.observedBy]),
                ...openEvidenceConcerns.flatMap(gap => (gap.evidenceConcerns ?? []).flatMap(concern => [...concern.evidenceRefs, ...concern.affectedEvidenceRefs])),
              ])],
            ),
            ...(temporalScopeGap === undefined ? {} : { temporalEvidenceGap: temporalScopeGap }),
            ...(input.confirmedResponseMemory?.facts === undefined ? {} : {
              confirmedResponseMemory: {
                memoryRevisionIds: input.confirmedResponseMemory.memoryRevisionIds,
                retrievalReasons: input.confirmedResponseMemory.retrievalReasons,
                facts: input.confirmedResponseMemory.facts.filter((fact) => !fact.stale),
              },
            }),
            ...(input.currentTurnMemoryCommit === undefined ? {} : {
              currentTurnMemoryCommit: input.currentTurnMemoryCommit,
            }),
            runtimeEvidenceBundles,
            ...(input.runtimeCapabilitySnapshot === undefined ? {} : { runtimeCapabilitySnapshot: input.runtimeCapabilitySnapshot }),
            ...(input.runtimeSkillCatalog === undefined ? {} : { runtimeSkillCatalog: input.runtimeSkillCatalog }),
            ...(input.runtimeCapabilityInventory === undefined ? {} : { runtimeCapabilityInventory: input.runtimeCapabilityInventory }),
            ...(candidate.contextSummary === undefined ? {} : { contextSummary: candidate.contextSummary }),
            assessmentProfile,
            ...(canonicalState.intent.understanding.practiceProfiles === undefined ? {} : { practiceProfiles: canonicalState.intent.understanding.practiceProfiles }),
            ...(holisticSourceContractMismatch ? { holisticSourceContractMismatch: true } : {}),
            attempt: assessmentAttempt,
            decisionLedger,
            userAuthority,
            workflowEvidenceActions,
            ...(input.assessmentRetry?.assessmentContext ?? {}),
          };
          if (!useAutomaticApproval && candidate.reviewSnapshot !== undefined && candidate.reviewSnapshot.targets.some(target =>
            !(assessmentInput.reviewContents ?? []).some(content => content.path === target.path
              && content.sha256 === target.sha256 && content.content.length > 0))) {
            throw new AppError("STEP_NOT_COMPLETED", "Current artifact content is unavailable for Runtime-scheduled semantic review", 422, {
              origin: "execution_diagnostic", reason: "review_content_unavailable", repairExhausted: true,
              reviewSnapshot: candidate.reviewSnapshot,
              failedBoundary: executionStallBoundary(candidate.reviewSnapshot,
                candidate.toolEvidence.flatMap(item => item.resultRef ? [item.resultRef.resultId] : [])),
            });
          }
          const assess = async () => assessor.assess(assessmentInput, input.signal, input.emit);
          let assessed: SkillComplianceAssessment;
          try { assessed = useProfiledRuleAssessor
            ? await this.actions.execute({
              runId: input.runId,
              planId: plan.id,
              stepId: activeStep.id,
              kind: "assessment",
              replayPolicy: "safe",
              deadlineMs: 10_000,
              metadata: { phase: "assessment", assessmentProfile, assessmentMethod: "rule" },
            }, assess)
            : await assess();
          } catch (error) {
            if (!(error instanceof AppError) || !["ASSESSMENT_ERROR", "MODEL_ERROR"].includes(error.code)) throw error;
            const checkpoint: AssessmentCheckpoint = {
              schema: "agentloop.assessmentCheckpoint/v1", planId: plan.id, planVersion: plan.version,
              stepId: activeStep.id, intentRevision: canonicalState.intent.revision,
              candidate, feedback: error.message,
              assessmentContext: {
                runtimeCapabilitySnapshot: assessmentInput.runtimeCapabilitySnapshot,
                runtimeSkillCatalog: assessmentInput.runtimeSkillCatalog,
                runtimeCapabilityInventory: assessmentInput.runtimeCapabilityInventory,
                confirmedResponseMemory: assessmentInput.confirmedResponseMemory,
                currentTurnMemoryCommit: assessmentInput.currentTurnMemoryCommit,
              },
              ...(error.details?.assessmentRepair === undefined ? {} : {
                repair: error.details.assessmentRepair as import("../planning/assessment-repair.ts").AssessmentRepairState,
              }),
              skillHashes: stepSkills.map(skill => ({ id: skill.id, contentHash: skill.contentHash })),
            };
            await new AssessmentCheckpoints(this.database).save(input.runId, checkpoint);
            throw new AppError(error.code, error.message, error.status, { assessmentIncomplete: true });
          }
          await new RunInputRepository(this.database).checkpoint(input.runId);
          const consumptionValid = boundResultsAvailable(boundResultEvidence)
            && boundResultInputs.bindingDigest === boundResultEvidence.bindingDigest
            && boundResultInputs.entries.every(entry => entry.integrity === "verified"
              && boundResultEvidence.entries.some(source => source.result.resultId === entry.result.resultId && source.version === entry.version));
          const checked = useAutomaticApproval || consumptionValid ? assessed : { ...assessed, approved: false,
            feedback: "Current authorized Result evidence is unavailable or changed since execution input preparation. " + assessed.feedback,
            criteria: [...assessed.criteria, { criterionId: "bound_result_evidence", satisfied: false, blocking: true,
              rationale: "Every admitted dependency must provide at least one current authorized, integrity-checked evidence window before publication.", evidenceRefs: [] }] };
          const boundResultAssessment = { schema: "agentloop.boundResultAssessment/v1" as const, execution: boundResultInputs,
            evidence: boundResultEvidence, candidateDigest: createHash("sha256").update(candidate.output).digest("hex") };
          lastBoundAssessment = boundResultAssessment;
          // Automatic approval does not semantically judge the bound Result,
          // but publication must retain its server-prepared authorization and
          // version receipt for the next Step's formal input boundary.
          const admittedAssessment = useAutomaticApproval
            ? { ...checked, boundResultAssessment }
            : enforceAdmittedAssessment(assessmentInput, { ...checked, boundResultAssessment });
          const judgedAssessment = useAutomaticApproval ? admittedAssessment : assessDecisionBindings({ assessment: admittedAssessment, planId: plan.id, stepId: activeStep.id, ledger: decisionLedger, evidence: evidence.toolCalls });
          const assessment = {
            ...judgedAssessment,
            publicationIdentityDigest: stepPublicationIdentityDigest(evidence),
            ...(candidate.reviewSnapshot === undefined ? {} : {
              reviewBinding: { snapshot: candidate.reviewSnapshot, candidateDigest: createHash("sha256").update(candidate.output).digest("hex") },
            }),
          };
          assessedCandidates.set(assessmentSignature, assessment);
          await commitAssessment(assessment, evidence);
          await input.emit({
            type: "skill.compliance.assessed",
            data: {
              planId: plan.id,
              stepId: activeStep.id,
              attempt: assessment.attempt,
              assessmentProfile: assessment.assessmentProfile,
              assessmentMethod: assessment.assessmentMethod,
              approvalPolicy: assessment.approvalPolicy ?? "assessed",
              assessmentProtocol: canonicalState.executionProtocol?.assessment ?? "legacy",
              publicationIdentityDigest: assessment.publicationIdentityDigest,
              skillQaPerformed: assessment.skills.some(skill => skill.status !== "not_assessed"),
              approved: assessment.approved,
              evidenceDigest: assessment.evidenceDigest,
              criteria: assessment.criteria,
              skills: assessment.skills,
              ...(assessment.claimDependencies === undefined ? {} : { claimDependencies: assessment.claimDependencies }),
              ...(assessment.evidenceReferenceAudit === undefined ? {} : { evidenceReferenceAudit: assessment.evidenceReferenceAudit }),
              ...(assessment.concernResolutions === undefined ? {} : { concernResolutions: assessment.concernResolutions }),
              feedback: assessment.feedback,
              ...(assessment.failedBoundary === undefined ? {} : { failedBoundary: assessment.failedBoundary }),
            },
          });
          if (!assessment.approved && assessment.failedBoundary !== undefined) {
            await input.emit({
              type: "assessment.failed_boundary",
              data: {
                planId: plan.id,
                stepId: activeStep.id,
                attempt: assessment.attempt,
                failedBoundary: assessment.failedBoundary,
              },
            });
          }
          return {
            approved: assessment.approved,
            approvalPolicy: assessment.approvalPolicy ?? "assessed",
            assessmentMethod: assessment.assessmentMethod,
            skillQaPerformed: assessment.skills.some(skill => skill.status !== "not_assessed"),
            feedback: assessment.feedback,
            requiresEvidenceProgress: requiresEvidenceProgressAfterAssessment(assessment),
            ...(assessment.failedBoundary === undefined ? {} : { failedBoundary: assessment.failedBoundary }),
          };
        },
      };
      if (loopOptions.domainContextMode === "focused" && (loopOptions.domainContextProvider === undefined
        || loopOptions.domainContextProvider.extensionId !== canonicalState.executionProtocol?.domainContext?.extensionId)) {
        throw new AppError("CAPABILITY_UNAVAILABLE", "This Run requires its focused domain context provider", 503,
          { runId: input.runId, extensionId: canonicalState.executionProtocol?.domainContext?.extensionId });
      }
      let result: import("./contracts.ts").AgentLoopResult;
      if (input.assessmentRetry) {
        const candidate = input.assessmentRetry.candidate;
        const evaluation = await loopOptions.evaluateCandidate!(candidate);
        if (!evaluation.approved) throw new AppError("STEP_NOT_COMPLETED", "The saved candidate did not pass assessment", 422,
          { assessmentCompleted: true, feedback: evaluation.feedback });
        result = { output: candidate.output, toolEvidence: candidate.toolEvidence, steps: candidate.modelSteps,
          messages: candidate.messages, activatedSkillNames: candidate.activatedSkillNames,
          ...(candidate.deliveryCandidate === undefined ? {} : { deliveryCandidate: candidate.deliveryCandidate }) };
      } else result = await runAgentLoop(loopOptions);
      const evidence: StepEvidence = {
        ...(lastReviewSnapshot === undefined ? {} : { reviewSnapshot: lastReviewSnapshot }),
        candidateOutput: result.output,
        boundResultInputs: lastBoundAssessment?.execution,
        boundResultEvidence: lastBoundAssessment?.evidence,
        deliveryCandidate: result.deliveryCandidate,
        toolCalls: result.toolEvidence,
        modelSteps: result.steps,
        ...(result.completionCaveat === undefined ? {} : { completionCaveat: result.completionCaveat }),
      };
      const publication = await this.stepResults.commit({
        temporalContext: effectiveTemporalContext(canonicalState),
        runId: input.runId,
        plan,
        step: activeStep,
        evidence,
      });
      plan = publication.plan;
      const publishedState = recordCanonicalStepResult(canonicalState, activeStep.id, {
        ...evidence,
        publishedResult: publication.result,
      });
      canonicalState = await this.canonicalStates.commit({
        expectedRevision: canonicalState.revision,
        state: publishedState,
        reason: "step_result_published",
      });
      input.onStepChanged(undefined);
      await input.emit({
        type: "plan.step.completed",
        data: {
          planId: plan.id,
          stepId: activeStep.id,
          output: result.output,
          resultRef: publication.result.ref,
        },
      });
      if (input.assessmentRetry) return plan;
    }
    await new RunInputRepository(this.database).checkpoint(input.runId);
    return plan;
  }

  /** One candidate budget and feedback path for automatic and interrupted recovery. */
  private async coordinateRecoveryDecision(input: {
    actorUserId: string;
    run: RunRecord;
    action: RuntimeActionRecord;
    currentPlan?: ExecutionPlan;
    model: ModelAdapter;
    failedBoundary?: FailedBoundary;
    canonicalGap?: CanonicalGoalGap;
    initialProposal?: RecoveryDecisionProposal;
    userResponses?: readonly RecoveryUserResponse[];
  }) {
    const catalog = await this.recoveryExecutionCatalog(input.actorUserId, input.run);
    const events = await this.resolveToolArgumentReferences(await this.events(input.actorUserId, input.run.id));
    const belongs = (event: { data: Readonly<Record<string, unknown>> }) =>
      event.data.actionId === input.action.id && event.data.expectedActionRevision === input.action.revision;
    const feedback = events.filter(event => event.type === "recovery.proposal_rejected" && belongs(event))
      .map(event => event.data as unknown as RecoveryRevisionFeedback);
    const started = events.filter(event => event.type === "recovery.proposal_attempt_started" && belongs(event)).length;
    // A submitted candidate surviving an interruption is revalidated, not regenerated.
    const pending = (await this.recovery.list(input.run.id)).find(decision => decision.actionId === input.action.id
      && decision.expectedActionRevision === input.action.revision && decision.state === "submitted");
    const results = input.currentPlan === undefined ? [] : await this.results.listPlanResults({
      runId: input.run.id, planId: input.currentPlan.id, actorUserId: input.actorUserId,
    });
    const storedEvents = await this.eventQueries.storedForRun(input.run.id);
    const recoveryEvidenceBoundary = input.failedBoundary ?? input.canonicalGap;
    const context: RecoveryPlannerInput = {
      runId: input.run.id, userInput: input.run.input, action: input.action, plan: input.currentPlan,
      includeJsonReadState: this.contextPolicy?.jsonReadState,
      workspaceId: this.runWorkspaceRoot(input.run),
      canonicalState: catalog.canonicalState, canonicalGap: input.canonicalGap,
      failedBoundary: input.failedBoundary, events,
      evidenceTimeline: persistedEvidenceTimeline(
        storedEvents,
        boundaryEvidenceCallIds(storedEvents, recoveryEvidenceBoundary),
      ),
      userAuthority: await this.userAuthority(input.run.id, catalog.canonicalState),
      availableTools: catalog.availableToolSummaries,
      availableCapabilities: [...planningCapabilitiesFromTools(catalog.availableToolSummaries, catalog.sources),
        ...planningCapabilitiesFromSkills(catalog.privateSkills)],
      availableSkills: catalog.privateSkills.map(({ id, name, description }) => ({ id, name, description })),
      availableResults: recoveryResultCards(results),
      unresolvedActionEffects: await this.unresolvedUnsafeEffects(input.run.id, input.currentPlan?.id),
      userResponses: (input.userResponses ?? []).map(({ actionId, response, createdAt }) => ({ actionId, response, createdAt })),
    };
    for (let attempt = pending === undefined ? started + 1 : started; attempt <= MAX_RECOVERY_PROPOSALS; attempt++) {
      const revalidatePending = pending !== undefined && attempt === started;
      if ((await this.runs.get(input.run.id))?.status !== "running") {
        throw new AppError("CANCELLED", "Run stopped before recovery proposal", 409);
      }
      if (!revalidatePending) attempt = await this.recovery.beginProposalAttempt(
        input.run.id, input.action.id, input.action.revision, MAX_RECOVERY_PROPOSALS,
      );
      let proposal: RecoveryDecisionProposal | undefined;
      let decision: RecoveryDecisionRecord | undefined;
      let stage = "parse";
      try {
        proposal = revalidatePending ? pending : attempt === 1 && input.initialProposal !== undefined
          ? input.initialProposal : await this.recoveryPlannerFactory(input.model).decide(
            { ...context, revisionFeedback: feedback },
            this.activeRunControllers.get(input.run.id)?.signal,
            (event) => this.appendRunEvent(input.run.id, event),
          );
        if (input.failedBoundary !== undefined) proposal = preventAssessmentAcceptancePause({
          action: input.action, failedBoundary: input.failedBoundary, proposal,
        });
        proposal = await this.guardRecoveryPlanRetirement({
          runId: input.run.id, action: input.action, plan: input.currentPlan, proposal, userResponses: input.userResponses,
        });
        decision = revalidatePending ? pending : await this.recovery.submit(input.run.id, proposal);
        if (decision.decision === "resume_step" && (input.action.replayPolicy === "unsafe" || input.failedBoundary !== undefined)) {
          throw new AppError("PLANNING_ERROR", "resume_step requires a replay-safe interrupted Action, not an assessed result", 422);
        }
        stage = "admission";
        const prepared = decision.decision === "revise_plan" ? await this.preparePlanRevisionRecovery({
          actorUserId: input.actorUserId, run: input.run, action: input.action, decision,
          currentPlan: input.currentPlan, model: input.model, catalog,
        }) : undefined;
        return { decision, prepared };
      } catch (error) {
        if (decision !== undefined) await this.rejectRecoveryDecision(decision.id, error);
        if (!(error instanceof AppError) || !["PLANNING_ERROR", "PLAN_NOT_ADMITTED", "ASSESSMENT_ERROR"].includes(error.code)) throw error;
        // Evidence transport has not submitted a new Plan contract. Rebuilding
        // the whole recovery candidate cannot repair its read budget or native
        // call pairing, and would reset the consumed evidence exchange.
        if (error.details?.recoveryEvidenceReadFailure === true) {
          await this.appendRunEvent(input.run.id, { type: "recovery.evidence_read_rejected", data: {
            actionId: input.action.id, expectedActionRevision: input.action.revision,
            stage: "evidence_read", code: error.code, reason: error.details.reason,
            reads: error.details.reads, requestedReads: error.details.requestedReads, maxReads: error.details.maxReads,
          } });
          throw error;
        }
        const diagnostic: RecoveryRevisionFeedback = {
          attempt, stage: stringField(error.details, "recoveryStage") ?? stage, code: error.code,
          feedback: stringField(error.details, "feedback") ?? error.message,
          evidenceRefs: Array.isArray(error.details?.evidenceRefs) ? error.details.evidenceRefs as string[] : [],
          proposal: proposal ?? error.details?.rejectedProposal,
          definitionChanges: error.details?.criterionDifference ?? error.details?.contractDifference,
          ...(typeof error.details?.resultId === "string" ? { resultHandoff: {
            resultId: error.details.resultId,
            ...(typeof error.details.sourceStepId === "string" || error.details.sourceStepId === null ? { sourceStepId: error.details.sourceStepId } : {}),
            ...(typeof error.details.consumerStepId === "string" ? { consumerStepId: error.details.consumerStepId } : {}),
            ...(typeof error.details.reason === "string" ? { reason: error.details.reason } : {}),
            ...(Array.isArray(error.details.repairFields) ? { repairFields: error.details.repairFields as string[] } : {}),
          } } : {}),
          correction: recoveryRevisionCorrection(input.currentPlan, input.failedBoundary,
            stringField(error.details, "feedback") ?? error.message, catalog.canonicalState, readPlanDiagnostics(error.details)),
        };
        const repeatedRejection = diagnostic.proposal !== undefined && feedback.some(previous => previous.code === diagnostic.code
          && previous.feedback === diagnostic.feedback && recoveryRejectionProgressKey(previous) === recoveryRejectionProgressKey(diagnostic));
        feedback.push(diagnostic);
        await this.appendRunEvent(input.run.id, { type: "recovery.proposal_rejected", data: {
          actionId: input.action.id, expectedActionRevision: input.action.revision,
          ...(decision === undefined ? {} : { decisionId: decision.id }), ...diagnostic,
        } });
        if (repeatedRejection) throw new AppError(error.code, "Recovery repeated the same rejected proposal without changed evidence or a correction", error.status, {
          ...error.details, recoveryProposalNoProgress: true, lastRejection: { code: diagnostic.code, feedback: diagnostic.feedback },
        });
        if (attempt === MAX_RECOVERY_PROPOSALS) throw new AppError(error.code, error.message, error.status, {
          ...error.details, recoveryProposalBudgetExhausted: true,
        });
      }
    }
    throw new AppError("PLANNING_ERROR", "Recovery proposal budget exhausted for this Action revision", 422,
      { recoveryProposalBudgetExhausted: true });
  }

  private async recoveryExecutionCatalog(actorUserId: string, run: RunRecord) {
    const privateSkills = await this.skills.resolveForConversation(run.ownerUserId);
    const visibleDirectories = await this.runs.visibleDirectoriesForRun(run.id);
    const sources = (await this.sources.listByRun(run.id)).map(sourceSummary);
    const allTools = composeRunTools({
      coreTools: this.coreTools,
      sourceRepository: this.sources,
      privateSkills,
      visibleDirectories,
      uploadedSources: sources,
      additionalTools: await this.connectorToolsForRun({
        runId: run.id,
        actorUserId: actorUserId,
        conversationId: run.conversationId,
        connectionIds: this.connectorConnectionIdsByRunId.get(run.id) ?? [],
      }),
    });
    assertNoDuplicateTools(allTools);
    const canonicalState = await this.canonicalStates.get(run.id);
    const availableToolNames = new Set(toolNamesForConversationMode(canonicalState.intent.turnResolution?.mode, allTools
      .map((tool) => tool.name)
      .filter((name) => run.allowDangerousTools || !DANGEROUS_COMPUTER_TOOL_NAMES.has(name))));
    const availableToolSummaries = toolSummaries(allTools, availableToolNames);
    return { privateSkills, visibleDirectories, sources, allTools, canonicalState, availableToolNames, availableToolSummaries };
  }

  private async preparePlanRevisionRecovery(input: {
    actorUserId: string;
    run: RunRecord;
    action: RuntimeActionRecord;
    decision: RecoveryDecisionRecord;
    currentPlan?: ExecutionPlan;
    model: ModelAdapter;
    catalog: Awaited<ReturnType<RunService["recoveryExecutionCatalog"]>>;
  }) {
    if (input.currentPlan === undefined || input.decision.planRevision === undefined) {
      throw new AppError("PLAN_NOT_ADMITTED", "Plan revision requires the persisted current Plan", 422);
    }
    const { privateSkills, visibleDirectories, sources, availableToolNames, availableToolSummaries } = input.catalog;
    let canonicalState = input.catalog.canonicalState;
    const temporalRevision = input.decision.planRevision.temporalScopeRevision;
    if (temporalRevision !== undefined) {
      try { canonicalState = proposeTemporalScopeRevision(canonicalState, temporalRevision); }
      catch (error) { throw new AppError("PLAN_NOT_ADMITTED", error instanceof Error ? error.message : "Invalid temporal correction", 422); }
    }
    const reassessmentStepIds = temporalReassessmentStepIds(canonicalState, input.currentPlan);
    const availableResults = await this.results.listPlanResults({ runId: input.run.id, planId: input.currentPlan.id, actorUserId: input.actorUserId });
    const isReplan = input.decision.planRevision.replan === true;
    const normalizedRevision = buildRecoveryRevision(input.decision.planRevision, input.currentPlan, availableResults);
    let planRevision = { ...normalizedRevision, ...(isReplan || normalizedRevision.roundScope !== undefined || input.currentPlan.roundScope === undefined
      ? {} : { roundScope: input.currentPlan.roundScope }) };
    const gapId = stringField(input.action.metadata, "canonicalGapId");
    const repairGap = canonicalState.gaps.find((gap) => gap.id === gapId && gap.status === "open");
    if (gapId !== undefined && repairGap === undefined) throw new AppError("CONFLICT", "Recovery revision has no open canonical Gap", 409);
    if (repairGap !== undefined && canonicalGapRepairAttempts(repairGap) >= MAX_AUTOMATIC_REPAIRS_PER_GAP) {
      throw new AppError("STEP_NOT_COMPLETED", "The canonical GoalGap exhausted its automatic revision budget", 422);
    }
    if (repairGap !== undefined && !isReplan) {
      const sourceStepIds = new Set([repairGap.stepId, ...(repairGap.repairStepIds ?? [])]);
      planRevision = { ...planRevision, steps: planRevision.steps.map(step => {
        const targetIds = new Set(step.targetIds ?? []);
        const sourceTargets = new Set([...targetIds, ...input.currentPlan!.steps.filter(source => sourceStepIds.has(source.id))
          .flatMap(source => (source.executionBinding.artifactTargets ?? []).filter(target => targetIds.has(target.deliveryTargetId ?? target.id)).map(target => target.id))]);
        const requiredUploads = [...new Set([...(step.sourceConstraint?.requiredUploadedSourceIds ?? []),
          ...input.currentPlan!.steps.filter(source => sourceStepIds.has(source.id)
            && source.executionBinding.targetIds.some(id => targetIds.has(id)))
            .flatMap(source => source.executionBinding.requiredUploadedSourceIds ?? [])])];
        const refs = selectRecoveryResultInputs(availableResults.filter(result => sourceStepIds.has(result.producer.stepId)), sourceTargets, requiredUploads).map(result => result.ref);
        const inheritedRefs = input.currentPlan!.steps.filter(source => sourceStepIds.has(source.id)
          && source.executionBinding.targetIds.some(id => targetIds.has(id))).flatMap(source => source.executionBinding.inputResultRefs ?? []);
        return refs.length === 0 && inheritedRefs.length === 0 ? step : { ...step, inputResultRefs: [...new Map([...(step.inputResultRefs ?? []), ...inheritedRefs, ...refs]
          .map(ref => [ref.resultId, ref])).values()] };
      }) };
    }
    const admitted = admitPlan({
      runId: input.run.id,
      proposal: planRevision,
      admissionPolicy: canonicalState.planningState?.policy,
      currentPlan: input.currentPlan,
      availableResultRefs: availableResults.map(result => result.ref),
      availableSkills: privateSkills,
      availableToolNames,
      availableTools: availableToolSummaries,
      // Recovery revisions retain the current Plan's selected Skills. Their
      // source-provider capabilities must be reconstructed alongside Tool
      // capabilities, or a repair leaf can be rejected as requiring an
      // "unknown" capability that its original admitted Step used.
      availableCapabilities: planningCapabilitiesForAdmittedProposal(
        planRevision,
        privateSkills,
        availableToolSummaries,
        sources,
      ),
      availableUploadedSourceIds: sources.map((source) => source.id),
      availableVisibleDirectoryIds: visibleDirectories.map((directory) => directory.id),
      canonicalState,
    });
    // Admission has accepted the Plan shape, but that does not confer Result
    // access. Verify every recovery-selected opaque ref while its original
    // producer is still available; malformed, foreign, failed or stale
    // producers fail closed before the revision can reach execution.
    for (const resultId of [...new Set(planRevision.steps.flatMap(step => (step.inputResultRefs ?? []).map(ref => ref.resultId)))]) {
      const checked = await this.results.validateRecoveryHandoff({ runId: input.run.id, ownerUserId: input.actorUserId, resultId });
      if (!checked.result) {
        const diagnostics = input.decision.planRevision.steps.flatMap((step, index) => {
          const key = step.additionalInputResultRefs?.some(ref => ref.resultId === resultId) ? "additionalInputResultRefs"
            : step.inputResultRefs?.some(ref => ref.resultId === resultId) ? "inputResultRefs" : undefined;
          return key === undefined ? [] : [planDiagnostic(`planRevision.steps[${index}].${key}`, step[key],
            `authorized committed inputs; ${resultId}: ${checked.reason}`)];
        });
        throw new AppError("PLAN_NOT_ADMITTED", `Recovery Result ${resultId} cannot be inherited: ${checked.reason}`,
          422, { recoveryStage: "result_handoff_admission", resultId, reason: checked.reason, planDiagnostics: diagnostics });
      }
    }
    const proposedIds = new Set(admitted.steps.map((step) => step.id));
    const retiredStepIds = input.currentPlan.steps
      .filter((step) => step.retiredAt === undefined && !proposedIds.has(step.id))
      .map((step) => step.id);
    const unresolvedRetiredActionEffects = await this.unresolvedUnsafeEffects(
      input.run.id,
      input.currentPlan.id,
      undefined,
      retiredStepIds,
    );
    await this.plans.validateRevision({
      planId: input.currentPlan.id,
      proposal: admitted,
      reassessmentStepIds,
      temporalScopeRevision: planRevision.temporalScopeRevision,
      retiredStepIds,
      reason: input.decision.rationale,
      actionId: input.action.id,
    });
    const continuationIds = repairGap === undefined ? [] : recoveryContinuationStepIds(input.currentPlan, admitted, repairGap);
    if (repairGap !== undefined && (!retiredStepIds.includes(repairGap.stepId!) || continuationIds.length === 0)) {
      throw new AppError("PLAN_NOT_ADMITTED", "A GoalGap revision must replace its failed Step and bind an admitted continuation", 422);
    }
    const revisionEvents = await this.eventQueries.storedForRun(input.run.id);
    const assessmentHandoffs = await this.resolveRecoveryHandoffAudit({
      runId: input.run.id, ownerUserId: input.actorUserId, proposal: admitted, retiredStepIds,
      replacementStepIds: admitted.steps.filter(step => !input.currentPlan!.steps.some(existing => existing.id === step.id)).map(step => step.id),
    });
    const failedStep = input.currentPlan.steps.find(step => step.id === repairGap?.stepId);
    const productContext = failedStep === undefined ? undefined : new WorkProductContext(input.run.id, {
      workspaceId: input.run.conversationId === undefined ? await this.workspace.ensureOwnerWorkspace(input.run.ownerUserId)
        : await this.workspace.ensureConversationWorkspace(input.run.ownerUserId, input.run.conversationId),
      goalId: `${input.currentPlan.id}:v${input.currentPlan.version}:${failedStep.id}`, goal: failedStep.objective,
      storeSnapshot: async () => { throw new Error("Plan review is a read-only projection"); },
    });
    if (productContext && failedStep) for (const event of reconstructRecoveryTranscript({ userInput: input.run.input,
      stepId: failedStep.id, events: revisionEvents }).workProductEvents ?? []) productContext.capture(event);
    const assessment = await this.planRevisionAssessorFactory(input.model).assess({
      runId: input.run.id,
      userInput: input.run.input,
      canonicalState,
      userAuthority: await this.userAuthority(input.run.id, canonicalState),
      currentPlan: input.currentPlan,
      // Assess the exact expanded definition that would execute, including
      // persisted retained Steps, rather than a lossy model proposal.
      proposal: { ...planRevision, steps: admitted.steps },
      retiredStepIds,
      recoveryResultHandoffs: assessmentHandoffs,
      ...(failedStep === undefined || this.contextPolicy?.jsonReadState === false ? {} : { jsonReadState: deriveJsonReadSelections(committedDecisionRecords(
        reconstructRecoveryTranscript({ userInput: input.run.input, stepId: failedStep.id, events: revisionEvents }).workProductEvents ?? []).observations,
        productContext?.derive().observations.objects) }),
      ...(productContext === undefined || failedStep === undefined ? {} : { currentDecisionView: projectCurrentDecisionView(deriveCurrentDecisionView({
        runId: input.run.id, context: { canonicalState, stepId: failedStep.id }, workProducts: productContext.derive(),
      })) }),
      evidenceTimeline: persistedEvidenceTimeline(
        revisionEvents,
        boundaryEvidenceCallIds(revisionEvents, repairGap),
      ),
      recoveryAction: {
        id: input.action.id,
        kind: input.action.kind,
        replayPolicy: input.action.replayPolicy,
        metadata: {
          ...input.action.metadata,
          ...(unresolvedRetiredActionEffects.length === 0 ? {} : { unresolvedRetiredActionEffects }),
        },
      },
    }, this.activeRunControllers.get(input.run.id)?.signal, (event) => this.appendRunEvent(input.run.id, event));
    await this.recovery.savePlanRevisionAssessment({
      decisionId: input.decision.id,
      planId: input.currentPlan.id,
      assessment,
    });
    if (!assessment.approved) {
      throw new AppError("ASSESSMENT_ERROR", "Plan Revision Assessor did not approve the recovery revision", 422, {
        recoveryStage: "assessment", feedback: assessment.feedback, evidenceRefs: assessment.evidenceRefs,
      });
    }
    return { ...input.catalog, canonicalState, reassessmentStepIds, planRevision, repairGap, admitted, retiredStepIds, continuationIds, assessmentHandoffs };
  }

  private async resolveRecoveryHandoffAudit(input: { runId: string; ownerUserId: string; proposal: ExecutionPlan; retiredStepIds: readonly string[]; replacementStepIds: readonly string[] }) {
    const entries: { stepId: string; resultId: string; sourcePlanId: string; sourceStepId: string; sourceActionId?: string; payloadSha256: string }[] = [];
    const replacementStepIds = new Set(input.replacementStepIds);
    for (const step of input.proposal.steps.filter(candidate => replacementStepIds.has(candidate.id))) for (const ref of step.executionBinding.inputResultRefs ?? []) {
      const checked = await this.results.validateRecoveryHandoff({ runId: input.runId, ownerUserId: input.ownerUserId, resultId: ref.resultId });
      if (!checked.result) throw new AppError("PLAN_NOT_ADMITTED", `Recovery Result ${ref.resultId} cannot be inherited: ${checked.reason}`,
        422, { recoveryStage: "result_handoff_admission", resultId: ref.resultId, reason: checked.reason });
      const sourceStepId = checked.result.producer.stepId;
      if (!sourceStepId) {
        throw new AppError("PLAN_NOT_ADMITTED", `Recovery Result ${ref.resultId} has no source Step scope`,
          422, { recoveryStage: "result_handoff_admission", resultId: ref.resultId, sourceStepId: null,
            consumerStepId: step.id, reason: "source_step_missing", repairFields: ["planRevision.steps[].inputResultRefs"] });
      }
      const dependencyClosure = new Set<string>();
      const visit = (stepId: string) => {
        for (const dependency of input.proposal.steps.find(candidate => candidate.id === stepId)?.dependencies ?? []) {
          if (dependencyClosure.has(dependency)) continue;
          dependencyClosure.add(dependency); visit(dependency);
        }
      };
      visit(step.id);
      // Same-branch prerequisite Results remain available through the normal
      // dependency contract. A cross-branch Result is allowed only from an
      // actually replaced Step in this repair scope; an arbitrary Result from
      // a sibling leaf cannot be smuggled in through inputResultRefs.
      if (!input.retiredStepIds.includes(sourceStepId) && !dependencyClosure.has(sourceStepId)) {
        throw new AppError("PLAN_NOT_ADMITTED", `Recovery Result ${ref.resultId} is not produced by the replaced recovery scope`,
          422, { recoveryStage: "result_handoff_admission", resultId: ref.resultId, sourceStepId, consumerStepId: step.id,
            reason: "source_step_unrelated", repairFields: ["planRevision.steps[].dependencies", "planRevision.steps[].inputResultRefs"] });
      }
      if (!input.retiredStepIds.includes(sourceStepId)) continue;
      entries.push({ stepId: step.id, resultId: ref.resultId, sourcePlanId: checked.result.producer.planId!,
        sourceStepId: checked.result.producer.stepId!, payloadSha256: checked.result.payload.sha256,
        ...(checked.result.producer.actionId === undefined ? {} : { sourceActionId: checked.result.producer.actionId }) });
    }
    return entries;
  }

  private async applyPlanRevisionRecovery(input: {
    actorUserId: string;
    run: RunRecord;
    action: RuntimeActionRecord;
    decision: RecoveryDecisionRecord;
    currentPlan: ExecutionPlan;
    model: ModelAdapter;
    prepared: Awaited<ReturnType<RunService["preparePlanRevisionRecovery"]>>;
    setActionStep?: (stepId: string | undefined) => void;
  }): Promise<void> {
    const { privateSkills, visibleDirectories, sources, allTools, canonicalState, availableToolNames,
      planRevision, repairGap, admitted, retiredStepIds, continuationIds, assessmentHandoffs, reassessmentStepIds } = input.prepared;
    const committedEvents: { seq: number; event: RuntimeEvent; createdAt: number }[] = [];
    const recordEvent = async (event: RuntimeEvent) => {
      const createdAt = Date.now();
      const seq = await this.runs.appendEvent(input.run.id, { ...event, createdAt });
      committedEvents.push({ seq, event, createdAt });
    };
    const { revised, revisedCanonicalState } = await this.database.transaction(async () => {
      const run = await this.runs.get(input.run.id);
      if (run?.status !== "running") throw new AppError("CANCELLED", "Run stopped before revision commit", 409);
      const current = await this.plans.get(input.currentPlan.id);
      if (current.version !== input.currentPlan.version) throw new AppError("CONFLICT", "Plan version changed before revision commit", 409);
      // Independent review does not freeze authorization or mutable installations.
      // Re-read current Skill records before atomically committing the new scope.
      const currentSkills = await this.skills.resolveForConversation(input.run.ownerUserId);
      for (const id of new Set(admitted.steps.filter(step => step.retiredAt === undefined).flatMap(step => step.skillIds))) {
        const reviewed = privateSkills.find(skill => skill.id === id), latest = currentSkills.find(skill => skill.id === id);
        if (!reviewed || !latest || reviewed.contentHash !== latest.contentHash || reviewed.package?.packageHash !== latest.package?.packageHash) {
          throw new AppError("CONFLICT", "Skill authorization or installation changed after recovery review", 409, { skillId: id, stage: "recovery_commit" });
        }
      }
      const revised = await this.plans.revise({
        planId: input.currentPlan!.id, expectedVersion: input.currentPlan.version, proposal: admitted, retiredStepIds, reassessmentStepIds, temporalScopeRevision: planRevision.temporalScopeRevision,
        reason: input.decision.rationale, actionId: input.action.id,
      });
      const recoveryBindings = revised.steps
        .filter(step => !input.currentPlan!.steps.some(existing => existing.id === step.id) && step.retiredAt === undefined)
        .flatMap(step => assessmentHandoffs.filter(binding => binding.stepId === step.id)
          .map(binding => ({ stepId: step.id, resultId: binding.resultId })));
      const authorizedHandoffs = await this.results.authorizeRecoveryHandoffs({
        runId: input.run.id, planId: revised.id, planVersion: revised.version, ownerUserId: input.actorUserId,
        recoveryActionId: input.action.id, bindings: recoveryBindings,
      });
      // These bindings originated in the retired/replacement recovery scope,
      // so every one receives a durable leaf-local authorization. Do this
      // before Canonical State/event commit; no repair Model turn can observe
      // a merely textual old rr_* reference.
      // Check the whole admitted input set of every new continuation leaf,
      // not merely the subset that required a cross-branch handoff.  A
      // generated dependent replacement can retain a same-branch prerequisite
      // as well as a retired-branch input; both must be readable before any
      // repair execution context or assessor evidence bundle can be prepared.
      const continuationInputStepIds = revised.steps
        .filter(step => !input.currentPlan!.steps.some(existing => existing.id === step.id)
          && step.retiredAt === undefined && (step.executionBinding.inputResultRefs?.length ?? 0) > 0)
        .map(step => step.id);
      await this.results.assertRecoveryInputsAuthorized({ runId: input.run.id, planId: revised.id,
        actorUserId: input.actorUserId, stepIds: continuationInputStepIds });
      const revisedCanonicalState = await this.canonicalStates.commit({
        expectedRevision: canonicalState.revision,
        state: reviseCanonicalPlan(canonicalState, revised, Date.now(), repairGap === undefined ? []
          : [{ gapId: repairGap.id, replacementStepIds: continuationIds }]),
        reason: "plan_revised",
      });
      await recordEvent({
        type: "recovery.plan_revision_applied",
        data: {
          decisionId: input.decision.id,
          planId: revised.id,
          fromVersion: input.currentPlan.version,
          toVersion: revised.version,
          ...(planRevision.temporalScopeRevision === undefined ? {} : { temporalScope: revisedCanonicalState.intent.turnResolution?.temporalScope }),
          planChangeMode: planRevision.replan === true ? "replan" : "revision",
          retainedStepIds: planRevision.retainedStepIds ?? [],
          createdStepIds: planRevision.steps.map(step => step.id),
          retiredStepIds,
          ...(repairGap === undefined ? {} : { canonicalGapId: repairGap.id, repairScopeStepIds: continuationIds }),
          inputResultBindings: revised.steps.filter(step => step.retiredAt === undefined && (step.executionBinding.inputResultRefs?.length ?? 0) > 0)
            .map(step => ({ stepId: step.id, resultRefs: step.executionBinding.inputResultRefs })),
          recoveryResultHandoffs: authorizedHandoffs,
          preservedTargetIds: Object.values(revisedCanonicalState.targets).filter((target) => acceptedCanonicalDelivery(target) !== undefined).map((target) => target.targetId),
        },
      });
      const repairLeaves = revised.steps.filter((step) => step.retiredAt === undefined && step.role === "repair"
        && !input.currentPlan!.steps.some((existing) => existing.id === step.id));
      for (const step of repairLeaves) {
        await recordEvent({
          type: "recovery.repair_leaf_created",
          data: {
            planId: revised.id,
            stepId: step.id,
            dependencies: step.dependencies,
            evidenceContract: step.evidenceContract,
            sourceActionId: input.action.id,
            ...(continuationIds.includes(step.id) ? { canonicalGapId: repairGap!.id } : {}),
          },
        });
      }
      await this.recovery.admit(input.decision.id);
      if (input.action.kind === "recovery_review") await this.actions.resolveRecoveryReview(input.action.id);
      return { revised, revisedCanonicalState };
    });
    for (const { seq, event, createdAt } of this.eventJournal ? [] : committedEvents) {
      this.eventHub.publish(input.run.id, publicRunEvent({ seq, type: event.type, data: event.data, createdAt }));
      this.logRunEvent(input.run.id, seq, event, createdAt);
    }
    if (input.model instanceof ActionTrackedModel) input.model.setTemporalScope(revisedCanonicalState.intent.turnResolution?.temporalScope, revisedCanonicalState.intent.turnResolution?.recurringTime, revisedCanonicalState.intent.turnResolution?.pendingTemporalRequirements, revisedCanonicalState.intent.turnResolution?.decisionObligations);
    const continuationSteps = revised.steps.filter(step => continuationIds.includes(step.id));
    if (isEffectivelyComplete(revised)) {
      const completion = await this.finishPlanAfterInputs(input.actorUserId, input.run.id, revised, event => this.appendRunEvent(input.run.id, event));
      if (completion.nextRound) return;
      const { output, reasonCode } = completion;
      await this.appendRunEvent(input.run.id, {
        type: "terminal.delivery_committed",
        data: {
          runId: input.run.id,
          planId: revised.id,
          output,
          reasonCode,
        },
      });
      await this.appendRunEvent(input.run.id, { type: "run.completed", data: { runId: input.run.id, planId: revised.id, output } });
      return;
    }

    const runWorkspaceRoot = input.run.conversationId === undefined
      ? await this.workspace.ensureOwnerWorkspace(input.run.ownerUserId)
      : await this.workspace.ensureConversationWorkspace(input.run.ownerUserId, input.run.conversationId);
    const rootGrant = createCapabilityGrant({
      actorUserId: input.actorUserId,
      runId: input.run.id,
      ...(input.run.conversationId === undefined ? {} : { conversationId: input.run.conversationId }),
      depth: input.run.depth,
      workspaceRoot: runWorkspaceRoot,
      visibleDirectories,
      uploadedSources: sources,
      allowedToolNames: availableToolNames,
      allowedSkillIds: privateSkills.map((skill) => skill.id),
    });
    const assessor = this.assessorFactory(input.model);
    // Continue from committed exchanges, not rejected prose. Keep the source
    // Results, Skill activation, and retrieval counts across the repair chain.
    const recoveryEvents = repairGap === undefined ? [] : await this.runtimeEvents(input.run.id);
    const transcripts = repairGap === undefined ? [] : [...new Set([repairGap!.stepId!, ...(repairGap!.repairStepIds ?? [])])].map((stepId) =>
      reconstructRecoveryTranscript({ userInput: input.run.input, stepId, events: recoveryEvents }));
    const toolCallUsage = [...new Map(transcripts.flatMap(transcript => transcript.toolEvidence)
      .map(({ toolCallId, toolName }) => [toolCallId, { toolCallId, toolName }])).values()];
    const recoverySteps = new Map(continuationSteps.map(step => {
      const selectedRefs = new Set((step.executionBinding.inputResultRefs ?? []).map(ref => ref.resultId));
      const selectedCalls = new Set(transcripts.flatMap(transcript => transcript.toolEvidence)
        .filter(item => item.resultRef !== undefined && selectedRefs.has(item.resultRef.resultId)).map(item => item.toolCallId));
      const skillLoads = recoverySkillLoads(recoveryEvents, privateSkills, { ...rootGrant, planId: revised.id, stepId: step.id,
        allowedSkillIds: new Set(step.skillIds) }, new Set([repairGap!.stepId!, ...(repairGap!.repairStepIds ?? [])]));
      for (const load of skillLoads) selectedCalls.add(load.sourceToolCallId);
      const carried = selectRecoveryWorkProducts({ runId: input.run.id, workspaceId: runWorkspaceRoot,
        events: recoveryEvents, sourceStepIds: [...new Set([repairGap!.stepId!, ...(repairGap!.repairStepIds ?? [])])],
        intermediateStepIds: input.currentPlan!.steps.filter(source =>
          [repairGap!.stepId, ...(repairGap!.repairStepIds ?? [])].includes(source.id)
          && (source.executionBinding.targetIds.some(id => step.executionBinding.targetIds.includes(id))
            || planRevision.stepReplacements?.some(replacement => replacement.stepId === source.id && replacement.replacementStepId === step.id)))
          .map(source => source.id),
        targetIds: (step.executionBinding.artifactTargets ?? []).map(target => target.id), selectedCallIds: selectedCalls });
      for (const id of carried.toolCallIds) selectedCalls.add(id);
      const exchanges = selectRecoveryExchanges({ transcripts, toolCallIds: selectedCalls, userInput: input.run.input });
      return [step.id, { ...exchanges, workProductEvents: carried.events,
        toolCallUsage,
        facts: { canonicalGapId: repairGap!.id,
          skillReloadRequirements: skillLoads,
          // Historical rejection belongs to the shared Gap, not the prerequisite's
          // completion contract. The current decision view supplies that contract.
          requiredEvidenceKinds: step.evidenceContract?.requiredKinds ?? [],
        }, messages: [...exchanges.messages, { role: "user" as const, content:
          "Continue only the current admitted Step's objective and completionBoundary. Use its Runtime-prepared bound Result inputs; read missing windows when needed; historical Skill loads are observations only, load each required Skill again for this new Step scope before using it; reuse observations for the properties they support. The shared GoalGap remains open until its replacement scope is assessed. Historical rejected drafts are not facts or extra current-step obligations." }] }] as const;
    }));
    let runningStepId: string | undefined;
    try {
      const completed = await this.executePlanSteps({
        actorUserId: input.actorUserId,
        runId: input.run.id,
        privateSkills,
        rootGrant,
        plan: revised,
        canonicalState: revisedCanonicalState,
        ...(repairGap === undefined ? {} : { initialRecovery: {
          steps: recoverySteps,
        } }),
        model: input.model,
        assessor,
        defaultAssessmentPolicyEnabled: this.defaultAssessmentPolicyEnabled,
        registry: new ToolRegistry(allTools, { plugins: this.toolExecutionPlugins }),
        emit: async (event) => this.appendRunEvent(input.run.id, event),
        visibleDirectories,
        sources,
        ...(input.run.conversationId === undefined
          ? {}
          : { conversationHistory: await this.conversationHistory(input.run.conversationId) }),
        onStepChanged: (stepId) => {
          runningStepId = stepId;
          input.setActionStep?.(stepId);
        },
      });
      const completion = await this.finishPlanAfterInputs(input.actorUserId, input.run.id, completed, event => this.appendRunEvent(input.run.id, event));
      if (completion.nextRound) return;
      const { output, reasonCode } = completion;
      await this.appendRunEvent(input.run.id, {
        type: "terminal.delivery_committed",
        data: { runId: input.run.id, planId: completed.id, output, reasonCode, recovered: true },
      });
      await this.appendRunEvent(input.run.id, { type: "run.completed", data: { runId: input.run.id, planId: completed.id, output, recovered: true } });
    } catch (error) {
      const appError = error instanceof AppError
        ? error
        : new AppError("INTERNAL_ERROR", "Recovery execution failed", 500);
      if (await this.repairFailedExecution({
        actorUserId: input.actorUserId, runId: input.run.id, planId: revised.id, stepId: runningStepId, error: appError,
      })) return;
      if (await this.pauseToolResultHandoffRecovery({ runId: input.run.id, planId: revised.id, stepId: runningStepId, error: appError })) return;
      if (await this.pauseSafeModelStreamRecovery({ runId: input.run.id, planId: revised.id, stepId: runningStepId, error: appError })) return;
      throw appError;
    }
  }

  /** All execution entrypoints route an assessed failure through the same canonical Gap. */
  private async repairFailedExecution(input: {
    actorUserId: string;
    runId: string;
    planId?: string;
    stepId?: string;
    error: unknown;
    completedRecoveryActionId?: string;
  }): Promise<boolean> {
    const error = input.error;
    if (error instanceof AppError && error.details?.assessmentIncomplete === true) return true;
    if (!(error instanceof AppError) || error.code !== "STEP_NOT_COMPLETED"
      || input.planId === undefined || input.stepId === undefined) return false;
    let failedBoundary = failedBoundaryFromErrorDetails(error.details);
    if (failedBoundary === undefined || failedBoundary.stepId !== input.stepId) return false;
    if (asRecord(error.details)?.origin === "execution_diagnostic") {
      const diagnosticBoundary = failedBoundary;
      await this.database.transaction(async () => {
        const state = await this.canonicalStates.get(input.runId);
        await this.canonicalStates.commit({ expectedRevision: state.revision,
          state: recordCanonicalExecutionDiagnostic(state, diagnosticBoundary), reason: "execution_stalled" });
      });
      await this.appendRunEvent(input.runId, { type: "execution.diagnostic_recorded", data: {
        stepId: input.stepId, planId: input.planId, failedBoundary,
        reviewSnapshot: error.details?.reviewSnapshot, reason: error.details?.reason,
      } });
      const updated = await this.canonicalStates.get(input.runId);
      failedBoundary = failedBoundaryFromCanonicalGap(updated.gaps.find(gap => gap.status === "open" && gap.stepId === input.stepId)!);
    }
    await this.plans.failStep(input.planId, input.stepId, error.message);
    if (input.completedRecoveryActionId !== undefined) {
      await this.actions.resolveRecoveryReview(input.completedRecoveryActionId);
    }
    await this.applyAssessmentRepair({
      actorUserId: input.actorUserId,
      run: await this.get(input.actorUserId, input.runId),
      currentPlan: await this.plans.get(input.planId),
      stepId: input.stepId,
      failedBoundary,
      feedback: stringField(error.details, "feedback"),
      localRepairExhausted: asRecord(error.details)?.repairExhausted === true,
      ...(error instanceof CompletionFailure ? { failureReport: () => error.report() } : {}),
    });
    return true;
  }

  /**
   * A model turn has no external effect of its own, but a stream can fail
   * after publishing transient text to the sink.  Preserve that boundary as
   * a Recovery Action instead of terminalizing the Run or replaying the turn
   * implicitly.  Tool Actions created after the model turn make the boundary
   * unsafe because a provider may have signalled an early tool completion.
   */
  private async pauseToolResultHandoffRecovery(input: {
    runId: string; planId?: string; stepId?: string; error: AppError;
  }): Promise<boolean> {
    if (input.error.details?.reason !== 'tool_result_handoff_failed' || !input.planId || !input.stepId) return false;
    const ref = parseRuntimeResultRef(input.error.details.resultRef);
    const run = await this.runs.get(input.runId);
    if (!ref || !run || run.status !== 'running') return false;
    const saved = await this.results.readAuthorized({ resultId: ref.resultId, runId: input.runId, planId: input.planId,
      stepId: input.stepId, actorUserId: run.owner_user_id });
    if (!saved || saved.producer.toolCallId !== input.error.details.toolCallId) return false;
    await this.restoreToolResultHandoffs(run.owner_user_id, input.runId, input.planId, input.stepId);
    const transcript = reconstructRecoveryTranscript({ userInput: run.input, stepId: input.stepId,
      events: await this.resolveToolArgumentReferences(await this.runtimeEvents(input.runId)) });
    if (!transcript.toolEvidence.some(e => e.resultRef?.resultId === ref.resultId)) return false;
    const recovery = await this.actions.requireRecoveryReview({ runId: input.runId, planId: input.planId, stepId: input.stepId,
      reason: 'tool_result_handoff_failed', replayPolicy: transcript.facts.unfinishedToolCalls.length ? 'unsafe' : 'safe',
      metadata: { resultRef: ref, sourceActionId: saved.producer.actionId, executionAlreadyCommitted: true } });
    await this.appendRunEvent(input.runId, { type: 'run.recovery_required', data: { runId: input.runId, planId: input.planId,
      stepId: input.stepId, actionId: recovery.id, reason: 'tool_result_handoff_failed', resultRef: ref,
      sourceActionId: saved.producer.actionId, message: '工具结果已保存，交接记录已恢复；继续时使用原结果。' } });
    return true;
  }

  private async pauseSafeModelStreamRecovery(input: {
    readonly runId: string;
    readonly planId?: string;
    readonly stepId?: string;
    readonly error: AppError;
  }): Promise<boolean> {
    if (input.error.code !== "MODEL_ERROR" || input.planId === undefined || input.stepId === undefined) return false;
    const details = asRecord(input.error.details);
    const receipt = asRecord(details?.streamReceipt);
    if (
      details?.streamFailureStage !== "read"
      || receipt?.sinkEmissionObserved !== true
      || !Array.isArray(receipt.anomalyReasons)
      || !receipt.anomalyReasons.includes("stream_consumption_failed")
    ) return false;
    const actions = await this.actions.list(input.runId);
    const failedModelAction = [...actions].reverse().find((action) =>
      action.kind === "model_turn"
      && action.state === "failed"
      && action.replayPolicy === "safe"
      && action.effectState === "unknown"
      && action.planId === input.planId
      && action.stepId === input.stepId
    );
    if (failedModelAction === undefined) return false;
    const actionCreatedSeq = new Map(
      (await this.runtimeEvents(input.runId))
        .filter((event) => event.type === "action.created")
        .flatMap((event) => {
          const actionId = stringField(event.data, "actionId");
          return actionId === undefined ? [] : [[actionId, event.seq] as const];
        }),
    );
    const failedModelSeq = actionCreatedSeq.get(failedModelAction.id);
    if (failedModelSeq === undefined) return false;
    if (actions.some((action) => action.kind === "tool_call" && (actionCreatedSeq.get(action.id) ?? Number.MAX_SAFE_INTEGER) > failedModelSeq)) return false;

    const receiptSummary = streamReceiptRecoverySummary(receipt);
    const streamFailureStage = typeof details.streamFailureStage === "string" ? details.streamFailureStage : undefined;
    const causeCode = typeof details.causeCode === "string" ? details.causeCode : undefined;
    const recovery = await this.actions.requireRecoveryReview({
      runId: input.runId,
      planId: input.planId,
      stepId: input.stepId,
      reason: "model_stream_interrupted",
      replayPolicy: "safe",
      metadata: {
        failedActionId: failedModelAction.id,
        errorCode: input.error.code,
        ...(streamFailureStage === undefined ? {} : { streamFailureStage }),
        ...(causeCode === undefined ? {} : { causeCode }),
        ...(receiptSummary === undefined ? {} : { streamReceipt: receiptSummary }),
      },
    });
    await this.appendRunEvent(input.runId, {
      type: "run.recovery_required",
      data: {
        runId: input.runId,
        planId: input.planId,
        stepId: input.stepId,
        actionId: recovery.id,
        failedActionId: failedModelAction.id,
        reason: "model_stream_interrupted",
        code: input.error.code,
        ...(streamFailureStage === undefined ? {} : { streamFailureStage }),
        ...(causeCode === undefined ? {} : { causeCode }),
        message: "模型流在产生部分输出后中断，已暂停当前 Run，等待恢复决策。",
        ...(receiptSummary === undefined ? {} : { streamReceipt: receiptSummary }),
      },
    });
    return true;
  }

  private async latestFailureReportContext(runId: string) {
    const state = await this.canonicalStates.get(runId);
    const plan = await this.plans.getByRun(runId);
    const events = await this.runtimeEvents(runId);
    const stepIds = [...new Set(events.flatMap((event) => event.type === "plan.step.started"
      && typeof event.data.stepId === "string" ? [event.data.stepId] : []))];
    const transcripts = stepIds.map((stepId) => reconstructRecoveryTranscript({
      userInput: state.intent.userInput, stepId, events,
    }));
    const failureTypes = new Set(["candidate.rejected", "recovery.proposal_rejected", "recovery.decision_rejected", "recovery.continuation_failed", "tool.failed", "model.request.failed"]);
    const lastRejection = events.findLast(event => failureTypes.has(event.type));
    const gaps = state.gaps.filter((gap) => gap.status === "open");
    const currentUserMessage: ModelMessage = { role: "user", content: state.intent.userInput };
    const stage = assembleStageContext({ scope: { runId, phase: "failure_report", canonicalRevision: state.revision,
      planId: plan.id, planVersion: plan.version, throughSeq: events.at(-1)?.seq ?? 0 }, required: [
      { key: "userText", sourceId: "failure-report:user-input", role: "goal", carrier: "native", value: state.intent.userInput },
      { key: "canonicalState", sourceId: "failure-report:formal-state", role: "facts", value: state },
      { key: "plan", sourceId: "failure-report:accepted-step-outcomes", role: "evidence", value: { id: plan.id, version: plan.version, steps: plan.steps.map((step) => ({
            id: step.id, objective: step.objective, status: step.status,
            ...(step.retiredAt === undefined ? {} : { retiredAt: step.retiredAt }),
            ...(step.status !== "completed" ? {} : { acceptedOutput: step.output, result: step.evidence?.publishedResult?.ref }),
          })) } },
      { key: "lastFailureBoundary", sourceId: "failure-report:latest-failure", role: "unresolved", value: lastRejection === undefined ? undefined : { seq: lastRejection.seq, type: lastRejection.type,
            code: lastRejection.data.code, actionId: lastRejection.data.actionId, message: lastRejection.data.message ?? lastRejection.data.feedback }, optional: true },
    ], historicalKeys: ["observedFailures"], supporting: {
      schema: "agentloop.failureReportContext/v1", throughSeq: events.at(-1)?.seq ?? 0,
      observedFailures: events.filter(event => event.type === "recovery.proposal_rejected" || event.type === "recovery.decision_rejected"
            || event.type === "recovery.continuation_failed"
            || event.type === "tool.failed" || event.type === "model.request.failed")
            .map(event => ({ seq: event.seq, type: event.type, code: event.data.code, message: event.data.message })),
      instruction: "This is the latest durable Run evidence across all execution and recovery steps. Report current observed results and accepted checks even when later delivery or recovery failed. A prior failed draft or missing receipt is not proof that a later operation did not occur.",
    } });
    bindNativeContextSources(currentUserMessage, stage.nativeSources);
    return {
      runtimeContext: {
        phase: "execution" as const,
        ...renderPromptBlocks([{ key: "runtime.base", content: JSON.stringify(encodeSelectedContext(stage.view, stage.primaryKeys).view),
          contextNeeds: stage.needs, contextSources: stage.sources }]),
      },
      messages: [currentUserMessage, ...transcripts.flatMap((transcript) => transcript.messages.slice(1))],
      feedback: typeof lastRejection?.data.feedback === "string" ? lastRejection.data.feedback : typeof lastRejection?.data.message === "string" ? lastRejection.data.message : "Execution stopped before final delivery.",
      missingEvidenceKinds: [...new Set(gaps.flatMap((gap) => gap.missingEvidenceKinds))],
    };
  }

  private async applyAssessmentRepair(input: {
    actorUserId: string;
    run: RunRecord;
    currentPlan: ExecutionPlan;
    stepId: string;
    failedBoundary: FailedBoundary;
    feedback?: string;
    localRepairExhausted?: boolean;
    failureReport?: () => Promise<string>;
  }): Promise<void> {
    const canonicalState = await this.canonicalStates.get(input.run.id);
    const canonicalGap = canonicalGapForRepair(canonicalState, input.stepId, input.failedBoundary);
    const failedBoundary = failedBoundaryFromCanonicalGap(canonicalGap);
    const action = await this.actions.requireAutomaticRepair({
      runId: input.run.id,
      planId: input.currentPlan.id,
      stepId: input.stepId,
      metadata: {
        canonicalGapId: canonicalGap.id,
        localRepairExhausted: input.localRepairExhausted === true,
        gapBudget: { used: canonicalGapRepairAttempts(canonicalGap), limit: MAX_AUTOMATIC_REPAIRS_PER_GAP },
        ...(input.feedback === undefined ? {} : { feedback: input.feedback }),
      },
    });
    await this.appendRunEvent(input.run.id, {
      type: "run.repairing",
      data: {
        runId: input.run.id,
        planId: input.currentPlan.id,
        stepId: input.stepId,
        actionId: action.id,
        failedBoundary,
      },
    });
    const actionScope = { planId: action.planId, stepId: action.stepId };
    const model = new ActionTrackedModel(
      this.modelFactory(this.retryReporter(input.run.id), input.run.modelKey),
      this.actions,
      input.run.id,
      () => actionScope,
      canonicalState.intent.runtimeClock ?? createRuntimeClock(input.run.createdAt, this.timeZone),
      canonicalState.intent.turnResolution?.temporalScope,
      canonicalState.intent.turnResolution?.recurringTime,
    );
    let decision: RecoveryDecisionRecord | undefined;
    try {
      const events = await this.events(input.actorUserId, input.run.id);
      const recoveryResults = await this.results.listPlanResults({ runId: input.run.id, planId: input.currentPlan.id, actorUserId: input.actorUserId });
      const direct = failedBoundaryRecoveryDecision(action, input.currentPlan, failedBoundary,
        observedReceiptShapes(events, failedBoundary.reusableEvidenceRefs), recoveryResults, canonicalState);
      const guardedDirect = direct;
      const narrowsDeliveryScope = direct?.decision === "revise_plan"
        && (input.currentPlan.steps.find(step => step.id === failedBoundary.stepId)?.executionBinding.targetIds ?? [])
          .some(id => acceptedCanonicalDelivery(canonicalState.targets[id]!) !== undefined);
      const initialProposal = canonicalGapRepairAttempts(canonicalGap) >= MAX_AUTOMATIC_REPAIRS_PER_GAP
        ? {
          actionId: action.id,
          expectedActionRevision: action.revision,
          decision: "fail" as const,
          rationale: "The same canonical GoalGap exhausted its automatic repair budget; replacing a Step cannot restart that budget.",
          evidenceRefs: canonicalGap.evidenceRefs,
        }
        : (guardedDirect?.decision === "ask_user" ? guardedDirect
          : input.localRepairExhausted && failedBoundary.suggestedRepairShape === "repair_leaf" && !narrowsDeliveryScope ? undefined : guardedDirect);
      const coordinated = await this.coordinateRecoveryDecision({
        actorUserId: input.actorUserId, run: input.run, action, currentPlan: input.currentPlan, model,
        failedBoundary, canonicalGap, initialProposal,
      });
      decision = coordinated.decision;
      if (decision.decision === "resume_step") {
        throw new AppError("PLANNING_ERROR", "An assessed result requires a revised continuation; resume_step is reserved for interrupted execution", 422);
      }
      if (decision.decision === "revise_plan") {
        await this.applyPlanRevisionRecovery({
          actorUserId: input.actorUserId,
          run: input.run,
          action,
          decision,
          currentPlan: input.currentPlan,
          prepared: coordinated.prepared!,
          model,
          setActionStep: (stepId) => { actionScope.stepId = stepId; },
        });
        return;
      }
      if (decision.decision === "ask_user") {
        await this.recovery.admit(decision.id, { kind: "waiting_user", question: decision.question });
        await this.persistRecoveryHumanLoopPause({
          runId: input.run.id,
          planId: input.currentPlan.id,
          stepId: input.stepId,
          actionId: action.id,
          question: decision.question,
          rationale: decision.rationale,
          evidenceRefs: decision.evidenceRefs,
        });
        return;
      }
      await this.recovery.admit(decision.id);
      await this.actions.resolveRecoveryReview(action.id);
      const output = await input.failureReport?.();
      if ((await this.runs.get(input.run.id))?.status !== "running") return;
      await this.terminal.commitStopped({
        runId: input.run.id,
        planId: input.currentPlan.id,
        status: "failed",
        reasonCode: "STEP_NOT_COMPLETED",
        output,
      });
      await this.appendRunEvent(input.run.id, {
        type: "run.failed",
        data: {
          runId: input.run.id,
          planId: input.currentPlan.id,
          stepId: input.stepId,
          code: "STEP_NOT_COMPLETED",
          message: "Assessment repair could not produce an admissible continuation.",
          ...(output === undefined ? {} : { output }),
        },
      });
    } catch (error) {
      if (decision !== undefined) await this.rejectRecoveryDecision(decision.id, error);
      const run = await this.get(input.actorUserId, input.run.id);
      if (run.status === "running") {
        const code = error instanceof AppError ? error.code : "ASSESSMENT_REPAIR_FAILED";
        // Persist the observed terminal cause before building the evidence-only
        // report. Parser failures need this too: no decision was submitted yet.
        await this.appendRunEvent(input.run.id, {
          type: "recovery.continuation_failed",
          data: { actionId: action.id, ...(decision === undefined ? {} : { decisionId: decision.id }),
            code, message: error instanceof Error ? error.message : "Assessment repair failed" },
        });
        // The execution loop defers this one final, evidence-only report while
        // Recovery remains possible. If Recovery becomes terminal, publish it
        // rather than discarding the recorded progress.
        const output = error instanceof CompletionFailure
          ? await error.report()
          : await input.failureReport?.();
        if ((await this.runs.get(input.run.id))?.status !== "running") return;
        await this.terminal.commitStopped({
          runId: input.run.id,
          planId: input.currentPlan.id,
          status: "failed",
          reasonCode: code,
          output,
        });
        await this.appendRunEvent(input.run.id, {
          type: "run.failed",
          data: {
            runId: input.run.id,
            planId: input.currentPlan.id,
            stepId: input.stepId,
            code,
            message: error instanceof Error ? error.message : "Assessment repair failed",
            ...(output === undefined ? {} : { output }),
          },
        });
      }
    }
  }

  /**
   * A Plan revision changes future scheduling; it never removes an Action or
   * changes its recorded effect state.  An unknown effect therefore remains a
   * durable caveat, rather than becoming an approval question for the user.
   * The Recovery Planner and the independent Plan assessor receive that
   * history and must avoid treating it as successful or replaying it.
   */
  private async guardRecoveryPlanRetirement(input: {
    runId: string;
    action: RuntimeActionRecord;
    plan: ExecutionPlan | undefined;
    proposal: RecoveryDecisionProposal;
    userResponses?: readonly RecoveryUserResponse[];
  }): Promise<RecoveryDecisionProposal> {
    if (input.proposal.decision !== "revise_plan" || input.plan === undefined || input.proposal.planRevision === undefined) return input.proposal;
    const proposedStepIds = new Set([
      ...(input.proposal.planRevision.retainedStepIds ?? []),
      ...(input.proposal.planRevision.replan === true
        ? input.plan.steps.filter(step => step.retiredAt === undefined && step.status === "completed").map(step => step.id) : []),
      ...input.proposal.planRevision.steps.map((step) => step.id),
    ]);
    const retiredStepIds = input.plan.steps
      .filter((step) => step.retiredAt === undefined && !proposedStepIds.has(step.id))
      .map((step) => step.id);
    if (retiredStepIds.length === 0) return input.proposal;
    const retired = new Set(retiredStepIds);
    const blockers = (await this.actions.list(input.runId)).filter((candidate) =>
      candidate.planId === input.plan!.id
      && candidate.stepId !== undefined
      && retired.has(candidate.stepId)
      && candidate.kind !== "recovery_review"
      && candidate.replayPolicy === "unsafe"
      && this.unsafeActionNeedsEffectConfirmation(candidate),
    );
    if (blockers.length > 0) {
      await this.appendRunEvent(input.runId, {
        type: "recovery.unresolved_retired_effects",
        data: {
          actionId: input.action.id,
          retiredStepIds,
          actions: blockers.map((blocker) => ({
            actionId: blocker.id,
            kind: blocker.kind,
            ...(typeof blocker.metadata.toolName === "string" ? { toolName: blocker.metadata.toolName } : {}),
            effectState: blocker.effectState,
          })),
        },
      });
    }
    return input.proposal;
  }

  private unsafeActionNeedsEffectConfirmation(action: RuntimeActionRecord): boolean {
    return action.effectState !== "not_started" && action.effectState !== "applied";
  }

  private async unresolvedUnsafeEffects(
    runId: string,
    planId: string | undefined,
    stepId?: string,
    stepIds?: readonly string[],
  ): Promise<Array<{ actionId: string; stepId?: string; kind: string; toolName?: string; effectState: "unknown" }>> {
    const selectedStepIds = stepIds === undefined ? undefined : new Set(stepIds);
    return (await this.actions.list(runId)).flatMap((candidate) => {
      if (
        (planId !== undefined && candidate.planId !== planId)
        || (stepId !== undefined && candidate.stepId !== stepId)
        || (selectedStepIds !== undefined && (candidate.stepId === undefined || !selectedStepIds.has(candidate.stepId)))
        || candidate.kind === "recovery_review"
        || candidate.replayPolicy !== "unsafe"
        || candidate.effectState !== "unknown"
      ) return [];
      return [{
        actionId: candidate.id,
        ...(candidate.stepId === undefined ? {} : { stepId: candidate.stepId }),
        kind: candidate.kind,
        ...(typeof candidate.metadata.toolName === "string" ? { toolName: candidate.metadata.toolName } : {}),
        effectState: "unknown" as const,
      }];
    });
  }

  private async rejectRecoveryDecision(decisionId: string, error: unknown): Promise<void> {
    const code = error instanceof AppError ? error.code : "INTERNAL_ERROR";
    const message = error instanceof Error ? error.message : "Recovery decision admission failed";
    try {
      await this.recovery.reject(decisionId, code, message);
    } catch (rejectionError) {
      if (!(rejectionError instanceof AppError) || rejectionError.code !== "CONFLICT") throw rejectionError;
    }
  }

  private retryReporter(runId: string): ModelRetryReporter {
    return (info) =>
      this.appendRunEvent(runId, {
        type: "model.retry",
        data: {
          attempt: info.attempt,
          maxAttempts: info.maxAttempts,
          ...(info.status === undefined ? {} : { status: info.status }),
          ...(info.providerRequestId === undefined ? {} : { providerRequestId: info.providerRequestId }),
          ...(info.providerGatewayRequestId === undefined ? {} : { providerGatewayRequestId: info.providerGatewayRequestId }),
          ...(info.providerResponseId === undefined ? {} : { providerResponseId: info.providerResponseId }),
          ...(info.providerErrorBody === undefined ? {} : { providerErrorBody: info.providerErrorBody }),
          delayMs: info.delayMs,
          ...(info.request === undefined ? {} : { request: info.request }),
        },
      });
  }

  private async appendRunEvent(runId: string, event: RuntimeEvent): Promise<void> {
    const append = async () => await withRuntimePerformanceContext({
      runId,
      ...(typeof event.data.stepId === "string" ? { stepId: event.data.stepId } : {}),
      ...(typeof event.data.actionId === "string" ? { actionId: event.data.actionId } : {}),
      ...(typeof event.data.requestId === "string" ? { requestId: event.data.requestId } : {}),
      ...(typeof event.data.toolCallId === "string" ? { toolCallId: event.data.toolCallId } : {}),
    }, async () => {
      const createdAt = Date.now();
      const data = await runtimePerformanceSpan("event.project", { category: "event_persistence", eventType: event.type },
        async () => this.projectRunEventDataForStorage(event));
      const projectedEvent: RuntimeEvent = { type: event.type, data };
      if (this.eventBatchQueue && BATCHED_OBSERVATION_EVENTS.has(event.type)) {
        await this.eventBatchQueue.enqueue(runId, { type: event.type, data, createdAt });
        this.publishProgress(runId, { type: event.type, data, createdAt });
        return;
      }
      // Preserve ledger order and fail before a semantic transition if a
      // background batch failed. Critical writes never become fire-and-forget.
      if (!this.eventJournal) await this.flushRunEvents(runId);
      const seq = await runtimePerformanceSpan("event.persist_through_commit", {
        category: "event_persistence", eventType: event.type,
        semantics: "includes_outer_transaction_completion_and_commit",
      }, async () => {
        const persist = async () => {
        if (event.type === "planning.started" && typeof data.maxPlanningTurns === "number") {
          await this.planningBudgets.initialize(runId, data.maxPlanningTurns, createdAt);
        }
        if (event.type === "planning.turn.started" && data.deterministic !== true) {
          await this.planningBudgets.consume(runId, createdAt);
        }
        if (event.type === "conversation.turn.resolution_started" && typeof data.maxAttempts === "number") {
          await this.planningBudgets.initialize(runId, data.maxAttempts, createdAt, "intent");
        }
        if (event.type === "conversation.turn.attempt_started") {
          await this.planningBudgets.consume(runId, createdAt, "intent");
        }
        return await this.runs.appendEvent(runId, { type: event.type, data, createdAt });
        };
        const budgetEvent = ["planning.started", "planning.turn.started", "conversation.turn.resolution_started", "conversation.turn.attempt_started"].includes(event.type);
        // Event repositories own their append transaction (including native
        // sequence-conflict reconciliation). An unconditional outer transaction
        // hides that boundary from the backend and makes concurrent stream
        // observations fail as unretryable domain transitions. Only budget
        // events need the additional atomic budget+event domain boundary.
        return budgetEvent ? await this.database.transaction(persist) : await persist();
      });
      if (this.eventJournal) return; // Published after Redis confirmation and state transaction commit.
      await runtimePerformanceSpan("event.publish", { category: "event_callback", eventType: event.type, seq }, async () => {
        this.eventHub.publish(runId, publicRunEvent({ seq, type: event.type, data, createdAt }));
      });
      await runtimePerformanceSpan("event.log", { category: "event_callback", eventType: event.type, seq }, async () => {
        this.logRunEvent(runId, seq, projectedEvent, createdAt);
      });
    });
    return this.performanceDiagnostics === undefined ? await append() : await this.performanceDiagnostics.runWithContext({ runId }, append);
  }

  private projectRunEventDataForStorage(event: RuntimeEvent): Readonly<Record<string, unknown>> {
    if (event.type === "context.compaction.model.requested" || event.type === "context.compaction.model.completed") {
      return new ContextCompactionStore(this.workspaceRoot).project(event);
    }
    if (event.type === "assistant.tool_call.committed" || event.type === "tool.planned") {
      const toolCallId = typeof event.data.toolCallId === "string" ? event.data.toolCallId : undefined;
      if (!("arguments" in event.data)) return event.data;
      const projection = this.projectToolArguments(event.data.arguments);
      if (projection.argumentsRef === undefined) return event.data;
      return {
        ...event.data,
        toolCallId,
        arguments: projection.arguments,
        argumentsRef: projection.argumentsRef,
      };
    }
    if (event.type === "assistant.committed" || event.type === "assistant.streaming") {
      if (!Array.isArray(event.data.toolCalls)) return event.data;
      let changed = false;
      const toolCalls = event.data.toolCalls.map((item) => {
        const call = asRecord(item);
        if (call === undefined || !("arguments" in call)) return item;
        const projection = this.projectToolArguments(call.arguments);
        if (projection.argumentsRef === undefined) return item;
        changed = true;
        return {
          ...call,
          arguments: projection.arguments,
          argumentsRef: projection.argumentsRef,
        };
      });
      return changed ? { ...event.data, toolCalls } : event.data;
    }
    return event.data;
  }

  private projectToolArguments(argumentsValue: unknown): {
    readonly arguments: unknown;
    readonly argumentsRef?: import("./tool-arguments-reference-store.ts").ToolArgumentsReference;
  } {
    return new ToolArgumentsReferenceStore(this.workspaceRoot).project(argumentsValue);
  }

  private async resolveToolArgumentReferences(events: readonly StoredRunEvent[]): Promise<StoredRunEvent[]> {
    const resolved: StoredRunEvent[] = [];
    const store = new ToolArgumentsReferenceStore(this.workspaceRoot);
    for (const event of events) {
      const data = await store.resolveEventData(event.data);
      resolved.push(data === event.data ? event : { ...event, data });
    }
    return resolved;
  }

  private logRunEvent(runId: string, seq: number, event: RuntimeEvent, createdAt: number): void {
    if (this.runEventLogSink === undefined || !shouldLogRunEvent(event.type)) return;
    try {
      this.runEventLogSink(formatRunEventLogLine(runId, seq, event, createdAt));
    } catch (error) {
      if (process.env.AGENTLOOP_DEBUG_ERRORS === "1") console.error(error);
    }
  }
}

function stepTurnLimit(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_STEPS;
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_SUPPORTED_STEP_TURNS) {
    throw new TypeError(`maxSteps must be a positive safe integer no greater than ${MAX_SUPPORTED_STEP_TURNS}`);
  }
  return value;
}

function roundLimit(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_ROUNDS;
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_SUPPORTED_ROUNDS) {
    throw new TypeError(`maxRounds must be a positive safe integer no greater than ${MAX_SUPPORTED_ROUNDS}`);
  }
  return value;
}

const TERMINAL_EVENT_TYPES = new Set([
  "run.started",
  "run.cancellation_requested",
  "run.completed",
  "run.recovery_required",
  "run.failed",
  "run.cancelled",
  "planning.started",
  "planning.extension.decision",
  "planning.skills.selected",
  "planning.turn.started",
  "planning.turn.completed",
  "context.assembled",
  "context.compaction.started",
  "context.compaction.skipped",
  "context.compaction.failed",
  "context.compaction.rejected",
  "context.compaction.summary.rejected",
  "context.compacted",
  "context.tool_outputs_pruned",
  "source_fact.observed",
  "prompt_augmentation.activated",
  "skill.activation.expired",
  "plan.proposed",
  "plan.admitted",
  "plan.step.started",
  "plan.step.completed",
  "plan.step.failed",
  "loop.started",
  "loop.convergence_requested",
  "loop.artifact_acceptance_stopped",
  "runtime.artifact_acceptance.reused",
  "loop.convergence_reopened",
  "loop.limit_exceeded",
  "loop.no_progress",
  "step.started",
  "step.completed",
  "model.request.started",
  "model.stream.first_event",
  "model.stream.awaiting_completion",
  "model.request.completed",
  "model.request.failed",
  "assistant.committed",
  "assistant.tool_call.committed",
  "tool.planned",
  "tool.effect_pending",
  "tool.dispatched",
  "tool.result_committed",
  "tool.completed",
  "tool.failed",
  "tool.rejected",
  "candidate.approved",
  "candidate.rejected",
  "candidate.presentation_warning",
  "candidate.evidence_boundary_accepted",
  "candidate.validation_deferred",
  "assessment.turn.completed",
  "assessment.failed_boundary",
  "terminal.delivery_committed",
  "skill.activation.available",
  "skill.activated",
  "skill.compliance.assessed",
  "recovery.resume_started",
  "recovery.resume_interrupted",
  "human_loop.resume_failed",
  "model.retry",
  "action.failed",
]);

function shouldLogRunEvent(type: string): boolean {
  return TERMINAL_EVENT_TYPES.has(type);
}

/**
 * Remove Runtime-only provider continuation state from every client-facing
 * event path (history, SSE, Host relay).  The raw stored event remains
 * available to recovery-transcript.ts, which is the only consumer that needs
 * DeepSeek's opaque `reasoning_content` for the next provider turn.
 */
function formatRunEventLogLine(runId: string, seq: number, event: RuntimeEvent, createdAt: number): string {
  const data = event.data;
  const details = [
    `run=${shortId(runId)}`,
    `seq=${seq}`,
    `event=${event.type}`,
    ...terminalEventDetails(event.type, data),
  ];
  return `[agentloop] ${new Date(createdAt).toISOString()} ${details.join(" ")}`;
}

function terminalEventDetails(type: string, data: Readonly<Record<string, unknown>>): string[] {
  const details: string[] = [];
  addString(details, "phase", data.phase);
  addString(details, "stepId", data.stepId);
  addNumber(details, "step", data.step);
  addNumber(details, "turn", data.turn);
  addString(details, "tool", data.toolName);
  addString(details, "tool", data.name);
  addString(details, "finish", data.finishReason);
  addString(details, "code", data.code);
  addString(details, "invocation", data.invocationStatus);
  addString(details, "operation", data.operationStatus);
  addNumber(details, "exitCode", data.exitCode);
  addBoolean(details, "isError", data.isError);
  addString(details, "assessmentProfile", data.assessmentProfile);
  addString(details, "assessmentMethod", data.assessmentMethod);
  addString(details, "approvalPolicy", data.approvalPolicy);
  addBoolean(details, "skillQaPerformed", data.skillQaPerformed);
  addBoolean(details, "approved", data.approved);
  addString(details, "actionId", data.actionId);
  addString(details, "requestId", data.requestId);
  for (const key of ["providerRequestId", "providerGatewayRequestId", "providerResponseId"]) {
    const id = asString(data[key]);
    if (id !== undefined && id.trim().length > 0) details.push(`${key}=${JSON.stringify(id)}`);
  }
  addString(details, "reason", data.reason);
  addNumber(details, "attempt", data.attempt);
  addNumber(details, "maxAttempts", data.maxAttempts);
  addNumber(details, "status", data.status);
  addNumber(details, "delayMs", data.delayMs);

  if (type === "planning.started") {
    addNumber(details, "availableSkills", data.availableSkillCount);
    addNumber(details, "availableTools", data.availableToolCount);
  }
  if (type === "planning.extension.decision") {
    addString(details, "extension", data.extensionName);
    addString(details, "kind", data.kind);
    addString(details, "contextKind", data.contextKind);
    addString(details, "templateId", data.templateId);
    addNumber(details, "score", data.score);
    addNumber(details, "steps", data.stepCount);
  }
  if (type === "planning.skills.selected") {
    addNumber(details, "skills", data.selectedCount);
    if (Array.isArray(data.skills)) {
      const names = data.skills
        .map((item) => asRecord(item))
        .map((item) => asString(item?.name))
        .filter((value): value is string => value !== undefined && value.trim().length > 0);
      if (names.length > 0) details.push(`selected=${JSON.stringify(truncateForTerminal(names.join(","), 120))}`);
    }
  }
  if (type === "planning.turn.started") {
    addNumber(details, "loadedSkills", data.loadedSkillCount);
    addNumber(details, "pendingSkills", data.pendingSkillCount);
    addBoolean(details, "directive", data.hasRuntimeDirective);
    addNumber(details, "tools", data.toolCount);
    addNumber(details, "messages", data.messageCount);
  }
  if (type === "planning.turn.completed") {
    addNumber(details, "loadSkillCalls", data.loadSkillCallCount);
    addNumber(details, "submitPlanCalls", data.submitPlanCallCount);
    addNumber(details, "submitOutcomePlanCalls", data.submitOutcomePlanCallCount);
    addNumber(details, "loadedSkills", data.loadedSkillCount);
    addNumber(details, "contentChars", data.contentLength);
  }
  if (type === "context.assembled") {
    addNumber(details, "epoch", data.contextEpoch);
    addNumber(details, "estimatedInputTokens", data.estimatedInputTokens);
    addNumber(details, "usableInputTokens", data.usableInputTokens);
    addNumber(details, "prunedTools", data.prunedToolResultCount);
    addBoolean(details, "summary", data.hasSummary);
  }
  if (type === "source_fact.observed") {
    if (Array.isArray(data.sourceKinds)) details.push(`sourceKinds=${JSON.stringify(data.sourceKinds)}`);
    if (Array.isArray(data.inputFamilies)) details.push(`inputFamilies=${JSON.stringify(data.inputFamilies)}`);
  }
  if (type === "prompt_augmentation.activated") {
    if (Array.isArray(data.augmentationIds)) details.push(`augmentations=${JSON.stringify(data.augmentationIds)}`);
    addNumber(details, "contextRevision", data.contextRevision);
  }
  if (type === "context.tool_outputs_pruned") {
    addNumber(details, "epoch", data.contextEpoch);
    addNumber(details, "before", data.estimatedTokensBefore);
    addNumber(details, "after", data.estimatedTokensAfter);
    addNumber(details, "prunedTools", Array.isArray(data.toolResults) ? data.toolResults.length : undefined);
  }
  if (type === "context.compaction.started") {
    addNumber(details, "epoch", data.contextEpoch);
    addNumber(details, "before", data.estimatedTokensBefore);
    addNumber(details, "from", data.summarizeFromMessageIndex);
    addNumber(details, "to", data.summarizeToMessageIndexExclusive);
    addNumber(details, "summaryTarget", data.summaryTargetTokens);
    addNumber(details, "summaryMax", data.summaryMaxTokens);
  }
  if (type === "context.compaction.skipped") {
    addNumber(details, "epoch", data.contextEpoch);
    addNumber(details, "estimatedInputTokens", data.estimatedInputTokens);
    addNumber(details, "usableInputTokens", data.usableInputTokens);
    addString(details, "reason", data.reason);
    addString(details, "code", data.code);
    addString(details, "error", data.error);
  }
  if (type === "context.compaction.failed" || type === "context.compaction.rejected" || type === "context.compaction.summary.rejected") {
    addNumber(details, "epoch", data.contextEpoch);
    addNumber(details, "attempt", data.compactionAttempt);
    addString(details, "requestId", data.requestId);
    addString(details, "reason", data.reason);
    addString(details, "code", data.code);
    addString(details, "message", data.message);
    addNumber(details, "after", data.estimatedTokensAfter);
  }
  if (type === "context.compacted") {
    addNumber(details, "epoch", data.contextEpoch);
    addNumber(details, "before", data.estimatedTokensBefore);
    addNumber(details, "after", data.estimatedTokensAfter);
    addString(details, "sha256", data.summarySha256);
    addNumber(details, "summaryTokens", data.estimatedSummaryTokens);
    addString(details, "summaryAdmission", data.summaryAdmission);
    addNumber(details, "pruned", Array.isArray(data.compactedToolCallIds) ? data.compactedToolCallIds.length : undefined);
  }
  if (type === "skill.activation.expired") {
    addString(details, "skill", data.name);
    addString(details, "reason", data.reason);
    addNumber(details, "epoch", data.contextEpoch);
  }
  if (type === "plan.admitted" || type === "plan.proposed") {
    const steps = Array.isArray(data.steps) ? data.steps.length : asNumber(data.stepCount);
    if (steps !== undefined) details.push(`steps=${steps}`);
  }
  if (type === "assistant.committed") {
    const content = asString(data.content);
    details.push(`contentChars=${content === undefined ? 0 : content.length}`);
    const toolCalls = Array.isArray(data.toolCalls) ? data.toolCalls.length : 0;
    details.push(`toolCalls=${toolCalls}`);
    const usage = asRecord(data.usage);
    if (usage !== undefined) {
      addNumber(details, "inputTokens", usage.inputTokens);
      addNumber(details, "outputTokens", usage.outputTokens);
      addNumber(details, "inputTokensNoCache", usage.inputTokensNoCache);
      addNumber(details, "cacheReadInputTokens", usage.cacheReadInputTokens);
      addNumber(details, "cacheWriteInputTokens", usage.cacheWriteInputTokens);
    }
  }
  if (
    type === "model.request.started"
    || type === "model.stream.first_event"
    || type === "model.stream.awaiting_completion"
    || type === "model.request.completed"
    || type === "model.request.failed"
  ) {
    appendModelRequestDetails(details, data);
    addString(details, "eventType", data.eventType);
    addNumber(details, "elapsedMs", data.elapsedMs);
    addNumber(details, "durationMs", data.durationMs);
    addNumber(details, "timeToFirstEventMs", data.timeToFirstEventMs);
    addNumber(details, "contentChars", data.contentLength);
    addNumber(details, "toolCalls", data.toolCallCount);
    const usage = asRecord(data.usage);
    if (usage !== undefined) {
      addNumber(details, "inputTokens", usage.inputTokens);
      addNumber(details, "outputTokens", usage.outputTokens);
      addNumber(details, "inputTokensNoCache", usage.inputTokensNoCache);
      addNumber(details, "cacheReadInputTokens", usage.cacheReadInputTokens);
      addNumber(details, "cacheWriteInputTokens", usage.cacheWriteInputTokens);
    }
    const streamReceipt = asRecord(data.streamReceipt);
    if (streamReceipt !== undefined) {
      addNumber(details, "streamEvents", streamReceipt.sseEventCount);
      addNumber(details, "streamRawBytes", streamReceipt.rawBytes);
      if (Array.isArray(streamReceipt.anomalyReasons) && streamReceipt.anomalyReasons.length > 0) {
        details.push(`streamAnomalies=${JSON.stringify(streamReceipt.anomalyReasons)}`);
      }
      const rawCapture = asRecord(streamReceipt.rawCapture);
      if (rawCapture !== undefined) addString(details, "streamCapture", rawCapture.ref);
      addString(details, "streamCaptureError", streamReceipt.rawCaptureError);
    }
    const message = asString(data.message);
    if (message !== undefined && message.trim().length > 0) details.push(`message="${truncateForTerminal(message, 160)}"`);
  }
  if (type === "skill.activation.available" && Array.isArray(data.skills)) {
    details.push(`skills=${data.skills.length}`);
  }
  if (
    type === "candidate.rejected"
    || type === "candidate.presentation_warning"
    || type === "candidate.evidence_boundary_accepted"
    || type === "candidate.validation_deferred"
    || type === "run.recovery_required"
    || type === "run.failed"
    || type === "run.cancelled"
    || type === "tool.failed"
    || type === "tool.rejected"
  ) {
    if (
      type === "candidate.rejected"
      || type === "candidate.presentation_warning"
      || type === "candidate.evidence_boundary_accepted"
      || type === "candidate.validation_deferred"
    ) {
      const output = asString(data.output);
      details.push(`outputChars=${output === undefined ? 0 : output.length}`);
    }
    const summary = asString(data.feedback) ?? asString(data.message) ?? asString(data.error) ?? asString(data.reason);
    if (summary !== undefined && summary.trim().length > 0) details.push(`message="${truncateForTerminal(summary, 160)}"`);
  }
  if (type === "assessment.turn.completed") {
    addNumber(details, "toolCalls", data.toolCallCount);
    addNumber(details, "contentChars", data.contentLength);
    if (Array.isArray(data.toolCallNames)) {
      const names = data.toolCallNames
        .filter((value): value is string => typeof value === "string" && value.trim().length > 0);
      if (names.length > 0) details.push(`toolNames=${JSON.stringify(truncateForTerminal(names.join(","), 120))}`);
    }
  }
  if (type === "model.retry") {
    appendModelRequestDetails(details, data);
  }
  if (
    type === "loop.convergence_requested"
    || type === "loop.convergence_reopened"
    || type === "loop.limit_exceeded"
    || type === "loop.no_progress"
  ) {
    addNumber(details, "maxSteps", data.maxSteps);
    addNumber(details, "convergenceGraceSteps", data.convergenceGraceSteps);
    addNumber(details, "hardLimit", data.hardLimit);
    addBoolean(details, "stalled", data.stalled);
    addString(details, "toolSignature", data.toolSignature);
    if (Array.isArray(data.toolNames)) {
      const names = data.toolNames.filter((value): value is string => typeof value === "string" && value.trim().length > 0);
      if (names.length > 0) details.push(`toolNames=${JSON.stringify(truncateForTerminal(names.join(","), 120))}`);
    }
    addNumber(details, "requestedToolCalls", data.requestedToolCallCount);
  }
  return details;
}

function appendModelRequestDetails(details: string[], data: Readonly<Record<string, unknown>>): void {
  addString(details, "cacheUsageReporting", data.cacheUsageReporting);
  const promptDiagnostics = asRecord(data.promptDiagnostics);
  if (promptDiagnostics !== undefined) addString(details, "promptLayout", promptDiagnostics.promptLayout);
  const request = asRecord(data.request);
  if (request === undefined) return;
  addString(details, "requestPhase", request.phase);
  addString(details, "requestProtocol", request.protocol);
  addString(details, "requestModel", request.model);
  addBoolean(details, "requestStream", request.stream);
  addNumber(details, "requestTools", request.toolCount);
  addString(details, "requestToolChoice", request.toolChoice);
  addString(details, "requestPlacement", request.runtimeContextPlacement);
  addNumber(details, "requestCanonicalMessages", request.canonicalMessageCount);
  addNumber(details, "requestProviderMessages", request.providerMessageCount);
  addNumber(details, "requestProviderItems", request.providerInputItemCount);
  addBoolean(details, "requestSentinel", request.insertedEmptyInputSentinel);
}

function planningExtensionContextTelemetry(
  context: PlanningExtensionContext,
): Record<string, unknown> {
  const content = asRecord(context.content);
  return {
    contextKind: context.kind,
    ...(content?.templateId === undefined ? {} : { templateId: content.templateId }),
    ...(content?.score === undefined ? {} : { score: content.score }),
  };
}

function addString(details: string[], label: string, value: unknown): void {
  const text = asString(value);
  if (text !== undefined && text.trim().length > 0) details.push(`${label}=${JSON.stringify(truncateForTerminal(text, 80))}`);
}

function addNumber(details: string[], label: string, value: unknown): void {
  const number = asNumber(value);
  if (number !== undefined) details.push(`${label}=${number}`);
}

function addBoolean(details: string[], label: string, value: unknown): void {
  if (typeof value === "boolean") details.push(`${label}=${value}`);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : undefined;
}

function streamReceiptRecoverySummary(
  receipt: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> | undefined {
  const anomalyReasons = Array.isArray(receipt.anomalyReasons)
    ? receipt.anomalyReasons.filter((value): value is string => typeof value === "string").slice(0, 16)
    : [];
  const observedDeltaFields = Array.isArray(receipt.observedDeltaFields)
    ? receipt.observedDeltaFields.filter((value): value is string => typeof value === "string").slice(0, 32)
    : [];
  const rawCapture = asRecord(receipt.rawCapture);
  const summary = {
    ...(typeof receipt.schema === "string" ? { schema: receipt.schema } : {}),
    ...(typeof receipt.transport === "string" ? { transport: receipt.transport } : {}),
    ...(typeof receipt.httpStatus === "number" ? { httpStatus: receipt.httpStatus } : {}),
    ...(typeof receipt.contentType === "string" ? { contentType: receipt.contentType } : {}),
    ...(typeof receipt.providerRequestId === "string" ? { providerRequestId: receipt.providerRequestId } : {}),
    ...(typeof receipt.providerResponseId === "string" ? { providerResponseId: receipt.providerResponseId } : {}),
    ...(typeof receipt.rawBytes === "number" ? { rawBytes: receipt.rawBytes } : {}),
    ...(typeof receipt.readChunkCount === "number" ? { readChunkCount: receipt.readChunkCount } : {}),
    ...(typeof receipt.sseEventCount === "number" ? { sseEventCount: receipt.sseEventCount } : {}),
    ...(typeof receipt.doneEventCount === "number" ? { doneEventCount: receipt.doneEventCount } : {}),
    ...(typeof receipt.finishReasonObserved === "boolean" ? { finishReasonObserved: receipt.finishReasonObserved } : {}),
    ...(typeof receipt.sinkEmissionObserved === "boolean" ? { sinkEmissionObserved: receipt.sinkEmissionObserved } : {}),
    anomalyReasons,
    observedDeltaFields,
    ...(typeof rawCapture?.ref === "string" ? { rawCaptureRef: rawCapture.ref } : {}),
  };
  return Object.keys(summary).length === 0 ? undefined : summary;
}

function shortId(id: string): string {
  return id.slice(0, 8);
}

function truncateForTerminal(value: string, maximum: number): string {
  const compact = value.replace(/\s+/g, " ").trim();
  return compact.length <= maximum ? compact : `${compact.slice(0, maximum - 1)}...`;
}

function truncateWorkingSetText(value: string, maximum: number): string {
  const compact = value.replace(/\s+/g, " ").trim();
  return compact.length <= maximum ? compact : `${compact.slice(0, maximum - 1)}...`;
}

function conversationSourceSummaryFromStep(
  runId: string,
  planId: string,
  step: ExecutionPlan["steps"][number],
): ConversationSourceSummary | undefined {
  if (step.status !== "completed" || step.evidence === undefined) return undefined;
  const candidate = parseJsonRecord(step.evidence.candidateOutput);
  if (candidate?.schema !== "agentloop.sourceSummaryCandidate/v1") {
    return conversationSourceSummaryFromReceipts(runId, planId, step);
  }
  const facts = Array.isArray(candidate.facts)
    ? candidate.facts
      .map((value): ConversationSourceFact | undefined => {
        const fact = asRecord(value);
        if (fact === undefined || typeof fact.claim !== "string" || fact.claim.trim().length === 0) return undefined;
        const sourceRefs = Array.isArray(fact.sourceRefs)
          ? fact.sourceRefs
            .map(conversationSourceReferenceFromValue)
            .filter((value): value is ConversationSourceReference => value !== undefined)
          : [];
        return {
          claim: truncateWorkingSetText(fact.claim, 240),
          sourceRefs: dedupeConversationSourceReferences(sourceRefs).slice(0, 8),
          ...(typeof fact.confidence === "string" && fact.confidence.trim().length > 0
            ? { confidence: truncateWorkingSetText(fact.confidence, 40) }
            : {}),
        };
      })
      .filter((value): value is ConversationSourceFact => value !== undefined)
      .slice(0, 6)
    : [];
  return {
    runId,
    planId,
    stepId: step.id,
    schema: "agentloop.sourceSummaryCandidate/v1",
    coveredTopics: stringArrayField(candidate.coveredTopics)
      .map((value) => truncateWorkingSetText(value, 120))
      .slice(0, 5),
    facts,
    missingOrUnverified: stringArrayField(candidate.missingOrUnverified)
      .map((value) => truncateWorkingSetText(value, 300))
      .slice(0, 8),
    ...(typeof candidate.recommendedNextStep === "string" && candidate.recommendedNextStep.trim().length > 0
      ? { recommendedNextStep: truncateWorkingSetText(candidate.recommendedNextStep, 320) }
      : {}),
  };
}

/**
 * Older completed fact leaves may have a canonical structured receipt but no
 * model-produced sourceSummaryCandidate (for example when a later leaf fails
 * before the Run can finish).  Preserve the neutral receipt facts so a later
 * turn can reuse the evidence without trusting or reconstructing model prose.
 */
function conversationSourceSummaryFromReceipts(
  runId: string,
  planId: string,
  step: ExecutionPlan["steps"][number],
): ConversationSourceSummary | undefined {
  const facts: ConversationSourceFact[] = [];
  const sourceRefs: ConversationSourceReference[] = [];
  const coveredTopics = new Set<string>();
  const missingOrUnverified = new Set<string>();
  for (const toolCall of step.evidence?.toolCalls ?? []) {
    if (toolCall.isError) continue;
    const result = parseJsonRecord(toolCall.result);
    const receipt = parseJsonRecord(result?.evidenceReceipt);
    const evidenceKinds = parseJsonRecord(receipt?.evidenceKinds ?? result?.evidenceKinds);
    if (!stringArrayField(evidenceKinds?.satisfied).some((kind) =>
      kind === "source_summary"
      || kind === "source_urls"
      || kind === "schema_summary"
      || kind === "record_counts"
      || kind === "structured_extraction_artifact"
    )) continue;
    const sourceType = typeof receipt?.sourceType === "string" ? receipt.sourceType : toolCall.toolName;
    coveredTopics.add(truncateWorkingSetText(sourceType, 120));
    const receiptRefs = Array.isArray(receipt?.sourceRefs) ? receipt.sourceRefs : [];
    for (const value of receiptRefs) {
      const ref = asRecord(value);
      if (ref === undefined) continue;
      const sourceRefId = firstNonEmptyString(ref.sourceRefId, ref.path, ref.sourceId, ref.originalName);
      const url = firstNonEmptyString(ref.url);
      if (sourceRefId !== undefined || url !== undefined) {
        sourceRefs.push({
          ...(sourceRefId === undefined ? {} : { sourceRefId: truncateWorkingSetText(sourceRefId, 180) }),
          ...(url === undefined ? {} : { url: truncateWorkingSetText(url, 500) }),
        });
      }
    }
    const receiptFacts = Array.isArray(receipt?.facts) ? receipt.facts : [];
    for (const value of receiptFacts) {
      const fact = asRecord(value);
      if (fact === undefined) continue;
      const claim = neutralReceiptFactClaim(toolCall.toolName, fact);
      if (claim === undefined) continue;
      const artifact = asRecord(fact.artifact);
      const artifactPath = firstNonEmptyString(artifact?.path);
      if (artifactPath !== undefined) sourceRefs.push({ sourceRefId: truncateWorkingSetText(artifactPath, 180) });
      facts.push({
        claim,
        sourceRefs: [{ sourceRefId: toolCall.toolCallId }],
        confidence: "receipt_backed",
      });
    }
    for (const caveat of stringArrayField(receipt?.caveats)) {
      missingOrUnverified.add(truncateWorkingSetText(caveat, 300));
    }
  }
  if (facts.length === 0 && sourceRefs.length === 0) return undefined;
  const dedupedRefs = dedupeConversationSourceReferences(sourceRefs).slice(0, 8);
  return {
    runId,
    planId,
    stepId: step.id,
    schema: "agentloop.sourceSummaryCandidate/v1",
    coveredTopics: [...coveredTopics].slice(0, 5),
    facts: facts.slice(0, 6).map((fact) => ({
      ...fact,
      sourceRefs: dedupeConversationSourceReferences([...fact.sourceRefs, ...dedupedRefs]).slice(0, 8),
    })),
    missingOrUnverified: [...missingOrUnverified].slice(0, 8),
    recommendedNextStep: "Reuse the persisted source receipt before acquiring the same source again.",
  };
}

function neutralReceiptFactClaim(toolName: string, fact: Record<string, unknown>): string | undefined {
  const kind = firstNonEmptyString(fact.kind) ?? "source evidence";
  const originalName = firstNonEmptyString(fact.originalName);
  const totalRecords = numberValue(fact.totalRecords) ?? numberValue(fact.recordCount);
  const totalRows = numberValue(fact.totalRows) ?? numberValue(fact.rowCount);
  const artifact = asRecord(fact.artifact);
  const artifactPath = firstNonEmptyString(artifact?.path);
  const parts = [
    `${toolName} recorded ${kind}`,
    originalName === undefined ? "" : `for ${originalName}`,
    totalRecords === undefined ? "" : `with ${totalRecords} record(s)`,
    totalRows === undefined ? "" : `and ${totalRows} row(s)`,
    artifactPath === undefined ? "" : `at ${artifactPath}`,
  ].filter((part) => part.length > 0);
  return parts.length === 0 ? undefined : truncateWorkingSetText(parts.join(" "), 240);
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return undefined;
}

function conversationStepContext(
  runId: string,
  planId: string,
  step: ExecutionPlan["steps"][number],
): ConversationStepContext | undefined {
  if (step.status !== "completed") return undefined;
  return {
    runId,
    planId,
    stepId: step.id,
    ...(step.role === undefined ? {} : { role: step.role }),
    objective: truncateWorkingSetText(step.objective, 600),
    skillIds: step.skillIds,
    requiredCapabilities: step.requiredCapabilities,
  };
}

function conversationSourceReferenceFromValue(value: unknown): ConversationSourceReference | undefined {
  if (typeof value === "string" && value.trim().length > 0) {
    return { sourceRefId: truncateWorkingSetText(value, 180) };
  }
  const record = asRecord(value);
  if (record === undefined) return undefined;
  const sourceRefId = typeof record.sourceRefId === "string" && record.sourceRefId.trim().length > 0
    ? truncateWorkingSetText(record.sourceRefId, 180)
    : undefined;
  const url = typeof record.url === "string" && record.url.trim().length > 0
    ? truncateWorkingSetText(record.url, 400)
    : undefined;
  const published = typeof record.published === "string" && record.published.trim().length > 0
    ? truncateWorkingSetText(record.published, 40)
    : undefined;
  const accessed = typeof record.accessed === "string" && record.accessed.trim().length > 0
    ? truncateWorkingSetText(record.accessed, 40)
    : undefined;
  if (sourceRefId === undefined && url === undefined) return undefined;
  return {
    ...(sourceRefId === undefined ? {} : { sourceRefId }),
    ...(url === undefined ? {} : { url }),
    ...(published === undefined ? {} : { published }),
    ...(accessed === undefined ? {} : { accessed }),
  };
}

function dedupeConversationSourceReferences(
  references: readonly ConversationSourceReference[],
): ConversationSourceReference[] {
  const seen = new Set<string>();
  return references.filter((reference) => {
    const key = reference.sourceRefId ?? reference.url ?? JSON.stringify(reference);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function failureBoundaryForRun(
  run: Pick<ConversationWorkingSetRun, "id" | "status" | "errorCode">,
  outcome: { reasonCode: string; planId?: string } | undefined,
  events: readonly StoredRunEvent[],
): ConversationFailedBoundary | undefined {
  if (run.status === "completed") return undefined;
  const failedEvent = [...events].reverse().find((event) =>
    event.type === "run.failed" || event.type === "run.cancelled"
  );
  const eventData = failedEvent?.data;
  const code = stringField(eventData, "code") ?? run.errorCode ?? outcome?.reasonCode;
  const message = stringField(eventData, "message");
  const planId = stringField(eventData, "planId") ?? outcome?.planId;
  const stepId = latestFailedStepId(events);
  return {
    runId: run.id,
    ...(planId === undefined ? {} : { planId }),
    ...(stepId === undefined ? {} : { stepId }),
    ...(code === undefined ? {} : { code }),
    ...(message === undefined ? {} : { message: truncateWorkingSetText(message, 600) }),
    ...(outcome?.reasonCode === undefined ? {} : { reasonCode: outcome.reasonCode }),
    category: failureCategory(code ?? outcome?.reasonCode ?? failedEvent?.type),
  };
}

function artifactSourceByPath(
  events: readonly StoredRunEvent[],
  actions: readonly RuntimeActionRecord[],
): Map<string, { toolCallId?: string; stepId?: string }> {
  const toolStepByCall = new Map<string, string>();
  for (const action of actions) {
    if (action.kind !== "tool_call" || action.stepId === undefined) continue;
    const toolCallId = typeof action.metadata.toolCallId === "string" ? action.metadata.toolCallId : undefined;
    if (toolCallId !== undefined) toolStepByCall.set(toolCallId, action.stepId);
  }
  const result = new Map<string, { toolCallId?: string; stepId?: string }>();
  for (const event of events) {
    if (event.type !== "tool.completed") continue;
    const toolCallId = stringField(event.data, "toolCallId");
    const toolName = stringField(event.data, "toolName");
    const parsed = parseToolResultObject(event.data.result);
    const paths = artifactPathsFromToolResult(toolName, parsed);
    for (const path of paths) {
      result.set(path, {
        ...(toolCallId === undefined ? {} : { toolCallId }),
        ...(toolCallId === undefined || toolStepByCall.get(toolCallId) === undefined
          ? {}
          : { stepId: toolStepByCall.get(toolCallId) }),
      });
    }
  }
  return result;
}

function artifactSourceForPath(
  sources: ReadonlyMap<string, { toolCallId?: string; stepId?: string }>,
  artifactPath: string,
): { toolCallId?: string; stepId?: string } | undefined {
  const exact = sources.get(artifactPath);
  if (exact !== undefined) return exact;
  const normalizedArtifactPath = normalizeArtifactPath(artifactPath);
  for (const [sourcePath, source] of sources) {
    const normalizedSourcePath = normalizeArtifactPath(sourcePath);
    if (
      normalizedSourcePath === normalizedArtifactPath
      || normalizedSourcePath.endsWith(`/${normalizedArtifactPath}`)
    ) {
      return source;
    }
  }
  return undefined;
}

function artifactPathsFromToolResult(toolName: string | undefined, result: Readonly<Record<string, unknown>> | undefined): string[] {
  if (result === undefined) return [];
  if (toolName === "computer_write_file" || toolName === "computer_patch_file") {
    const path = typeof result.path === "string" ? result.path : undefined;
    return path === undefined ? [] : [normalizeArtifactPath(path)];
  }
  if (toolName === "convert_artifact") {
    const output = asRecord(result.output);
    const path = typeof output?.path === "string"
      ? output.path
      : typeof result.path === "string"
        ? result.path
        : undefined;
    return path === undefined ? [] : [normalizeArtifactPath(path)];
  }
  if (toolName !== "computer_run_command") return [];
  return [
    ...artifactPathsFromCommandFileChanges(result),
    ...(typeof result.stdout === "string" ? artifactPathsMentionedInCommandOutput(result.stdout) : []),
  ].map(normalizeArtifactPath);
}

function buildResumeSuggestion(
  activeGoal: ConversationWorkingSet["activeGoal"] | undefined,
  planCursors: ConversationWorkingSet["planCursors"],
  reusableArtifacts: readonly ConversationReusableArtifact[],
  failedBoundaries: readonly ConversationFailedBoundary[],
): string | undefined {
  if (activeGoal === undefined || activeGoal.planId === undefined) return undefined;
  const cursor = [...planCursors].reverse().find((item) => item.planId === activeGoal.planId);
  if (cursor === undefined) return undefined;
  const executableSteps = cursor.steps.filter((step) => step.kind !== "milestone");
  const nextStep = executableSteps.find((step) => step.status === "failed")
    ?? executableSteps.find((step) => step.status === "running")
    ?? executableSteps.find((step) => step.status === "pending");
  if (nextStep === undefined) return undefined;
  const artifacts = reusableArtifacts
    .filter((artifact) => artifact.runId === activeGoal.runId)
    .map((artifact) => artifact.path)
    .slice(-5);
  const failure = [...failedBoundaries].reverse().find((item) => item.runId === activeGoal.runId);
  return [
    `Continue from prior Run ${shortId(activeGoal.runId)} Plan step ${nextStep.id}: ${truncateWorkingSetText(nextStep.objective, 240)}.`,
    artifacts.length === 0 ? "" : `Reuse durable artifact(s): ${artifacts.join(", ")}.`,
    failure === undefined ? "" : `Preserve failure boundary: ${failure.code ?? failure.reasonCode ?? failure.category}${failure.message === undefined ? "" : ` (${truncateWorkingSetText(failure.message, 160)})`}.`,
  ].filter((item) => item.length > 0).join(" ");
}

function latestFailedStepId(events: readonly StoredRunEvent[]): string | undefined {
  for (const event of [...events].reverse()) {
    if (event.type !== "plan.step.failed" && event.type !== "run.failed") continue;
    const stepId = stringField(event.data, "stepId");
    if (stepId !== undefined) return stepId;
  }
  return undefined;
}

function failureCategory(code: string | undefined): ConversationFailedBoundary["category"] {
  if (code === undefined) return "unknown";
  if (/MODEL_ERROR|provider|HTTP 5\d\d|HTTP 4\d\d/i.test(code)) return "provider";
  if (/PLANNING|PLAN/i.test(code)) return "planning";
  if (/ASSESSMENT/i.test(code)) return "assessment";
  if (/TOOL/i.test(code)) return "tool";
  if (/CANCEL/i.test(code)) return "cancelled";
  if (/INTERNAL|CONFLICT|BAD_REQUEST/i.test(code)) return "runtime";
  return "unknown";
}

function parseToolResultObject(value: unknown): Readonly<Record<string, unknown>> | undefined {
  if (typeof value !== "string") return undefined;
  try {
    return asRecord(JSON.parse(value) as unknown);
  } catch {
    return undefined;
  }
}

function normalizeArtifactPath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\.\/+/, "");
}

function stringField(value: unknown, key: string): string | undefined {
  const record = asRecord(value);
  const field = record?.[key];
  return typeof field === "string" && field.length > 0 ? field : undefined;
}

function failedBoundaryFromErrorDetails(value: unknown): FailedBoundary | undefined {
  const boundary = asRecord(asRecord(value)?.failedBoundary);
  if (boundary === undefined) return undefined;
  const stepId = typeof boundary.stepId === "string" && boundary.stepId.length > 0
    ? boundary.stepId
    : undefined;
  const suggestedRepairShape = boundary.suggestedRepairShape;
  if (
    stepId === undefined
    || (suggestedRepairShape !== "repair_leaf" && suggestedRepairShape !== "revise_plan" && suggestedRepairShape !== "ask_user" && suggestedRepairShape !== "fail")
  ) {
    return undefined;
  }
  return {
    stepId,
    missingEvidenceKinds: stringArrayField(boundary.missingEvidenceKinds),
    violatedSkillRequirements: stringArrayField(boundary.violatedSkillRequirements),
    reusableEvidenceRefs: stringArrayField(boundary.reusableEvidenceRefs),
    suggestedRepairShape,
    ...(boundary.repairPrerequisite === "existing_evidence" || boundary.repairPrerequisite === "new_observation"
      || boundary.repairPrerequisite === "external_change" ? { repairPrerequisite: boundary.repairPrerequisite } : {}),
    ...(Array.isArray(boundary.evidenceConcerns) ? { evidenceConcerns: boundary.evidenceConcerns.map((value) => {
      const item = asRecord(value);
      if (typeof item?.observation !== "string" || typeof item.hypothesis !== "string"
        || !Array.isArray(item.evidenceRefs) || !Array.isArray(item.affectedEvidenceRefs)) {
        throw new AppError("CONFLICT", "Invalid assessment evidence concern", 409);
      }
      return { observation: item.observation, hypothesis: item.hypothesis,
        evidenceRefs: stringArrayField(item.evidenceRefs), affectedEvidenceRefs: stringArrayField(item.affectedEvidenceRefs) };
    }) } : {}),
    ...(Array.isArray(boundary.unmetCriteria) ? { unmetCriteria: boundary.unmetCriteria.map((value) => {
      const item = asRecord(value);
      if (typeof item?.criterionId !== "string" || typeof item.rationale !== "string"
        || (item.status !== "unverified" && item.status !== "conflict")) {
        throw new AppError("CONFLICT", "Invalid assessment result problem", 409);
      }
      return { criterionId: item.criterionId, rationale: item.rationale, status: item.status,
        evidenceRefs: stringArrayField(item.evidenceRefs),
        ...(typeof item.targetId === "string" ? { targetId: item.targetId } : {}),
        ...(typeof item.contractIssue === "string" ? { contractIssue: item.contractIssue } : {}),
      };
    }) } : {}),
  };
}

function stringArrayField(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function isRejectedRecoveryConfirmation(value: unknown): boolean {
  return value !== true
    && typeof value === "object"
    && value !== null
    && !Array.isArray(value)
    && (value as Record<string, unknown>).accepted === false;
}

function recoveryResultCards(results: readonly RuntimeResultRecord[]) {
  return results.map(result => ({ result: result.ref, producer: result.producer, kind: result.kind,
    publication: result.publication, payloadSha256: result.payload.sha256,
    summary: result.payload.content.slice(0, 600), summaryTruncated: result.payload.characters > 600,
    characters: result.payload.characters }));
}

function failedBoundaryRecoveryDecision(
  action: RuntimeActionRecord,
  plan: ExecutionPlan | undefined,
  failedBoundary: FailedBoundary | undefined,
  observedShapes: ReadonlySet<ReceiptShape>,
  availableResults: readonly RuntimeResultRecord[] = [],
  canonicalState?: CanonicalRunState,
): RecoveryDecisionProposal | undefined {
  if (failedBoundary === undefined) return undefined;
  const evidenceRefs = failedBoundary.reusableEvidenceRefs;
  const base = {
    actionId: action.id,
    expectedActionRevision: action.revision,
    evidenceRefs,
  };
  if (failedBoundary.suggestedRepairShape === "revise_plan") return undefined;
  if (failedBoundary.suggestedRepairShape === "ask_user") {
    return {
      ...base,
      decision: "ask_user",
      rationale: `Assessment rejected step ${failedBoundary.stepId}; user input is required before a safe repair can proceed.`,
      question: failedBoundaryQuestion(failedBoundary),
    };
  }
  if (failedBoundary.suggestedRepairShape === "fail" || plan === undefined) {
    return {
      ...base,
      decision: "fail",
      rationale: `Assessment rejected step ${failedBoundary.stepId}; no safe bounded repair leaf can be created.`,
    };
  }
  const target = plan.steps.find((step) =>
    step.id === failedBoundary.stepId
    && step.retiredAt === undefined
    && step.kind === "leaf"
    && step.status !== "completed"
  );
  if (target === undefined) {
    return {
      ...base,
      decision: "fail",
      rationale: `Assessment failedBoundary points to ${failedBoundary.stepId}, but no unfinished active leaf matches it.`,
    };
  }
  if (planContractMismatchRequiresRevision(target, failedBoundary, observedShapes)) {
    return undefined;
  }
  const selected = new Set([
    ...failedBoundary.reusableEvidenceRefs,
    ...(failedBoundary.unmetCriteria ?? []).flatMap(criterion => criterion.evidenceRefs),
    ...(failedBoundary.evidenceConcerns ?? []).flatMap(concern => [...concern.evidenceRefs, ...concern.affectedEvidenceRefs]),
  ]);
  // Target-associated observations and computation provenance are reusable
  // inputs even when the assessor named only the remaining source gap.
  const repairSourceResults = availableResults.filter(result => result.producer.stepId === target.id
    || canonicalState?.gaps.some(gap => gap.stepId === target.id && gap.repairStepIds?.includes(result.producer.stepId ?? "")));
  for (const result of selectRecoveryResultInputs(repairSourceResults, new Set((target.executionBinding.artifactTargets ?? []).map(item => item.id)))) selected.add(result.ref.resultId);
  const inputResultRefs = [...new Map([
    ...(target.executionBinding.inputResultRefs ?? []),
    ...availableResults.filter(result => selected.has(result.ref.resultId)
      || result.producer.toolCallId !== undefined && selected.has(result.producer.toolCallId)).map(result => result.ref),
  ].map(ref => [ref.resultId, ref])).values()];
  const preservedTargetIds = new Set(Object.values(canonicalState?.targets ?? {}).filter(item => acceptedCanonicalDelivery(item) !== undefined).map(item => item.targetId));
  const originalRepair = repairLeafForFailedBoundary(target, failedBoundary, plan.version);
  const pendingTargetIds = (originalRepair.targetIds ?? []).filter(id => !preservedTargetIds.has(id));
  const fileDeliveryPreserved = (originalRepair.targetIds ?? []).some(id => preservedTargetIds.has(id)
    && canonicalState?.targets[id]?.surface === "workspace_artifact")
    && !pendingTargetIds.some(id => canonicalState?.targets[id]?.surface === "workspace_artifact");
  const remainingKinds = originalRepair.evidenceContract?.requiredKinds.filter(kind => !fileDeliveryPreserved || !ARTIFACT_DELIVERY_EVIDENCE_KINDS.has(kind));
  const concernsRemainingTarget = (condition: { basis?: SuccessCriterion["basis"] }) =>
    (condition.basis?.targetIds.length ?? 0) === 0 || condition.basis!.targetIds.some(id => !preservedTargetIds.has(id));
  const narrowBasis = <T extends { basis?: SuccessCriterion["basis"] }>(condition: T): T => condition.basis === undefined ? condition
    : { ...condition, basis: { ...condition.basis, targetIds: condition.basis.targetIds.filter(id => !preservedTargetIds.has(id)) } };
  const repairStep = { ...originalRepair,
    targetIds: pendingTargetIds,
    evidenceContract: remainingKinds === undefined || remainingKinds.length === 0 ? undefined
      : { ...originalRepair.evidenceContract!, requiredKinds: remainingKinds },
    successCriteria: originalRepair.successCriteria.filter(criterion => (criterion.targetId === undefined || !preservedTargetIds.has(criterion.targetId))
      && (!fileDeliveryPreserved || !ARTIFACT_DELIVERY_EVIDENCE_KINDS.has(criterion.id)) && concernsRemainingTarget(criterion)).map(narrowBasis),
    ...(inputResultRefs.length === 0 ? {} : { inputResultRefs }) };
  const activeSteps = plan.steps.filter(step => step.retiredAt === undefined);
  // A dependent's scheduling definition changes too; give it a replacement
  // identity rather than claiming it was retained unchanged.
  const replacedIds = new Map([[target.id, repairStep.id]]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const step of activeSteps) {
      if (replacedIds.has(step.id) || !step.dependencies.some(id => replacedIds.has(id))) continue;
      replacedIds.set(step.id, repairLeafId(step.id, plan.version));
      changed = true;
    }
  }
  const planRevision: PlanProposal = {
    goal: plan.goal,
    schema: "agentloop.outcomePlan/v2",
    shape: "recovery_patch",
    selectedSkillIds: plan.selectedSkillIds,
    selectedSkillRoles: [],
    retainedStepIds: activeSteps.filter(step => !replacedIds.has(step.id)).map(step => step.id),
    steps: activeSteps
      .filter(step => replacedIds.has(step.id))
      .flatMap((step): PlanStepProposal[] => step.id === target.id
        ? [repairStep]
        : [{
          id: replacedIds.get(step.id)!,
          kind: step.kind,
          ...(step.parentId === undefined ? {} : { parentId: step.parentId }),
          objective: step.objective,
          ...(step.executionBinding.inputResultRefs === undefined ? {} : { inputResultRefs: step.executionBinding.inputResultRefs }),
          ...(step.executionBinding.executionContexts === undefined ? {} : { executionContexts: step.executionBinding.executionContexts }),
          dependencies: step.dependencies.map(dependency => replacedIds.get(dependency) ?? dependency),
          ...(step.role === undefined ? {} : { role: step.role }),
          refinementState: step.refinementState,
          skillIds: step.skillIds,
          requiredCapabilities: step.requiredCapabilities,
          ...recoverySourceConstraint(step.executionBinding),
          ...recoveryTargetBinding(step.executionBinding),
          ...(step.evidenceContract === undefined ? {} : { evidenceContract: step.evidenceContract }),
          successCriteria: recoveryProposalSuccessCriteria(step.successCriteria),
        }]),
  };
  return {
    ...base,
    decision: "revise_plan",
    rationale: `Create a targeted repair leaf for failed assessment boundary ${target.id}; do not rerun the first-round Planner.`,
    planRevision,
  };
}

/**
 * A rejected result criterion is Runtime-owned evidence, not an approval
 * ballot.  Asking whether the user accepts the current candidate would turn
 * an unverified claim into a completed goal without adding any observation.
 * User-provided inputs belong in an explicit execution HIL before candidate
 * assessment; once Assessment has recorded an unmet result condition,
 * Recovery must either construct a capability-backed continuation or stop
 * with the stage artifact and the precise Gap.
 */
function preventAssessmentAcceptancePause(input: {
  readonly action: RuntimeActionRecord;
  readonly failedBoundary: FailedBoundary;
  readonly proposal: RecoveryDecisionProposal;
}): RecoveryDecisionProposal {
  if (input.proposal.decision !== "ask_user" || (input.failedBoundary.unmetCriteria?.length ?? 0) === 0) {
    return input.proposal;
  }
  return {
    actionId: input.action.id,
    expectedActionRevision: input.action.revision,
    decision: "fail",
    rationale: "Assessment recorded unresolved result criteria. A Recovery approval cannot supply the missing observation or convert user acceptance into evidence; no capability-backed continuation was selected.",
    evidenceRefs: input.proposal.evidenceRefs,
  };
}

/**
 * Recovery proposals are re-admitted before validation. Preserve the neutral
 * source identities encoded in an existing Step's canonical binding so an
 * unchanged completed leaf does not appear to have been rewritten merely
 * because the recovery proposal schema carries source constraints separately.
 */
export function recoverySourceConstraint(binding: ExecutionPlan["steps"][number]["executionBinding"]): Pick<PlanStepProposal, "sourceConstraint"> {
  const requiredToolSourceIds = binding.requiredToolSourceIds ?? [];
  const requiredUploadedSourceIds = binding.requiredUploadedSourceIds ?? [];
  const requiredVisibleDirectoryIds = binding.requiredVisibleDirectoryIds ?? [];
  if (
    requiredToolSourceIds.length === 0
    && requiredUploadedSourceIds.length === 0
    && requiredVisibleDirectoryIds.length === 0
  ) return {};
  return {
    sourceConstraint: {
      ...(requiredToolSourceIds.length === 0 ? {} : { requiredToolSourceIds }),
      ...(requiredUploadedSourceIds.length === 0 ? {} : { requiredUploadedSourceIds }),
      ...(requiredVisibleDirectoryIds.length === 0 ? {} : { requiredVisibleDirectoryIds }),
    },
  };
}

/** Recovery carries the same canonical delivery ownership into the replacement leaf. */
export function recoveryTargetBinding(
  binding: ExecutionPlan["steps"][number]["executionBinding"],
): Pick<PlanStepProposal, "targetIds"> {
  return binding.targetIds.length === 0 ? {} : { targetIds: binding.targetIds };
}

function planContractMismatchRequiresRevision(
  target: ExecutionPlan["steps"][number],
  failedBoundary: FailedBoundary,
  observedShapes: ReadonlySet<ReceiptShape>,
): boolean {
  const missing = new Set(failedBoundary.missingEvidenceKinds);
  if (
    !missing.has("source_summary")
    && !missing.has("source_urls")
    && !missing.has("schema_summary")
    && !missing.has("record_counts")
    && !missing.has("structured_extraction_artifact")
    && !missing.has("explicit_caveats")
  ) return false;
  const sourceContractKinds = new Set<FailedBoundary["missingEvidenceKinds"][number]>([
    "source_summary",
    "source_urls",
    "schema_summary",
    "record_counts",
    "structured_extraction_artifact",
    "explicit_caveats",
  ]);
  const stepRequiresSourceContract = target.evidenceContract?.requiredKinds.some((kind) => sourceContractKinds.has(kind)) === true;
  return stepRequiresSourceContract && observedShapes.has("artifact") && !observedShapes.has("source");
}

type ReceiptShape = "artifact" | "source";

function observedReceiptShapes(
  events: readonly Readonly<{ type: string; data: Readonly<Record<string, unknown>> }>[],
  reusableEvidenceRefs: readonly string[],
): ReadonlySet<ReceiptShape> {
  const referencedCallIds = new Set(reusableEvidenceRefs);
  const shapes = new Set<ReceiptShape>();
  for (const event of events) {
    if (event.type !== "tool.completed") continue;
    const toolCallId = stringField(event.data, "toolCallId");
    if (toolCallId === undefined || !referencedCallIds.has(toolCallId)) continue;
    const result = parseToolResultObject(event.data.result);
    if (result === undefined) continue;
    const nestedReceipt = asRecord(result.evidenceReceipt ?? result.artifactReceipt);
    const schema = typeof result.schema === "string"
      ? result.schema
      : typeof nestedReceipt?.schema === "string"
        ? nestedReceipt.schema
        : undefined;
    if (schema === "agentloop.artifactReceipt/v1" || schema === "agentloop.artifactAcceptance/v1") {
      shapes.add("artifact");
    }
    if (schema === "agentloop.sourceSummary/v1") shapes.add("source");
    const evidenceKinds = asRecord(nestedReceipt?.evidenceKinds ?? result.evidenceKinds);
    const satisfiedKinds = stringArrayField(evidenceKinds?.satisfied);
    if (satisfiedKinds.some((kind) =>
      kind === "source_summary"
      || kind === "source_urls"
      || kind === "schema_summary"
      || kind === "record_counts"
      || kind === "structured_extraction_artifact"
    )) {
      shapes.add("source");
    }
    if (satisfiedKinds.some((kind) => kind.startsWith("artifact_") || kind === "delivery_receipt")) {
      shapes.add("artifact");
    }
  }
  return shapes;
}

function failedBoundaryFromRecoveryAction(
  action: RuntimeActionRecord,
  canonicalState: CanonicalRunState,
): FailedBoundary | undefined {
  const reason = typeof action.metadata.reason === "string" ? action.metadata.reason : undefined;
  if (reason !== "assessment_failed_boundary") return undefined;
  const gapId = typeof action.metadata.canonicalGapId === "string" ? action.metadata.canonicalGapId : undefined;
  const gap = gapId === undefined
    ? undefined
    : canonicalState.gaps.find((candidate) => candidate.id === gapId && candidate.status === "open");
  if (gap === undefined) {
    throw new AppError("CONFLICT", "Recovery Action has no matching open canonical GoalGap", 409);
  }
  return failedBoundaryFromCanonicalGap(gap);
}

function canonicalGapForRepair(
  state: CanonicalRunState,
  stepId: string,
  observed: FailedBoundary,
): CanonicalGoalGap {
  const gap = [...state.gaps].reverse().find((candidate) =>
    candidate.stepId === stepId && candidate.status === "open"
  );
  if (gap === undefined) {
    throw new AppError("CONFLICT", `Step ${stepId} has no open canonical GoalGap`, 409);
  }
  if (
    observed.stepId !== gap.stepId
    || observed.suggestedRepairShape !== gap.suggestedAction
    || observed.repairPrerequisite !== gap.repairPrerequisite
    || !sameStringSet(observed.missingEvidenceKinds, gap.missingEvidenceKinds)
    || !sameStringSet(observed.violatedSkillRequirements, gap.violatedSkillRequirements)
    || !sameUnmetCriteria(observed.unmetCriteria, gap.unmetCriteria)
  ) {
    throw new AppError("CONFLICT", `Step ${stepId} repair boundary does not match its canonical GoalGap`, 409);
  }
  return gap;
}

function failedBoundaryFromCanonicalGap(gap: CanonicalGoalGap): FailedBoundary {
  if (gap.stepId === undefined) {
    throw new AppError("CONFLICT", `Delivery target ${gap.targetId ?? "unknown"} is not a Step repair boundary`, 409);
  }
  return {
    stepId: gap.stepId,
    missingEvidenceKinds: gap.missingEvidenceKinds,
    violatedSkillRequirements: gap.violatedSkillRequirements,
    reusableEvidenceRefs: gap.reusableEvidenceRefs ?? [],
    suggestedRepairShape: gap.suggestedAction,
    ...(gap.repairPrerequisite === undefined ? {} : { repairPrerequisite: gap.repairPrerequisite }),
    ...(gap.unmetCriteria === undefined ? {} : { unmetCriteria: gap.unmetCriteria }),
    ...(gap.evidenceConcerns === undefined ? {} : { evidenceConcerns: gap.evidenceConcerns }),
  };
}

function sameStringSet(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value) => right.includes(value));
}

function sameUnmetCriteria(left: FailedBoundary["unmetCriteria"], right: FailedBoundary["unmetCriteria"]): boolean {
  if (left === undefined || right === undefined) return left === right;
  return left.length === right.length && left.every((item) => right.some((other) =>
    item.criterionId === other.criterionId && item.targetId === other.targetId && item.status === other.status
    && item.rationale === other.rationale && item.contractIssue === other.contractIssue
    && sameStringSet(item.evidenceRefs, other.evidenceRefs)));
}

export function repairLeafForFailedBoundary(
  target: ExecutionPlan["steps"][number],
  failedBoundary: FailedBoundary,
  planVersion: number,
): PlanStepProposal {
  const repairId = repairLeafId(target.id, planVersion);
  const missing = failedBoundary.missingEvidenceKinds.length === 0
    ? "the rejected evidence boundary"
    : failedBoundary.missingEvidenceKinds.join(", ");
  return {
    id: repairId,
    ...(target.executionBinding.inputResultRefs === undefined ? {} : { inputResultRefs: target.executionBinding.inputResultRefs }),
    ...(target.executionBinding.executionContexts === undefined ? {} : { executionContexts: target.executionBinding.executionContexts }),
    kind: "leaf",
    // A failed assessment does not replace the Step's output contract. The
    // repair leaf must still own the original work product and its sources;
    // the evidence gap only narrows what remains to be completed.
    objective: `Complete the original Step ${target.id} deliverable: ${target.objective} Resolve the remaining result problems: ${JSON.stringify(failedBoundary.unmetCriteria ?? [])}. Missing execution observations: ${missing}. Evidence concerns: ${JSON.stringify(failedBoundary.evidenceConcerns ?? [])}. Treat assessor hypotheses and suggested actions as unverified; inspect referenced observations and their premises before deciding what can be reused or changed. A shared premise is not independently validated by repetition. Produce, verify, and deliver the original admissible output.`,
    dependencies: target.dependencies,
    role: "repair",
    refinementState: "not_refinable",
    skillIds: target.skillIds,
    requiredCapabilities: target.requiredCapabilities,
    ...recoverySourceConstraint(target.executionBinding),
    ...recoveryTargetBinding(target.executionBinding),
    ...(target.evidenceContract === undefined ? {} : { evidenceContract: target.evidenceContract }),
    successCriteria: recoveryProposalSuccessCriteria(target.successCriteria),
  };
}

/** Admission alone derives canonical delivery-target criteria from targetIds. */
export function recoveryProposalSuccessCriteria(
  criteria: readonly ExecutionPlan["steps"][number]["successCriteria"][number][],
): readonly ExecutionPlan["steps"][number]["successCriteria"][number][] {
  return criteria.filter((criterion) =>
    criterion.targetId === undefined || criterion.id !== `delivery_target:${criterion.targetId}`
  );
}

function repairLeafId(stepId: string, planVersion: number): string {
  const suffix = `.repair.${planVersion + 1}`;
  const maximumBase = 128 - suffix.length;
  const base = stepId.slice(0, Math.max(1, maximumBase)).replace(/[^A-Za-z0-9._-]/g, "_");
  return `${base}${suffix}`;
}

/**
 * A Human-in-the-Loop request is intentionally bounded for the interactive
 * control plane. Keep the recovery/assessment evidence unabridged in their
 * own durable records, while projecting the most recent distinct references
 * into the request in chronological order.
 */
function boundedHumanLoopEvidenceRefs(evidenceRefs: readonly string[]): string[] {
  const distinct = Array.from(new Set(
    evidenceRefs
      .filter((reference): reference is string => typeof reference === "string")
      .map((reference) => reference.trim())
      .filter((reference) => reference.length > 0),
  ));
  const maximum = 50;
  return distinct.length <= maximum ? distinct : distinct.slice(-maximum);
}

function failedBoundaryQuestion(failedBoundary: FailedBoundary): string {
  const missing = failedBoundary.missingEvidenceKinds.length === 0
    ? "the missing evidence"
    : failedBoundary.missingEvidenceKinds.join(", ");
  return `Step ${failedBoundary.stepId} is missing ${missing}. Please provide the required information or confirm how to proceed.`;
}

export interface PlanningSkillRoleSelection {
  readonly skill: PrivateSkill;
  readonly selection: SelectedSkillRole;
  /** The matched Skill that declared this required companion. */
  readonly companionForSkillId?: string;
}

function capabilityAvailabilityAugmentation(snapshots: readonly RuntimeCapabilitySnapshot[]): RuntimePromptAugmentation | undefined {
  const unavailable = snapshots.flatMap(snapshot => snapshot.sources.filter(source => source.state === "load_failed" || source.unavailableReason !== undefined)
    .map(source => ({ scope: snapshot.scope, label: source.label, state: source.state, unavailableReason: source.unavailableReason })));
  if (unavailable.length === 0) return undefined;
  return { schema: "agentloop.promptAugmentation/v1", id: "runtime:capability-availability", source: "runtime_capability_availability",
    content: `<runtime_capability_availability>\n${JSON.stringify({ sources: unavailable,
      instruction: "These frozen host configuration observations explain unavailable capabilities; they are not business evidence, service-health tests or execution grants. When relevant, report the exact blocker in plain language. Do not probe unrelated sources or silently change providers to compensate for it. Generic Tool authorization is not proof of source coverage or successful acquisition. If no relevant evidence is accessible and the missing capability blocks the requested factual answer, use the structured Human Loop to request the missing source or configuration and preserve the original deliverable. An absence record is not acquired source evidence and must not be submitted as successful factual acquisition." })}\n</runtime_capability_availability>` };
}

export function selectPlanningSkills(
  skills: readonly PrivateSkill[],
  understanding: StructuredTaskUnderstanding,
  boundSkillIds: readonly string[],
  sources: readonly UploadedSourceSummary[] = [],
  memoryProjection?: PlanningMemoryProjection,
): PrivateSkill[] {
  const recommended = selectPlanningSkillRoles(
    skills,
    understanding,
    boundSkillIds,
    sources,
    memoryProjection,
  ).map((item) => item.skill);
  return [...new Map([...recommended, ...smallPlanningCatalog(skills)].map(skill => [skill.id, skill])).values()];
}

/** A small authorized catalog needs no irreversible lexical preselection.
 * Recommendations remain advisory; discovery never grants execution access. */
function smallPlanningCatalog(skills: readonly PrivateSkill[]): readonly PrivateSkill[] {
  return skills.length <= MAX_SEMANTIC_REVIEW_SKILLS ? skills : [];
}

/**
 * Tool capabilities are available to every admitted Plan under the Run grant.
 * A Skill-provided capability is available only when that same Plan selected
 * its declaring Skill, so a broad discovery catalog cannot become an implicit
 * execution authorization.
 */
function planningCapabilitiesForAdmittedProposal(
  proposal: PlanProposal,
  allSkills: readonly PrivateSkill[],
  tools: readonly PlanningToolSummary[],
  sources: readonly UploadedSourceSummary[],
) {
  return planningCapabilitiesForSelectedSkills({
    selectedSkillIds: proposal.selectedSkillIds,
    availableSkills: allSkills,
    availableToolNames: tools.map((tool) => tool.name),
    availableTools: tools,
    sources,
  });
}

export function selectPlanningSkillRoles(
  skills: readonly PrivateSkill[],
  understanding: StructuredTaskUnderstanding,
  boundSkillIds: readonly string[],
  sources: readonly UploadedSourceSummary[] = [],
  memoryProjection?: PlanningMemoryProjection,
): PlanningSkillRoleSelection[] {
  if (skills.length === 0) return [];
  // The latest turn still drives ordinary relevance, but a Skill canonically
  // bound by an accepted prior step must remain available as a *candidate*.
  // The Planner LLM receives the full history and working set and decides
  // whether this turn actually continues that prior work.
  // Subject semantics decides domain relevance. Deliverable format is a
  // separate field below and must not make a generic report Skill appear more
  // relevant than the Skill that owns the requested analysis.
  const signal = normalizePlanningSignal(understanding.subject.text);
  // The output surface owns format selection. `task` has already removed
  // presentation format wording, so combining it with the dedicated format
  // field preserves artifact recall without handing that format to domain or
  // source-provider matching.
  const requestedFileFormats = new Set([
    understanding.format,
    ...(understanding.artifactTargets ?? []).map((target) => target.format),
    ...(understanding.deliverables ?? [])
      .filter((target) => target.surface === "workspace_artifact")
      .map((target) => target.format),
  ].filter((format): format is string => format !== undefined && format.length > 0)
    .map(canonicalArtifactFormatFamily));
  const artifactSignal = normalizePlanningSignal([
    understanding.deliverable.action !== "none" && understanding.deliverable.kind !== "none"
      ? `${understanding.deliverable.action} ${understanding.deliverable.kind}`
      : planningArtifactSignal(understanding.task),
    ...requestedFileFormats,
  ].join("\n"));
  const semanticSignal = normalizePlanningSignal([
    understanding.subject.text,
    understanding.task,
  ].join("\n"));
  // Skill relevance must use the same semantic intent classifier as planning.
  // A current-news request is source work even when it does not literally say
  // "source", "research", or "lookup".
  const sourceWorkRequested = understanding.evidence.need !== "none";
  const roleBySkillId = new Map<string, SelectedSkillRole>();
  const bound = new Set(boundSkillIds);
  const sourceKinds = sourceKindsFromUploadedSources(sources);
  const memorySuggestedSkillIds = planningMemorySuggestedSkillIds(memoryProjection);
  const roleEligibleSkills = skills.filter((skill) => {
    const selection = selectFirstRoundSkillRole(
      skill,
      semanticSignal,
      artifactSignal,
      exactSkillMention(artifactSignal, skill) || bound.has(skill.id),
      sourceKinds,
      sourceWorkRequested,
    );
    if (selection === undefined) return false;
    roleBySkillId.set(skill.id, selection);
    return true;
  });
  if (roleEligibleSkills.length === 0) return [];
  const exactMatches = roleEligibleSkills.filter((skill) => exactSkillMention(
    roleBySkillId.get(skill.id)?.role === "source_provider" ? signal : artifactSignal,
    skill,
 ));
  // An explicit source/domain task can legitimately have an exact artifact
  // Skill name in its delivery clause (for example, "... as PDF"). Do not
  // let that delivery-only match bypass the independent source surface.
  if (exactMatches.length > 0 && !sourceWorkRequested) {
    return expandRequiredPlanningSkills(exactMatches.slice(0, MAX_PLANNING_SKILLS).map((skill) => ({
      skill,
      selection: roleBySkillId.get(skill.id)!,
    })), skills);
  }
  const scored = roleEligibleSkills.map((skill, index) => ({
    skill,
    index,
    semanticAffinity: scorePlanningSkillSemanticAffinity(
      skill,
      signal,
      bound.has(skill.id),
      roleBySkillId.get(skill.id)?.role === "source_provider" ? new Set() : requestedFileFormats,
    ),
    score: scorePlanningSkill(
      skill,
      signal,
      bound.has(skill.id),
      roleBySkillId.get(skill.id)!.role,
      sourceKinds,
      requestedFileFormats,
    ) + (memorySuggestedSkillIds.has(skill.id) ? 2 : 0),
  }));
  // Artifact/source metadata establishes compatibility, not task relevance.
  // When at least one compatible Skill also matches the concrete request,
  // exclude metadata-only document/report builders so broad declarations do
  // not outrank the Skill that owns the requested operation or file format.
  const ranked = scored.some((entry) => entry.semanticAffinity > 0)
    ? scored.filter((entry) => entry.semanticAffinity > 0)
    : scored;
  ranked.sort((left, right) => right.score - left.score || left.index - right.index);
  const topScore = ranked[0]?.score ?? 0;
  if (topScore < MIN_PLANNING_SKILL_SCORE) {
    if (topScore < LOW_CONFIDENCE_PLANNING_SKILL_SCORE && isLowInformationPlanningSignal(signal)) return [];
    // Lexical ranking is a recall aid, not the final semantic authority. When
    // confidence is low but the request is substantive, expose a bounded set
    // of role-compatible summaries so the Planner can reason over descriptions
    // and intent examples. This avoids turning one tokenizer or domain glossary
    // into an irreversible no-Skill decision.
    const semanticReviewPool = [...scored]
      .sort((left, right) => right.score - left.score || left.index - right.index)
      .slice(0, MAX_SEMANTIC_REVIEW_SKILLS)
      .map((entry) => ({
        skill: entry.skill,
        selection: {
          ...roleBySkillId.get(entry.skill.id)!,
          reason: "Low-confidence lexical recall candidate; Planner must decide semantic relevance from the current goal and Skill intent examples.",
        },
      }));
    return expandRequiredPlanningSkills(semanticReviewPool, skills);
  }
  const secondScore = ranked[1]?.score ?? 0;
  const strongWinner = topScore - secondScore >= STRONG_WINNER_GAP;
  const candidates = ranked.filter((entry) => entry.score >= Math.max(MIN_PLANNING_SKILL_SCORE, topScore - 1));
  let selected = (strongWinner ? ranked.slice(0, 1) : candidates)
    .slice(0, MAX_PLANNING_SKILLS);
  // A source-grounded analysis that also asks for a file has two independent
  // work surfaces: the domain analysis and artifact delivery. A
  // `primary_builder` with `artifactKinds: ["none"]` owns the former, so do
  // not let the requested file type exclude it before Planner can compose
  // the leaves. It still needs concrete semantic affinity; this does not
  // turn every no-artifact Skill into a candidate for every report.
  const domainAnalysisCandidate = sourceWorkRequested
    ? scored
      .filter((entry) => {
        const metadata = entry.skill.agentLoop;
        return roleBySkillId.get(entry.skill.id)?.role === "primary_builder"
          && metadata?.artifactKinds.includes("none") === true
          && entry.semanticAffinity > 0;
      })
      .sort((left, right) => right.score - left.score || left.index - right.index)[0]
    : undefined;
  // Source recall is scored on the subject alone. An artifact-format bonus
  // must not evict the relevant source workflow from the Planner catalog.
  // A domain owner can acquire its own evidence; its declared companions are
  // expanded below without forcing an unrelated independent provider.
  const sourceProviderCandidate = sourceWorkRequested && domainAnalysisCandidate === undefined
    ? scored
      .filter((entry) => roleBySkillId.get(entry.skill.id)?.role === "source_provider"
        && entry.semanticAffinity >= MIN_PLANNING_SKILL_SCORE)
      .sort((left, right) => right.score - left.score || left.index - right.index)[0]
    : undefined;
  const outputArtifactCandidates = requestsArtifactBuild(artifactSignal)
    ? scored
      .filter((entry) => roleBySkillId.get(entry.skill.id)?.role === "primary_builder" && matchesRequestedArtifactKind(
        artifactSignal,
        new Set(entry.skill.agentLoop?.artifactKinds ?? []),
      ))
      .sort((left, right) => right.score - left.score || left.index - right.index)
    : [];
  // A delivery category is not a file format. Without a resolved format,
  // expose the compatible native workflows for Planner review rather than
  // turning a lexical winner for "document" into a Word-only catalog.
  const requiredOutputCandidates = outputArtifactCandidates.slice(0, requestedFileFormats.size === 0
    ? MAX_PLANNING_SKILLS - (domainAnalysisCandidate === undefined && sourceProviderCandidate === undefined ? 0 : 1)
    : 1);
  // Preserve both required work surfaces without exceeding the bounded
  // candidate budget. The lowest-ranked incidental candidate gives way to a
  // missing domain-analysis or output-artifact owner.
  // Acquisition may already belong to the domain workflow itself. Independent
  // providers compete through ordinary relevance ranking; a source_provider
  // role alone must not force a second source into every analysis. Declared
  // provider dependencies are expanded below regardless of their lexical rank.
  const requiredSurfaceCandidates = [domainAnalysisCandidate, sourceProviderCandidate, ...requiredOutputCandidates]
    .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined)
    .filter((entry, index, entries) => entries.findIndex((other) => other.skill.id === entry.skill.id) === index);
  if (requiredSurfaceCandidates.length > 0) {
    const requiredIds = new Set(requiredSurfaceCandidates.map((entry) => entry.skill.id));
    selected = [
      ...selected.filter((entry) => !requiredIds.has(entry.skill.id)).slice(0, MAX_PLANNING_SKILLS - requiredSurfaceCandidates.length),
      ...requiredSurfaceCandidates,
    ];
    const domainId = domainAnalysisCandidate?.skill.id;
    const outputIds = new Set(requiredOutputCandidates.map((entry) => entry.skill.id));
    if (requestsArtifactBuild(artifactSignal)) selected = selected.filter((entry) => {
      if (roleBySkillId.get(entry.skill.id)?.role !== "primary_builder") return true;
      if (entry.skill.id === domainId || outputIds.has(entry.skill.id)) return true;
      return matchesRequestedArtifactKind(
        artifactSignal,
        new Set(entry.skill.agentLoop?.artifactKinds ?? []),
      );
    });
  }
  if (requestsArtifactBuild(artifactSignal) && !explicitStylingRequested(artifactSignal)) {
    const hasPrimaryBuilder = selected.some((entry) => {
      const text = normalizePlanningSignal(`${entry.skill.name}\n${entry.skill.description}`);
      return !isStylingSupportSurface(text) && isPrimaryArtifactBuilderSkill(text);
    });
    if (hasPrimaryBuilder) {
      selected = selected.filter((entry) => {
        if (bound.has(entry.skill.id)) return true;
        const text = normalizePlanningSignal(`${entry.skill.name}\n${entry.skill.description}`);
        return !isStylingSupportSurface(text);
      });
    }
  }
  return expandRequiredPlanningSkills(
    selected.map((entry) => ({ skill: entry.skill, selection: roleBySkillId.get(entry.skill.id)! })),
    skills,
  );
}

/**
 * Skill cooperation is resolved from package metadata before planning. A
 * Planner may shape work, but it must not be responsible for remembering a
 * domain Skill's declared data provider.
 */
function expandRequiredPlanningSkills(
  initial: readonly PlanningSkillRoleSelection[],
  allSkills: readonly PrivateSkill[],
): PlanningSkillRoleSelection[] {
  const byName = new Map(allSkills.map((skill) => [skill.name, skill]));
  const selected = new Map(initial.map((item) => [item.skill.id, item]));
  const visit = (item: PlanningSkillRoleSelection): void => {
    for (const name of item.skill.agentLoop?.requiredSkillNames ?? []) {
      const companion = byName.get(name);
      if (companion === undefined) {
        throw new TypeError(`Skill ${item.skill.name} requires unavailable Skill ${name}`);
      }
      const existing = selected.get(companion.id);
      if (existing !== undefined) {
        // A source provider may also have been broadly eligible for the task.
        // Its declared domain dependency is the stronger ownership relation;
        // retain the one catalog entry but record that it serves this Skill.
        if (existing.companionForSkillId === undefined) {
          selected.set(companion.id, {
            ...existing,
            selection: {
              ...existing.selection,
              reason: `Required by selected Skill ${item.skill.name}.`,
            },
            companionForSkillId: item.skill.id,
          });
        }
        continue;
      }
      const role = companion.agentLoop?.roles.includes("source_provider") === true
        ? "source_provider"
        : "primary_builder";
      const next: PlanningSkillRoleSelection = {
        skill: companion,
        selection: {
          skillId: companion.id,
          role,
          reason: `Required by selected Skill ${item.skill.name}.`,
        },
        companionForSkillId: item.skill.id,
      };
      selected.set(companion.id, next);
      visit(next);
    }
  };
  for (const item of initial) visit(item);
  return [...selected.values()];
}

// This is a relevance prefilter, not a capability boundary. Keep enough
// close-scoring candidates for the Planner to resolve adjacent disciplines
// (for example, a web page can need frontend design as well as implementation).
const MAX_PLANNING_SKILLS = 5;
const MAX_SEMANTIC_REVIEW_SKILLS = 12;
const MIN_PLANNING_SKILL_SCORE = 2;
const LOW_CONFIDENCE_PLANNING_SKILL_SCORE = 1;
const STRONG_WINNER_GAP = 2;

function planningMemorySuggestedSkillIds(
  projection: PlanningMemoryProjection | undefined,
): ReadonlySet<string> {
  if (projection === undefined) return new Set();
  return new Set(
    projection.planningPriors.flatMap((prior) => prior.skillSuggestions ?? [])
      .filter((skillId): skillId is string => typeof skillId === "string" && skillId.length > 0),
  );
}

function selectFirstRoundSkillRole(
  skill: PrivateSkill,
  semanticSignal: string,
  artifactSignal: string,
  explicitlyRequested: boolean,
  sourceKinds: ReadonlySet<string>,
  sourceWorkRequested: boolean,
): SelectedSkillRole | undefined {
  const metadata = skill.agentLoop;
  if (explicitlyRequested) {
    const role = metadata?.roles.includes("primary_builder") ? "primary_builder"
      : metadata?.roles.includes("source_provider") ? "source_provider"
      : metadata?.roles.includes("qa") ? "qa" : "support";
    return { skillId: skill.id, role, reason: "Skill identity matches the requested surface or a prior binding; this is a planning candidate, not an explicit user selection or execution binding." };
  }
  if (metadata === undefined) return undefined;
  const roles = new Set(metadata.roles);
  const artifactKinds = new Set(metadata.artifactKinds);
  const sourceOnly = artifactKinds.size === 1 && artifactKinds.has("none");
  if (
    roles.has("primary_builder")
    && (
      explicitlyRequested
      // `artifactKinds: ["none"]` only says that the Skill does not write a
      // file. For source-grounded work it does not mean the Skill owns every
      // ordinary conversation answer; a non-source workflow can still use a
      // no-artifact primary builder as its direct owner.
      || (!sourceOnly && matchesRequestedArtifactKind(artifactSignal, artifactKinds))
      || (artifactKinds.has("none") && !sourceWorkRequested)
      // A format-specific native transformation can select its input owner
      // even when the prompt does not repeat the output format.
      || (isNativeArtifactTransformation(artifactSignal) && skillSourceKindsCompatible(metadata.sourceKinds, sourceKinds))
      // A non-artifact primary builder can own source-grounded domain work
      // that feeds a separately selected artifact builder. `none` is only a
      // delivery declaration, not broad relevance: require concrete task
      // affinity so every no-artifact Skill does not become a candidate for
      // every external lookup.
      || (artifactKinds.has("none") && sourceWorkRequested && hasMeaningfulPlanningSkillAffinity(skill, semanticSignal))
    )
  ) {
    return {
      skillId: skill.id,
      role: "primary_builder",
      reason: "Skill metadata declares primary_builder for the requested first-round artifact boundary.",
    };
  }
  if (
    roles.has("source_provider")
    && (sourceWorkRequested || explicitlyRequested)
    && (explicitlyRequested || skillSourceKindsCompatible(metadata.sourceKinds, sourceKinds))
    && ((metadata.intentExamples?.length ?? 0) === 0 || hasMeaningfulPlanningSkillAffinity(skill, semanticSignal))
  ) {
    return {
      skillId: skill.id,
      role: "source_provider",
      reason: sourceWorkRequested
        ? "Skill metadata declares source_provider for requested source-grounded work."
        : "Prior completed-plan binding keeps this source_provider available as a multi-turn continuation candidate; the Planner decides whether the latest turn continues it.",
    };
  }
  if (roles.has("support") && (explicitSupportSkillRequested(semanticSignal) || hasMeaningfulPlanningSkillAffinity(skill, semanticSignal))) {
    return {
      skillId: skill.id,
      role: "support",
      reason: "The user explicitly requested a support capability declared by Skill metadata.",
    };
  }
  if (roles.has("qa") && (explicitQaSkillRequested(semanticSignal) || hasMeaningfulPlanningSkillAffinity(skill, semanticSignal))) {
    return {
      skillId: skill.id,
      role: "qa",
      reason: "The user explicitly requested a QA capability declared by Skill metadata.",
    };
  }
  return undefined;
}

function hasMeaningfulPlanningSkillAffinity(skill: PrivateSkill, signal: string): boolean {
  // A single generic token such as "company" or "report" is not enough to
  // turn a no-artifact primary builder into a domain owner. The normal
  // scoring path remains intentionally permissive for recall; this gate only
  // prevents metadata compatibility from manufacturing a role candidate.
  if (exactSkillMention(signal, skill)) return true;
  // A primary builder that declares representative task phrasings has made
  // its operation boundary explicit. Use that boundary here: a subject word
  // (for example, an industry mentioned only to provide context) must not
  // select a specialized analysis workflow unless the requested operation
  // also resembles one of the workflow's declared intents. Intent examples
  // remain Planner context for the final choice; this is only the narrow
  // guard that prevents a no-artifact primary builder from becoming eligible
  // for every source-grounded conversation lookup.
  const intentExamples = skill.agentLoop?.intentExamples ?? [];
  if (intentExamples.length > 0) {
    const signalTokens = new Set(tokenizePlanningSignal(signal));
    // Source-independent methods can be recalled by their requested operation.
    // Source-bound domain workflows need corroborating subject coverage.
    if ((skill.agentLoop?.sourceKinds.length ?? 0) === 0) return intentExamples.some(example => tokenizePlanningSignal(example)
      .some(token => signalTokens.has(token) && !GENERIC_PRIMARY_BUILDER_AFFINITY_TOKENS.has(token)));
    return intentExamples.some(example => {
      const matches = tokenizePlanningSignal(example).filter(token => signalTokens.has(token)
        && !GENERIC_PRIMARY_BUILDER_AFFINITY_TOKENS.has(token));
      // Substrings of the same phrase are one lexical observation, not
      // independent evidence of workflow relevance. A short shared word
      // alone cannot assign a domain owner; retain substantive phrases or
      // multiple independent anchors within one declared task example.
      const anchors = matches.filter(token => !matches.some(other => other !== token && other.includes(token)));
      return anchors.some(token => token.length >= 4) || anchors.length >= 2;
    });
  }
  const skillTokens = new Set(tokenizePlanningSignal(planningSkillSemanticText(skill)));
  return tokenizePlanningSignal(signal).some((token) =>
    !GENERIC_PRIMARY_BUILDER_AFFINITY_TOKENS.has(token) && skillTokens.has(token)
  );
}

const GENERIC_PRIMARY_BUILDER_AFFINITY_TOKENS = new Set([
  "company", "companies", "enterprise", "organization", "business", "report", "analysis", "information", "data",
  "公司", "企业", "组织", "业务", "报告", "分析", "信息", "数据", "查询", "解释", "说明", "什么",
]);

function planningArtifactSignal(taskInput: string): string {
  return taskInput.trim();
}

function isNativeArtifactTransformation(signal: string): boolean {
  return classifyTaskIntent({ objective: signal }).artifactAction === "transform";
}

function matchesRequestedArtifactKind(signal: string, artifactKinds: ReadonlySet<string>): boolean {
  if (artifactKinds.has("none") && !requestsArtifactBuild(signal)) return true;
  const requested = requestedArtifactKinds(signal);
  if (requested.size === 0) return artifactKinds.size === 0;
  for (const kind of requested) {
    if (artifactKinds.has(kind)) return true;
  }
  return false;
}

function requestedArtifactKinds(signal: string): Set<string> {
  return requestedArtifactKindsFromIntent(signal);
}

function requestsSourceWork(signal: string): boolean {
  return /(?:source|research|lookup|query|cite|citation|standard|policy|regulation|rating|certification|api|database|来源|调研|检索|查询|引用|标准|政策|法规|评级|认证|出处|接口|数据源)/iu.test(signal);
}

function explicitSupportSkillRequested(signal: string): boolean {
  return /(?:support skill|theme|styling|palette|font|visual identity|辅助技能|支撑技能|主题|样式|配色|字体|视觉规范)/iu.test(signal);
}

function explicitQaSkillRequested(signal: string): boolean {
  return /(?:qa skill|quality assurance|independent qa|acceptance|review|audit|验收技能|质检技能|独立验收|质量审查|审计)/iu.test(signal);
}

function exactSkillMention(signal: string, skill: PrivateSkill): boolean {
  const normalizedName = skill.name.toLowerCase();
  const humanizedName = normalizedName.replace(/-/g, " ");
  return signal.includes(normalizedName) || signal.includes(humanizedName);
}

function scorePlanningSkill(
  skill: PrivateSkill,
  signal: string,
  bound: boolean,
  selectedRole: SelectedSkillRole["role"],
  sourceKinds: ReadonlySet<string>,
  requestedFileFormats: ReadonlySet<string>,
): number {
  const semanticFormats = selectedRole === "source_provider" ? new Set<string>() : requestedFileFormats;
  let score = scorePlanningSkillSemanticAffinity(skill, signal, bound, semanticFormats);
  const text = planningSkillSemanticText(skill);
  if (requestsArtifactBuild(signal)) {
    if (matchesRequestedArtifactKind(signal, new Set(skill.agentLoop?.artifactKinds ?? []))) score += 4;
    if (isPrimaryArtifactBuilderSkill(text)) score += 3;
    if (isStylingSupportSkill(text) && !explicitStylingRequested(signal)) score -= 4;
  }
  // Source compatibility may rank source providers because their job is to
  // acquire the bound input. It must never rank a primary builder: the current
  // goal and requested output own that selection, not the uploaded format.
  if (selectedRole === "source_provider" && !bound && !exactSkillMention(signal, skill) && sourceKinds.size > 0) {
    const skillSourceKinds = skill.agentLoop?.sourceKinds ?? [];
    if (skillSourceKinds.some((kind) => sourceKinds.has(kind))) {
      score += 3;
    } else if (skillSourceKinds.length > 0) {
      score -= 5;
    }
  }
  return score;
}

function scorePlanningSkillSemanticAffinity(
  skill: PrivateSkill,
  signal: string,
  bound: boolean,
  requestedFileFormats: ReadonlySet<string>,
): number {
  const text = planningSkillSemanticText(skill);
  const signalTokens = tokenizePlanningSignal(signal);
  const textTokens = new Set(tokenizePlanningSignal(text));
  let score = bound ? 5 : 0;
  for (const alias of planningSkillAliases(skill)) {
    if (alias.length > 0 && signal.includes(alias)) score += alias.length >= 6 ? 4 : 3;
  }
  let tokenOverlapScore = 0;
  for (const token of signalTokens) {
    if (!textTokens.has(token)) continue;
    tokenOverlapScore += token.length >= 6 ? 2 : 1;
  }
  score += Math.min(tokenOverlapScore, 8);
  score += scoreCjkSubphrases(signalTokens, textTokens);
  if (exactSkillMention(signal, skill)) score += 8;
  for (const format of requestedFileFormats) {
    score += scorePlanningFileFormatOwnership(skill, text, format);
  }
  if (signal.includes("海报") && text.includes("poster")) score += 3;
  if (signal.includes("设计") && text.includes("design")) score += 2;
  if (signal.includes("演示") && text.includes("presentation")) score += 2;
  if (signal.includes("pdf") && text.includes("pdf")) score += 2;
  if (signal.includes("html") && text.includes("html")) score += 2;
  if (signal.includes("web") && text.includes("web")) score += 2;
  if (signal.includes("ppt") && text.includes("slide")) score += 2;
  if (requestsHtmlPresentation(signal)) {
    if (isHtmlArtifactBuilderSkill(text)) score += 6;
    if (isPresentationBuilderSkill(text)) score += 3;
  }
  return score;
}

function scorePlanningFileFormatOwnership(
  skill: PrivateSkill,
  skillText: string,
  format: string,
): number {
  if (canonicalArtifactFormatFamily(skill.name) === format) return 12;
  if (format === "word") {
    return /(?:^|[^a-z0-9])(?:\.?docx?|word)(?:$|[^a-z0-9])/iu.test(skillText) ? 6 : 0;
  }
  const escaped = format.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^a-z0-9])\\.?${escaped}(?:$|[^a-z0-9])`, "iu").test(skillText) ? 6 : 0;
}

function skillSourceKindsCompatible(
  skillSourceKinds: readonly string[],
  sourceKinds: ReadonlySet<string>,
): boolean {
  if (sourceKinds.size === 0 || skillSourceKinds.length === 0) return true;
  return skillSourceKinds.some((kind) => sourceKinds.has(kind));
}

function sourceKindsFromUploadedSources(sources: readonly UploadedSourceSummary[]): Set<string> {
  const kinds = new Set<string>();
  for (const source of sources) {
    if (source.status !== "ready") continue;
    const extension = source.extension.toLowerCase();
    const mimeType = source.mimeType.toLowerCase();
    const name = source.originalName.toLowerCase();
    if (
      [".xlsx", ".xlsm", ".xls", ".csv", ".tsv", ".json"].includes(extension)
      || /(?:spreadsheet|excel|csv|json|tab-separated|comma-separated)/iu.test(mimeType)
    ) {
      kinds.add("dataset");
    }
    if (
      [".docx", ".doc", ".pdf", ".md", ".markdown", ".txt"].includes(extension)
      || /(?:wordprocessingml|msword|pdf|markdown|plain)/iu.test(mimeType)
    ) {
      kinds.add("document");
    }
    if (extension === ".sql" || /(?:database|sql|sqlite)/iu.test(mimeType) || /\.(?:sqlite|db)$/iu.test(name)) {
      kinds.add("database");
    }
  }
  return kinds;
}

function requestsHtmlPresentation(signal: string): boolean {
  return /(?:\bhtml[-_ ]?ppt\b|\bhtml[-_ ]?(?:presentation|slides?|deck)\b|\b(?:presentation|slides?|deck)[-_ ]?html\b|html.{0,24}(?:演示|课件|幻灯片)|(?:演示|课件|幻灯片).{0,24}html)/iu.test(signal);
}

function requestsArtifactBuild(signal: string): boolean {
  return requestsArtifactBuildFromIntent(signal);
}

function explicitStylingRequested(signal: string): boolean {
  return /(?:\b(?:theme|style|styling|visual|palette|font|brand|polish|design)\b|主题|样式|视觉|配色|字体|品牌|美化|排版|设计)/iu.test(signal);
}

function isHtmlArtifactBuilderSkill(text: string): boolean {
  return /(?:html artifacts?|single html|frontend|react|vite|tailwind|网页|页面)/iu.test(text)
    && /(?:build|create|generate|produce|bundle|artifact|构建|创建|生成|产物)/iu.test(text);
}

function isPresentationBuilderSkill(text: string): boolean {
  return /(?:presentation-skill|powerpoint|pptx|slide[- ]?deck|deck builder|presentation generator|slides?|演示文稿|幻灯片)/iu.test(text)
    && /(?:build|create|generate|produce|render|export|editable|构建|创建|生成|渲染|导出)/iu.test(text);
}

function isPrimaryArtifactBuilderSkill(text: string): boolean {
  return isHtmlArtifactBuilderSkill(text)
    || isPresentationBuilderSkill(text)
    || /(?:build-dashboard|dashboard|report|document|pdf|docx?|word|xlsx|canvas|image|visual|poster|artwork|artifact).{0,160}(?:build|create|generate|produce|render|export|write|design|构建|创建|生成|渲染|导出|写入|设计)/iu.test(text)
    || /(?:build|create|generate|produce|render|export|write|design|构建|创建|生成|渲染|导出|写入|设计).{0,160}(?:canvas|image|visual|poster|artwork|artifact|dashboard|report|document|pdf|docx?|word|xlsx)/iu.test(text);
}

function isStylingSupportSkill(text: string): boolean {
  return isStylingSupportSurface(text)
    && !isHtmlArtifactBuilderSkill(text)
    && !isPresentationBuilderSkill(text);
}

function isStylingSupportSurface(text: string): boolean {
  return /(?:theme-factory|theme|styling|palette|font|color|visual identity|主题|样式|配色|字体)/iu.test(text)
    && /(?:apply|styling|style|choose|colors|fonts|应用|选择|配色|字体)/iu.test(text);
}

function planningSkillAliases(skill: PrivateSkill): string[] {
  const aliases = [
    skill.name,
    skill.name.replace(/-/g, " "),
    ...extractTriggerAliases(skill.description),
    ...(skill.agentLoop?.semanticTags ?? []),
  ];
  return [...new Set(aliases.map(normalizePlanningSignal).filter(Boolean))];
}

function planningSkillSemanticText(skill: PrivateSkill): string {
  return normalizePlanningSignal([
    skill.name,
    skill.description,
    ...(skill.agentLoop?.semanticTags ?? []),
    ...(skill.agentLoop?.intentExamples ?? []),
  ].join("\n"));
}

function extractTriggerAliases(description: string): string[] {
  const aliases: string[] = [];
  const triggerPattern = /(?:触发词|trigger(?:s)?|aliases?)[:：]([^。.;\n]+)/gi;
  for (const match of description.matchAll(triggerPattern)) {
    aliases.push(
      ...match[1]
        .split(/[、,，;；]+/)
        .map((item) => item.trim())
        .filter(Boolean),
    );
  }
  return aliases;
}

function scoreCjkSubphrases(signalTokens: readonly string[], textTokens: ReadonlySet<string>): number {
  const signalCjkTokens = signalTokens.filter(isCjkToken);
  if (signalCjkTokens.length === 0) return 0;
  const textCjkTokens = [...textTokens].filter(isCjkToken);
  let score = 0;
  for (const signalToken of signalCjkTokens) {
    for (const textToken of textCjkTokens) {
      const length = longestCommonCjkSubstringLength(signalToken, textToken);
      if (length >= 4) {
        score += 2;
        break;
      }
      if (length >= 2) {
        score += 1;
        break;
      }
    }
  }
  return Math.min(score, 4);
}

function isCjkToken(token: string): boolean {
  return /[\u4e00-\u9fff]/.test(token);
}

function longestCommonCjkSubstringLength(left: string, right: string): number {
  let best = 0;
  for (let start = 0; start < left.length; start += 1) {
    for (let end = start + 2; end <= left.length; end += 1) {
      const phrase = left.slice(start, end);
      if (!isCjkToken(phrase) || !right.includes(phrase)) continue;
      best = Math.max(best, phrase.length);
    }
  }
  return best;
}

function normalizePlanningSignal(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

const cjkPlanningStopwords = new Set([
  "查询", "了解", "相关", "信息", "这个", "那个", "哪些", "什么", "怎么",
  "为什么", "一下", "进行", "需要", "帮我", "请问",
]);

const cjkPlanningSegmenter = typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter("zh", { granularity: "word" })
  : undefined;

function tokenizePlanningSignal(value: string): string[] {
  const stopwords = new Set([
    "the", "and", "for", "with", "from", "into", "this", "that", "you", "your",
    "please", "help", "need", "make", "create", "build", "task", "work", "more",
    "a", "an", "to", "of", "in", "on", "at", "by", "or", "is", "are", "be",
  ]);
  const tokens: string[] = [];
  for (const rawToken of value.match(/[\u3400-\u9fff]+|[\p{L}\p{N}]+/gu) ?? []) {
    const token = rawToken.trim();
    if (token.length === 0) continue;
    if (/[\u4e00-\u9fff]/.test(token)) {
      tokens.push(token, ...extractCjkPlanningPhrases(token));
      continue;
    }
    if (token.length <= 2 || stopwords.has(token)) continue;
    tokens.push(token);
  }
  return [...new Set(tokens)];
}

function extractCjkPlanningPhrases(token: string): string[] {
  const phrases: string[] = [];
  for (const run of token.match(/[\u4e00-\u9fff]+/gu) ?? []) {
    phrases.push(run);
    const words = segmentCjkPlanningWords(run);
    phrases.push(...words);
    for (let start = 0; start < words.length; start += 1) {
      for (let size = 2; size <= 4 && start + size <= words.length; size += 1) {
        phrases.push(words.slice(start, start + size).join(""));
      }
    }
    // Intl.Segmenter is intentionally dictionary-light and can split domain
    // terms into single characters. Character n-grams preserve neutral lexical
    // evidence without teaching Runtime that any particular term owns a domain.
    for (let size = 2; size <= 3; size += 1) {
      for (let start = 0; start + size <= run.length; start += 1) {
        phrases.push(run.slice(start, start + size));
      }
    }
  }
  return [...new Set(phrases.filter(isInformativeCjkPlanningPhrase))];
}

function isLowInformationPlanningSignal(signal: string): boolean {
  const compact = signal.replace(/[\s。.!！?？,，;；]+/gu, "");
  return /^(?:继续|继续处理|接着|接着做|好的?|可以|行|嗯|收到|ok|okay|continue|goon)$/iu.test(compact);
}

function segmentCjkPlanningWords(run: string): string[] {
  if (cjkPlanningSegmenter === undefined) return [];
  const words: string[] = [];
  for (const segment of cjkPlanningSegmenter.segment(run)) {
    if (!segment.isWordLike) continue;
    const word = segment.segment.trim();
    if (word.length > 0) words.push(word);
  }
  return words;
}

function isInformativeCjkPlanningPhrase(phrase: string): boolean {
  return phrase.length >= 2 && !cjkPlanningStopwords.has(phrase);
}

class ActionTrackedModel implements ModelAdapter {
  readonly limits: ModelAdapter["limits"];
  readonly completedExchangePolicy: ModelAdapter["completedExchangePolicy"];
  readonly reasoningHistoryPolicy: ModelAdapter["reasoningHistoryPolicy"];
  readonly completeTimeoutMs: number;
  readonly operationTimeoutMs: number;
  readonly reasoningVisibility: "visible" | "hidden" | undefined;
  private readonly model: ModelAdapter;
  private readonly actions: RuntimeActionRepository;
  private readonly runId: string;
  private readonly scope: () => { planId?: string; stepId?: string };
  private readonly runtimeClock: RuntimeClock;
  private temporalScope?: ResolvedTemporalScope;
  private recurringTime?: RecurringTimeCondition;
  private pendingTemporalRequirements?: readonly PendingTemporalRequirement[];
  private decisionObligations?: import("../planning/contracts.ts").DeferredDecisionObligation[];
  private preparedRequestObserver?: (invocation: ModelInvocation, actionId: string, purpose?: unknown) => Promise<void>;

  observePreparedRequests(observer: (invocation: ModelInvocation, actionId: string, purpose?: unknown) => Promise<void>): void {
    this.preparedRequestObserver = observer;
  }


  constructor(
    model: ModelAdapter,
    actions: RuntimeActionRepository,
    runId: string,
    scope: () => { planId?: string; stepId?: string },
    runtimeClock: RuntimeClock = createRuntimeClock(),
    temporalScope?: ResolvedTemporalScope,
    recurringTime?: RecurringTimeCondition,
  ) {
    this.model = model;
    this.actions = actions;
    this.runId = runId;
    this.scope = scope;
    this.runtimeClock = runtimeClock;
    this.temporalScope = temporalScope;
    this.recurringTime = recurringTime;
    this.limits = model.limits;
    this.completedExchangePolicy = model.completedExchangePolicy;
    this.reasoningHistoryPolicy = model.reasoningHistoryPolicy;
    this.completeTimeoutMs = model.completeTimeoutMs ?? model.operationTimeoutMs ?? 120_000;
    this.operationTimeoutMs = model.operationTimeoutMs ?? 120_000;
    this.reasoningVisibility = model.reasoningVisibility;
  }

  estimateInputTokens(invocation: ModelInvocation): number | undefined {
    return estimateModelInputTokens(this.model, withRuntimeClock(invocation, this.runtimeClock, this.temporalScope, this.recurringTime, this.pendingTemporalRequirements, this.decisionObligations));
  }

  requestLogContext(invocation: ModelInvocation, stream: boolean): ModelRequestLogContext | undefined {
    return this.model.requestLogContext?.(withRuntimeClock(invocation, this.runtimeClock, this.temporalScope, this.recurringTime, this.pendingTemporalRequirements, this.decisionObligations), stream);
  }

  setTemporalScope(scope: ResolvedTemporalScope | undefined, recurringTime?: RecurringTimeCondition, pending?: readonly PendingTemporalRequirement[], obligations?: readonly import("../planning/contracts.ts").DeferredDecisionObligation[]): void { this.temporalScope = scope; this.recurringTime = recurringTime; this.pendingTemporalRequirements = pending; this.decisionObligations = obligations === undefined ? undefined : [...obligations]; }

  complete(invocation: ModelInvocation, signal?: AbortSignal): Promise<ModelResponse> {
    invocation = withRuntimeClock(invocation, this.runtimeClock, this.temporalScope, this.recurringTime, this.pendingTemporalRequirements, this.decisionObligations);
    const scope = this.scope();
    const requestId = invocation.runId;
    let actionId: string | undefined;
    return this.actions.execute({
      runId: this.runId,
      planId: scope.planId,
      stepId: scope.stepId,
      kind: actionKindForPhase(invocation.phase),
      replayPolicy: "safe",
      deadlineMs: this.completeTimeoutMs + 15_000,
      metadata: { phase: invocation.phase, requestId },
      onDispatched: action => { actionId = action.id; },
    }, async () => {
      if (actionId !== undefined) await this.preparedRequestObserver?.(invocation, actionId);
      const response = await this.model.complete(invocation, signal);
      throwIfAbortSignal(signal);
      return response;
    });
  }

  completeWithRequestTelemetry(
    invocation: ModelInvocation,
    emit: (event: RuntimeEvent) => Promise<void>,
    base: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<ModelResponse> {
    invocation = withRuntimeClock(invocation, this.runtimeClock, this.temporalScope, this.recurringTime, this.pendingTemporalRequirements, this.decisionObligations);
    const scope = this.scope();
    const requestId = invocation.runId;
    let action: RuntimeActionRecord | undefined;
    return this.actions.execute({
      runId: this.runId,
      planId: scope.planId,
      stepId: scope.stepId,
      kind: actionKindForPhase(invocation.phase),
      replayPolicy: "safe",
      deadlineMs: this.completeTimeoutMs + 15_000,
      metadata: { phase: invocation.phase, purpose: base.purpose, requestId },
      onDispatched: (dispatched) => { action = dispatched; },
    }, async () => {
      if (action === undefined) throw new Error("Model Action was not dispatched");
      const dispatchedAction = action;
      await this.preparedRequestObserver?.(invocation, dispatchedAction.id, base.purpose);
      return await withRuntimePerformanceContext({ requestId: dispatchedAction.id }, async () =>
        await completeWithRequestTelemetry({
          model: this.model,
          invocation,
          emit,
          signal,
          base: {
            ...base,
            requestId,
            actionId: dispatchedAction.id,
            ...(dispatchedAction.deadlineAt === undefined ? {} : { actionDeadlineAt: dispatchedAction.deadlineAt }),
          },
        }));
    });
  }

  streamComplete(
    invocation: ModelInvocation,
    sink: ModelStreamSink,
    signal?: AbortSignal,
  ): Promise<ModelResponse> {
    invocation = withRuntimeClock(invocation, this.runtimeClock, this.temporalScope, this.recurringTime, this.pendingTemporalRequirements, this.decisionObligations);
    const scope = this.scope();
    const stream = this.model.streamComplete;
    const requestId = invocation.runId;
    let actionId: string | undefined;
    return this.actions.execute({
      runId: this.runId,
      planId: scope.planId,
      stepId: scope.stepId,
      kind: actionKindForPhase(invocation.phase),
      replayPolicy: "safe",
      deadlineMs: (stream === undefined ? this.completeTimeoutMs : this.operationTimeoutMs) + 15_000,
      metadata: { phase: invocation.phase, requestId },
      onDispatched: action => { actionId = action.id; },
    }, async () => {
      if (actionId !== undefined) await this.preparedRequestObserver?.(invocation, actionId);
      const response = await withRuntimePerformanceContext({ requestId: currentRuntimePerformanceContext()?.actionId }, async () =>
        stream === undefined
          ? await this.model.complete(invocation, signal)
          : await stream.call(this.model, invocation, sink, signal));
      throwIfAbortSignal(signal);
      return response;
    });
  }
}

function throwIfAbortSignal(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw new AppError("CANCELLED", "Run was cancelled", 409);
}

function toolActionDeadlineMs(executionTimeoutMs: number | undefined): number {
  return (executionTimeoutMs ?? 120_000) + TOOL_ACTION_COMMIT_GRACE_MS;
}

function actionKindForPhase(phase: RuntimeContextSnapshot["phase"]): Exclude<RuntimeActionRecord["kind"], "recovery_review"> {
  if (phase === "planning") return "planning";
  if (phase === "assessment") return "assessment";
  if (phase === "compaction") return "compaction";
  return "model_turn";
}

function toolSummaries(
  tools: readonly RuntimeTool<unknown>[],
  allowedToolNames: ReadonlySet<string>,
): PlanningToolSummary[] {
  return tools
    .filter((tool) => allowedToolNames.has(tool.name))
    .map((tool) => ({
      name: tool.name,
      description: tool.description,
      ...(tool.effect === undefined ? {} : { effect: tool.effect }),
      dangerous: DANGEROUS_COMPUTER_TOOL_NAMES.has(tool.name),
      ...(tool.source === undefined ? {} : { source: tool.source }),
      ...(tool.artifactVerification === undefined ? {} : { artifactVerification: tool.artifactVerification }),
    }))
    .sort((left, right) => left.name.localeCompare(right.name, "en"));
}

async function planningWorkspaceFacts(
  workspaceRoot: string,
  visibleDirectories: readonly VisibleDirectoryGrant[],
  conversationId: string | undefined,
  sources: readonly UploadedSourceSummary[] = [],
): Promise<PlanningWorkspaceFacts> {
  try {
    const entries = await fs.readdir(workspaceRoot, { withFileTypes: true });
    const names = entries
      .map((entry) => entry.isDirectory() ? `${entry.name}/` : entry.name)
      .sort((left, right) => left.localeCompare(right, "en"))
      .slice(0, 20);
    return {
      schema: "planning.workspaceFacts/v1",
      kind: conversationId === undefined ? "workspace_root" : "conversation_workspace",
      rootLabel: conversationId === undefined ? "configured workspace root" : "conversation workspace",
      state: entries.length === 0 ? "empty" : "has_entries",
      entryCount: entries.length,
      sampleEntries: names,
      visibleDirectoryCount: visibleDirectories.length,
      sourceCount: sources.length,
      guidance: entries.length === 0 && visibleDirectories.length === 0 && sources.length === 0
        ? "The workspace is empty and has no visible external directories or uploaded sources. Do not create a workspace inspection Plan step unless the user asks to inspect an existing project; plan direct artifact creation when file-writing tools are available."
        : "Use these workspace facts as planning context. Create an inspection Plan step only when existing files or visible directories must be understood to satisfy the user request.",
    };
  } catch (error) {
    return {
      schema: "planning.workspaceFacts/v1",
      kind: conversationId === undefined ? "workspace_root" : "conversation_workspace",
      rootLabel: conversationId === undefined ? "configured workspace root" : "conversation workspace",
      state: "unavailable",
      visibleDirectoryCount: visibleDirectories.length,
      sourceCount: sources.length,
      guidance: `Workspace facts could not be read before planning: ${error instanceof Error ? error.message : "unknown error"}. Create an inspection step only if the user request depends on workspace contents.`,
    };
  }
}

async function commitCompletedPlan(
  terminal: TerminalCommitter,
  assessments: readonly SkillComplianceAssessment[],
  plan: ExecutionPlan,
  runId: string,
  output: string,
): Promise<string> {
  const reasonCode = completionCaveatReasonCode(plan, assessments);
  if (reasonCode === undefined) {
    await terminal.commitCompleted(runId, plan.id, output);
    return "plan_assessed_and_completed";
  }
  await terminal.commitCompletedWithCaveats(runId, plan.id, output, reasonCode);
  return reasonCode;
}

export function completionCaveatReasonCode(
  plan: ExecutionPlan,
  assessments: readonly SkillComplianceAssessment[],
): string | undefined {
  // TerminalCommitter evaluates only executable (non-retired) leaf steps.
  // Keep reason selection on that same authority set so a caveat left on a
  // retired step cannot force a caveated commit after a repair leaf succeeds.
  const activeSteps = activeLeafSteps(plan);
  const activeStepIds = new Set(activeSteps.map((step) => step.id));
  if (activeSteps.some((step) => step.evidence?.completionCaveat?.reason === "repair_limit")) {
    return "completed_with_repair_limit_caveat";
  }
  if (activeSteps.some((step) => step.evidence?.completionCaveat?.reason === "evidence_boundary")) {
    return "completed_with_evidence_boundary";
  }
  const latestByStep = new Map<string, SkillComplianceAssessment>();
  for (const assessment of assessments) {
    if (activeStepIds.has(assessment.stepId)) latestByStep.set(assessment.stepId, assessment);
  }
  if ([...latestByStep.values()].some((assessment) =>
    assessment.skills.some((skill) => skill.status === "process_caveat")
  )) {
    return "completed_with_process_caveat";
  }
  if ([...latestByStep.values()].some((assessment) =>
    assessment.skills.some((skill) => skill.status === "skipped_unavailable")
  )) {
    return "completed_with_deferred_validation";
  }
  if ([...latestByStep.values()].some((assessment) =>
    assessment.decisionBindings?.some((binding) => binding.status === "conflict" && !binding.blocking)
  )) {
    return "completed_with_decision_binding_conflict";
  }
  if ([...latestByStep.values()].some((assessment) =>
    assessment.criteria.some((criterion) => (criterion.status === "unverified" || criterion.status === "conflict") && !criterion.blocking)
  )) {
    return "completed_with_unverified_quality";
  }
  return undefined;
}

function requiresEvidenceProgressAfterAssessment(
  assessment: SkillComplianceAssessment,
): boolean {
  return assessment.assessmentMethod === "model"
    && !assessment.approved
    && assessment.failedBoundary?.suggestedRepairShape === "repair_leaf"
    && ((assessment.failedBoundary?.missingEvidenceKinds.length ?? 0) > 0
      || assessment.failedBoundary?.repairPrerequisite === "new_observation"
      || assessment.failedBoundary?.repairPrerequisite === "external_change");
}

function stepNeedsReusableSourceEvidence(step: ExecutionPlan["steps"][number]): boolean {
  const requiredKinds = step.evidenceContract?.requiredKinds ?? [];
  return requiredKinds.some((kind) =>
    kind === "source_summary"
    || kind === "source_urls"
    || kind === "schema_summary"
    || kind === "record_counts"
    || kind === "table_coverage"
    || kind === "structured_extraction_artifact"
    || kind === "explicit_caveats"
  );
}

/**
 * Extra tool-enabled steps granted to file-producing Skills after the agent's
 * primary `maxSteps` budget. A generative workflow (write script → run render →
 * verify output) is routinely one render call away when the budget runs out;
 * this grace keeps the chain advancing to a real artifact instead of forcing a
 * premature convergence candidate.
 */
/** Default additional model-turn budget for a file-producing Plan step. */
export const DEFAULT_FILE_OUTPUT_CONVERGENCE_GRACE_STEPS = 12;
const CANDIDATE_REPAIR_GRACE_STEPS = 4;
const MAX_WEB_SEARCHES_PER_PLAN_STEP = 3;
const SOURCE_SUMMARY_CONVERGENCE_MAX_OUTPUT_TOKENS = 4_096;
const SOURCE_SUMMARY_CONVERGENCE_PROMPT = [
  "<runtime_source_summary_convergence>",
  "This is the final model step for a source/fact acquisition leaf.",
  "Prepare a completion candidate from existing evidence. The exposed Run-authorized tools remain available for a targeted missing fact or an exact Result read; receipt readiness does not establish factual coverage.",
  "Use only the canonical tool evidence already present in the conversation.",
  "Return one concise JSON object with schema agentloop.sourceSummaryCandidate/v1.",
  "Required keys: schema, coveredTopics, facts, missingOrUnverified, recommendedNextStep.",
  "coveredTopics must contain at most 5 short strings.",
  "facts must contain at most 6 objects with claim, sourceRefs, and confidence.",
  "Each claim must be at most 160 Chinese characters or 80 English words.",
  "Use sourceRefs/toolCallIds instead of raw excerpts. Put unknown or weakly supported items in missingOrUnverified.",
  "Structured projections preserve source windows and content references. Preserved evidence does not mean omitted facts were read or verified. Never infer absent or contradicted facts from memory, search snippets, or a rejected draft.",
  "Do not wrap the JSON in markdown fences.",
  "Do not write the final user-facing report here; produce a bounded source summary for the next Plan leaf.",
  "Avoid repeating complete reads. When the current facts are sufficient, submit the candidate instead of doing later-step work.",
  "</runtime_source_summary_convergence>",
].join("\n");
const SOURCE_EVIDENCE_DELIVERY_CONVERGENCE_PROMPT = [
  "<runtime_source_evidence_convergence>",
  "Prepare the requested answer from existing evidence. The exposed Run-authorized tools remain available for a targeted missing fact or exact Result read.",
  "Receipts establish acquisition, not factual correctness or complete coverage.",
  "Use only the canonical tool evidence already present in the conversation.",
  "Use actual readable source text for exact or current facts. Do not invent absent names, dates, or values, and do not treat search snippets or rejected drafts as verification. State any missing or conflicting facts explicitly.",
  "Produce the requested user-facing answer for the current Plan step, with explicit caveats for any missing or unverified facts.",
  "Do not call read_source again for chunks already covered.",
  "This response is only a candidate: the independent assessor and Terminal Committer remain authoritative.",
  "</runtime_source_evidence_convergence>",
].join("\n");
function stepRequiresFileOutput(step: ExecutionPlan["steps"][number]): boolean {
  if (step.role === "fact_acquisition") return false;
  // Tools describe how work can execute, not what the user must receive.
  // A source Skill may run a script, and a file may only be a process artifact.
  // Every consumer (loop policy, semantic frame, recovery and assessment) must
  // use the same admitted artifact targets/evidence boundary.
  if ((step.executionBinding.artifactTargets?.length ?? 0) > 0) return true;
  const requiredKinds = step.evidenceContract?.requiredKinds ?? [];
  return requiredKinds.some((kind) =>
    kind === "artifact_path"
    || kind === "artifact_non_empty"
    || kind === "artifact_openable"
    || kind === "format_matches_request"
    || kind === "artifact_acceptance"
  );
}

function stepCanConvergeFromLookupEvidence(step: ExecutionPlan["steps"][number]): boolean {
  const resolvedToolNames = stepResolvedToolNames(step);
  return resolvedToolNames.length > 0
    && resolvedToolNames.every((name) => isLookupToolName(name));
}

function shouldConvergeAfterLookupEvidence(
  step: ExecutionPlan["steps"][number],
  context: ToolStepConvergenceContext,
  sources: readonly UploadedSourceSummary[] = [],
): { converge: boolean; reason?: string } {
  // A fact-acquisition step may carry workspace-write capability solely because
  // its authorized extractor materializes a durable evidence artifact.  That
  // capability must not prevent convergence once a complete, structured
  // extraction receipt exists: continuing to offer the full tool catalog lets
  // the model re-read the same source instead of persisting a cross-turn
  // source-summary candidate.
  const sourceSummaryCandidateStep = stepAllowsSourceSummaryCandidateConvergence(step);
  const requiresSourceSummary = stepRequiresSourceSummary(step);
  if (!stepCanConvergeFromLookupEvidence(step) && !requiresSourceSummary) return { converge: false };
  const latestSuccessfulLookupEvidence = context.latestToolEvidence
    .filter((item) => !item.isError && isLookupToolName(item.toolName));
  if (latestSuccessfulLookupEvidence.length === 0) return { converge: false };

  const successfulLookupEvidence = context.toolEvidence
    .filter((item) => !item.isError && isLookupToolName(item.toolName));
  const webSearchCount = successfulLookupEvidence.filter((item) => item.toolName === "websearch").length;
  const webFetchCount = successfulLookupEvidence.filter((item) => item.toolName === "webfetch").length;
  const webStep = stepHasSourceKind(step, "web");
  const requiresContentRead = stepUsesTool(step, (name) => isSourceContentReadToolName(name));
  const sourceReadKeys = lookupSourceReadKeys(successfulLookupEvidence);
  const sourceReadCount = sourceReadKeys.size;
  const minimumSourceReads = minimumSourceReadsForLookupStep(step, successfulLookupEvidence);
  if (!requiresSourceSummary && webSearchCount >= MAX_WEB_SEARCHES_PER_PLAN_STEP) {
    return { converge: true, reason: "lookup_evidence_ready:websearch_limit" };
  }
  if (requiresContentRead && latestVisibleSourceReadHasContinuation(latestSuccessfulLookupEvidence)) {
    return { converge: false };
  }
  if (
    requiresSourceSummary
    && hasSatisfiedEvidenceKind(successfulLookupEvidence, "source_summary")
    && hasCompleteStructuredExtractionEvidence(successfulLookupEvidence)
  ) {
    return { converge: true, reason: "lookup_evidence_ready:complete_structured_extraction" };
  }
  if (stepUsesUploadedSourceEvidence(step)) {
    const coverage = uploadedSourceCoverageSummary(successfulLookupEvidence, sources);
    if (coverage.knownSourceCount > 0) {
      if (coverage.incompleteSourceCount === 0 && coverage.completeSourceCount > 0) {
        return { converge: true, reason: "lookup_evidence_ready:uploaded_source_coverage_complete" };
      }
      if (
        coverage.coveredChunkCount > 0
        && latestUploadedSourceReadAddsNoNewChunks(context.toolEvidence, context.latestToolEvidence)
      ) {
        return { converge: true, reason: "lookup_evidence_ready:repeat_source_chunks" };
      }
      if (coverage.totalChunkCount <= MAX_UPLOADED_SOURCE_FULL_COVERAGE_CONVERGENCE_CHUNKS) {
        return { converge: false };
      }
    }
  }
  if (requiresSourceSummary) {
    if (!hasSatisfiedEvidenceKind(successfulLookupEvidence, "source_summary")) {
      return { converge: false };
    }
    if (requiresContentRead && sourceReadCount < minimumSourceReads) {
      if (
        sourceReadCount >= 3
        && latestSourceReadAddsNoNewSources(context.toolEvidence, context.latestToolEvidence)
      ) {
        return { converge: true, reason: "lookup_evidence_ready:repeat_source_reads" };
      }
      return { converge: false };
    }
    return { converge: true, reason: "lookup_evidence_ready:bounded_source_reads" };
  }
  if (!webStep && successfulLookupEvidence.length >= 1) {
    if (
      requiresContentRead
      && sourceReadCount >= 3
      && latestSourceReadAddsNoNewSources(context.toolEvidence, context.latestToolEvidence)
    ) {
      return { converge: true, reason: "lookup_evidence_ready:repeat_source_reads" };
    }
    if (requiresContentRead && sourceReadCount < minimumSourceReads) {
      return { converge: false };
    }
    return { converge: true, reason: "lookup_evidence_ready" };
  }
  if (webFetchCount >= 1) {
    return { converge: true, reason: "lookup_evidence_ready:webfetch_result" };
  }
  if (webSearchCount >= 2) {
    return { converge: true, reason: "lookup_evidence_ready:websearch_results" };
  }
  if (successfulLookupEvidence.length >= 3) {
    return { converge: true, reason: "lookup_evidence_ready:bounded_research" };
  }
  return { converge: false };
}

function shouldUseFinalFileConvergence(
  step: ExecutionPlan["steps"][number],
  context: ToolStepConvergenceContext,
): boolean {
  return !stepRequiresArtifactAcceptance(step) || hasSuccessfulArtifactAcceptance(context.toolEvidence);
}

function stepRequiresArtifactAcceptance(step: ExecutionPlan["steps"][number]): boolean {
  return step.evidenceContract?.requiredKinds.includes("artifact_acceptance") ?? false;
}

function hasSuccessfulArtifactAcceptance(evidence: readonly AgentLoopToolEvidence[]): boolean {
  return evidence.some((item) => {
    if (item.isError || item.toolName !== "verify_artifact_acceptance") return false;
    const acceptance = parseToolResult(item.result);
    if (!isPlainRecord(acceptance) || acceptance.schema !== "agentloop.artifactAcceptance/v1") return false;
    const evidenceKinds = acceptance.evidenceKinds;
    return isPlainRecord(evidenceKinds)
      && Array.isArray(evidenceKinds.satisfied)
      && evidenceKinds.satisfied.includes("artifact_acceptance");
  });
}

function isLookupToolName(name: string): boolean {
  if (name === "websearch" || name === "webfetch") return true;
  if (
    name === "visible_find_files"
    || name === "visible_index_directory"
    || name === "visible_extract_tables"
    || name === "extract_source_tables"
    || name === "visible_search_text"
    || name === "visible_read_file"
    || name === "visible_read_files"
    || name === "visible_list_directory"
  ) return true;
  return /(?:^|_)(read|list|find|index|search|fetch|inspect|get|query)(?:_|$)/i.test(name);
}

function isSourceContentReadToolName(name: string): boolean {
  return name === "webfetch"
    || name === "extract_source_tables"
    || name === "visible_read_file"
    || name === "visible_read_files"
    || name === "visible_extract_tables"
    || /(?:^|_)read_(?:file|files|source|sources)(?:_|$)/i.test(name);
}

function stepRequiresSourceSummary(step: ExecutionPlan["steps"][number]): boolean {
  const requiredKinds = step.evidenceContract?.requiredKinds ?? [];
  return requiredKinds.includes("source_summary")
    || requiredKinds.includes("schema_summary")
    || requiredKinds.includes("record_counts")
    || requiredKinds.includes("structured_extraction_artifact");
}

function stepUsesUploadedSourceEvidence(step: ExecutionPlan["steps"][number]): boolean {
  return stepHasSourceKind(step, "uploaded_source") && stepRequiresSourceSummary(step);
}

function stepAllowsSourceSummaryCandidateConvergence(step: ExecutionPlan["steps"][number]): boolean {
  return step.role === "fact_acquisition" && stepRequiresSourceSummary(step);
}

function minimumSourceReadsForLookupStep(
  step: ExecutionPlan["steps"][number],
  evidence: readonly AgentLoopToolEvidence[],
): number {
  if (!stepUsesTool(step, (name) => isSourceContentReadToolName(name))) return 0;
  // Any step that promises a source summary must read a bounded set of
  // distinct source bodies before tools are withdrawn. Final delivery leaves
  // are just as vulnerable to premature convergence as fact-acquisition
  // leaves; their role must not weaken the evidence boundary.
  const defaultMinimum = stepRequiresSourceSummary(step) ? 5 : 1;
  const discovered = discoveredSourceCount(evidence);
  if (discovered === undefined) return defaultMinimum;
  return Math.max(1, Math.min(defaultMinimum, discovered));
}

interface UploadedSourceCoverageSummary {
  readonly knownSourceCount: number;
  readonly completeSourceCount: number;
  readonly incompleteSourceCount: number;
  readonly coveredChunkCount: number;
  readonly totalChunkCount: number;
  readonly repeatedChunkReadCount: number;
}

interface MutableUploadedSourceCoverage {
  totalChunks?: number;
  readonly coveredChunks: Set<number>;
  repeatedChunkReadCount: number;
}

function uploadedSourceCoverageSummary(
  evidence: readonly AgentLoopToolEvidence[],
  sources: readonly UploadedSourceSummary[] = [],
): UploadedSourceCoverageSummary {
  const bySource = new Map<string, MutableUploadedSourceCoverage>();
  for (const source of sources) {
    if (source.status !== "ready" || source.chunkCount <= 0) continue;
    bySource.set(source.id, { totalChunks: source.chunkCount, coveredChunks: new Set(), repeatedChunkReadCount: 0 });
  }
  for (const item of evidence) {
    if (item.isError || item.toolName !== "read_source") continue;
    const parsed = parseJsonRecord(item.result);
    if (parsed === undefined || parsed.schema !== "agentloop.uploadedSourceRead/v1") continue;
    const sourceId = typeof parsed.sourceId === "string" ? parsed.sourceId : undefined;
    if (sourceId === undefined || sourceId.trim().length === 0) continue;
    const current = bySource.get(sourceId) ?? { coveredChunks: new Set<number>(), repeatedChunkReadCount: 0 };
    const totalChunks = numberValue(parsed.totalChunks);
    if (totalChunks !== undefined) current.totalChunks = totalChunks;
    for (const chunkIndex of uploadedSourceChunkIndexes(parsed)) {
      if (current.coveredChunks.has(chunkIndex)) current.repeatedChunkReadCount += 1;
      current.coveredChunks.add(chunkIndex);
    }
    bySource.set(sourceId, current);
  }
  const ledgers = [...bySource.values()].filter((item) => item.totalChunks !== undefined || item.coveredChunks.size > 0);
  let completeSourceCount = 0;
  let coveredChunkCount = 0;
  let totalChunkCount = 0;
  let repeatedChunkReadCount = 0;
  for (const ledger of ledgers) {
    const totalChunks = ledger.totalChunks ?? ledger.coveredChunks.size;
    coveredChunkCount += ledger.coveredChunks.size;
    totalChunkCount += totalChunks;
    repeatedChunkReadCount += ledger.repeatedChunkReadCount;
    if (totalChunks > 0 && ledger.coveredChunks.size >= totalChunks) completeSourceCount += 1;
  }
  return {
    knownSourceCount: ledgers.length,
    completeSourceCount,
    incompleteSourceCount: ledgers.length - completeSourceCount,
    coveredChunkCount,
    totalChunkCount,
    repeatedChunkReadCount,
  };
}

function uploadedSourceChunkIndexes(parsed: Record<string, unknown>): Set<number> {
  const indexes = new Set<number>();
  const chunks = Array.isArray(parsed.chunks) ? parsed.chunks : [];
  for (const chunk of chunks) {
    const record = parseJsonRecord(chunk);
    const chunkIndex = numberValue(record?.chunkIndex);
    if (chunkIndex !== undefined) indexes.add(chunkIndex);
  }
  const receipt = parseJsonRecord(parsed.evidenceReceipt);
  const refs = Array.isArray(receipt?.sourceRefs) ? receipt.sourceRefs : [];
  for (const ref of refs) {
    const record = parseJsonRecord(ref);
    const chunkIndex = numberValue(record?.chunkIndex);
    if (chunkIndex !== undefined) indexes.add(chunkIndex);
  }
  const facts = Array.isArray(receipt?.facts) ? receipt.facts : [];
  for (const fact of facts) {
    const record = parseJsonRecord(fact);
    const returned = Array.isArray(record?.returnedChunkIndexes) ? record.returnedChunkIndexes : [];
    for (const value of returned) {
      const chunkIndex = numberValue(value);
      if (chunkIndex !== undefined) indexes.add(chunkIndex);
    }
  }
  return indexes;
}

function latestUploadedSourceReadAddsNoNewChunks(
  allEvidence: readonly AgentLoopToolEvidence[],
  latestEvidence: readonly AgentLoopToolEvidence[],
): boolean {
  const latestReadEvidence = latestEvidence.filter((item) => !item.isError && item.toolName === "read_source");
  if (latestReadEvidence.length === 0) return false;
  const latestKeys = lookupSourceReadKeys(latestReadEvidence);
  if (latestKeys.size === 0) return false;
  const latestIds = new Set(latestReadEvidence.map((item) => item.toolCallId));
  const priorKeys = lookupSourceReadKeys(allEvidence.filter((item) => !latestIds.has(item.toolCallId)));
  return [...latestKeys].every((key) => priorKeys.has(key));
}

function discoveredSourceCount(evidence: readonly AgentLoopToolEvidence[]): number | undefined {
  let count: number | undefined;
  for (const item of evidence) {
    const parsed = parseJsonRecord(item.result);
    if (parsed === undefined) continue;
    for (const value of [
      numberValue(parsed.totalMatches),
      numberValue(parsed.returnedMatches),
      numberValue(parsed.returned),
      sourceRefCount(parsed),
    ]) {
      if (value === undefined || value <= 0) continue;
      count = count === undefined ? value : Math.max(count, value);
    }
  }
  return count;
}

function distinctLookupSourceReadCount(evidence: readonly AgentLoopToolEvidence[]): number {
  return lookupSourceReadKeys(evidence).size;
}

function lookupSourceReadKeys(evidence: readonly AgentLoopToolEvidence[]): Set<string> {
  const paths = new Set<string>();
  let opaqueReadCount = 0;
  for (const item of evidence) {
    if (!isSourceContentReadToolName(item.toolName)) continue;
    const parsed = parseJsonRecord(item.result);
    if (parsed === undefined) {
      opaqueReadCount += 1;
      continue;
    }
    const receipt = parseJsonRecord(parsed.evidenceReceipt);
    const refs = Array.isArray(receipt?.sourceRefs) ? receipt.sourceRefs : [];
    for (const ref of refs) {
      const record = parseJsonRecord(ref);
      const sourceRefId = typeof record?.sourceRefId === "string" ? record.sourceRefId : undefined;
      const sourceId = typeof record?.sourceId === "string" ? record.sourceId : undefined;
      const chunkIndex = numberValue(record?.chunkIndex);
      const path = typeof record?.path === "string" ? record.path : undefined;
      const rootId = typeof record?.rootId === "string" ? record.rootId : "";
      const url = typeof record?.url === "string" ? record.url : undefined;
      if (sourceRefId !== undefined && sourceRefId.trim().length > 0) {
        paths.add(sourceRefId);
        continue;
      }
      if (sourceId !== undefined && sourceId.trim().length > 0 && chunkIndex !== undefined) {
        paths.add(`uploaded:${sourceId}:${chunkIndex}`);
        continue;
      }
      if (path !== undefined && path.trim().length > 0) {
        paths.add(`${rootId}:${path}`);
        continue;
      }
      if (url !== undefined && url.trim().length > 0) paths.add(`url:${url}`);
    }
    if (paths.size === 0) {
      if (parsed.schema === "agentloop.uploadedSourceRead/v1") {
        const sourceId = typeof parsed.sourceId === "string" ? parsed.sourceId : undefined;
        if (sourceId !== undefined) {
          for (const chunkIndex of uploadedSourceChunkIndexes(parsed)) paths.add(`uploaded:${sourceId}:${chunkIndex}`);
        }
      }
      const path = typeof parsed.path === "string" ? parsed.path : undefined;
      if (path !== undefined) paths.add(path);
    }
  }
  for (let index = 0; index < opaqueReadCount; index += 1) paths.add(`opaque:${index}`);
  return paths;
}

function hasSatisfiedEvidenceKind(
  evidence: readonly AgentLoopToolEvidence[],
  requiredKind: string,
): boolean {
  return evidence.some((item) => {
    if (item.isError) return false;
    const parsed = parseJsonRecord(item.result);
    const receipt = parseJsonRecord(parsed?.evidenceReceipt);
    const evidenceKinds = parseJsonRecord(receipt?.evidenceKinds ?? parsed?.evidenceKinds);
    return stringArrayField(evidenceKinds?.satisfied).includes(requiredKind);
  });
}

/**
 * `extract_source_tables` reads an authorized structured upload in full (up
 * to its declared bounds) and writes a content-addressed extraction artifact.
 * It is therefore a complete source read in its own right, unlike a projected
 * `read_source` chunk.  Keep this check receipt-shaped rather than relying on
 * a tool name alone so a truncated extraction still remains tool-enabled.
 */
function hasCompleteStructuredExtractionEvidence(evidence: readonly AgentLoopToolEvidence[]): boolean {
  return evidence.some((item) => {
    if (item.isError || item.toolName !== "extract_source_tables") return false;
    const parsed = parseJsonRecord(item.result);
    if (parsed?.schema !== "agentloop.visibleTableExtraction/v1" || parsed.truncated === true) return false;
    const artifact = parseJsonRecord(parsed.artifact);
    if (typeof artifact?.path !== "string" || artifact.path.trim().length === 0) return false;
    const receipt = parseJsonRecord(parsed.evidenceReceipt);
    const evidenceKinds = parseJsonRecord(receipt?.evidenceKinds ?? parsed.evidenceKinds);
    return stringArrayField(evidenceKinds?.satisfied).includes("structured_extraction_artifact");
  });
}

function latestSourceReadAddsNoNewSources(
  allEvidence: readonly AgentLoopToolEvidence[],
  latestEvidence: readonly AgentLoopToolEvidence[],
): boolean {
  const latestReadEvidence = latestEvidence.filter((item) => !item.isError && isSourceContentReadToolName(item.toolName));
  if (latestReadEvidence.length === 0) return false;
  const latestKeys = lookupSourceReadKeys(latestReadEvidence);
  if (latestKeys.size === 0) return false;
  const latestIds = new Set(latestReadEvidence.map((item) => item.toolCallId));
  const priorKeys = lookupSourceReadKeys(allEvidence.filter((item) => !latestIds.has(item.toolCallId)));
  return [...latestKeys].every((key) => priorKeys.has(key));
}

function latestVisibleSourceReadHasContinuation(
  latestEvidence: readonly AgentLoopToolEvidence[],
): boolean {
  return latestEvidence.some((item) => {
    if (
      item.isError
      || (item.toolName !== "visible_read_file" && item.toolName !== "visible_read_files")
    ) {
      return false;
    }
    const parsed = parseJsonRecord(item.result);
    return parsed !== undefined && visibleReadResultHasContinuation(parsed);
  });
}

function visibleReadResultHasContinuation(parsed: Record<string, unknown>): boolean {
  if (visibleReadRecordHasContinuation(parsed)) return true;
  const files = Array.isArray(parsed.files) ? parsed.files : [];
  for (const file of files) {
    const record = parseJsonRecord(file);
    if (record !== undefined && visibleReadRecordHasContinuation(record)) return true;
  }
  const receipt = parseJsonRecord(parsed.evidenceReceipt);
  const refs = Array.isArray(receipt?.sourceRefs) ? receipt.sourceRefs : [];
  for (const ref of refs) {
    const record = parseJsonRecord(ref);
    if (record !== undefined && visibleReadRecordHasContinuation(record)) return true;
  }
  return false;
}

function visibleReadRecordHasContinuation(record: Record<string, unknown>): boolean {
  return record.truncated === true && numberValue(record.nextOffset) !== undefined;
}

function sourceRefCount(value: Record<string, unknown>): number | undefined {
  const receipt = parseJsonRecord(value.evidenceReceipt);
  if (Array.isArray(receipt?.sourceRefs)) return receipt.sourceRefs.length;
  return undefined;
}

function parseJsonRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "string") return parseToolResult(value) as Record<string, unknown> | undefined;
  return isPlainRecord(value) ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : undefined;
}

function parseToolResult(value: string): Record<string, unknown> | unknown[] | undefined {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (Array.isArray(parsed)) return parsed;
    if (isPlainRecord(parsed)) return parsed;
    return undefined;
  } catch {
    return undefined;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function activatedSkillsForAssessment(
  stepSkills: readonly PrivateSkill[],
  activatedSkillNames: readonly string[],
): readonly PrivateSkill[] {
  const activated = new Set(activatedSkillNames);
  return stepSkills.filter((skill) => activated.has(skill.name));
}


function stepAssessmentSignature(input: {
  stepId: string;
  assessmentProfile: AssessmentProfileId;
  decisionBasisDigest?: string;
  activatedSkills: readonly PrivateSkill[];
  evidence: StepEvidence;
  modelEvidence: StepEvidence;
  decisionWorkingSet?: import("./decision-working-set.ts").DecisionWorkingSet;
  openEvidenceConcerns: readonly { readonly gapId: string; readonly evidenceConcerns: CanonicalGoalGap["evidenceConcerns"] }[];
  temporalEvidenceGap?: string;
  runtimeCapabilitySnapshot?: RuntimeCapabilitySnapshot;
  runtimeSkillCatalog?: readonly Pick<PrivateSkill, "id" | "name" | "description">[];
  runtimeCapabilityInventory?: {
    readonly requestedScope: import("./capability-snapshot.ts").RuntimeCapabilitySnapshotScope;
    readonly availability: "available" | "not_provided";
  };
  decisionLedger: readonly RuntimeDecisionCommit[];
  userAuthority: RuntimeUserAuthorityContext;
}): string {
  return createHash("sha256").update(JSON.stringify({
    stepId: input.stepId,
    assessmentProfile: input.assessmentProfile,
    ...(input.decisionBasisDigest === undefined ? {} : { decisionBasisDigest: input.decisionBasisDigest }),
    activatedSkills: input.activatedSkills
      .map((skill) => ({ id: skill.id, contentHash: skill.contentHash }))
      .sort((left, right) => left.id.localeCompare(right.id, "en")),
    boundResultInputs: input.evidence.boundResultInputs,
    boundResultEvidence: input.evidence.boundResultEvidence,
    evidence: assessmentEvidenceSignature(input.evidence),
    modelEvidence: assessmentEvidenceSignature(input.modelEvidence),
    decisionWorkingSet: input.decisionWorkingSet,
    openEvidenceConcerns: input.openEvidenceConcerns,
    ...(input.temporalEvidenceGap === undefined ? {} : { temporalEvidenceGap: input.temporalEvidenceGap }),
    ...(input.runtimeCapabilitySnapshot === undefined ? {} : { runtimeCapabilitySnapshot: input.runtimeCapabilitySnapshot }),
    ...(input.runtimeSkillCatalog === undefined ? {} : { runtimeSkillCatalog: input.runtimeSkillCatalog }),
    ...(input.runtimeCapabilityInventory === undefined ? {} : { runtimeCapabilityInventory: input.runtimeCapabilityInventory }),
    decisionLedger: input.decisionLedger.map((commit) => ({
      id: commit.id,
      hash: commit.hash,
      planId: commit.planId,
      stepId: commit.stepId,
      mode: commit.mode,
      satisfaction: commit.satisfaction,
    })),
    userAuthority: input.userAuthority,
  })).digest("hex");
}

function assessmentEvidenceSignature(evidence: StepEvidence): Record<string, unknown> {
  return {
    ...(evidence.reviewSnapshot === undefined ? {} : { reviewSnapshotId: evidence.reviewSnapshot.id }),
    candidateOutput: evidence.candidateOutput.trim(),
    deliveryCandidate: evidence.deliveryCandidate,
    toolCalls: [
      ...new Set(evidence.toolCalls.map((toolCall) => [
        toolCall.toolName,
        toolCall.isError ? "error" : "ok",
        createHash("sha256").update(toolCall.result).digest("hex"),
      ].join("\u0000"))),
    ].sort(),
  };
}

/**
 * A Plan dependency is an explicit semantic edge: its completed evidence is
 * authoritative input to the dependent leaf. Assessment needs the canonical
 * receipt as well as the execution model, especially for a final report whose
 * correct result is that the bounded query returned no observations.
 */
function directDependencyToolEvidence(
  step: ExecutionPlan["steps"][number],
  plan: ExecutionPlan,
): readonly ToolEvidence[] {
  return step.dependencies.flatMap((dependencyId) => {
    const dependency = plan.steps.find((candidate) => candidate.id === dependencyId);
    return dependency?.status === "completed" ? dependency.evidence?.toolCalls ?? [] : [];
  });
}

/**
 * A resolved continuation edge is the semantic authorization to reuse source
 * evidence from a prior Run.  Bind only summaries owned by that target Run;
 * never let unrelated conversation history satisfy a new goal's evidence
 * contract.  The compact receipt is derived from an accepted completed step
 * and retains its Run/Plan/Step provenance, so this is evidence transport
 * rather than treating prior assistant prose as a source.
 */
function conversationEvidenceToolEvidence(
  workset: ConversationWorkingSet | undefined,
  turnResolution: ConversationTurnResolution | undefined,
  step: ExecutionPlan["steps"][number],
): readonly AgentLoopToolEvidence[] {
  const reusableEvidenceKinds = reusableSourceEvidenceKindsForTurn(workset, turnResolution);
  if (
    workset?.evidenceLedger === undefined
    || turnResolution?.targetRunId === undefined
    || reusableEvidenceKinds.length === 0
    || step.role === "fact_acquisition"
  ) return [];
  return workset.evidenceLedger.sourceSummaries
    .filter((summary) => summary.runId === turnResolution.targetRunId)
    .map((summary) => {
      const sourceRefs = dedupeConversationSourceReferences(
        summary.facts.flatMap((fact) => fact.sourceRefs),
      ).slice(0, 12);
      const satisfied = new Set<string>();
      if (
        summary.facts.length > 0
        || summary.coveredTopics.length > 0
        || summary.missingOrUnverified.length > 0
      ) satisfied.add("source_summary");
      if (sourceRefs.some((ref) => ref.url !== undefined)) satisfied.add("source_urls");
      const evidenceRef = `conversation:${createHash("sha256")
        .update([summary.runId, summary.planId, summary.stepId].join("\n"))
        .digest("hex")}`;
      return {
        toolCallId: evidenceRef,
        toolName: "conversation_evidence_reuse",
        isError: false,
        admittedEvidenceKinds: [
          ...satisfied,
          ...(summary.missingOrUnverified.length === 0 ? [] : ["explicit_caveats"]),
        ],
        result: JSON.stringify({
          schema: "agentloop.sourceSummary/v1",
          provenance: {
            runId: summary.runId,
            planId: summary.planId,
            stepId: summary.stepId,
          },
          coveredTopics: summary.coveredTopics,
          facts: summary.facts,
          sourceRefs,
          missingOrUnverified: summary.missingOrUnverified,
          evidenceKinds: {
            satisfied: [...satisfied],
            caveated: summary.missingOrUnverified.length === 0 ? [] : ["explicit_caveats"],
            failed: [],
          },
        }),
      };
    });
}

function mergeAssessmentToolEvidence(
  inherited: readonly ToolEvidence[],
  current: readonly ToolEvidence[],
): readonly ToolEvidence[] {
  const byCallId = new Map<string, ToolEvidence>();
  for (const item of [...inherited, ...current]) byCallId.set(item.toolCallId, item);
  return [...byCallId.values()];
}

/** Preserve persisted causal order without asking an assessor to reconstruct
 * it from prose or unordered evidence references. */
export function persistedEvidenceTimeline(
  events: readonly StoredRunEvent[],
  referencedToolCallIds: readonly string[],
): readonly import("../planning/contracts.ts").PersistedEvidenceTimelineEntry[] {
  const referenced = new Set(referencedToolCallIds);
  if (referenced.size === 0) return [];
  return events.filter(event => {
    const toolCallId = typeof event.data.toolCallId === "string" ? event.data.toolCallId : undefined;
    return toolCallId !== undefined && referenced.has(toolCallId)
      && ["assistant.tool_call.committed", "tool.planned", "tool.dispatched", "tool.result_committed", "tool.completed", "tool.failed", "tool.rejected"].includes(event.type);
  }).map(event => {
    const toolCallId = event.data.toolCallId as string;
    const toolName = typeof event.data.toolName === "string" ? event.data.toolName
      : typeof event.data.name === "string" ? event.data.name : undefined;
    return {
      seq: event.seq,
      createdAt: event.createdAt,
      type: event.type,
      toolCallId,
      ...(toolName === undefined ? {} : { toolName }),
      data: timelineData(event.data),
    };
  });
}

function boundaryEvidenceCallIds(
  events: readonly StoredRunEvent[],
  boundary: Pick<CanonicalGoalGap, "evidenceRefs" | "reusableEvidenceRefs" | "unmetCriteria" | "evidenceConcerns"> | FailedBoundary | undefined,
): readonly string[] {
  if (boundary === undefined) return [];
  const refs = new Set([
    ...("evidenceRefs" in boundary ? boundary.evidenceRefs : []),
    ...(boundary.reusableEvidenceRefs ?? []),
    ...(boundary.unmetCriteria ?? []).flatMap(item => item.evidenceRefs),
    ...(boundary.evidenceConcerns ?? []).flatMap(item => [...item.evidenceRefs, ...item.affectedEvidenceRefs]),
  ]);
  const callIds = new Set<string>();
  for (const event of events) {
    const toolCallId = typeof event.data.toolCallId === "string" ? event.data.toolCallId : undefined;
    if (toolCallId === undefined) continue;
    const resultRef = event.data.resultRef;
    const resultId = typeof resultRef === "object" && resultRef !== null && "resultId" in resultRef
      && typeof resultRef.resultId === "string" ? resultRef.resultId : undefined;
    if (refs.has(toolCallId) || (resultId !== undefined && refs.has(resultId))) callIds.add(toolCallId);
  }
  return [...callIds];
}

function timelineData(data: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  const keep = ["arguments", "invocationStatus", "operationStatus", "exitCode", "isError", "failurePhase", "error", "resultPreview", "resultRef"];
  return Object.fromEntries(keep.flatMap(key => {
    const value = data[key];
    if (value === undefined) return [];
    return [[key, value]];
  }));
}

function selectAssessmentProfile(
  step: ExecutionPlan["steps"][number],
  evidence?: StepEvidence,
  holisticSourceContractMismatch = sourceContractNeedsHolisticAssessment(step, evidence),
): AssessmentProfileId {
  const text = [
    step.objective,
    ...step.successCriteria.map((criterion) => criterion.description),
  ].join("\n");
  const artifactDeliveryEvidenceGate = stepUsesArtifactDeliveryEvidenceGate(step);
  if (holisticSourceContractMismatch) return "source_grounded";
  if (step.successCriteria.some((criterion) => criterion.verification === "model_judged")) return "result_judged";
  if (artifactDeliveryEvidenceGate) return "evidence_gate";
  // A non-empty answer and acquisition receipts cannot establish that its
  // factual claims match the source. Keep that judgment with the assessor.
  if (stepHasSourceKind(step, "web") || (step.evidenceContract?.requiredKinds ?? []).includes("source_summary")) {
    return "source_grounded";
  }
  // Runtime-owned delivery evidence is a prerequisite for artifacts, not a
  // judgment about how an answer was executed or sourced.
  if (stepUsesRuntimeEvidenceGate(step)) return "evidence_gate";
  if (stepEvidenceSupportsRuntimeEvidenceGate(step, evidence)) return "evidence_gate";
  if (matchesRiskSensitiveAssessment(text)) return "risk_sensitive";
  if (stepUsesOnlyDirectDelivery(step)) return "deterministic";
  const resolvedToolNames = stepResolvedToolNames(step);
  if (resolvedToolNames.length === 0) return "deterministic";
  if (resolvedToolNames.every((name) => /(?:read|list|search|fetch|inspect|get|query)/i.test(name))) {
    return "lookup_lite";
  }
  return "result_judged";
}

const RUNTIME_RECEIPT_ASSESSMENT_KINDS = new Set([
  "artifact_path",
  "artifact_non_empty",
  "artifact_acceptance",
  "artifact_openable",
  "format_matches_request",
  "delivery_receipt",
]);

function sourceContractNeedsHolisticAssessment(
  step: ExecutionPlan["steps"][number],
  evidence?: StepEvidence,
): boolean {
  const requiresSemanticSourceEvidence = (step.evidenceContract?.requiredKinds ?? []).some((kind) =>
    kind === "source_summary"
    || kind === "source_urls"
    || kind === "schema_summary"
    || kind === "record_counts"
    || kind === "explicit_caveats"
  );
  if (!requiresSemanticSourceEvidence || evidence === undefined || evidence.candidateOutput.trim().length === 0) return false;
  const shapes = evidenceReceiptShapes(evidence.toolCalls);
  // A bounded artifact can preserve the actual research outcome even when a
  // generic command/write tool did not emit the Skill's source-receipt shape.
  // This is a semantic sufficiency question for the LLM, not a reason to ask
  // it to rewrite the same candidate until a label appears.
  return shapes.has("artifact") && !shapes.has("source");
}

function evidenceReceiptShapes(toolCalls: readonly ToolEvidence[]): ReadonlySet<ReceiptShape> {
  const shapes = new Set<ReceiptShape>();
  for (const toolCall of toolCalls) {
    if (toolCall.isError) continue;
    for (const result of toolResultRecords(toolCall.result)) {
      const nestedReceipt = isPlainRecord(result.evidenceReceipt)
        ? result.evidenceReceipt
        : isPlainRecord(result.artifactReceipt)
          ? result.artifactReceipt
          : undefined;
      const schema = typeof result.schema === "string"
        ? result.schema
        : typeof nestedReceipt?.schema === "string"
          ? nestedReceipt.schema
          : undefined;
      if (schema === "agentloop.artifactReceipt/v1" || schema === "agentloop.artifactAcceptance/v1") {
        shapes.add("artifact");
      }
      if (schema === "agentloop.sourceSummary/v1") shapes.add("source");
      const evidenceKinds = isPlainRecord(nestedReceipt?.evidenceKinds)
        ? nestedReceipt.evidenceKinds
        : isPlainRecord(result.evidenceKinds)
          ? result.evidenceKinds
          : undefined;
      const satisfied = stringArrayField(evidenceKinds?.satisfied);
      if (satisfied.some((kind) =>
        kind === "source_summary"
        || kind === "source_urls"
        || kind === "schema_summary"
        || kind === "record_counts"
        || kind === "structured_extraction_artifact"
      )) shapes.add("source");
      if (satisfied.some((kind) => kind.startsWith("artifact_") || kind === "delivery_receipt")) shapes.add("artifact");
    }
  }
  return shapes;
}

function stepEvidenceSupportsRuntimeEvidenceGate(
  step: ExecutionPlan["steps"][number],
  evidence?: StepEvidence,
): boolean {
  const requiredKinds = step.evidenceContract?.requiredKinds ?? [];
  return evidence !== undefined
    && evidence.candidateOutput.trim().length > 0
    && requiredKinds.length > 0
    && requiredKinds.every((kind) => RUNTIME_RECEIPT_ASSESSMENT_KINDS.has(kind))
    && evidence.toolCalls.some((toolCall) => toolCallHasRuntimeEvidenceReceipt(toolCall));
}

/**
 * Runtime projects only actions explicitly selected by the step-scoped
 * decision ledger. Package manifests remain capability inventory and cannot
 * shadow a neutral receipt from another authorized producer merely because an
 * action advertises the same evidence kind.
 */
function skillWorkflowEvidenceActions(input: {
  readonly bindings: readonly import("./decision-binding.ts").SkillWorkflowEvidenceBinding[];
  readonly requiredEvidenceKinds: readonly string[];
}): readonly import("./tool-progress-policy.ts").RuntimeWorkflowEvidenceAction[] {
  const required = new Set(input.requiredEvidenceKinds);
  return input.bindings
    .filter((binding) => binding.producesEvidenceKinds.some((kind) => required.has(kind)))
    .map((binding) => ({
      skillName: binding.skillName,
      executorId: binding.executorId,
      actionId: binding.actionId,
      command: binding.command,
      script: binding.script,
      args: binding.argumentTemplates.slice(1),
      producesEvidenceKinds: binding.producesEvidenceKinds,
    }));
}

function receiptKinds(receipt: Record<string, unknown>): ReadonlySet<string> {
  const evidenceKinds = isPlainRecord(receipt.evidenceKinds) ? receipt.evidenceKinds : undefined;
  return new Set([
    ...stringArrayField(evidenceKinds?.satisfied),
    ...stringArrayField(evidenceKinds?.caveated),
  ]);
}

function toolCallHasRuntimeEvidenceReceipt(toolCall: ToolEvidence): boolean {
  if (toolCall.isError) return false;
  return toolResultRecords(toolCall.result).some((record) => {
    const nestedReceipt = isPlainRecord(record.evidenceReceipt)
      ? record.evidenceReceipt
      : isPlainRecord(record.artifactReceipt)
        ? record.artifactReceipt
        : undefined;
    const topLevelSchema = typeof record.schema === "string" ? record.schema : undefined;
    const nestedSchema = typeof nestedReceipt?.schema === "string" ? nestedReceipt.schema : undefined;
    const schema = topLevelSchema === "agentloop.artifactAcceptance/v1"
      || topLevelSchema === "agentloop.artifactReceipt/v1"
      || topLevelSchema === "agentloop.toolEvidenceReceipt/v1"
      ? topLevelSchema
      : nestedSchema;
    return schema === "agentloop.artifactAcceptance/v1"
      || schema === "agentloop.artifactReceipt/v1"
      || (schema === "agentloop.toolEvidenceReceipt/v1" && stringArrayField(
        isPlainRecord(record.evidenceReceipt)
          ? isPlainRecord(record.evidenceReceipt.evidenceKinds)
            ? record.evidenceReceipt.evidenceKinds?.satisfied
            : undefined
          : undefined,
      ).some((kind) => RUNTIME_RECEIPT_ASSESSMENT_KINDS.has(kind)));
  });
}

function toolResultRecords(result: string): ReadonlyArray<Record<string, unknown>> {
  const parsed = parseToolResult(result);
  const records = Array.isArray(parsed)
    ? parsed.filter(isPlainRecord)
    : isPlainRecord(parsed)
      ? [parsed]
      : [];
  const stdoutRecords = records.flatMap((record) => {
    if (typeof record.stdout !== "string") return [];
    const stdout = parseToolResult(record.stdout);
    return Array.isArray(stdout)
      ? stdout.filter(isPlainRecord)
      : isPlainRecord(stdout)
        ? [stdout]
        : [];
  });
  return [...stdoutRecords, ...records];
}

function isProfiledRuleAssessmentProfile(
  profile: AssessmentProfileId,
): profile is Extract<AssessmentProfileId, "deterministic" | "evidence_gate" | "lookup_lite"> {
  return profile === "deterministic" || profile === "evidence_gate" || profile === "lookup_lite";
}

function stepUsesRuntimeEvidenceGate(step: ExecutionPlan["steps"][number]): boolean {
  const requiredKinds = step.evidenceContract?.requiredKinds ?? [];
  return requiredKinds.some((kind) => RUNTIME_RECEIPT_ASSESSMENT_KINDS.has(kind));
}

function stepUsesOnlyDirectDelivery(step: ExecutionPlan["steps"][number]): boolean {
  const requiredKinds = step.evidenceContract?.requiredKinds ?? [];
  return step.role === "deliver"
    && stepResolvedToolNames(step).length === 0
    && (requiredKinds.length === 0 || requiredKinds.every((kind) => kind === "delivery_receipt"));
}

const ARTIFACT_DELIVERY_EVIDENCE_KINDS = new Set([
  "artifact_path",
  "artifact_non_empty",
  "artifact_acceptance",
  "artifact_openable",
  "format_matches_request",
]);

const SKILL_QA_ONLY_EVIDENCE_KINDS = new Set(["basic_navigation"]);

function runtimeArtifactDeliveryRequiredKinds(requiredKinds: readonly string[]): string[] {
  return requiredKinds.filter((kind) => !SKILL_QA_ONLY_EVIDENCE_KINDS.has(kind));
}

function stepUsesArtifactDeliveryEvidenceGate(step: ExecutionPlan["steps"][number]): boolean {
  const requiredKinds = runtimeArtifactDeliveryRequiredKinds(step.evidenceContract?.requiredKinds ?? []);
  if (requiredKinds.length === 0) return false;
  if (requiredKinds.length > 0 && !requiredKinds.every((kind) => ARTIFACT_DELIVERY_EVIDENCE_KINDS.has(kind))) {
    return false;
  }
  return step.successCriteria.every((criterion) =>
    ARTIFACT_DELIVERY_EVIDENCE_KINDS.has(criterion.id)
    || SKILL_QA_ONLY_EVIDENCE_KINDS.has(criterion.id)
    || /(?:\b(?:artifact|file|path|non-empty|format|acceptance|receipt|openable|render status)\b|产物|文件|路径|非空|格式|验收|收据|可打开|渲染状态)/iu
      .test(criterion.description)
  );
}

function matchesRiskSensitiveAssessment(value: string): boolean {
  return /(?:\b(?:medical|medicine|clinical|diagnosis|legal|law|lawsuit|contract|financial|finance|investment|securities|tax|compliance|safety|production|credential|secret|security|procurement|purchase|vendor|regulation)\b|医疗|诊断|法律|诉讼|合同|金融|投资|证券|税务|合规|安全|生产|凭证|密钥|采购|供应商|监管)/iu
    .test(value);
}

function executionTaskProfile(
  operationProfile: DynamicPromptProfile,
  skillBound: boolean,
  input?: {
    readonly objective: string;
    readonly successCriteria: readonly { readonly id: string; readonly description: string }[];
    readonly toolNames: readonly string[];
    readonly skillNames?: readonly string[];
    readonly selectedSourceKinds: ExecutionPlan["steps"][number]["executionBinding"]["sourceKinds"];
    readonly practiceProfiles?: readonly import("./practice-profiles.ts").PracticeProfileSelection[];
  },
): TaskProfile {
  const intent = input === undefined
    ? undefined
    : classifyTaskIntent({
      objective: input.objective,
      successCriteria: input.successCriteria,
      toolNames: input.toolNames,
      skillNames: input.skillNames,
      selectedSourceKinds: input.selectedSourceKinds,
    });
  return buildTaskProfile({
    phase: "execution",
    intent: "execute",
    operations: [operationProfile],
    practices: input?.practiceProfiles,
    ...(intent?.artifactKind === undefined ? {} : { artifactKind: intent.artifactKind }),
    ...(intent?.sourceNeed === undefined ? {} : { sourceNeed: intent.sourceNeed }),
    ...(intent?.researchPolicy === undefined ? {} : { researchPolicy: intent.researchPolicy }),
    ...(intent?.deliverySurface === undefined ? {} : { deliverySurface: intent.deliverySurface }),
    skillBound,
  });
}

function executionTaskProfileForStep(
  step: ExecutionPlan["steps"][number],
  skills: readonly PrivateSkill[],
  taskSemantics?: StructuredTaskUnderstanding,
): TaskProfile {
  const artifactTargets = step.executionBinding.artifactTargets ?? [];
  // A composite leaf has no single TaskProfile artifactKind. Its concrete
  // targets remain in the Runtime policy rather than being collapsed here.
  const ownsArtifactTarget = artifactTargets.length === 1;
  const artifactTarget = artifactTargets[0];
  const artifactKind = artifactTarget === undefined ? undefined : taskProfileArtifactKind(artifactTarget.kind);
  const deliveryTarget = step.executionBinding.targetIds.length === 1
    ? taskSemantics?.deliverables?.find((target) => target.targetId === step.executionBinding.targetIds[0])
    : undefined;
  const input = {
    objective: step.objective,
    successCriteria: step.successCriteria,
    toolNames: stepResolvedToolNames(step),
    skillNames: skills.map((skill) => skill.name),
    selectedSourceKinds: step.executionBinding.sourceKinds,
    practiceProfiles: taskSemantics?.practiceProfiles?.filter(profile => {
      const scope = profile.executionScope;
      return (scope?.leafRoles === undefined || scope.leafRoles.includes(step.role ?? "deliver"))
        && (scope?.artifactKinds === undefined || artifactKind !== undefined && scope.artifactKinds.includes(artifactKind));
    }),
    ...(ownsArtifactTarget && artifactKind !== undefined ? { artifactKind } : {}),
    ...(ownsArtifactTarget && deliveryTarget !== undefined ? { artifactAction: deliveryTarget.action } : {}),
  };
  const profile = executionTaskProfile(executionOperationProfile(input), skills.length > 0, input);
  // Planner's structured deliverable is the authority for a file-producing
  // leaf. Leaf objectives routinely mention generic words such as "page" or
  // "screen" as content instructions; those must never change PPTX/PDF/etc.
  // into an HTML deliverable during execution or assessment.
  if (!ownsArtifactTarget) return profile;
  return {
    ...profile,
    ...(deliveryTarget === undefined ? {} : { deliverySurface: deliveryTarget.surface }),
    ...(artifactKind === undefined ? {} : { artifactKind }),
    ...(deliveryTarget === undefined ? {} : { artifactAction: deliveryTarget.action }),
  };
}

function taskProfileArtifactKind(value: string): ArtifactKind | undefined {
  const semanticKind = semanticArtifactFamily(value);
  return semanticKind === "html"
    || semanticKind === "document"
    || semanticKind === "presentation"
    || semanticKind === "spreadsheet"
    || semanticKind === "image"
    || semanticKind === "audio"
    || semanticKind === "code"
    || semanticKind === "none"
    ? semanticKind
    : undefined;
}

/**
 * `deliverable.kind` is a semantic family.  When Task Understanding also
 * resolved a concrete format, that format is the binding constraint for
 * Runtime-owned artifact selection and acceptance.
 */
function executionArtifactFormatForStep(
  step: ExecutionPlan["steps"][number],
): string | undefined {
  const artifactTargets = step.executionBinding.artifactTargets ?? [];
  if (artifactTargets.length > 1) return undefined;
  if (artifactTargets.length === 1) {
    return artifactTargets[0]!.format !== undefined && isConcreteArtifactFormat(artifactTargets[0]!.format)
      ? artifactTargets[0]!.format
      : undefined;
  }
  return undefined;
}

export function buildStepSystemPrompt(...args: Parameters<typeof buildStepPromptRepresentation>): string {
  return buildStepPromptRepresentation(...args).content;
}

function buildStepPrompt(...args: Parameters<typeof buildStepPromptRepresentation>) {
  const { content, promptSections } = buildStepPromptRepresentation(...args);
  return { systemPrompt: content, systemPromptSections: promptSections };
}

function buildStepPromptRepresentation(
  systemPrompt: string,
  taskProfile: TaskProfile,
  clarificationOnly = false,
  finalDelivery = false,
) {
  return buildDynamicSystemPromptRepresentation({
    phase: "execution",
    baseInstructions: [systemPrompt.trim()],
    contractLines: [
      "Work only on the current admitted Plan step.",
      USER_AUTHORITY_INSTRUCTION,
      USER_DELIVERY_SCOPE_INSTRUCTION,
      "The admitted step bounds authorized work; it does not make inferred presentation requirements into user requests. Use userAuthority.originalUserInput, accepted amendments and answered HIL choices to determine the final answer's scope. Do not continue querying merely to supply an unrequested caveat, comparison or audit appendix once the requested answer is supported.",
      "The runtime owns authorization, persistence, assessment, Plan progression, and terminal completion.",
      "An answered Human-in-the-Loop selection recorded in decisionLedger is the user's final decision for its scope. Follow it exactly in subsequent reasoning and tool calls; do not reinterpret, replace, or silently broaden it. If it must change, request a new Human-in-the-Loop decision.",
      "Unless the user explicitly requests another language, all user-facing natural-language output must be in Simplified Chinese. Preserve code, commands, paths, API fields, and proper nouns in their original form.",
      "Use loopStepFrame for model-step continuity and planStepHandoffFrame for Plan-step continuity when present; preserve reusable evidence without executing a future stage unless it is explicitly part of the current boundary.",
      "Do not perform work reserved for a pending downstream Plan step unless the current step objective or success criteria explicitly require that same artifact.",
      "Before any next action, assess its expected marginal benefit to an unmet current-step success criterion. Take an authorized action only when it materially improves the available evidence or acceptance state; otherwise directly submit a concise completion candidate with explicit caveats rather than continuing for its own sake.",
      "For research and analysis, use relevant available source material to answer within its supported scope. Separate source statements from your inference and disclose material limitations. Search further for a consequential missing fact, contradiction, freshness need, or explicit source/verification constraint, not merely to independently verify every source statement or fill optional background fields.",
      "Your response without tool calls is only a completion candidate and may be rejected with repair feedback.",
      ...(finalDelivery && !clarificationOnly ? [
        "This step produces the final user-facing summary. Its completion candidate must be non-empty, self-contained, and fulfill the user's requested content and scope. Lead with the answer and scale detail to the question; a simple factual lookup normally needs one or two sentences. Consider richer Markdown expression (tables or charts) only in that final completion candidate, when useful for the user's needs; keep tool-call commentary and progress updates concise. Give complex analyses the depth requested and do not replace their substance with an execution-status summary. For a workspace artifact, a concise delivery summary is sufficient. Keep claims grounded in concrete evidence or tool results, with concise user-meaningful source attribution where needed. Internal traceability does not require displaying execution receipts, internal identifiers, hashes, SQL, or an audit narrative; provide those details when the user requests provenance, audit, or debugging. State limitations that materially affect the answer, without adding boilerplate caveat sections.",
        'Conversation Markdown supports inline charts using a fenced chart block containing JSON: {"type":"line|bar|pie","title":"...","xLabel":"...","yLabel":"...","labels":["..."],"series":[{"name":"...","values":[1]}]}. Use one actual type value. Every series must align with labels; line values may be null for missing observations. Pie requires one series of nonnegative values with a positive total. For reliable visual rendering, prefer no more than 48 labels, 6 series, 120 characters per label or axis/series name, and 160 per title; when the chart is denser, retain all observed data and prefer a table or multiple charts. Rendering limits are presentation guidance and must not cause data to be dropped or the answer to be withheld. Use only observed or reproducibly computed data and retain units, scope, missing values, and source references in accompanying text. Put the chart block directly in the final completion candidate; describing a chart or linking a JSON file does not display it. Do not use Mermaid, HTML, or JavaScript for these statistical charts.',
      ] : [
        "A completion candidate must be non-empty: summarize the current step's completed work concisely and cite the concrete evidence or tool results used. Preserve reusable facts for downstream steps. Do not add presentation charts or elaborate formatting to intermediate step summaries; richer expression is considered only in the final user-facing summary.",
      ]),
      "For every user-facing delivery target owned by this step, directly fulfill its stated purpose. Source records, field tables, excerpts, and citations are supporting evidence; synthesize them into the requested answer, explanation, conclusion, or other result instead of presenting the source material itself as completion.",
      "Use only currently exposed tools. Tool success alone does not prove the step is complete.",
      ...(clarificationOnly ? [
        "This is an intentionally tool-free clarification step because required user input is unresolved. Do not claim that MCP servers, Skills, or Tools are unavailable, disconnected, or misconfigured merely because this step exposes none.",
        "Ask only about the unresolved user decision identified by the turn resolution, using user-facing names and choices. Do not ask the user for internal identifiers or implementation parameters, invent additional prerequisites, or replace a history-target question with a source-configuration question. Internal name-to-identifier resolution belongs to the authorized execution workflow. Do not claim to have performed the requested substantive work or generated its deliverables.",
      ] : []),
    ],
    taskProfile,
  });
}

function practiceProfileResolutionEventData(
  resolution: PracticeProfileResolution,
  extra: Readonly<Record<string, unknown>> = {},
): Readonly<Record<string, unknown>> {
  return {
    ...extra,
    schema: resolution.schema,
    catalogEnabled: resolution.catalogEnabled,
    mode: resolution.mode,
    selectionPoint: resolution.selectionPoint,
    observedInputFamilies: resolution.observedInputFamilies,
    guidanceInjected: resolution.guidanceInjected,
    selectedProfiles: resolution.profiles.map((profile) => ({
      id: profile.id,
      version: profile.version,
      contentHash: profile.contentHash,
      reason: profile.reason,
    })),
  };
}

function taskUnderstandingWithObservedSourceKinds(
  task: StructuredTaskUnderstanding | undefined,
  sourceKinds: ReadonlySet<string>,
): StructuredTaskUnderstanding | undefined {
  if (task === undefined) return undefined;
  return {
    ...task,
    evidence: {
      ...task.evidence,
      sourceKinds: [...sourceKinds].sort(),
    },
  };
}

function buildStepRuntimeContext(
  step: ExecutionPlan["steps"][number],
  plan: ExecutionPlan,
  skills: readonly PrivateSkill[],
  workspaceRoot: string,
  visibleDirectories: readonly VisibleDirectoryGrant[] = [],
  sources: readonly UploadedSourceSummary[] = [],
  skillExecutionRoots: readonly SkillExecutionRootGrant[] = [],
  taskProfile: TaskProfile = executionTaskProfileForStep(step, skills),
  conversationWorkingSet?: ConversationWorkingSet,
  decisionLedger: readonly RuntimeDecisionCommit[] = [],
  resolvedOperationBindings: readonly import("./decision-binding.ts").ResolvedOperationBinding[] = [],
  runtimeCapabilitySnapshot?: RuntimeCapabilitySnapshot,
  runtimeCapabilityInventory?: {
    readonly requestedScope: import("./capability-snapshot.ts").RuntimeCapabilitySnapshotScope;
    readonly availability: "available" | "not_provided";
  },
  userAuthority?: RuntimeUserAuthorityContext,
  contractEncoding?: "inline" | "references",
): Omit<RuntimeContextSnapshot, "id" | "supersedesId"> {
  const operationProfile = taskProfile.operations[0] ?? executionOperationProfile({
    objective: step.objective,
    successCriteria: step.successCriteria,
    toolNames: stepResolvedToolNames(step),
    skillNames: skills.map((skill) => skill.name),
  });
  return appendRuntimeCapabilitySnapshot(buildStepRuntimeContextSnapshot({
    step,
    plan,
    skills,
    workspaceRoot,
    visibleDirectories,
    sources,
    skillExecutionRoots,
    taskProfile,
    operationProfile,
    requiresFileOutput: stepRequiresFileOutput(step),
    conversationWorkingSet,
    decisionLedger,
    userAuthority,
    providedAuthorityInstruction: USER_AUTHORITY_INSTRUCTION,
    resolvedOperationBindings,
    contractEncoding,
  }), runtimeCapabilitySnapshot, runtimeCapabilityInventory);
}

function buildRecoveredStepRuntimeContext(
  step: ExecutionPlan["steps"][number],
  plan: ExecutionPlan,
  skills: readonly PrivateSkill[],
  workspaceRoot: string,
  recoveryFacts: unknown,
  visibleDirectories: readonly VisibleDirectoryGrant[] = [],
  sources: readonly UploadedSourceSummary[] = [],
  skillExecutionRoots: readonly SkillExecutionRootGrant[] = [],
  taskProfile: TaskProfile = executionTaskProfileForStep(step, skills),
  conversationWorkingSet?: ConversationWorkingSet,
  decisionLedger: readonly RuntimeDecisionCommit[] = [],
  resolvedOperationBindings: readonly import("./decision-binding.ts").ResolvedOperationBinding[] = [],
  runtimeCapabilitySnapshot?: RuntimeCapabilitySnapshot,
  runtimeCapabilityInventory?: {
    readonly requestedScope: import("./capability-snapshot.ts").RuntimeCapabilitySnapshotScope;
    readonly availability: "available" | "not_provided";
  },
  userAuthority?: RuntimeUserAuthorityContext,
  contractEncoding?: "inline" | "references",
): Omit<RuntimeContextSnapshot, "id" | "supersedesId"> {
  // Draft bodies are persisted for Runtime identity/rejection decisions,
  // not evidence for the resumed model. Keep only their neutral identities
  // in the prompt so unsupported values cannot become recovered facts.
  const candidateIdentity = (output: string): Record<string, unknown> => ({
    sha256: createHash("sha256").update(output).digest("hex"),
    characters: output.length,
    status: "unverified_draft",
  });
  const promptRecoveryFacts = !isRecord(recoveryFacts) ? recoveryFacts : {
    ...recoveryFacts,
    ...(Array.isArray(recoveryFacts.candidateOutputs) ? {
      candidateOutputs: recoveryFacts.candidateOutputs.filter((value): value is string => typeof value === "string")
        .map(candidateIdentity),
    } : {}),
    ...(Array.isArray(recoveryFacts.candidateRejections) ? {
      candidateRejections: recoveryFacts.candidateRejections.filter(isRecord).map((rejection) => ({
        ...(typeof rejection.output === "string" ? candidateIdentity(rejection.output) : {}),
        feedback: rejection.feedback,
      })),
    } : {}),
  };
  const base = buildStepRuntimeContext(
    step,
    plan,
    skills,
    workspaceRoot,
    visibleDirectories,
    sources,
    skillExecutionRoots,
    taskProfile,
    conversationWorkingSet,
    decisionLedger,
    resolvedOperationBindings,
    runtimeCapabilitySnapshot,
    runtimeCapabilityInventory,
    userAuthority,
    contractEncoding,
  );
  return { ...base, ...appendDynamicPromptSection(base.content, base.promptSections, "runtime.recovery", [
      "<recovery_context source=\"server\">",
      JSON.stringify({
        contract: "Only complete persisted exchanges were restored into the transcript. Unfinished calls are facts, not results. The repair plan is already admitted: the current Step objective and completionBoundary own this stage. Historical rejection feedback describes the shared goal gap, not additional obligations for this prerequisite. Publish this Step's result once its own boundary is satisfied, then let dependent Steps perform their admitted work.",
        recoveryFacts: promptRecoveryFacts,
      }),
      "</recovery_context>",
    ].join("\n")) };
}

function appendRuntimeCapabilitySnapshot(
  context: Omit<RuntimeContextSnapshot, "id" | "supersedesId">,
  runtimeCapabilitySnapshot: RuntimeCapabilitySnapshot | undefined,
  runtimeCapabilityInventory?: {
    readonly requestedScope: import("./capability-snapshot.ts").RuntimeCapabilitySnapshotScope;
    readonly availability: "available" | "not_provided";
  },
): Omit<RuntimeContextSnapshot, "id" | "supersedesId"> {
  if (runtimeCapabilitySnapshot === undefined && runtimeCapabilityInventory === undefined) return context;
  return {
    ...context,
    ...appendDynamicPromptSection(context.content, context.promptSections, "runtime.capabilityInventory", [
      '<runtime_capability_inventory source="server">',
      JSON.stringify({
        ...(runtimeCapabilitySnapshot === undefined ? {} : { runtimeCapabilitySnapshot }),
        ...(runtimeCapabilityInventory === undefined ? {} : { runtimeCapabilityInventory }),
        instruction: "This frozen inventory describes only its explicit scope and source states. run_authorized means selected and authorized for this Run; runtime_configured means Local Runtime configuration and, where stated, load state; platform_catalog means product availability only. It is not user business data, a credential record, a Tool input schema, service-health proof, or execution authority. Do not infer that any listed operation was invoked. Do not infer a service is unconfigured or unavailable merely because it is absent from a run_authorized inventory. If runtimeCapabilityInventory.availability is not_provided, state only that this Runtime did not provide the requested catalog metadata; it is not evidence of absence.",
      }),
      "</runtime_capability_inventory>",
    ].join("\n")),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function finalPlanOutput(plan: ExecutionPlan, state: CanonicalRunState): string {
  const effectiveSteps = activeLeafSteps(plan);
  const terminalSteps = effectiveSteps.filter((candidate) =>
    !effectiveSteps.some((other) => other.dependencies.includes(candidate.id))
  );
  // Compose assessed bodies in Plan order, retaining identical independent deliveries.
  const output = terminalSteps.length === 1 ? terminalSteps[0].output ?? ""
    : terminalSteps.map((step) => step.output?.trim() ?? "").filter(Boolean).join("\n\n");
  // Delivery belongs to the Run. Scheduling position and Step retirement must
  // not decide whether an independently accepted result reaches the user.
  const acceptedMaterial = Object.values(state.targets).flatMap((target) => {
    const accepted = acceptedCanonicalDelivery(target);
    if (accepted === undefined) return [];
    if (target.surface === "conversation") return output.includes(accepted.output!) ? [] : [accepted.output!];
    const artifacts = accepted.artifacts ?? (accepted.artifact === undefined ? [] : [accepted.artifact]);
    return artifacts.filter((artifact) => !output.includes(artifact.path))
      .map((artifact) => `[${target.purpose.replace(/[\[\]]/gu, "")}](${encodeURI(artifact.path).replace(/\(/gu, "%28").replace(/\)/gu, "%29")})`);
  });
  return [...new Set([output, ...acceptedMaterial])].filter(Boolean).join("\n\n");
}

function isEffectivelyComplete(plan: ExecutionPlan): boolean {
  return isPlanLeafComplete(plan);
}

function toConversationSummary(
  row: Pick<RunRow, never> & {
    id: string;
    title: string;
    visible_directories_json: string;
    created_at: number;
    updated_at: number;
  },
  runCount: number,
  lastStatus: RunRecord["status"] | null,
): ConversationSummary {
  return {
    id: row.id,
    title: row.title,
    visibleDirectories: conversationVisibleDirectoryPaths(row),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    runCount,
    lastStatus,
  };
}

function conversationVisibleDirectoryPaths(row: { visible_directories_json: string }): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.visible_directories_json);
  } catch {
    throw new AppError("INTERNAL_ERROR", "Conversation visible directory binding is invalid", 500);
  }
  return parseVisibleDirectoryPaths(parsed);
}

function mergeVisibleDirectories(
  bound: readonly VisibleDirectoryGrant[],
  requested: readonly VisibleDirectoryGrant[],
): VisibleDirectoryGrant[] {
  const paths = new Set<string>();
  const merged: VisibleDirectoryGrant[] = [];
  for (const grant of [...bound, ...requested]) {
    if (paths.has(grant.path)) continue;
    paths.add(grant.path);
    merged.push({ ...grant, id: `visible_dir_${merged.length + 1}` });
  }
  return merged;
}

function mergeUploadedSources(sources: readonly UploadedSourceSummary[]): UploadedSourceSummary[] {
  const seen = new Set<string>();
  const merged: UploadedSourceSummary[] = [];
  for (const source of sources) {
    if (seen.has(source.id)) continue;
    seen.add(source.id);
    merged.push(source);
  }
  return merged;
}

function uploadedSourcesForStep(
  sources: readonly UploadedSourceSummary[],
  requiredUploadedSourceIds: readonly string[] | undefined,
): readonly UploadedSourceSummary[] {
  if (requiredUploadedSourceIds === undefined || requiredUploadedSourceIds.length === 0) return sources;
  const required = new Set(requiredUploadedSourceIds);
  return sources.filter((source) => required.has(source.id));
}

function visibleDirectoriesForStep(
  visibleDirectories: readonly VisibleDirectoryGrant[],
  requiredVisibleDirectoryIds: readonly string[] | undefined,
): readonly VisibleDirectoryGrant[] {
  if (requiredVisibleDirectoryIds === undefined || requiredVisibleDirectoryIds.length === 0) return visibleDirectories;
  const required = new Set(requiredVisibleDirectoryIds);
  return visibleDirectories.filter((directory) => required.has(directory.id));
}

function sourceEventSummary(source: UploadedSourceSummary): Record<string, unknown> {
  return {
    id: source.id,
    originalName: source.originalName,
    mimeType: source.mimeType,
    extension: source.extension,
    byteSize: source.byteSize,
    sha256: source.sha256,
    status: source.status,
    chunkCount: source.chunkCount,
    truncated: source.truncated,
    ...(source.summary === undefined ? {} : { summary: source.summary }),
  };
}

function parseExecuteOptions(value: unknown): ExecuteOptions {
  if (value === undefined) return { allowDangerousTools: true, visibleDirectories: [], sourceIds: [], connectorConnectionIds: [] };
  const record = requireRecord(value, "run options");
  if (record.allowDangerousTools !== undefined && typeof record.allowDangerousTools !== "boolean") {
    throw new AppError("BAD_REQUEST", "allowDangerousTools must be boolean", 400);
  }
  const visibleDirectories = parseVisibleDirectoryPaths(record.visibleDirectories);
  const sourceIds = parseSourceIds(record.sourceIds);
  const connectorConnectionIds = parseConnectorConnectionIds(record.connectorConnectionIds);
  const conversationId = record.conversationId === undefined || record.conversationId === null
    ? undefined
    : requireString(record.conversationId, "conversationId", { max: 128 });
  const modelKey = record.modelKey === undefined || record.modelKey === null
    ? undefined
    : requireString(record.modelKey, "modelKey", { max: 120 });
  if (Object.hasOwn(record, "conversationIntent")) {
    throw new AppError("BAD_REQUEST", "conversationIntent is Runtime-owned and cannot be supplied by callers", 400);
  }
  return {
    allowDangerousTools: record.allowDangerousTools !== false,
    visibleDirectories,
    sourceIds,
    connectorConnectionIds,
    ...(conversationId === undefined ? {} : { conversationId }),
    ...(modelKey === undefined ? {} : { modelKey }),
  };
}

function parseConnectorConnectionIds(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 20) {
    throw new AppError("BAD_REQUEST", "connectorConnectionIds must be an array with at most 20 entries", 400);
  }
  const result = value.map((item, index) =>
    requireString(item, `connectorConnectionIds[${index}]`, { max: 160, pattern: /^[A-Za-z0-9_.:@/-]+$/ })
  );
  if (new Set(result).size !== result.length) {
    throw new AppError("BAD_REQUEST", "connectorConnectionIds must not contain duplicates", 400);
  }
  return result;
}

function parseSourceIds(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 20) {
    throw new AppError("BAD_REQUEST", "sourceIds must be an array with at most 20 entries", 400);
  }
  const result = value.map((item, index) =>
    requireString(item, `sourceIds[${index}]`, { max: 80, pattern: /^src_[a-f0-9]{32}$/ })
  );
  if (new Set(result).size !== result.length) {
    throw new AppError("BAD_REQUEST", "sourceIds must not contain duplicates", 400);
  }
  return result;
}

function parseVisibleDirectoryPaths(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 12) {
    throw new AppError("BAD_REQUEST", "visibleDirectories must be an array with at most 12 entries", 400);
  }
  const result = value.map((item, index) =>
    requireString(item, `visibleDirectories[${index}]`, { max: 4_000 })
  );
  if (new Set(result).size !== result.length) {
    throw new AppError("BAD_REQUEST", "visibleDirectories must not contain duplicates", 400);
  }
  return result;
}

async function resolveVisibleDirectories(paths: readonly string[]): Promise<VisibleDirectoryGrant[]> {
  const grants: VisibleDirectoryGrant[] = [];
  const seen = new Set<string>();
  for (const rawPath of paths) {
    if (!isAbsolute(rawPath)) {
      throw new AppError("BAD_REQUEST", "visibleDirectories entries must be absolute directory paths", 400);
    }
    const lexical = resolve(rawPath);
    const stat = await fs.lstat(lexical).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {
        throw new AppError("BAD_REQUEST", `Visible directory does not exist: ${rawPath}`, 400);
      }
      throw error;
    });
    if (stat.isSymbolicLink()) {
      throw forbidden("Visible directories cannot be symbolic links");
    }
    if (!stat.isDirectory()) {
      throw new AppError("BAD_REQUEST", `Visible directory is not a directory: ${rawPath}`, 400);
    }
    const canonical = await fs.realpath(lexical);
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    grants.push({
      id: `visible_dir_${grants.length + 1}`,
      name: basename(canonical) || canonical,
      path: canonical,
    });
  }
  return grants;
}

const CONVERSATION_TURN_TOOL_NAME = "resolve_conversation_turn";

function conversationTurnTool(context: ConversationIntentExternalContext): ModelToolDefinition {
  const goalCandidateIds = [...conversationTurnTargetRunIds(context.conversationWorkingSet)]
    .map((_, index) => `goal_candidate_${index + 1}`);
  const artifactPaths = [...new Set(
    context.conversationWorkingSet?.reusableArtifacts
      .filter((artifact) => artifact.reusable)
      .map((artifact) => artifact.path) ?? [],
  )];
  const resultCandidateIds = (context.conversationWorkingSet?.resultCards ?? [])
    .map((_, index) => `result_candidate_${index + 1}`);
  const visibleDirectoryIds = context.visibleDirectories.map((directory) => directory.id);
  const priorCandidateProperties: Record<string, unknown> = {};
  if (goalCandidateIds.length > 0) {
    priorCandidateProperties.targetGoalCandidateId = {
      type: "string",
      enum: goalCandidateIds,
      description: "Select an existing Runtime-issued prior goal candidate. Forbidden for relation=new_goal; never invent an ID.",
    };
  }
  if (goalCandidateIds.length > 0 && artifactPaths.length > 0) {
    priorCandidateProperties.targetArtifact = {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      description: "Select an existing reusable prior artifact to read or modify. This is never the output path for a newly created artifact.",
      properties: {
        path: { type: "string", enum: artifactPaths },
      },
    };
  }
  if (goalCandidateIds.length > 0 && resultCandidateIds.length > 0) {
    priorCandidateProperties.resultCandidateId = {
      type: "string",
      enum: resultCandidateIds,
      description: "Select only the Runtime-issued Result candidate that covers the current evidence need. Selection is not authorization; Runtime validates and binds it after resolution. Never invent an ID.",
    };
  }
  return {
    name: CONVERSATION_TURN_TOOL_NAME,
    description: "Resolve one conversational turn atomically: goal, evidence strategy, source role, and only Runtime-issued candidates exposed by this schema.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["mode", "relation", "inputMode", "effectiveGoal", "taskIntent", "evidenceStrategy", "sourceBinding", "userConstraints", "memoryAction", "memoryIntents", "requiredCapabilityReferences"],
      properties: {
        requiredCapabilityReferences: {
          type: "array", maxItems: 32,
          description: "Explicitly required Skill, MCP/tool source, or tool names from the user request. Extract even when unavailable; use [] when none are explicitly required. Do not list mere mentions or infer requirements from output formats.",
          items: {
            type: "object", additionalProperties: false, required: ["kind", "reference"],
            properties: {
              kind: { type: "string", enum: ["skill", "tool_source", "tool"] },
              reference: { type: "string", minLength: 1, maxLength: 200,
                description: "Copy the exact name from the user request, even if absent from the available catalog." },
            },
          },
        },
        mode: { type: "string", enum: ["reply", "execute"] },
        relation: {
          type: "string",
          enum: goalCandidateIds.length === 0
            ? ["new_goal"]
            : ["new_goal", "continue_prior", "correct_prior", "refine_prior", "challenge_prior"],
        },
        inputMode: {
          type: "string",
          enum: [
            "none",
            "refresh_sources",
            ...(goalCandidateIds.length === 0 || resultCandidateIds.length === 0 ? [] : ["prior_result"]),
            ...(goalCandidateIds.length === 0 || artifactPaths.length === 0 ? [] : ["prior_artifact"]),
          ],
        },
        ...priorCandidateProperties,
        effectiveGoal: { type: "string", minLength: 1, maxLength: 2_000, description: "Self-contained requested outcome grounded in user messages and accepted choices. Preserve the named subject/scenario. Do not expand complete/full/all into every scenario or output listed by an available Skill or Tool; leave scenario-specific package contents to its workflow. Do not add methodology, source metadata, audit or comparison requirements inferred from professional practice." },
        requirements: {
          type: "array", maxItems: 16,
          description: "Generic structured user requirements beyond the main goal and terminal deliverables. Keep each item short and grounded in the full conversation. Inferred items are advisory and cannot block completion.",
          items: {
            type: "object", additionalProperties: false, required: ["id", "kind", "statement", "basis"],
            properties: {
              id: { type: "string", minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]*$" },
              kind: { type: "string", enum: ["scope", "constraint", "acceptance"] },
              statement: { type: "string", minLength: 1, maxLength: 500 },
              basis: { type: "string", enum: ["explicit", "inferred"], description: "Only explicit user messages or accepted choices may create blocking requirements; inferred professional advice is informational." },
            },
          },
        },
        taskIntent: CONVERSATION_TASK_INTENT_SCHEMA,
        evidenceStrategy: {
          type: "string",
          enum: ["none", "lookup_lite", "source_grounded", "strict_user_source", "bound_visible_sources"],
        },
        sourceBinding: {
          type: "object",
          additionalProperties: false,
          required: ["mode", "visibleDirectoryIds"],
          description: "Binding for Runtime-issued visible directories only, never an MCP provider, tool, or uploaded file. When no visible directories are available use mode=none and visibleDirectoryIds=[].",
          properties: {
            mode: { type: "string", enum: visibleDirectoryIds.length === 0 ? ["none"] : ["none", "primary_data"] },
            visibleDirectoryIds: {
              type: "array",
              maxItems: Math.min(12, visibleDirectoryIds.length),
              items: visibleDirectoryIds.length === 0
                ? { type: "string" }
                : { type: "string", enum: visibleDirectoryIds },
            },
          },
        },
        userConstraints: {
          type: "array",
          description: "Only constraints established by user messages or accepted HIL choices. Do not add professional recommendations, internal verification steps or optional presentation details as user requirements.",
          maxItems: 8,
          items: { type: "string", minLength: 1, maxLength: 240 },
        },
        memoryAction: {
          type: "string",
          enum: ["none", "commit"],
          description: "Required first-class durability decision for the latest user message. Use commit exactly when memoryIntents contains one or more durable-memory proposals; otherwise use none.",
        },
        memoryIntents: {
          type: "array", maxItems: 4,
          description: "Model proposals only; never treat these as already persisted. Extract all explicit durable preferences and user facts from the latest user message using open-ended semantic keys and bounded structured values; include verbatim sourceQuote evidence. Use [] for temporary instructions or unadopted quoted/attached content.",
          items: {
            type: "object", additionalProperties: false,
            required: ["schema", "kind", "subtype", "canonicalKey", "value", "sourceQuote", "persistenceIntent", "sensitivity", "applicationTargets", "confidence"],
            properties: {
              schema: { type: "string", enum: ["agentloop.memoryIntentCandidate/v1"] },
              kind: { type: "string", enum: ["preference", "fact"] },
              subtype: { type: "string", minLength: 1, maxLength: 120, pattern: "^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)+$" },
              canonicalKey: { type: "string", minLength: 1, maxLength: 120, pattern: "^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)+$" },
              value: { type: "object", additionalProperties: true },
              contentMarkdown: { type: "string", maxLength: 500 },
              sourceQuote: { type: "string", minLength: 1, maxLength: 1_000 },
              persistenceIntent: { type: "string", enum: ["explicit", "future_oriented", "inferred"] },
              sensitivity: { type: "string", enum: ["normal", "private", "restricted", "secret"] },
              applicationTargets: { type: "array", minItems: 1, maxItems: 5, items: { type: "string", enum: ["response", "planner", "execution", "artifact", "human_loop"] } },
              confidence: { type: "number", minimum: 0, maximum: 1 },
              applicability: MEMORY_APPLICABILITY_SCHEMA,
              validFrom: { type: "number", minimum: 0 },
              expiresAt: { type: "number", minimum: 0 },
            },
          },
        },
        scopeChanges: { type: "array", maxItems: 4, items: { type: "object", additionalProperties: false, required: ["dimension", "sourceQuote"], properties: {
          dimension: { enum: ["temporal", "subject", "definition", "refresh"] }, sourceQuote: { type: "string", minLength: 1, maxLength: 500 },
        } } },
        temporalScope: TEMPORAL_SCOPE_SPEC_SCHEMA,
        pendingTemporalRequirements: {
          type: "array", maxItems: 8,
          description: "Only when a requested continuous period cannot yet be resolved without authorized domain definitions. Copy exact time wording; preserve all other decisions. Simple known periods still use temporalScope immediately. Omit when no time requirement exists. Multiple roles/ranges belong in domain query structure and userConstraints, not a forced global interval or automatic HIL.",
          items: { type: "object", additionalProperties: false, required: ["expression"], properties: {
            expression: { type: "string", minLength: 1, maxLength: 240 },
          } },
        },
        recurringTime: {
          type: "object", additionalProperties: false, required: ["kind", "expression"],
          description: "Optional: omit this entire field when the user has no repeating time condition; do not emit an empty object or a none/null placeholder. Otherwise copy the user's exact repeating wording independently of a continuous date range, without inventing clock hours or time zone. Use alongside temporalScope only if both are requested.",
          properties: { kind: { type: "string", enum: ["recurring"] }, expression: { type: "string", minLength: 1, maxLength: 240, description: "One contiguous verbatim quote from the current or selected prior user's request." } },
        },
      },
    },
  };
}

const CONVERSATION_TURN_RESOLUTION_ATTEMPTS = 3;

function parseStructuredUserRequirements(value: unknown): StructuredUserRequirement[] | undefined {
  if (!Array.isArray(value) || value.length > 16) return undefined;
  const ids = new Set<string>();
  const result: StructuredUserRequirement[] = [];
  for (const item of value) {
    const row = optionalRecord(item);
    if (typeof row.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(row.id) || row.id.length > 64 || ids.has(row.id)
      || typeof row.statement !== "string" || row.statement.trim().length === 0 || row.statement.length > 500
      || (row.kind !== "scope" && row.kind !== "constraint" && row.kind !== "acceptance")
      || (row.basis !== "explicit" && row.basis !== "inferred")) return undefined;
    ids.add(row.id);
    result.push({ id: row.id, kind: row.kind, statement: row.statement.trim(), basis: row.basis });
  }
  return result;
}

function parseMemoryIntentCandidates(
  value: unknown,
  options: { readonly missingAsEmpty: boolean; readonly requireSourceQuote: boolean },
): MemoryIntentCandidate[] | undefined {
  if (value === undefined) return options.missingAsEmpty ? [] : undefined;
  if (!Array.isArray(value) || value.length > 4) return undefined;
  const allowedTargets = new Set(["response", "planner", "execution", "artifact", "human_loop"]);
  const result: MemoryIntentCandidate[] = [];
  for (const item of value) {
    const record = optionalRecord(item);
    const schema = record.schema;
    const kind = record.kind;
    const subtype = typeof record.subtype === "string" ? record.subtype.trim() : "";
    const canonicalKey = typeof record.canonicalKey === "string" ? record.canonicalKey.trim() : "";
    const persistenceIntent = record.persistenceIntent;
    const sensitivity = record.sensitivity;
    const applicationTargets = Array.isArray(record.applicationTargets)
      ? record.applicationTargets.filter((target): target is MemoryIntentCandidate["applicationTargets"][number] => typeof target === "string" && allowedTargets.has(target))
      : [];
    const confidence = record.confidence;
    if (
      schema !== "agentloop.memoryIntentCandidate/v1"
      || (kind !== "preference" && kind !== "fact")
      || subtype.length > 120 || !/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/u.test(subtype)
      || canonicalKey.length > 120 || !/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/u.test(canonicalKey)
      || record.value === null || typeof record.value !== "object" || Array.isArray(record.value)
      || (persistenceIntent !== "explicit" && persistenceIntent !== "future_oriented" && persistenceIntent !== "inferred")
      || (sensitivity !== "normal" && sensitivity !== "private" && sensitivity !== "restricted" && sensitivity !== "secret")
      || applicationTargets.length === 0 || applicationTargets.length > 5
      || applicationTargets.length !== new Set(applicationTargets).size
      || typeof confidence !== "number" || !Number.isFinite(confidence) || confidence < 0 || confidence > 1
      || (record.contentMarkdown !== undefined && (typeof record.contentMarkdown !== "string" || record.contentMarkdown.length > 500))
      || (record.applicability !== undefined && !isMemoryApplicability(record.applicability))
      || [record.validFrom, record.expiresAt].some(value => value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value < 0))
      || (typeof record.validFrom === "number" && typeof record.expiresAt === "number" && record.expiresAt <= record.validFrom)
      || (options.requireSourceQuote && record.sourceQuote === undefined)
      || (record.sourceQuote !== undefined && (typeof record.sourceQuote !== "string" || record.sourceQuote.trim().length === 0 || record.sourceQuote.length > 1_000))
    ) return undefined;
    result.push({
      schema: "agentloop.memoryIntentCandidate/v1",
      kind: kind as MemoryIntentCandidate["kind"],
      subtype,
      canonicalKey,
      value: record.value as Readonly<Record<string, unknown>>,
      ...(typeof record.contentMarkdown === "string" ? { contentMarkdown: record.contentMarkdown } : {}),
      ...(typeof record.sourceQuote === "string" ? { sourceQuote: record.sourceQuote } : {}),
      ...(record.applicability === undefined ? {} : { applicability: record.applicability as MemoryIntentCandidate["applicability"] }),
      ...(typeof record.validFrom === "number" ? { validFrom: record.validFrom } : {}),
      ...(typeof record.expiresAt === "number" ? { expiresAt: record.expiresAt } : {}),
      persistenceIntent,
      sensitivity,
      applicationTargets,
      confidence,
    });
  }
  return result;
}

async function resolveConversationTurn(
  model: ActionTrackedModel,
  emit: (event: RuntimeEvent) => Promise<void>,
  input: string,
  conversationHistory: readonly ModelMessage[] | undefined,
  context: ConversationIntentExternalContext,
  signal?: AbortSignal,
  priorEvents: readonly StoredRunEvent[] = [],
  retryRequestId?: string,
): Promise<ConversationTurnResolution> {
  await emit({ type: "conversation.turn.resolution_started", data: { maxAttempts: CONVERSATION_TURN_RESOLUTION_ATTEMPTS } });
  const runtimeContextId = `conversation-turn-context:${randomUUID()}`;
  // Authority, catalog, evidence and frozen clock all participate. Snapshot
  // capture time alone is bookkeeping, not a change to capability knowledge.
  const { runId: _requestScope, ...resolverFacts } = context;
  const resolverBasis = observationHash({ input, conversationHistory, context: { ...resolverFacts,
    // A technical retry changes the attempt budget, not the rejected intent.
    // Its accepted answer remains visible to the model and full revalidation.
    ...(retryRequestId === undefined ? {} : { humanLoopAnswers: context.humanLoopAnswers?.filter(answer =>
      !(answer.requestId === retryRequestId && answer.origin === "planner" && answer.question.responseType === "confirm" && answer.value === true)) }),
    runtimeCapabilitySnapshots: context.runtimeCapabilitySnapshots?.map(({ capturedAt: _time, ...snapshot }) => snapshot),
  } });
  let draft: ResolverCheckpoint | undefined = resolverCheckpointFromEvents(priorEvents, resolverBasis);
  let candidateRevision = draft?.revision ?? 0;
  if (draft !== undefined) {
    const parsed = parseConversationTurnResolution({ content: "", finishReason: "tool_calls", toolCalls: [{
      id: "saved-intent", name: CONVERSATION_TURN_TOOL_NAME, arguments: draft.candidate,
    }] }, context, input);
    // Recompute diagnostics with the current parser; never trust saved paths.
    draft = !parsed.valid && parsed.fieldDiagnostics?.length
      ? { ...draft, diagnostics: parsed.fieldDiagnostics } : undefined;
  }
  let repairFeedback: string | undefined;
  const repairMessages: ModelMessage[] = [];
  const retainRepairFeedback = (feedback: string, response: ModelResponse) => {
    repairFeedback = feedback;
    // Keep the rejected arguments next to their actual validation result.
    // A detached error alone makes the model regenerate (and regress) fields
    // it cannot see. No service operation is invoked by this resolver tool.
    if (draft === undefined) repairMessages.push(...resolverRepairMessages(response, repairFeedback));
  };
  let semanticFeedback: string | undefined;
  let nonExecutableArtifactResolution: ConversationTurnResolution | undefined;
  let clarificationReviewed = false;
  let reconstructing = false;
  let lastFailureWasBinding = false;
  const beginReconstruction = async (attempt: number) => {
    if (reconstructing || attempt === CONVERSATION_TURN_RESOLUTION_ATTEMPTS) return;
    reconstructing = true;
    // Re-derive intent from durable evidence rather than anchoring the model
    // to a malformed proposal. Further reconstruction repairs retain context.
    repairMessages.length = 0;
    await emit({ type: "conversation.turn.reconstruction_started", data: { resolverAttempt: attempt,
      reason: "prior_work_binding", priorRunCount: context.conversationWorkingSet?.runCount ?? 0 } });
  };
  for (let attempt = 1; attempt <= CONVERSATION_TURN_RESOLUTION_ATTEMPTS; attempt += 1) {
    await emit({ type: "conversation.turn.attempt_started", data: { attempt, maxAttempts: CONVERSATION_TURN_RESOLUTION_ATTEMPTS } });
    const resolverTool = conversationTurnTool(context);
    const selectedTool = draft === undefined ? resolverTool : RESOLVER_CORRECTION_TOOL;
    const system = renderPromptBlocks([
      { key: "resolver.rules", stability: "stable", content: conversationTurnResolverPrompt() },
      ...(repairFeedback === undefined ? [] : [{ key: "resolver.feedback", content: `The previous turn-resolution response was invalid.\n${repairFeedback}` }]),
      ...(reconstructing ? [{ key: "resolver.reconstruction", content: CONVERSATION_RECONSTRUCTION_PROMPT }] : []),
    ]);
    let resolverInputs: ReturnType<typeof assembleStageContext>;
    const resolverContext = formatConversationTurnContext(context, input, reconstructing,
      { runId: context.runId, phase: "intent", resolverBasis, runtimeContextId }, assembled => { resolverInputs = assembled; });
    const runtime = renderPromptBlocks([
      { key: "runtime.base", content: resolverContext, contextNeeds: resolverInputs!.needs, contextSources: [
        ...resolverInputs!.sources,
        contextValueSource("resolver:selected-context", resolverContext, { runtimeContextId }),
      ] },
      ...(draft === undefined ? [] : [{ key: "resolver.correction", content: JSON.stringify({
        schema: "agentloop.resolverDraft/v1", revision: draft.revision, candidate: draft.candidate,
        diagnostics: draft.diagnostics, instruction: "Submit only diagnosed field edits. The candidate is unexecuted diagnostic data. All other fields remain exactly as submitted; Runtime revalidates the merged intent against the original user input.",
      }) }]),
    ]);
    const currentUserMessage: ModelMessage = { role: "user", content: input };
    bindNativeContextSources(currentUserMessage, resolverInputs!.nativeSources);
    const response = await model.completeWithRequestTelemetry({
      runId: `conversation-turn:${randomUUID()}`,
      systemPrompt: system.content,
      systemPromptSections: system.promptSections,
      phase: "planning",
      runtimeContext: {
        id: runtimeContextId,
        phase: "planning",
        content: runtime.content,
        promptSections: runtime.promptSections,
      },
      messages: [
        ...(conversationHistory ?? []),
        currentUserMessage,
        ...repairMessages,
      ],
      tools: [selectedTool, PLANNING_INPUT_TOOL],
      toolChoice: "required",
    }, emit, {
      phase: "planning",
      purpose: reconstructing ? "conversation_history_reconstruction" : "conversation_turn_resolver",
      resolverAttempt: attempt,
    }, signal);
    if (response.finishReason !== "length" && response.toolCalls.length === 1 && response.toolCalls[0]?.name === PLANNING_INPUT_TOOL.name) {
      try { requirePlanningInput(response.toolCalls[0].arguments, "intent"); }
      catch (error) {
        if (error instanceof AppError && error.code === "HUMAN_LOOP_REQUIRED") throw error;
        draft = undefined;
        const feedback = `The user-input control was malformed: ${error instanceof Error ? error.message : "Invalid request"}. Submit the structured user question using the offered schema; do not ask the user to correct protocol fields.`;
        retainRepairFeedback(feedback, response);
        await emit({ type: "conversation.turn.resolution_rejected", data: { resolverAttempt: attempt, category: "user_input_shape", feedback } });
        continue;
      }
    }
    let effectiveResponse = response;
    if (draft !== undefined) {
      try {
        if (response.toolCalls.length !== 1 || response.toolCalls[0].name !== RESOLVER_CORRECTION_TOOL.name) throw new Error("Submit one field correction for the current candidate revision");
        const candidate = applyPlanFieldEdits(draft.candidate, draft.revision, draft.diagnostics, response.toolCalls[0].arguments);
        effectiveResponse = { ...response, toolCalls: [{ ...response.toolCalls[0], name: resolverTool.name, arguments: candidate }] };
      } catch (error) {
        retainRepairFeedback(error instanceof Error ? error.message : "Invalid resolver field correction", response);
        await emit({ type: "conversation.turn.resolution_rejected", data: { resolverAttempt: attempt,
          category: "field_correction", feedback: repairFeedback, privateResolverDraft: draft.candidate,
          candidateRevision: draft.revision, fieldDiagnostics: draft.diagnostics, resolverBasis } });
        continue;
      }
    }
    const parsed = parseConversationTurnResolution(effectiveResponse, context, input);
    draft = !parsed.valid && parsed.fieldDiagnostics?.length ? { revision: ++candidateRevision, basis: resolverBasis,
      candidate: effectiveResponse.toolCalls[0].arguments, diagnostics: parsed.fieldDiagnostics } : undefined;
    lastFailureWasBinding = !parsed.valid && parsed.bindingFailure === true;
    if (!parsed.valid) {
      semanticFeedback = undefined;
      nonExecutableArtifactResolution = undefined;
    }
    if (parsed.valid) {
      const resolution = parsed.resolution;
      const artifactBound = bindUnambiguousPriorArtifact(resolution, input, context.conversationWorkingSet);
      const relationBound = bindPriorTaskRefinementRelation(artifactBound, input, context.conversationWorkingSet);
      const inherited = inheritContinuedConversationIntent(relationBound, context.conversationWorkingSet);
      const resultBound = inheritBoundResultTemporalScope(
        inherited,
        context.conversationWorkingSet,
      );
      const nonExecutableArtifactFeedback = conversationTurnNonExecutableArtifactFeedback(resultBound);
      if (nonExecutableArtifactFeedback !== undefined) {
        nonExecutableArtifactResolution = resultBound;
        semanticFeedback = nonExecutableArtifactFeedback;
        retainRepairFeedback(nonExecutableArtifactFeedback, effectiveResponse);
        await emit({
          type: "conversation.turn.resolution_rejected",
          data: {
            resolverAttempt: attempt,
            category: "semantic_contract",
            feedback: nonExecutableArtifactFeedback,
                        ...conversationTurnResolutionAttemptSummary(effectiveResponse, input),
          },
        });
        continue;
      }
      semanticFeedback = conversationTurnSemanticFeedback(resultBound, input, context.conversationWorkingSet);
      if (semanticFeedback === undefined) {
        const finalResolution = applyConversationTurnDirectReplyFloor(
          applyConversationTurnArtifactExecutionFloor(
            normalizeConversationTurnEvidenceBinding(resultBound),
            input,
          ),
          input,
        );
        if (finalResolution.mode === "clarify" && !clarificationReviewed && (context.availableSkills?.length ?? 0) > 0
          && attempt < CONVERSATION_TURN_RESOLUTION_ATTEMPTS) {
          clarificationReviewed = true;
          retainRepairFeedback("Review the proposed clarification against the complete authorized Skill metadata and the user's actual request. Clarify only if a decision or essential target information is genuinely missing; an absent uploaded file, directory, URL, or credential alone does not establish that no available capability can acquire evidence. If the goal is actionable, return execute and preserve the user's goal without treating inferred missing resources as user constraints. Do not select a Skill here. If a material ambiguity remains, retain clarify and identify it.", response);
          await emit({ type: "conversation.turn.clarification_review_started", data: { resolverAttempt: attempt } });
          continue;
        }
        if (reconstructing) await emit({ type: "conversation.turn.reconstruction_completed", data: {
          resolverAttempt: attempt, mode: finalResolution.mode, relation: finalResolution.relation,
          ...(finalResolution.targetRunId === undefined ? {} : { targetRunId: finalResolution.targetRunId }),
        } });
        return finalResolution;
      }
      retainRepairFeedback(semanticFeedback, effectiveResponse);
      await emit({
        type: "conversation.turn.resolution_rejected",
        data: {
          resolverAttempt: attempt,
          category: "semantic_contract",
          feedback: semanticFeedback,
                    ...conversationTurnResolutionAttemptSummary(effectiveResponse, input),
        },
      });
      continue;
    }
    retainRepairFeedback(parsed.feedback, effectiveResponse);
    await emit({
      type: "conversation.turn.resolution_rejected",
      data: {
        resolverAttempt: attempt,
        category: "shape_contract",
        ...(draft === undefined ? {} : { privateResolverDraft: draft.candidate, candidateRevision: draft.revision,
          fieldDiagnostics: draft.diagnostics, resolverBasis }),
        ...(parsed.bindingFailure ? { boundary: "prior_work_binding" } : {}),
        feedback: repairFeedback,
                ...conversationTurnResolutionAttemptSummary(effectiveResponse, input),
      },
    });
    if (lastFailureWasBinding) await beginReconstruction(attempt);
  }
  if (lastFailureWasBinding) {
    await emit({ type: "conversation.turn.reconstruction_unresolved", data: {
      resolverAttempts: CONVERSATION_TURN_RESOLUTION_ATTEMPTS, reconstructionAttempted: reconstructing,
    } });
    return clarifyUnresolvedConversationHistory();
  }
  if (nonExecutableArtifactResolution !== undefined) {
    return clarifyAfterNonExecutableArtifactResolution(nonExecutableArtifactResolution);
  }
  if (semanticFeedback !== undefined) {
    return {
      schema: "agentloop.conversationTurnResolution/v1",
      mode: "clarify",
      relation: "new_goal",
      inputMode: "none",
      effectiveGoal: "Clarify which prior completed result should be used as input.",
      evidenceStrategy: "none",
      sourceBinding: noConversationSourceBinding(),
      evidenceDemand: "none",
      userConstraints: [semanticFeedback],
      memoryAction: "none",
      memoryIntents: [],
      taskIntent: {
        schema: "agentloop.conversationTaskIntent/v1",
        operation: "answer",
        requiresExecution: false,
        deliverables: [{
          targetId: "clarification",
          purpose: "Clarify the unresolved prior-work binding",
          expectedArtifactCount: 1,
          action: "none",
          kind: "none",
          surface: "conversation",
        }],
      },
      source: "model_guarded",
    };
  }
  throw new AppError(
    "PLANNING_ERROR",
    `Conversation turn resolver failed its canonical contract after ${CONVERSATION_TURN_RESOLUTION_ATTEMPTS} attempts`,
    422,
    { repairFeedback },
  );
}

/**
 * A pure continuation keeps the canonical intent already owned by its target
 * Run. The resolver may add constraints made explicit in the latest turn, but
 * it cannot summarize away prior constraints or downgrade their evidence
 * demand. Corrections and refinements remain model-authored new intent edges.
 */
function inheritContinuedConversationIntent(
  resolution: ConversationTurnResolution,
  workset: ConversationWorkingSet | undefined,
): ConversationTurnResolution {
  if (resolution.relation !== "continue_prior" || resolution.targetRunId === undefined) return resolution;
  // Goal lineage does not authorize a new execution. A reply-only follow-up
  // may refer to prior work (for example, an acknowledgement or a question
  // about it), but it must keep the Resolver's reply boundary rather than
  // reopening the prior Run's artifact workflow.
  if (resolution.mode !== "execute" || resolution.scopeChanges?.length) return resolution;
  const target = workset?.resolvedIntents?.find((item) => item.runId === resolution.targetRunId)?.resolution;
  if (target === undefined) return resolution;
  const userConstraints = uniqueConversationConstraints([
    ...target.userConstraints,
    ...resolution.userConstraints,
  ]);
  const requiredCapabilityReferences = [...new Map([
    ...(target.requiredCapabilityReferences ?? []),
    ...(resolution.requiredCapabilityReferences ?? []),
  ].map((item) => [`${item.kind}:${item.reference}`, item])).values()];
  const sourceBinding = target.sourceBinding;
  // Continuing an existing result keeps that result's time scope. A deliberate
  // source refresh is a new observation and may resolve a fresh relative scope.
  const selectedTemporalContext = resolution.inputMode === "prior_result" ? workset?.resultCards?.find(card => card.result.resultId === resolution.targetResult?.resultId)?.temporalContext : undefined;
  const temporalScope = selectedTemporalContext !== undefined ? selectedTemporalContext.temporalScope : resolution.inputMode === "refresh_sources"
    ? resolution.temporalScope
    : resolution.temporalScope ?? target.temporalScope;
  const pendingTemporalRequirements = temporalScope !== undefined ? [] : selectedTemporalContext?.pendingTemporalRequirements
    ?? resolution.pendingTemporalRequirements ?? (resolution.inputMode === "refresh_sources" ? undefined : target.pendingTemporalRequirements);
  const recurringTime = resolution.recurringTime ?? target.recurringTime;
  const evidenceDemand = sourceBinding.mode === "primary_data"
    ? "source_grounded"
    : strongerConversationEvidenceDemand(target.evidenceDemand, resolution.evidenceDemand);
  const evidenceStrategy = conversationEvidenceStrategyForDemand(evidenceDemand, sourceBinding);
  const changed = resolution.effectiveGoal !== target.effectiveGoal
    || JSON.stringify(temporalScope) !== JSON.stringify(resolution.temporalScope)
    || JSON.stringify(pendingTemporalRequirements) !== JSON.stringify(resolution.pendingTemporalRequirements)
    || JSON.stringify(recurringTime) !== JSON.stringify(resolution.recurringTime)
    || JSON.stringify(requiredCapabilityReferences) !== JSON.stringify(resolution.requiredCapabilityReferences ?? [])
    || evidenceDemand !== resolution.evidenceDemand
    || evidenceStrategy !== resolution.evidenceStrategy
    || sourceBinding.mode !== resolution.sourceBinding.mode
    || sourceBinding.visibleDirectoryIds.length !== resolution.sourceBinding.visibleDirectoryIds.length
    || sourceBinding.visibleDirectoryIds.some((id, index) => id !== resolution.sourceBinding.visibleDirectoryIds[index])
    || userConstraints.length !== resolution.userConstraints.length
    || userConstraints.some((constraint, index) => constraint !== resolution.userConstraints[index]);
  if (!changed) return resolution;
  return {
    ...resolution,
    mode: "execute",
    effectiveGoal: target.effectiveGoal,
    temporalScope,
    ...(pendingTemporalRequirements === undefined ? {} : { pendingTemporalRequirements }),
    ...(recurringTime === undefined ? {} : { recurringTime }),
    evidenceStrategy,
    sourceBinding,
    evidenceDemand,
    userConstraints,
    requiredCapabilityReferences,
    source: "model_guarded",
  };
}

function uniqueConversationConstraints(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const normalized = value.trim();
    if (normalized.length === 0 || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

/**
 * Goal lineage and work-product ownership are independent. A failed Run can
 * remain the continuation target while its accepted input is inherited from a
 * different completed Run.
 */
function inheritedResultForRun(
  runId: string,
  workset: ConversationWorkingSet | undefined,
): RuntimeResultRef | undefined {
  const intents = new Map((workset?.resolvedIntents ?? []).map((item) => [item.runId, item.resolution]));
  const seen = new Set<string>();
  let currentRunId: string | undefined = runId;
  while (currentRunId !== undefined && !seen.has(currentRunId)) {
    seen.add(currentRunId);
    const intent = intents.get(currentRunId);
    if (intent?.relation === "new_goal" || intent?.inputMode === "refresh_sources" || intent?.scopeChanges?.length) return undefined;
    if (intent?.targetResult !== undefined) return workset?.resultCards?.some(card => card.result.resultId === intent.targetResult!.resultId) ? intent.targetResult : undefined;
    currentRunId = intent?.targetRunId;
  }
  return undefined;
}

/**
 * The resolver owns the semantic edge to a prior Run; Runtime owns binding a
 * concrete work product. When that target Run has exactly one reusable
 * artifact and the latest turn asks for a prior-artifact change, binding is
 * deterministic rather than a best-effort prompt convention. Multiple
 * artifacts deliberately remain unresolved for the model/HIL boundary.
 */
function bindUnambiguousPriorArtifact(
  resolution: ConversationTurnResolution,
  input: string,
  workset: ConversationWorkingSet | undefined,
): ConversationTurnResolution {
  if (
    resolution.mode !== "execute"
    || resolution.targetArtifact !== undefined
    || resolution.targetRunId === undefined
    || resolution.relation === "new_goal"
    || !requestsPriorArtifactChange(input)
  ) return resolution;
  const candidates = workset?.reusableArtifacts.filter((artifact) =>
    artifact.reusable && artifact.runId === resolution.targetRunId,
  ) ?? [];
  if (candidates.length !== 1) return resolution;
  const artifact = candidates[0];
  if (artifact === undefined) return resolution;
  return {
    ...resolution,
    inputMode: "prior_artifact",
    targetArtifact: { runId: artifact.runId, path: artifact.path },
    source: "model_guarded",
  };
}

/**
 * A changed terminal output or transformation of a prior artifact is a refinement edge,
 * not a resumption of the prior operation. Keeping it as continue_prior would
 * replace the new effective goal with the old goal before canonical intent is
 * frozen.
 */
function bindPriorTaskRefinementRelation(
  resolution: ConversationTurnResolution,
  input: string,
  workset: ConversationWorkingSet | undefined,
): ConversationTurnResolution {
  const priorIntent = workset?.resolvedIntents?.find((item) => item.runId === resolution.targetRunId)?.resolution.taskIntent;
  const outputShape = (intent: ConversationTaskIntent) => JSON.stringify(intent.deliverables.map((item) => ({
    action: item.action, kind: item.kind, format: item.format, surface: item.surface, count: item.expectedArtifactCount,
  })));
  const changedOutput = priorIntent !== undefined && outputShape(priorIntent) !== outputShape(resolution.taskIntent);
  if (
    resolution.mode !== "execute"
    || resolution.relation !== "continue_prior"
    || (!changedOutput && (resolution.targetArtifact === undefined
      || (!conversationTaskMutatesArtifact(resolution.taskIntent) && !requestsPriorArtifactChange(input))))
  ) return resolution;
  return {
    ...resolution,
    relation: "refine_prior",
    source: "model_guarded",
  };
}

/** Follow only formal Result input/producer edges in the authorized working set. */
function boundResultTemporalLineage(result: RuntimeResultRef | undefined, workset: ConversationWorkingSet | undefined) {
  const card = workset?.resultCards?.find(card => card.result.resultId === result?.resultId);
  if (card === undefined) return undefined;
  if (card.temporalContext !== undefined) return {
    temporalScope: card.temporalContext.temporalScope, recurringTime: card.temporalContext.recurringTime,
    pendingTemporalRequirements: card.temporalContext.pendingTemporalRequirements,
    inheritance: { resultId: card.result.resultId, producerRunId: card.producer.runId, sourceRunId: card.producer.runId, viaRunIds: [card.producer.runId] },
  };
  const seen = new Set<string>();
  let runId: string | undefined = card.producer.runId;
  while (runId !== undefined && !seen.has(runId)) {
    seen.add(runId);
    const history = workset?.resolvedIntents?.find(item => item.runId === runId);
    const prior = history?.resolution;
    if (prior === undefined) return undefined;
    const originalTime = history?.initialTemporalInterpretation ?? prior;
    if (originalTime.temporalScope !== undefined || originalTime.recurringTime !== undefined || originalTime.pendingTemporalRequirements?.length) return {
      temporalScope: originalTime.temporalScope, recurringTime: originalTime.recurringTime, pendingTemporalRequirements: originalTime.pendingTemporalRequirements,
      inheritance: { resultId: card.result.resultId, producerRunId: card.producer.runId, sourceRunId: runId, viaRunIds: [...seen] },
    };
    if (prior.inputMode !== "prior_result" || prior.targetResult === undefined) return undefined;
    runId = workset?.resultCards?.find(item => item.result.resultId === prior.targetResult!.resultId)?.producer.runId;
  }
  return undefined;
}

/** Changing delivery does not turn a historical observation into a fresh one. */
function inheritBoundResultTemporalScope(
  resolution: ConversationTurnResolution,
  workset: ConversationWorkingSet | undefined,
): ConversationTurnResolution {
  if (resolution.inputMode !== "prior_result" || resolution.scopeChanges?.length) return resolution;
  const lineage = boundResultTemporalLineage(resolution.targetResult, workset);
  if (lineage === undefined) return resolution;
  return { ...resolution,
    ...(resolution.temporalScope !== undefined || lineage.temporalScope === undefined ? {} : { temporalScope: lineage.temporalScope }),
    ...(resolution.recurringTime !== undefined || lineage.recurringTime === undefined ? {} : { recurringTime: lineage.recurringTime }),
    temporalScopeInheritance: resolution.temporalScopeInheritance ?? lineage.inheritance, source: "model_guarded" };
}

/** The validated semantic frame owns artifact edits, including elliptical turns. */
function conversationTaskMutatesArtifact(intent: ConversationTaskIntent | undefined): boolean {
  return intent?.operation === "transform_artifact"
    || intent?.deliverables.some((deliverable) => deliverable.surface === "workspace_artifact"
      && (deliverable.action === "modify" || deliverable.action === "transform")) === true;
}

function conversationTurnSemanticFeedback(
  resolution: ConversationTurnResolution,
  input: string,
  workset: ConversationWorkingSet | undefined,
): string | undefined {
  if (resolution.mode !== "execute") return undefined;
  const conflicting = resolution.taskIntent.deliverables.find(target => target.surface === "conversation"
    && target.action !== "none" && target.kind !== "none" && target.format !== undefined);
  if (conflicting) return `Target ${conflicting.targetId} requests a physical ${conflicting.format} file on the conversation surface. Select workspace_artifact to deliver the file, or for an inline answer describe the presentation in purpose, use action=none and kind=none, and omit format.`;
  return unsupportedPriorArtifactDeliverableFeedback(resolution, input, workset);
}

/**
 * Replies may read, but neither replies nor clarifications produce files. A model may
 * still describe the user's pending file request in its semantic frame, but
 * it must not make that file a terminal deliverable for the current Run.
 */
function conversationTurnNonExecutableArtifactFeedback(
  resolution: ConversationTurnResolution,
): string | undefined {
  if (resolution.mode === "execute") return undefined;
  const invalid = resolution.taskIntent.deliverables.filter((deliverable) =>
    deliverable.surface !== "conversation"
    || deliverable.action !== "none"
    || deliverable.kind !== "none"
    || deliverable.format !== undefined,
  );
  if (invalid.length === 0) return undefined;
  return `mode=${resolution.mode} cannot declare workspace or artifact deliverables. Keep this turn conversation-only with action=none, kind=none, surface=conversation, and omit format; preserve any pending artifact request in effectiveGoal or userConstraints and ask for the missing requirements before execution.`;
}

/** Preserve the pending artifact intent while making the current turn safe to execute. */
function clarifyAfterNonExecutableArtifactResolution(
  resolution: ConversationTurnResolution,
): ConversationTurnResolution {
  const pending = resolution.taskIntent.deliverables
    .filter((deliverable) => deliverable.surface === "workspace_artifact" || deliverable.kind !== "none")
    .map((deliverable) => deliverable.format === undefined ? deliverable.kind : `${deliverable.kind} (${deliverable.format})`)
    .join(", ");
  return {
    ...resolution,
    mode: "clarify",
    inputMode: "none",
    targetArtifact: undefined,
    targetResult: undefined,
    evidenceStrategy: "none",
    sourceBinding: noConversationSourceBinding(),
    evidenceDemand: "none",
    userConstraints: uniqueConversationConstraints([
      ...resolution.userConstraints,
      `Pending artifact request: ${pending || "the requested file"}. Ask for the missing requirements before producing it; do not claim the artifact was generated in this turn.`,
    ]),
    requiredCapabilityReferences: [],
    taskIntent: {
      schema: "agentloop.conversationTaskIntent/v1",
      operation: "answer",
      requiresExecution: false,
      deliverables: [{
        targetId: "clarification",
        purpose: "Clarify the requirements before producing the requested artifact",
        expectedArtifactCount: 1,
        action: "none",
        kind: "none",
        surface: "conversation",
      }],
    },
    source: "model_guarded",
  };
}

function unsupportedPriorArtifactDeliverableFeedback(
  resolution: ConversationTurnResolution,
  input: string,
  workset: ConversationWorkingSet | undefined,
): string | undefined {
  if (
    resolution.mode !== "execute"
    || resolution.taskIntent?.operation !== "transform_artifact"
    || resolution.targetArtifact === undefined
  ) return undefined;
  const target = workset?.reusableArtifacts.find((artifact) =>
    artifact.runId === resolution.targetArtifact?.runId
    && artifact.path === resolution.targetArtifact.path
  );
  if (target === undefined) return undefined;
  const allowedKinds = explicitArtifactKindsFromIntent(input);
  allowedKinds.add(artifactKindForReference(target));
  const unsupported = resolution.taskIntent.deliverables.filter((deliverable) =>
    deliverable.surface === "workspace_artifact"
    && deliverable.kind !== "none"
    && !allowedKinds.has(deliverable.kind)
  );
  if (unsupported.length === 0) return undefined;
  const ids = unsupported.map((deliverable) => deliverable.targetId ?? deliverable.purpose ?? deliverable.kind).join(", ");
  return `Remove unrequested terminal deliverable(s): ${ids}. A prior-artifact transformation may preserve the target artifact family, but any additional terminal artifact family must be explicitly requested in the latest user turn. Keep helper and intermediate artifacts out of taskIntent.deliverables.`;
}

/** Enforce selected input semantics without rediscovering evidence demand from keywords. */
function normalizeConversationTurnEvidenceBinding(
  resolution: ConversationTurnResolution,
): ConversationTurnResolution {
  if (resolution.mode !== "execute") return resolution;
  // The structured Resolver decision owns evidence demand. Comparisons,
  // calculations, generation and transformations may use already supplied
  // content; their action words cannot create a source-acquisition obligation.
  // Reacquisition is a different selected input mode, refresh_sources.
  const consumesPriorResult = resolution.inputMode === "prior_result" && resolution.targetResult !== undefined;
  const transformsBoundArtifact = resolution.taskIntent?.operation === "transform_artifact"
    && resolution.targetArtifact !== undefined && resolution.inputMode !== "refresh_sources";
  if (!consumesPriorResult && !transformsBoundArtifact) return resolution;
  const evidenceDemand = resolution.sourceBinding.mode === "primary_data" ? "source_grounded" : "none";
  if (resolution.evidenceDemand === evidenceDemand && !transformsBoundArtifact) return resolution;
  return {
    ...resolution,
    ...(transformsBoundArtifact ? { mode: "execute" as const } : {}),
    evidenceStrategy: conversationEvidenceStrategyForDemand(evidenceDemand, resolution.sourceBinding),
    evidenceDemand,
    source: "model_guarded",
  };
}

/**
 * A resolver may summarize an explicit file request as a conversational goal,
 * but it cannot downgrade the user-owned delivery surface. Without execution,
 * the Runtime deliberately withholds Skills and workspace writers, making a
 * real artifact impossible before Planner admission can enforce its receipt.
 */
function applyConversationTurnArtifactExecutionFloor(
  resolution: ConversationTurnResolution,
  input: string,
): ConversationTurnResolution {
  if (resolution.mode !== "reply") return resolution;
  // A validated model-authored semantic frame is the authoritative intent
  // decision. Do not reconstruct it from the latest sentence once present.
  if (resolution.taskIntent !== undefined) return resolution;
  const intent = classifyTaskIntent({
    objective: input,
    userConstraints: resolution.userConstraints,
  });
  if (!intent.wantsArtifact) return resolution;
  return {
    ...resolution,
    mode: "execute",
    evidenceStrategy: conversationEvidenceStrategyForDemand(intent.sourceNeed, resolution.sourceBinding),
    evidenceDemand: intent.sourceNeed,
    source: "model_guarded",
  };
}

/**
 * Conversation history can identify the work a user is discussing, but it
 * cannot turn a self-contained question about that work into a capability
 * request. This is deliberately applied after all model and deterministic
 * bindings so an over-eager prior artifact/result selection cannot leak into
 * Planner admission.
 */
function applyConversationTurnDirectReplyFloor(
  resolution: ConversationTurnResolution,
  input: string,
): ConversationTurnResolution {
  if (
    resolution.mode === "clarify"
    || resolution.taskIntent !== undefined
    || resolution.evidenceDemand !== "none"
    || resolution.sourceBinding.mode !== "none"
    || !isDirectConversationReply(input)
  ) return resolution;
  const { targetArtifact: _targetArtifact, targetResult: _targetResult, ...withoutWorkProductBinding } = resolution;
  return {
    ...withoutWorkProductBinding,
    mode: "reply",
    inputMode: "none",
    evidenceStrategy: "none",
    sourceBinding: noConversationSourceBinding(),
    evidenceDemand: "none",
    source: "model_guarded",
  };
}

function isDirectConversationReply(input: string): boolean {
  const intent = classifyTaskIntent({ objective: input });
  if (intent.sourceNeed !== "none" || requiresExternalState(input)) return false;
  // An artifact action can occur inside a proposition (for example, an
  // explanation of how a product was generated). The current utterance, not
  // the artifact vocabulary or prior work, decides whether that action is
  // requested from Runtime.
  return (intent.wantsConversationAnswer && !intent.wantsArtifact)
    || isQuestionAboutDescribedAction(input);
}

/**
 * A self-contained question can describe any operation without asking Runtime
 * to perform it. Keep this independent of formats, Skills, and prior results;
 * questions that address an operation to the assistant remain executable.
 */
function isQuestionAboutDescribedAction(input: string): boolean {
  const text = input.trim();
  if (text.length === 0) return false;
  const question = /[?？]\s*$/u.test(text)
    || /(?:为什么|为何|怎么|如何|是否|是不是|能否|可否|多少|哪些|什么|what|why|how|whether)/iu.test(text);
  if (!question) return false;
  const directedExecution = /(?:^|[，,。；;]\s*)(?:请|麻烦|帮(?:我)?|给我|替我|为我|can\s+you|could\s+you|please)\s*(?:再|重新|继续)?\s*(?:生成|制作|创建|输出|交付|导出|修改|优化|转换|写|设计|实现|build|create|generate|make|modify|edit|convert|write|design)/iu.test(text)
    || /(?:你|您|助手|agent|runtime)\s*(?:能|可以|可否|能否|能不能|是否能|can|could|will)\s*(?:帮(?:我)?|给我|替我|为我)?\s*(?:生成|制作|创建|输出|交付|导出|修改|优化|转换|写|设计|实现|build|create|generate|make|modify|edit|convert|write|design)/iu.test(text);
  return !directedExecution;
}

function strongerConversationEvidenceDemand(
  left: ConversationTurnResolution["evidenceDemand"],
  right: ConversationTurnResolution["evidenceDemand"],
): ConversationTurnResolution["evidenceDemand"] {
  const rank: Record<ConversationTurnResolution["evidenceDemand"], number> = {
    none: 0,
    lookup_lite: 1,
    source_grounded: 2,
    strict_user_source: 3,
  };
  return rank[right] > rank[left] ? right : left;
}

function conversationTurnResolverPrompt(): string {
  return [
      INTERNAL_INFORMATION_POLICY,
      "Resolve the latest user turn against the full conversation transcript and canonical prior-Run metadata.",
      "Resolve the current goal and its evidence needs from the latest user turn, full transcript, and Runtime-issued candidates. For each candidate, compare the facts it actually establishes with the current subject, measure/definition, scope, period, requested standard, freshness, and any gaps or disputes. If a published Result fully covers the unchanged need, select it as the formal input even when the user restates the question as a complete, self-contained sentence; wording completeness and lack of an explicit backward reference do not mean refresh. Candidate existence alone does not establish applicability. Changed scope, freshness requirements, disputes, missing or partial evidence, and explicit refresh require the missing or refreshed evidence; never use old values as observations for changed facts.",
      USER_AUTHORITY_INSTRUCTION,
      USER_DELIVERY_SCOPE_INSTRUCTION,
      "Do not interpret an elliptical follow-up in isolation. Rebind corrections, challenges, refinements, and continuations to the concrete prior goal they modify.",
      "An acknowledgement, thanks, or statement that the user will handle the next action is reply-only: naming prior work does not by itself authorize Runtime to execute that work again.",
      "effectiveGoal must be a self-contained description of the outcome Runtime should now deliver; preserve the latest user constraints without requiring imperative wording.",
      "Structure the user's substantive requirements separately from the execution Plan. Return requirements as short, generic statements using only scope, constraint, or acceptance. Mark basis=explicit only when grounded in a user message or accepted choice; mark a professional inference as inferred, which informs execution but never creates a blocking user obligation. Do not encode domain-specific fields, tools, workflow steps, or helper artifacts. The requested terminal outputs remain exclusively in taskIntent.deliverables; do not duplicate them as requirements. Use [] when no additional requirement needs separation from effectiveGoal and deliverables.",
      "Keep effectiveGoal and EACH taskIntent.deliverables[].purpose at the granularity the user supplied. For a named package whose contents the user did not enumerate, describe the requested package without inventing a contents list, including in parentheses or examples. Catalog metadata cannot establish that list. Additional explicitly requested outputs remain separate requested scope; they do not authorize unpacking the package from the catalog. Before submitting, compare every output noun in every purpose and userConstraint with the actual user messages, not just with your effectiveGoal.",
      "Preserve the exact requested facts, roles, measures, scope and time in effectiveGoal and every deliverable purpose. Available Skills or source fields describe execution options, not permission to expand the goal to the whole catalog, narrow it to a provider's scope, or replace a requested concept with a related field. Keep a requested scenario package as a scenario package instead of enumerating catalog capabilities as mandatory contents. A source-specific qualification may be added only when the user requested it or established conversation context requires it.",
      "Evidence demand is channel-neutral. Do not add public-web, external-source-only, official-site, or database-only restrictions to effectiveGoal unless the user or established context requires them. A requested output format changes delivery, not the domain analysis or data source; capability and workflow selection belong to Planner.",
      "Separate the requested operation from readiness to execute it. When the goal and deliverable are clear but required concrete inputs are absent, retain the actual execute intent and pending deliverable; Planner can request those inputs before admission. Never invent replacement objects or infer that an available capability can recreate user-specific inputs. Call request_planning_input when the goal or target itself cannot yet be determined. Missing external facts that an authorized source can acquire do not require user clarification.",
      "Call request_planning_input when a required user object, decision or authorization is unresolved. This pauses the original task before Plan admission; do not encode the question as a completed reply or mode=clarify. Use source_files for missing file objects and only task-justified counts. Accepted humanLoopAnswers are authoritative user responses: combine them with the original request and newly available sources, without asking again for satisfied prerequisites or widening authority.",
      "Resolve effectiveGoal, evidenceStrategy, and sourceBinding as one decision. Do not make evidence strategy independent from the task input you selected.",
      "Use evidenceStrategy=none when the requested work can use supplied values, transcript facts, stable general knowledge, or creative content without acquiring outside facts. Comparison, calculation, generation and result assessment do not by themselves require source research; describe the actual missing fact before selecting a source-acquisition strategy.",
      "Also return taskIntent as a semantic frame: operation, requiresExecution, and every terminal output family the user requested with stable targetId, user-visible purpose, exact expectedArtifactCount, action, semantic kind, optional concrete format, and delivery surface. targetId/purpose are the immutable identity and acceptance intent of each output family, never a filename. expectedArtifactCount is required, must be a positive integer, and must preserve an explicit requested cardinality; use 1 only when exactly one output is requested. Derive these fields from the full transcript and prior work context, not from isolated action words.",
      "taskIntent.deliverables is an acceptance contract, not an implementation plan. Never promote a helper script, temporary file, manifest, intermediate representation, source summary, or verification output into deliverables merely because execution may create or use it. Include code plus a rendered artifact only when the user explicitly requests both as terminal outputs.",
      "taskIntent.requiresExecution is true for mode=execute task workflows, false for reply. A reply may invoke Run-authorized Tools; reading alone does not require mode=execute. The mode is not an authorization filter; user intent, resource grants and execution policies still govern each operation. Preserve every explicitly requested terminal output instead of choosing one because it appears first.",
      "reply has conversation-only delivery: taskIntent deliverables use surface=conversation, action=none, kind=none, and omit format. An unresolved file request is still a pending task: call request_planning_input, not a conversation-only substitute for the requested artifact.",
      "visibleDirectories are merely Runtime-authorized candidates, not automatic input. Use sourceBinding.mode=none and visibleDirectoryIds=[] unless the user explicitly refers to a candidate or the requested object, period, and subject have a high-confidence match to one unique candidate.",
      "When a visible directory is the primary data input, set sourceBinding.mode=primary_data, select only its opaque IDs from visibleDirectories, and set evidenceStrategy=bound_visible_sources. A primary-data binding can never use evidenceStrategy=none.",
      "When multiple visible directories could plausibly satisfy the goal and the transcript does not distinguish one, call request_planning_input rather than guessing. Do not bind a directory merely because it is available.",
      "For lookup, uploaded, or other non-directory evidence, keep sourceBinding.mode=none and choose the matching non-bound evidenceStrategy.",
      "Return reply when the requested outcome is an answer, explanation, or clarification of facts that can be fulfilled with existing context or authorized read-only Tools. Reply may use Run-authorized Tools to inspect prior Results, files, uploaded sources, directories, or services as needed; preserve selected input references and the appropriate evidence strategy. Stable general knowledge can be answered directly. Do not require a read when supplied content is already sufficient. Reading does not authorize writes, commands, state changes, or Skill execution workflows.",
      "runtimeCapabilityInventories are frozen capability knowledge with explicit scopes. For a capability-inventory question, choose reply when the requested scope is supplied: run_authorized for current/selected/authorized services; runtime_configured for system-wide, configured, installed, connected, or MCP-service directory questions; platform_catalog only for product-supported/installable questions. Never use a run_authorized inventory to claim that a service is absent from the Runtime configuration. If the requested broader scope is not supplied, a reply may state only that this Runtime did not provide that catalog metadata; do not invent a directory Tool or assert absence.",
      "Return execute for artifact production/transformation, state-changing actions, command or Skill execution workflows, and multi-step task execution. Needing to read information for an answer alone does not require execute. Clarify remains tool-free when a material user decision is missing.",
      "Choose lookup_lite or source_grounded for facts that require fresh, private, task-specific, disputed, or otherwise verifiable external evidence to answer the user's actual request. Respect explicit requests for sources, verification, or current information; mere factuality does not require retrieval.",
      "When the user disputes an unsupported prior factual answer, bind to that prior Run, use correct_prior or challenge_prior, and require source_grounded evidence.",
      "Use strict_user_source only when the user explicitly requires official, authoritative, or exact-source verification.",
      "Call request_planning_input when the semantic target or requested external side effect is materially ambiguous. This resolution never grants permission for destructive or external side effects.",
      "Clarification asks for a missing user decision in user-facing terms, never internal identifiers or implementation parameters. Resolving a supplied name into internal identifiers belongs to the authorized Skill/Tool workflow; do not invent a missing prerequisite before that workflow runs.",
      "availableTools is the authorized capability catalog for this Run, including connected services. Its metadata is available for intent classification even though those tools cannot be invoked in this resolver phase. A tool-free resolver is not an unavailable service. Do not request user input merely because no visible directory or uploaded source is bound when the request can acquire evidence through this catalog.",
      "A user may describe the needed capability without naming a provider or tool. Preserve that functional need; replies may use matching authorized readers, while task workflows require execute. Catalog availability is not by itself a request to use a tool, and must not narrow or replace the user's semantic goal.",
      "Candidate selectors are closed-world Runtime handles, not values you may construct. Use only selector fields and enum values exposed by the current tool schema; never infer an ID from its pattern.",
      "Choose relation and inputMode as separate semantic judgments. Use a prior relation when the current request continues, corrects, or refines an applicable prior goal; select only the Runtime-issued resultCandidateId whose published evidence covers the current need. A selected candidate is not yet bound or authorized: Runtime validates it and creates the formal input binding after resolution. Use new_goal with no prior input for an independent goal, not merely because its wording is self-contained. Never select a candidate just because it is unique or present.",
      "Select targetGoalCandidateId from priorGoalCandidates when the chosen prior relation needs goal lineage; retain it when repairing inputMode. When inputMode=prior_result and resultCandidateId is selected, Runtime can derive the goal from that Result's producer if targetGoalCandidateId is omitted; include a separate targetGoalCandidateId when continuing a different failed goal. Never reconstruct or emit a Run ID. targetArtifact always means an existing reusable prior artifact, never the output path of a new artifact.",
      "When inspecting or changing a prior delivered file, use the matching opaque goal candidate for lineage and select its concrete artifact path. Do not select an artifact for a request that only reuses prior facts or delivery text.",
      "Set inputMode=prior_result and select its opaque resultCandidateId when that Result is sufficient for the current unchanged evidence need, whether the user explicitly refers to it or restates the same request. Never reconstruct or emit a Run ID, hash, or character count for a result.",
      "Set inputMode=prior_artifact when inspecting or changing a concrete delivered file. For changed period, subject, definition or source refresh, declare scopeChanges with dimension and a verbatim latest-user sourceQuote; use none or refresh_sources, never reuse an old Result as the changed observation. Set inputMode=refresh_sources when the latest user asks to refresh, reanalyze, or verify source facts. When evidence is partial, acquire only the identified gap unless a full refresh is required. Otherwise use inputMode=none.",
      "A request to remove external dependencies from an existing artifact (for example links, fonts, scripts, images, CDNs, or remote resources) is a prior_artifact transformation with evidenceStrategy=none. It is not source research unless the user separately asks to refresh, reanalyze, or verify the underlying facts.",
      "Goal lineage and input ownership are separate: targetGoalCandidateId may identify a failed goal being continued while targetArtifact selects an earlier reusable file or resultCandidateId identifies the published Runtime Result supplying its content. Preserve both identities; the input producer need not be the goal being continued.",
      "For requests such as 'turn this analysis into a PDF', bind the prior result and use evidenceStrategy=none. For 'reanalyze the source and make a PDF', use refresh_sources with source_grounded evidence.",
      "Use runtimeContext as server-authored context and identity metadata, not as unverified source content.",
      "runtimeClock is the authoritative current reference. Never invent today's date. Preserve relative time wording in effectiveGoal, taskIntent and userConstraints; do not insert inferred absolute dates there, even when the runtime clock gives the correct date. Put computed bounds only in temporalScope. When reusing a formal Result without scopeChanges, omit temporalScope: Runtime inherits its exact interval and original clock through formal input/producer lineage. For a new interval quote its expression verbatim from the current user input or selected prior user's input. For a fixed civil year, month or day quote only the literal date in expression; omit basis, shape, offsets and bounds because Runtime derives them. Other explicitly dated ranges use both RFC3339 bounds. For one relative calendar day, month, quarter or year use periodShape=single with the matching start offset; Runtime derives the exclusive end. For a continuous range use periodShape=range with matching start/end offsets or endAtReferenceInstant=true. For natural years/quarters choose calendar_year/calendar_quarter; for a year through now use startPeriodOffset=0 and endAtReferenceInstant=true. rolling_year means the previous local calendar anniversary through now. Preserve fiscal or domain definitions from authorized context; do not assume they are natural years. For relative calendar days, return basis=runtime_clock, alignment=calendar_day and startDayOffset/endDayOffset from the runtime's local day; Runtime computes the actual timestamps. Zero endDayOffset EXCLUDES today. For a calendar-day window through now, use endAtReferenceInstant=true instead of endDayOffset. State whether the current partial day is included in the eventual answer. For elapsed-hour ranges use basis=runtime_clock, alignment=elapsed_seconds and startSecondOffset/endSecondOffset from the reference instant. For explicitly dated or hypothetical ranges return basis=user_explicit with offset-aware timestamps; do not change the runtime clock. Do not label runtime-derived dates as user_explicit.",
      "When a requested continuous interval needs domain evidence before it can be interpreted, explicitly return pendingTemporalRequirements with the exact authorized quote. Preserve the goal and legal selections; discovery may proceed. Under the Run's deferred-decision policy, malformed optional proposals remain unresolved diagnostics, never an adopted interval or absence of a filter. Otherwise use the offered field correction. Known simple periods resolve immediately without another model request. Distinct time roles or multiple intervals belong in domain semantics and userConstraints. pending is not absence of a time filter.",
      "temporalScope is only a single continuous interval. A recurring time-of-day or calendar condition belongs in recurringTime with a verbatim user quote, not a clock-derived interval. If a request contains both a continuous date range and a recurring condition, return both independently. Omit temporalScope when no continuous interval is requested. Do not invent clock boundaries, dates, timezone, or cross-day attribution for a recurring condition; preserve uncertainty for the task's authorized business workflow.",
      "You cannot load or execute Skills or Tools in this resolver phase. Use availableSkills and availableTools only as capability metadata; input schemas, credentials, and source content are not exposed here. Actual discovery, workflow selection and invocation belong to Planner and execution.",
      "A question about a Skill's presence, purpose, or declared capabilities can be answered from availableSkills metadata with mode=reply and evidenceStrategy=none. Mentioning a Skill does not request invocation; its sourceKinds and workflow describe what invocation would do, not evidence or execution obligations for this turn. Preserve requiredCapabilityReferences only for capabilities the user actually requires using.",
      "When the latest turn explicitly asks to use an available Skill, return execute; do not request user input merely because no visible directory or uploaded source is bound.",
      "Preserve all explicitly mandatory Skill, MCP/tool source, and tool names in requiredCapabilityReferences independently of catalog availability. Unavailable does not mean unrequested. For an actionable request with unavailable requirements, return execute with those references; Runtime will explain and end the task before planning or execution. Do not silently substitute another provider or Skill.",
      "Set applicability.scope=global_interaction only for an explicitly durable, topic-independent convention governing interaction with the user, with applicationTargets limited to response and human_loop. Do not use global_interaction for facts, business definitions, task-specific formats, source choices or methods; use task or omit scope for those. An absence of conditions does not establish global interaction scope. Preserve applicability.conditions and exclusions for conditional preferences and facts. Use applicability.context or excludedContext only for exact keys and values already established in the current task context, never invent context identities. Keep unspecified scope conditions in natural language. Preserve explicit effective/expiry times as epoch milliseconds in validFrom/expiresAt; omit unestablished times. A one-time HIL selection is evidence for that task, not a durable user default. Memory intake is a required first-class semantic decision, not keyword matching. Always return memoryAction and memoryIntents. Set memoryAction=commit and provide one or more candidates when the latest user explicitly establishes durable memory; set memoryAction=none with memoryIntents=[] otherwise. These two fields must agree. Propose every independent preference or fact the latest user explicitly establishes for future turns, even if its concept has never appeared in a schema example. Represent each candidate as kind=preference or fact, subtype=canonicalKey=<stable lowercase dotted semantic key>, value=<small structured object>, contentMarkdown=<self-contained declaration preserving who the preference or fact concerns and any conditions>, and sourceQuote=<verbatim supporting text from the latest user message>. Use separate keys for separate concepts. Consult priorPreferences to reuse an existing subtype as the canonicalKey when revising the same semantic subject/property; do not create a second key merely because the user rephrased it. Prior preferences are matching context, never evidence for a new durable instruction. Preserve the distinction between what the user wishes to be called and what the user calls the assistant; an assistant nickname is an interaction convention, not an objective identity claim. Existing convenience shapes such as interaction.address/value.preferredAddress remain compatible but do not define the allowed concepts. Set persistenceIntent=explicit or future_oriented according to the user's wording, sensitivity from the content, and applicationTargets appropriate to the requested use (normally [response,human_loop] for interaction preferences and profile facts). Do not turn temporary task instructions, hypothetical examples, unadopted attachment/quoted content, or assistant statements into durable memory. Facts are objective user-provided information and must remain kind=fact; use any stable lowercase dotted key and a bounded structured value, for example profile.residence/value.city or contact.email/value.email. Proposals are not persistence receipts and never authorize tools or side effects.",
      "For a method on a named MCP provider, record the provider as tool_source. Do not reconstruct a Runtime-prefixed tool name from a method name; method selection remains part of the exact requested goal for planning.",
      "Generic capability or service descriptions are not exact Skill, source, or tool identities. Do not copy them into requiredCapabilityReferences unless the user explicitly named that exact identity; keep them in effectiveGoal and userConstraints for semantic planning instead.",
      "Return exactly one control call and no prose: resolve_conversation_turn for actionable intent, or request_planning_input for a genuinely missing user prerequisite. With versioned field diagnostics, correct those fields if continuing that candidate; the user-input control remains available for a real unresolved prerequisite, never for protocol fields.",
    ].join("\n");
}

function parseConversationTurnResolution(
  response: ModelResponse,
  context: ConversationIntentExternalContext,
  input: string,
): { valid: true; resolution: ConversationTurnResolution } | { valid: false; feedback: string; bindingFailure?: boolean; fieldDiagnostics?: readonly PlanDiagnostic[] } {
  const reject = (feedback: string) => ({ valid: false as const, feedback });
  const rejectBinding = (feedback: string) => ({ ...reject(feedback), bindingFailure: true });
  const workset = context.conversationWorkingSet;
  const calls = response.toolCalls.filter((call) => call.name === CONVERSATION_TURN_TOOL_NAME);
  if (response.toolCalls.length !== 1 || calls.length !== 1) {
    return reject(`Return exactly one ${CONVERSATION_TURN_TOOL_NAME} tool call; received ${response.toolCalls.length} calls (${response.toolCalls.map((call) => call.name).join(", ")}).`);
  }
  const argumentsRecord = optionalRecord(calls[0].arguments);
  const mode = argumentsRecord.mode;
  const relation = argumentsRecord.relation;
  const inputMode = argumentsRecord.inputMode;
  const evidenceStrategy = parseConversationEvidenceStrategy(argumentsRecord.evidenceStrategy);
  let taskIntentFeedback = "taskIntent must describe the requested terminal outputs.";
  const taskIntent = parseConversationTaskIntent(argumentsRecord.taskIntent, (feedback) => {
    taskIntentFeedback = feedback;
  });
  const requirements = argumentsRecord.requirements === undefined ? [] : parseStructuredUserRequirements(argumentsRecord.requirements);
  const sourceBinding = parseConversationSourceBinding(argumentsRecord.sourceBinding, context.visibleDirectories);
  const requiredCapabilityReferences = parseRequiredCapabilityReferences(argumentsRecord.requiredCapabilityReferences, input);
  const groundingFailures: string[] = [];
  let temporalDiagnostics: readonly PlanDiagnostic[] | undefined;
  if (requiredCapabilityReferences === undefined) {
    groundingFailures.push("requiredCapabilityReferences must be an array of at most 32 {kind, reference} entries. kind must be skill, tool_source, or tool; reference must be a non-empty string of at most 200 characters copied exactly from the user request or an accepted HIL answer. Do not infer mandatory capabilities from output formats or the available catalog; use [] when none were explicitly named.");
  }
  if (mode === "reply" && requiredCapabilityReferences?.some(item => item.kind === "skill")) {
    groundingFailures.push("mode=reply cannot invoke a Skill workflow. You declared a mandatory Skill invocation in requiredCapabilityReferences: choose mode=execute with taskIntent.requiresExecution=true, including for instruction-only Skills and conversational output. If the user only asks about Skill metadata, keep reply and remove the invocation requirement.");
  }
  const effectiveGoal = typeof argumentsRecord.effectiveGoal === "string"
    ? argumentsRecord.effectiveGoal.trim()
    : "";
  const targetGoalCandidateId = typeof argumentsRecord.targetGoalCandidateId === "string"
    ? argumentsRecord.targetGoalCandidateId.trim()
    : undefined;
  const candidateTargetRunId = targetGoalCandidateId === undefined
    ? undefined
    : conversationRunIdForGoalCandidate(workset, targetGoalCandidateId);
  const artifactRecord = optionalRecord(argumentsRecord.targetArtifact);
  const artifactPath = typeof artifactRecord.path === "string" ? artifactRecord.path.trim() : undefined;
  const matchingArtifacts = artifactPath === undefined
    ? []
    : workset?.reusableArtifacts.filter((artifact) => artifact.reusable && artifact.path === artifactPath) ?? [];
  const candidateArtifact = matchingArtifacts.find((artifact) => artifact.runId === candidateTargetRunId)
    ?? (matchingArtifacts.length === 1 ? matchingArtifacts[0] : undefined);
  const targetArtifact = candidateArtifact === undefined
    ? undefined
    : { runId: candidateArtifact.runId, path: candidateArtifact.path };
  const guardedPriorArtifact = targetArtifact !== undefined && mode === "execute"
    && (conversationTaskMutatesArtifact(taskIntent) || requestsPriorArtifactChange(input));
  const resultCandidateId = typeof argumentsRecord.resultCandidateId === "string"
    ? argumentsRecord.resultCandidateId.trim()
    : undefined;
  const targetResult = resultCandidateId === undefined
    ? undefined
    : conversationResultForCandidateId(workset, resultCandidateId);
  const resultProducer = mode !== "clarify" && inputMode === "prior_result" && targetResult !== undefined
    ? workset?.resultCards?.find((card) => card.result.resultId === targetResult.resultId)?.producer.runId
    : undefined;
  // A selected published Result already identifies its producer. Do not ask
  // the model to duplicate that identity, but preserve a separately selected
  // failed goal when its input belongs to an earlier Run.
  const targetRunId = candidateTargetRunId ?? (targetArtifact !== undefined && mode === "reply" ? targetArtifact.runId : guardedPriorArtifact ? targetArtifact.runId : resultProducer);
  const normalizedInputMode = guardedPriorArtifact ? "prior_artifact" : inputMode;
  const normalizedRelation = guardedPriorArtifact && relation === "new_goal"
    ? "refine_prior" : relation;
  const userConstraints = Array.isArray(argumentsRecord.userConstraints)
    && argumentsRecord.userConstraints.length <= 8
    && argumentsRecord.userConstraints.every((item) => typeof item === "string" && item.trim().length > 0 && item.length <= 240)
    ? argumentsRecord.userConstraints.map((item) => (item as string).trim())
    : undefined;
  const memoryAction = argumentsRecord.memoryAction;
  const memoryIntents = parseMemoryIntentCandidates(argumentsRecord.memoryIntents, {
    missingAsEmpty: false,
    requireSourceQuote: true,
  });
  if (mode !== "reply" && mode !== "execute") return reject("mode must be reply or execute. Use request_planning_input for unresolved user prerequisites; do not submit mode=clarify or a placeholder Plan.");
  if (requirements === undefined) return reject("requirements must be an array of at most 16 generic scope, constraint, or acceptance statements with an explicit or inferred basis when present; use [] when none apply.");
  if (!isConversationTurnRelation(normalizedRelation)) return reject("relation must be new_goal, continue_prior, correct_prior, refine_prior, or challenge_prior.");
  if (!isConversationTurnInputMode(normalizedInputMode)) return reject("inputMode must be none, prior_result, prior_artifact, or refresh_sources.");
  if (evidenceStrategy === undefined) return reject("evidenceStrategy must be one of none, lookup_lite, source_grounded, strict_user_source, or bound_visible_sources.");
  const independentShapeFailures: string[] = [];
  if (sourceBinding === undefined) {
    const rawBinding = optionalRecord(argumentsRecord.sourceBinding);
    const rawIds = Array.isArray(rawBinding.visibleDirectoryIds)
      ? rawBinding.visibleDirectoryIds.filter((id): id is string => typeof id === "string")
      : [];
    const uploadedIds = new Set(context.sources.map((source) => source.id));
    if (rawIds.some((id) => uploadedIds.has(id))) {
      independentShapeFailures.push("sourceBinding must contain mode=none and visibleDirectoryIds=[] when the selected ID is an uploaded source. Uploaded source IDs cannot be placed in sourceBinding.visibleDirectoryIds because uploaded sources are not visible directories; choose evidenceStrategy=source_grounded or none as appropriate.");
    } else {
      independentShapeFailures.push("sourceBinding must contain mode (none or primary_data) and visibleDirectoryIds (unique Runtime-issued visible directory IDs; use [] with mode=none). Uploaded sources are not visible directory candidates.");
    }
  }
  if (taskIntent === undefined) independentShapeFailures.push(taskIntentFeedback);
  if (independentShapeFailures.length > 0) {
    // These fields are independently parsed. Report their failures together so
    // a bounded retry can repair the whole response instead of discovering
    // one malformed field per model turn.
    independentShapeFailures.push(...groundingFailures);
    return reject(independentShapeFailures.join("\n"));
  }
  if (sourceBinding === undefined || taskIntent === undefined) throw new Error("Unreachable invalid turn shape");
  if (taskIntent.requiresExecution !== (mode === "execute")) return reject("taskIntent.requiresExecution must be true exactly when mode=execute.");
  if (effectiveGoal.length === 0 || effectiveGoal.length > 2_000) return reject("effectiveGoal must be a non-empty string no longer than 2000 characters.");
  if (userConstraints === undefined) return reject("userConstraints must be an array of at most 8 non-empty strings, each no longer than 240 characters; use [] when no additional constraint applies.");
  if (memoryAction !== "none" && memoryAction !== "commit") return reject("memoryAction must be none or commit and is required for every turn.");
  if (memoryIntents === undefined) return reject("memoryIntents must be an array of at most 4 structured preference/fact proposals; use [] when none applies.");
  if (memoryAction === "none" && memoryIntents.length !== 0) return reject("memoryAction=none requires memoryIntents=[].");
  if (memoryAction === "commit" && memoryIntents.length === 0) return reject("memoryAction=commit requires at least one structured memoryIntents candidate.");
  if (argumentsRecord.targetArtifact !== undefined && targetArtifact === undefined) return rejectBinding("targetArtifact.path must select one unambiguous Runtime-issued reusable prior artifact path, never a new output path.");
  if (targetGoalCandidateId !== undefined && candidateTargetRunId === undefined) return rejectBinding("targetGoalCandidateId must be one of the Runtime-issued candidates in priorGoalCandidates. Never invent a candidate ID.");
  if (resultCandidateId !== undefined && targetResult === undefined) return rejectBinding("resultCandidateId must select a Runtime-issued reusableResultCandidates entry. Never invent a candidate ID.");
  if (normalizedInputMode === "prior_result" && targetResult === undefined) return rejectBinding("inputMode=prior_result requires resultCandidateId from reusableResultCandidates.");
  if (normalizedInputMode !== "prior_result" && resultCandidateId !== undefined) return rejectBinding("resultCandidateId requires inputMode=prior_result; otherwise omit it.");
  if (normalizedRelation === "new_goal" && normalizedInputMode === "prior_result") return {
    ...reject("A selected historical Result requires a prior relation; preserve resultCandidateId and choose the appropriate prior relation. Do not change the selected input during field repair."),
    fieldDiagnostics: [planDiagnostic("relation", relation, "continue_prior, correct_prior, refine_prior, or challenge_prior when selecting a prior Result")],
  };
  if (normalizedInputMode === "prior_artifact" && targetArtifact === undefined) return rejectBinding("inputMode=prior_artifact requires targetArtifact.path from Runtime-issued reusable prior artifacts.");
  if (normalizedInputMode !== "prior_artifact" && targetArtifact !== undefined) return rejectBinding("targetArtifact requires inputMode=prior_artifact; otherwise omit it.");
  // Grounding depends on the selected prior Run. Diagnose a missing lineage
  // before validating its time quotes, otherwise repair repeatedly rejects
  // genuine prior wording without telling the model to select its source.
  const priorRunIds = conversationTurnTargetRunIds(workset);
  if (normalizedRelation === "new_goal") {
    if (targetRunId !== undefined && !priorRunIds.has(targetRunId)) return rejectBinding("targetGoalCandidateId must identify a prior goal in this conversation.");
  } else if (targetRunId === undefined || !priorRunIds.has(targetRunId)) {
    return rejectBinding(`relation=${normalizedRelation} requires targetGoalCandidateId selected from priorGoalCandidates; use relation=new_goal when no prior candidate applies.`);
  }
  const currentUserInputs = [input, ...acceptedHumanLoopUserTexts(context.humanLoopAnswers ?? [])];
  const scopeChanges = argumentsRecord.scopeChanges === undefined ? undefined : parseConversationScopeChanges(argumentsRecord.scopeChanges, currentUserInputs);
  if (argumentsRecord.scopeChanges !== undefined && scopeChanges === undefined) return reject("scopeChanges must contain at most four unique dimensions and a verbatim sourceQuote from the current user request or an accepted HIL answer");
  if (scopeChanges?.length && (normalizedInputMode === "prior_result" || normalizedRelation === "continue_prior")) return reject("Changed scope requires refine_prior/correct_prior and none or refresh_sources; an old Result cannot supply the changed scope");
  // Validate identity first. Only the selected goal's formal input may supply lineage.
  const inheritedResult = normalizedInputMode === "refresh_sources" || scopeChanges?.length || targetArtifact !== undefined || normalizedRelation === "new_goal"
    ? undefined : targetResult ?? (targetRunId === undefined ? undefined : inheritedResultForRun(targetRunId, workset));
  const producedResults = normalizedInputMode === "refresh_sources" || scopeChanges?.length || normalizedRelation === "new_goal" || targetArtifact !== undefined
    ? [] : workset?.resultCards?.filter(card => card.producer.runId === targetRunId) ?? [];
  const lineage = boundResultTemporalLineage(inheritedResult ?? (producedResults.length === 1 ? producedResults[0]!.result : undefined), workset);
  const priorInput = targetRunId === undefined ? undefined : conversationTurnPriorInput(workset, targetRunId);
  const lineageInput = lineage === undefined ? undefined : conversationTurnPriorInput(workset, lineage.inheritance.sourceRunId);
  const temporalUserInputs = [...currentUserInputs, ...(priorInput === undefined ? [] : [priorInput]), ...(lineageInput === undefined ? [] : [lineageInput])];
  const groundedFields = [{ field: "effectiveGoal", value: effectiveGoal },
    ...userConstraints.map((value, index) => ({ field: `userConstraints[${index}]`, value })),
    ...taskIntent.deliverables.map((item, index) => ({ field: `taskIntent.deliverables[${index}].purpose`, value: item.purpose }))];
  for (const { field, value } of groundedFields) {
    try { assertNoInferredCalendarDates([value], temporalUserInputs); }
    catch (error) { groundingFailures.push(`${field}: ${error instanceof Error ? error.message : "Invalid derived date provenance"}`); }
  }
  let temporalScope: ResolvedTemporalScope | undefined = lineage?.temporalScope;
  let decisionObligations: import("../planning/contracts.ts").DeferredDecisionObligation[] | undefined;
  if (argumentsRecord.temporalScope !== undefined) {
    if (context.runtimeClock === undefined) return reject("Runtime clock is required to resolve a temporal scope");
    try {
      // Exact old specifications remain observations at their original clock.
      // A different specification needs current-user grounding, never a search through history.
      if (lineage?.temporalScope !== undefined && observationHash(argumentsRecord.temporalScope) === observationHash(lineage.temporalScope.provenance?.specification)) {
        temporalScope = lineage.temporalScope;
      } else {
        const originalScope = lineage?.temporalScope;
        const validationClock = originalScope?.anchorDateTimeIso === undefined ? context.runtimeClock
          : createRuntimeClock(Date.parse(originalScope.anchorDateTimeIso), originalScope.timeZone);
        temporalScope = resolveTemporalScope(argumentsRecord.temporalScope, validationClock, temporalUserInputs);
        if (lineage?.temporalScope !== undefined && (temporalScope.startInclusive !== lineage.temporalScope.startInclusive || temporalScope.endExclusive !== lineage.temporalScope.endExclusive)) {
          groundingFailures.push("temporalScope changes the formal input Result range; select refresh_sources for a new observation rather than reusing that Result");
        } else if (originalScope !== undefined) temporalScope = originalScope;
      }
    }
    catch (error) {
      if (error instanceof TemporalScopeFieldError) temporalDiagnostics = error.diagnostics;
      const canDefer = context.deferLocalDecisions === true && error instanceof TemporalScopeFieldError && !error.repairBeforePlanning && temporalDiagnostics?.length
        && lineage?.temporalScope === undefined && normalizedInputMode !== "prior_result";
      if (canDefer) {
        decisionObligations = [{ kind: "temporal_scope", status: "pending", sourceQuote: input,
          proposal: argumentsRecord.temporalScope, diagnostics: temporalDiagnostics!, resolutionBoundary: "before_affected_effect" }];
      } else {
        groundingFailures.push(`temporalScope: ${error instanceof Error ? error.message : "Invalid temporalScope"}.${error instanceof TemporalScopeFieldError ? "" : " temporalScope is for one continuous interval; put recurring conditions in recurringTime and omit temporalScope if no continuous interval was requested."}`);
      }
    }
  }
  const pendingTemporalRequirements = argumentsRecord.pendingTemporalRequirements === undefined ? lineage?.pendingTemporalRequirements
    : parsePendingTemporalRequirements(argumentsRecord.pendingTemporalRequirements, temporalUserInputs);
  if (argumentsRecord.pendingTemporalRequirements !== undefined && pendingTemporalRequirements === undefined) {
    groundingFailures.push("pendingTemporalRequirements must contain up to 8 unique exact authorized user time quotes");
    temporalDiagnostics = [...(temporalDiagnostics ?? []), planDiagnostic("pendingTemporalRequirements", argumentsRecord.pendingTemporalRequirements,
      "an array of unique {expression} verbatim current/selected prior user or accepted HIL time quotes")];
  }
  if (pendingTemporalRequirements?.length && (temporalScope !== undefined || argumentsRecord.temporalScope !== undefined || lineage?.temporalScope !== undefined)) {
    if (decisionObligations?.some(item => item.kind === "temporal_scope") !== true)
      groundingFailures.push("pendingTemporalRequirements cannot replace or reinterpret an explicit or inherited global interval; preserve formal Result lineage");
  }
  const recurringTime = argumentsRecord.recurringTime === undefined ? lineage?.recurringTime : parseRecurringTimeCondition(argumentsRecord.recurringTime, temporalUserInputs);
  if (argumentsRecord.recurringTime !== undefined && recurringTime === undefined) groundingFailures.push("recurringTime must contain only kind=recurring and expression quoting one contiguous current or selected prior user input exactly. Do not infer clock boundaries.");

  const evidenceDemand = conversationEvidenceDemandForStrategy(evidenceStrategy);
  if (!isConversationSourceBindingConsistent(evidenceStrategy, sourceBinding)) {
    if (evidenceStrategy === "bound_visible_sources" && sourceBinding.mode === "none" && context.sources.length > 0) {
      return reject("evidenceStrategy and sourceBinding must agree. Uploaded source(s) are available in this Run, but uploaded sources are not visible directories. Keep sourceBinding.mode=none and visibleDirectoryIds=[]; choose evidenceStrategy=source_grounded when the uploaded source must be read or verified, or evidenceStrategy=none when the supplied content is already sufficient. Use bound_visible_sources only for a Runtime-issued visibleDirectoryId.");
    }
    return reject("evidenceStrategy and sourceBinding must agree: bound_visible_sources requires sourceBinding.mode=primary_data with at least one Runtime-issued visibleDirectoryId. All other evidence strategies require mode=none and visibleDirectoryIds=[]. For uploaded or non-directory evidence, choose a non-bound evidenceStrategy.");
  }

  if (targetArtifact !== undefined) {
    if (normalizedRelation === "new_goal") return reject("relation=new_goal cannot select targetArtifact; a prior artifact transformation requires prior goal lineage.");
    const isReusable = workset?.reusableArtifacts.some((artifact) =>
      artifact.runId === targetArtifact.runId && artifact.path === targetArtifact.path && artifact.reusable,
    ) === true;
    if (!isReusable) return reject("targetArtifact.path must identify a reusable prior artifact in this conversation.");
  }
  if (groundingFailures.length > 0 || requiredCapabilityReferences === undefined) return {
    ...reject(groundingFailures.join("\n")),
    ...(groundingFailures.length === 1 && temporalDiagnostics?.length && requiredCapabilityReferences !== undefined ? { fieldDiagnostics: temporalDiagnostics } : {}),
  };
  return { valid: true, resolution: {
    schema: "agentloop.conversationTurnResolution/v1",
    mode,
    relation: normalizedRelation,
    inputMode: normalizedInputMode,
    ...(targetRunId === undefined ? {} : { targetRunId }),
    ...(targetArtifact === undefined ? {} : { targetArtifact }),
    ...(targetResult === undefined ? {} : { targetResult }),
    effectiveGoal,
    requirements,
    taskIntent,
    evidenceStrategy,
    sourceBinding,
    evidenceDemand,
    userConstraints,
    memoryAction,
    memoryIntents,
    ...(temporalScope === undefined ? {} : { temporalScope }),
    ...(pendingTemporalRequirements === undefined ? {} : { pendingTemporalRequirements }),
    ...(decisionObligations === undefined ? {} : { decisionObligations }),
    ...(lineage === undefined ? {} : { temporalScopeInheritance: lineage.inheritance }),
    ...(scopeChanges === undefined ? {} : { scopeChanges }),
    ...(recurringTime === undefined ? {} : { recurringTime }),
    requiredCapabilityReferences,
    source: guardedPriorArtifact || (candidateTargetRunId === undefined && resultProducer !== undefined) ? "model_guarded" : "model",
  } };
}

function conversationTurnResolutionAttemptSummary(response: ModelResponse, input: string): Readonly<Record<string, unknown>> {
  const call = response.toolCalls.find((item) => item.name === CONVERSATION_TURN_TOOL_NAME);
  const value = optionalRecord(call?.arguments);
  const artifact = optionalRecord(value.targetArtifact);
  const intent = optionalRecord(value.taskIntent);
  const deliverables = Array.isArray(intent.deliverables) ? intent.deliverables : [];
  const references = value.requiredCapabilityReferences;
  const temporal = optionalRecord(value.temporalScope);
  return {
    toolCallCount: response.toolCalls.length,
    toolCallNames: response.toolCalls.map((item) => item.name),
    ...(typeof value.mode === "string" ? { mode: value.mode } : {}),
    ...(typeof value.relation === "string" ? { relation: value.relation } : {}),
    ...(typeof value.inputMode === "string" ? { inputMode: value.inputMode } : {}),
    ...(typeof value.memoryAction === "string" ? { memoryAction: value.memoryAction } : {}),
    ...(Array.isArray(value.memoryIntents) ? { memoryIntentCount: value.memoryIntents.length } : {}),
    capabilityReferenceShape: references === undefined ? "missing" : Array.isArray(references) ? "array" : "invalid_type",
    ...(Array.isArray(references) ? {
      capabilityReferenceCount: references.length,
      capabilityReferenceUngroundedCount: references.filter((item) => {
        const reference = optionalRecord(item).reference;
        return typeof reference === "string" && !input.includes(reference.trim());
      }).length,
    } : {}),
    temporalScopeFields: Object.keys(temporal).filter((key) => ["expression", "basis", "alignment", "periodShape", "startPeriodOffset", "endPeriodOffset", "startDayOffset", "endDayOffset", "startMonthOffset", "endMonthOffset", "endAtReferenceInstant", "startSecondOffset", "endSecondOffset", "startInclusive", "endExclusive", "timeZone"].includes(key)),
    recurringTimePresent: value.recurringTime !== undefined,
    pendingTemporalRequirementCount: Array.isArray(value.pendingTemporalRequirements) ? value.pendingTemporalRequirements.length : 0,
    ...(typeof value.targetGoalCandidateId === "string" ? { targetGoalCandidateId: value.targetGoalCandidateId } : {}),
    ...(typeof artifact.path === "string" ? { targetArtifactPath: artifact.path } : {}),
    deliverableKinds: deliverables.map((item) => optionalRecord(item).kind).filter((item) => typeof item === "string"),
    deliverableExpectedArtifactCounts: deliverables.map((item) => {
      const count = optionalRecord(item).expectedArtifactCount;
      return Number.isInteger(count) ? count : null;
    }),
  };
}


function conversationResultForCandidateId(
  workset: ConversationWorkingSet | undefined,
  candidateId: string,
): RuntimeResultRef | undefined {
  const match = /^result_candidate_([1-9][0-9]*)$/u.exec(candidateId);
  if (match === null) return undefined;
  const index = Number(match[1]) - 1;
  return workset?.resultCards?.[index]?.result;
}

function conversationRunIdForGoalCandidate(
  workset: ConversationWorkingSet | undefined,
  candidateId: string,
): string | undefined {
  const match = /^goal_candidate_([1-9][0-9]*)$/u.exec(candidateId);
  if (match === null) return undefined;
  const index = Number(match[1]) - 1;
  return [...conversationTurnTargetRunIds(workset)][index];
}

function isConversationTurnInputMode(value: unknown): value is ConversationTurnInputMode {
  return value === "none"
    || value === "prior_result"
    || value === "prior_artifact"
    || value === "refresh_sources";
}

function conversationTurnResolutionFromEvents(
  events: readonly RuntimeEvent[],
): ConversationTurnResolution | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type !== "conversation.turn.resolved") continue;
    const data = optionalRecord(event.data);
    const mode = data.mode;
    const relation = data.relation;
    const inputMode = data.inputMode;
    const evidenceDemand = data.evidenceDemand;
    const evidenceStrategy = parseConversationEvidenceStrategy(data.evidenceStrategy);
    const sourceBinding = parsePersistedConversationSourceBinding(data.sourceBinding);
    const source = data.source;
    const effectiveGoal = typeof data.effectiveGoal === "string" ? data.effectiveGoal.trim() : "";
    const taskIntent = parseConversationTaskIntent(data.taskIntent);
    const targetRunId = typeof data.targetRunId === "string" ? data.targetRunId.trim() : undefined;
    const targetArtifact = conversationArtifactReference(data.targetArtifact);
    const targetResult = parseResultReference(data.targetResult);
    const userConstraints = stringArrayField(data.userConstraints).map((item) => item.trim());
    const memoryIntents = parseMemoryIntentCandidates(data.memoryIntents, {
      missingAsEmpty: true,
      requireSourceQuote: false,
    });
    const memoryAction = data.memoryAction === undefined
      ? (memoryIntents !== undefined && memoryIntents.length > 0 ? "commit" : "none")
      : data.memoryAction;
    const scopeChanges = data.scopeChanges === undefined ? undefined : parseConversationScopeChanges(data.scopeChanges);
    if (data.scopeChanges !== undefined && scopeChanges === undefined) return undefined;
    const temporalScopeInheritance = data.temporalScopeInheritance === undefined ? undefined : parseTemporalInheritance(data.temporalScopeInheritance);
    if (data.temporalScopeInheritance !== undefined && temporalScopeInheritance === undefined) return undefined;
    const temporalScope = parseResolvedTemporalScope(data.temporalScope);
    if (data.temporalScope !== undefined && temporalScope === undefined) return undefined;
    const pendingTemporalRequirements = data.pendingTemporalRequirements === undefined ? undefined : parsePendingTemporalRequirements(data.pendingTemporalRequirements);
    if (data.pendingTemporalRequirements !== undefined && pendingTemporalRequirements === undefined) return undefined;
    const decisionObligations = data.decisionObligations === undefined ? undefined : parseDeferredDecisionObligations(data.decisionObligations);
    if (data.decisionObligations !== undefined && decisionObligations === undefined) return undefined;
    const recurringTime = data.recurringTime === undefined ? undefined : parseRecurringTimeCondition(data.recurringTime);
    if (data.recurringTime !== undefined && recurringTime === undefined) return undefined;
    const requiredCapabilityReferences = parseRequiredCapabilityReferences(data.requiredCapabilityReferences);
    if (requiredCapabilityReferences === undefined) return undefined;
    if (data.schema !== "agentloop.conversationTurnResolution/v1") return undefined;
    if (!isConversationTurnMode(mode) || !isConversationTurnRelation(relation)) return undefined;
    if (!isConversationTurnInputMode(inputMode)) return undefined;
    if (!isConversationEvidenceDemand(evidenceDemand) || evidenceStrategy === undefined || sourceBinding === undefined || !isConversationTurnResolutionSource(source)) return undefined;
    if (effectiveGoal.length === 0 || effectiveGoal.length > 2_000) return undefined;
    if (taskIntent === undefined || taskIntent.requiresExecution !== (mode === "execute")) return undefined;
    if (
      taskIntent !== undefined
      && mode === "clarify"
      && (inputMode !== "none" || targetArtifact !== undefined || targetResult !== undefined)
    ) return undefined;
    if (
      !Array.isArray(data.userConstraints)
      || userConstraints.length !== data.userConstraints.length
      || userConstraints.some((item) => item.length > 240)
    ) return undefined;
    if (memoryIntents === undefined) return undefined;
    if (memoryAction !== "none" && memoryAction !== "commit") return undefined;
    if (memoryAction === "none" && memoryIntents.length !== 0) return undefined;
    if (memoryAction === "commit" && memoryIntents.length === 0) return undefined;
    if (!isConversationSourceBindingConsistent(evidenceStrategy, sourceBinding)) return undefined;
    if (conversationEvidenceDemandForStrategy(evidenceStrategy) !== evidenceDemand) return undefined;
    if (mode === "clarify" && (evidenceDemand !== "none" || sourceBinding.mode !== "none")) return undefined;
    if (relation !== "new_goal" && (targetRunId === undefined || targetRunId.length === 0)) return undefined;
    if (targetArtifact !== undefined && relation === "new_goal") return undefined;
    if (data.targetResult !== undefined && targetResult === undefined) return undefined;
    return {
      schema: "agentloop.conversationTurnResolution/v1",
      mode,
      relation,
        inputMode,
      ...(targetRunId === undefined || targetRunId.length === 0 ? {} : { targetRunId }),
      ...(targetArtifact === undefined ? {} : { targetArtifact }),
      ...(targetResult === undefined ? {} : { targetResult }),
      effectiveGoal,
      taskIntent,
      evidenceStrategy,
      sourceBinding,
      evidenceDemand,
      userConstraints,
      memoryAction,
      memoryIntents,
      ...(temporalScope === undefined ? {} : { temporalScope }),
      ...(pendingTemporalRequirements === undefined ? {} : { pendingTemporalRequirements }),
      ...(decisionObligations === undefined ? {} : { decisionObligations }),
      ...(temporalScopeInheritance === undefined ? {} : { temporalScopeInheritance }),
      ...(scopeChanges === undefined ? {} : { scopeChanges }),
      ...(recurringTime === undefined ? {} : { recurringTime }),
      ...(data.requiredCapabilityReferences === undefined ? {} : { requiredCapabilityReferences }),
      source,
    };
  }
  return undefined;
}

function parseConversationScopeChanges(value: unknown, input?: string | readonly string[]): ConversationTurnResolution["scopeChanges"] {
  if (!Array.isArray(value) || value.length > 4) return undefined;
  const result: NonNullable<ConversationTurnResolution["scopeChanges"]>[number][] = [];
  for (const item of value) {
    const change = optionalRecord(item);
    if (!["temporal", "subject", "definition", "refresh"].includes(String(change.dimension)) || typeof change.sourceQuote !== "string"
      || !change.sourceQuote.trim() || change.sourceQuote.length > 500 || input !== undefined && !(typeof input === "string" ? [input] : input).some(text => text.includes(change.sourceQuote as string))
      || Object.keys(change).some(key => key !== "dimension" && key !== "sourceQuote") || result.some(item => item.dimension === change.dimension)) return undefined;
    result.push(change as unknown as typeof result[number]);
  }
  return result;
}

function parseTemporalInheritance(value: unknown): ConversationTurnResolution["temporalScopeInheritance"] {
  const row = optionalRecord(value);
  if (typeof row.resultId !== "string" || typeof row.producerRunId !== "string" || typeof row.sourceRunId !== "string"
    || !Array.isArray(row.viaRunIds) || !row.viaRunIds.every(id => typeof id === "string")) return undefined;
  return row as unknown as ConversationTurnResolution["temporalScopeInheritance"];
}

function parsePersistedConversationSourceBinding(value: unknown): ConversationSourceBinding | undefined {
  const record = optionalRecord(value);
  const mode = record.mode;
  const ids = record.visibleDirectoryIds;
  if ((mode !== "none" && mode !== "primary_data") || !Array.isArray(ids) || ids.length > 12) return undefined;
  if (!ids.every((id) => typeof id === "string" && /^visible_dir_[1-9][0-9]*$/u.test(id))) return undefined;
  if (new Set(ids).size !== ids.length) return undefined;
  return { mode, visibleDirectoryIds: ids as string[] };
}

function conversationArtifactReference(value: unknown): { readonly runId: string; readonly path: string } | undefined {
  const record = optionalRecord(value);
  const runId = typeof record.runId === "string" ? record.runId.trim() : "";
  const path = typeof record.path === "string" ? record.path.trim() : "";
  if (runId.length === 0 || runId.length > 120 || path.length === 0 || path.length > 1_200) return undefined;
  if (isAbsolute(path) || path.split(/[\\\\/]/u).some((segment) => segment === "..")) return undefined;
  return { runId, path };
}

function parseResultReference(value: unknown): RuntimeResultRef | undefined {
  return parseRuntimeResultRef(value);
}

function isConversationTurnMode(value: unknown): value is ConversationTurnResolution["mode"] {
  return value === "reply" || value === "execute" || value === "clarify";
}

function isConversationTurnResolutionSource(value: unknown): value is ConversationTurnResolution["source"] {
  return value === "model" || value === "model_guarded";
}

function isConversationTurnRelation(value: unknown): value is ConversationTurnRelation {
  return value === "new_goal"
    || value === "continue_prior"
    || value === "correct_prior"
    || value === "refine_prior"
    || value === "challenge_prior";
}

function isConversationEvidenceDemand(
  value: unknown,
): value is ConversationTurnResolution["evidenceDemand"] {
  return value === "none"
    || value === "lookup_lite"
    || value === "source_grounded"
    || value === "strict_user_source";
}

function noConversationSourceBinding(): ConversationSourceBinding {
  return { mode: "none", visibleDirectoryIds: [] };
}

function parseConversationEvidenceStrategy(
  value: unknown,
): ConversationEvidenceStrategy | undefined {
  if (
    value === "none"
    || value === "lookup_lite"
    || value === "source_grounded"
    || value === "strict_user_source"
    || value === "bound_visible_sources"
  ) return value;
  return undefined;
}

function conversationEvidenceDemandForStrategy(
  strategy: ConversationEvidenceStrategy,
): ConversationTurnResolution["evidenceDemand"] {
  return strategy === "bound_visible_sources" ? "source_grounded" : strategy;
}

function conversationEvidenceStrategyForDemand(
  demand: ConversationTurnResolution["evidenceDemand"],
  sourceBinding: ConversationSourceBinding,
): ConversationEvidenceStrategy {
  return sourceBinding.mode === "primary_data" ? "bound_visible_sources" : demand;
}

function parseConversationSourceBinding(
  value: unknown,
  visibleDirectories: readonly VisibleDirectoryGrant[],
): ConversationSourceBinding | undefined {
  if (value === undefined) return noConversationSourceBinding();
  const record = optionalRecord(value);
  const mode = record.mode;
  const ids = record.visibleDirectoryIds;
  if ((mode !== "none" && mode !== "primary_data") || !Array.isArray(ids) || ids.length > 12) return undefined;
  if (!ids.every((id) => typeof id === "string" && /^visible_dir_[1-9][0-9]*$/u.test(id))) return undefined;
  const visibleIds = new Set(visibleDirectories.map((directory) => directory.id));
  if (new Set(ids).size !== ids.length || ids.some((id) => !visibleIds.has(id))) return undefined;
  return { mode, visibleDirectoryIds: ids as string[] };
}

function isConversationSourceBindingConsistent(
  evidenceStrategy: ConversationEvidenceStrategy,
  sourceBinding: ConversationSourceBinding,
): boolean {
  if (sourceBinding.mode === "primary_data") {
    return sourceBinding.visibleDirectoryIds.length > 0 && evidenceStrategy === "bound_visible_sources";
  }
  return sourceBinding.visibleDirectoryIds.length === 0 && evidenceStrategy !== "bound_visible_sources";
}

function visibleDirectoriesForTurn(
  resolution: ConversationTurnResolution | undefined,
  visibleDirectories: readonly VisibleDirectoryGrant[],
): readonly VisibleDirectoryGrant[] {
  // Non-conversational Runs retain their explicit caller-provided capability
  // scope. Conversational Runs must have an atomic model binding before a
  // visible directory becomes a planner input.
  if (resolution === undefined) return visibleDirectories;
  const selected = new Set(resolution.sourceBinding.visibleDirectoryIds);
  return visibleDirectories.filter((directory) => selected.has(directory.id));
}

function isVisibleDirectoryToolName(name: string): boolean {
  return name === "visible_find_files"
    || name === "visible_index_directory"
    || name === "visible_extract_tables"
    || name === "visible_search_text"
    || name === "visible_read_file"
    || name === "visible_read_files"
    || name === "visible_list_directory";
}

function conversationTurnTargetRunIds(workset: ConversationWorkingSet | undefined): Set<string> {
  if (workset === undefined) return new Set();
  return new Set([
    ...workset.planCursors.map((cursor) => cursor.runId),
    ...(workset.resolvedIntents ?? []).map((item) => item.runId),
    ...workset.failedBoundaries.map((boundary) => boundary.runId),
    ...(workset.activeGoal === undefined ? [] : [workset.activeGoal.runId]),
    ...(workset.priorRuns ?? []).map((run) => run.runId),
  ]);
}

function conversationTurnPriorInput(workset: ConversationWorkingSet | undefined, runId: string): string | undefined {
  return workset?.priorRuns?.find((run) => run.runId === runId)?.input
    ?? workset?.planCursors.find((cursor) => cursor.runId === runId)?.input;
}

function optionalRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

interface ConversationIntentExternalContext {
  readonly deferLocalDecisions?: boolean;
  readonly runId?: string;
  readonly humanLoopAnswers?: RuntimeUserAuthorityContext["humanLoopAnswers"];
  readonly runtimeClock?: RuntimeClock;
  readonly visibleDirectories: readonly VisibleDirectoryGrant[];
  readonly sources: readonly UploadedSourceSummary[];
  readonly availableSkills?: readonly PrivateSkill[];
  readonly availableTools?: readonly PlanningToolSummary[];
  /** Frozen, redacted metadata scopes available for this Run; never Tool authority. */
  readonly runtimeCapabilitySnapshots?: readonly RuntimeCapabilitySnapshot[];
  readonly conversationWorkingSet?: ConversationWorkingSet;
  readonly priorPreferences?: InteractionMemoryProjection["preferences"];
}

function resolverSourceCatalog(sources: readonly UploadedSourceSummary[]) {
  return sources.map(source => ({ id: source.id, name: source.originalName, extension: source.extension,
    status: source.status, summary: source.summary, chunkCount: source.chunkCount, truncated: source.truncated }));
}

function formatConversationTurnContext(context: ConversationIntentExternalContext, input: string, reconstructing = false,
  scope: unknown, collectInput: (input: ReturnType<typeof assembleStageContext>) => void): string {
  const workset = context.conversationWorkingSet;
  const goalRunIds = [...conversationTurnTargetRunIds(workset)];
  const goalCandidateIdByRunId = new Map(goalRunIds.map((runId, index) => [runId, `goal_candidate_${index + 1}`]));
  const assembled = assembleStageContext({ scope, required: [
    { key: "userText", sourceId: "resolver:current-user-input", role: "input", carrier: "native", value: input },
    { key: "humanLoopAnswers", sourceId: "resolver:accepted-input", role: "constraints", value: context.humanLoopAnswers?.length ? context.humanLoopAnswers : undefined, optional: true },
    { key: "visibleDirectories", sourceId: "resolver:visibleDirectories", role: "input", value: context.visibleDirectories.map((directory) => ({
      id: directory.id,
      name: directory.name,
    })) },
    { key: "sources", sourceId: "resolver:sources", role: "input", value: resolverSourceCatalog(context.sources) },
    { key: "availableSkills", sourceId: "resolver:availableSkills", role: "capabilities", value: (context.availableSkills ?? [])
      .map((skill) => ({
      id: skill.id,
      name: skill.name,
      description: skill.description,
    })) },
    { key: "availableTools", sourceId: "resolver:availableTools", role: "capabilities", value: (context.availableTools ?? []).map((tool) => ({
      name: tool.name,
      description: tool.description,
      ...(tool.effect === undefined ? {} : { effect: tool.effect }),
      ...(tool.dangerous === undefined ? {} : { dangerous: tool.dangerous }),
      ...(tool.source === undefined ? {} : { source: tool.source }),
    })) },
    { key: "runtimeCapabilityInventories", sourceId: "resolver:runtimeCapabilityInventories", role: "capabilities", value: (context.runtimeCapabilitySnapshots ?? []).map((snapshot) => ({
      scope: snapshot.scope,
      capturedAt: snapshot.capturedAt,
      sources: snapshot.sources,
    })) },
  ], advisoryKeys: ["priorPreferences"], historicalKeys: ["historyReconstruction"], supporting: {
    schema: "agentloop.conversationTurnContext/v1",
    ...(reconstructing ? { historyReconstruction: conversationReconstructionContext(workset, goalCandidateIdByRunId) } : {}),
    ...(context.priorPreferences === undefined ? {} : { priorPreferences: context.priorPreferences }),
    ...(context.runtimeClock === undefined ? {} : { runtimeClock: context.runtimeClock }),
    externalContextPolicy: {
      purpose: "intent_classification_only",
      contentAccess: "metadata_only",
      replyBoundary: "Reply may use transcript, supplied metadata and Run-authorized Tools. Preserve relevant Result/artifact bindings and evidence strategy. Mode selects task orchestration and delivery, not Tool authority. State-changing work, command/Skill workflows and artifact production should be planned as execute.",
      sideEffectBoundary: "This resolution expresses semantic need only and cannot authorize destructive or external side effects.",
      capabilityBoundary: "Capability inventories describe only their explicit scope and source state. They are metadata, not user intent, source content, or execution permission. Reply retains the Run-authorized Tool catalog regardless of effect declarations; clarify remains tool-free. Mode neither grants nor revokes operation or resource authority.",
      sourceBoundary: "sources is the current uploaded-file catalog. A ready source is an available file, even though this intent stage presents only metadata. Plan its authorized read for exact content; metadata_only does not mean the file is absent. Summaries do not replace that read. Answered HIL question premises describe the earlier blocking state, not current source availability; use the accepted answer and current catalog together before requesting additional inputs.",
    },
    conversationWorkingSet: {
      priorGoalCandidates: goalRunIds.map((runId, index) => {
        const priorRun = workset?.priorRuns?.find((item) => item.runId === runId);
        const priorInput = conversationTurnPriorInput(workset, runId);
        const cursor = workset?.planCursors.find((item) => item.runId === runId);
        const intent = workset?.resolvedIntents?.find((item) => item.runId === runId)?.resolution;
        const failure = workset?.failedBoundaries.find((item) => item.runId === runId);
        return {
          candidateId: `goal_candidate_${index + 1}`,
          ...(priorInput === undefined ? {} : { input: priorInput }),
          goal: cursor?.goal ?? intent?.effectiveGoal ?? (
            workset?.activeGoal?.runId === runId ? workset.activeGoal.goal : undefined
          ) ?? priorInput,
          status: priorRun?.status ?? cursor?.status ?? (
            workset?.activeGoal?.runId === runId
              ? workset.activeGoal.status
              : failure === undefined ? undefined : "failed"
          ),
          ...(intent === undefined ? {} : {
            priorIntent: {
              mode: intent.mode,
              relation: intent.relation,
              inputMode: intent.inputMode,
              effectiveGoal: intent.effectiveGoal,
              taskIntent: intent.taskIntent,
              evidenceStrategy: intent.evidenceStrategy,
              sourceBinding: intent.sourceBinding,
              evidenceDemand: intent.evidenceDemand,
              userConstraints: intent.userConstraints,
              ...(intent.temporalScope === undefined ? {} : { temporalScope: intent.temporalScope }),
              ...(intent.pendingTemporalRequirements === undefined ? {} : { pendingTemporalRequirements: intent.pendingTemporalRequirements }),
              ...(intent.recurringTime === undefined ? {} : { recurringTime: intent.recurringTime }),
            },
          }),
          ...(failure === undefined ? {} : {
            failedBoundary: {
              code: failure.code,
              message: failure.message,
              reasonCode: failure.reasonCode,
              category: failure.category,
            },
          }),
        };
      }),
      ...(workset?.activeGoal === undefined ? {} : {
        activeGoalCandidateId: goalCandidateIdByRunId.get(workset.activeGoal.runId),
      }),
      reusableArtifacts: (workset?.reusableArtifacts ?? []).filter((artifact) => artifact.reusable).map((artifact) => ({
        goalCandidateId: goalCandidateIdByRunId.get(artifact.runId),
        path: artifact.path,
        name: artifact.name,
        mimeType: artifact.mimeType,
        bytes: artifact.bytes,
      })),
      reusableResultCandidates: (workset?.resultCards ?? []).map((item, index) => ({
        candidateId: `result_candidate_${index + 1}`,
        goalCandidateId: goalCandidateIdByRunId.get(item.producer.runId),
        goal: item.goal,
        summary: item.summary,
        summaryTruncated: item.summaryTruncated,
        artifactPaths: item.artifactPaths,
      })),
      failedBoundaryCount: workset?.failedBoundaries.length ?? 0,
      ...(workset === undefined ? {} : { recommendedCapabilities: workset.recommendedCapabilities }),
    },
  } });
  collectInput(assembled);
  return [
    "<conversation_turn_context source=\"server\">",
    JSON.stringify(encodeSelectedContext(assembled.view, assembled.primaryKeys).view),
    "</conversation_turn_context>",
  ].join("\n");
}

async function optionalPlanByRun(plans: PlanRepository, runId: string): Promise<ExecutionPlan | undefined> {
  try {
    return await plans.getByRun(runId);
  } catch (error) {
    if (error instanceof AppError && error.code === "NOT_FOUND") return undefined;
    throw error;
  }
}

async function throwIfRunCancelled(runs: RunRepository, runId: string, signal: AbortSignal): Promise<void> {
  if (signal.aborted || (await runs.get(runId))?.status !== "running") {
    throw new AppError("CANCELLED", "Run was cancelled", 409);
  }
}

function requiresExternalState(input: string): boolean {
  const signal = input.toLowerCase();
  const requestsInspection = /(?:\b(?:analy[sz]e|inspect|read|open|check|review|summari[sz]e|describe|search|find|grep|cat|run|execute|test|build|look\s+at)\b|分析|查看|检查|读取|读一下|打开|描述|总结|搜索|查找|运行|执行|测试|构建|看一下)/iu
    .test(signal);
  if (!requestsInspection) return false;
  return hasLocalPathReference(signal)
    || /(?:\b(?:file|directory|folder|script|log|repo|repository|codebase|workspace|working\s+tree|terminal|command|shell|browser|webpage|page|database)\b|文件|目录|文件夹|脚本|日志|仓库|代码库|工作区|终端|命令|浏览器|网页|页面|数据库)/iu
      .test(signal);
}

function hasLocalPathReference(input: string): boolean {
  return /(?:^|[\s"'`([{（【])(?:~\/|\.{1,2}\/|\/[a-z0-9._-]+\/|[a-z]:[\\/]|[a-z0-9._-]+\/[a-z0-9._/-]+)/iu
    .test(input);
}

const MAX_CONVERSATION_HISTORY_MESSAGES = 16;
const MAX_CONVERSATION_MESSAGE_CHARS = 1_500;

function capConversationHistory(messages: readonly ModelMessage[]): ModelMessage[] {
  const tail = messages.slice(-MAX_CONVERSATION_HISTORY_MESSAGES);
  return tail.map((message) => message.content.length <= MAX_CONVERSATION_MESSAGE_CHARS
    ? message
    : {
        ...message,
        content: `${message.content.slice(0, MAX_CONVERSATION_MESSAGE_CHARS)}\n[truncated]`,
      });
}

function titleFromInput(input: string): string {
  const compact = input.replace(/\s+/g, " ").trim();
  return compact.length <= 60 ? compact : `${compact.slice(0, 57)}…`;
}

function toRunRecord(row: RunRow, sources: readonly UploadedSourceSummary[] = []): RunRecord {
  return {
    id: row.id,
    ownerUserId: row.owner_user_id,
    ...(row.conversation_id === null ? {} : { conversationId: row.conversation_id }),
    ...(row.parent_run_id === null ? {} : { parentRunId: row.parent_run_id }),
    depth: row.depth,
    allowDangerousTools: row.allow_dangerous_tools === 1,
    ...(row.model_key === null ? {} : { modelKey: row.model_key }),
    status: row.status,
    input: row.input,
    ...(row.output === null ? {} : { output: publicDeliveryText(row.output) }),
    ...(row.error_code === null ? {} : { errorCode: row.error_code }),
    createdAt: row.created_at,
    ...(row.finished_at === null ? {} : { finishedAt: row.finished_at }),
    ...(sources.length === 0 ? {} : { sources }),
  };
}
