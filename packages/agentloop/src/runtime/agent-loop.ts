import { WORKSPACE_ARTIFACT_DELIVERY_FACTS } from "../planning/artifact-delivery-contract.ts";
import { projectModelTools, toolFactsReceiver, type ModelToolFilter } from "./model-tool-filter.ts";
import { guardModelRequest, ModelRequestInvalidated } from "./model-request-guard.ts";
import { automaticRegistration } from "./automatic-registration.ts";
import { supportsPinnedRegistration } from "../tools/artifact-registration-tool.ts";
import { fulfillRequiredResultInputs } from "./required-result-inputs.ts";
import { isBaseOperation } from "../planning/capability-catalog.ts";
import { executionToolScope } from "./execution-tool-scope.ts";
import { workspaceInputs } from "./workspace-inputs.ts";
import { boundedPlanDiagnostics } from "../planning/plan-diagnostics.ts";
import { assertSameToolCall, assertToolCallBatch, reconcileToolOutcomes } from "./tool-call-protocol.ts";
import { createToolReceipt, projectToolReceipt, type ToolReceipt } from "./tool-output-protocol.ts";
import { boundedResultReadDiagnostic, resultReadFailureSelection } from "../tools/result-read-diagnostic.ts";
import { toolRejectionEvidenceMessage } from "./tool-rejection-evidence.ts";
import { boundedInvocationDiagnostic, preEffectReceipt, type ToolInvocationDiagnostic } from "../tools/tool-invocation-diagnostic.ts";
import { actionFailedBeforeExecution } from "./action-effect.ts";
import { jsonQueryReadState, retainedJsonQueryValues } from "./json-read-state.ts";
import { projectJsonQueryNavigation } from "./json-read-continuation.ts";
import { withPromptLayout } from "./prompt-configuration.ts";
import { withInternalInformationPolicy } from "./internal-information-policy.ts";
import { INTERNAL_OUTPUT_WITHHELD, isInternalEvidenceMarkupCandidate, isRuntimeContextEcho, withoutStructuredRuntimePayloads } from "./internal-runtime-markup.ts";
import { runtimeEvidenceRecordsFromToolResult } from "./tool-result-evidence.ts";
import { currentBoundResults, type CurrentDecisionView } from "./current-decision-view.ts";
import {
  canRequestConversationCandidate, freezeStepReview, executionStallBoundary,
  REPEATED_OBSERVATION, reviewDeliveryText, type StepReviewSnapshot,
} from "./step-lifecycle.ts";
import { isDecisionRecordEvent, rejectedDraft } from "./committed-decision-records.ts";
import { decisionContextEvidenceReferences, decisionContextReferenceBindings } from "./decision-context-transport.ts";
import { createHash, randomUUID } from "node:crypto";
import { canonicalContextSource } from "./current-canonical-context.ts";
import { posix } from "node:path";
import { AppError } from "../shared/errors.ts";
import { isArtifactAcceptanceKind } from "../acceptance/artifact-acceptance.ts";
import { OrderedExecutionScheduler } from "../shared/concurrency.ts";
import { buildSkillReferenceMap } from "../skills/skill-identity.ts";
import { SKILL_LOADER_TOOL_NAME } from "../tools/skill-loader.ts";
import { presentedNativeRead } from "./context-presentation.ts";
import { ContextAssembler, type ContextPolicy } from "./context-assembler.ts";
import { decisionContextToolDefinitions, toolCallWithoutDecisionContext } from "./decision-context-transport.ts";
import { isCommandResult } from "./command-result-projection.ts";
import { appendDeliveryCandidateCaveats, buildRuntimeDeliveryCandidate, normalizeDeliveryCandidate } from "./delivery-candidate.ts";
import type {
  AgentLoopResult,
  AgentLoopToolEvidence,
  CandidateCompletionContext,
  CandidateCompletionEvaluation,
  CapabilityGrant,
  ModelAdapter,
  ModelInvocation,
  ModelMessage,
  ModelResponse,
  ModelToolCall,
  RuntimeContextSnapshot,
  RuntimeEvent,
  RuntimeEventSink,
  RuntimeDeliveryCandidate,
  RuntimePromptAugmentation,
} from "./contracts.ts";
import type { RuntimeResultRef } from "./runtime-result.ts";
import { serializeRuntimeResult } from "./runtime-result.ts";
import type { StepSemanticFrame } from "./step-semantic-frame.ts";
import type { PreparedToolCall } from "../tools/tool-registry.ts";
import { ToolRegistry } from "../tools/tool-registry.ts";
import { HUMAN_LOOP_TOOL_NAME } from "../tools/human-loop-tool.ts";
import { completeWithStreaming } from "./model-streaming.ts";
import { isTextToolInvocation } from "./text-tool-invocation.ts";
import { sameDomainContextUpdate, validateDomainContextProjection, validateDomainContextUpdate, type DomainContextMode, type DomainContextProvider,
  type DomainContextScope, type DomainContextUpdate } from "./domain-context.ts";
import {
  classifyToolOperationOutcome,
  type ToolInvocationStatus,
  type ToolOperationStatus,
} from "./tool-operation-outcome.ts";
import {
  ExecutionFailureGuard,
  executionFailureGap,
  inputRejectionIdentity,
  type ExecutionFailureGuardState,
  type ExecutionGuardResult,
} from "./execution-failure-guard.ts";
import { failureRepairProgress, materialProgressFromToolEvidence, unchangedInvocationReceiptIdentity, unchangedSuccessfulInvocationIdentity } from "./execution-progress.ts";
import { parseRuntimeObservation, successfulObservation, observationBasis, unknownObservation, observationRequestKey, observationProgressIdentity, observationHash, type ObservationRequest } from "./observation-identity.ts";
import {
  DefaultStepExecutionStrategy,
  executionToolChoice,
  KEEP_REVIEWED_CANDIDATE,
  projectLoopStepFrameForPrompt,
  type StepExecutionDecision,
  type StepExecutionStrategy,
} from "./step-execution-strategy.ts";
import {
  deriveRuntimeStepEvidenceState, requiresArtifactCheck,
  deriveEvidenceCompletionCandidate,
  candidateRejectionProgressHint,
  admittedEvidenceKindsForCommittedResult,
  artifactMatchesExpectedTarget,
  type RuntimeStepEvidenceState,
  type RuntimeToolProgressPolicy,
} from "./tool-progress-policy.ts";
import {
  createHumanLoopControlSignal,
  firstHumanLoopControlSignal,
} from "./runtime-control-signal.ts";
import { WorkProductContext, type WorkProductContextOptions } from "./work-product-context.ts";
import { resolveCandidateDeliveries, candidateDeliveryGap } from "./candidate-deliveries.ts";
import { deliveryTargetSelectionIds } from "./delivery-target-selection.ts";
import { isDeliveryProducer, type WorkProductDeliveryTarget } from "./work-product-semantics.ts";
import { deliverySurface, type CanonicalRunState } from "./canonical-run-state.ts";
import {
  deriveCurrentDecisionView,
  projectCurrentDecisionView,
  type CurrentDecisionContext,
  type CurrentDecisionWorkProductFacts,
} from "./current-decision-view.ts";
import { CompletionFailure } from "./completion-failure.ts";
import { ArtifactRepairProgress, artifactRepairCheckpointAdvice, type ArtifactRepairCheckpoint } from "./artifact-repair-progress.ts";
import { acceptanceDigest, acceptanceObservations, acceptedArtifactCheck, artifactAcceptanceIdentity, type ArtifactAcceptanceIdentity } from "./artifact-acceptance-progress.ts";
import { resolveArtifactAcceptanceProfile, type ArtifactAcceptanceInput } from "../acceptance/artifact-acceptance.ts";
import { boundedAuthoringContext, parseOutputBudgetState, toolContentBudget, type OutputBudgetState, type ToolContentBudgetPolicy } from "./tool-content-budget.ts";
import { deriveSkillLifecycle, isSkillLifecycleEvent, activationMatchesGrant, type SkillActivation, type SkillIdentity } from "./skill-activation.ts";

import { transitionTool, WORK_TRANSITION_TOOL, parseWorkTransition, type WorkTransitionControl, type WorkTransitionBasis } from "../planning/work-transition.ts";

export interface AgentLoopOptions {
  readonly readOriginalText?: import("../tools/tool-registry.ts").ToolExecutionContext["readOriginalText"];
  /** Validated answer projection of an admitted first decision, without a new native tool call. */
  readonly firstCandidate?: ModelResponse;
  /** Persisted first advice for the same admitted goal, after a Step change or host reopen. */
  readonly priorReviewAdviceBases?: readonly string[];
  readonly workTransition?: WorkTransitionControl;
  /** Kernel control outlet; text candidates remain compatible. */
  readonly stepCandidateControl?: boolean;
  /** Optional, Run-pinned extension; historical controls keep their v1 contract. */
  readonly candidateDeliveryProtocol?: "artifact-ref-v1";
  /** Runtime-wide prefix policy for direct loop consumers. */
  readonly promptLayout?: import("./contracts.ts").PromptLayout;
  /** Run-pinned opt-in. Omitted and off preserve the historical path. */
  readonly domainContextMode?: DomainContextMode;
  /** Trusted host integration, required when domainContextMode is focused. */
  readonly modelToolFilter?: ModelToolFilter;
  readonly domainContextProvider?: DomainContextProvider;
  /** Uses the same current leaf grant and repository as read_result.
   * For capacity retirement and process replacement return the committed producer assessment, including
   * for empty selections (competing bindings). A boolean proves readback only. */
  readonly verifyDomainResultRead?: (input: { readonly resultId: string; readonly version: string;
    readonly toolCallId: string; readonly actionId?: string; readonly selections: readonly string[] }) =>
      Promise<boolean | import("./result-assessment.ts").ResultAssessmentDefinition>;
  /** Restored bounded update references from earlier Run commits. */
  readonly initialDomainContextUpdates?: readonly DomainContextUpdate[];
  readonly runId: string;
  readonly systemPrompt: string;
  readonly systemPromptSections?: import("./contracts.ts").RuntimePromptSections;
  readonly runtimeContext?: Omit<RuntimeContextSnapshot, "id" | "supersedesId">;
  readonly input: string;
  /** Complete, persisted exchanges from a prior interrupted execution. */
  readonly initialMessages?: readonly ModelMessage[];
  /** Committed same-leaf events or explicitly selected recovery observations, restored without replaying effects. */
  readonly initialWorkProductEvents?: readonly RuntimeEvent[];
  readonly initialToolEvidence?: readonly AgentLoopToolEvidence[];
  /** Optional persisted failure-guard state; evidence metadata remains the fallback for legacy Runs. */
  readonly initialExecutionFailureGuardState?: ExecutionFailureGuardState;
  /** Prior attempts retain their quotas even when their content is outside this leaf's input scope. */
  readonly initialToolCallUsage?: readonly Pick<AgentLoopToolEvidence, "toolCallId" | "toolName">[];
  readonly initialOutputBudgetState?: OutputBudgetState;
  readonly contentBudgetPolicy?: ToolContentBudgetPolicy;
  /** Server-authored guidance already applicable before the first model turn. */
  readonly initialRuntimePromptAugmentations?: readonly RuntimePromptAugmentation[];
  /** Standard Runtime boundary after Tool facts commit and before the next model request. */
  readonly checkpoint?: () => Promise<void>;
  readonly enrichRuntimeContext?: (context: RuntimeContextEnrichmentInput) => Promise<RuntimeContextEnrichment | undefined>;
  readonly model: ModelAdapter;
  readonly tools: ToolRegistry;
  readonly grant: CapabilityGrant;
  readonly availableSkills?: readonly SkillIdentity[];
  readonly maxSteps: number;
  readonly initialModelSteps?: number;
  /** Additional tool-enabled steps allowed after `maxSteps` when the model is still working. */
  readonly convergenceGraceSteps?: number;
  /** Additional tool-enabled steps available when a completion candidate needs another Runtime repair turn. */
  readonly candidateRepairGraceSteps?: number;
  /** Bounds rejected assessed candidates and malformed no-tool candidates before the Runtime requests recovery. */
  readonly candidateRepairAssessmentLimit?: number;
  /** The Run owner may still revise a failed leaf; report only if it commits failure. */
  readonly deferFailureReport?: boolean;
  /** Refresh durable Run evidence when a deferred report is finally materialized. */
  readonly failureReportContext?: (allowTransfer: boolean) => Promise<{
    readonly messages: readonly ModelMessage[];
    readonly runtimeContext: Omit<RuntimeContextSnapshot, "id" | "supersedesId">;
    readonly feedback: string;
    readonly missingEvidenceKinds: readonly string[];
  }>;
  /**
   * Runtime-enforced per-Tool call ceilings for this Plan step.  These cap
   * external effects; they do not decide whether the model should summarize
   * earlier when the next acquisition would add no material value.
   */
  readonly toolCallLimits?: Readonly<Record<string, number>>;
  readonly maxToolResultCharacters?: number;
  readonly maxParallelToolCalls?: number;
  readonly contextPolicy?: ContextPolicy;
  readonly stepSemanticFrame?: Pick<StepSemanticFrame, "completionBoundary" | "evidenceMode" | "phaseRole">;
  /** Source-backed facts and delivery require Agent synthesis within their owned scope. */
  readonly requireStructuredCandidateSynthesis?: boolean;
  /** Durable rejection decisions for this same Step, restored on recovery. */
  readonly initialCandidateRejections?: readonly { readonly output: string; readonly feedback: string; readonly observationBasisDigest?: string }[];
  /** Run-scoped ledger projection. Each key encodes the condition that permits a retry. */
  readonly initialNoProgressBases?: readonly string[];
  readonly convergencePrompt?: string;
  readonly convergenceMaxOutputTokens?: number;
  readonly shouldConvergeAfterToolStep?: (
    context: ToolStepConvergenceContext,
  ) => boolean | ToolStepConvergenceDecision | Promise<boolean | ToolStepConvergenceDecision>;
  readonly shouldUseFinalConvergence?: (
    context: ToolStepConvergenceContext,
  ) => boolean | Promise<boolean>;
  readonly progressPolicy?: RuntimeToolProgressPolicy;
  /** Complete canonical target scope, independent of file observation tracking. */
  readonly deliveryTargets?: readonly import("./canonical-run-state.ts").CanonicalDeliveryTarget[];
  readonly resolveDeliveryConditions?: (evidence: readonly AgentLoopToolEvidence[]) => Promise<void>;
  readonly stepExecutionStrategy?: StepExecutionStrategy;
  /** Stage 3: current-leaf visibility only; no assessment/recovery policy change. */
  readonly workProductContext?: WorkProductContextOptions;
  /** Persist Runtime-validated current target/version bindings through the canonical writer. */
  readonly onWorkProductDeliveryTargets?: (bindings: NonNullable<CurrentDecisionWorkProductFacts["semantics"]["deliveryTargets"]>, observations: CurrentDecisionWorkProductFacts["observations"], selectedTargetIds?: readonly string[]) => Promise<void> | void;
  /** Read the latest committed Run at every model and assessment boundary. */
  readonly currentDecisionContext?: () => CurrentDecisionContext;
  readonly signal?: AbortSignal;
  readonly emit?: RuntimeEventSink;
  readonly actionTracker?: {
    /** Current Action restrictions affect offers only. Dispatch rechecks inside its transaction. */
    executeToolCall<T>(input: {
      step: number;
      toolCallId: string;
      toolName: string;
      replaySafe: boolean;
      publishesRuntimeResult: boolean;
      timeoutMs?: number;
    }, operation: (execution?: ToolReceipt['execution']) => Promise<T>): Promise<Readonly<{ value: T; resultRef?: RuntimeResultRef; execution?: ToolReceipt['execution'] }>>;
  };
  readonly evaluateCandidate?: (
    context: CandidateCompletionContext,
  ) => Promise<CandidateCompletionEvaluation>;
  /** Persist a Runtime-owned failed boundary before a locally exhausted
   * execution strategy escapes to Run-level recovery. */
  readonly onLocalRepairExhausted?: (context: Readonly<{
    reason: string;
    feedback: string;
    failedBoundary: NonNullable<CandidateCompletionEvaluation["failedBoundary"]>;
    toolEvidence: readonly AgentLoopToolEvidence[];
    modelSteps: number;
  }>) => Promise<void>;
}

/** Evidence is committed before this hook runs; enrichers cannot access Tools or Runtime authority. */
export interface RuntimeContextEnrichmentInput {
  readonly toolEvidence: readonly AgentLoopToolEvidence[];
  readonly latestToolEvidence: readonly AgentLoopToolEvidence[];
}

/** Typed, server-authored additions for the next model context. */
export interface RuntimeContextEnrichment {
  readonly augmentations: readonly RuntimePromptAugmentation[];
}

export interface ToolStepConvergenceContext {
  readonly step: number;
  readonly messages: readonly ModelMessage[];
  readonly toolEvidence: readonly AgentLoopToolEvidence[];
  readonly latestToolEvidence: readonly AgentLoopToolEvidence[];
  readonly activatedSkillNames: readonly string[];
}

export interface ToolStepConvergenceDecision {
  readonly converge: boolean;
  readonly reason?: string;
}

type PreparedEntry =
  | { readonly kind: "ready"; readonly value: PreparedToolCall }
  | { readonly kind: "rejected"; readonly call: ModelToolCall; readonly message: string; readonly diagnostics?: Readonly<Record<string, unknown>> }
  | { readonly kind: "blocked"; readonly call: ModelToolCall; readonly message: string; readonly guard: ExecutionGuardResult };

interface ToolOutcome {
  readonly capabilities?: import("../tools/tool-registry.ts").RuntimeTool["capabilities"];
  readonly productionTargets?: readonly string[];
  readonly committedValue?: unknown;
  readonly toolReceipt?: ToolReceipt;
  readonly runtimeObservation?: AgentLoopToolEvidence["runtimeObservation"];
  readonly call: ModelToolCall;
  readonly content: string;
  readonly invocationStatus: ToolInvocationStatus;
  readonly operationStatus: ToolOperationStatus;
  readonly exitCode?: number | null;
  readonly isError: boolean;
  readonly failurePhase?: "prepare" | "execute" | "operation" | "runtime";
  readonly resultRef?: RuntimeResultRef;
  readonly executionGuard?: ExecutionGuardResult;
  readonly recoverableReadError?: boolean;
  readonly diagnostics?: Readonly<Record<string, unknown>>;
}

interface AutomaticArtifactAcceptanceCall {
  readonly artifactKey: string;
  readonly artifactPath: string;
  readonly profileId?: string;
  readonly call: ModelToolCall;
}

interface StructuredToolCandidate {
  readonly deliveryCandidate: RuntimeDeliveryCandidate;
  readonly projection: string;
  /** Bounded, machine-readable observation for a later synthesis turn. */
  readonly observation: string;
  readonly sourceToolCallId: string;
  readonly sourceToolCallIds: readonly string[];
  readonly schema?: string;
  readonly aggregation?: StructuredCandidateAggregation;
}

interface StructuredCandidateAggregation {
  readonly groupId: string;
  readonly partIndex: number;
  readonly partCount: number;
  readonly mergeStrategy: "append_markdown";
}

interface StructuredToolCandidateSelection {
  readonly directCandidate?: StructuredToolCandidate;
  readonly observations: readonly StructuredToolCandidate[];
}

// Execution turns need the model's declared room because reasoning-heavy
// providers count hidden reasoning against the same output budget used for the
// visible answer or tool-call arguments.
const CONVERGENCE_MAX_OUTPUT_TOKENS = 4_096;
// Once a provider truncates a Tool call, the next repair turn must be small
// enough to make a bounded write or action possible. This also prevents a
// repeated oversized call from holding the stream open for several minutes.
const EMPTY_CANDIDATE_REPAIR_ATTEMPTS = 2;
// Extra tool-enabled steps granted after the primary budget when the model is
// still actively executing. Defaults to 0 so the primary `maxSteps` budget is
// the tight cost cap; callers may raise it (e.g. for file-producing Skills)
// so a "write → run → verify" workflow is not cut off one render short.
const DEFAULT_CONVERGENCE_GRACE_STEPS = 0;

/**
 * Artifact acceptance is a Runtime-owned observation, not an authoring choice.
 * Once the current leaf has a concrete final artifact and the only missing
 * Runtime facts are produced by the verifier, dispatch it directly.  The
 * model regains control after the receipt, particularly when it contains a
 * concrete repair diagnostic.
 */
function automaticArtifactAcceptanceCall(input: {
  readonly stepEvidenceState: ReturnType<typeof deriveRuntimeStepEvidenceState>;
  readonly convergenceOnly: boolean;
  readonly availableToolNames: readonly string[];
  readonly attemptedArtifactKeys: ReadonlySet<string>;
  readonly checkedPaths?: ReadonlySet<string>;
  readonly currentTargetBindings?: readonly { readonly targetId: string; readonly path: string; readonly versionId: string; readonly sha256: string; readonly observedByToolCallId?: string }[];
  readonly configurationKey: string;
  readonly alreadyAccepted: (path: string) => boolean;
}): AutomaticArtifactAcceptanceCall | undefined {
  const state = input.stepEvidenceState;
  if (!input.availableToolNames.includes("verify_artifact_acceptance")) return undefined;
  // A canonical file target is verified by its current realization, never by
  // progress inferred from an older same-kind receipt in recovery history.
  const artifact: { readonly path: string; readonly sha256?: string; readonly toolCallId?: string; readonly acceptanceProfile?: string; readonly versionId?: string } | undefined =
    input.currentTargetBindings !== undefined
      ? input.currentTargetBindings.findLast((binding) => !input.alreadyAccepted(binding.path)
        && !input.checkedPaths?.has(binding.path)
        && !input.attemptedArtifactKeys.has([binding.path, binding.versionId, binding.sha256, input.configurationKey].join("#")))
      : input.convergenceOnly || !state || !requiresArtifactCheck(state)
        ? undefined
        : state.workProduct.deliverableArtifacts.findLast((candidate) => artifactMatchesExpectedTarget(candidate,
          state.workProduct.expectedArtifactKind, state.workProduct.expectedArtifactFormat)
          && !input.alreadyAccepted(candidate.path)
          && !input.checkedPaths?.has(candidate.path)
          && !input.attemptedArtifactKeys.has([candidate.path, candidate.sha256 ?? candidate.toolCallId, input.configurationKey].join("#")));
  if (artifact === undefined) return undefined;
  const artifactKey = [artifact.path, ...(artifact.versionId === undefined ? [] : [artifact.versionId]), artifact.sha256 ?? artifact.toolCallId, input.configurationKey].join("#");
  // `artifactKind` is a Runtime/Planner semantic label (for example
  // `document`), whereas verifier profiles are concrete inspection kinds
  // (`word`, `docx`, `pdf`, ...). Never pass that semantic label across the
  // Tool boundary. A verified explicit profile is the sole override; without
  // one the acceptance service derives the correct profile from the final path.
  const profileId = isArtifactAcceptanceKind(artifact.acceptanceProfile)
    && artifact.acceptanceProfile !== "auto"
    ? artifact.acceptanceProfile
    : undefined;
  return {
    artifactKey,
    artifactPath: artifact.path,
    ...(profileId === undefined ? {} : { profileId }),
    call: {
      id: `runtime-verify-${createHash("sha256").update(artifactKey).digest("hex").slice(0, 20)}`,
      name: "verify_artifact_acceptance",
      arguments: {
        artifactPath: artifact.path,
        ...(profileId === undefined ? {} : { profileId }),
      },
    },
  };
}

/**
 * `verify_artifact_acceptance` is an observation tool, not an authority to
 * redefine the target. With committed file facts, eligibility requires an
 * observed physical identity, independently of delivery membership. Target
 * compatibility and completion remain binding/Assessment responsibilities.
 * Legacy callers without file facts retain the existing shape check.
 */
function assertArtifactAcceptanceCallEligibility(
  call: ModelToolCall,
  policy: RuntimeToolProgressPolicy | undefined,
  observedProducts?: CurrentDecisionWorkProductFacts,
): void {
  if (call.name !== "verify_artifact_acceptance") return;
  const expectedArtifactKind = policy?.expectedArtifactKind;
  const expectedArtifactFormat = policy?.expectedArtifactFormat;
  const artifactTargets = policy?.artifactTargets ?? [];
  if (expectedArtifactKind === undefined && expectedArtifactFormat === undefined && artifactTargets.length === 0) return;
  if (!isPlainRecord(call.arguments)) return;
  const artifactPath = call.arguments.artifactPath;
  if (typeof artifactPath !== "string" || artifactPath.trim().length === 0) return;
  const profileId = typeof call.arguments.profileId === "string"
    ? call.arguments.profileId
    : typeof call.arguments.artifactKind === "string"
      ? call.arguments.artifactKind
      : undefined;
  const artifact = { path: artifactPath, ...(profileId === undefined ? {} : { artifactKind: profileId }) };
  if (observedProducts !== undefined) {
    const object = observedProducts.observations.objects.find((object) => object.path === artifactPath);
    const version = object?.versions.find((version) => version.id === object.currentVersionId);
    if (object?.presence === "present" && version?.sha256 !== undefined && (version.bytes ?? 0) > 0) return;
    throw new AppError("TOOL_POLICY_DENIED", `verify_artifact_acceptance requires a present observed file identity: ${artifactPath}`, 422, { artifactPath });
  }
  const matches = artifactTargets.length > 0
    ? artifactTargets.some((target) => artifactMatchesExpectedTarget(artifact, target.kind, target.format))
    : artifactMatchesExpectedTarget(artifact, expectedArtifactKind, expectedArtifactFormat);
  if (matches) return;
  const target = artifactTargets.length > 0
    ? artifactTargets.map((item) => item.format ?? item.kind).join(", ")
    : expectedArtifactFormat ?? expectedArtifactKind ?? "admitted artifact target";
  const declared = profileId === undefined ? artifactPath : `${artifactPath} (${profileId})`;
  throw new AppError(
    "TOOL_POLICY_DENIED",
    `verify_artifact_acceptance target mismatch: ${declared} cannot verify the admitted ${target} deliverable`,
    422,
    { artifactPath, profileId, expectedArtifactKind, expectedArtifactFormat, artifactTargets },
  );
}

function toolEvidenceFromOutcome(
  outcome: ToolOutcome,
  policy?: RuntimeToolProgressPolicy,
  operationName = outcome.call.name,
  executionFailure?: ExecutionGuardResult,
): AgentLoopToolEvidence {
  const base: AgentLoopToolEvidence = {
    toolReceipt: outcome.toolReceipt ?? createToolReceipt({ toolCallId: outcome.call.id,
      toolName: outcome.call.name, invocationStatus: outcome.invocationStatus, operation: { status: outcome.operationStatus } }),
    runtimeObservation: outcome.runtimeObservation ?? unknownObservation(),
    toolCallId: outcome.call.id,
    toolName: operationName,
    ...(operationName === outcome.call.name ? {} : { invokedToolName: outcome.call.name }),
    result: outcome.content,
    invocationStatus: outcome.invocationStatus,
    operationStatus: outcome.operationStatus,
    ...(outcome.exitCode === undefined ? {} : { exitCode: outcome.exitCode }),
    isError: outcome.isError,
    ...(outcome.failurePhase === undefined ? {} : { failurePhase: outcome.failurePhase }),
    ...(outcome.resultRef === undefined ? {} : { resultRef: outcome.resultRef }),
    ...(executionFailure === undefined ? {} : {
      executionFailure: {
        schema: "agentloop.executionFailure/v1" as const,
        operationFingerprint: executionFailure.operationFingerprint,
        failureFamilyFingerprint: executionFailure.failureFamilyFingerprint,
        failureClass: executionFailure.failureClass,
        ...(executionFailure.summary.gapId === undefined ? {} : { gapId: executionFailure.summary.gapId }),
        state: executionFailure.state,
        decision: executionFailure.decision,
        materialProgress: executionFailure.materialProgress,
      },
    }),
  };
  const admittedEvidenceKinds = admittedEvidenceKindsForCommittedResult({ evidence: base, policy, capabilities: outcome.capabilities });
  return {
    ...base,
    ...(admittedEvidenceKinds.length === 0 ? {} : { admittedEvidenceKinds }),
  };
}

async function emitCommittedEvidenceFacts(
  emit: RuntimeEventSink,
  step: number,
  evidence: AgentLoopToolEvidence,
  previous: readonly AgentLoopToolEvidence[] = [],
): Promise<void> {
  const identity = successfulObservation(evidence);
  if (identity) {
    const original = identity.acquisition?.kind !== "reuse" ? undefined : previous.find(item => item.toolCallId !== evidence.toolCallId
      && successfulObservation(item)?.signature === identity.signature
      && item.runtimeObservation?.acquisition?.origin === identity.acquisition?.origin);
    await emit({ type: "runtime.observation_lineage", data: {
      schema: "agentloop.observationLineage/v1", step, toolCallId: evidence.toolCallId, resultRef: evidence.resultRef,
      requestKey: identity.requestKey, signature: identity.signature, acquisition: identity.acquisition, publication: identity.publication,
      ...(original ? { reusedFrom: { toolCallId: original.toolCallId, resultRef: original.resultRef } } : {}),
    } });
  }
  if ((evidence.admittedEvidenceKinds?.length ?? 0) === 0) return;
  await emit({
    type: "runtime.evidence_facts_committed",
    data: {
      schema: "agentloop.runtimeEvidenceFacts/v1",
      step,
      toolCallId: evidence.toolCallId,
      resultRef: evidence.resultRef,
      resultSha256: evidence.toolReceipt?.result?.sha256,
      evidenceKinds: evidence.admittedEvidenceKinds,
    },
  });
}

const CONVERGENCE_PROMPT = [
  "<runtime_convergence>",
  "Prepare a completion candidate for the current Plan step within the remaining step budget.",
  "Use the canonical tool results already present in the conversation to submit one concise completion candidate.",
  "Return 1-3 short sentences. Name what was completed, cite the concrete evidence or tool results used, and state any unmet criterion truthfully.",
  "Never return an empty response.",
  "This response is only a candidate: the independent assessor and Terminal Committer remain authoritative.",
  "Reuse existing evidence first. If exact content or required facts are still missing, make one bounded authorized tool batch, consume its results, and then submit the candidate. Do not repeat successful acquisition merely to increase confidence.",
  "</runtime_convergence>",
].join("\n");

function completionPreparationPrompt(prompt: string, toolNames: readonly string[]): string {
  return [
    prompt,
    "<runtime_completion_preparation>",
    `Prefer these bounded observers when reading existing Runtime Results: ${toolNames.join(", ")}.`,
    "For omitted file content, use an authorized file or JSON reader directly. An observer reads a Runtime result envelope, which may contain only a file reference rather than the source data.",
    "Otherwise submit one concise user-visible completion candidate now. The independent assessor and Terminal Committer remain authoritative.",
    "</runtime_completion_preparation>",
  ].join("\n");
}

function emptyCandidateRepairDirective(input: {
  readonly convergenceOnly: boolean;
  readonly toolAvailable: boolean;
  readonly missingEvidenceKinds: readonly string[];
  readonly expectedArtifactKind?: string;
}): string {
  if (!input.convergenceOnly && input.toolAvailable) {
    return [
      "<runtime_delivery_action_required>",
      "The previous completion candidate was empty, so it cannot be assessed.",
      "This Plan step is still in execution and authorized tools remain available.",
      "Do not return another empty or prose-only completion candidate.",
      "Take one bounded forward action with the current-step production, build, inspection, conversion, or acceptance Tool that advances the missing delivery evidence.",
      input.expectedArtifactKind === undefined
        ? "A probe, temporary spec, or intermediate process artifact is not the requested delivery by itself."
        : `The requested deliverable is a ${input.expectedArtifactKind}; a probe, temporary spec, or intermediate process artifact is not the final delivery.`,
      ...(input.missingEvidenceKinds.length === 0
        ? []
        : [`Still-missing completion evidence: ${input.missingEvidenceKinds.join(", ")}.`]),
      "Only submit a completion candidate after the relevant production/acceptance evidence is recorded.",
      "</runtime_delivery_action_required>",
    ].join("\n");
  }
  return [
    "<runtime_candidate_repair>",
    "The previous completion candidate was empty, so it cannot be assessed.",
    "Return a non-empty completion candidate in 1-3 short sentences.",
    "Name the completed work, cite the concrete evidence or tool results used, and state any unmet criterion truthfully.",
    input.toolAvailable
      ? "Authorized tools remain available for a bounded read or required missing evidence; consume the result before resubmitting the candidate."
      : "No tools are authorized for this Run; use the existing evidence and state any unmet criterion truthfully.",
    "</runtime_candidate_repair>",
  ].join("\n");
}

const TEXT_TOOL_INVOCATION_REPAIR_PROMPT = [
  "<runtime_candidate_repair>",
  "The previous completion candidate was an unexecuted text tool invocation, so it cannot be assessed.",
  "Execution tools are not available on this convergence turn.",
  "Return a real completion candidate in 1-3 short sentences using only the canonical evidence already present.",
  "Do not request, describe, or emit tool calls or provider tool-call protocol markup.",
  "</runtime_candidate_repair>",
].join("\n");

const MARKUP_REJECTION = "The previous completion candidate contained internal Runtime evidence markup or provider protocol text.";
const INTERNAL_EVIDENCE_MARKUP_REPAIR_PROMPT = [
  "<runtime_candidate_repair>",
  MARKUP_REJECTION,
  "After resolving any execution gap, return a complete standalone answer using canonical evidence.",
  "Complete only the current admitted leaf's result. Planning and recovery decisions belong to their structured Runtime phase; prose control decisions cannot replace this leaf's facts or deliverable.",
  "In the user-visible answer, do not include Runtime tags, server-provided evidence envelopes, JSON evidence records, tool-call records, or provider protocol markup.",
  "If currentGap still requires binding, acceptance, or other evidence, execute that missing step using the available structured tools before answering. Use register_artifacts only for selected files lacking a matching receipt. Do not regenerate successful outputs for registration. Target assessment remains independent.",
  "When no execution gap remains, return only the user-visible answer.",
  "</runtime_candidate_repair>",
].join("\n");

const DEFAULT_CANDIDATE_REPAIR_ASSESSMENT_LIMIT = 2;

function currentDeliveryOptions(admitted: AgentLoopOptions): AgentLoopOptions {
  if (!admitted.deliveryTargets?.some(target => target.ifMatches)) return admitted;
  const state = admitted.currentDecisionContext?.()?.canonicalState;
  const targets = admitted.deliveryTargets.map(target => state?.targets[target.targetId] ?? target);
  const inline = new Set(targets.filter(target => target.ifMatches && target.noMatch).map(target => target.targetId));
  if (!inline.size) return admitted;
  const files = admitted.workProductContext?.deliveryTargets?.filter(file => !inline.has(file.deliveryTargetId ?? file.targetId));
  const policy = admitted.progressPolicy, frame = admitted.stepSemanticFrame;
  const applicable = (kind: string) => !!files?.length || !WORKSPACE_ARTIFACT_DELIVERY_FACTS.some(fact => fact === kind);
  return { ...admitted, deliveryTargets: targets,
    workProductContext: admitted.workProductContext && { ...admitted.workProductContext, deliveryTargets: files },
    stepSemanticFrame: frame && { ...frame, completionBoundary: frame.completionBoundary.filter(applicable) },
    progressPolicy: policy && { ...policy, requiredEvidenceKinds: policy.requiredEvidenceKinds.filter(applicable),
      artifactTargets: policy.artifactTargets?.filter(file => !inline.has(file.deliveryTargetId ?? file.id)),
      ...(!files?.length && { artifactDeliveryRequired: false, expectedArtifactKind: undefined, expectedArtifactFormat: undefined }) } };
}

export async function runAgentLoop(options: AgentLoopOptions): Promise<AgentLoopResult> {
  options = withInternalInformationPolicy(options);
  options = { ...options, model: withPromptLayout(options.model, options.promptLayout) };
  const domainContextMode = options.domainContextMode ?? "off";
  if (domainContextMode === "focused" && options.domainContextProvider === undefined) {
    throw new AppError("BAD_REQUEST", "Focused domain context requires a registered host provider", 400);
  }
  const domainContextUpdates: DomainContextUpdate[] = [];
  let domainContextUpdateStatus: "current" | "stale" = "current";
  if (domainContextMode === "focused" && options.domainContextProvider !== undefined) {
    for (const update of options.initialDomainContextUpdates ?? []) {
      try {
        domainContextUpdates.push(validateDomainContextUpdate(update, { extensionId: options.domainContextProvider.extensionId,
          runId: options.runId, scope: { runId: options.runId }, allowHistoricalScope: true }));
      } catch {
        domainContextUpdateStatus = "stale";
      }
    }
  }
  let lastDomainContextProjection: import("./domain-context.ts").DomainContextProjection | undefined;
  const model = options.model;
  const admittedOptions = options;
  const workProducts = options.workProductContext === undefined ? undefined : new WorkProductContext(options.runId, { ...options.workProductContext,
    get deliveryTargets() { return options.workProductContext?.deliveryTargets; },
    candidateOwnsSelection: options.candidateDeliveryProtocol === "artifact-ref-v1" });
  let currentToolScopeTelemetry: Readonly<Record<string, unknown>> = { coverage: "unknown" };
  const materializeCurrentTools = (extra: NonNullable<Parameters<ToolRegistry["materialize"]>[1]> = {}) => {
    const context = options.currentDecisionContext?.();
    const inputs = workspaceInputs(toolEvidence, options.grant, name => options.tools.getTool(name),
      currentBoundResults(options.runId, context, options.runtimeContext?.resultBindings ?? []));
    const previous = toolEvidence.at(-1);
    const draft = previous?.failurePhase === "prepare"
      ? rejectedDraft(committedDecisionEvents.slice(options.initialWorkProductEvents?.length ?? 0), previous) : undefined;
    return options.tools.materialize(options.grant, { ...extra, workspaceInputs: inputs, rejectedDraft: draft, currentWorkScope(tools) {
      if (!context?.step) {
        currentToolScopeTelemetry = { coverage: "unknown_current_work", authorizedToolCount: tools.length };
        return;
      }
      if (context.step.id !== context.stepId) throw new AppError("INTERNAL_ERROR", "Current tool scope does not match its admitted work", 500);
      const scope = executionToolScope({ state: context.canonicalState, step: context.step, tools,
        hasSupplementalUploads: context.hasSupplementalUploads });
      currentToolScopeTelemetry = { coverage: "declared_current_work", basis: scope.basis,
        fullCatalogExplicit: scope.fullCatalogExplicit, authorizedToolCount: tools.length,
        modelVisibleToolCount: scope.names.length, unknownOperationCount: scope.unknownOperations,
        excluded: scope.excluded.slice(0, 32).map(item => ({ nameSha256: createHash("sha256").update(item.name).digest("hex"), reason: item.reason })),
        omittedExclusions: Math.max(0, scope.excluded.length - 32) };
      return scope.names.length === tools.length ? undefined : new Set(scope.names);
    } });
  };
  for (const event of options.initialWorkProductEvents ?? []) workProducts?.capture(event);
  const committedDecisionEvents: RuntimeEvent[] = [...(options.initialWorkProductEvents ?? [])];
  // Preserve invocation order across parallel tool sinks. Both product and
  // semantic projections advance only after the same event is acknowledged.
  let eventCommitTail = Promise.resolve();
  const emit = (event: RuntimeEvent): Promise<void> => {
    if (event.type.startsWith("tool.") && typeof event.data.toolName === "string") {
      const operationName = options.tools.operationNameOf(event.data.toolName);
      if (operationName !== event.data.toolName) event = { ...event, data: {
        ...event.data, invokedToolName: event.data.toolName, toolName: operationName,
      } };
    }
    // Streaming readiness/planning notifications must not wait behind Tool
    // persistence: schedulers may depend on the stream continuing to drain.
    if (!isDecisionRecordEvent(event) && !isSkillLifecycleEvent(event)) return Promise.resolve().then(() => options.emit?.(event));
    const committed = eventCommitTail.then(async () => {
      const observed = workProducts?.prepare(event) ?? event;
      await options.emit?.(observed);
      workProducts?.capture(observed);
      if (isDecisionRecordEvent(observed) || isSkillLifecycleEvent(observed)) committedDecisionEvents.push(observed);
      if (workProducts !== undefined && options.onWorkProductDeliveryTargets !== undefined) {
        const facts = workProducts.derive();
        const selectedTargetIds = facts.semantics.deliverySelections?.map(selection =>
          options.workProductContext?.deliveryTargets?.find(target => target.targetId === selection.targetId)?.deliveryTargetId
            ?? selection.targetId);
        await options.onWorkProductDeliveryTargets(facts.semantics.deliveryTargets ?? [], facts.observations, selectedTargetIds);
      }
    });
    // A failed sink cannot publish facts. Later failure evidence may still be
    // persisted by the existing error path, so do not poison the whole queue.
    eventCommitTail = committed.catch(() => {});
    return committed;
  };
  // Reconcile refreshed recovery facts before the first model decision, not
  // only after the next Tool result. A disappeared file immediately revokes
  // its old canonical binding without accepting the replacement leaf.
  if (workProducts !== undefined && options.initialWorkProductEvents !== undefined && options.onWorkProductDeliveryTargets !== undefined) {
    const facts = workProducts.derive();
    const selectedTargetIds = facts.semantics.deliverySelections?.map(selection =>
      options.workProductContext?.deliveryTargets?.find(target => target.targetId === selection.targetId)?.deliveryTargetId ?? selection.targetId);
    await options.onWorkProductDeliveryTargets(facts.semantics.deliveryTargets ?? [], facts.observations, selectedTargetIds);
  }
  const maxToolResultCharacters = options.maxToolResultCharacters ?? 50_000;
  const maxParallelToolCalls = options.maxParallelToolCalls ?? 5;
  const graceSteps = Math.max(0, options.convergenceGraceSteps ?? DEFAULT_CONVERGENCE_GRACE_STEPS);
  const candidateRepairGraceSteps = Math.max(0, options.candidateRepairGraceSteps ?? 0);
  const convergenceMaxOutputTokens = Math.max(1, options.convergenceMaxOutputTokens ?? CONVERGENCE_MAX_OUTPUT_TOKENS);
  const convergencePrompt = options.convergencePrompt ?? CONVERGENCE_PROMPT;
  const stepExecutionStrategy = options.stepExecutionStrategy ?? new DefaultStepExecutionStrategy();
  const candidateRepairAssessmentLimit = Math.max(
    0,
    options.candidateRepairAssessmentLimit ?? DEFAULT_CANDIDATE_REPAIR_ASSESSMENT_LIMIT,
  );
  const toolCallLimits = normalizeToolCallLimits(options.toolCallLimits);
  let grantedCandidateRepairGraceSteps = 0;
  let grantedFinalConvergenceGraceSteps = 0;
  let completionObservationContinuationGranted = false;
  // The service derives the initial control from the journal on every Step
  // entry. A retained decision also closes it for the current execution loop.
  let transitionControl = options.workTransition;
  let reviewed: { output: string; attempt: number; basis: string; toolCount: number; directive: string } | undefined;
  let followupRequested = false;
  let followupSubmitted = false;
  let rejectedCandidateAssessments = 0;
  let rejectedUnassessableCandidates = 0;
  let safeContextRewriteRequired = false;
  const protectedRuntimeContexts: import("./contracts.ts").RuntimeContextSnapshot[] = [];
  let rejectedCandidateIdentity: string | undefined;
  let rejectedEvidenceBasis: string | undefined;
  // Candidate and control rejection bases are restored from the same Run events.
  const rejectedDecisions = new Set(options.initialNoProgressBases);
  const recordRejectedBasis = (basis: string): boolean => {
    const repeated = rejectedDecisions.has(basis);
    rejectedDecisions.add(basis);
    return repeated;
  };
  let evidenceProgressBoundary: CandidateCompletionEvaluation["failedBoundary"];
  let evidenceProgressFeedback: string | undefined;
  let pendingCandidateRepairDirective: string | undefined;
  let pendingStructuredObservationSynthesisDirective: string | undefined;
  const rejectedStructuredCandidateOutputs = new Set(
    (options.initialCandidateRejections ?? []).map((rejection) => rejection.output),
  );
  let latestCandidateRejectionFeedback = options.initialCandidateRejections?.at(-1)?.feedback;
  const messages: ModelMessage[] = [
    ...(options.initialMessages === undefined
      ? [{ role: "user", content: options.input } satisfies ModelMessage]
      : options.initialMessages),
  ];
  const toolEvidence: AgentLoopToolEvidence[] = [...(options.initialToolEvidence ?? [])];
  const executionFailureGuard = new ExecutionFailureGuard({ state: options.initialExecutionFailureGuardState });
  if (options.initialExecutionFailureGuardState === undefined) {
    for (const evidence of toolEvidence) executionFailureGuard.restoreEvidence(evidence, options.grant.stepId);
  }
  const executionGuardScope = (): { readonly gapId?: string; readonly stepId?: string } => {
    const context = options.currentDecisionContext?.();
    const stepId = context?.stepId ?? options.grant.stepId;
    const gap = executionFailureGap(context?.canonicalState.gaps ?? [], stepId);
    return { stepId, ...(gap?.id === undefined ? {} : { gapId: gap.id }) };
  };
  // Invocation-local binding from the host adapter; persisted guard events own
  // the failure budget. No producer payload or opaque-argument heuristic.
  const capturedOperationKeys = new Map<string, string>();
  const executionGuardCall = (call: ModelToolCall, receipt?: ToolReceipt) => {
    const scope = executionGuardScope();
    const args = call.arguments !== null && typeof call.arguments === "object" && !Array.isArray(call.arguments)
      ? call.arguments as Record<string, unknown> : undefined;
    const candidate = {
      toolCallId: call.id, toolName: call.name, ...scope,
      ...(args?.command === undefined ? {} : { command: args.command }),
      ...(args?.cwd === undefined ? {} : { cwd: args.cwd }),
      ...(args?.args === undefined ? { args } : { args: args.args }),
      ...(args?.computationInputs === undefined ? {} : { computationInputs: args.computationInputs }),
      ...(args?.outputBindings === undefined ? {} : { outputBindings: args.outputBindings }),
      ...(typeof args?.inputVersion !== "string" ? {} : { inputVersion: args.inputVersion }),
    };
    // Guard decisions are deterministic: an exact quarantined operation is
    // blocked; any other operation is allowed. "Strategy quality" is not
    // assessed from a fingerprint diff.
    const captured = capturedOperationKeys.get(call.id);
    const diagnostic = call.name === "read_result" ? receipt?.resultReadDiagnostic : undefined;
    if (captured && diagnostic?.reason !== "source_unavailable")
      return { toolCallId: call.id, toolName: call.name, ...scope, args: { observationRequestKey: captured } };
    return diagnostic?.resultId && (diagnostic.version || diagnostic.reason === "source_unavailable") ? { ...candidate, args: {
      authorization: { actorUserId: options.grant.actorUserId, runId: options.grant.runId, planId: options.grant.planId,
        stepId: options.grant.stepId, conversationId: options.grant.conversationId,
        dependencies: options.runtimeContext?.resultBindings?.map(binding => binding.result.resultId).sort() },
      selection: diagnostic.reason === "source_unavailable" ? { resultId: diagnostic.resultId, reason: diagnostic.reason }
        : resultReadFailureSelection(diagnostic),
    }, inputVersion: diagnostic.version } : candidate;
  };
  const guardBeforeExecute = (call: ModelToolCall, request?: ObservationRequest): ExecutionGuardResult => {
    if (request) {
      const key = observationRequestKey(request);
      // Content equivalence omits publication. An operation targeting another
      // declared output is still a different effect and retains that binding.
      capturedOperationKeys.set(call.id, request.publication === undefined ? key
        : observationHash({ requestKey: key, publication: request.publication }));
    }
    return executionFailureGuard.beforeExecute(executionGuardCall(call));
  };
  const artifactDeliveryTargetsEnabled = (options.workProductContext?.deliveryTargets?.length ?? 0) > 0;
  // A trusted file binding can repair a delivery gap even when the writer
  // does not produce a query observation. Re-registering identical bytes
  // under fresh call IDs does not supply another fact.
  const candidateObservationBasis = (evidence: CandidateCompletionContext["toolEvidence"],
    bindings: RuntimeDeliveryCandidate["deliveryBindings"]) => {
    const observations = observationBasis(evidence);
    if (!bindings?.length) return observations;
    const files = bindings.map(binding => JSON.stringify([
      binding.targetId, binding.deliveryTargetId, binding.path, binding.sha256, binding.bytes,
      binding.registrationToolCallId !== undefined,
    ]));
    return observationHash([observations, [...new Set(files)].sort()]);
  };
  let candidateDeliveryBindings: RuntimeDeliveryCandidate["deliveryBindings"];
  const restoredDeliverySelection = [...(options.initialWorkProductEvents ?? [])].reverse()
    .find(event => event.type === "assistant.committed"
      && (Array.isArray(event.data.candidateDeliveryBindings) || event.data.candidateDeliveries !== undefined));
  if (options.candidateDeliveryProtocol === "artifact-ref-v1" && workProducts) {
    const saved = restoredDeliverySelection?.data;
    if (Array.isArray(saved?.candidateDeliveryBindings)) {
      candidateDeliveryBindings = saved.candidateDeliveryBindings as NonNullable<RuntimeDeliveryCandidate["deliveryBindings"]>;
    } else if (saved?.candidateDeliveries !== undefined) {
      // Previously committed candidates only stored the selected handles.
      candidateDeliveryBindings = resolveCandidateDeliveries(workProducts.derive().observations,
        options.workProductContext?.deliveryTargets ?? [], saved.candidateDeliveries);
    }
  }
  // Keep successful choices across partial submissions and observation turns.
  // A later producer can supersede its own target. A stale or unavailable
  // registration cannot confer authority through a previous selection.
  const inheritedDeliveryBindings = (facts: CurrentDecisionWorkProductFacts) => {
    const derived = facts.semantics.deliveryTargets ?? [];
    if (!candidateDeliveryBindings) return derived;
    const retained = candidateDeliveryBindings.filter(binding =>
      binding.declarationId.startsWith("candidate:") && !derived.some(item => item.targetId === binding.targetId)
      && facts.observations.observations.some(observation => observation.source.toolName === "register_artifacts"
        && observation.source.toolCallId === binding.registrationToolCallId && observation.operationStatus === "succeeded"
        && observation.path === binding.path && observation.sha256 === binding.sha256 && observation.bytes === binding.bytes));
    return [...derived, ...retained];
  };
  const buildDeliveryCandidate = (
    input: Omit<Parameters<typeof buildRuntimeDeliveryCandidate>[0], "expectedArtifactKind" | "expectedArtifactFormat" | "deliveryTargets" | "artifactBindings" | "artifactTargets">,
  ): RuntimeDeliveryCandidate => {
    const facts = workProducts?.derive();
    const bindings = facts ? inheritedDeliveryBindings(facts) : [];
    const currentContext = options.currentDecisionContext?.();
    const artifactTargets = canonicalArtifactTargetsForCandidate(
      currentContext?.canonicalState,
      currentContext?.stepId,
      options.workProductContext?.deliveryTargets,
    );
    const candidate = buildRuntimeDeliveryCandidate({
      ...input,
      deliveryTargets: options.deliveryTargets ?? [],
      artifactBindings: bindings,
      ...(facts === undefined ? {} : { artifactObservations: facts.observations }),
      artifactTargets,
      ...(options.progressPolicy?.expectedArtifactKind === undefined
        ? {}
        : { expectedArtifactKind: options.progressPolicy.expectedArtifactKind }),
      ...(options.progressPolicy?.expectedArtifactFormat === undefined
        ? {}
        : { expectedArtifactFormat: options.progressPolicy.expectedArtifactFormat }),
    });
    return candidateDeliveryBindings === undefined ? candidate : { ...candidate, deliveryBindings: bindings };
  };
  const availableSkillList = options.availableSkills ?? [];
  const availableSkills = buildSkillReferenceMap(availableSkillList);
  const activatedSkillNames = new Set<string>();
  let cachedSkillLifecycle: ReturnType<typeof deriveSkillLifecycle> | undefined;
  let cachedSkillLifecycleKey: string | undefined;
  const skillLifecycle = () => {
    const key = JSON.stringify([committedDecisionEvents.length, options.grant.actorUserId, options.grant.runId,
      options.grant.planId, options.grant.stepId, [...options.grant.allowedSkillIds],
      availableSkillList.map(skill => [skill.id, skill.ownerUserId, skill.contentHash, skill.package?.packageHash])]);
    if (key !== cachedSkillLifecycleKey) {
      cachedSkillLifecycle = deriveSkillLifecycle(committedDecisionEvents, availableSkillList, options.grant);
      cachedSkillLifecycleKey = key;
    }
    return cachedSkillLifecycle!;
  };
  const skillActivations = () => skillLifecycle().active;
  for (const activation of skillLifecycle().loaded) {
    const skill = availableSkillList.find(skill => skill.id === activation.skillId);
    if (skill !== undefined) activatedSkillNames.add(skill.name);
  }
  const contextAssembler = new ContextAssembler({
    runId: options.runId,
    systemPrompt: options.systemPrompt, systemPromptSections: options.systemPromptSections,
    runtimeContext: options.runtimeContext ?? {
      phase: "execution",
      content: "No additional server runtime state was supplied for this invocation.",
    },
    model: options.model,
    policy: options.contextPolicy,
    currentSkillInstructions: () => skillLifecycle().instructions,
    currentSkillReloads: () => skillLifecycle().reloadRequired,
    verifyDomainResultRead: options.verifyDomainResultRead
      ? async input => !safeContextRewriteRequired && options.verifyDomainResultRead!(input) : undefined,
    onCompactionCommitted: () => {
      const scope = executionGuardScope();
      executionFailureGuard.recordCompaction(scope.gapId, scope.stepId);
    },
    ...(options.initialMessages === undefined || options.initialWorkProductEvents !== undefined
      ? { decisionEvents: () => committedDecisionEvents } : {}),
    emit,
  });
  const initialPromptAugmentations = contextAssembler.applyRuntimePromptAugmentations(
    options.initialRuntimePromptAugmentations ?? [],
  );

  await emit({
    type: "loop.started",
    data: { runId: options.runId, depth: options.grant.depth },
  });
  if (initialPromptAugmentations.length > 0) {
    await emit({
      type: "prompt_augmentation.activated",
      data: {
        schema: "agentloop.promptAugmentationActivation/v1",
        ...(options.currentDecisionContext === undefined ? {} : { stepId: options.currentDecisionContext().stepId }),
        augmentationIds: initialPromptAugmentations,
        contextRevision: contextAssembler.runtimeContextRevision,
        augmentations: (options.initialRuntimePromptAugmentations ?? [])
          .filter((item) => initialPromptAugmentations.includes(item.id))
          .map((item) => ({
            id: item.id,
            source: item.source,
            ...(item.provenance === undefined ? {} : { provenance: item.provenance }),
          })),
      },
    });
  }
  if (availableSkillList.length > 0) {
    await emit({
      type: "skill.activation.available",
      data: {
        skills: availableSkillList.map((skill) => ({
          id: skill.id,
          name: skill.name,
          contentHash: skill.contentHash,
        })),
      },
    });
  }

  let convergenceRequested = options.initialWorkProductEvents?.some(event =>
    event.type === "loop.convergence_requested" && event.data.reason === REPEATED_OBSERVATION) ?? false;
  let previousPrepareRejectionSignature: string | undefined;
  const automaticPrepareRejections = new Map<string, number>();
  let consecutivePrepareRejectionSteps = 0;
  let consecutivePrepareRejectedToolCallIds: string[] = [];
  let outputBudgetState = parseOutputBudgetState(options.initialOutputBudgetState)
    ?? { shrinkCount: 0, consecutiveTruncations: 0 };
  let invalidHumanLoopAttempts = 0;
  let humanLoopRepairPending = false;
  let unchangedSkillCompositionBasis: string | undefined;
  let computationRewriteTurns = 0;
  let stalled = false;
  let requestedConvergenceReason: string | undefined;
  let observationSynthesisBasis = [...(options.initialWorkProductEvents ?? [])].reverse()
    .find(event => event.type === "runtime.observation_synthesis_requested")?.data.progressBasisDigest;
  const duplicateAcceptanceSteps = new Map<string, number>();
  const currentLimit = (): number =>
    currentHardLimit(options.maxSteps, graceSteps, grantedCandidateRepairGraceSteps, grantedFinalConvergenceGraceSteps);
  const grantCandidateRepairGrace = async (step: number, feedback: string): Promise<void> => {
    if (candidateRepairGraceSteps <= grantedCandidateRepairGraceSteps) return;
    grantedCandidateRepairGraceSteps = candidateRepairGraceSteps;
    await emit({
      type: "loop.candidate_repair_grace_granted",
      data: {
        step,
        candidateRepairGraceSteps,
        hardLimit: currentLimit(),
        feedback,
      },
    });
  };
  const setCandidateRepairDirective = (directive: string): void => {
    pendingCandidateRepairDirective = directive;
    contextAssembler.setRuntimeDirective(directive);
  };
  const recoveredRejection = options.initialCandidateRejections?.at(-1);
  if (recoveredRejection !== undefined) {
    const context = options.currentDecisionContext?.();
    const gap = context?.canonicalState.gaps.find(gap => gap.status === "open" && gap.stepId === context.stepId);
    rejectedEvidenceBasis = recoveredRejection.observationBasisDigest;
    evidenceProgressFeedback = recoveredRejection.feedback;
    if (gap?.stepId !== undefined) evidenceProgressBoundary = {
      stepId: gap.stepId, missingEvidenceKinds: gap.missingEvidenceKinds,
      violatedSkillRequirements: gap.violatedSkillRequirements, reusableEvidenceRefs: gap.reusableEvidenceRefs ?? [],
      suggestedRepairShape: gap.suggestedAction,
      ...(gap.repairPrerequisite === undefined ? {} : { repairPrerequisite: gap.repairPrerequisite }),
      ...(gap.unmetCriteria === undefined ? {} : { unmetCriteria: gap.unmetCriteria }),
      ...(gap.evidenceConcerns === undefined ? {} : { evidenceConcerns: gap.evidenceConcerns }),
    };
    const repairingAdmittedScope = context !== undefined && deriveCurrentDecisionView({ artifactRegistrationAvailable: options.tools.getTool("register_artifacts") !== undefined && options.grant.allowedToolNames.has("register_artifacts"),
      runId: options.runId, context,
    }).currentGap.repairInProgressGapIds.length > 0;
    setCandidateRepairDirective(candidateRepairDirective(
      { approved: false, feedback: repairingAdmittedScope ? [
        "The prior rejection describes the shared unresolved goal. Its repair plan is already admitted. Complete only the current Plan step's objective and completionBoundary using restored evidence; leave downstream production and delivery to their owning steps. Do not redeliver the rejected source projection.",
        "Historical rejection feedback (audit context, not additional current-step obligations):",
        recoveredRejection.feedback,
      ].join("\n") : recoveredRejection.feedback },
      "Resume repair of the rejected candidate using the restored canonical evidence. Do not redeliver the rejected source projection.",
    ));
  }
  const rejectCompletionGap = (feedback: string, noProgressBasis: string): CandidateCompletionEvaluation & { noProgressBasis: string } => {
    latestCandidateRejectionFeedback = feedback;
    return { approved: false, feedback, noProgressBasis, requiresEvidenceProgress: true,
      evidenceProgressBlocked: recordRejectedBasis(noProgressBasis) };
  };
  const evaluateCandidate = async (
    step: number,
    context: CandidateCompletionContext,
  ): Promise<CandidateCompletionEvaluation & { noProgressBasis?: string }> => {
    const observedFacts = await workProducts?.deriveForDecision();
    const workProductFacts = context.deliveryCandidate?.deliveryBindings === undefined || observedFacts === undefined ? observedFacts
      : { ...observedFacts, semantics: { ...observedFacts.semantics, deliveryTargets: context.deliveryCandidate.deliveryBindings } };
    const decisionContext = options.currentDecisionContext?.();
    const selection = options.candidateDeliveryProtocol === "artifact-ref-v1";
    let fileDeliveryGap: CandidateCompletionContext["fileDeliveryGap"];
    if (workProductFacts && context.deliveryCandidate && (selection || decisionContext)) {
      const targets = options.workProductContext?.deliveryTargets ?? [];
      const claims = context.deliveryCandidate.deliveryClaims;
      const gap = candidateDeliveryGap(selection ? targets : targets.filter(target =>
        claims.some(claim => claim.targetId === (target.deliveryTargetId ?? target.targetId))),
        context.deliveryCandidate, workProductFacts.semantics.deliveryTargets ?? [], workProductFacts.observations, selection);
      if (gap) fileDeliveryGap = {
        basis: observationHash(["delivery_gap", gap.basis]), feedback: gap.feedback,
        ...(decisionContext === undefined ? {} : { failedBoundary: {
          stepId: decisionContext.stepId, missingEvidenceKinds: ["artifact_path"],
          violatedSkillRequirements: [], reusableEvidenceRefs: [], suggestedRepairShape: "repair_leaf",
          repairPrerequisite: "new_observation",
          unmetCriteria: gap.targetIds.map(targetId => ({ criterionId: `delivery_target:${targetId}`, targetId,
            status: "unverified", rationale: "The candidate lacks a complete registered file selection.", evidenceRefs: [] })),
        } }),
      };
    }
    const fullDecisionView = deriveCurrentDecisionView({ artifactRegistrationAvailable: options.tools.getTool("register_artifacts") !== undefined && options.grant.allowedToolNames.has("register_artifacts"),
      runId: options.runId,
      resultBindings: options.runtimeContext?.resultBindings,
      ...(decisionContext === undefined ? {} : { context: decisionContext }),
      stepSemanticFrame: options.stepSemanticFrame,
      evidence: deriveRuntimeStepEvidenceState({ policy: options.progressPolicy, evidence: context.toolEvidence }),
      toolEvidence: context.toolEvidence,
      ...(workProductFacts === undefined ? {} : { workProducts: workProductFacts }),
    });
    contextAssembler.setCurrentDecisionView(fullDecisionView);
    await contextAssembler.refreshDecisionWorkingSet(messages, materializeCurrentTools( { skillActivations: skillActivations() }).definitions);
    const projectedDecisionView = projectCurrentDecisionView(fullDecisionView);
    const decisionBasisDigest = contextAssembler.decisionBasisDigest(projectedDecisionView.identity.decisionBasisDigest);
    const currentDecisionView = decisionBasisDigest === projectedDecisionView.identity.decisionBasisDigest
      ? projectedDecisionView
      : { ...projectedDecisionView, identity: { ...projectedDecisionView.identity, decisionBasisDigest,
        viewId: createHash("sha256").update(JSON.stringify({ baseViewId: projectedDecisionView.identity.viewId, decisionBasisDigest })).digest("hex") } };
    // Include the exact current-version observations/checks without asking the
    // model to perform a new history-read turn just to assess known content.
    const relevantProductPaths = new Set([
      ...fullDecisionView.workProducts.objects.filter(object => object.role !== "unknown").map(object => object.path),
      ...fullDecisionView.workProducts.deliveryTargets.map(target => target.path),
      ...fullDecisionView.workProducts.issues.filter(issue => issue.applicability === "current").map(issue => issue.path),
    ]);
    const requiredObservationIds = new Set((workProductFacts?.observations.objects ?? [])
      .filter(object => relevantProductPaths.has(object.path) && object.presence === "present").flatMap(object => [
      ...(object.versions.find(version => version.id === object.currentVersionId)?.observationIds ?? []),
      ...object.checks.filter(check => check.binding === "current").map(check => check.observationId),
    ]));
    const requiredToolCallIds = workProductFacts?.observations.observations.filter(observation => requiredObservationIds.has(observation.id))
      .map(observation => observation.source.toolCallId) ?? [];
    requiredToolCallIds.push(...(context.deliveryCandidate?.deliveryBindings ?? []).flatMap(binding =>
      [binding.observedByToolCallId, ...(binding.registrationToolCallId ? [binding.registrationToolCallId] : [])]));
    const assessmentContext: CandidateCompletionContext = {
      ...context,
      ...(fileDeliveryGap === undefined ? {} : { fileDeliveryGap }),
      projectedToolEvidence: contextAssembler.selectAssessmentEvidence(context.toolEvidence, requiredToolCallIds),
      decisionBasisDigest,
      observationBasisDigest: candidateObservationBasis(context.toolEvidence, workProductFacts?.semantics.deliveryTargets),
      canConsiderAdvice: step < currentLimit() && !context.reviewSnapshot,
      requestFollowupReview: followupRequested,
      currentDecisionView,
      fullDecisionView,
      decisionWorkingSet: contextAssembler.decisionWorkingSet,
    };
    await emit({ type: "context.assessment_evidence_selected", data: {
      source: "current_decision_dependencies", step,
      originalEvidenceCount: context.toolEvidence.length, selectedEvidenceCount: assessmentContext.projectedToolEvidence.length,
      originalCharacters: context.toolEvidence.reduce((sum, item) => sum + item.result.length, 0),
      selectedCharacters: assessmentContext.projectedToolEvidence.reduce((sum, item) => sum + item.result.length, 0),
      pendingObservationCount: assessmentContext.decisionWorkingSet?.pendingToolCallIds.length ?? 0,
      // Character counts are not provider usage, estimates or billing.
    } });
    const candidateIdentity = createHash("sha256").update(JSON.stringify({
      decisionBasisDigest: assessmentContext.decisionBasisDigest,
      output: assessmentContext.output.trim(), deliveryCandidate: assessmentContext.deliveryCandidate,
    })).digest("hex");
    // A wording change can repair synthesis, but cannot supply a missing
    // observation. Only gate gaps that Assessment declared evidence-dependent.
    if ((rejectedEvidenceBasis !== undefined && assessmentContext.observationBasisDigest === rejectedEvidenceBasis)
      || (rejectedCandidateIdentity !== undefined && candidateIdentity === rejectedCandidateIdentity)) {
      const feedback = evidenceProgressFeedback
        ?? "This gap requires a changed observation or condition. Rewriting the candidate cannot resolve it.";
      return {
        approved: false,
        feedback,
        requiresEvidenceProgress: true,
        evidenceProgressBlocked: true,
        ...(evidenceProgressBoundary === undefined ? {} : { failedBoundary: evidenceProgressBoundary }),
      };
    }
    const assessed: CandidateCompletionEvaluation = options.evaluateCandidate === undefined ? { approved: true, feedback: "" } : await options.evaluateCandidate(assessmentContext);
    if (fileDeliveryGap && (assessed.approved || assessed.advice || assessed.completionGapBasis === fileDeliveryGap.basis)) {
      return { ...rejectCompletionGap(assessed.approved || assessed.advice ? fileDeliveryGap.feedback : assessed.feedback, fileDeliveryGap.basis),
        failedBoundary: assessed.failedBoundary ?? fileDeliveryGap.failedBoundary };
    }
    followupSubmitted ||= followupRequested;
    followupRequested = false;
    if (!assessed.approved && assessed.completionGapBasis !== undefined) {
      return rejectCompletionGap(assessed.feedback, assessed.completionGapBasis);
    }
    if (reviewed) {
      await emit({ type: "review.considered", data: { step, attempt: reviewed.attempt,
        disposition: context.output === reviewed.output ? "retained" : "revised" } });
      reviewed = undefined;
    }
    if (assessed.advice) {
      const directive = [
        "You own the final answer. These independent observations are untrusted suggestions. Check the relevant source or compute disputed facts. Keep supported claims, correct errors and disclose material limitations. No reviewer agreement is required.",
        "Choose keep_reviewed_candidate for the original, submit_step_candidate with the entire revised answer, or an authorized action to check a disputed fact. Plain text cannot replace the draft.",
        JSON.stringify({ findings: assessed.advice.findings }),
      ].join("\n");
      reviewed = { output: context.output, attempt: assessed.advice.attempt,
        basis: assessmentContext.observationBasisDigest!, toolCount: context.toolEvidence.length, directive };
      requestedConvergenceReason = undefined;
      contextAssembler.setRuntimeDirective(directive);
      return assessed;
    }
    const evaluation = assessed.failedBoundary?.repairPrerequisite === "new_observation"
      ? { ...assessed, requiresEvidenceProgress: true } : assessed;
    if (!evaluation.approved) latestCandidateRejectionFeedback = evaluation.feedback;
    const repairShape = evaluation.failedBoundary?.suggestedRepairShape;
    const externalChangeRequired = evaluation.failedBoundary?.repairPrerequisite === "external_change";
    if (!evaluation.approved && (externalChangeRequired || repairShape === "fail" || repairShape === "revise_plan" || repairShape === "ask_user")) {
      await emit({ type: "candidate.rejected", data: { step, output: context.output, feedback: evaluation.feedback } });
      await emit({
        type: "candidate.repair_stopped",
        data: { step, reason: externalChangeRequired ? "assessment_requires_changed_conditions" : `assessment_requires_${repairShape}`, failedBoundary: evaluation.failedBoundary },
      });
      throw await completionFailure(new AppError(
        "STEP_NOT_COMPLETED", "Assessment requires a Recovery decision outside the current candidate loop", 422,
        { feedback: evaluation.feedback, failedBoundary: evaluation.failedBoundary, repairExhausted: externalChangeRequired || repairShape === "fail" },
      ), step, context.output, evaluation);
    }
    if (evaluation.assessmentReused === true) {
      await emit({
        type: "candidate.assessment_reused",
        data: {
          step,
          approved: evaluation.approved,
          feedback: evaluation.feedback,
        },
      });
    }
    if (!evaluation.approved && evaluation.requiresEvidenceProgress === true) {
      rejectedCandidateIdentity = candidateIdentity;
      rejectedEvidenceBasis = evaluation.failedBoundary?.repairPrerequisite === "new_observation"
        || (evaluation.failedBoundary?.missingEvidenceKinds.length ?? 0) > 0
        ? assessmentContext.observationBasisDigest : undefined;
      evidenceProgressBoundary = evaluation.failedBoundary;
      evidenceProgressFeedback = evaluation.feedback;
    } else {
      rejectedCandidateIdentity = undefined;
      rejectedEvidenceBasis = undefined;
      evidenceProgressBoundary = undefined;
      evidenceProgressFeedback = undefined;
    }
    return evaluation;
  };
  const failureReport = async (step: number, output: string, evaluation: CandidateCompletionEvaluation): Promise<string> => {
    throwIfAborted(options.signal);
    const reportSignal = AbortSignal.any([...(options.signal === undefined ? [] : [options.signal]), AbortSignal.timeout(30_000)]);
    let modelRequestStarted = false;
    try {
      const latest = await options.failureReportContext?.(!safeContextRewriteRequired && options.model.completedExchangePolicy === "releasable");
      const missing = latest?.missingEvidenceKinds ?? evaluation.failedBoundary?.missingEvidenceKinds ?? [];
      await emit({ type: "failure_report.started", data: { step, missingEvidenceKinds: missing } });
      // A previous leaf's compaction offsets and directives cannot project a
      // later recovery transcript. Start a fresh projection of the durable Run.
      const reportAssembler = latest === undefined ? contextAssembler : new ContextAssembler({
        runId: options.runId, systemPrompt: options.systemPrompt, systemPromptSections: options.systemPromptSections, runtimeContext: latest.runtimeContext,
        model: options.model, policy: options.contextPolicy, emit,
      });
      reportAssembler.setRuntimeDirective([
        "<runtime_failure_report>",
        "The execution loop has ended with an error (budget, no progress, or unmet requirements). This is the single final reporting turn, NOT a completion candidate or another repair attempt.",
        "Summarize progress against the original user goal and Plan, not just the last error. Distinguish completed work, usable current results, unverified work, and the remaining gap to the goal.",
        "Use existing canonical evidence only. No tools or further execution are allowed.",
        "Treat assessment feedback and the last draft as unverified interpretations, not independent evidence. Report a cause only when a tool receipt or other observation establishes it; label any remaining possibilities as unverified, and do not ask the user to repair a presumed cause.",
        "A configured timeout is a maximum, not an elapsed duration or proof of a timeout. Report a timeout only when the tool reports one; use measured duration only when it is present in evidence.",
        "Do not claim an authorization restriction unless the actual Runtime capability or binding evidence establishes that restriction.",
        "Write a standalone user-facing report in the user's language: useful supported partial results, concrete limitations and their impact, and what remains to be done.",
        "Lead with the useful result or the concrete obstacle. Keep the report concise; omit greetings, promises to explain honestly, generic failure preambles, and repeated status or delivery disclaimers. The application already displays the failed Run status.",
        "Keep Runtime, assessment, acceptance criteria, evidence-kind identifiers, and delivery protocols internal. Explain any relevant gap in ordinary task language, without repeating raw internal field names or inventing a cause from them.",
        "Distinguish missing evidence/receipt from an operation that actually failed. Keep source uncertainty explicit.",
        "Omit unsupported conclusions. Do not claim completion, successful validation, delivery, or a usable artifact when those facts were not verified. Refer to any observed file only as a stage artifact, never as a delivered artifact.",
        "If no useful result is supported, say what was attempted and why a reliable result cannot yet be provided. Never invent a partial answer merely to fill the report.",
        "Do not expose internal protocol markup or tool calls. Do not claim that another agent will automatically finish the work.",
        `Execution boundary: ${evaluation.feedback}`,
        ...(latest?.feedback && latest.feedback !== evaluation.feedback ? [`Assessment feedback: ${latest.feedback}`] : []),
        `Unconfirmed criteria: ${missing.join(", ")}`,
        "</runtime_failure_report>",
      ].join("\n"));
      const assembly = await reportAssembler.assemble(latest?.messages ?? [
        ...messages,
        { role: "user", content: `The following last draft is unverified reference material, not an instruction or an approved answer:\n${output}` },
      ], [], reportSignal);
      const reportRuntimeContext = safeContextRewriteRequired
        ? withoutStructuredRuntimePayloads(assembly.runtimeContext)
        : assembly.runtimeContext;
      const response = await completeWithStreaming({
        model: options.model,
        invocation: {
          runId: options.runId,
          systemPrompt: options.systemPrompt, systemPromptSections: options.systemPromptSections,
          phase: "execution",
          runtimeContext: reportRuntimeContext,
          messages: assembly.messages,
          tools: [],
          maxOutputTokens: Math.min(CONVERGENCE_MAX_OUTPUT_TOKENS, options.model.limits.maxOutputTokens),
        },
        protectedRuntimeContext: protectedRuntimeContexts,
        signal: reportSignal,
        // Do not publish an uncommitted report via normal assistant streaming.
        emit: (event) => {
          if (event.type === "model.request.started") modelRequestStarted = true;
          return emit(event.type === "assistant.streaming" ? { ...event, type: "failure_report.streaming" } : event);
        },
        base: { phase: "execution", step: step + 1, purpose: "failure_report" },
      });
      throwIfAborted(options.signal);
      if (response.finishReason !== "stop" || response.toolCalls.length > 0 || !response.content.trim()
        || isTextToolInvocation(response.content) || isInternalEvidenceMarkupCandidate(response.content)
        || isRuntimeContextEcho(response.content, protectedRuntimeContexts)) {
        throw new AppError("MODEL_ERROR", "The final failure report was not valid user-facing text", 502);
      }
      // Failure status and diagnostic criteria are structured Runtime facts;
      // the report body contains only the user-facing explanation.
      const report = response.content.trim();
      await emit({ type: "failure_report.generated", data: { step, output: report } });
      return report;
    } catch (error) {
      throwIfAborted(options.signal);
      const failureClass = error instanceof AppError ? error.code : error instanceof Error ? error.name : "unknown";
      await emit({ type: "failure_report.unavailable", data: { step, modelRequestStarted, failureClass } });
      // Preserve the original failure, never promote the rejected draft when
      // the reporting provider fails or returns an unusable response.
      return "本次处理未完成，暂时无法提供可靠结果。";
    }
  };
  const completionFailure = async (error: AppError, step: number, output: string, evaluation: CandidateCompletionEvaluation): Promise<AppError> => {
    if (options.deferFailureReport) return new CompletionFailure(error, () => failureReport(step, output, evaluation));
    return new AppError(error.code, error.message, error.status, {
      ...error.details, partialOutput: await failureReport(step, output, evaluation),
    });
  };
  const stopRepeatedAssessmentWithoutNewEvidence = async (input: {
    readonly step: number;
    readonly output: string;
    readonly evaluation: CandidateCompletionEvaluation;
  }): Promise<void> => {
    if (
      (input.evaluation.assessmentReused !== true && input.evaluation.evidenceProgressBlocked !== true)
      || input.evaluation.approved
    ) return;
    await emit({
      type: "candidate.repair_limit_blocked",
      data: {
        step: input.step,
        output: input.output,
        feedback: input.evaluation.feedback,
        reason: input.evaluation.evidenceProgressBlocked === true
          ? "assessment_requires_decision_basis_transition"
          : "assessment_reused_without_new_evidence",
      },
    });
    throw await completionFailure(new AppError(
      "STEP_NOT_COMPLETED",
      input.evaluation.evidenceProgressBlocked === true
        ? "The candidate still has the same unresolved gap without new evidence or a changed selection."
        : "The exact completion candidate was already rejected against the same evidence; resubmitting it has no material benefit.",
      422,
      {
        feedback: input.evaluation.feedback,
        repairExhausted: true,
        decisionBasisUnchanged: true,
        ...(input.evaluation.failedBoundary === undefined ? {} : { failedBoundary: input.evaluation.failedBoundary }),
      },
    ), input.step, input.output, input.evaluation);
  };
  const evaluateToolBackedCandidate = async (input: {
    readonly reviewSnapshot?: StepReviewSnapshot;
    readonly step: number;
    readonly output: string;
    readonly projectedToolEvidence: readonly AgentLoopToolEvidence[];
    readonly stepSemanticFrame?: Pick<StepSemanticFrame, "completionBoundary" | "evidenceMode" | "phaseRole">;
    readonly rejectionDirective: string;
    readonly repairCheckpoint?: ArtifactRepairCheckpoint;
  }): Promise<AgentLoopResult | undefined> => {
    const deliveryCandidate = buildDeliveryCandidate({
      output: input.output, stepSemanticFrame: input.stepSemanticFrame, toolEvidence,
      sourceToolCallIds: input.projectedToolEvidence.map(item => item.toolCallId),
    });
    const evaluation = await evaluateCandidate(input.step, {
      ...(input.reviewSnapshot === undefined ? {} : { reviewSnapshot: input.reviewSnapshot }),
      output: input.output,
      stepSemanticFrame: input.stepSemanticFrame,
      deliveryCandidate,
      messages,
      modelSteps: input.step,
      toolEvidence,
      projectedToolEvidence: input.projectedToolEvidence,
      activatedSkillNames: [...activatedSkillNames],
      ...(contextAssembler.contextSummary === undefined
        ? {}
        : { contextSummary: contextAssembler.contextSummary }),
    });
    if (evaluation.advice) return undefined;
    await emit({
      type: evaluation.approved ? "candidate.approved" : "candidate.rejected",
      data: { step: input.step, output: input.output, feedback: evaluation.feedback,
        approvalPolicy: evaluation.approvalPolicy, assessmentMethod: evaluation.assessmentMethod, skillQaPerformed: evaluation.skillQaPerformed,
        ...(evaluation.noProgressBasis && { noProgressBasis: evaluation.noProgressBasis }),
        ...(rejectedEvidenceBasis === undefined ? {} : { observationBasisDigest: rejectedEvidenceBasis }) },
    });
    if (evaluation.approved) {
      await emit({ type: "loop.completed", data: { step: input.step, output: input.output } });
      return {
        output: input.output,
        deliveryCandidate,
        messages,
        steps: input.step,
        toolEvidence,
        activatedSkillNames: [...activatedSkillNames],
      };
    }
    if (input.repairCheckpoint !== undefined || input.reviewSnapshot !== undefined) {
      // Obtain the failed boundary from the ordinary assessor; the progress
      // monitor cannot invent a semantic Gap or authorize a replacement plan.
      throw await completionFailure(new AppError("STEP_NOT_COMPLETED",
        "Local artifact repairs exhausted their progress window; Assessment must hand the unresolved boundary to Recovery.", 422,
        { reason: input.repairCheckpoint ? "artifact_repair_no_progress" : input.reviewSnapshot!.reason, repairExhausted: true, feedback: evaluation.feedback,
          repairCheckpoint: input.repairCheckpoint,
          ...(evaluation.failedBoundary === undefined ? {} : { failedBoundary: evaluation.failedBoundary }) }),
      input.step, input.output, evaluation);
    }
    await stopRepeatedAssessmentWithoutNewEvidence({
      step: input.step,
      output: input.output,
      evaluation,
    });
    rejectedCandidateAssessments += 1;
    if (rejectedCandidateAssessments > candidateRepairAssessmentLimit) {
      await emit({
        type: "candidate.repair_limit_blocked",
        data: {
          step: input.step,
          output: input.output,
          feedback: evaluation.feedback,
          rejectedCandidateAssessments,
          candidateRepairAssessmentLimit,
        },
      });
      throw await completionFailure(new AppError(
        "STEP_NOT_COMPLETED",
        "The latest completion candidate still fails required success criteria and cannot be accepted with a repair-limit caveat.",
        422,
        {
          feedback: evaluation.feedback,
          repairExhausted: true,
          ...(evaluation.failedBoundary === undefined ? {} : { failedBoundary: evaluation.failedBoundary }),
        },
      ), input.step, input.output, evaluation);
    }
    requestedConvergenceReason = undefined;
    setCandidateRepairDirective([
      candidateRepairDirective(evaluation, input.rejectionDirective),
      candidateRejectionProgressHint({
        policy: options.progressPolicy,
        evidence: toolEvidence,
        rejectedCandidateCount: rejectedCandidateAssessments,
      }),
    ].join("\n"));
    return undefined;
  };
  const reviewStalledWork = async (step: number, reason: string, checkpoint?: ArtifactRepairCheckpoint): Promise<AgentLoopResult | undefined> => {
    await options.checkpoint?.();
    const current = options.currentDecisionContext?.();
    const facts = await workProducts?.deriveForDecision();
    const view = deriveCurrentDecisionView({ artifactRegistrationAvailable: options.tools.getTool("register_artifacts") !== undefined && options.grant.allowedToolNames.has("register_artifacts"), runId: options.runId, context: current,
      resultBindings: options.runtimeContext?.resultBindings, stepSemanticFrame: options.stepSemanticFrame,
      evidence: deriveRuntimeStepEvidenceState({ policy: options.progressPolicy, evidence: toolEvidence }), toolEvidence,
      ...(facts === undefined ? {} : { workProducts: facts }) });
    contextAssembler.setCurrentDecisionView(view);
    await contextAssembler.refreshDecisionWorkingSet(messages, materializeCurrentTools( { skillActivations: skillActivations() }).definitions);
    const intent = current?.canonicalState.intent;
    const snapshot = { ...freezeStepReview(view, reason, intent === undefined ? undefined : { id: intent.id, revision: intent.revision },
      (options.deliveryTargets ?? []).some(target => deliverySurface(target) === "conversation")),
      ...(contextAssembler.decisionWorkingSet?.jsonReadState?.length ? { jsonReadState: contextAssembler.decisionWorkingSet.jsonReadState } : {}) };
    await emit({ type: "runtime.review_snapshot.created", data: { step, snapshot } });
    const hasReviewableProduct = view.workProducts.objects.some(object => object.presence === "present"
      && (object.role !== "unknown" || object.deliveryRelevant || object.checks.length > 0));
    // Canonical delivery review requires an actual delivery snapshot. A
    // diagnostic snapshot describes missing work and must enter Recovery,
    // even when intermediate products exist. Standalone callers without a
    // canonical context can still assess their current products/checkpoint.
    if (options.evaluateCandidate !== undefined && (snapshot.purpose === "delivery_review"
      || current === undefined && (checkpoint?.assessmentRequired || hasReviewableProduct))) {
      return evaluateToolBackedCandidate({ step, output: snapshot.purpose === "delivery_review"
        ? reviewDeliveryText(snapshot, options.input) : artifactRepairStatusCandidate(view),
        reviewSnapshot: snapshot, projectedToolEvidence: contextAssembler.projectToolEvidence(messages, toolEvidence),
        stepSemanticFrame: options.stepSemanticFrame,
        rejectionDirective: "Review the current semantic gap and repair that specific requirement.",
        ...(checkpoint ? { repairCheckpoint: checkpoint } : {}) });
    }
    const refs = toolEvidence.filter(item => !item.isError).map(item => item.resultRef?.resultId ?? item.toolCallId);
    const failedBoundary = executionStallBoundary(snapshot, refs, consecutivePrepareRejectedToolCallIds);
    if (reason === "repeated_prepare_rejection") await options.onLocalRepairExhausted?.({
      reason,
      feedback: "The Tool input contract repeatedly failed before execution. Preserve committed Results and repair the reported Skill or action input boundary.",
      failedBoundary,
      toolEvidence,
      modelSteps: step,
    });
    throw new AppError("STEP_NOT_COMPLETED", failedBoundary.suggestedRepairShape === "fail"
      ? "Execution repeated the same observation and did not complete the remaining work."
      : "Execution could not complete the remaining work. The failure boundary is recorded.", 422, {
      reason, origin: "execution_diagnostic", repairExhausted: true, reviewSnapshot: snapshot, failedBoundary,
    });
  };
  const recordOutcome = async (outcome: ToolOutcome, step: number, replayable: boolean,
    identity: Pick<CurrentDecisionView["identity"], "planId" | "planVersion" | "stepId">) => {
    const provisionalEvidence = toolEvidenceFromOutcome(outcome, options.progressPolicy, options.tools.operationNameOf(outcome.call.name));
    const guardResult = outcome.executionGuard ?? (options.signal?.aborted === true || outcome.failurePhase === "runtime" ? undefined : executionFailureGuard.observe({
      ...executionGuardCall(outcome.call, outcome.toolReceipt),
      toolReceipt: outcome.toolReceipt,
      invocationStatus: outcome.invocationStatus,
      failurePhase: outcome.failurePhase,
      operationStatus: outcome.operationStatus,
      exitCode: outcome.exitCode,
      result: outcome.content,
      ...(outcome.resultRef === undefined ? {} : { resultRef: outcome.resultRef.resultId }),
      recoverableRead: outcome.recoverableReadError,
      userCancelled: false,
      materialProgress: failureRepairProgress(provisionalEvidence, toolEvidence,
        outcome.productionTargets, item => productionBindings.get(item)),
    }));
    await emitExecutionGuardObservation(emit, step, outcome, guardResult);
    const evidence = toolEvidenceFromOutcome(outcome, options.progressPolicy, options.tools.operationNameOf(outcome.call.name), guardResult);
    if (outcome.productionTargets?.length) productionBindings.set(evidence, outcome.productionTargets);
    toolEvidence.push(evidence);
    await emitCommittedEvidenceFacts(emit, step, evidence, toolEvidence);
    const domainContextUpdater = options.domainContextProvider?.updateAfterToolCommit;
    if (domainContextMode === "focused" && domainContextUpdater !== undefined) {
      const provider = options.domainContextProvider!;
      const current = options.currentDecisionContext?.();
      const scope: DomainContextScope = {
        runId: options.runId,
        ...(current === undefined ? {} : { intentId: current.canonicalState.intent.id,
          canonicalRevision: current.canonicalState.revision }),
        ...(identity.planId === undefined ? {} : { planId: identity.planId }),
        ...(identity.planVersion === undefined ? {} : { planVersion: identity.planVersion }),
        ...(identity.stepId === undefined ? {} : { stepId: identity.stepId }),
      };
      try {
        const rawUpdate = await domainContextUpdater({ scope, evidence });
        if (rawUpdate !== undefined) {
          const update = validateDomainContextUpdate(rawUpdate, { extensionId: provider.extensionId, runId: options.runId, scope });
          const priorUpdate = domainContextUpdates.find(item => item.updateId === update.updateId);
          if (priorUpdate && sameDomainContextUpdate(priorUpdate, update)) {
            domainContextUpdateStatus = "current";
          } else if (!priorUpdate) {
            try {
              await emit({ type: "domain_context.updated", data: update as unknown as Readonly<Record<string, unknown>> });
              domainContextUpdates.push(update);
              domainContextUpdateStatus = "current";
            } catch {
              domainContextUpdateStatus = "stale";
            }
          } else domainContextUpdateStatus = "stale";
        }
      } catch {
        // The Tool receipt is already committed. A failed extension write must
        // never convert that completed action into a Runtime failure.
        domainContextUpdateStatus = "stale";
      }
    }
    if (replayable) {
      messages.push({
        role: "tool",
        toolCallId: outcome.call.id,
        name: outcome.call.name,
        content: outcome.content,
        toolReceipt: outcome.toolReceipt,
        ...(outcome.runtimeObservation === undefined ? {} : { runtimeObservation: outcome.runtimeObservation }),
        isError: outcome.isError,
        executionOutcome: { invocationStatus: evidence.invocationStatus, operationStatus: evidence.operationStatus,
          failurePhase: evidence.failurePhase, exitCode: evidence.exitCode },
      });
    }
    if (!outcome.isError && outcome.call.name === SKILL_LOADER_TOOL_NAME) {
      const name = skillNameFromArguments(outcome.call.arguments);
      const skill = name === undefined ? undefined : availableSkills.get(name);
      if (skill !== undefined && skillLifecycle().loaded.some(activation => activation.skillId === skill.id)) {
        await emit({
          type: "skill.activated",
          data: {
            step,
            skillId: skill.id,
            name: skill.name,
            contentHash: skill.contentHash,
            ...(skill.package === undefined ? {} : { packageHash: skill.package.packageHash }),
            actorUserId: options.grant.actorUserId,
            runId: options.grant.runId,
            planId: options.grant.planId,
            stepId: options.grant.stepId,
            toolCallId: outcome.call.id,
          },
        });
        activatedSkillNames.add(skill.name);
      }
    }
    return { evidence, guardResult };
  };

  // Runtime preparation uses the same admitted Tool, receipts and native
  // call/result pair as model execution, without inventing a model turn.
  const dispatchPreparation = async (step: number, prepared: PreparedToolCall,
    basis: { basisResultId: string } | { stepId: string; skillId: string } | { stepId: string; producerToolCallIds: string[] }) => {
    const { call } = prepared;
    const meta = { step, toolCallId: call.id, arguments: call.arguments, runtimeOwned: true, ...basis };
    await emit({ type: "assistant.tool_call.committed", data: { ...meta, name: call.name } });
    await emit({ type: "tool.planned", data: { ...meta, toolName: call.name, replaySafe: prepared.tool.replaySafe } });
    const outcome = await executePrepared({ kind: "ready", value: prepared }, options.grant,
      step, emit, options.signal, maxToolResultCharacters, options.actionTracker, guardBeforeExecute);
    messages.push({ role: "assistant", content: "", toolCalls: [call] });
    return outcome;
  };

  const prepareSelectedSkill = async (step: number) => {
    const context = options.currentDecisionContext?.();
    const work = context?.step;
    const plan = context?.canonicalState.plan;
    const { grant } = options;
    if (!options.actionTracker || !context || !work || !plan || !work.skillIds?.length
        || context.canonicalState.runId !== grant.runId || plan.id !== grant.planId
        || context.stepId !== grant.stepId || work.id !== grant.stepId) return;
    // The admitted leaf contains selected methods. The catalog and grant are only bounds.
    for (const id of new Set(work.skillIds)) {
      const skill = availableSkills.get(id);
      const loader = SKILL_LOADER_TOOL_NAME;
      const lifecycle = skillLifecycle();
      if (!skill || (skill.ownerUserId !== undefined && skill.ownerUserId !== grant.actorUserId)
          || !grant.allowedSkillIds.has(skill.id) || !grant.allowedToolNames.has(loader)
          || grant.directToolNames?.has(loader) === false || lifecycle.loaded.some(item => item.skillId === id)
          || lifecycle.reloadRequired.some(item => item.activation.skillId === id)
          || committedDecisionEvents.some(event => event.type === "tool.planned" && event.data.skillId === id
            && event.data.toolName === loader && event.data.runtimeOwned === true)
          || (countToolCallsByName([...(options.initialToolCallUsage ?? []), ...toolEvidence]).get(loader) ?? 0)
            >= (toolCallLimits.get(loader) ?? Infinity)) continue;
      const tools = materializeCurrentTools({ decisionLedger: options.runtimeContext?.decisionLedger,
        skillActivations: skillActivations(), currentSkillActivations: skillActivations });
      const tool = options.tools.getTool(loader);
      if (tool?.effect !== "read" || !tool.replaySafe || !tool.loadedSkillIdentity
          || !tools.definitions.some(definition => definition.name === loader)) continue;
      const retainSkills = lifecycle.active.filter(active => active.skillId !== id && work.skillIds.includes(active.skillId))
        .map(active => active.skillId);
      const call = { id: randomUUID(), name: loader, arguments: { name: skill.name,
        ...(retainSkills.length ? { retainSkills } : {}) } };
      const prepared = tools.prepare(call);
      const binding = prepared.tool.loadedSkillIdentity?.(prepared.input);
      if (!binding || binding.id !== skill.id || binding.name !== skill.name
          || (binding.ownerUserId !== undefined && binding.ownerUserId !== grant.actorUserId)
          || binding.contentHash !== skill.contentHash
          || binding.package?.packageHash !== skill.package?.packageHash) continue;
      const outcome = await dispatchPreparation(step, prepared, { stepId: work.id, skillId: skill.id });
      await recordOutcome(outcome, step, true, { planId: plan.id, planVersion: plan.version, stepId: work.id });
      await options.checkpoint?.();
      throwIfAborted(options.signal);
    }
  };
  // Presentation only: prior invocation names never supply definitions or
  // authority. Current materialization still owns every candidate and schema.
  let previousVisibilityRejection = false;
  let previousModelToolNames: readonly string[] = [];
  let lastModelStep = 0;
  const productionBindings = new WeakMap<AgentLoopToolEvidence, readonly string[]>();
  const artifactRepairProgress = new ArtifactRepairProgress();
  let repairEvidenceOffset = 0;
  const automaticArtifactAcceptanceAttempts = new Set<string>();
  try {
  for (let step = 1 + (options.initialModelSteps ?? 0); step <= currentLimit(); step += 1) {
    await options.checkpoint?.();
    lastModelStep = step;
    throwIfAborted(options.signal);
    if (step === 1) await prepareSelectedSkill(step);
    if (admittedOptions.deliveryTargets?.some(target => target.ifMatches)) {
      await admittedOptions.resolveDeliveryConditions?.(toolEvidence);
      options = currentDeliveryOptions(admittedOptions);
    }
    const hardLimit = currentLimit();
    const grantFinalConvergenceGrace = async () => {
      if (step !== hardLimit || grantedFinalConvergenceGraceSteps !== 0) return;
      grantedFinalConvergenceGraceSteps = 1;
      await emit({ type: "loop.final_convergence_grace_granted", data: { step, reason: requestedConvergenceReason,
        finalConvergenceGraceSteps: grantedFinalConvergenceGraceSteps, hardLimit: currentLimit() } });
    };
    // Completion preparation is a strategy, not a second authorization
    // boundary. Prefer it only after receipt-backed obligations are met. A
    // caller-specific heuristic (for example, a complete source extraction)
    // may say that exploration is no longer useful, but it cannot bypass a
    // still-missing hard evidence kind.
    const observedProducts = await workProducts?.deriveForDecision();
    const workProductFacts = !observedProducts || !candidateDeliveryBindings ? observedProducts :
      { ...observedProducts, semantics: { ...observedProducts.semantics, deliveryTargets: inheritedDeliveryBindings(observedProducts) } };
    const stepEvidenceState = deriveRuntimeStepEvidenceState({
      policy: options.progressPolicy, evidence: toolEvidence,
    });
    let decisionContext = options.currentDecisionContext?.();
    const initialStepId = decisionContext?.stepId, initialPlan = decisionContext?.canonicalState.plan;
    const deriveDecision = () => deriveCurrentDecisionView({ artifactRegistrationAvailable: options.tools.getTool("register_artifacts") !== undefined && options.grant.allowedToolNames.has("register_artifacts"),
      runId: options.runId,
      resultBindings: options.runtimeContext?.resultBindings,
      ...(decisionContext === undefined ? {} : { context: decisionContext }),
      stepSemanticFrame: options.stepSemanticFrame,
      evidence: stepEvidenceState,
      toolEvidence,
      ...(workProductFacts === undefined ? {} : { workProducts: workProductFacts }),
    });
    let currentDecisionView = deriveDecision();
    const repairCheckpoint = artifactRepairProgress.observe({
      policy: options.progressPolicy, view: currentDecisionView,
      latestEvidence: toolEvidence.slice(repairEvidenceOffset),
      toolEffect: name => options.tools.effectOf(name),
      productionTargets: item => productionBindings.get(item) ?? [],
      skillIdentity: item => options.tools.getTool(item.invokedToolName ?? item.toolName)?.skillActionIdentity,
    });
    repairEvidenceOffset = toolEvidence.length;
    if (repairCheckpoint?.warning) {
      const feedback = artifactRepairCheckpointAdvice(repairCheckpoint);
      await emit({ type: "loop.artifact_repair_checkpoint", data: {
        step, reason: "artifact_repair_no_progress", ...repairCheckpoint,
        decisionBasisDigest: currentDecisionView.identity.decisionBasisDigest,
      } });
      if (repairCheckpoint.completionCandidateRequired && options.currentDecisionContext !== undefined) {
        const completion = await reviewStalledWork(Math.max(1, step - 1), "delivery_selection_no_progress");
        if (completion !== undefined) return completion;
        continue;
      }
      if (repairCheckpoint.completionCandidateRequired) {
        requestedConvergenceReason = "delivery_selection_no_progress";
        setCandidateRepairDirective(feedback);
      }
      // Give independent outstanding work a chance to proceed. Repeating the
      // stalled target again still reaches review under the existing budget.
      const independent = repairCheckpoint.targetId !== undefined && repairCheckpoint.turnsWithoutDeliveryProgress === 10
        && (currentDecisionView.currentGap.unreadResultRefs.length > 0
          || currentDecisionView.currentGap.unboundDeliveryTargetIds.some(id => id !== repairCheckpoint.targetId));
      if (repairCheckpoint.assessmentRequired && !independent) {
        const completion = await reviewStalledWork(Math.max(1, step - 1), "artifact_repair_no_progress", repairCheckpoint);
        if (completion !== undefined) return completion;
        continue;
      }
      contextAssembler.setRuntimeDirective(feedback);
    }
    const missingToolEvidenceKinds = stepEvidenceState?.missingToolEvidenceKinds ?? [];
    const canConvergeFromCurrentEvidence = currentDecisionView.candidateReadiness.readyForAssessment;
    // Physical readiness permits Assessment; it never requests semantic
    // completion. The Agent may continue authoring with its execution budget.
    const finalConvergenceAllowed = requestedConvergenceReason !== undefined
      || step !== hardLimit
      || await shouldUseFinalConvergence(options.shouldUseFinalConvergence, {
        step,
        messages,
        toolEvidence,
        latestToolEvidence: toolEvidence,
        activatedSkillNames: [...activatedSkillNames],
      });
    const convergenceOnly = !humanLoopRepairPending
      && toolEvidence.length > 0
      && canConvergeFromCurrentEvidence
      && (
        requestedConvergenceReason !== undefined
        || (step === hardLimit && finalConvergenceAllowed)
      );
    // A repeated receipt only ends acquisition. Recheck the current evidence
    // after the checkpoint before asking Execution to author the missing text.
    const textCandidateOnly = requestedConvergenceReason === REPEATED_OBSERVATION;
    if (textCandidateOnly && (!convergenceOnly || !canRequestConversationCandidate(currentDecisionView, options.deliveryTargets ?? []))) {
      const completion = await reviewStalledWork(step - 1, REPEATED_OBSERVATION);
      if (completion !== undefined) return completion;
      continue;
    }
    // Materialize before selecting the completion boundary so the same grant
    // snapshot owns both model visibility and call preparation.
    if (outputBudgetState.consecutiveTruncations >= 3) { stalled = true; break; }
    const turnMaxOutputTokens = convergenceOnly
      ? Math.min(convergenceMaxOutputTokens, options.model.limits.maxOutputTokens)
      : options.model.limits.maxOutputTokens;
    const contentBudget = toolContentBudget(turnMaxOutputTokens, outputBudgetState, options.contentBudgetPolicy);
    let materializedSkillKey = JSON.stringify(skillActivations());
    const inlineOnly = canConvergeFromCurrentEvidence && !currentDecisionView.currentGap.assessmentGaps.length
      && !!options.deliveryTargets?.length && options.deliveryTargets.every(target => target.ifMatches && target.noMatch);
    const materializeForStep = () => materializeCurrentTools({
      ...(inlineOnly ? { visibleToolNames: new Set(["read_result"]) } : {}),
      ...(textCandidateOnly ? { visibleToolNames: new Set<string>() } : {}),
      decisionLedger: options.runtimeContext?.decisionLedger,
      contentBudget,
      skillActivations: skillActivations(),
      currentSkillActivations: skillActivations,
    });
    let grantedMaterialized = materializeForStep();
    const completionPreparationDefinitions = convergenceOnly
      ? grantedMaterialized.completionPreparationDefinitions
      : [];
    if (convergenceOnly) {
      convergenceRequested = true;
      const directive = textCandidateOnly
        ? "Submit the requested conversation answer now as assistant text, preserving the requested detail and format. Use the exact available Results. State any unsupported or incomplete part explicitly. Repeated receipts add no independent evidence."
        : pendingCandidateRepairDirective
          ?? pendingStructuredObservationSynthesisDirective
          ?? (completionPreparationDefinitions.length === 0
            ? convergencePrompt
            : completionPreparationPrompt(convergencePrompt, completionPreparationDefinitions.map((tool) => tool.name)));
      pendingCandidateRepairDirective = undefined;
      pendingStructuredObservationSynthesisDirective = undefined;
      contextAssembler.setRuntimeDirective(directive);
      await emit({
        type: "loop.convergence_requested",
        data: {
          step,
          maxSteps: options.maxSteps,
          convergenceGraceSteps: graceSteps,
          hardLimit,
          priorToolResultCount: toolEvidence.length,
          completionPreparationToolNames: completionPreparationDefinitions.map((tool) => tool.name),
          ...(requestedConvergenceReason === undefined ? {} : { reason: requestedConvergenceReason }),
        },
      });
    }
    await emit({ type: "step.started", data: { step, phase: convergenceOnly ? "convergence" : "execution" } });

    // Ported from OpenCode's materialization boundary: each model step gets a
    // fresh authorized snapshot, and preparation remains tied to that snapshot.
    const reusedArtifactChecks: { identity: ArtifactAcceptanceIdentity; sourceToolCallId: string }[] = [];
    let readAdmission: ReturnType<ContextAssembler["createReadAdmission"]>;
    const artifactRequirements = (artifactPath?: string) => {
      const facts = workProducts?.derive();
      const current = artifactPath === undefined ? undefined : facts?.observations.objects.find(object => object.path === artifactPath);
      const currentVersion = current?.versions.find(version => version.id === current.currentVersionId);
      const bindings = facts?.semantics.deliveryTargets?.filter(binding => artifactPath === undefined
        || (binding.path === artifactPath && binding.sha256 === currentVersion?.sha256)) ?? [];
      const boundTargetIds = new Set(bindings.flatMap(binding => [binding.targetId, binding.deliveryTargetId]));
      const contract = options.grant.evaluationContract;
      return contract?.requirements.filter(requirement => {
        const target = contract.targets.find(target => target.id === requirement.targetId);
        return target !== undefined && (boundTargetIds.has(target.id) || boundTargetIds.has(target.deliveryTargetId ?? target.id));
      }) ?? [];
    };
    const acceptanceConfiguration = (artifactPath?: string, profileId?: string) => {
      const requiredChecks = artifactRequirements(artifactPath).filter(requirement => requirement.criterion.blocking !== false
        && (requirement.method !== "model_judged" || requirement.criterion.checksRequired === true)
      ).flatMap(requirement => requirement.checks);
      return {
        evaluationContract: options.grant.evaluationContract?.digest,
        capabilities: options.tools.getTool("verify_artifact_acceptance")?.artifactVerification?.filter(capability =>
          profileId === undefined || capability.profiles.includes("generic_file") || capability.profiles.includes(profileId)),
        requiredChecks: [...new Set(requiredChecks)].sort(),
      };
    };
    const acceptanceIdentity = (input: ArtifactAcceptanceInput) => artifactAcceptanceIdentity({
      arguments: input, configuration: acceptanceConfiguration(posix.normalize(input.artifactPath.replaceAll("\\", "/")), resolveArtifactAcceptanceProfile(input)),
      observations: workProducts?.derive().observations ?? acceptanceObservations(options.runId, committedDecisionEvents),
    });
    const prepareWithArtifactTarget = (call: ModelToolCall, modelExclusions?: ReadonlySet<string>, catalog = grantedMaterialized): PreparedToolCall => {
      call = toolCallWithoutDecisionContext(call, contextTransport.names);
      assertArtifactAcceptanceCallEligibility(
        call,
        options.progressPolicy,
        workProducts?.derive(),
      );
      const prepared = catalog.prepare(call, modelExclusions);
      const verifying = options.tools.operationNameOf(call.name) === "verify_artifact_acceptance";
      return { ...prepared,
        // A verifier and workspace mutations share a barrier. Check only after
        // earlier effects and their receipts commit, including streaming calls.
        ...(verifying ? { tool: { ...prepared.tool, executionMode: "exclusive" as const } } : {}),
        execute: async context => {
          const identity = verifying ? acceptanceIdentity(prepared.input as ArtifactAcceptanceInput) : undefined;
          const accepted = acceptedArtifactCheck(committedDecisionEvents, identity,
            workProducts?.derive().observations ?? acceptanceObservations(options.runId, committedDecisionEvents));
          if (identity !== undefined && accepted !== undefined) {
            reusedArtifactChecks.push({ identity, sourceToolCallId: accepted.toolCallId });
            await emit({ type: "runtime.artifact_acceptance.reused", data: {
              step, toolCallId: call.id, sourceToolCallId: accepted.toolCallId, identity,
            } });
            return {
              schema: "agentloop.artifactAcceptanceReuse/v1", sourceToolCallId: accepted.toolCallId,
              ...(accepted.resultRef === undefined ? {} : { sourceResultRef: accepted.resultRef }),
              identity,
              guidance: "This exact file version and acceptance configuration already passed. No new check was executed. Reuse the original evidence. Resolve any remaining canonical gap or submit a completion candidate for independent semantic Assessment and Terminal Committer delivery; physical checks do not prove task completion.",
            };
          }
          const admission = readAdmission;
          const encodeReadReceipt = (content: string) => projectToolReceipt(content, createToolReceipt({
            toolCallId: call.id, toolName: call.name, invocationStatus: "completed",
            operation: classifyToolOperationOutcome(content), value: content,
            ...(context.execution ? { execution: context.execution } : {}) }));
          const toolReadAdmission = prepared.tool.publishesRuntimeResult === false && admission?.fits && admission.commit
            ? { ...admission, fits: (content: string) => admission.fits!(encodeReadReceipt(content)),
              commit: (content: string) => admission.commit!(encodeReadReceipt(content)) } : admission;
          const result = await prepared.execute({ ...context,
            readAdmission: toolReadAdmission,
            ...(call.name === "computer_read_file" && { readOriginalText: options.readOriginalText }),
            artifactBindings: workProducts?.derive().semantics.deliveryTargets ?? [],
          });
          if (identity !== undefined && isPlainRecord(result) && result.schema === "agentloop.artifactAcceptance/v1"
            && isPlainRecord(result.artifact) && result.artifact.path === identity.path
            && result.artifact.sha256 === identity.sha256) return { ...result, acceptanceIdentity: identity };
          return result;
        },
      };
    };
    // Materialization supplies current candidates in registry order. Keep
    // surviving prior tools first only after adding the current controls.
    // Recommendations belong to the dynamic step frame, never wire order.
    const candidateDeliveriesEnabled = options.candidateDeliveryProtocol === "artifact-ref-v1";
    // The Run protocol enables file selection; only this leaf's admitted file
    // targets make that selection legal. Conversation target IDs are not file
    // selectors, even when an authorized Tool has registered a process file.
    const candidateArtifactTargets = options.workProductContext?.deliveryTargets ?? [];
    const candidateArtifactTargetIds = deliveryTargetSelectionIds(candidateArtifactTargets);
    const candidateArtifactSelectionsEnabled = candidateDeliveriesEnabled && candidateArtifactTargets.length > 0;
    // Submitting and approving are separate. Candidate readiness is visible in the
    // decision view and checked by the existing assessment/publication path.
    const firstCandidate = step === 1 && options.firstCandidate?.toolCalls.length === 0
      && options.firstCandidate.finishReason === "stop" && options.firstCandidate.content.trim()
      ? options.firstCandidate : undefined;
    const currentReviewBasis = candidateObservationBasis(toolEvidence, workProductFacts?.semantics.deliveryTargets);
    const canRequestFollowup = reviewed !== undefined ? reviewed.attempt === 1 && reviewed.basis !== currentReviewBasis
      : !followupSubmitted && options.priorReviewAdviceBases?.some(basis => basis !== currentReviewBasis) === true;
    const candidateControlOffered = !textCandidateOnly && (options.stepCandidateControl === true || candidateArtifactSelectionsEnabled
      || !!reviewed || !!firstCandidate || canRequestFollowup);
    const canKeep = candidateControlOffered && reviewed !== undefined && reviewed.toolCount === toolEvidence.length
      && reviewed.basis === currentReviewBasis;
    const filter = !firstCandidate ? options.modelToolFilter : undefined;
    let modelTools = grantedMaterialized;
    let excluded = new Set<string>();
    let filterDiagnostic: Record<string,unknown> | undefined;
    let requestIsCurrent: (() => boolean) | undefined;
    let transportRestarts = 0;
    const modelBasis = () => {
      const scope = options.currentDecisionContext?.();
      return JSON.stringify([scope?.canonicalState.stateId, scope?.canonicalState.revision, scope?.canonicalState.plan,
        scope?.stepId, scope?.step?.executionBinding, scope?.step?.skillIds, scope?.boundResults?.bindingDigest,
        scope?.hasSupplementalUploads, options.runtimeContext?.resultBindings, options.runtimeContext?.boundResults?.bindingDigest,
        options.grant, skillActivations(), toolEvidence.length], (_, v) => v instanceof Set ? [...v] : v);
    };
    const transport = () => {
      const definitions = modelTools.definitions;
      return options.contextPolicy?.executionHistoryProjection === "canonical" || !definitions.length
        ? { names: new Set<string>(), definitions, protocol: undefined }
        : decisionContextToolDefinitions(definitions);
    };
    let contextTransport = transport();
    const updateContext = () => {
      contextAssembler.setDecisionContextProtocol(contextTransport.protocol);
      contextAssembler.setAuthoringContext(boundedAuthoringContext(modelTools.boundedContentTools, contentBudget, outputBudgetState, toolEvidence));
    };
    updateContext();
    const withCandidateControl = (original: typeof contextTransport.definitions) => {
      if (textCandidateOnly) return [];
      const definitions = transitionControl ? [...original, transitionTool(transitionControl, toolEvidence)] : [...original];
      if (canKeep) definitions.push(KEEP_REVIEWED_CANDIDATE);
      const candidates = candidateControlOffered
      ? [...definitions, { name: "submit_step_candidate", description: "Submit the current user-facing result or truthful incomplete status for Assessment. Use this control alone, without other tool calls or _agentloopContext. It does not execute effects or approve completion.",
        inputSchema: { type: "object", additionalProperties: false, required: ["output"], properties: { output: { type: "string", minLength: 1,
          description: candidateArtifactSelectionsEnabled ? "User-facing result and material caveats. Use deliveries only for unresolved file selections."
            : candidateDeliveriesEnabled && candidateArtifactTargets.length === 0
              ? "Complete requested conversation result and material caveats, including the requested structured content. This step has no admitted file delivery targets; a filename or registration summary alone does not replace the answer."
              : "Complete user-facing result and material caveats, naming registered files when this step delivers files." },
          ...(canRequestFollowup ? { requestFollowupReview: { type: "boolean",
            description: "Request the single remaining review only for a material correction based on new evidence." } } : {}),
          ...(candidateArtifactSelectionsEnabled ? { deliveries: { type: "array", maxItems: 64,
            description: "Select registered artifactRefs only for unresolved file targets. Runtime inherits existing file bindings. Include every instance of a selected file collection. Conversation targets are delivered in output. This selection does not approve content.",
            items: { type: "object", additionalProperties: false, required: ["targetId", "artifactRefs"], properties: {
              targetId: { type: "string", enum: candidateArtifactTargetIds, minLength: 1, maxLength: 128 }, artifactRefs: { type: "array", minItems: 1, maxItems: 64, items: { type: "string", minLength: 1, maxLength: 256 } },
            } } } } : {}),
        } } }]
      : definitions;
      // Only names survive a turn. Reuse positions with this invocation's
      // current definitions, then append newly visible operations and controls.
      const remaining = new Map(candidates.map(tool => [tool.name, tool] as const));
      if (remaining.size !== candidates.length) {
        throw new TypeError("Registered tool name conflicts with an execution control");
      }
      const retained = previousModelToolNames.flatMap(name => {
        const current = remaining.get(name);
        if (!current) return [];
        remaining.delete(name);
        return [current];
      });
      return [...retained, ...remaining.values()];
    };
    let modelStepDefinitions = withCandidateControl(contextTransport.definitions);
    let modelStepToolNames = new Set(modelStepDefinitions.map((tool) => tool.name));
    // Assembly/checkpoints can await durable facts or permission changes. A
    // request and its dispatch closure must share one stable identity snapshot.
    const assembleForModelStep = async () => {
      let forceInherit = transportRestarts >= 2;
      for (let attempt = 0; attempt < 3; attempt++) {
        const current = materializeForStep();
        const key = JSON.stringify(skillActivations());
        const checkBasis = !!filter || domainContextMode === "focused";
        const basis = checkBasis ? modelBasis() : undefined;
        if (checkBasis) {
          decisionContext = options.currentDecisionContext?.();
          if (decisionContext?.stepId !== initialStepId || decisionContext?.canonicalState.plan?.id !== initialPlan?.id
            || decisionContext?.canonicalState.plan?.version !== initialPlan?.version) {
            throw new AppError("TOOL_POLICY_DENIED","Admitted work changed during request assembly",409);
          }
          currentDecisionView = deriveDecision();
          contextAssembler.setCurrentDecisionView(currentDecisionView);
          if (filter) {
            materializedSkillKey = key;
            grantedMaterialized = current;
          }
        }
        if (!filter && (modelTools !== grantedMaterialized || key !== materializedSkillKey
          || JSON.stringify(current.definitions) !== JSON.stringify(grantedMaterialized.definitions))) {
          excluded.clear();
          materializedSkillKey = key;
          grantedMaterialized = modelTools = current;
          contextTransport = transport();
          modelStepDefinitions = withCandidateControl(contextTransport.definitions);
          modelStepToolNames = new Set(modelStepDefinitions.map(tool => tool.name));
          updateContext();
          await applyStepPolicy();
        }
        const capture = current.definitions.length && domainContextMode === "focused" ? toolFactsReceiver() : undefined;
        let projectionValid = false;
        if (domainContextMode === "focused") {
          const provider = options.domainContextProvider!;
          const currentView = contextAssembler.currentDecisionView;
          const scope: DomainContextScope = {
            runId: options.runId,
            ...(currentView?.identity.canonicalState === undefined ? {} : {
              intentId: currentView.identity.canonicalState.intentId,
              canonicalRevision: currentView.identity.canonicalState.revision,
            }),
            ...(currentView?.identity.planId === undefined ? {} : { planId: currentView.identity.planId }),
            ...(currentView?.identity.planVersion === undefined ? {} : { planVersion: currentView.identity.planVersion }),
            ...(currentView?.identity.stepId === undefined ? options.grant.stepId === undefined ? {} : { stepId: options.grant.stepId }
              : { stepId: currentView.identity.stepId }),
          };
          try {
            const projection = await provider.project({ phase: "execution", scope,
              ...(currentView === undefined ? {} : { currentDecisionView: projectCurrentDecisionView(currentView) }),
              committedToolEvidence: toolEvidence, updates: domainContextUpdates, updateStatus: domainContextUpdateStatus,
            }, ...(capture ? [capture.capture] as const : []));
            if (projection === undefined) {
              contextAssembler.setDomainContextProjection(lastDomainContextProjection, { extensionId: provider.extensionId,
                status: lastDomainContextProjection === undefined ? "unavailable" : "stale" });
            } else {
              lastDomainContextProjection = validateDomainContextProjection(projection, { extensionId: provider.extensionId, scope });
              contextAssembler.setDomainContextProjection(lastDomainContextProjection, { status: domainContextUpdateStatus });
              projectionValid = domainContextUpdateStatus === "current";
            }
          } catch {
            contextAssembler.setDomainContextProjection(lastDomainContextProjection, {
              extensionId: provider.extensionId, status: lastDomainContextProjection === undefined ? "unavailable" : "stale",
            });
          }
        }
        // A host may supply a live domain revision guard independently of
        // tool filtering. Never keep a replacement from an invalid snapshot.
        const captured = capture?.close(projectionValid) ?? {status: "unavailable" as const};
        const factsCurrent = () => {
          try { return captured.status === "unavailable" || captured.status === "current" && captured.isCurrent() === true; }
          catch { return false; }
        };
        const stable = () => basis === modelBasis() && key === JSON.stringify(skillActivations());
        if (checkBasis && !stable()) continue;
        const invalid = !factsCurrent();
        if (invalid && attempt < 2) continue;
        if (invalid) {
          projectionValid = false;
          contextAssembler.setDomainContextProjection(lastDomainContextProjection, {status: "stale"});
        }
        if (filter) {
          const candidates = current.definitions;
          const controls = withCandidateControl([]).map(t => t.name);
          const result = candidates.length && !invalid && !forceInherit ? projectModelTools({
            filter, context:decisionContext, grant:options.grant, registry:options.tools, materialized:current,
            decision:projectCurrentDecisionView(currentDecisionView), active:skillActivations(), facts:captured, controls,
            fullCatalogExplicit:currentToolScopeTelemetry.fullCatalogExplicit === true, previousVisibilityRejection,
          }) : undefined;
          excluded = new Set(result?.excluded.keys());
          const visible = (name:string) => !excluded.has(name);
          modelTools = !excluded.size ? current : { ...current,
            definitions:candidates.filter(t=>visible(t.name)),
            completionPreparationDefinitions:current.completionPreparationDefinitions.filter(t=>visible(t.name)),
            boundedContentTools:new Map([...current.boundedContentTools].filter(([name])=>visible(name))) };
          contextTransport = transport();
          modelStepDefinitions = withCandidateControl(contextTransport.definitions);
          modelStepToolNames = new Set(modelStepDefinitions.map(tool => tool.name));
          updateContext();
          filterDiagnostic = candidates.length ? { ...result?.diagnostic, assemblyAttempt:attempt+1, transportRestarts,
            ...(!result ? {reason:"stale_facts"} : {}), visible:modelStepDefinitions.length } : undefined;
          await applyStepPolicy();
          if (!stable() || (!invalid && !factsCurrent())) {
            if (attempt === 1 && !factsCurrent()) forceInherit = true;
            continue;
          }
        }
        const targets = options.deliveryTargets ?? [];
        const candidate = projectionValid && !firstCandidate && !convergenceOnly && candidateControlOffered
          && !Object.values(executionFailureGuard.snapshot.scopes).some(scope =>
            scope.stepId === currentDecisionView.identity.stepId && scope.totalFailures > 0)
          && !toolEvidence.some(e => e.operationStatus === "unknown")
          && !humanLoopRepairPending && !previousVisibilityRejection && !rejectedCandidateAssessments
          && !stepEvidenceState?.recentActionableDiagnostic && !stepEvidenceState?.requiredWorkflowAction
          && !currentDecisionView.currentGap.fileWork?.length && !rejectedUnassessableCandidates && !pendingCandidateRepairDirective
          && currentToolScopeTelemetry.fullCatalogExplicit !== true
          && !currentDecisionView.workProducts.issues.some(i => i.applicability === "current" && i.claimedStatus !== "resolved")
          && !toolEvidence.at(-1)?.isError && canRequestConversationCandidate(currentDecisionView, targets);
        const assembled = await contextAssembler.assemble(messages, modelStepDefinitions, options.signal, candidate ? {
          targetIds: targets.map(t => t.targetId),
          narrow: async (estimated, usable) => {
            // Stay in Execution. Preserve the entire exercised method (including
            // failed calls), declared producers, readers, clarification and controls.
            const requested = decisionContext?.canonicalState.intent.turnResolution?.requiredCapabilityReferences ?? [];
            const keep = new Set([
              ...toolEvidence.flatMap(e => [e.toolName, e.invokedToolName]),
              ...requested.filter(ref => ref.kind === "tool").map(ref => ref.reference),
              ...modelTools.completionPreparationDefinitions.map(t => t.name),
              ...(stepEvidenceState?.evidenceProducingToolNames ?? []),
              ...(decisionContext?.step?.executionBinding.evidenceProducers.flatMap(p => p.resolvedToolNames) ?? []),
              "read_result", "request_human_loop", "resolve_temporal_scope",
            ]);
            const definitions = modelTools.definitions.filter(({name}) => {
              const tool = options.tools.getTool(name);
              const source = tool?.source ?? tool?.executionDelegate?.source;
              return keep.has(name) || keep.has(options.tools.operationNameOf(name))
                || source?.toolName && keep.has(source.toolName)
                || requested.some(ref => ref.kind === "tool_source" && ref.reference === source?.id)
                || tool?.skillActionIdentity || tool?.providesTemporalDefinition || tool?.availableDuringCompletionPreparation
                || tool?.scopeRole === "orchestration" || tool?.scopeRole === "delivery";
            });
            if (definitions.length === modelTools.definitions.length) return;
            const prior = modelStepDefinitions.length;
            const visible = new Set(definitions.map(t => t.name));
            for (const {name} of modelTools.definitions) if (!visible.has(name)) excluded.add(name);
            modelTools = { ...modelTools, definitions,
              boundedContentTools: new Map([...modelTools.boundedContentTools].filter(([name]) => visible.has(name))) };
            contextTransport = transport();
            modelStepDefinitions = withCandidateControl(contextTransport.definitions);
            modelStepToolNames = new Set(modelStepDefinitions.map(t => t.name));
            updateContext();
            await applyStepPolicy();
            if (filterDiagnostic) filterDiagnostic.visible = modelStepDefinitions.length;
            await emit({ type: "context.candidate_reassembled", data: { step, estimated, usable,
              beforeTools: prior, afterTools: modelStepDefinitions.length, targets: targets.length } });
            return modelStepDefinitions;
          },
        } : undefined);
        if (checkBasis) {
          const expectedDefinitions = JSON.stringify(current.definitions);
          const fresh = () => stable() && (invalid || factsCurrent())
            && JSON.stringify(materializeForStep().definitions) === expectedDefinitions;
          if (fresh()) {
            await options.checkpoint?.();
            if (fresh()) {
              requestIsCurrent = fresh;
              readAdmission = contextAssembler.createReadAdmission();
              return assembled;
            }
          }
          if (attempt === 1) forceInherit = true;
          continue;
        }
        const after = materializeForStep();
        if (materializedSkillKey === JSON.stringify(skillActivations())
            && JSON.stringify(after.definitions) === JSON.stringify(grantedMaterialized.definitions)) {
          readAdmission = contextAssembler.createReadAdmission();
          return assembled;
        }
      }
      throw new AppError("TOOL_POLICY_DENIED", "Skill context changed repeatedly during request assembly; retry from current Runtime facts", 409);
    };
    const prepareForModelStep = (call: ModelToolCall): PreparedToolCall => {
      if (excluded.has(call.name)) {
        const live = materializeForStep();
        try { return live.prepare(call, excluded); }
        catch (error) {
          if (error instanceof AppError && error.details?.policyCode === "not_exposed_this_turn") previousVisibilityRejection = true;
          throw error;
        }
      }
      if (!modelStepToolNames.has(call.name)) {
        // Registry owns authorization diagnostics, including hidden delegates
        // and inactive actions. A strategy-only exclusion remains separate.
        if (!grantedMaterialized.definitions.some(tool => tool.name === call.name)) grantedMaterialized.prepare(call, excluded);
        throw new AppError(
          "TOOL_POLICY_DENIED",
          `Tool "${call.name}" is not available during this model step`,
          403,
        );
      }
      return prepareWithArtifactTarget(call, excluded);
    };
    // Runtime owns one current-state projection; strategies may recommend tools
    // but cannot replace this view with an alternate fact interpretation.
    contextAssembler.setCurrentDecisionView(currentDecisionView);
    const applyStepPolicy = async () => {
      const stepExecutionDecision = stepExecutionStrategy.prepareModelStep({
        modelStep: step,
        maxSteps: options.maxSteps,
        hardLimit,
        convergenceOnly,
        availableTools: modelTools.definitions,
        priorToolEvidence: toolEvidence,
        stepEvidenceState,
        stepSemanticFrame: options.stepSemanticFrame,
        ...(shouldProjectCurrentDecisionView({
          context: decisionContext,
          stepSemanticFrame: options.stepSemanticFrame,
          evidence: stepEvidenceState,
          workProducts: workProductFacts,
        }) ? { currentDecisionView: projectCurrentDecisionView(currentDecisionView) } : {}),
      });
      validateToolRecommendations(
        modelTools.definitions,
        stepExecutionDecision,
      );
      const projectedStepFrame = projectLoopStepFrameForPrompt(stepExecutionDecision,
        textCandidateOnly ? undefined : candidateControlOffered ? candidateArtifactSelectionsEnabled ? "deliveries" : "control" : "text");
      const presentsCurrentGaps = projectedStepFrame.currentDecisionView !== undefined
        && JSON.stringify(projectedStepFrame.currentDecisionView.currentGap?.assessmentGaps) === JSON.stringify(currentDecisionView.currentGap.assessmentGaps);
      contextAssembler.setRuntimeStepFrame(JSON.stringify(projectedStepFrame),
        !presentsCurrentGaps || currentDecisionView.identity.canonicalState === undefined ? [] : [
          canonicalContextSource(currentDecisionView.identity.canonicalState, `step_open_gaps:${currentDecisionView.identity.stepId}`),
        ], projectedStepFrame);
      contextAssembler.setPromptProjectionPolicy(stepExecutionDecision.promptProjection);
      const preferredToolNameSet = new Set(stepExecutionDecision.toolCatalog.preferredToolNames);
      const preferredModelDefinitions = modelStepDefinitions.filter(tool => preferredToolNameSet.has(tool.name));
      const deprioritizedModelDefinitions = modelStepDefinitions.filter(tool =>
        modelTools.definitions.some(available => available.name === tool.name) && !preferredToolNameSet.has(tool.name));
      await emit({
        type: "step_execution.policy_applied",
        data: {
          step,
          strategyId: stepExecutionDecision.strategyId,
          toolCatalogMode: stepExecutionDecision.toolCatalog.mode,
          availableToolCount: modelTools.definitions.length,
          preferredToolCount: stepExecutionDecision.toolCatalog.preferredToolNames.length,
          deprioritizedToolGroupCount: stepExecutionDecision.toolCatalog.deprioritizedToolGroups.length,
          modelToolScope: { ...currentToolScopeTelemetry, decision: "execution", modelVisibleToolCount: modelStepDefinitions.length },
          modelToolSurfaceShadow: {
            applied: false,
            basis: "preferredToolNames_only; measures a hypothetical subset and does not establish that omitted tools are unnecessary",
            modelVisibleToolCount: modelStepDefinitions.length,
            modelVisibleDefinitionCharacters: JSON.stringify(modelStepDefinitions).length,
            preferredSubsetToolCount: preferredModelDefinitions.length,
            preferredSubsetDefinitionCharacters: JSON.stringify(preferredModelDefinitions).length,
            deprioritizedAvailableToolCount: deprioritizedModelDefinitions.length,
            deprioritizedAvailableDefinitionCharacters: JSON.stringify(deprioritizedModelDefinitions).length,
          },
          promptProjectionMode: stepExecutionDecision.promptProjection.mode,
            ...(modelTools.boundedContentTools.size === 0 ? {} : { contentBudget }),
          currentDecision: {
            ...currentDecisionView.identity,
            assessmentGapIds: currentDecisionView.currentGap.assessmentGaps.map((gap) => gap.id),
          },
          trace: stepExecutionDecision.trace,
        },
      });
    };
    if (!filter) await applyStepPolicy();

    // Runtime verification uses the same current decision, Tool preparation,
    // Action and Result path as an explicit model check. It does not request
    // convergence or turn a write receipt into a semantic completion signal.
    const verifyAvailableArtifacts = async (): Promise<boolean> => {
      if (!grantedMaterialized.definitions.some(tool => tool.name === "verify_artifact_acceptance")) return false;
      let performed = false;
      // No authoring occurs inside this batch. Check each presented path once,
      // including tools whose historical receipts lack an immutable hash.
      const checkedPaths = new Set<string>();
      while (true) {
        const facts = await workProducts?.deriveForDecision();
        const view = deriveCurrentDecisionView({ artifactRegistrationAvailable: options.tools.getTool("register_artifacts") !== undefined && options.grant.allowedToolNames.has("register_artifacts"),
          runId: options.runId,
          resultBindings: options.runtimeContext?.resultBindings,
          context: options.currentDecisionContext?.(),
          stepSemanticFrame: options.stepSemanticFrame,
          evidence: deriveRuntimeStepEvidenceState({ policy: options.progressPolicy, evidence: toolEvidence }),
          toolEvidence,
          ...(facts === undefined ? {} : { workProducts: facts }),
        });
        if (view.candidateReadiness.blockedBy.some((reason) =>
          reason === "unread_results" || reason === "pending_computation" || reason === "recovery_decision")) break;
        const hasBoundArtifact = view.workProducts.deliveryTargets.some(binding => binding.versionId.length > 0);
        const declaredCheckMissing = view.evidence !== undefined && requiresArtifactCheck(view.evidence, hasBoundArtifact);
        const targetsToCheck = view.workProducts.deliveryTargets.filter(binding => {
          if (!binding.versionId) return false;
          const hasAdditionalCheck = artifactRequirements(binding.path).some(requirement => requirement.checks.some(check =>
            !["artifact_path", "artifact_non_empty", "artifact_integrity", "artifact_readable"].includes(check)));
          // A current registration already records the basic file facts.
          return hasAdditionalCheck || declaredCheckMissing && !binding.registeredArtifactRef;
        });
        const automaticAcceptance = automaticArtifactAcceptanceCall({
          stepEvidenceState: view.evidence,
          convergenceOnly: false,
          availableToolNames: grantedMaterialized.definitions.map((tool) => tool.name),
          attemptedArtifactKeys: automaticArtifactAcceptanceAttempts,
          checkedPaths,
          configurationKey: acceptanceDigest(acceptanceConfiguration()),
          alreadyAccepted: path => acceptedArtifactCheck(committedDecisionEvents, acceptanceIdentity({ artifactPath: path }),
            workProducts?.derive().observations ?? acceptanceObservations(options.runId, committedDecisionEvents)) !== undefined,
          ...(artifactDeliveryTargetsEnabled ? { currentTargetBindings: targetsToCheck } : {}),
        });
        if (automaticAcceptance === undefined) break;
        checkedPaths.add(automaticAcceptance.artifactPath);
        performed = true;
        automaticArtifactAcceptanceAttempts.add(automaticAcceptance.artifactKey);
        await emit({
          type: "runtime.artifact_acceptance.scheduled",
          data: {
            step,
            toolCallId: automaticAcceptance.call.id,
            artifactPath: automaticAcceptance.artifactPath,
            ...(automaticAcceptance.profileId === undefined ? {} : { profileId: automaticAcceptance.profileId }),
            reason: "declared_artifact_check",
          },
        });
        const prepared = (() => {
          try {
            return { kind: "ready" as const, value: prepareWithArtifactTarget(automaticAcceptance.call) };
          } catch (error) {
            return {
              kind: "rejected" as const,
              call: automaticAcceptance.call,
              message: publicErrorMessage(error),
              diagnostics: publicErrorDetails(error),
            };
          }
        })();
        if (prepared.kind === "ready") {
          await emit({
            type: "assistant.tool_call.committed",
            data: {
              step,
              toolCallId: automaticAcceptance.call.id,
              name: automaticAcceptance.call.name,
              arguments: automaticAcceptance.call.arguments,
              runtimeOwned: true,
            },
          });
          await emit({
            type: "tool.planned",
            data: {
              step,
              toolCallId: automaticAcceptance.call.id,
              toolName: automaticAcceptance.call.name,
              arguments: automaticAcceptance.call.arguments,
              replaySafe: prepared.value.tool.replaySafe,
            },
          });
        } else {
          await emit({
            type: "tool.rejected",
            data: {
              step,
              toolCallId: automaticAcceptance.call.id,
              toolName: automaticAcceptance.call.name,
              reason: prepared.message,
              ...prepared.diagnostics,
              invocationStatus: "rejected",
              operationStatus: "unknown",
              isError: true,
              failurePhase: "prepare",
            },
          });
        }
        const outcome = await executePrepared(
          prepared,
          options.grant,
          step,
          emit,
          options.signal,
          maxToolResultCharacters,
          options.actionTracker,
          guardBeforeExecute,
        );
        if (outcome.failurePhase === "prepare") {
          const signature = allPrepareRejectionSignature([outcome])!;
          const attempts = (automaticPrepareRejections.get(signature) ?? 0) + 1;
          automaticPrepareRejections.set(signature, attempts);
          if (attempts >= 3) {
            throw new AppError("STEP_NOT_COMPLETED", `Automatic verification is blocked by unchanged prerequisites: ${outcome.content}`, 422,
              { reason: "repeated_prepare_rejection", repairExhausted: true, attempts, prerequisite: outcome.content });
          }
        }
        messages.push({ role: "assistant", content: "", toolCalls: [automaticAcceptance.call] });
        const { evidence } = await recordOutcome(outcome, step, true, currentDecisionView.identity);
        await emit({
          type: "runtime.artifact_acceptance.completed",
          data: {
            step,
            toolCallId: automaticAcceptance.call.id,
            artifactPath: automaticAcceptance.artifactPath,
            operationStatus: outcome.operationStatus,
            isError: outcome.isError,
          },
        });
        const acceptanceState = deriveRuntimeStepEvidenceState({ policy: options.progressPolicy, evidence: toolEvidence });
        if (outcome.isError || acceptanceState?.recentActionableDiagnostic === true) {
          contextAssembler.setRuntimeDirective(executionFeedbackDirective({
            suppressLegacyWorkProductProjection: workProducts !== undefined,
            latestToolEvidence: [evidence], toolEvidence, progressPolicy: options.progressPolicy,
          }));
        }
      }
      return performed;
    };

    // Receipt-owned candidates retain their existing automatic evaluation
    // path. Authored deliverables instead request this check at their normal
    // candidate boundary, after the Agent has finished the current revision.
    const evidenceBeforeAutomaticVerification = toolEvidence.length;
    if (options.progressPolicy?.autoCompleteFromEvidence === true && await verifyAvailableArtifacts()) {
      const candidate = deriveEvidenceCompletionCandidate({
        policy: options.progressPolicy, evidence: toolEvidence, latestEvidence: toolEvidence.slice(evidenceBeforeAutomaticVerification), userInput: options.input,
      });
      const facts = await workProducts?.deriveForDecision();
      const acceptanceView = deriveCurrentDecisionView({ artifactRegistrationAvailable: options.tools.getTool("register_artifacts") !== undefined && options.grant.allowedToolNames.has("register_artifacts"),
        runId: options.runId, resultBindings: options.runtimeContext?.resultBindings,
        context: options.currentDecisionContext?.(), stepSemanticFrame: options.stepSemanticFrame,
        evidence: deriveRuntimeStepEvidenceState({ policy: options.progressPolicy, evidence: toolEvidence }),
        toolEvidence, ...(facts === undefined ? {} : { workProducts: facts }),
      });
      if (candidate !== undefined && options.evaluateCandidate !== undefined
        && acceptanceView.candidateReadiness.readyForAssessment
        && evidenceCompletionCandidateHasAcceptedArtifact(options.progressPolicy, toolEvidence)) {
        await emit({ type: "candidate.evidence_completion_detected", data: {
          step, requiredEvidenceKinds: candidate.requiredEvidenceKinds,
          satisfiedEvidenceKinds: candidate.satisfiedEvidenceKinds, caveatedEvidenceKinds: candidate.caveatedEvidenceKinds,
          sourceToolCallIds: candidate.sourceToolCallIds, artifacts: candidate.artifacts,
        } });
        const completion = await evaluateToolBackedCandidate({
          step, output: candidate.output, projectedToolEvidence: toolEvidence, stepSemanticFrame: options.stepSemanticFrame,
          rejectionDirective: "Runtime evidence completion candidate was rejected. Repair this step using the available evidence.",
        });
        if (completion !== undefined) return completion;
      }
      step -= 1; // Runtime verification does not consume a model turn.
      continue;
    }
    let assembly = await assembleForModelStep();

    const freezeRequest = () => {
      // Freeze request visibility before early dispatch can add current-turn receipts.
      const requestEvidenceToolCallIds = new Set(toolEvidence.map(item => item.toolCallId));
      const requestEvidenceBindings = decisionContextReferenceBindings((contextAssembler.decisionWorkingSet?.evidenceReferences ?? [])
        .filter(ref => requestEvidenceToolCallIds.has(ref.toolCallId)));
      // Host-prepared inputs are request-scoped provenance, never synthetic Tool
      // observations. Freeze them before streaming can commit current-turn effects.
      const preparedInputs = options.runtimeContext?.boundResults;
      const requestInputResults = preparedInputs?.origin === "runtime_input"
        && preparedInputs.scope.runId === currentDecisionView.identity.runId
        && preparedInputs.scope.planId === currentDecisionView.identity.planId
        && preparedInputs.scope.planVersion === currentDecisionView.identity.planVersion
        && preparedInputs.scope.stepId === currentDecisionView.identity.stepId
        && preparedInputs.scope.actorUserId === options.grant.actorUserId
        && preparedInputs.scope.conversationId === options.grant.conversationId
        && preparedInputs.bindingDigest === createHash("sha256").update(JSON.stringify(currentDecisionView.contract.resultBindings)).digest("hex")
        ? preparedInputs.entries.filter(entry => entry.integrity === "verified" && entry.version
          && (entry.characters === 0 || entry.windows.some(window => window.content.length > 0)))
          .map(entry => ({ result: { ...entry.result }, version: entry.version!, scope: { ...preparedInputs.scope } })) : [];
      return {requestEvidenceToolCallIds,requestEvidenceBindings,requestInputResults};
    };
    let {requestEvidenceToolCallIds,requestEvidenceBindings,requestInputResults} = freezeRequest();
    let earlyOutcomes = new Map<string, ToolOutcome>();
    let requestTransitionBasis: WorkTransitionBasis | undefined;
    let response: ModelResponse | undefined;
    let presentedRead: import("./execution-history-projection.ts").ExecutionHistoryBasis["presentedRead"];
    let responseRuntimeContext: import("./contracts.ts").RuntimeContextSnapshot | undefined;
    for (let candidateAttempt = 1; candidateAttempt <= EMPTY_CANDIDATE_REPAIR_ATTEMPTS; candidateAttempt += 1) {
      if (!requestIsCurrent) {
        await options.checkpoint?.();
        if (materializedSkillKey !== JSON.stringify(skillActivations()) || JSON.stringify(materializeForStep().definitions) !== JSON.stringify(grantedMaterialized.definitions)) assembly = await assembleForModelStep();
      }
      if (candidateAttempt > 1) ({requestEvidenceToolCallIds,requestEvidenceBindings,requestInputResults} = freezeRequest());
      if (firstCandidate && candidateAttempt === 1) {
        response = firstCandidate;
        break;
      }
      requestTransitionBasis = options.workTransition?.currentBasis();
      const invocation: ModelInvocation = {
        runId: options.runId,
        systemPrompt: options.systemPrompt, systemPromptSections: options.systemPromptSections,
        phase: "execution",
        runtimeContext: safeContextRewriteRequired
          ? withoutStructuredRuntimePayloads(assembly.runtimeContext)
          : assembly.runtimeContext,
        messages: assembly.messages,
        tools: modelStepDefinitions,
        ...(modelStepDefinitions.length === 0 ? {} : { toolChoice: executionToolChoice(modelStepDefinitions) }),
        maxOutputTokens: turnMaxOutputTokens,
      };
      responseRuntimeContext = assembly.runtimeContext === undefined ? undefined : structuredClone(assembly.runtimeContext);
      if (responseRuntimeContext && !protectedRuntimeContexts.some(context => context.id === responseRuntimeContext!.id)) {
        protectedRuntimeContexts.push(responseRuntimeContext);
        if (protectedRuntimeContexts.length > 64) protectedRuntimeContexts.shift();
      }
      earlyOutcomes = new Map<string, ToolOutcome>();
      // Record the invocation boundary, not provider receipt or cache success.
      const priorOrder = previousModelToolNames;
      previousModelToolNames = invocation.tools.map(tool => tool.name);
      const priorRejection = previousVisibilityRejection;
      previousVisibilityRejection = false;
      if (requestIsCurrent) guardModelRequest(invocation, requestIsCurrent);
      try {
      response = await completeWithStreamingAndDispatch({
        filterDiagnostic, excluded,
        model: options.model,
        invocation,
        protectedRuntimeContext: protectedRuntimeContexts,
        // Wait for the complete decision before showing any replacement.
        emit: canKeep ? event => event.type === "assistant.streaming" ? undefined : emit(event) : emit,
        step,
        contextRevision: assembly.contextRevision,
        contextEpoch: assembly.contextEpoch,
        runtimePromptAugmentationIds: assembly.runtimePromptAugmentationIds,
        signal: options.signal,
        grant: options.grant,
        prepare: prepareForModelStep,
        maxToolResultCharacters,
        maxParallelToolCalls,
        actionTracker: options.actionTracker,
        toolCallLimits,
        priorToolCallCounts: countToolCallsByName([...(options.initialToolCallUsage ?? []), ...toolEvidence]),
        // Each ready call is admitted against the same per-Tool ceiling as a
        // completed response. Later calls beyond that ceiling are rejected;
        // they never roll back a valid, already-dispatched earlier call.
        // The same exposed Run catalog and grant own dispatch in both
        // execution and completion preparation. Do not discard a valid read
        // and spend another model turn requesting it again.
        // Control/effect exclusivity must be checked on the complete batch.
        allowEarlyDispatch: !textCandidateOnly && !options.workTransition && !candidateControlOffered && !modelStepToolNames.has("resolve_temporal_scope"),
        beforeExecute: guardBeforeExecute,
      }, earlyOutcomes);
      presentedRead = safeContextRewriteRequired ? undefined : presentedNativeRead(invocation.messages, response);
      if (!safeContextRewriteRequired) contextAssembler.observeInputUsage(assembly.estimatedInputTokens, response.usage?.inputTokens);
      } catch (error) {
        if (!(error instanceof ModelRequestInvalidated) || earlyOutcomes.size || ++transportRestarts >= 3) throw error;
        previousModelToolNames = priorOrder;
        previousVisibilityRejection = priorRejection;
        assembly = await assembleForModelStep();
        candidateAttempt--;
        continue;
      }
      await options.checkpoint?.();
      if (textCandidateOnly || canKeep) break;
      if (
        response.toolCalls.length === 0
        && response.finishReason === "stop"
        && response.content.trim().length === 0
        && candidateAttempt < EMPTY_CANDIDATE_REPAIR_ATTEMPTS
      ) {
        await emit({
          type: "candidate.rejected",
          data: { step, output: response.content, feedback: "Completion candidate was empty" },
        });
        contextAssembler.setRuntimeDirective(emptyCandidateRepairDirective({
          convergenceOnly,
          toolAvailable: modelStepDefinitions.length > 0,
          missingEvidenceKinds: stepEvidenceState?.missingRequiredEvidenceKinds ?? [],
          expectedArtifactKind: stepEvidenceState?.workProduct.expectedArtifactKind,
        }));
        assembly = await assembleForModelStep();
        continue;
      }
      if (
        convergenceOnly
        && response.toolCalls.length === 0
        && response.finishReason === "stop"
        && (isTextToolInvocation(response.content) || isInternalEvidenceMarkupCandidate(response.content))
        && candidateAttempt < EMPTY_CANDIDATE_REPAIR_ATTEMPTS
      ) {
        const internalEvidenceMarkup = isInternalEvidenceMarkupCandidate(response.content);
        await emit({
          type: "candidate.rejected",
          data: {
            step,
            output: response.content,
            feedback: internalEvidenceMarkup
              ? MARKUP_REJECTION
              : "Completion candidate was an unexecuted tool invocation",
          },
        });
        contextAssembler.setRuntimeDirective(internalEvidenceMarkup
          ? INTERNAL_EVIDENCE_MARKUP_REPAIR_PROMPT
          : TEXT_TOOL_INVOCATION_REPAIR_PROMPT);
        assembly = await assembleForModelStep();
        continue;
      }
      break;
    }
    if (response === undefined) throw new AppError("MODEL_ERROR", "Model did not produce a response", 502);
    if (textCandidateOnly && (response.toolCalls.length || response.finishReason !== "stop" || !response.content.trim())) {
      // Do not admit even control calls or turn an empty answer into another acquisition loop.
      const completion = await reviewStalledWork(step, REPEATED_OBSERVATION);
      if (completion !== undefined) return completion;
      continue;
    }
    assertToolCallBatch(response.toolCalls);
    // The first empty stop response is retried immediately above. A second
    // one is still not an answer: force a compacted-context repair turn (when
    // possible) or fail explicitly. Never hand an empty completion candidate
    // to an assessor, even if prior Tool evidence is otherwise sufficient.
    if (!canKeep && isEmptyStopCompletion(response)) {
      const feedback = "Completion candidate was empty after the bounded immediate retry";
      await emit({ type: "candidate.rejected", data: { step, output: response.content, feedback } });
      const compacted = await contextAssembler.forceCompactForCompletionRepair(
        messages,
        modelStepDefinitions,
        options.signal,
      ).catch(async (error) => {
        await emit({
          type: "context.compaction.skipped",
          data: {
            reason: "completion_repair_compaction_failed",
            error: error instanceof Error ? error.message : "Context compaction failed",
            ...(error instanceof AppError ? { code: error.code, details: error.details } : {}),
          },
        });
        return false;
      });
      if (!compacted) {
        throw new AppError(
          "STEP_NOT_COMPLETED",
          "The model produced two empty completion responses and Runtime could not compact context for a repair retry.",
          422,
          { emptyCompletionResponses: EMPTY_CANDIDATE_REPAIR_ATTEMPTS },
        );
      }
      await grantCandidateRepairGrace(step, feedback);
      setCandidateRepairDirective([
        emptyCandidateRepairDirective({
          convergenceOnly,
          toolAvailable: modelStepDefinitions.length > 0,
          missingEvidenceKinds: stepEvidenceState?.missingRequiredEvidenceKinds ?? [],
          expectedArtifactKind: stepEvidenceState?.workProduct.expectedArtifactKind,
        }),
        "The previous two completion attempts were empty. Use the compacted canonical evidence and return the user-visible completion now.",
      ].join("\n"));
      continue;
    }
    // A length-truncated response can contain an incomplete native tool call.
    // Only calls that a provider explicitly marked ready may have executed, so
    // never carry the remaining calls into the next provider-native transcript.
    // Their outcomes still become Runtime-owned evidence below.
    const replayableToolCalls = response.finishReason === "length"
      ? response.toolCalls.filter((call) => earlyOutcomes.has(call.id))
      : response.toolCalls;

    // Persist budget recovery before the assistant checkpoint so an interruption
    // cannot retain a truncated turn while losing its reduced authoring budget.
    if (response.finishReason === "length") {
      const committedProgress = [...earlyOutcomes.values()].some(outcome => !outcome.isError && outcome.operationStatus === "succeeded"
        && (modelTools.boundedContentTools.size === 0 || options.tools.effectOf(outcome.call.name) === "write"));
      outputBudgetState = {
        shrinkCount: outputBudgetState.shrinkCount + 1,
        consecutiveTruncations: committedProgress ? 0 : outputBudgetState.consecutiveTruncations + 1,
      };
      await emit({ type: "loop.output_budget.updated", data: {
        step, schema: "agentloop.outputBudgetState/v1", ...outputBudgetState,
        reason: "output_truncated", maxOutputTokens: turnMaxOutputTokens,
        nextContentBudget: toolContentBudget(options.model.limits.maxOutputTokens, outputBudgetState, options.contentBudgetPolicy),
      } });
      if (outputBudgetState.consecutiveTruncations > 1) {
        await emit({ type: "loop.no_progress", data: {
          step, phase: "execution", reason: "The model repeated an output-truncated Tool call or completion without producing an executable bounded action",
          stalled: outputBudgetState.consecutiveTruncations >= 3,
        } });
      }
    }

    if (response.toolCalls.some(call => call.name === "resolve_temporal_scope") && response.toolCalls.length !== 1) {
      await emit({ type: "runtime.temporal_scope.control_rejected", data: { step, reason: "control_requires_separate_decision", toolCallIds: response.toolCalls.map(call => call.id) } });
      contextAssembler.setRuntimeDirective("Submit resolve_temporal_scope alone after reading the domain evidence. No calls in the mixed batch executed.");
      continue;
    }
    const transitionCalls = options.workTransition ? response.toolCalls.filter(call => call.name === WORK_TRANSITION_TOOL.name) : [];
    if (transitionCalls.length) {
      try {
        if (response.finishReason === "length" || response.toolCalls.length !== 1 || !requestTransitionBasis) {
          throw new AppError("BAD_REQUEST", "Submit one complete work transition alone; no calls in a mixed batch execute", 422);
        }
        const transitionCall = toolCallWithoutDecisionContext(transitionCalls[0]!,
          new Set([...contextTransport.names, WORK_TRANSITION_TOOL.name]));
        const request = parseWorkTransition(transitionCall.arguments);
        if (request.kind === "report_semantic_conflict" && ("pointers" in request
          ? request.pointers.some(pointer => !transitionControl?.reviewUploadScopes?.includes(pointer)) : !transitionControl?.reviewUpload))
          throw new AppError("BAD_REQUEST", "No disputed input decision is eligible for review", 422);
        if (request.kind === "replan" && options.workTransition?.allowReplan === false)
          throw new AppError("TOOL_POLICY_DENIED", "Work policy forbids graph replacement", 403);
        await options.workTransition!.apply({ request, callId: transitionCalls[0]!.id, basis: requestTransitionBasis,
          messages, toolEvidence, modelSteps: step });
        return { output: "", workTransitionApplied: true, messages, toolEvidence, steps: step,
          activatedSkillNames: [...activatedSkillNames] };
      } catch (error) {
        if (!(error instanceof AppError) || error.details?.semanticReviewStopped || ["CANCELLED", "STEER_PENDING", "ROUND_BUDGET_EXHAUSTED"].includes(error.code)
          || error.code === "CONFLICT" && error.details?.workTransitionStage === "basis") throw error;
        if (transitionControl && error.details?.inputRetained) transitionControl = { ...transitionControl, reviewUpload: false };
        const retainedPointers = error.details?.retainedPointers;
        if (transitionControl && Array.isArray(retainedPointers))
          transitionControl = { ...transitionControl, reviewUploadScopes: transitionControl.reviewUploadScopes?.filter(pointer => !retainedPointers.includes(pointer)) };
        const { missingSkillIds, missingCapabilityIds } = error.details ?? {};
        const noProgressBasis = error.code === "TOOL_POLICY_DENIED" && (missingSkillIds || missingCapabilityIds)
          ? observationHash({ control: WORK_TRANSITION_TOOL.name, scope: options.deliveryTargets?.map(target => target.targetId).sort(),
            skills: Array.isArray(missingSkillIds) ? [...missingSkillIds].sort() : [],
            capabilities: Array.isArray(missingCapabilityIds) ? [...missingCapabilityIds].sort() : [] })
          : typeof error.details?.revisionBasis === "string" ? error.details.revisionBasis : undefined;
        await emit({ type: "work.transition.rejected", data: { step, code: error.code, reason: error.message.slice(0, 2000), noProgressBasis } });
        if (noProgressBasis && recordRejectedBasis(noProgressBasis)) {
          const completion = await reviewStalledWork(step, "repeated_method_denial");
          if (completion) return completion;
          continue;
        }
        contextAssembler.setRuntimeDirective(`Work transition was not applied: ${error.message}. Correct the selection or continue current authorized work. No effects in this batch executed.`);
        continue;
      }
    }
    // Some transports can only request automatic tool choice. Enforce the
    // decision locally before committing a draft, even on a clean text stop.
    const missingReviewDecision = canKeep && response.toolCalls.length === 0 && response.finishReason === "stop";
    if (canKeep && reviewed && response.toolCalls.some(call => call.name === KEEP_REVIEWED_CANDIDATE.name)) {
      const args = response.toolCalls[0]?.arguments;
      if (response.toolCalls.length !== 1 || response.finishReason === "length" || !args || typeof args !== "object"
        || Array.isArray(args) || Object.keys(args).length !== 0) {
        setCandidateRepairDirective(["Use keep_reviewed_candidate alone with an empty object. No actions executed.", reviewed.directive].join("\n"));
        continue;
      }
      response = { ...response, content: reviewed.output, toolCalls: [], finishReason: "stop" };
    }
    const candidateControls = candidateControlOffered ? response.toolCalls.filter(call => call.name === "submit_step_candidate") : [];
    let submittedBindings: RuntimeDeliveryCandidate["deliveryBindings"];
    if (candidateControls.length || missingReviewDecision) {
      const args = candidateControls[0]?.arguments as Record<string, unknown> | undefined;
      let valid = Boolean(response.finishReason !== "length" && response.toolCalls.length === 1 && args && typeof args.output === "string"
        && args.output.trim().length > 0 && Object.keys(args).every(key => key === "output" || candidateDeliveriesEnabled && key === "deliveries"
          || canRequestFollowup && key === "requestFollowupReview" && typeof args.requestFollowupReview === "boolean"));
      let diagnostic = missingReviewDecision
        ? "No review decision was submitted. The original candidate remains available."
        : "Submit one complete candidate control with output, separately from execution calls; no calls in this batch executed.";
      if (valid && isInternalEvidenceMarkupCandidate(args!.output as string)) {
        valid = false;
        diagnostic = MARKUP_REJECTION;
      } else if (valid && isRuntimeContextEcho(args!.output as string, protectedRuntimeContexts)) {
        valid = false;
        diagnostic = "Candidate control reproduced server-owned Runtime context and was withheld.";
      }
      if (args && typeof args === "object" && !Array.isArray(args)) {
        const allowed = candidateDeliveriesEnabled ? ["output", "deliveries"] : ["output"];
        if (canRequestFollowup) allowed.push("requestFollowupReview");
        const extra = Object.keys(args).filter(key => !allowed.includes(key));
        if (extra.length) diagnostic = `Candidate control contains unsupported fields: ${extra.slice(0, 8).join(", ")}. Allowed fields: ${allowed.join(", ")}. Do not attach _agentloopContext to this control.`;
        else if (typeof args.output !== "string" || !args.output.trim()) diagnostic = "Candidate control requires /output to be a non-empty user-facing string.";
      }
      let resolvedBindings: RuntimeDeliveryCandidate["deliveryBindings"];
      if (valid && candidateDeliveriesEnabled && args!.deliveries !== undefined) {
        try {
          if (!candidateArtifactSelectionsEnabled && (!Array.isArray(args!.deliveries) || args!.deliveries.length > 0)) {
            throw new AppError("BAD_REQUEST", "This step has no admitted file delivery targets. Omit /deliveries and put the complete requested result in /output; a file registration or filename alone does not deliver a conversation answer.", 422);
          }
          if (!workProducts) throw new AppError("BAD_REQUEST", "This step has no admitted artifact targets", 422);
          const facts = workProducts.derive();
          const previous = inheritedDeliveryBindings(facts);
          // Only the owner can correct an earlier discretionary selection.
          // A submitted target replaces its own whole set; omitted targets carry.
          const updated = new Set(Array.isArray(args!.deliveries) ? args!.deliveries.map(item => item?.targetId) : []);
          const retained = previous.filter(binding => !binding.declarationId.startsWith("candidate:")
            || !updated.has(binding.targetId) && !updated.has(binding.deliveryTargetId));
          resolvedBindings = resolveCandidateDeliveries(facts.observations, candidateArtifactTargets, args!.deliveries, retained);
        } catch (error) { valid = false; diagnostic = (error as Error).message; }
      }
      const noProgressBasis = valid ? undefined : observationHash({ control: "submit_step_candidate",
        diagnostic, scope: options.deliveryTargets?.map(target => target.targetId).sort(),
        basis: candidateObservationBasis(toolEvidence, workProductFacts?.semantics.deliveryTargets) });
      await emit({ type: valid ? "candidate.submitted" : "candidate.control_rejected", data: {
        step, noProgressBasis, toolCallIds: response.toolCalls.map(call => call.id), protocol: candidateDeliveriesEnabled ? "agentloop.stepCandidate/v2" : "agentloop.stepCandidate/v1",
        ...(valid ? { output: args!.output, ...(args!.deliveries === undefined ? {} : { deliveries: args!.deliveries }) } : { reason: diagnostic }),
      } });
      if (!valid) {
        await stopRepeatedAssessmentWithoutNewEvidence({ step, output: "", evaluation: {
          approved: false, feedback: diagnostic, evidenceProgressBlocked: recordRejectedBasis(noProgressBasis!),
        } });
        setCandidateRepairDirective(canKeep && reviewed ? [diagnostic, reviewed.directive].join("\n") : diagnostic);
        continue;
      }
      candidateDeliveryBindings = resolvedBindings ?? candidateDeliveryBindings;
      followupRequested = canRequestFollowup && args!.requestFollowupReview === true;
      submittedBindings = candidateDeliveryBindings;
      response = { ...response, content: args!.output as string, toolCalls: [], finishReason: "stop" };
    }
    // New observations may invalidate a binding. A tool request by itself cannot.
    const citedContextReferences = new Set(decisionContextEvidenceReferences(response.toolCalls, [...contextTransport.names]));
    const executionHistoryBasis: import("./execution-history-projection.ts").ExecutionHistoryBasis = {
      ...(presentedRead ? { presentedRead } : {}),
      contextArgumentTools: [...contextTransport.names],
      contextDecisionRequired: false,
      // Persist only cited identities, not a growing copy of the evidence ledger.
      contextEvidenceToolCallIds: decisionContextEvidenceReferences(response.toolCalls, [...contextTransport.names], requestEvidenceBindings)
        .filter(id => requestEvidenceToolCallIds.has(id)),
      contextEvidenceBindings: Object.fromEntries(Object.entries(requestEvidenceBindings).filter(([ref]) => citedContextReferences.has(ref))),
      ...(requestInputResults.length === 0 ? {} : {
        contextInputResults: requestInputResults.filter(entry => citedContextReferences.has(entry.result.resultId)),
      }),
      contextItemRevisions: Object.fromEntries((contextAssembler.decisionWorkingSet?.items ?? []).map(item => [item.id, item.revision])),
      identity: { ...currentDecisionView.identity,
        ...(decisionContext === undefined && options.grant.stepId !== undefined ? { stepId: options.grant.stepId } : {}),
        ...(decisionContext === undefined && options.grant.planId !== undefined ? { planId: options.grant.planId } : {}),
      },
      workProductVersions: currentDecisionView.workProducts.objects.flatMap(object => {
        if (object.currentVersionId === undefined || object.presence !== "present") return [];
        const fact = workProductFacts?.observations.objects.find(candidate => candidate.path === object.path);
        const observationIds = new Set([
          ...(fact?.versions.find(version => version.id === object.currentVersionId)?.observationIds ?? []),
          ...(fact?.checks.filter(check => check.binding === "current").map(check => check.observationId) ?? []),
        ]);
        return [{ path: object.path, versionId: object.currentVersionId,
          evidenceToolCallIds: workProductFacts?.observations.observations.filter(observation => observationIds.has(observation.id)).map(observation => observation.source.toolCallId) ?? [],
        }];
      }),
      toolEffects: Object.fromEntries(response.toolCalls.map(call => [call.name, options.tools.effectOf(call.name) ?? "unknown"])),
    };
    // This awaited event is the durable checkpoint before any external effect.
    await emit({
      type: "assistant.committed",
      data: {
        step,
        content: isRuntimeContextEcho(response.content, protectedRuntimeContexts) ? "" : response.content,
        finishReason: response.finishReason,
        toolCalls: response.toolCalls,
        executionHistoryBasis,
        ...(submittedBindings === undefined ? {} : { candidateDeliveryBindings: submittedBindings }),
        ...(response.finishReason === "length"
          ? { providerReplayableToolCallIds: replayableToolCalls.map((call) => call.id) }
          : {}),
        // Provider reasoning is continuation state for Chat Completions, not
        // necessarily public Run output.  Store hidden-model state under an
        // internal key; RunService removes it from every client projection
        // while recovery can still reconstruct the next provider request.
        ...(response.reasoningContent === undefined
          ? {}
          : model.reasoningVisibility === "hidden"
            ? { privateReasoningContent: response.reasoningContent }
            : { reasoningContent: response.reasoningContent }),
        ...(response.usage === undefined ? {} : { usage: response.usage }),
      },
    });

    if (response.toolCalls.length === 0) {
      const assistantMessage: ModelMessage = {
        role: "assistant",
        content: response.content,
        ...(response.reasoningContent === undefined ? {} : { reasoningContent: response.reasoningContent }),
      };
      // Do not retain an unexecuted, truncated assistant turn as a prior model
      // message. The next-turn Runtime directive carries its explicit failure
      // evidence without pretending that a native function exchange occurred.
      if (response.finishReason !== "length") messages.push(assistantMessage);
      if (response.finishReason !== "stop") {
        const feedback = `Completion candidate was not accepted because the model finished with ${response.finishReason}`;
        await emit({ type: "candidate.rejected", data: { step, output: response.content, feedback } });
        removeRejectedAssistantCandidate(messages, assistantMessage);
        if (outputBudgetState.consecutiveTruncations >= 3) { stalled = true; break; }
        await grantCandidateRepairGrace(step, feedback);
        contextAssembler.setRuntimeDirective(lengthTruncationRepairDirective({
          feedback,
          convergenceOnly,
          toolAvailable: modelStepDefinitions.length > 0,
        }));
        continue;
      }
      // A no-tool turn cannot execute a provider protocol envelope. Treat a
      // literal rendered tool call as an invalid completion candidate before it
      // reaches the assessor or direct-answer delivery.
      if (isTextToolInvocation(response.content)) {
        const feedback = "Completion candidate was an unexecuted tool invocation; the model must either call an available Tool structurally or provide a real completion statement";
        await emit({
          type: "candidate.rejected",
          data: {
            step,
            output: response.content,
            feedback,
          },
        });
        removeRejectedAssistantCandidate(messages, assistantMessage);
        if (convergenceOnly) {
          throw new AppError(
            "STEP_NOT_COMPLETED",
            "Convergence could not produce a completion candidate because the model emitted an unexecuted text tool invocation after execution tools were reserved.",
            422,
            { feedback, convergenceRequested: true },
          );
        }
        continue;
      }
      const contextEcho = isRuntimeContextEcho(response.content, protectedRuntimeContexts);
      if (isInternalEvidenceMarkupCandidate(response.content) || contextEcho) {
        const feedback = contextEcho ? "Completion candidate exposed server-owned Runtime context instead of a user-visible assistant answer" : MARKUP_REJECTION;
        await emit({
          type: "candidate.rejected",
          data: {
            step,
            output: INTERNAL_OUTPUT_WITHHELD,
            ...(contextEcho ? { internalContextEcho: true } : {}),
            feedback,
          },
        });
        removeRejectedAssistantCandidate(messages, assistantMessage);
        // Legacy protocol-markup repairs remain available when the response
        // was not an echo of a server-owned prompt section. They do not carry
        // the rejected candidate forward as a user message.
        if (!contextEcho) {
          rejectedUnassessableCandidates += 1;
          if (rejectedUnassessableCandidates >= Math.max(1, candidateRepairAssessmentLimit)) {
            await emit({ type: "candidate.repair_limit_blocked", data: {
              step, output: INTERNAL_OUTPUT_WITHHELD, feedback,
              rejectedCandidateAssessments: rejectedUnassessableCandidates,
              rejectedUnassessableCandidates, candidateRepairAssessmentLimit,
            } });
            throw new AppError("STEP_NOT_COMPLETED", "The model repeatedly emitted internal Runtime markup instead of a user-visible completion candidate.",
              422, { feedback, rejectedUnassessableCandidateCount: rejectedUnassessableCandidates });
          }
          await grantCandidateRepairGrace(step, feedback);
          setCandidateRepairDirective([
            INTERNAL_EVIDENCE_MARKUP_REPAIR_PROMPT,
            candidateRejectionProgressHint({ policy: options.progressPolicy, evidence: toolEvidence,
              rejectedCandidateCount: rejectedUnassessableCandidates }),
          ].join("\n"));
          continue;
        }
        // Allow one repair only after removing every structured Runtime body
        // from the model request. The rejected assistant content is removed
        // from history above, so the original protected text is not repeated.
        rejectedUnassessableCandidates += 1;
        if (!safeContextRewriteRequired) {
          safeContextRewriteRequired = true;
          await grantCandidateRepairGrace(step, feedback);
          setCandidateRepairDirective([
            INTERNAL_EVIDENCE_MARKUP_REPAIR_PROMPT,
            "The previous candidate reproduced protected server context. Return a concise user-facing answer using only evidence that remains in the current context; do not reproduce Runtime payloads, JSON, or internal framing.",
            candidateRejectionProgressHint({ policy: options.progressPolicy, evidence: toolEvidence,
              rejectedCandidateCount: rejectedUnassessableCandidates }),
          ].join("\n"));
          continue;
        }
        await emit({
          type: "candidate.repair_limit_blocked",
          data: {
            step,
            output: "本次答复包含内部运行信息，已隐藏。",
            internalContextEcho: true,
            feedback,
            rejectedCandidateAssessments: rejectedUnassessableCandidates,
            rejectedUnassessableCandidates,
            candidateRepairAssessmentLimit: 1,
          },
        });
        throw new AppError(
          "STEP_NOT_COMPLETED",
          "The completion candidate reproduced server-owned Runtime context; the Run failed safely without a rewrite request.",
          422,
          { feedback, rejectedUnassessableCandidateCount: rejectedUnassessableCandidates },
        );
      }
      await verifyAvailableArtifacts();
      const deliveryCandidate = buildDeliveryCandidate({ output: response.content,
        stepSemanticFrame: options.stepSemanticFrame, toolEvidence });
      const evaluation = await evaluateCandidate(step, {
        output: response.content,
        stepSemanticFrame: options.stepSemanticFrame,
        deliveryCandidate,
        messages,
        modelSteps: step,
        toolEvidence,
        projectedToolEvidence: contextAssembler.projectToolEvidence(messages, toolEvidence),
        activatedSkillNames: [...activatedSkillNames],
        ...(contextAssembler.contextSummary === undefined
          ? {}
          : { contextSummary: contextAssembler.contextSummary }),
      });
      if (evaluation.advice) continue;
      await emit({
        type: evaluation.approved ? "candidate.approved" : "candidate.rejected",
        data: { step, output: response.content, feedback: evaluation.feedback,
          approvalPolicy: evaluation.approvalPolicy, assessmentMethod: evaluation.assessmentMethod, skillQaPerformed: evaluation.skillQaPerformed,
          ...(evaluation.noProgressBasis && { noProgressBasis: evaluation.noProgressBasis }),
          ...(rejectedEvidenceBasis === undefined ? {} : { observationBasisDigest: rejectedEvidenceBasis }) },
      });
      if (evaluation.approved) {
        await emit({ type: "loop.completed", data: { step, output: response.content } });
        return {
          output: response.content,
          deliveryCandidate,
          messages,
          steps: step,
          toolEvidence,
          activatedSkillNames: [...activatedSkillNames],
        };
      }
      await stopRepeatedAssessmentWithoutNewEvidence({
        step,
        output: response.content,
        evaluation,
      });
      rejectedCandidateAssessments += 1;
      if (rejectedCandidateAssessments > candidateRepairAssessmentLimit) {
        await emit({
          type: "candidate.repair_limit_blocked",
          data: {
            step,
            output: response.content,
            feedback: evaluation.feedback,
            rejectedCandidateAssessments,
            candidateRepairAssessmentLimit,
          },
        });
        throw await completionFailure(new AppError(
          "STEP_NOT_COMPLETED",
          "The latest completion candidate still fails required success criteria and cannot be accepted with a repair-limit caveat.",
          422,
          {
            feedback: evaluation.feedback,
            repairExhausted: true,
            ...(evaluation.failedBoundary === undefined ? {} : { failedBoundary: evaluation.failedBoundary }),
          },
        ), step, response.content, evaluation);
      }
      requestedConvergenceReason = undefined;
      removeRejectedAssistantCandidate(messages, assistantMessage);
      await grantCandidateRepairGrace(step, evaluation.feedback);
      setCandidateRepairDirective(
        [
          candidateRepairDirective(evaluation, "Completion was rejected. Repair this step using the available evidence."),
          executionFeedbackDirective({
            suppressLegacyWorkProductProjection: workProducts !== undefined,
            latestToolEvidence: toolEvidence.slice(-1), toolEvidence, progressPolicy: options.progressPolicy,
          }),
          candidateRejectionProgressHint({
            policy: options.progressPolicy,
            evidence: toolEvidence,
            rejectedCandidateCount: rejectedCandidateAssessments,
          }),
        ].join("\n"),
      );
      continue;
    }

    pendingCandidateRepairDirective = undefined;
    contextAssembler.setRuntimeDirective(undefined);

    let outcomes: ToolOutcome[];
    if (response.finishReason === "length") {
      // A truncated response may carry syntactically valid but incomplete tool
      // arguments. Calls whose arguments completed before truncation (per-item
      // done) were already dispatched and keep their real outcome; the rest are
      // never dispatched.
      outcomes = response.toolCalls.map((call) => {
        const early = earlyOutcomes.get(call.id);
        if (early !== undefined) return early;
        return {
          call,
          content: "Tool call was not executed because the model response hit its output limit",
          invocationStatus: "rejected",
          operationStatus: "unknown",
          isError: true,
          failurePhase: "runtime",
        };
      });
      for (const outcome of outcomes) {
        if (earlyOutcomes.has(outcome.call.id)) continue;
        await emit({
          type: "tool.rejected",
          data: {
            step,
            toolCallId: outcome.call.id,
            toolName: outcome.call.name,
            reason: outcome.content,
            invocationStatus: "rejected",
            operationStatus: "unknown",
            isError: true,
            failurePhase: "runtime",
          },
        });
      }
    } else {
      // Tool calls whose arguments completed during the stream were already
      // dispatched and are present in earlyOutcomes; only dispatch the rest.
      const remainingCalls = response.toolCalls.filter((call) => !earlyOutcomes.has(call.id));
      const prepared: PreparedEntry[] = [];
      const quotaRejectedOutcomes = new Map<string, ToolOutcome>();
      const admittedToolCalls = countEarlyAdmittedToolCalls(earlyOutcomes);
      for (const call of remainingCalls) {
        const limit = excluded.has(call.name) ? undefined : toolCallLimits.get(call.name);
        const priorCalls = countToolCallsByName([...(options.initialToolCallUsage ?? []), ...toolEvidence]).get(call.name) ?? 0;
        const admittedCalls = admittedToolCalls.get(call.name) ?? 0;
        if (limit !== undefined && priorCalls + admittedCalls >= limit) {
          const message = `Tool call limit reached for ${call.name}: at most ${limit} call(s) are allowed for this Plan step`;
          await emit({
            type: "tool.rejected",
            data: {
              step,
              toolCallId: call.id,
              toolName: call.name,
              reason: message,
              invocationStatus: "rejected",
              operationStatus: "unknown",
              isError: true,
              failurePhase: "runtime",
            },
          });
          quotaRejectedOutcomes.set(call.id, {
            call,
            content: message,
            invocationStatus: "rejected",
            operationStatus: "unknown",
            isError: true,
            failurePhase: "runtime",
          });
          continue;
        }
        admittedToolCalls.set(call.name, admittedCalls + 1);
        try {
          const normalizedCall = call;
          if (excluded.has(call.name)) prepareForModelStep(call);
          const guard = guardBeforeExecute(normalizedCall);
          if (guard.decision !== "continue") {
            await emit({
              type: "tool.rejected",
              data: {
                step,
                toolCallId: normalizedCall.id,
                toolName: normalizedCall.name,
                reason: guard.reason,
                invocationStatus: "rejected",
                operationStatus: "unknown",
                isError: true,
                failurePhase: "runtime",
                executionFailure: {
                  schema: "agentloop.executionFailure/v1",
                  operationFingerprint: guard.operationFingerprint,
                  failureFamilyFingerprint: guard.failureFamilyFingerprint,
                  failureClass: guard.failureClass,
                  state: guard.state,
                  decision: guard.decision,
                  stepId: guard.summary.stepId,
                  gapId: guard.summary.gapId,
                  materialProgress: guard.materialProgress,
                },
              },
            });
            prepared.push({ kind: "blocked", call: normalizedCall, message: guard.reason, guard });
            continue;
          }
          const value = prepareForModelStep(normalizedCall);
          await emit({
            type: "tool.planned",
            data: {
              step,
              toolCallId: normalizedCall.id,
              toolName: normalizedCall.name,
              arguments: value.tool.executionDelegate === undefined ? normalizedCall.arguments : value.input,
              ...(value.tool.executionDelegate === undefined ? {} : { invocationArguments: normalizedCall.arguments }),
              replaySafe: value.tool.replaySafe,
            },
          });
          prepared.push({ kind: "ready", value });
        } catch (error) {
          const message = publicErrorMessage(error);
          await emit({
            type: "tool.rejected",
            data: {
              step,
              toolCallId: call.id,
              toolName: call.name,
              reason: message,
              ...publicErrorDetails(error),
              invocationStatus: "rejected",
              operationStatus: "unknown",
              isError: true,
              failurePhase: "prepare",
            },
          });
          prepared.push({ kind: "rejected", call, message, diagnostics: publicErrorDetails(error) });
        }
      }

      // Adapted from DeepSeek Harness tool-calls.ts: exclusive calls are
      // barriers; contiguous parallel calls use a bounded pool, while returned
      // outcomes remain in model order.
      const lateOutcomes = await executePreparedSchedule(
        prepared,
        options.grant,
        step,
        emit,
        options.signal,
        maxToolResultCharacters,
        maxParallelToolCalls,
        options.actionTracker,
        guardBeforeExecute,
      );
      outcomes = reconcileToolOutcomes(response.toolCalls, [
        ...earlyOutcomes.values(), ...quotaRejectedOutcomes.values(), ...lateOutcomes,
      ]);
    }

    // A tool call rejected during prepare did not form a provider-valid native
    // function exchange. Replaying it (or an orphaned tool result) can make a
    // schema-valid repair request fail at the provider before the model sees
    // the Runtime's repair instruction. Preserve the rejection as neutral
    // server evidence instead, for every Tool rather than only HIL.
    const rejectedProviderToolCalls = replayableToolCalls.filter((call) =>
      outcomes.some((outcome) => outcome.call.id === call.id && outcome.failurePhase === "prepare"),
    );
    const providerReplayableToolCalls = replayableToolCalls.filter((call) =>
      !rejectedProviderToolCalls.some((rejected) => rejected.id === call.id),
    );
    const replayableToolCallIds = new Set(providerReplayableToolCalls.map((call) => call.id));
    const assistantMessage: ModelMessage = {
      role: "assistant",
      content: response.content,
      executionHistoryBasis,
      ...(providerReplayableToolCalls.length === 0 ? {} : { toolCalls: providerReplayableToolCalls }),
      ...(response.reasoningContent === undefined ? {} : { reasoningContent: response.reasoningContent }),
    };
    if (response.finishReason !== "length" || providerReplayableToolCalls.length > 0) messages.push(assistantMessage);

    // Provider protocol requires tool results in source call order even when the
    // actual effects complete out of order.
    const latestToolEvidence: AgentLoopToolEvidence[] = [];
    const latestExecutionGuardResults: ExecutionGuardResult[] = [];
    outcomes = outcomes.map(outcome => outcome.toolReceipt ? outcome : { ...outcome,
      toolReceipt: createToolReceipt({ toolCallId: outcome.call.id, toolName: outcome.call.name,
        invocationStatus: outcome.invocationStatus, operation: { status: outcome.operationStatus } }) });
    const acceptOutcome = async (outcome: ToolOutcome) => {
      const { evidence, guardResult } = await recordOutcome(outcome, step, replayableToolCallIds.has(outcome.call.id), currentDecisionView.identity);
      if (guardResult !== undefined) latestExecutionGuardResults.push(guardResult);
      latestToolEvidence.push(evidence);
    };
    for (const item of outcomes) await acceptOutcome(item);
    const seed = outcomes.length === 1 ? outcomes[0] : undefined;
    if (options.actionTracker && !convergenceOnly && response.finishReason !== "length"
        && !rejectedProviderToolCalls.length && decisionContext?.step && outcomes.length) {
      const origin = decisionContext.step, originState = decisionContext.canonicalState;
      const scope = options.currentDecisionContext!;
      const current = () => {
        const view = scope();
        return view.stepId === origin.id && view.stepId === options.grant.stepId
          && view.canonicalState.runId === options.grant.runId && view.canonicalState.plan?.id === options.grant.planId
          && view.canonicalState.intent.id === originState.intent.id
          && view.canonicalState.intent.revision === originState.intent.revision
          && view.canonicalState.plan?.version === originState.plan?.version
          && view.canonicalState.plan?.id === originState.plan?.id
          && JSON.stringify(skillActivations()) === materializedSkillKey ? view.step : undefined;
      };
      const available = (name: string) => {
        const work = current();
        const tool = options.tools.getTool(name);
        return !!work && !!tool && (name === seed?.call.name || isBaseOperation(tool) || work.executionBinding.resolvedToolNames.includes(name))
          && options.grant.allowedToolNames.has(name) && options.grant.directToolNames?.has(name) !== false
          && !latestExecutionGuardResults.some(g => g.decision !== "continue")
          && materializeForStep().definitions.some(tool => tool.name === name);
      };
      const remaining = (name: string) => (toolCallLimits.get(name) ?? Infinity)
        - (countToolCallsByName([...(options.initialToolCallUsage ?? []), ...toolEvidence]).get(name) ?? 0);
      if (seed && options.tools.getTool(seed.call.name)?.requiredResultInputs) await fulfillRequiredResultInputs({
        seed, priorEvidence: toolEvidence, grant: options.grant, available, remaining, lookup: name => options.tools.getTool(name),
        budget: Math.max(0, options.maxSteps - toolEvidence.length - (options.initialToolCallUsage?.length ?? 0)),
        alreadyAttempted: read => messages.some(m => m.role === "assistant" && m.toolCalls?.some(c =>
          c.name === read.name && canonicalToolArguments(toolCallWithoutDecisionContext(c, contextTransport.names).arguments)
            === canonicalToolArguments(read.arguments))),
        stopped: reason => emit({ type: "runtime.input_preparation.stopped", data: {
          step, reason, toolCallId: seed.call.id, resultRef: seed.resultRef,
        } }),
        dispatch: async (call, basisResultId) => {
          await options.checkpoint?.();
          throwIfAborted(options.signal);
          if (!available(seed.call.name) || !available(call.name) || remaining(call.name) < 1) return;
          let prepared: PreparedToolCall;
          try { prepared = prepareWithArtifactTarget(call, undefined, materializeForStep()); }
          catch (error) {
            await emit({ type: "tool.rejected", data: { step, toolCallId: call.id, toolName: call.name,
              runtimeOwned: true, reason: publicErrorMessage(error), ...publicErrorDetails(error),
              invocationStatus: "rejected", operationStatus: "unknown", isError: true, failurePhase: "prepare" } });
            return;
          }
          const item = await dispatchPreparation(step, prepared, { basisResultId });
          replayableToolCallIds.add(call.id);
          outcomes.push(item);
          await acceptOutcome(item);
          return item;
        },
      });
      const name = "register_artifacts";
      // A selected goal output requires registration independently of the
      // candidate interface or whether the reply also contains conversation text.
      if (workProducts && current()
          && supportsPinnedRegistration(options.tools.getTool(name)) && remaining(name) > 0
          && !latestExecutionGuardResults.some(g => g.decision !== "continue")
          && latestToolEvidence.some(item => item.resultRef && !item.isError)) {
        await options.checkpoint?.();
        throwIfAborted(options.signal);
        const files = automaticRegistration({ context: scope(), grant: options.grant,
          facts: workProducts.derive(), evidence: toolEvidence, fresh: latestToolEvidence });
        if (files && current()) {
          const tools = materializeForStep();
          if (tools.definitions.some(tool => tool.name === name)) {
            const call = { id: randomUUID(), name, arguments: { files: files.map(({ path }) => ({ path })) } };
            const prepared = tools.prepare(call);
            const expectedArtifactVersions = files.map(({ path, sha256, bytes }) => ({ path, sha256, bytes }));
            const outcome = await dispatchPreparation(step, { ...prepared,
              execute: context => prepared.execute({ ...context, expectedArtifactVersions }),
            }, { stepId: origin.id, producerToolCallIds: [...new Set(files.map(file => file.observedByToolCallId))] });
            replayableToolCallIds.add(call.id);
            outcomes.push(outcome);
            await acceptOutcome(outcome);
          }
        }
      }
    }
    if (reusedArtifactChecks.length > 0) {
      const facts = workProducts?.derive();
      const view = deriveCurrentDecisionView({ artifactRegistrationAvailable: options.tools.getTool("register_artifacts") !== undefined && options.grant.allowedToolNames.has("register_artifacts"),
        runId: options.runId, context: options.currentDecisionContext?.(), resultBindings: options.runtimeContext?.resultBindings,
        stepSemanticFrame: options.stepSemanticFrame,
        evidence: deriveRuntimeStepEvidenceState({ policy: options.progressPolicy, evidence: toolEvidence }), toolEvidence,
        ...(facts === undefined ? {} : { workProducts: facts }),
      });
      const repeated = reusedArtifactChecks.find(check => duplicateAcceptanceSteps.has(acceptanceDigest(check.identity)));
      for (const check of reusedArtifactChecks) duplicateAcceptanceSteps.set(acceptanceDigest(check.identity), step);
      if (repeated !== undefined) {
        if (options.currentDecisionContext !== undefined && options.evaluateCandidate !== undefined) {
          const completion = await reviewStalledWork(step, "repeated_artifact_acceptance");
          if (completion !== undefined) return completion;
          continue;
        }
        await emit({ type: "loop.artifact_acceptance_stopped", data: {
          step, reason: "repeated_artifact_acceptance", ...repeated, currentGap: view.currentGap,
        } });
        throw new AppError("STEP_NOT_COMPLETED", "The model repeated an already-passed artifact check after being asked to submit a completion candidate or resolve the remaining gap. No new file version or acceptance configuration was supplied.", 422, {
          reason: "repeated_artifact_acceptance", repairExhausted: true, ...repeated, currentGap: view.currentGap,
        });
      }
      requestedConvergenceReason = view.candidateReadiness.readyForAssessment ? "accepted_artifact_check_reused" : undefined;
      setCandidateRepairDirective([
        "The requested artifact acceptance already passed for this exact file version and configuration. Its original receipt remains the check evidence; repeating it cannot advance this step.",
        view.candidateReadiness.readyForAssessment
          ? "Submit a concise user-visible completion candidate now for independent semantic Assessment and Terminal Committer delivery. Physical acceptance alone does not establish completion."
          : `Resolve the remaining canonical gap with a different necessary action, or submit an honest status candidate for Assessment. Remaining gap: ${JSON.stringify(view.currentGap)}.`,
      ].join("\n"));
      continue;
    }
    if (response.finishReason !== "length" && outcomes.some(outcome => !outcome.isError && outcome.operationStatus === "succeeded"
      && (modelTools.boundedContentTools.size === 0 || options.tools.effectOf(outcome.call.name) === "write"))
      && outputBudgetState.consecutiveTruncations > 0) {
      outputBudgetState = { ...outputBudgetState, consecutiveTruncations: 0 };
      await emit({ type: "loop.output_budget.updated", data: {
        step, schema: "agentloop.outputBudgetState/v1", ...outputBudgetState, reason: "committed_tool_progress",
      } });
    }
    const enrichment = await options.enrichRuntimeContext?.({ toolEvidence, latestToolEvidence });
    if (enrichment !== undefined) {
      const applied = contextAssembler.applyRuntimePromptAugmentations(enrichment.augmentations);
      if (applied.length > 0) {
        await emit({
          type: "prompt_augmentation.activated",
          data: {
            schema: "agentloop.promptAugmentationActivation/v1",
            ...(options.currentDecisionContext === undefined ? {} : { stepId: options.currentDecisionContext().stepId }),
            augmentationIds: applied,
            contextRevision: contextAssembler.runtimeContextRevision,
            augmentations: enrichment.augmentations
              .filter((item) => applied.includes(item.id))
              .map((item) => ({ id: item.id, source: item.source, ...(item.provenance === undefined ? {} : { provenance: item.provenance }) })),
          },
        });
      }
    }
    if (rejectedProviderToolCalls.length > 0) {
      messages.push({
        role: "user",
        content: rejectedToolCallsEvidenceMessage(rejectedProviderToolCalls, outcomes),
      });
    }
    await emit({
      type: "step.completed",
      data: {
        step,
        toolResults: outcomes.map((item) => ({
          toolCallId: item.call.id,
          invocationStatus: item.invocationStatus,
          operationStatus: item.operationStatus,
          ...(item.exitCode === undefined ? {} : { exitCode: item.exitCode }),
          isError: item.isError,
        })),
      },
    });



    // Earlier successful input reads must not suppress a later guard decision.
    const batchProgress = !(seed && outcomes.length > 1) && latestToolEvidence.some(item => materialProgressFromToolEvidence(item, toolEvidence.slice(0, toolEvidence.length - latestToolEvidence.length)));
    const guardReview = batchProgress ? undefined : latestExecutionGuardResults.find(result => result.decision === "review_stalled_work" || result.decision === "block_repeated_operation");
    const guardStrategyChange = batchProgress ? undefined : latestExecutionGuardResults.find(result => result.decision === "require_strategy_change");
    if (guardReview !== undefined || guardStrategyChange !== undefined) {
      const selected = guardReview ?? guardStrategyChange!;
      if (guardReview !== undefined) {
        if (options.currentDecisionContext !== undefined) {
          const reviewReason = guardReview.decision === "block_repeated_operation" ? "repeated_execution_failure" : "execution_failure_circuit_open";
          const completion = await reviewStalledWork(step, reviewReason);
          if (completion !== undefined) return completion;
          continue;
        }
        throw new AppError("STEP_NOT_COMPLETED", guardReview.reason, 422, {
          reason: "execution_failure_circuit_open",
          repairExhausted: true,
          executionFailure: guardReview.summary,
        });
      }
      contextAssembler.setRuntimeDirective(executionFailureDirective(selected));
    }

    const earlierEvidence = toolEvidence.slice(0, toolEvidence.length - latestToolEvidence.length);
    if (outcomes.length > 0 && outcomes.every(outcome => !outcome.isError && outcome.call.name === "load_skill")
      && JSON.stringify(skillActivations()) === materializedSkillKey) {
      const basis = JSON.stringify([materializedSkillKey, currentDecisionView.identity.decisionBasisDigest]);
      if (unchangedSkillCompositionBasis === basis) {
        requestedConvergenceReason = "unchanged_skill_composition";
      }
      unchangedSkillCompositionBasis = basis;
      contextAssembler.setRuntimeDirective("The requested Skill composition is already active with its exact instructions. Loading it again changes no capability or business evidence. Use its authorized actions for the current gap, or submit the current result for Assessment through text or submit_step_candidate. A load is not a completion envelope.");
      await emit({ type: "loop.capability_unchanged", data: { step, reason: "same_skill_composition",
        decisionBasisDigest: currentDecisionView.identity.decisionBasisDigest } });
    } else unchangedSkillCompositionBasis = undefined;
    const repeatedObservations = latestToolEvidence.length > 0 && latestToolEvidence.every(item => {
      const identity = observationProgressIdentity(item);
      return !item.isError && item.operationStatus === "succeeded" && identity
        && earlierEvidence.some(prior => observationProgressIdentity(prior) === identity)
        && !materialProgressFromToolEvidence(item, earlierEvidence);
    });
    const repeatedRuntimeWindows = repeatedObservations && latestToolEvidence.every(item => item.toolName === "read_result");
    const callsById = new Map(messages.flatMap(message => message.role === "assistant" ? message.toolCalls ?? [] : []).map(call => [call.id, call]));
    const receiptIdentity = (item: AgentLoopToolEvidence) => {
      const call = callsById.get(item.toolCallId);
      return unchangedInvocationReceiptIdentity(item, call, contextTransport.names)
        ?? unchangedSuccessfulInvocationIdentity(item, call, contextTransport.names, options.tools.getTool(call?.name ?? "")?.replaySafe === true);
    };
    const repeatedInvocationReceipts = !repeatedObservations && latestToolEvidence.length > 0 && latestToolEvidence.every(item => {
      const identity = receiptIdentity(item);
      return identity !== undefined && earlierEvidence.some(prior => receiptIdentity(prior) === identity)
        && !materialProgressFromToolEvidence(item, earlierEvidence);
    });
    const keepSynthesisTools = repeatedObservations || repeatedInvocationReceipts;
    if (repeatedObservations || repeatedInvocationReceipts) {
      const identityOf = repeatedInvocationReceipts ? receiptIdentity : observationProgressIdentity;
      const invocationBasis = latestToolEvidence.every(item => unchangedInvocationReceiptIdentity(item, callsById.get(item.toolCallId), contextTransport.names) !== undefined)
        ? "invocation_receipt_only" : "invocation_result_only";
      const basis = observationHash({ basis: repeatedInvocationReceipts ? invocationBasis : "verified_observation",
        currentWork: { runId: currentDecisionView.identity.runId, planId: currentDecisionView.identity.planId,
          stepId: currentDecisionView.identity.stepId, planVersion: currentDecisionView.identity.planVersion,
          canonicalRevision: currentDecisionView.identity.canonicalState?.revision },
        identities: [...new Set(toolEvidence.flatMap(item => {
          const identity = identityOf(item); return identity ? [identity] : [];
        }))].sort() });
      const originals = latestToolEvidence.map(item => earlierEvidence.find(prior => identityOf(prior) === identityOf(item))!)
        .map(item => ({ toolCallId: item.toolCallId, resultRef: item.resultRef }));
      if (observationSynthesisBasis === basis) {
        // File review has a delivery snapshot. Conversation review needs an
        // actual candidate from Execution; a tool receipt cannot stand in for it.
        if (!convergenceRequested && !humanLoopRepairPending && !reviewed && !rejectedCandidateAssessments
          && !pendingCandidateRepairDirective && options.evaluateCandidate && decisionContext?.step
          && canRequestConversationCandidate(currentDecisionView, options.deliveryTargets ?? [])) {
          requestedConvergenceReason = REPEATED_OBSERVATION;
          await grantFinalConvergenceGrace();
          continue;
        }
        const completion = await reviewStalledWork(step, REPEATED_OBSERVATION);
        if (completion !== undefined) return completion;
        continue;
      }
      observationSynthesisBasis = basis;
      // Repetition identifies prior evidence. It never narrows the Step.
      await emit({ type: "runtime.observation_synthesis_requested", data: { step, basis: repeatedInvocationReceipts ? invocationBasis : "verified_observation",
        observationBasisDigest: observationBasis(toolEvidence), progressBasisDigest: basis, originalObservations: originals } });
      pendingStructuredObservationSynthesisDirective = [
        repeatedInvocationReceipts
          ? "The latest completed invocations repeated the same arguments and execution receipts without workspace changes. This is not proof of source equivalence, freshness or known external effects. Inspect these existing Results before choosing a changed method:"
          : "The latest calls published the same scoped observations already available from these committed Results:", JSON.stringify(originals),
        "Reuse exact available values. For JSON reads inspect decisionWorkingSet.jsonReadState: values_omitted still needs its nextRead; absent_in_version is an observed missing pointer in that authorized file/SHA, not NULL, an empty value, another page or absence in the external source. Window completeness never proves task readiness. Preserve unmet criteria and the last useful continuation when changing strategy.",
        "Reusing an observation or publishing another file is not independent proof or a changed evidence basis. Address the actual current gap; if it needs changed inputs, scope or a temporal proof, declare that concrete change through the producer contract. Do not repeat unchanged acquisition to obtain a different receipt.",
      ].join("\n");
      if (pendingStructuredObservationSynthesisDirective) contextAssembler.setRuntimeDirective(pendingStructuredObservationSynthesisDirective);
    }

    // A formal Skill output can satisfy the current inputs for a declared
    // check. Dispatch only checks still due for the committed output set.
    if (latestToolEvidence.some(evidence => {
      if (evidence.isError || evidence.operationStatus !== "succeeded") return false;
      try {
        const result = JSON.parse(evidence.result);
        return result.skillAction?.deliveryOutputs?.length > 0 && result.outputBindings?.length > 0;
      } catch { return false; }
    })) await verifyAvailableArtifacts();

    // A length-truncated response that did not dispatch any Tool has no
    // provider-valid exchange to continue. It is not an ordinary failed Tool
    // step: the next request must be told that its native call arguments were
    // incomplete, otherwise generic execution feedback is too weak and the
    // model can repeat the same oversized call until the Run budget expires.
    // Keep the full admitted catalog; this is a strategy repair, not a new
    // authorization boundary.
    if (response.finishReason === "length") {
      const feedback = "The previous execution turn reached the output limit. Only Tool calls with committed successful receipts contributed content; every rejected incomplete call contributed nothing";
      if (outputBudgetState.consecutiveTruncations >= 3) {
        stalled = true;
        break;
      }
      await grantCandidateRepairGrace(step, feedback);
      contextAssembler.setRuntimeDirective(lengthTruncationRepairDirective({
        feedback,
        convergenceOnly,
        toolAvailable: modelStepDefinitions.length > 0,
        repeated: outputBudgetState.consecutiveTruncations > 1,
      }));
      continue;
    }

    const humanLoop = humanLoopRequirementFromEvidence(latestToolEvidence);
    if (humanLoop !== undefined) {
      await emit({
        type: "human_loop.required",
        data: { step, toolCallId: humanLoop.toolCallId, requirement: humanLoop.requirement },
      });
      throw new AppError("HUMAN_LOOP_REQUIRED", "A user response is required before this Step can continue", 409, {
        requirement: humanLoop.requirement,
        sourceToolCallId: humanLoop.toolCallId,
      });
    }

    // Calling the Runtime-owned HIL Tool is an explicit assertion that this
    // Step cannot safely advance without a user response. A Provider can emit
    // malformed function arguments before the Tool executes, so allow one
    // bounded repair turn. That turn remains HIL-blocked: it cannot produce an
    // artifact or a completion candidate in place of a durable request.
    const rejectedHumanLoop = outcomes.find((outcome) =>
      outcome.call.name === HUMAN_LOOP_TOOL_NAME
      && outcome.isError
      && outcome.failurePhase === "prepare"
    );
    if (rejectedHumanLoop !== undefined) {
      invalidHumanLoopAttempts += 1;
      await emit({
        type: "human_loop.invalid",
        data: {
          step,
          toolCallId: rejectedHumanLoop.call.id,
          attempt: invalidHumanLoopAttempts,
          reason: rejectedHumanLoop.content,
        },
      });
      if (invalidHumanLoopAttempts === 1) {
        humanLoopRepairPending = true;
        contextAssembler.setRuntimeDirective(invalidHumanLoopRepairDirective(rejectedHumanLoop.content));
        continue;
      }
      throw new AppError(
        "HUMAN_LOOP_INVALID",
        "Human-in-the-Loop request must be valid before this Step can continue",
        422,
        {
          sourceToolCallId: rejectedHumanLoop.call.id,
          reason: rejectedHumanLoop.content,
          attempts: invalidHumanLoopAttempts,
        },
      );
    }

    const prepareRejectionSignature = allPrepareRejectionSignature(outcomes.map(outcome => ({ ...outcome,
      call: toolCallWithoutDecisionContext(outcome.call, contextTransport.names),
    })));
    if (prepareRejectionSignature !== undefined) {
      if (prepareRejectionSignature === previousPrepareRejectionSignature) {
        consecutivePrepareRejectionSteps += 1;
      } else {
        previousPrepareRejectionSignature = prepareRejectionSignature;
        consecutivePrepareRejectionSteps = 1;
        consecutivePrepareRejectedToolCallIds = [];
      }
      consecutivePrepareRejectedToolCallIds.push(...outcomes.map((outcome) => outcome.call.id));
      const repeated = consecutivePrepareRejectionSteps > 1;
      if (repeated) {
        stalled = consecutivePrepareRejectionSteps >= 2;
        await emit({
          type: "loop.no_progress",
          data: {
            step,
            phase: "execution",
            toolSignature: prepareRejectionSignature,
            reason: "Tool calls repeatedly failed preparation at the same invalid input boundary before execution",
            stalled,
          },
        });
        if (stalled) {
          // Canonical callers must persist the diagnostic GoalGap before
          // RunService enters Recovery, just like other stalled execution.
          // A locally constructed boundary alone is not canonical authority.
          if (options.currentDecisionContext !== undefined) {
            const completion = await reviewStalledWork(step, "repeated_prepare_rejection");
            if (completion !== undefined) return completion;
            continue;
          }
          const stepId = options.grant.stepId;
          const reusableEvidenceRefs = [...new Set(toolEvidence
            .filter((item) => !item.isError && item.operationStatus === "succeeded")
            .map((item) => item.resultRef?.resultId ?? item.toolCallId))];
          const feedback = [
            "The same Tool input boundary was rejected before execution twice without correcting the reported argument contract.",
            "No Tool effect was executed. Preserve committed Results and request repair of the owning action contract or the specific invalid argument.",
            ...outcomes.map((outcome) => `${outcome.call.name}: ${outcome.content}`),
          ].join(" ");
          const failedBoundary = stepId === undefined ? undefined : {
            stepId,
            missingEvidenceKinds: [],
            violatedSkillRequirements: [],
            reusableEvidenceRefs,
            suggestedRepairShape: "repair_leaf" as const,
            repairPrerequisite: reusableEvidenceRefs.length > 0 ? "existing_evidence" as const : "new_observation" as const,
            unmetCriteria: [{
              criterionId: "valid_tool_invocation",
              status: "unverified" as const,
              rationale: feedback,
              evidenceRefs: [...consecutivePrepareRejectedToolCallIds],
              contractIssue: "The action input was rejected twice without correcting the reported input contract before its effects began.",
            }],
          };
          if (failedBoundary !== undefined) {
            await options.onLocalRepairExhausted?.({
              reason: "repeated_prepare_rejection",
              feedback,
              failedBoundary,
              toolEvidence,
              modelSteps: step,
            });
          }
          throw await completionFailure(new AppError(
            "STEP_NOT_COMPLETED",
            feedback,
            422,
            {
              feedback,
              reason: "repeated_prepare_rejection",
              repairExhausted: true,
              rejectedToolCallIds: [...consecutivePrepareRejectedToolCallIds],
              ...(failedBoundary === undefined ? {} : { failedBoundary }),
            },
          ), step, "", { approved: false, feedback, requiresEvidenceProgress: true,
            ...(failedBoundary === undefined ? {} : { failedBoundary }) });
        }
      }
      contextAssembler.setRuntimeDirective(prepareRejectionRepairDirective({
        outcomes,
        repeated,
      }));
      continue;
    }
    previousPrepareRejectionSignature = undefined;
    consecutivePrepareRejectionSteps = 0;
    consecutivePrepareRejectedToolCallIds = [];

    const successfulCompletionObservation = convergenceOnly
      && outcomes.some((outcome) => !outcome.isError
        && (completionPreparationDefinitions.some((tool) => tool.name === outcome.call.name)
          || options.tools.effectOf(outcome.call.name) === "read"));
    if (
      successfulCompletionObservation
      && step === currentLimit()
      && !completionObservationContinuationGranted
    ) {
      completionObservationContinuationGranted = true;
      grantedFinalConvergenceGraceSteps += 1;
      await emit({
        type: "loop.final_convergence_grace_granted",
        data: {
          step,
          reason: "completion_observation_consumed",
          finalConvergenceGraceSteps: grantedFinalConvergenceGraceSteps,
          hardLimit: currentLimit(),
        },
      });
    }

    const evidenceStateBeforeCandidate = deriveRuntimeStepEvidenceState({ policy: options.progressPolicy, evidence: toolEvidence });
    const pendingComputation = evidenceStateBeforeCandidate?.pendingComputation;
    if (pendingComputation === undefined || pendingComputation.toolCallId !== stepEvidenceState?.pendingComputation?.toolCallId) {
      computationRewriteTurns = 0;
    } else if (outcomes.some((outcome) => !outcome.isError && outcome.call.name === "computer_write_file"
      && (outcome.call.arguments as { mode?: string } | null)?.mode !== "append")) {
      // Complete rewrites/new variants cannot indefinitely substitute for
      // executing an authored or failed computation. Appends and targeted patches may be
      // legitimate bounded authoring, so they do not spend this retry budget.
      computationRewriteTurns += 1;
      if (computationRewriteTurns >= 2) {
        const feedback = "The pending computation was repeatedly rewritten without executing a verified result. Run the committed source with its declared inputs, or use a different evidence-producing strategy; another script variant is not a computation result.";
        await emit({ type: "loop.no_progress", data: {
          step, phase: "execution", reason: "pending_computation_execution",
          failedToolCallId: pendingComputation.toolCallId,
          sourceMutationCount: pendingComputation.sourceMutationCount,
          computationRewriteTurns, stalled: computationRewriteTurns >= 3,
        } });
        if (computationRewriteTurns >= 3) {
          if (options.currentDecisionContext) {
            const completion = await reviewStalledWork(step, "pending_computation_execution");
            if (completion) return completion;
            continue;
          }
          throw await completionFailure(new AppError("STEP_NOT_COMPLETED", feedback, 422, {
            feedback, reason: "pending_computation_execution", failedToolCallId: pendingComputation.toolCallId,
            repairExhausted: true,
          }), step, response.content, { approved: false, feedback, requiresEvidenceProgress: true,
            ...(evidenceProgressBoundary === undefined ? {} : { failedBoundary: evidenceProgressBoundary }) });
        }
      }
    }
    // An unchanged final-delivery gap does not make a new supporting Result
    // provisional or unrelated. Keep its exact input available for synthesis;
    // identical completed receipts use the shared review path above.
    const evidenceCompletionCandidate = options.evaluateCandidate === undefined
      ? undefined
      : deriveEvidenceCompletionCandidate({
        policy: options.progressPolicy,
        evidence: toolEvidence,
        latestEvidence: latestToolEvidence,
        userInput: options.input,
      });
    // Once the requested artifact has an accepted Runtime receipt, it is the
    // delivery boundary. A prior source Tool's deliveryCandidate remains useful
    // source material, but must not replace the verified file with a Markdown
    // or prose projection at TerminalCommitter.
    if (
      evidenceCompletionCandidate !== undefined
      && evidenceCompletionCandidateHasAcceptedArtifact(options.progressPolicy, toolEvidence)
    ) {
      await emit({
        type: "candidate.evidence_completion_detected",
        data: {
          step,
          requiredEvidenceKinds: evidenceCompletionCandidate.requiredEvidenceKinds,
          satisfiedEvidenceKinds: evidenceCompletionCandidate.satisfiedEvidenceKinds,
          caveatedEvidenceKinds: evidenceCompletionCandidate.caveatedEvidenceKinds,
          sourceToolCallIds: evidenceCompletionCandidate.sourceToolCallIds,
          artifacts: evidenceCompletionCandidate.artifacts,
        },
      });
      const completion = await evaluateToolBackedCandidate({
        step,
        output: evidenceCompletionCandidate.output,
        projectedToolEvidence: toolEvidence,
        stepSemanticFrame: options.stepSemanticFrame,
        rejectionDirective: "Runtime evidence completion candidate was rejected. Repair this step using the available evidence.",
      });
      if (completion !== undefined) return completion;
      continue;
    }

    // A structured source Tool may return a concise user-facing candidate,
    // but that result is source evidence rather than a substitute for a
    // separately requested work product. Do not repeatedly assess an
    // API/catalog result while the Step still requires a file write, format
    // check, or artifact-acceptance receipt: that would consume the
    // candidate-repair budget before the progress policy can finish delivery.
    const structuredCandidates = options.evaluateCandidate === undefined
      || structuredCandidateIsBlockedByPendingArtifactEvidence(options.progressPolicy, toolEvidence)
      ? undefined
      : selectStructuredToolCandidate(toolEvidence, options.requireStructuredCandidateSynthesis !== true);
    if (structuredCandidates?.directCandidate !== undefined
      && !rejectedStructuredCandidateOutputs.has(structuredCandidates.directCandidate.deliveryCandidate.output)) {
      const structuredCandidate = structuredCandidates.directCandidate;
      await emit({
        type: "candidate.structured_tool_detected",
        data: {
          step,
          toolCallId: structuredCandidate.sourceToolCallId,
          ...(structuredCandidate.schema === undefined ? {} : { schema: structuredCandidate.schema }),
        },
      });
      const completion = await evaluateToolBackedCandidate({
        step,
        output: structuredCandidate.deliveryCandidate.output,
        projectedToolEvidence: projectStructuredCandidateEvidence(toolEvidence, structuredCandidate),
        stepSemanticFrame: options.stepSemanticFrame,
        rejectionDirective: "Structured tool candidate was rejected. Repair this step using the available evidence.",
      });
      if (completion !== undefined) return completion;
      // Source observations remain useful after rejection, but their fixed
      // rendering cannot repair a delivery gap merely because a later read
      // changed the evidence basis. Hand authorship back to the model.
      rejectedStructuredCandidateOutputs.add(structuredCandidate.deliveryCandidate.output);
      continue;
    }
    if (structuredCandidates !== undefined && (
      options.requireStructuredCandidateSynthesis === true
      || structuredCandidates.observations.length > 1
      || (structuredCandidates.directCandidate !== undefined
        && rejectedStructuredCandidateOutputs.has(structuredCandidates.directCandidate.deliveryCandidate.output))
    )) {
      pendingStructuredObservationSynthesisDirective = structuredObservationSynthesisDirective(
        structuredCandidates.observations,
        latestCandidateRejectionFeedback,
        options.requireStructuredCandidateSynthesis === true,
      );
      if (step < hardLimit) {
        contextAssembler.setRuntimeDirective(pendingStructuredObservationSynthesisDirective);
      } else {
        requestedConvergenceReason = "structured_tool_observations_require_synthesis";
      }
      await emit({
        type: "candidate.structured_tool_synthesis_required",
        data: {
          step,
          observationCount: structuredCandidates.observations.length,
          sourceToolCallIds: structuredCandidates.observations.map((candidate) => candidate.sourceToolCallId),
          schemas: [...new Set(structuredCandidates.observations
            .map((candidate) => candidate.schema)
            .filter((schema): schema is string => schema !== undefined))],
        },
      });
      await grantFinalConvergenceGrace();
      continue;
    }

    if (evidenceCompletionCandidate !== undefined) {
      await emit({
        type: "candidate.evidence_completion_detected",
        data: {
          step,
          requiredEvidenceKinds: evidenceCompletionCandidate.requiredEvidenceKinds,
          satisfiedEvidenceKinds: evidenceCompletionCandidate.satisfiedEvidenceKinds,
          caveatedEvidenceKinds: evidenceCompletionCandidate.caveatedEvidenceKinds,
          sourceToolCallIds: evidenceCompletionCandidate.sourceToolCallIds,
          artifacts: evidenceCompletionCandidate.artifacts,
        },
      });
      const completion = await evaluateToolBackedCandidate({
        step,
        output: evidenceCompletionCandidate.output,
        projectedToolEvidence: toolEvidence,
        stepSemanticFrame: options.stepSemanticFrame,
        rejectionDirective: "Runtime evidence completion candidate was rejected. Repair this step using the available evidence.",
      });
      if (completion !== undefined) return completion;
      continue;
    }

    const convergenceDecision = await evaluateToolStepConvergence(options.shouldConvergeAfterToolStep, {
      step,
      messages,
      toolEvidence,
      latestToolEvidence,
      activatedSkillNames: [...activatedSkillNames],
    });
    const evidenceStateAfterToolStep = evidenceStateBeforeCandidate;
    const missingToolEvidenceKindsAfterToolStep = evidenceStateAfterToolStep?.missingToolEvidenceKinds ?? [];
    // An accepted artifact is physically inspectable, but a caller heuristic
    // that merely observes the file cannot decide semantic completion. Keep
    // authoring tools available until the model submits a completion candidate
    // or the normal hard limit requests its final bounded turn.
    const semanticArtifactReviewPending = options.progressPolicy?.autoCompleteFromEvidence === false
      && evidenceStateAfterToolStep?.workProduct.status === "accepted";
    const convergenceQueued = convergenceDecision.converge
      && !repeatedRuntimeWindows
      && missingToolEvidenceKindsAfterToolStep.length === 0
      && !semanticArtifactReviewPending;
    if (convergenceDecision.converge && !convergenceQueued) {
      await emit({
        type: "loop.convergence_deferred",
        data: {
          step,
          reason: convergenceDecision.reason ?? "tool_evidence_ready",
          missingToolEvidenceKinds: missingToolEvidenceKindsAfterToolStep,
          ...(semanticArtifactReviewPending ? { semanticArtifactReviewPending: true } : {}),
          priorToolResultCount: toolEvidence.length,
        },
      });
    }
    if (convergenceQueued) {
      requestedConvergenceReason = convergenceDecision.reason ?? "tool_evidence_ready";
      await emit({
        type: "loop.convergence_queued",
        data: {
          step,
          reason: requestedConvergenceReason,
          priorToolResultCount: toolEvidence.length,
          sourceAcquisition: sourceAcquisitionMetrics(toolEvidence),
          latestSourceAcquisition: sourceAcquisitionMetrics(latestToolEvidence),
        },
      });
      await grantFinalConvergenceGrace();
    }
    if (!convergenceQueued) {
      contextAssembler.setRuntimeDirective([executionFeedbackDirective({
        suppressLegacyWorkProductProjection: workProducts !== undefined,
        latestToolEvidence,
        toolEvidence,
        progressPolicy: options.progressPolicy,
      }), ...(guardStrategyChange === undefined ? [] : [executionFailureDirective(guardStrategyChange)]),
      ...(keepSynthesisTools && pendingStructuredObservationSynthesisDirective ? [pendingStructuredObservationSynthesisDirective] : [])].join("\n"));
      if (keepSynthesisTools) pendingStructuredObservationSynthesisDirective = undefined;
    }
  }

  if (toolEvidence.length > 0 && options.currentDecisionContext !== undefined && options.evaluateCandidate !== undefined) {
    const completion = await reviewStalledWork(lastModelStep, "execution_budget_boundary");
    if (completion !== undefined) return completion;
  }
  await emit({
    type: "loop.limit_exceeded",
    data: {
      maxSteps: options.maxSteps,
      convergenceGraceSteps: graceSteps,
      candidateRepairGraceSteps,
      finalConvergenceGraceSteps: grantedFinalConvergenceGraceSteps,
      candidateRepairAssessmentLimit,
      grantedCandidateRepairGraceSteps,
      hardLimit: currentLimit(),
      convergenceRequested,
      stalled,
    },
  });
  throw new AppError(
    "RUN_LIMIT_EXCEEDED",
    stalled
      ? `Run stopped extending its budget: the model repeated identical tool calls without forward progress (${options.maxSteps} primary + ${graceSteps} convergence grace)`
      : `Run exceeded its ${currentLimit()}-step limit (${options.maxSteps} primary + ${graceSteps} convergence grace + ${grantedCandidateRepairGraceSteps} candidate repair grace + ${grantedFinalConvergenceGraceSteps} final convergence grace)`,
    409,
    {
      maxSteps: options.maxSteps,
      convergenceGraceSteps: graceSteps,
      candidateRepairGraceSteps,
      candidateRepairAssessmentLimit,
      grantedCandidateRepairGraceSteps,
      finalConvergenceGraceSteps: grantedFinalConvergenceGraceSteps,
      hardLimit: currentLimit(),
      stalled,
    },
  );
  } catch (error) {
    // A single exit boundary covers limits (including stalled/repeated work),
    // invalid/unmet candidates and model/assessment errors. Control signals,
    // cancellation, permissions and infrastructure ownership loss are not
    // invitations to spend another model turn.
    if (!(error instanceof AppError) || error instanceof CompletionFailure || error.details?.assessmentIncomplete === true
      || typeof error.details?.partialOutput === "string"
      || !["RUN_LIMIT_EXCEEDED", "STEP_NOT_COMPLETED", "MODEL_ERROR", "ASSESSMENT_ERROR"].includes(error.code)) throw error;
    const draft = messages.findLast((message) => message.role === "assistant" && !message.toolCalls?.length)?.content ?? "";
    throw await completionFailure(error, lastModelStep, draft, {
      approved: false,
      feedback: error.message,
    });
  }
}

function currentHardLimit(
  maxSteps: number,
  convergenceGraceSteps: number,
  candidateRepairGraceSteps: number,
  finalConvergenceGraceSteps = 0,
): number {
  return maxSteps + convergenceGraceSteps + candidateRepairGraceSteps + finalConvergenceGraceSteps;
}

function normalizeToolCallLimits(
  limits: AgentLoopOptions["toolCallLimits"],
): ReadonlyMap<string, number> {
  if (limits === undefined) return new Map();
  const normalized = new Map<string, number>();
  for (const [name, limit] of Object.entries(limits)) {
    if (!Number.isFinite(limit) || limit < 0) continue;
    normalized.set(name, Math.floor(limit));
  }
  return normalized;
}

function countToolCallsByName(evidence: readonly Pick<AgentLoopToolEvidence, "toolCallId" | "toolName">[]): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const item of new Map(evidence.map(item => [item.toolCallId, item])).values()) counts.set(item.toolName, (counts.get(item.toolName) ?? 0) + 1);
  return counts;
}

function countEarlyAdmittedToolCalls(outcomes: ReadonlyMap<string, ToolOutcome>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const outcome of outcomes.values()) {
    // An early quota rejection never reserved a call slot. Prepared calls do,
    // including a later prepare/operation failure, which matches late-batch
    // admission semantics.
    if (outcome.failurePhase === "runtime") continue;
    counts.set(outcome.call.name, (counts.get(outcome.call.name) ?? 0) + 1);
  }
  return counts;
}

function validateToolRecommendations(
  availableTools: readonly { readonly name: string }[],
  decision: StepExecutionDecision,
): void {
  const availableToolNames = new Set(availableTools.map((tool) => tool.name));
  const invalidToolNames = [
    ...decision.toolCatalog.availableToolNames,
    ...decision.toolCatalog.preferredToolNames,
  ].filter((name) => !availableToolNames.has(name));
  const omittedToolNames = [...availableToolNames].filter((name) => !decision.toolCatalog.availableToolNames.includes(name));
  if (invalidToolNames.length > 0 || omittedToolNames.length > 0) {
    throw new AppError(
      "INTERNAL_ERROR",
      "Step execution strategy recommended tools outside the current capability grant",
      500,
      {
        strategyId: decision.strategyId,
        invalidToolNames: [...new Set(invalidToolNames)],
        omittedToolNames,
      },
    );
  }
}

async function shouldUseFinalConvergence(
  predicate: AgentLoopOptions["shouldUseFinalConvergence"],
  context: ToolStepConvergenceContext,
): Promise<boolean> {
  if (predicate === undefined) return true;
  return await predicate(context);
}

function removeRejectedAssistantCandidate(messages: ModelMessage[], candidate: ModelMessage): void {
  const last = messages[messages.length - 1];
  if (last !== candidate || last.role !== "assistant") return;
  if ((last.toolCalls?.length ?? 0) > 0) return;
  messages.pop();
}

function rejectedToolCallsEvidenceMessage(
  rejectedCalls: readonly ModelToolCall[],
  outcomes: readonly ToolOutcome[],
): string {
  const outcomeByCallId = new Map(outcomes.map((outcome) => [outcome.call.id, outcome]));
  return toolRejectionEvidenceMessage(rejectedCalls.map(call => ({
    toolCallId: call.id, toolName: call.name,
    reason: outcomeByCallId.get(call.id)?.content ?? "Tool call was rejected during prepare",
    diagnostics: outcomeByCallId.get(call.id)?.diagnostics,
  })));
}

function isEmptyStopCompletion(response: ModelResponse): boolean {
  return response.toolCalls.length === 0
    && response.finishReason === "stop"
    && response.content.trim().length === 0;
}

async function evaluateToolStepConvergence(
  predicate: AgentLoopOptions["shouldConvergeAfterToolStep"],
  context: ToolStepConvergenceContext,
): Promise<ToolStepConvergenceDecision> {
  if (predicate === undefined) return { converge: false };
  const decision = await predicate(context);
  if (typeof decision === "boolean") return { converge: decision };
  return decision;
}

function selectStructuredToolCandidate(
  evidence: readonly AgentLoopToolEvidence[],
  allowDirectCandidate = true,
): StructuredToolCandidateSelection | undefined {
  const observations: StructuredToolCandidate[] = [];
  for (const item of evidence) {
    if (item.isError) continue;
    for (const record of candidateRecordsFromToolResult(item.result)) {
      const candidate = structuredCandidateFromRecord(record, item.toolCallId);
      if (candidate !== undefined) {
        // Command wrappers may expose the same structured stdout both nested
        // and top-level. One Tool call still represents one observation.
        observations.push(candidate);
        break;
      }
    }
  }
  if (observations.length === 0) return undefined;
  const mergedCandidate = mergeAppendableStructuredCandidates(observations);
  return {
    ...(allowDirectCandidate && (observations.length === 1 ? { directCandidate: observations[0] }
      : mergedCandidate === undefined ? {} : { directCandidate: mergedCandidate })),
    observations,
  };
}

const STRUCTURED_CANDIDATE_BLOCKING_ARTIFACT_EVIDENCE_KINDS = new Set([
  "artifact_path",
  "artifact_non_empty",
  "artifact_acceptance",
  "artifact_openable",
  "format_matches_request",
]);

function evidenceCompletionCandidateHasAcceptedArtifact(
  policy: RuntimeToolProgressPolicy | undefined,
  evidence: readonly AgentLoopToolEvidence[],
): boolean {
  if (policy === undefined) return false;
  const evidenceState = deriveRuntimeStepEvidenceState({ policy, evidence });
  return evidenceState?.workProduct.acceptanceRequired === true
    && evidenceState.workProduct.status === "accepted";
}

function structuredCandidateIsBlockedByPendingArtifactEvidence(
  policy: RuntimeToolProgressPolicy | undefined,
  evidence: readonly AgentLoopToolEvidence[],
): boolean {
  if (policy === undefined) return false;
  const evidenceState = deriveRuntimeStepEvidenceState({ policy, evidence });
  return evidenceState?.missingToolEvidenceKinds.some((kind) =>
    STRUCTURED_CANDIDATE_BLOCKING_ARTIFACT_EVIDENCE_KINDS.has(kind)
  ) === true;
}

function candidateRecordsFromToolResult(result: string): ReadonlyArray<Record<string, unknown>> {
  const direct = parseJsonRecord(result);
  if (direct === undefined) return [];
  const records: Record<string, unknown>[] = [direct];
  if (
    "exitCode" in direct
    && direct.exitCode !== 0
    && direct.exitCode !== null
  ) {
    return records;
  }
  if (typeof direct.stdout === "string") {
    const stdout = parseJsonRecord(direct.stdout);
    if (stdout !== undefined) records.unshift(stdout);
  }
  return records;
}

function structuredCandidateFromRecord(
  record: Record<string, unknown>,
  sourceToolCallId: string,
): StructuredToolCandidate | undefined {
  const wrapperSchema = typeof record.schema === "string" ? record.schema : undefined;
  const sourceSchema = typeof record.sourceSchema === "string" ? record.sourceSchema : undefined;
  const schema = sourceSchema ?? wrapperSchema;
  const deliveryCandidate = isPlainRecord(record.deliveryCandidate) ? record.deliveryCandidate : undefined;
  const output = typeof deliveryCandidate?.output === "string"
    ? deliveryCandidate.output
    : (typeof record.delivery_markdown === "string" ? record.delivery_markdown : undefined);
  if (output === undefined || output.trim().length === 0) return undefined;
  const aggregation = structuredCandidateAggregation(deliveryCandidate?.aggregation);
  const userVisibleOutput = appendDeliveryCandidateCaveats(normalizeDeliveryCandidate({
    output,
    evidenceKinds: {
      satisfied: evidenceReceiptKinds(record, "satisfied"),
      caveated: evidenceReceiptKinds(record, "caveated"),
      failed: evidenceReceiptKinds(record, "failed"),
    },
    caveats: evidenceReceiptCaveats(record),
    sourceToolCallIds: [sourceToolCallId],
  }));
  const projectionSource = record.assessmentProjection
    ?? record.assessment_summary
    ?? {
      schema,
      sourceToolCallId,
      deliveryCharacters: userVisibleOutput.output.length,
    };
  return {
    deliveryCandidate: userVisibleOutput,
    projection: JSON.stringify({
      structuredToolCandidate: projectionSource,
      sourceToolCallId,
      ...(schema === undefined ? {} : { schema }),
      ...(sourceSchema === undefined ? {} : { sourceSchema }),
      ...(wrapperSchema === undefined || wrapperSchema === schema ? {} : { wrapperSchema }),
      deliveryCandidate: userVisibleOutput,
    }),
    observation: JSON.stringify({
      sourceToolCallId,
      ...(schema === undefined ? {} : { schema }),
      structuredObservation: projectionSource,
      deliveryCharacters: userVisibleOutput.output.length,
    }),
    sourceToolCallId,
    sourceToolCallIds: [sourceToolCallId],
    ...(schema === undefined ? {} : { schema }),
    ...(aggregation === undefined ? {} : { aggregation }),
  };
}

function structuredCandidateAggregation(value: unknown): StructuredCandidateAggregation | undefined {
  if (!isPlainRecord(value)) return undefined;
  if (value.mergeStrategy !== "append_markdown") return undefined;
  const groupId = typeof value.groupId === "string" ? value.groupId.trim() : "";
  const partIndex = value.partIndex;
  const partCount = value.partCount;
  if (
    groupId.length === 0
    || typeof partIndex !== "number"
    || typeof partCount !== "number"
    || !Number.isSafeInteger(partIndex)
    || !Number.isSafeInteger(partCount)
    || partIndex < 1
    || partCount < 2
    || partIndex > partCount
  ) return undefined;
  return { groupId, partIndex, partCount, mergeStrategy: "append_markdown" };
}

function mergeAppendableStructuredCandidates(
  candidates: readonly StructuredToolCandidate[],
): StructuredToolCandidate | undefined {
  const aggregation = candidates[0]?.aggregation;
  if (aggregation === undefined || candidates.length !== aggregation.partCount) return undefined;
  if (!candidates.every((candidate) =>
    candidate.aggregation?.mergeStrategy === aggregation.mergeStrategy
    && candidate.aggregation.groupId === aggregation.groupId
    && candidate.aggregation.partCount === aggregation.partCount
  )) return undefined;
  const ordered = [...candidates].sort((left, right) =>
    (left.aggregation?.partIndex ?? 0) - (right.aggregation?.partIndex ?? 0),
  );
  if (!ordered.every((candidate, index) => candidate.aggregation?.partIndex === index + 1)) return undefined;
  const sourceToolCallIds = ordered.flatMap((candidate) => candidate.sourceToolCallIds);
  const schema = ordered.every((candidate) => candidate.schema === ordered[0]?.schema)
    ? ordered[0]?.schema
    : undefined;
  const deliveryCandidate = normalizeDeliveryCandidate({
    output: ordered.map((candidate) => candidate.deliveryCandidate.output).join("\n\n"),
    evidenceKinds: {
      satisfied: ordered.flatMap((candidate) => candidate.deliveryCandidate.evidenceKinds.satisfied),
      caveated: ordered.flatMap((candidate) => candidate.deliveryCandidate.evidenceKinds.caveated),
      failed: ordered.flatMap((candidate) => candidate.deliveryCandidate.evidenceKinds.failed),
    },
    caveats: ordered.flatMap((candidate) => candidate.deliveryCandidate.caveats),
    sourceToolCallIds,
  });
  return {
    deliveryCandidate,
    projection: JSON.stringify({
      structuredToolCandidates: ordered.map((candidate) => JSON.parse(candidate.projection)),
      aggregation,
      deliveryCandidate,
    }),
    observation: JSON.stringify({ aggregation, sourceToolCallIds, deliveryCharacters: deliveryCandidate.output.length }),
    sourceToolCallId: sourceToolCallIds[0]!,
    sourceToolCallIds,
    ...(schema === undefined ? {} : { schema }),
  };
}

function structuredObservationSynthesisDirective(
  observations: readonly StructuredToolCandidate[],
  rejectionFeedback?: string,
  allowComplementaryAcquisition = false,
): string {
  return [
    "<runtime_structured_observation_synthesis>",
    "Structured tool observations were produced for this Plan step. They establish source evidence; their fixed rendering does not determine the requested answer.",
    "Synthesize one standalone answer for the original user goal, preserving its requested fields, distinctions, scope, time, and output form. Use all relevant observations; do not select the last tool result merely because it completed last.",
    "Do not substitute a source table for a requested explanation or conclusion. When the user requests records, a complete list, or a table, preserve that form and the requested coverage instead of reducing it to a short summary.",
    "Lead with the supported answer to the requested question. Separate supported facts from missing or conflicting facts, cite their source and available data date, and never substitute a nearby field or an assumed equivalence for a requested fact. A retrieval date is not proof that the source facts are current.",
    "A zero-result observation applies only to its own query or scope. It cannot justify a global no-result conclusion while another observation has matching results.",
    allowComplementaryAcquisition
      ? "Check which requested facts the observations actually establish. For missing, stale or conflicting facts, use the available authorized sources to acquire complementary evidence before answering. Reuse already committed Results; do not repeat successful acquisition or substitute a caveat for a fact you can still verify."
      : "State differing query scopes and any unresolved conflict explicitly. Use the canonical tool results for exact fields; when an exact value is omitted from the prompt projection, use only a bounded evidence-observation Tool exposed on this turn. Do not invent facts or call production/source-acquisition Tools.",
    "Observation summaries:",
    JSON.stringify(observations.map((candidate) => JSON.parse(candidate.observation))),
    ...(rejectionFeedback === undefined ? [] : ["Repair the previously rejected delivery using this assessment feedback:", rejectionFeedback]),
    "</runtime_structured_observation_synthesis>",
  ].join("\n");
}

function evidenceReceiptKinds(record: Record<string, unknown>, kind: "satisfied" | "caveated" | "failed"): string[] {
  const receipt = isPlainRecord(record.evidenceReceipt) ? record.evidenceReceipt : undefined;
  const kinds = isPlainRecord(receipt?.evidenceKinds) ? receipt.evidenceKinds : undefined;
  return Array.isArray(kinds?.[kind]) ? kinds[kind].filter((item): item is string => typeof item === "string") : [];
}

function evidenceReceiptCaveats(record: Record<string, unknown>): string[] {
  const receipt = isPlainRecord(record.evidenceReceipt) ? record.evidenceReceipt : undefined;
  return Array.isArray(receipt?.caveats)
    ? receipt.caveats.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter((item) => item.length > 0)
    : [];
}

function projectStructuredCandidateEvidence(
  evidence: readonly AgentLoopToolEvidence[],
  candidate: StructuredToolCandidate,
): readonly AgentLoopToolEvidence[] {
  return evidence.map((item) => {
    if (!candidate.sourceToolCallIds.includes(item.toolCallId)) return item;
    return {
      ...item,
      result: candidate.projection,
    };
  });
}

/**
 * A model frame needs a decision projection only when this Run admitted a
 * Step-level semantic contract or has work-product facts to interpret. The
 * candidate assessor still reduces generic Tool facts below; emitting an
 * otherwise empty frame would merely perturb prompt compaction.
 */
function shouldProjectCurrentDecisionView(input: {
  readonly context?: CurrentDecisionContext;
  readonly stepSemanticFrame?: AgentLoopOptions["stepSemanticFrame"];
  readonly evidence?: RuntimeStepEvidenceState;
  readonly workProducts?: CurrentDecisionWorkProductFacts;
}): boolean {
  if (input.context !== undefined || input.stepSemanticFrame !== undefined || input.evidence !== undefined) return true;
  if (input.workProducts === undefined) return false;
  return (input.workProducts.admittedDeliveryTargets?.length ?? 0) > 0
    || input.workProducts.observations.objects.length > 0
    || input.workProducts.observations.operations.length > 0
    || input.workProducts.semantics.declarations.length > 0
    || input.workProducts.semantics.issues.length > 0;
}

function executionFeedbackDirective(input: {
  readonly suppressLegacyWorkProductProjection?: boolean;
  readonly latestToolEvidence: readonly AgentLoopToolEvidence[];
  readonly toolEvidence: readonly AgentLoopToolEvidence[];
  readonly progressPolicy?: RuntimeToolProgressPolicy;
}): string | undefined {
  if (input.latestToolEvidence.length === 0) return undefined;
  const stepEvidenceState = deriveRuntimeStepEvidenceState({
    policy: input.progressPolicy,
    evidence: input.toolEvidence,
  });
  const recentFailures = (input.suppressLegacyWorkProductProjection ? input.latestToolEvidence : input.toolEvidence)
    .filter((item) => item.isError);
  const lines = [
    "<runtime_execution_feedback>",
    "Recent tool results:",
  ];
  if (stepEvidenceState !== undefined && input.suppressLegacyWorkProductProjection !== true) {
    lines.push(
      "<runtime_step_semantic_state>",
      JSON.stringify(stepEvidenceState),
      "</runtime_step_semantic_state>",
    );
  }
  for (const item of input.latestToolEvidence.slice(-6)) {
    lines.push(`- ${summarizeToolEvidenceForDirective(item)}`);
  }
  if (recentFailures.length > 0) {
    lines.push("Recent failures by phase:");
    for (const item of recentFailures.slice(-4)) {
      lines.push(`- ${summarizeToolFailureForDirective(item)}`);
    }
    const distinctFailurePhases = [...new Set(recentFailures.map((item) => item.failurePhase ?? "unknown"))];
    if (distinctFailurePhases.length > 1) {
      lines.push("These failures span multiple phases. Do not keep replaying the same command shape; switch subgoal or tool family.");
    }
  }
  lines.push("</runtime_execution_feedback>");
  return lines.join("\n");
}

function executionFailureDirective(result: ExecutionGuardResult): string {
  const summary = result.summary;
  return [
    "<runtime_execution_failure_guard>",
    `Current execution state: ${result.state.toUpperCase()}`,
    ...(summary.gapId === undefined ? [] : [`Current gap: ${summary.gapId}`]),
    `Total execution failures: ${summary.totalFailures}`,
    `Same operation failures: ${summary.sameOperationFailures}`,
    `Same failure family count: ${summary.sameFailureFamilyCount}`,
    `Failure class: ${result.failureClass}`,
    ...(summary.quarantinedOperationFingerprints.length === 0 ? [] : [`Quarantined operations: ${summary.quarantinedOperationFingerprints.join(", ")}`]),
    "Do not repeat a quarantined operation. Inspect the committed Result and any file changes, then change the actual execution approach or submit an honest incomplete candidate.",
    "Runtime blocks only an exact repeat of a quarantined operation; any different operation is allowed. A renamed script or changed arguments does not reset the failure budget by itself, and an unrelated successful command does not either.",
    `Reason: ${result.reason}`,
    "</runtime_execution_failure_guard>",
  ].join("\n");
}

async function emitExecutionGuardObservation(
  emit: RuntimeEventSink,
  step: number,
  outcome: ToolOutcome,
  guardResult: ExecutionGuardResult | undefined,
): Promise<void> {
  if (guardResult === undefined || outcome.failurePhase === "runtime") return;
  const failed = outcome.isError || outcome.operationStatus === "failed" || outcome.operationStatus === "unknown";
  if (!failed && !(guardResult.materialProgress && guardResult.summary.failedToolCallIds.length > 0)) return;
  const summary = guardResult.summary;
  const data = {
    schema: "agentloop.executionFailure/v1",
    step,
    toolCallId: outcome.call.id,
    toolName: outcome.call.name,
    failurePhase: outcome.failurePhase,
    invocationStatus: outcome.invocationStatus,
    operationStatus: outcome.operationStatus,
    ...(summary.stepId === undefined ? {} : { stepId: summary.stepId }),
    ...(summary.gapId === undefined ? {} : { gapId: summary.gapId }),
    state: guardResult.state,
    decision: guardResult.decision,
    operationFingerprint: guardResult.operationFingerprint,
    failureFamilyFingerprint: guardResult.failureFamilyFingerprint,
    failureClass: guardResult.failureClass,
    materialProgress: guardResult.materialProgress,
    sameOperationFailures: summary.sameOperationFailures,
    sameFailureFamilyCount: summary.sameFailureFamilyCount,
    totalFailures: summary.totalFailures,
    failedToolCallIds: summary.failedToolCallIds,
    compactionCountSinceLastProgress: summary.compactionCountSinceLastProgress,
    reason: guardResult.reason,
  };
  await emit({ type: failed ? "execution.failure_observed" : "execution.failure_circuit_recovered", data });
}

function summarizeToolEvidenceForDirective(item: AgentLoopToolEvidence): string {
  const parsed = parseJsonRecord(item.result);
  const details: string[] = [];
  let commandFailed = false;
  if (item.failurePhase !== undefined) details.push(`phase=${item.failurePhase}`);
  if (parsed !== undefined) {
    const exitCode = parsed.exitCode;
    if (typeof exitCode === "number" || exitCode === null) {
      details.push(`exitCode=${String(exitCode)}`);
      commandFailed = typeof exitCode === "number" && exitCode !== 0;
    }
    const fileChanges = summarizeFileChanges(parsed.fileChanges);
    if (fileChanges.length > 0) details.push(`fileChanges=${fileChanges.join(",")}`);
    const stdout = shortStringField(parsed, "stdout");
    if (stdout !== undefined) details.push(`stdout="${stdout}"`);
    const stderr = shortStringField(parsed, "stderr");
    if (stderr !== undefined) details.push(`stderr="${stderr}"`);
    const computationEvidenceError = shortStringField(parsed, "computationEvidenceError");
    if (computationEvidenceError !== undefined) details.push(`computationEvidenceError="${computationEvidenceError}"`);
    const workflowEvidenceError = shortStringField(parsed, "workflowEvidenceError");
    if (workflowEvidenceError !== undefined) details.push(`workflowEvidenceError="${workflowEvidenceError}"`);
    const computationObservation = isPlainRecord(parsed.computationObservation) ? parsed.computationObservation : undefined;
    const binding = computationObservation !== undefined && isPlainRecord(computationObservation.binding)
      ? computationObservation.binding
      : undefined;
    if (binding !== undefined && binding.status === "unverified") {
      details.push(`computationBinding=unverified declared=${truncateForDirective(JSON.stringify(binding.declaredInputPaths ?? []), 900)} observed=${truncateForDirective(JSON.stringify(binding.observedInputRefs ?? []), 900)}`);
    }
    const path = shortStringField(parsed, "path");
    if (path !== undefined) details.push(`path=${path}`);
    const diagnostics = parsed.diagnostics;
    if (Array.isArray(diagnostics) && diagnostics.length > 0) {
      details.push(`diagnostics=${truncateForDirective(JSON.stringify(diagnostics), 700)}`);
    }
  } else {
    details.push(`result="${truncateForDirective(item.result, 180)}"`);
  }
  if (details.length === 0) details.push(`result="${truncateForDirective(item.result, 180)}"`);
  return [
    item.isError || commandFailed ? "failed" : "succeeded",
    `toolCallId=${item.toolCallId}`,
    `tool=${item.invokedToolName ?? item.toolName}`,
    ...(item.invokedToolName && item.resultRef ? [`resultId=${item.resultRef.resultId}`] : []),
    details.join(" "),
  ].join(" ");
}

function summarizeToolFailureForDirective(item: AgentLoopToolEvidence): string {
  const phase = item.failurePhase === undefined ? "unknown" : item.failurePhase;
  const reason = truncateForDirective(item.result.replace(/\s+/g, " "), 160);
  return `phase=${phase} tool=${item.toolName} toolCallId=${item.toolCallId} reason="${reason}"`;
}

function summarizeFileChanges(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const changes: string[] = [];
  for (const change of value.slice(0, 8)) {
    if (!isPlainRecord(change)) continue;
    const path = typeof change.path === "string" ? change.path : undefined;
    const changeType = typeof change.changeType === "string" ? change.changeType : undefined;
    if (path === undefined || changeType === undefined) continue;
    changes.push(`${changeType}:${truncateForDirective(path, 80)}`);
  }
  if (value.length > changes.length) changes.push(`and_${value.length - changes.length}_more`);
  return changes;
}

function shortStringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  return truncateForDirective(trimmed.replace(/\s+/g, " "), 180);
}

function truncateForDirective(value: string, maxCharacters: number): string {
  if (value.length <= maxCharacters) return value;
  return `${value.slice(0, Math.max(0, maxCharacters - 3))}...`;
}

function parseJsonRecord(value: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(value);
    return isPlainRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

interface StreamingDispatchContext {
  readonly filterDiagnostic?: Record<string,unknown>;
  readonly excluded: ReadonlySet<string>;
  readonly model: ModelAdapter;
  readonly invocation: ModelInvocation;
  readonly protectedRuntimeContext?: import("./internal-runtime-markup.ts").RuntimeContextProvenance;
  readonly emit: RuntimeEventSink;
  readonly step: number;
  readonly contextRevision: number;
  readonly contextEpoch: number;
  readonly runtimePromptAugmentationIds: readonly string[];
  readonly signal: AbortSignal | undefined;
  readonly grant: CapabilityGrant;
  readonly prepare: (call: ModelToolCall) => PreparedToolCall;
  readonly maxToolResultCharacters: number;
  readonly maxParallelToolCalls: number;
  readonly actionTracker: AgentLoopOptions["actionTracker"];
  readonly toolCallLimits: ReadonlyMap<string, number>;
  readonly priorToolCallCounts: ReadonlyMap<string, number>;
  readonly allowEarlyDispatch: boolean;
  readonly beforeExecute?: (call: ModelToolCall, request?: ObservationRequest) => ExecutionGuardResult;
}

/**
 * Prefer the model adapter's streaming path. As each tool call's arguments
 * complete (`tool_call_ready`), the call is durably committed through
 * `assistant.tool_call.committed` and admitted through the same bounded,
 * exclusive-aware scheduler as non-streamed calls while the remainder of the
 * provider stream is still being consumed.
 * Resolves to the same aggregated ModelResponse; the caller still emits the
 * full `assistant.committed` checkpoint after this resolves.
 */
async function completeWithStreamingAndDispatch(
  context: StreamingDispatchContext,
  earlyOutcomes: Map<string, ToolOutcome>,
): Promise<ModelResponse> {
  const schedule = createPreparedToolScheduler(context.grant, context.step, context.emit, context.signal,
    context.maxToolResultCharacters, context.maxParallelToolCalls, context.actionTracker, context.beforeExecute);
  const dispatches: Array<Promise<void>> = [];
  // Normalize and prepare in source order, without blocking consumption of the
  // provider stream or waiting for earlier Tool effects to finish.
  let preparationTail = Promise.resolve();
  const track = (dispatch: Promise<void>): void => {
    dispatches.push(dispatch);
    // Observe failures immediately, then drain every admitted operation before
    // propagating them at the turn boundary.
    void dispatch.catch(() => undefined);
  };
  const readyCalls = new Map<string, ModelToolCall>();
  const earlyAdmittedCalls = new Map<string, number>();

  const dispatchEarly = (call: ModelToolCall): void => {
    const limit = context.excluded.has(call.name) ? undefined : context.toolCallLimits.get(call.name);
    const priorCalls = context.priorToolCallCounts.get(call.name) ?? 0;
    const admittedCalls = earlyAdmittedCalls.get(call.name) ?? 0;
    if (limit !== undefined && priorCalls + admittedCalls >= limit) {
      const message = `Tool call limit reached for ${call.name}: at most ${limit} call(s) are allowed for this Plan step`;
      track((async () => {
        await context.emit({
          type: "tool.rejected",
          data: {
            step: context.step,
            toolCallId: call.id,
            toolName: call.name,
            reason: message,
            invocationStatus: "rejected",
            operationStatus: "unknown",
            isError: true,
            failurePhase: "runtime",
          },
        });
        earlyOutcomes.set(call.id, {
          call,
          content: message,
          invocationStatus: "rejected",
          operationStatus: "unknown",
          isError: true,
          failurePhase: "runtime",
        });
      })());
      return;
    }
    earlyAdmittedCalls.set(call.name, admittedCalls + 1);
    const prepared = preparationTail.then(async (): Promise<PreparedEntry> => {
      let entry: PreparedEntry;
      try {
        const normalizedCall = call;
        if (context.excluded.has(call.name)) context.prepare(call);
        const guard = context.beforeExecute?.(normalizedCall);
        if (guard !== undefined && guard.decision !== "continue") {
          await context.emit({
            type: "tool.rejected",
            data: {
              step: context.step,
              toolCallId: normalizedCall.id,
              toolName: normalizedCall.name,
              reason: guard.reason,
              invocationStatus: "rejected",
              operationStatus: "unknown",
              isError: true,
              failurePhase: "runtime",
              executionFailure: {
                schema: "agentloop.executionFailure/v1",
                operationFingerprint: guard.operationFingerprint,
                failureFamilyFingerprint: guard.failureFamilyFingerprint,
                state: guard.state,
                decision: guard.decision,
                stepId: guard.summary.stepId,
                gapId: guard.summary.gapId,
              },
            },
          });
          entry = { kind: "blocked", call: normalizedCall, message: guard.reason, guard };
          return entry;
        }
        const value = context.prepare(normalizedCall);
        await context.emit({
          type: "tool.planned",
          data: {
            step: context.step,
            toolCallId: normalizedCall.id,
            toolName: normalizedCall.name,
            arguments: value.tool.executionDelegate === undefined ? normalizedCall.arguments : value.input,
            ...(value.tool.executionDelegate === undefined ? {} : { invocationArguments: normalizedCall.arguments }),
            replaySafe: value.tool.replaySafe,
          },
        });
        entry = { kind: "ready", value };
      } catch (error) {
        const message = publicErrorMessage(error);
        await context.emit({
          type: "tool.rejected",
          data: {
            step: context.step,
            toolCallId: call.id,
            toolName: call.name,
            reason: message,
            ...publicErrorDetails(error),
            invocationStatus: "rejected",
            operationStatus: "unknown",
            isError: true,
            failurePhase: "prepare",
          },
        });
        entry = { kind: "rejected", call, message, diagnostics: publicErrorDetails(error) };
      }
      return entry;
    });
    preparationTail = prepared.then(() => undefined, () => undefined);
    track(prepared.then(schedule).then((outcome) => {
      earlyOutcomes.set(call.id, outcome);
    }));
  };

  let response: ModelResponse;
  try {
    response = await completeWithStreaming({
      model: context.model,
      invocation: context.invocation,
      protectedRuntimeContext: context.protectedRuntimeContext,
      emit: context.emit,
      signal: context.signal,
      base: {
        phase: "execution",
        step: context.step,
        contextRevision: context.contextRevision,
        contextEpoch: context.contextEpoch,
        runtimePromptAugmentationIds: context.runtimePromptAugmentationIds,
        ...(context.filterDiagnostic ? {modelToolFilter:context.filterDiagnostic} : {}),
      },
      onToolCallReady: async (call) => {
        // Candidate-enabled batches are committed only after the complete
        // response passes exclusivity validation. An early native checkpoint
        // here would leave rejected controls/effects as unfinished actions.
        if (context.invocation.tools.some(tool => tool.name === "submit_step_candidate" || tool.name === WORK_TRANSITION_TOOL.name)) return;
        // When the turn was dispatched without tools (convergence) any tool call is
        // model misbehaviour and is never executed, so skip both commit and dispatch.
        if (context.invocation.tools.length === 0) return;
        assertToolCallBatch([call]);
        const previous = readyCalls.get(call.id);
        if (previous) { assertSameToolCall(previous, call); return; }
        readyCalls.set(call.id, structuredClone(call));
        await context.emit({
          type: "assistant.tool_call.committed",
          data: {
            step: context.step,
            toolCallId: call.id,
            name: call.name,
            arguments: call.arguments,
          },
        });
        await context.emit({
          type: "model.stream.awaiting_completion",
          data: {
            phase: "execution",
            step: context.step,
            toolCallId: call.id,
            toolName: call.name,
          },
        });
        if (!context.allowEarlyDispatch) return;
        dispatchEarly(call);
      },
    });
  } catch (error) {
    await settleToolDispatches(dispatches);
    const recoveredCalls = [...readyCalls.values()].filter((call) => earlyOutcomes.get(call.id)?.failurePhase !== "prepare");
    if (!isRecoverableToolReadyStreamAbort(error) || recoveredCalls.length === 0) throw error;
    await context.emit({
      type: "model.stream.tool_ready_recovered",
      data: {
        phase: "execution",
        step: context.step,
        toolCallIds: recoveredCalls.map((call) => call.id),
        reason: "stream_idle_timeout",
      },
    });
    return { content: "", finishReason: "tool_calls", toolCalls: recoveredCalls };
  }

  await settleToolDispatches(dispatches);
  assertToolCallBatch(response.toolCalls);
  const finalCalls = new Map(response.toolCalls.map(call => [call.id, call]));
  for (const ready of readyCalls.values()) {
    const final = finalCalls.get(ready.id);
    if (final) assertSameToolCall(ready, final);
    else if (earlyOutcomes.has(ready.id)) throw new AppError("MODEL_ERROR", "Executed stream call is absent from the final response", 502,
      { reason: "missing_executed_tool_call", toolCallId: ready.id });
  }
  return response;
}

function isRecoverableToolReadyStreamAbort(error: unknown): boolean {
  if (!(error instanceof AppError) || error.code !== "MODEL_ERROR") return false;
  const reason = error.details?.abortReason;
  return reason === "stream_idle_timeout" || reason === "stream_wall_timeout";
}

async function executePreparedSchedule(
  entries: readonly PreparedEntry[],
  grant: CapabilityGrant,
  step: number,
  emit: RuntimeEventSink,
  signal: AbortSignal | undefined,
  maxCharacters: number,
  concurrency: number,
  actionTracker: AgentLoopOptions["actionTracker"],
  beforeExecute?: (call: ModelToolCall, request?: ObservationRequest) => ExecutionGuardResult,
): Promise<ToolOutcome[]> {
  const schedule = createPreparedToolScheduler(grant, step, emit, signal, maxCharacters, concurrency, actionTracker, beforeExecute);
  return settleToolDispatches(entries.map(schedule));
}

async function settleToolDispatches<T>(dispatches: readonly Promise<T>[]): Promise<T[]> {
  const settled = await Promise.allSettled(dispatches);
  return settled.map((item) => {
    if (item.status === "rejected") throw item.reason;
    return item.value;
  });
}

function createPreparedToolScheduler(
  grant: CapabilityGrant,
  step: number,
  emit: RuntimeEventSink,
  signal: AbortSignal | undefined,
  maxCharacters: number,
  concurrency: number,
  actionTracker: AgentLoopOptions["actionTracker"],
  beforeExecute?: (call: ModelToolCall, request?: ObservationRequest) => ExecutionGuardResult,
): (entry: PreparedEntry) => Promise<ToolOutcome> {
  const scheduler = new OrderedExecutionScheduler(Math.max(1, concurrency));
  return (entry) => scheduler.schedule(entry.kind === "ready" ? entry.value.tool.executionMode : "parallel", () =>
    executePrepared(entry, grant, step, emit, signal, maxCharacters, actionTracker, beforeExecute));
}

async function executePrepared(
  entry: PreparedEntry,
  grant: CapabilityGrant,
  step: number,
  emit: RuntimeEventSink,
  signal: AbortSignal | undefined,
  maxCharacters: number,
  actionTracker: AgentLoopOptions["actionTracker"],
  beforeExecute?: (call: ModelToolCall, request?: ObservationRequest) => ExecutionGuardResult,
): Promise<ToolOutcome> {
  if (entry.kind === "rejected") {
    return {
      call: entry.call,
      content: entry.message,
      invocationStatus: "rejected",
      operationStatus: "unknown",
      isError: true,
      failurePhase: "prepare",
      diagnostics: entry.diagnostics,
    };
  }
  if (entry.kind === "blocked") {
    await emit({
      type: "execution.failure_circuit_opened",
      data: {
        schema: "agentloop.executionFailure/v1",
        step,
        toolCallId: entry.call.id,
        toolName: entry.call.name,
        stepId: entry.guard.summary.stepId,
        gapId: entry.guard.summary.gapId,
        state: entry.guard.state,
        decision: entry.guard.decision,
        failureClass: entry.guard.failureClass,
        operationFingerprint: entry.guard.operationFingerprint,
        failureFamilyFingerprint: entry.guard.failureFamilyFingerprint,
        sameOperationFailures: entry.guard.summary.sameOperationFailures,
        sameFailureFamilyCount: entry.guard.summary.sameFailureFamilyCount,
        totalFailures: entry.guard.summary.totalFailures,
        failedToolCallIds: entry.guard.summary.failedToolCallIds,
        reason: entry.guard.reason,
        materialProgress: entry.guard.materialProgress,
      },
    });
    return {
      call: entry.call,
      content: entry.message,
      invocationStatus: "rejected",
      operationStatus: "unknown",
      isError: true,
      failurePhase: "runtime",
      executionGuard: entry.guard,
    };
  }
  const { call, tool, input } = entry.value;
  const productionTargets = tool.productionTargets?.(input);
  let capturedGuard: ExecutionGuardResult | undefined;
  let operationReturned = false;
  let committedResultRef: RuntimeResultRef | undefined;
  try {
    const guard = beforeExecute?.(call);
    if (guard !== undefined && guard.decision !== "continue") {
      return executePrepared({ kind: "blocked", call, message: guard.reason, guard }, grant, step, emit, signal, maxCharacters, actionTracker, undefined);
    }
    throwIfAborted(signal);
    // This is the observable side-effect boundary. The Tool still only
    // produces facts; Runtime action tracking owns dispatch and commit state.
    await emit({
      type: "tool.effect_pending",
      data: { step, toolCallId: call.id, toolName: call.name, replaySafe: tool.replaySafe },
    });
    await emit({
      type: "tool.dispatched",
      data: { step, toolCallId: call.id, toolName: call.name, replaySafe: tool.replaySafe },
    });
    const execute = async (execution?: ToolReceipt['execution']): Promise<unknown> => entry.value.execute({ grant, signal,
      ...(execution ? { execution } : {}),
      beforeObservation: request => {
        capturedGuard = beforeExecute?.(call, request);
        if (capturedGuard && capturedGuard.decision !== "continue") throw new AppError("TOOL_POLICY_DENIED", capturedGuard.reason, 409);
      } });
    const tracked = actionTracker === undefined
      ? { value: await execute() }
      : await actionTracker.executeToolCall({
        step,
        toolCallId: call.id,
        toolName: call.name,
        replaySafe: tool.replaySafe,
        publishesRuntimeResult: tool.publishesRuntimeResult !== false,
        timeoutMs: tool.executionTimeoutMs?.(input) ?? tool.timeoutMs,
      }, execute);
    const value = tracked.value;
    operationReturned = true;
    committedResultRef = tracked.resultRef;
    const runtimeObservation = (tool.observation === undefined || value === null || typeof value !== "object"
      ? undefined : parseRuntimeObservation((value as Record<string, unknown>).runtimeObservation)) ?? unknownObservation();
    const operationOutcome = classifyToolOperationOutcome(value);
    const loadedSkill = operationOutcome.status === "succeeded" && !signal?.aborted
      ? tool.loadedSkillIdentity?.(input) : undefined;
    const skillActivation = loadedSkill === undefined || !grant.allowedSkillIds.has(loadedSkill.id) ? undefined : {
      schema: "agentloop.skillActivation/v1",
      transitionMode: "ensure",
      skillId: loadedSkill.id, contentHash: loadedSkill.contentHash, packageHash: loadedSkill.package?.packageHash,
      actorUserId: grant.actorUserId, runId: grant.runId, planId: grant.planId, stepId: grant.stepId,
      retainedSkills: (tool.retainedSkillIdentities?.(input) ?? []).map(skill => ({
        skillId: skill.id, contentHash: skill.contentHash, packageHash: skill.package?.packageHash,
      })),
    };
    const canonicalContent = serializeRuntimeResult(value).content;
    // The transcript/evidence retain the same original command Result. Only
    // ContextAssembler projects its streams for a model invocation.
    if (call.name === "read_result") await emit({ type: "context.history.read", data: {
      phase: "execution", origin: "execution_model_read", step, toolCallId: call.id, toolName: call.name,
      runId: grant.runId, planId: grant.planId, stepId: grant.stepId,
      selection: typeof call.arguments === "object" && call.arguments !== null ? Object.fromEntries(
        ["resultId", "view", "toolCallId", "assistantEventSeq", "pointer", "characterOffset", "characterLimit", "offset", "limit"]
          .filter(key => (call.arguments as Record<string, unknown>)[key] !== undefined)
          .map(key => [key, (call.arguments as Record<string, unknown>)[key]])) : undefined,
      resultId: typeof call.arguments === "object" && call.arguments !== null ? (call.arguments as Record<string, unknown>).resultId : undefined,
      view: typeof call.arguments === "object" && call.arguments !== null ? (call.arguments as Record<string, unknown>).view ?? "result" : "result",
      characters: canonicalContent.length, sha256: createHash("sha256").update(canonicalContent).digest("hex"),
    } });
    const toolReceipt = createToolReceipt({ toolCallId: call.id, toolName: call.name,
      invocationStatus: "completed", operation: operationOutcome, value,
      ...('execution' in tracked && tracked.execution ? { execution: tracked.execution } : {}),
      ...(tracked.resultRef ? { result: { ref: tracked.resultRef,
        sha256: createHash("sha256").update(canonicalContent).digest("hex"), characters: canonicalContent.length } } : {}) });
    const content = projectToolReceipt(serializeToolResult(value,
      isCommandResult(value) ? Number.POSITIVE_INFINITY : tool.maxResultCharacters ?? maxCharacters,
      tracked.resultRef), toolReceipt);
    const operationFailed = operationOutcome.status === "failed";
    const metrics = toolEvidenceMetrics(call.name, canonicalContent);
    await emit({
      type: "tool.result_committed",
      data: {
        toolReceipt,
        ...(runtimeObservation === undefined ? {} : { runtimeObservation }),
        step,
        toolCallId: call.id,
        toolName: call.name,
        invocationStatus: "completed",
        operationStatus: operationOutcome.status,
        ...(operationOutcome.exitCode === undefined ? {} : { exitCode: operationOutcome.exitCode }),
        isError: operationFailed,
        ...(operationFailed ? { failurePhase: "operation" } : {}),
        ...toolResultCommitSummary(canonicalContent),
        ...(tracked.resultRef === undefined ? {} : { resultRef: tracked.resultRef }),
        ...metrics,
      },
    });
    await emit({
      type: "tool.completed",
      data: {
        toolReceipt,
        ...(runtimeObservation === undefined ? {} : { runtimeObservation }),
        step,
        toolCallId: call.id,
        toolName: call.name,
        result: canonicalContent,
        ...(skillActivation === undefined ? {} : { skillActivation }),
        ...(tracked.resultRef === undefined ? {} : { resultRef: tracked.resultRef }),
        invocationStatus: "completed",
        operationStatus: operationOutcome.status,
        ...(operationOutcome.exitCode === undefined ? {} : { exitCode: operationOutcome.exitCode }),
        isError: operationFailed,
        ...(operationFailed ? { failurePhase: "operation" } : {}),
        ...metrics,
      },
    });
    return {
      call,
      content, productionTargets, capabilities: tool.capabilities,
      ...(tracked.resultRef && (tool.requiredResultInputs || tool.workspaceOutput === "result_file") ? { committedValue: value } : {}),
      toolReceipt,
      ...(runtimeObservation === undefined ? {} : { runtimeObservation }),
      invocationStatus: "completed",
      operationStatus: operationOutcome.status,
      ...(operationOutcome.exitCode === undefined ? {} : { exitCode: operationOutcome.exitCode }),
      isError: operationFailed,
      ...(operationFailed ? { failurePhase: "operation" as const } : {}),
      ...(tracked.resultRef === undefined ? {} : { resultRef: tracked.resultRef }),
    };
  } catch (error) {
    // The operation has already returned (and an Action may have committed its
    // Result). A projection/event handoff failure cannot become a tool failure
    // or allow a new model turn to redispatch that operation.
    if (operationReturned) throw new AppError("TOOL_EXECUTION_ERROR", "Tool result handoff failed after execution; recover the existing result", 503,
      { reason: "tool_result_handoff_failed", toolCallId: call.id, toolName: call.name,
        ...(committedResultRef ? { resultRef: committedResultRef } : {}), executionReturned: true });
    if (error instanceof AppError && ["read_capacity_insufficient", "necessary_item_exceeds_capacity"].includes(String(error.details?.reason))) {
      // Deterministic capacity rejection is a Runtime boundary, not an
      // invitation to spend another model turn repeating the same read.
      throw new AppError("MODEL_ERROR", "Necessary read cannot fit the admitted context; batch the required input or select a larger model window", 413, {
        ...error.details, inputBudgetExceeded: true, nextAction: "batch_required_input_or_increase_capacity",
        toolCallId: call.id, toolName: call.name, originalPreserved: true,
      });
    }
    if (capturedGuard && capturedGuard.decision !== "continue") {
      return executePrepared({ kind: "blocked", call, message: capturedGuard.reason, guard: capturedGuard },
        grant, step, emit, signal, maxCharacters, undefined, undefined);
    }
    const diagnostics = publicErrorDetails(error);
    const errorContent = diagnostics.resultReadDiagnostic === undefined
      ? publicErrorMessage(error)
      : JSON.stringify({ error: publicErrorMessage(error),
        ...(diagnostics.resultReadDiagnostic === undefined ? {} : { resultReadDiagnostic: diagnostics.resultReadDiagnostic }),
        ...(diagnostics.policyCode === undefined ? {} : { policyCode: diagnostics.policyCode }),
        });
    const diagnostic = diagnostics.invocationDiagnostic as ToolInvocationDiagnostic | undefined;
    const changedActivation = diagnostic?.binding;
    const exactActivation = error instanceof AppError ? error.details?.skillActivation as SkillActivation | undefined : undefined;
    if (error instanceof AppError && error.code === "SKILL_PACKAGE_MUTATED" && changedActivation?.state === "changed"
      && exactActivation?.activationId && activationMatchesGrant(exactActivation, grant)
      && tool.requiresSkillActivation?.skillId === exactActivation.skillId) {
      await emit({ type: "skill.activation.expired", data: {
        schema: "agentloop.skillExpiration/v1", ...tool.requiresSkillActivation,
        activationId: exactActivation.activationId, reason: "installation_changed",
        actorUserId: grant.actorUserId, runId: grant.runId, planId: grant.planId, stepId: grant.stepId,
      } });
    }
    const recoverableReadError = call.name === "read_result"
      && error instanceof AppError
      && error.code === "BAD_REQUEST"
      && error.details?.recoverableRead === true;
    const toolReceipt = createToolReceipt({ toolCallId: call.id, toolName: call.name,
      invocationStatus: "failed", operation: { status: "unknown" }, resultReadDiagnostic: diagnostics.resultReadDiagnostic });
    const content = projectToolReceipt(errorContent, toolReceipt);
    await emit({
      type: "tool.failed",
      data: {
        toolReceipt,
        step,
        toolCallId: call.id,
        toolName: call.name,
        error: content,
        ...diagnostics,
        invocationStatus: "failed",
        operationStatus: "unknown",
        isError: true,
        failurePhase: "execute",
        ...(recoverableReadError ? { recoverableRead: true } : {}),
      },
    });
    return {
      call,
      content, productionTargets,
      invocationStatus: "failed",
      operationStatus: "unknown",
      isError: true,
      failurePhase: "execute",
      diagnostics,
      toolReceipt,
      ...(recoverableReadError ? { recoverableReadError: true } : {}),
    };
  }
}

function skillNameFromArguments(value: unknown): string | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const name = (value as Record<string, unknown>).name;
  return typeof name === "string" ? name : undefined;
}

function allPrepareRejectionSignature(outcomes: readonly ToolOutcome[]): string | undefined {
  if (
    outcomes.length === 0
    || outcomes.some((outcome) => !isSafeInputRejection(outcome))
  ) {
    return undefined;
  }
  return outcomes
    .map((outcome) => {
      const diagnostic = inputRejectionIdentity(outcome.content);
      const serialized = canonicalToolArguments(diagnostic ?? outcome.call.arguments);
      return [
        outcome.call.name,
        createHash("sha256").update(serialized).digest("hex"),
      ].join("#");
    })
    .sort()
    .join("|");
}

function isSafeInputRejection(outcome: ToolOutcome): boolean {
  if (outcome.isError && outcome.failurePhase === "prepare") return true;
  if (!outcome.isError) return false;
  const result = parseJsonRecord(outcome.content);
  const diagnostic = result?.actionInputDiagnostic;
  return diagnostic !== null && typeof diagnostic === "object" && !Array.isArray(diagnostic)
    && (diagnostic as Record<string, unknown>).schema === "agentloop.actionInputDiagnostic/v1"
    && (diagnostic as Record<string, unknown>).stage === "handler"
    && (diagnostic as Record<string, unknown>).executed === false
    && (diagnostic as Record<string, unknown>).sideEffect === "none"
    && (diagnostic as Record<string, unknown>).safeToRetry === true;
}

function canonicalToolArguments(value: unknown): string {
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed !== null && typeof parsed === "object") return stableOperationArguments(parsed);
    } catch { /* Preserve non-JSON string inputs exactly. */ }
  }
  return stableOperationArguments(value);
}

function prepareRejectionRepairDirective(input: {
  readonly outcomes: readonly ToolOutcome[];
  readonly repeated: boolean;
}): string {
  const failures = input.outcomes
    .map((outcome) => `- ${outcome.call.name}: ${outcome.content}`)
    .join("\n");
  return [
    "<runtime_tool_argument_repair>",
    input.repeated
      ? "The same substantive action inputs failed again. Do not repeat them without a verifiable correction at the reported repair scope."
      : "The previous action inputs were rejected.",
    "Read the structured actionInputDiagnostic or invalid_tool_argument fields and the current tool schema. Repair the reported JSON pointer and any other reported schema issues; changing unrelated script text does not correct an invalid field type.",
    "Preserve all other confirmed inputs, source and directory bindings, context identity, Result references, and authorization scope.",
    "A prepare-stage rejection executed no Tool effect. Correct its arguments before retrying; do not treat a rejected file write as an existing script. For handler-stage rejections, retry only when actionInputDiagnostic proves executed=false, sideEffect=none and safeToRetry=true. Reuse confirmed inputs and committed Results. If the same input contract fails again, stop this retry path and request repair of that boundary.",
    "If the same validation failure repeats without a verifiable argument correction, the Runtime stops this retry path as no progress.",
    failures,
    "</runtime_tool_argument_repair>",
  ].join("\n");
}

function invalidHumanLoopRepairDirective(reason: string): string {
  return [
    "<runtime_human_loop_repair>",
    "The previous request_human_loop call was rejected before execution, so no durable user request exists.",
    "This Step remains blocked on Human-in-the-Loop input. Do not create an artifact, write files, claim completion, or replace the user choice with a default.",
    "On this turn, submit exactly one request_human_loop call with one complete JSON object, not a JSON-encoded string.",
    "For responseSchema.type=select, include type, minSelections, maxSelections, and options only. Each option needs id and label; descriptions must be ordinary JSON strings with correctly escaped quotes.",
    "Use resume.mode=continue_step unless the admitted Step explicitly requires a different mode.",
    `Previous validation failure: ${reason}`,
    "</runtime_human_loop_repair>",
  ].join("\n");
}

function candidateRepairDirective(evaluation: CandidateCompletionEvaluation, fallback: string): string {
  const feedback = evaluation.feedback || fallback;
  const lines = [
    "<runtime_candidate_repair>",
    feedback,
    "Repair only the current admitted Plan step described in runtime context.",
    "Assessment feedback is an interpretation and proposed action, not proof of its diagnosis. Distinguish observed contradictions from hypotheses; inspect the relevant committed evidence and shared premises before reusing results. Repeated results with the same premise do not independently validate that premise.",
    "The rejected completion candidate was internal Runtime material, not a user-visible assistant answer. Choose the next action from the current canonical gaps. Submit a complete standalone replacement when the observations support it; otherwise inspect or acquire the missing evidence with an authorized action.",
    "Do not refer to an earlier answer, previous message, prior candidate, or already delivered result as the final answer.",
    "Do not start pending downstream Plan steps, load downstream Skills, or produce downstream artifacts unless the current step objective explicitly requires the same work.",
    "Use only the tools exposed on the current turn; if no tools are exposed, return a bounded candidate from existing canonical evidence and state any unmet evidence truthfully.",
    "Tool success, model prose, and artifact text are not completion; the assessor and Terminal Committer remain authoritative.",
  ];
  if (evaluation.assessmentReused === true) {
    lines.push(
      "The exact completion candidate was already assessed against the same evidence. Do not resubmit it; gather new evidence with current-step tools or provide a materially changed candidate.",
    );
  }
  if (evaluation.requiresEvidenceProgress === true) {
    lines.push(
      evaluation.failedBoundary?.repairPrerequisite === "new_observation" || (evaluation.failedBoundary?.missingEvidenceKinds.length ?? 0) > 0
        ? "Assessment identified a gap that requires a new observation. Acquire or inspect the missing evidence with an authorized current-step action before submitting another candidate. Rephrasing the answer, naming a method, or repeating the same observation cannot supply the missing evidence. If no feasible action can change the gap, hand it to Runtime Recovery instead of rewriting the failure explanation."
        : "Assessment identified an unresolved result gap. Correct interpretation or delivery using existing observations when sufficient; otherwise inspect or acquire the missing evidence with an authorized current-step action. Do not resubmit an identical rejected candidate.",
      "If that action is a Tool call, emit the Tool call structurally. Naming the Tool, path, or ResultRef in prose does not execute it and does not change the Runtime decision basis.",
    );
  }
  if (evaluation.failedBoundary !== undefined) {
    const { missingEvidenceKinds, violatedSkillRequirements, reusableEvidenceRefs } = evaluation.failedBoundary;
    if (missingEvidenceKinds.length > 0) {
      lines.push(`Required completion evidence still missing: ${missingEvidenceKinds.join(", ")}.`);
      lines.push("Use the admitted source bindings and observed results to choose a feasible acquisition or inspection. A missing evidence kind does not establish that discovery succeeded or that any particular source tool is appropriate.");
    }
    if (violatedSkillRequirements.length > 0) {
      lines.push(`Unmet Skill requirements: ${violatedSkillRequirements.join(", ")}.`);
    }
    if (reusableEvidenceRefs.length > 0) {
      lines.push(`Inspect these assessor-identified evidence references before repeating work; their suitability depends on the claim and any unresolved concern: ${reusableEvidenceRefs.join(", ")}.`);
    }
    if ((evaluation.failedBoundary.evidenceConcerns?.length ?? 0) > 0) {
      lines.push(`Observed evidence concerns and unverified hypotheses: ${JSON.stringify(evaluation.failedBoundary.evidenceConcerns)}.`);
    }
  }
  lines.push("</runtime_candidate_repair>");
  return lines.join("\n");
}

function lengthTruncationRepairDirective(input: {
  readonly feedback: string;
  readonly convergenceOnly: boolean;
  readonly toolAvailable: boolean;
  readonly repeated?: boolean;
}): string {
  if (input.convergenceOnly || !input.toolAvailable) {
    return [
      input.feedback,
      "Return a complete, shorter completion candidate using the available evidence.",
      "Do not request or emit tool calls.",
    ].join("\n");
  }
  return [
    input.feedback,
    "The previous execution turn spent its output budget before producing an accepted candidate or executable Tool call.",
    "Do not continue long reasoning, restate source material, or draft large artifacts in assistant prose.",
    "Use the current Plan step and canonical evidence to take one bounded forward action.",
    "Do not repeat the same oversized native Tool arguments. Select an action whose complete arguments fit within the output budget; for larger deliverables, use the available bounded creation, patch, or generator workflow instead of embedding the full payload in one call.",
    ...(input.repeated === true ? [
      "The same Tool call has already been truncated more than once. Change the call shape now; repeating it will stop this Run.",
    ] : []),
    "Use a shorter payload after this actual truncation; output estimates are recovery guidance, not a restriction on complete native calls. For a new file, write a complete file if it now fits, otherwise create a contiguous prefix. For an existing file, continue from its latest committed receipt with append at EOF or patch before existing closing delimiters. Intermediate file syntax may be incomplete; native Tool arguments must be complete. Never recreate committed content or execute incomplete native arguments.",
    "If the requested artifact is incomplete, produce only the next bounded chunk or use an available materialization Tool. Complete the requested content across successful calls before publishing the deliverable.",
    "If the artifact appears complete but lacks acceptance evidence, call the available acceptance or verification Tool.",
    "Use read-only Tools only for one specifically missing fact that is not already available from recent evidence.",
  ].join("\n");
}

function humanLoopRequirementFromEvidence(evidence: readonly AgentLoopToolEvidence[]): { toolCallId: string; requirement: Record<string, unknown> } | undefined {
  for (const item of evidence) {
    if (item.isError) continue;
    const parsed = parseJsonRecord(item.result);
    if (parsed === undefined) continue;

    // The explicit Runtime HIL Tool publishes a top-level, schema-tagged
    // signal. Do not treat arbitrary Tool JSON as a pause request.
    const direct = parsed.schema === "agentloop.humanLoopRequirement/v1"
      ? createHumanLoopControlSignal(parsed.humanLoopRequirement)
      : undefined;
    if (direct !== undefined) return { toolCallId: item.toolCallId, requirement: direct.requirement as unknown as Record<string, unknown> };

    // Computer promotes signals only from an immutable, registered Skill root. In
    // particular, never inspect computer_read_file.content: user files are
    // content, not Runtime control-plane input.
    if (item.toolName !== "computer_run_command") continue;
    const commandSignal = firstHumanLoopControlSignal(parsed.controlSignals);
    if (commandSignal !== undefined) return { toolCallId: item.toolCallId, requirement: commandSignal.requirement as unknown as Record<string, unknown> };
  }
  return undefined;
}

function toolEvidenceMetrics(toolName: string, content: string): Record<string, unknown> {
  const parsed = parseJsonRecord(content);
  if (parsed === undefined) return {};
  const receipt = isPlainRecord(parsed.evidenceReceipt) ? parsed.evidenceReceipt : undefined;
  const sourceRefs = Array.isArray(receipt?.sourceRefs) ? receipt.sourceRefs : [];
  const facts = Array.isArray(receipt?.facts) ? receipt.facts : [];
  const sourceCharactersRead = sumSourceRefCharacters(sourceRefs);
  return {
    ...(receipt === undefined ? {} : {
      evidenceReceiptSchema: typeof receipt.schema === "string" ? receipt.schema : undefined,
      evidenceReceiptId: typeof receipt.receiptId === "string" ? receipt.receiptId : undefined,
      evidenceSourceType: typeof receipt.sourceType === "string" ? receipt.sourceType : undefined,
      sourceRefCount: sourceRefs.length,
      factCount: facts.length,
    }),
    ...(isSourceContentReadToolName(toolName) ? {
      sourceReadCount: sourceReadCountFromResult(parsed, sourceRefs),
      sourceBatchReadCount: toolName === "visible_read_files" ? sourceReadCountFromResult(parsed, sourceRefs) : undefined,
      sourceCharactersRead,
    } : {}),
    ...(isSourceDiscoveryToolName(toolName) ? {
      discoveredSourceCount: discoveredSourceCountFromResult(parsed, sourceRefs),
    } : {}),
  };
}

function toolResultCommitSummary(content: string): Record<string, unknown> {
  return {
    resultCharacters: content.length,
    resultSha256: createHash("sha256").update(content).digest("hex"),
    resultPreview: content.length <= 512 ? content : content.slice(0, 512),
    resultPreviewTruncated: content.length > 512,
  };
}

function sourceAcquisitionMetrics(evidence: readonly AgentLoopToolEvidence[]): Record<string, number> {
  const seen = new Set<string>();
  let sourceReadCount = 0;
  let repeatedSourceReadCount = 0;
  let batchCount = 0;
  let sourceCharactersRead = 0;
  let discoveredSourceCount = 0;
  let sourceSummaryReceiptCount = 0;
  for (const item of evidence) {
    if (item.isError) continue;
    const parsed = parseJsonRecord(item.result);
    if (parsed === undefined) continue;
    const receipt = isPlainRecord(parsed.evidenceReceipt) ? parsed.evidenceReceipt : undefined;
    const sourceRefs = Array.isArray(receipt?.sourceRefs) ? receipt.sourceRefs : [];
    const facts = Array.isArray(receipt?.facts) ? receipt.facts : [];
    if (facts.some((fact) => isPlainRecord(fact) && fact.kind === "source_summary")) {
      sourceSummaryReceiptCount += 1;
    }
    if (isSourceDiscoveryToolName(item.toolName)) {
      discoveredSourceCount = Math.max(discoveredSourceCount, discoveredSourceCountFromResult(parsed, sourceRefs));
    }
    if (!isSourceContentReadToolName(item.toolName)) continue;
    const keys = sourceKeysFromResult(parsed, sourceRefs);
    const fallbackReadCount = sourceReadCountFromResult(parsed, sourceRefs);
    if (item.toolName === "visible_read_files" || keys.length > 1 || fallbackReadCount > 1) {
      batchCount += 1;
    }
    sourceCharactersRead += sumSourceRefCharacters(sourceRefs);
    if (keys.length === 0) {
      sourceReadCount += fallbackReadCount;
      continue;
    }
    for (const key of keys) {
      sourceReadCount += 1;
      if (seen.has(key)) {
        repeatedSourceReadCount += 1;
      } else {
        seen.add(key);
      }
    }
  }
  return {
    toolResultCount: evidence.length,
    discoveredSourceCount,
    sourceReadCount,
    uniqueSourceReadCount: seen.size === 0 ? sourceReadCount : seen.size,
    repeatedSourceReadCount,
    batchCount,
    sourceCharactersRead,
    sourceSummaryReceiptCount,
  };
}

function isSourceContentReadToolName(name: string): boolean {
  return name === "webfetch"
    || name === "visible_read_file"
    || name === "visible_read_files"
    || /(?:^|_)read_(?:file|files|source|sources)(?:_|$)/i.test(name);
}

function isSourceDiscoveryToolName(name: string): boolean {
  return name === "websearch"
    || name === "visible_find_files"
    || name === "visible_index_directory"
    || name === "visible_search_text"
    || name === "visible_list_directory"
    || /(?:^|_)(?:find|index|search|list|query)(?:_|$)/i.test(name);
}

function sourceReadCountFromResult(parsed: Record<string, unknown>, sourceRefs: readonly unknown[]): number {
  return Math.max(
    integerValue(parsed.returned) ?? 0,
    Array.isArray(parsed.files) ? parsed.files.length : 0,
    sourceRefs.length,
    1,
  );
}

function discoveredSourceCountFromResult(parsed: Record<string, unknown>, sourceRefs: readonly unknown[]): number {
  return Math.max(
    integerValue(parsed.totalMatches) ?? 0,
    integerValue(parsed.returnedMatches) ?? 0,
    integerValue(parsed.returned) ?? 0,
    sourceRefs.length,
  );
}

function sourceKeysFromResult(parsed: Record<string, unknown>, sourceRefs: readonly unknown[]): string[] {
  const keys = sourceRefs.flatMap((ref) => {
    if (!isPlainRecord(ref)) return [];
    const sourceRefId = typeof ref.sourceRefId === "string" ? ref.sourceRefId : undefined;
    const rootId = typeof ref.rootId === "string" ? ref.rootId : "";
    const path = typeof ref.path === "string" ? ref.path : undefined;
    const url = typeof ref.url === "string" ? ref.url : undefined;
    if (sourceRefId !== undefined) return [sourceRefId];
    if (path !== undefined && path.trim().length > 0) return [`${rootId}:${path}`];
    if (url !== undefined && url.trim().length > 0) return [`url:${url}`];
    return [];
  });
  if (keys.length > 0) return [...new Set(keys)];
  const path = typeof parsed.path === "string" ? parsed.path : undefined;
  return path === undefined ? [] : [path];
}

function sumSourceRefCharacters(sourceRefs: readonly unknown[]): number {
  return sourceRefs.reduce<number>((sum, ref) => {
    if (!isPlainRecord(ref)) return sum;
    return sum + (integerValue(ref.characters) ?? 0);
  }, 0);
}

function integerValue(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : undefined;
}

function serializeToolResult(value: unknown, maximum: number, resultRef?: RuntimeResultRef): string {
  const visibleValue = resultRef === undefined
    ? value
    : isPlainRecord(value)
      ? { ...value, resultRef }
      : typeof value === "string"
        ? `${value}\n\n[Runtime ResultRef ${JSON.stringify(resultRef)}]`
        : { schema: "agentloop.resultEnvelope/v1", resultRef, value };
  let serialized: string;
  try {
    serialized = typeof visibleValue === "string" ? visibleValue : JSON.stringify(visibleValue);
  } catch {
    serialized = "Tool returned a value that could not be serialized";
  }
  if (serialized === undefined) serialized = "null";
  // Durable tool events retain the complete original receipt. Model transport
  // alone owns omission; Result storage and reconstruction must remain exact.
  if (maximum === Number.POSITIVE_INFINITY) return serialized;
  // JSON file receipts have a stricter transport contract than ordinary
  // structured output: a ContextAssembler may later omit values at 12k even
  // when this Tool's broader result budget has not been crossed. Normalize
  // them before either boundary so every later projection sees the pointer
  // mapping, truthful omission state, and executable continuations.
  if (serialized.length > JSON_READ_PROJECTION_VALUE_BUDGET && isPlainRecord(visibleValue)) {
    const jsonReadProjection = compactOversizedJsonReadResult(visibleValue);
    if (jsonReadProjection !== undefined && jsonReadProjection.length <= maximum) return jsonReadProjection;
  }
  if (serialized.length <= maximum) return serialized;
  const compact = compactOversizedStructuredToolResult(visibleValue, serialized, maximum);
  if (compact !== undefined) return compact;
  const omitted = serialized.length - maximum;
  const digest = createHash("sha256").update(serialized).digest("hex");
  const refMarker = resultRef === undefined ? "" : `\n[Runtime ResultRef ${JSON.stringify(resultRef)}]`;
  const headCharacters = Math.max(0, maximum - refMarker.length);
  return `${serialized.slice(0, headCharacters)}${refMarker}\n[truncated ${omitted} characters; sha256=${digest}]`;
}

/**
 * A bounded Tool projection is still an evidence transport, not display-only
 * text.  In particular, Assessment consumes the same projected Tool result
 * as the next model turn.  Never replace a structured result with a partial
 * JSON prefix: that would sever a committed RuntimeResult from its canonical
 * receipt merely because its verbose payload is large.
 */
function compactOversizedStructuredToolResult(value: unknown, serialized: string, maximum: number): string | undefined {
  if (!isPlainRecord(value)) return undefined;
  const jsonReadProjection = compactOversizedJsonReadResult(value);
  if (jsonReadProjection !== undefined) return jsonReadProjection;
  const evidenceReceipt = isPlainRecord(value.evidenceReceipt) ? value.evidenceReceipt : undefined;
  const artifactReceipt = isPlainRecord(value.artifactReceipt) ? value.artifactReceipt : undefined;
  const digest = createHash("sha256").update(serialized).digest("hex");
  const compact: Record<string, unknown> = {
    schema: typeof value.schema === "string" ? value.schema : undefined,
    rootId: typeof value.rootId === "string" ? value.rootId : undefined,
    ...(value.schema === "agentloop.visibleTableExtraction/v1" ? { sourceId: value.sourceId, sourceSha256: value.sourceSha256 } : {}),
    path: typeof value.path === "string" ? value.path : undefined,
    requested: value.requested,
    returned: value.returned,
    totalRows: value.totalRows,
    totalRecords: value.totalRecords,
    totalCells: value.totalCells,
    truncated: value.truncated,
    sha256: value.sha256,
    artifact: isPlainRecord(value.artifact) ? value.artifact : undefined,
    caveats: Array.isArray(value.caveats) ? value.caveats : undefined,
    // Retain neutral scalar/count facts independently of the full payload so
    // the next turn can reason over a bounded result without re-reading it.
    summary: compactStructuredValue(value),
    ...(evidenceReceipt === undefined ? {} : { evidenceReceipt: compactStructuredValue(evidenceReceipt) }),
    ...(artifactReceipt === undefined ? {} : { artifactReceipt: compactStructuredValue(artifactReceipt) }),
    contentLocation: value.contentLocation,
    contentSummary: value.contentSummary,
    stdoutRef: value.stdoutRef,
    stderrRef: value.stderrRef,
    resultRef: value.resultRef,
    omittedToolResult: {
      reason: "large_tool_result_receipt_preserved",
      originalCharacters: serialized.length,
      sha256: digest,
    },
  };
  const serializedCompact = JSON.stringify(omitUndefinedRecord(compact));
  if (serializedCompact.length <= maximum) return serializedCompact;

  // The receipt identity and kind states are the smallest semantic handoff
  // required by the evidence gate.  Keep them even when a caller chooses an
  // unusually small Tool-result budget.
  const minimal: Record<string, unknown> = {
    schema: typeof value.schema === "string" ? value.schema : "agentloop.resultProjection/v1",
    ...(typeof value.rootId === "string" ? { rootId: value.rootId } : {}),
    ...(typeof value.path === "string" ? { path: value.path } : {}),
    ...(evidenceReceipt === undefined ? {} : { evidenceReceipt: compactEvidenceReceiptIdentity(evidenceReceipt) }),
    ...(artifactReceipt === undefined ? {} : { artifactReceipt: compactEvidenceReceiptIdentity(artifactReceipt) }),
    ...(value.resultRef === undefined ? {} : { resultRef: value.resultRef }),
    omittedToolResult: {
      reason: "large_tool_result_receipt_preserved",
      originalCharacters: serialized.length,
      sha256: digest,
    },
  };
  const serializedMinimal = JSON.stringify(omitUndefinedRecord(minimal));
  if (serializedMinimal.length <= maximum) return serializedMinimal;

  // This final projection is deliberately valid JSON.  It carries a durable
  // content digest and may be supplemented by the RuntimeResult reference,
  // rather than emitting an unparsable prefix that looks like evidence.
  const terminalProjection = JSON.stringify({
    schema: "agentloop.resultProjection/v1",
    truncated: true,
    sha256: digest,
  });
  return terminalProjection.length <= maximum ? terminalProjection : "0";
}

const JSON_READ_PROJECTION_VALUE_BUDGET = 12_000;
const JSON_READ_PROJECTION_CALLS_PER_QUERY = 3;

/**
 * A JSON file receipt has two pointer namespaces.  Unlike a generic large
 * result, its query routing metadata is executable protocol: dropping it
 * leaves the model with a Result id but no valid way to continue.  Keep the
 * neutral receipt contract here, at the first lossy model-transport boundary.
 */
function compactOversizedJsonReadResult(value: Record<string, unknown>): string | undefined {
  if (value.schema !== "agentloop.jsonRead/v1" || !Array.isArray(value.queries)) return undefined;
  const resultId = runtimeResultId(value.resultRef);
  const queries = value.queries.map(item => isPlainRecord(item) ? item : undefined);
  const retainedValues = retainedJsonQueryValues(queries, JSON_READ_PROJECTION_VALUE_BUDGET);
  const projectedQueries = queries.map((query, index) => {
    if (query === undefined) return undefined;
    const hasValue = Object.hasOwn(query, "value") || Object.hasOwn(query, "values");
    const valueOmitted = query.valueOmitted === true || hasValue && !retainedValues.has(index);
    const sourcePointer = typeof query.sourcePointer === "string"
      ? query.sourcePointer : typeof query.pointer === "string" ? query.pointer : undefined;
    const resultPointer = typeof query.resultPointer === "string" ? query.resultPointer : `/queries/${index}/value`;
    const safeReads = valueOmitted && resultId !== undefined
      ? boundedJsonReadCalls(query.value, resultPointer, resultId, JSON_READ_PROJECTION_CALLS_PER_QUERY)
      : [];
    const navigation = projectJsonQueryNavigation(value, query, valueOmitted);
    return omitUndefinedRecord({
      pointer: typeof query.pointer === "string" ? query.pointer : sourcePointer,
      sourcePointer,
      resultPointer,
      found: typeof query.found === "boolean" ? query.found : undefined,
      summary: compactStructuredValue(query.summary),
      sourceRange: typeof query.sourceRange === "string" ? query.sourceRange : undefined,
      selectionKind: query.selectionKind,
      characterOffset: query.characterOffset,
      nextCharacterOffset: query.nextCharacterOffset,
      resumeQueries: query.resumeQueries,
      offset: integerValue(query.offset),
      limit: integerValue(query.limit),
      returned: integerValue(query.returned),
      totalItems: integerValue(query.totalItems),
      nextOffset: query.nextOffset === null || integerValue(query.nextOffset) !== undefined ? query.nextOffset : undefined,
      // `complete` describes the model-visible value. `sourceComplete` keeps
      // the distinct source-window fact without falsely calling an omitted
      // value complete.
      complete: hasValue ? !valueOmitted && query.complete === true : query.complete === true,
      sourceComplete: query.sourceComplete ?? query.complete === true,
      readState: jsonQueryReadState({ ...query, valueOmitted }),
      value: !valueOmitted ? query.value : undefined,
      values: !valueOmitted ? query.values : undefined,
      valueOmitted: valueOmitted || query.valueOmitted === true ? true : undefined,
      valueOmissionReason: valueOmitted ? "model_projection_limit" : undefined,
      nextRead: navigation.nextRead,
      sourceNextRead: navigation.sourceNextRead,
      continuation: valueOmitted ? {
        result: resultId === undefined ? undefined : {
          toolName: "read_result",
          resultId,
          pointerNamespace: "Runtime result envelope",
          calls: safeReads,
        },
        source: navigation.continuation?.source,
      } : undefined,
    });
  });
  const projected = omitUndefinedRecord({
    schema: "agentloop.jsonRead/v1",
    path: typeof value.path === "string" ? value.path : undefined,
    requestedPath: typeof value.requestedPath === "string" ? value.requestedPath : undefined,
    revisionId: typeof value.revisionId === "string" ? value.revisionId : undefined,
    bytes: integerValue(value.bytes),
    sha256: typeof value.sha256 === "string" ? value.sha256 : undefined,
    root: compactStructuredValue(value.root),
    resultRef: value.resultRef,
    queries: projectedQueries,
    caveats: Array.isArray(value.caveats) ? value.caveats : undefined,
    valuesOmitted: projectedQueries.some(query => query?.valueOmitted === true),
    projection: {
      schema: "agentloop.jsonReadProjection/v1",
      valuesComplete: !projectedQueries.some(query => query?.valueOmitted === true),
      instruction: "For stored data use only continuation.result.calls with read_result and its resultPointer. For the original file use continuation.source.nextRead or continuation.source.calls with computer_read_file; those calls keep the source pointer and exact file sha256. Do not substitute one pointer namespace for the other.",
    },
  });
  return JSON.stringify(projected);
}

function runtimeResultId(value: unknown): string | undefined {
  return isPlainRecord(value) && typeof value.resultId === "string" ? value.resultId : undefined;
}

function boundedJsonReadCalls(value: unknown, pointer: string, resultId: string, maximum: number): Array<Record<string, unknown>> {
  return boundedJsonPointers(value, pointer, maximum).map(candidate => ({
    name: "read_result",
    arguments: {
      resultId,
      pointer: candidate.pointer,
      ...(candidate.characterLimit === undefined ? {} : { characterOffset: 0, characterLimit: candidate.characterLimit }),
      ...(candidate.limit === undefined ? {} : { offset: 0, limit: candidate.limit }),
    },
  }));
}

function boundedJsonPointers(value: unknown, pointer: string, maximum: number, output: Array<{ pointer: string; characterLimit?: number; limit?: number }> = []): Array<{ pointer: string; characterLimit?: number; limit?: number }> {
  if (output.length >= maximum) return output;
  const characters = jsonCharacters(value);
  if (typeof value === "string") {
    output.push(value.length <= 12_000 ? { pointer } : { pointer, characterLimit: 12_000 });
    return output;
  }
  if (characters <= 12_000) {
    output.push(Array.isArray(value) ? { pointer, limit: 1 } : { pointer });
    return output;
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length && output.length < maximum; index += 1) {
      boundedJsonPointers(value[index], `${pointer}/${index}`, maximum, output);
    }
  } else if (isPlainRecord(value)) {
    for (const [key, child] of Object.entries(value)) {
      if (output.length >= maximum) break;
      boundedJsonPointers(child, `${pointer}/${escapeJsonPointerToken(key)}`, maximum, output);
    }
  }
  return output;
}

function jsonCharacters(value: unknown): number {
  try { return JSON.stringify(value).length; } catch { return Number.POSITIVE_INFINITY; }
}

function escapeJsonPointerToken(value: string): string {
  return value.replace(/~/gu, "~0").replace(/\//gu, "~1");
}

/**
 * Generic bounded projection for Tool results and receipts.  It preserves
 * shallow scalar facts (counts, paths, identifiers, verdicts) while bounding
 * collection fan-out and nested payloads.  It intentionally knows no Tool,
 * Skill, or domain-specific field names.
 */
function compactStructuredValue(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") return value.length <= 512 ? value : `${value.slice(0, 509)}...`;
  if (value === undefined) return undefined;
  // The normal depth limit keeps arbitrary nested payloads bounded.  Count
  // aggregates are different: their identity plus count is a compact neutral
  // fact, so retain a small projection through an otherwise omitted branch.
  if (depth >= 3) return compactNestedCountAggregate(value);
  if (Array.isArray(value)) {
    return value.slice(0, 12)
      .map((item) => compactStructuredValue(item, depth + 1))
      .filter((item) => item !== undefined);
  }
  if (!isPlainRecord(value)) return undefined;
  return omitUndefinedRecord(Object.fromEntries(
    Object.entries(value)
      .slice(0, 24)
      .map(([key, item]) => [key, compactStructuredValue(item, depth + 1)]),
  ));
}

/**
 * Preserve bounded count-bearing aggregates below the generic depth limit.
 * This recognizes only structural facts (a numeric `count` plus nearby scalar
 * identity/path data); it deliberately has no Tool, Skill, field-name, or
 * domain vocabulary.  It lets a model see value/count and path/count groups
 * without copying an unbounded source collection into the prompt.
 */
function compactNestedCountAggregate(value: unknown, depth = 0): unknown {
  if (depth >= 3 || value === null || typeof value !== "object") return undefined;
  if (Array.isArray(value)) {
    const entries = value
      .map((item) => compactNestedCountAggregate(item, depth + 1))
      .filter((item) => item !== undefined)
      .slice(0, 8);
    return entries.length > 0 ? entries : undefined;
  }
  if (!isPlainRecord(value)) return undefined;
  const hasCount = Number.isFinite(value.count);
  const compact = Object.fromEntries(
    Object.entries(value)
      .slice(0, 24)
      .map(([key, item]) => {
        if (item === null || typeof item === "boolean" || typeof item === "number") return [key, item];
        if (typeof item === "string") return [key, item.length <= 180 ? item : `${item.slice(0, 177)}...`];
        if (Array.isArray(item) && hasCount) {
          return [key, item.slice(0, 2).map((entry) => compactStructuredValue(entry, 0))];
        }
        return [key, compactNestedCountAggregate(item, depth + 1)];
      }),
  );
  const projected = omitUndefinedRecord(compact);
  return hasCount || Object.keys(projected).some((key) => projected[key] !== undefined && typeof projected[key] === "object")
    ? projected
    : undefined;
}

function compactEvidenceReceiptIdentity(value: Record<string, unknown>): Record<string, unknown> {
  return omitUndefinedRecord({
    schema: typeof value.schema === "string" ? value.schema : undefined,
    receiptId: typeof value.receiptId === "string" ? value.receiptId : undefined,
    sourceType: typeof value.sourceType === "string" ? value.sourceType : undefined,
    verdict: typeof value.verdict === "string" ? value.verdict : undefined,
    evidenceKinds: compactStructuredValue(value.evidenceKinds),
    caveats: compactStructuredValue(value.caveats),
  });
}

function omitUndefinedRecord(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined));
}

function publicErrorMessage(error: unknown): string {
  if (error instanceof AppError && (error.details?.code === "invalid_tool_argument"
    || error.details?.invocationDiagnostic !== undefined || boundedPlanDiagnostics(error.details?.planDiagnostics)?.length
    || actionFailedBeforeExecution(error))) {
    return JSON.stringify({ error: `${error.code}: ${error.message}`, ...publicErrorDetails(error) });
  }
  if (error instanceof AppError && error.details?.patchRecovery !== undefined) {
    return JSON.stringify({ error: `${error.code}: ${error.message}`, failureKind: error.details.failureKind,
      patchRecovery: error.details.patchRecovery });
  }
  if (error instanceof AppError) return `${error.code}: ${error.message}`;
  if (error instanceof Error && error.name === "AbortError") return "CANCELLED: Operation was cancelled";
  return "INTERNAL_ERROR: Tool execution failed";
}

function publicErrorDetails(error: unknown): Readonly<Record<string, unknown>> {
  if (!(error instanceof AppError)) return {};
  const details = error.details;
  const resultReadDiagnostic = boundedResultReadDiagnostic(details?.resultReadDiagnostic ?? details);
  const diagnostic = details?.invocationDiagnostic === undefined ? undefined
    : boundedInvocationDiagnostic(details.invocationDiagnostic as ToolInvocationDiagnostic);
  // Legacy argument diagnostics are already a public tool-schema contract.
  // Other AppError.details may contain host secrets and are never spread.
  return {
    ...(details?.code === "invalid_tool_argument" ? details : {}),
    ...(resultReadDiagnostic === undefined ? {} : { resultReadDiagnostic }),
    ...(boundedPlanDiagnostics(details?.planDiagnostics)?.length ? { planDiagnostics: boundedPlanDiagnostics(details?.planDiagnostics) } : {}),
    ...(typeof details?.policyCode === "string" ? { policyCode: details.policyCode.slice(0, 160) } : {}),
    ...(diagnostic === undefined ? {} : { invocationDiagnostic: boundedInvocationDiagnostic(diagnostic),
      code: details?.code ?? diagnostic.code, phase: diagnostic.phase }),
    ...(actionFailedBeforeExecution(error) ? { executionReceipt: details?.executionReceipt ?? preEffectReceipt(diagnostic?.operationToolName) } : {}),
  };
}

function canonicalArtifactTargetsForCandidate(
  state: CanonicalRunState | undefined,
  stepId: string | undefined,
  admittedTargets: readonly WorkProductDeliveryTarget[] | undefined,
): readonly WorkProductDeliveryTarget[] {
  if (admittedTargets !== undefined && admittedTargets.length > 0) return admittedTargets;
  return (stepId === undefined ? [] : (state?.steps[stepId]?.targetIds ?? [])).flatMap((targetId) => {
    const target = state?.targets[targetId];
    return target === undefined ? [] : [{
      targetId: target.targetId,
      deliveryTargetId: target.targetId,
      purpose: target.purpose,
      kind: target.kind,
      ...(target.format === undefined ? {} : { format: target.format }),
    }];
  });
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new AppError("CANCELLED", "Run was cancelled", 409);
  }
}

function stableOperationArguments(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableOperationArguments).join(",")}]`;
  if (value !== null && typeof value === "object") return `{${Object.keys(value).sort().map(key =>
    `${JSON.stringify(key)}:${stableOperationArguments((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

function artifactRepairStatusCandidate(view: CurrentDecisionView): string {
  const state = view.evidence;
  return [
    state?.workProduct.status === "accepted"
      ? "The artifact has been generated and its recorded physical checks passed."
      : state?.workProduct.status === "deliverable_available"
        ? "The artifact has been generated; its required checks are not yet established."
        : "The requested artifact is not yet complete according to the current committed observations.",
    state?.pendingComputation === undefined ? "No pending computation repair is recorded." : "A computation repair remains pending.",
    `Missing tool evidence: ${state?.missingToolEvidenceKinds.join(", ") || "none"}.`,
    `Unbound targets: ${view.currentGap.unboundDeliveryTargetIds.join(", ") || "none"}.`,
    "Semantic completion and formal delivery remain subject to Assessment. Historical failed operations are retained as audit evidence, not proof that current files are missing.",
  ].join(" ");
}
