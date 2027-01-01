import type { RuntimeResultBinding, RuntimeResultRef } from "./runtime-result.ts";
import type { FailedBoundary } from "../planning/contracts.ts";

import type { ModelToolDefinition } from "../shared/model-tool-definition.ts";
export type { ModelToolDefinition, JsonSchema } from "../shared/model-tool-definition.ts";

/**
 * Server-authored state that is relevant to the next model turn but is not a
 * user message. It is encoded into the provider's native protocol only at the
 * model boundary. The Runtime, not the model, owns its content and version.
 */
export interface RuntimePromptSections {
  readonly schema: "agentloop.runtimePromptSections/v1";
  readonly legacyContentSha256: string;
  readonly sections: readonly {
    readonly key: string;
    readonly stability: "stable" | "dynamic";
    readonly content: string;
    /** Alternate rendering of the same typed execution view, used only by history-prefix-v2. */
    readonly historyPrefixV2?: { readonly stableContent: string; readonly dynamicContent: string };
  }[];
}

export type PromptLayout = "legacy" | "stable-prefix-v1" | "history-prefix-v1" | "history-prefix-v2";

export interface RuntimeContextSnapshot {
  readonly id: string;
  readonly phase: "planning" | "execution" | "assessment" | "compaction";
  readonly content: string;
  readonly promptSections?: RuntimePromptSections;
  /** The Result bindings serialized in this same server-authored Context. */
  readonly resultBindings?: readonly RuntimeResultBinding[];
  readonly boundResults?: import("./bound-result-preparation.ts").BoundResultPreparation;
  readonly supersedesId?: string;
  /** Server-authored user decisions; exact/required commitments constrain execution and assessment records explicit conflicts. */
  readonly decisionLedger?: readonly import("./decision-ledger.ts").RuntimeDecisionCommit[];
  readonly userAuthority?: import("./user-authority.ts").RuntimeUserAuthorityContext;
  /** Server-authored operation inputs compiled from Skill manifests and exact decisions. */
  readonly resolvedOperationBindings?: readonly import("./decision-binding.ts").ResolvedOperationBinding[];
}

/**
 * A server-authored, evidence-backed addition to the next Runtime context.
 * Augmentations influence model attention only; they are never user messages,
 * tool grants, or completion authority.
 */
export interface RuntimePromptAugmentation {
  readonly schema: "agentloop.promptAugmentation/v1";
  /** Stable Run-local dedupe key. */
  readonly id: string;
  readonly source: string;
  readonly content: string;
  /** Compact, persisted-safe explanation of why this addition is applicable. */
  readonly provenance?: Readonly<Record<string, unknown>>;
}

export interface RuntimeDeliveryCandidateEvidenceKinds {
  readonly satisfied: readonly string[];
  readonly caveated: readonly string[];
  readonly failed: readonly string[];
}

export interface RuntimeDeliveryReceipt {
  readonly schema: "agentloop.runtimeDeliveryReceipt/v1";
  readonly artifact: {
    readonly path: string;
    readonly bytes?: number;
    readonly sha256?: string;
    readonly kind?: string;
  };
  readonly verdict: "accepted" | "caveated";
  readonly caveats: readonly string[];
  readonly sourceToolCallId: string;
}

export interface RuntimeDeliveryCandidate {
  readonly schema: "agentloop.runtimeDeliveryCandidate/v1";
  readonly output: string;
  readonly caveats: readonly string[];
  readonly evidenceKinds: RuntimeDeliveryCandidateEvidenceKinds;
  readonly sourceToolCallIds: readonly string[];
  /** Claims are target-scoped; evidence and Assessment decide whether they are accepted. */
  readonly deliveryClaims: readonly RuntimeDeliveryClaim[];
  readonly deliveryReceipt?: RuntimeDeliveryReceipt;
  /** Runtime-resolved registered selections, submitted with this exact candidate. */
  readonly deliveryBindings?: readonly import("./work-product-semantics.ts").WorkProductDeliveryBinding[];
}

export interface RuntimeDeliveryClaim {
  readonly targetId: string;
  readonly evidenceRefs: readonly string[];
  /** Present for a workspace delivery: the exact current artifact identity claimed for this target. */
  readonly artifact?: RuntimeDeliveryArtifact;
  /** Multiple concrete instances may fulfill one user delivery with expectedCount > 1. */
  readonly artifacts?: readonly RuntimeDeliveryArtifact[];
}

export interface RuntimeDeliveryArtifact {
  readonly path: string;
  readonly versionId: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly observedByToolCallId: string;
  /** Legacy verifier identity; empty when a registration supplies the file evidence. */
  readonly acceptanceToolCallId: string;
  readonly registrationToolCallId?: string;
}

export interface ModelToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: unknown;
}

export type ModelMessage =
  | { readonly role: "user"; readonly content: string }
  | {
      readonly role: "assistant";
      readonly content: string;
      readonly toolCalls?: readonly ModelToolCall[];
      /** Provider reasoning content, also preserved when the provider needs it for continuation. */
      readonly reasoningContent?: string;
      /** Runtime checkpoint provenance; never supplied by the model. */
      readonly executionHistoryBasis?: import("./context-compression/index.ts").ExecutionHistoryBasis;
      /** Derived model projection only; never written back into canonical history. */
      readonly historyProjection?: import("./context-compression/index.ts").ExecutionHistoryRecord;
    }
  | {
      readonly role: "tool";
      readonly toolReceipt?: import("./tool-output-protocol.ts").ToolReceipt;
      readonly runtimeObservation?: import("./observation-identity.ts").RuntimeObservation;
      readonly toolCallId: string;
      readonly name: string;
      readonly content: string;
      readonly isError: boolean;
      readonly executionOutcome?: Pick<AgentLoopToolEvidence, "invocationStatus" | "operationStatus" | "failurePhase" | "exitCode">;
    };

export interface ReviewFinding {
  readonly location: string;
  readonly observation: string;
  readonly evidence: string;
  readonly suggestion: string;
}

/**
 * Provider-neutral input to one model turn.
 *
 * `messages` is a model-facing projection of the persisted user/assistant/tool transcript. Runtime state
 * belongs in `runtimeContext`, never in a synthetic user turn. Provider
 * adapters decide how to encode that state for their supported wire protocol.
 */
export interface ModelInvocation {
  /** Internal Action binding. Removed before invoking any provider or proxy. */
  readonly reviewRequest?: { readonly goal: string; readonly attempt: number; readonly candidate: string; readonly basis: string;
    readonly scopes?: readonly string[]; readonly targetIds?: readonly string[]; readonly followupRequested?: true };
  /** Trusted Runtime policy, shared across model profiles; never a vendor parameter. */
  readonly promptLayout?: PromptLayout;
  readonly runId: string;
  readonly systemPrompt: string;
  readonly systemPromptSections?: RuntimePromptSections;
  readonly phase: RuntimeContextSnapshot["phase"];
  /**
   * True for a Planner decision about initial methods or a work graph. This is separate
   * from `phase`: several non-Planner calls also occur during planning.
   */
  readonly plannerRequest?: boolean;
  readonly runtimeContext?: RuntimeContextSnapshot;
  readonly messages: readonly ModelMessage[];
  readonly tools: readonly ModelToolDefinition[];
  readonly toolChoice?: "auto" | "required" | Readonly<{ name: string }>;
  readonly maxOutputTokens?: number;
}

export interface ModelProviderIdentity {
  /** HTTP x-request-id supplied by the provider. */
  readonly providerRequestId?: string;
  /** HTTP x-oneapi-request-id supplied by the provider gateway. */
  readonly providerGatewayRequestId?: string;
  /** Response body id (Chat completion / Responses response), separate from HTTP IDs. */
  readonly providerResponseId?: string;
}

export interface ModelResponse extends ModelProviderIdentity {
  readonly content: string;
  readonly toolCalls: readonly ModelToolCall[];
  readonly finishReason: "stop" | "tool_calls" | "length" | "error";
  /** Provider reasoning content, retained for continuation and exposed in the run event stream. */
  readonly reasoningContent?: string;
  /** Provider-supplied cause for a non-completed response, when available. */
  readonly finishReasonDetail?: string;
  readonly usage?: Readonly<{
    inputTokens?: number;
    outputTokens?: number;
    /** Provider-reported uncached input tokens; absent when unsupported. */
    inputTokensNoCache?: number;
    /** Provider-reported input tokens served from cache; absent when unsupported. */
    cacheReadInputTokens?: number;
    /** Provider-reported input tokens written to cache; absent when unsupported. */
    cacheWriteInputTokens?: number;
  }>;
  /** Based on raw provider fields, not SDK default zero values. */
  readonly cacheUsageReporting?: "reported" | "unreported";
  readonly promptDiagnostics?: Readonly<{
    promptLayout: PromptLayout;
    attempts: readonly Readonly<Record<string, unknown>>[];
    fallbackReason?: "peer_legacy_only" | "proxy_size_limit";
  }>;
  /** Sanitized wire-level evidence for a streaming provider response. */
  readonly streamReceipt?: ModelStreamReceipt;
  /** Inclusive timing evidence. Overlapping transport, SDK, and sink durations are not additive. */
  readonly performanceTiming?: Readonly<Record<string, unknown>>;
}

export interface ModelRequestLogContext {
  readonly protocol: "chat-completions" | "responses";
  readonly model: string;
  readonly phase: RuntimeContextSnapshot["phase"] | "unknown";
  readonly stream: boolean;
  readonly canonicalMessageCount: number;
  readonly providerMessageCount?: number;
  readonly providerInputItemCount?: number;
  readonly insertedEmptyInputSentinel?: boolean;
  readonly toolCount: number;
  readonly toolChoice: string;
  readonly runtimeContextPlacement: string;
  readonly promptLayout?: PromptLayout;
}

export interface ModelStreamRawCaptureRef {
  readonly schema: "agentloop.modelStreamRawCaptureRef/v1";
  /** Deployment-owned opaque reference. Raw bytes never enter the Run event. */
  readonly ref: string;
  readonly capturedBytes: number;
  readonly rawBytes: number;
  readonly rawSha256: string;
  readonly truncated: boolean;
}

export interface ModelStreamReceipt extends ModelProviderIdentity {
  readonly schema: "agentloop.modelStreamReceipt/v1";
  readonly transport: "sse";
  readonly httpStatus: number;
  readonly contentType?: string;
  readonly rawBytes: number;
  readonly rawSha256: string;
  readonly readChunkCount: number;
  readonly sseEventCount: number;
  readonly jsonEventCount: number;
  readonly nonJsonEventCount: number;
  readonly doneEventCount: number;
  readonly unrecognizedJsonEventCount: number;
  readonly unterminatedFinalEventBytes: number;
  readonly finishReasonObserved: boolean;
  readonly sinkEmissionObserved: boolean;
  readonly observedDeltaFields: readonly string[];
  readonly anomalyReasons: readonly string[];
  readonly rawCapture?: ModelStreamRawCaptureRef;
  readonly rawCaptureError?: string;
}

export interface ModelStreamRawCaptureInput {
  readonly schema: "agentloop.modelStreamRawCapture/v1";
  readonly runId: string;
  readonly request: ModelRequestLogContext;
  readonly response: Readonly<{
    status: number;
    contentType?: string;
  }> & ModelProviderIdentity;
  readonly anomalyReasons: readonly string[];
  readonly rawSse: Uint8Array;
  readonly rawBytes: number;
  readonly rawSha256: string;
  readonly truncated: boolean;
}

export type ModelStreamRawCaptureWriter = (
  input: ModelStreamRawCaptureInput,
) => Promise<ModelStreamRawCaptureRef>;

/**
 * Incremental, provider-neutral deltas emitted while one model turn streams.
 * These are transient progress signals, not durable checkpoints; the Runtime
 * still records the aggregated ModelResponse through its normal commit path.
 */
export type ModelStreamEvent =
  | { readonly type: "text_delta"; readonly text: string }
  | { readonly type: "reasoning_delta"; readonly text: string }
  | {
      readonly type: "tool_call_delta";
      readonly index: number;
      readonly id?: string;
      readonly name?: string;
      readonly argumentsDelta: string;
    }
  | {
      /**
       * One tool call's arguments are complete. Adapters emit this as soon as
       * the provider signals a per-item completion (Responses API
       * `function_call_arguments.done`) or, for Chat Completions streaming
       * where only the terminal chunk is authoritative, once the stream ends.
       * Ready events must preserve provider source order: hold a completed
       * later call until earlier declared calls are complete. The Runtime may
       * dispatch immediately and relies on this order for exclusive barriers.
       */
      readonly type: "tool_call_ready";
      readonly index: number;
      readonly id: string;
      readonly name: string;
      readonly arguments: unknown;
    };

export type ModelStreamSink = (event: ModelStreamEvent) => void | Promise<void>;

/**
 * Server-authored progress signal emitted when a model request is retried
 * inside the adapter. The Runtime persists it as a durable `model.retry` event
 * so the UI can surface a bounded retry instead of a silent hang or failure.
 */
export interface ModelRetryInfo extends ModelProviderIdentity {
  /** The 1-based attempt number that just failed. */
  readonly attempt: number;
  /** Total attempts allowed for one model request. */
  readonly maxAttempts: number;
  /** HTTP status that triggered the retry, when the failure was an HTTP response. */
  readonly status?: number;
  /** Bounded upstream error body retained for diagnosing retryable HTTP responses. */
  readonly providerErrorBody?: string;
  /** Backoff delay in milliseconds before the next attempt. */
  readonly delayMs: number;
  /** Sanitized provider-bound request shape, without prompt, tool results, or secrets. */
  readonly request?: ModelRequestLogContext;
}

export type ModelRetryReporter = (info: ModelRetryInfo) => void | Promise<void>;

export interface ModelAdapter {
  /** Explicit adapter guarantee; unknown adapters conservatively retain native exchanges. */
  readonly completedExchangePolicy?: "retain" | "releasable";
  /** Additional protocol guarantee for completed exchanges carrying reasoning.
   * Omitted/retain preserves the exact native continuation. This never grants
   * permission to release unfinished calls, unknown effects or opaque state. */
  readonly reasoningHistoryPolicy?: "retain" | "releasable";
  readonly limits: Readonly<{
    contextWindowTokens: number;
    maxOutputTokens: number;
  }>;
  /**
   * Upper bound for a non-streaming `complete()` request. Runtime uses this
   * for the corresponding Action deadline when the adapter supplies it.
   */
  readonly completeTimeoutMs?: number;
  /**
   * Upper bound for one streaming operation, including its wall-time cap.
   * Runtime uses this for `streamComplete()` Action deadlines.
   */
  readonly operationTimeoutMs?: number;
  /** Controls whether provider reasoning may enter Runtime events visible to clients. */
  readonly reasoningVisibility?: "visible" | "hidden";
  /**
   * Optional Provider-native prompt estimate. Context assembly uses it when
   * available so the same encoder that creates the wire request also informs
   * the budget. Adapters without one retain the Runtime's conservative,
   * provider-neutral estimate.
   */
  estimateInputTokens?(invocation: ModelInvocation): number | undefined;
  /** Optional side-effect-free SDK conversion. Does not dispatch, allocate
   * attempts, record presentation or modify prefix observations. */
  previewInput?(invocation: ModelInvocation, signal?: AbortSignal): Promise<{
    tokens: number; matchingSections?: number; verified: boolean;
  } | undefined>;
  /** Sanitized provider-bound request shape for Runtime observability. */
  requestLogContext?(invocation: ModelInvocation, stream: boolean): ModelRequestLogContext | undefined;
  complete(invocation: ModelInvocation, signal?: AbortSignal): Promise<ModelResponse>;
  /**
   * Streaming variant of complete(). Emits incremental text and tool-call
   * argument deltas through `sink` as they arrive, then resolves to the same
   * aggregated ModelResponse. Adapters without native streaming omit this and
   * the Runtime falls back to complete().
   */
  streamComplete?(
    invocation: ModelInvocation,
    sink: ModelStreamSink,
    signal?: AbortSignal,
  ): Promise<ModelResponse>;
}

export interface CapabilityGrant {
  /** Current Step input constraint. Never confers read access or authorizes conversion. */
  readonly selectedFiles?: readonly { readonly id: string; readonly path: string; readonly sha256: string; readonly continueText?: true }[];
  /** Admitted host context available to domain tools; it confers no additional capability. */
  readonly executionContexts?: readonly import("../planning/execution-context.ts").HostExecutionContext[];
  readonly evaluationContract?: import("../planning/evaluation-contract.ts").GoalEvaluationContract;
  readonly actorUserId: string;
  readonly runId: string;
  readonly planId?: string;
  readonly stepId?: string;
  readonly conversationId?: string;
  readonly depth: number;
  readonly workspaceRoot?: string;
  readonly visibleDirectories: readonly VisibleDirectoryGrant[];
  readonly uploadedSources: readonly UploadedSourceSummary[];
  readonly skillExecutionRoots: readonly SkillExecutionRootGrant[];
  /** Runtime-compiled, immutable inputs for a Skill operation following an exact HIL selection. */
  readonly resolvedOperationBindings: readonly import("./decision-binding.ts").ResolvedOperationBinding[];
  /** Declared package actions Runtime may authenticate as workflow evidence producers. */
  readonly workflowEvidenceBindings?: readonly import("./decision-binding.ts").SkillWorkflowEvidenceBinding[];
  /** Runtime-admitted artifact targets owned by the current execution leaf. */
  readonly artifactTargetIds?: readonly string[];
  readonly allowedToolNames: ReadonlySet<string>;
  /** Optional narrowing of direct model calls. Internal delegates still require allowedToolNames. */
  readonly directToolNames?: ReadonlySet<string>;
  readonly allowedSkillIds: ReadonlySet<string>;
}

export interface VisibleDirectoryGrant {
  readonly id: string;
  readonly name: string;
  readonly path: string;
}

export type UploadedSourceStatus =
  | "uploaded"
  | "ready"
  | "unsupported"
  | "oversized"
  | "unreadable"
  | "extract_failed"
  | "deleted";

export interface UploadedSourceSummary {
  readonly id: string;
  readonly originalName: string;
  readonly mimeType: string;
  readonly extension: string;
  readonly byteSize: number;
  readonly sha256: string;
  readonly status: UploadedSourceStatus;
  readonly summary?: string;
  readonly chunkCount: number;
  readonly truncated: boolean;
}

export interface SkillExecutionRootGrant {
  readonly id: string;
  readonly skillId: string;
  readonly name: string;
  readonly cwd: string;
  readonly path: string;
  readonly packageHash?: string;
  /** Absent preserves legacy package/script access. */
  readonly invocationMode?: "named-actions" | "mixed";
}

export interface RuntimeEvent {
  readonly type: string;
  readonly data: Readonly<Record<string, unknown>>;
}

export type RuntimeEventSink = (event: RuntimeEvent) => Promise<void> | void;

export interface AgentLoopResult {
  /** Host-committed scope transfer, never a completed result. */
  readonly workTransitionApplied?: true;
  readonly output: string;
  readonly deliveryCandidate?: RuntimeDeliveryCandidate;
  readonly messages: readonly ModelMessage[];
  readonly steps: number;
  readonly toolEvidence: readonly AgentLoopToolEvidence[];
  readonly activatedSkillNames: readonly string[];
  readonly completionCaveat?: RuntimeCompletionCaveat;
}

export interface RuntimeCompletionCaveat {
  readonly reason: "deferred_validation" | "process_caveat" | "repair_limit" | "evidence_boundary";
  readonly feedback: string;
}

export interface AgentLoopToolEvidence {
  readonly toolReceipt?: import("./tool-output-protocol.ts").ToolReceipt;
  readonly runtimeObservation?: import("./observation-identity.ts").RuntimeObservation;
  readonly toolCallId: string;
  readonly toolName: string;
  /** Model-facing interface, when different from the canonical execution operation. */
  readonly invokedToolName?: string;
  readonly result: string;
  /** Runtime-authenticated result facts, reduced after `tool.result_committed`. */
  readonly admittedEvidenceKinds?: readonly string[];
  readonly resultRef?: RuntimeResultRef;
  /** Invocation transport/dispatch status; distinct from the returned operation result. */
  readonly invocationStatus?: "completed" | "failed" | "rejected";
  /** Semantic result of the invoked operation, including a returned nonzero exitCode. */
  readonly operationStatus?: "succeeded" | "failed" | "unknown";
  readonly exitCode?: number | null;
  readonly isError: boolean;
  readonly failurePhase?: "prepare" | "execute" | "operation" | "runtime";
  /** Runtime execution-failure identity retained across context and Plan recovery. */
  readonly executionFailure?: {
    readonly schema: "agentloop.executionFailure/v1";
    readonly operationFingerprint: string;
    readonly failureFamilyFingerprint: string;
    readonly failureClass: import("./execution-failure-guard.ts").ExecutionFailureClass;
    readonly gapId?: string;
    readonly state: import("./execution-failure-guard.ts").ExecutionCircuitState;
    readonly decision: import("./execution-failure-guard.ts").ExecutionGuardDecision;
    readonly materialProgress: boolean;
  };
}

export interface CandidateCompletionContext {
  /** Runtime file coverage check. Application checks may add independent evidence. */
  readonly fileDeliveryGap?: { readonly basis: string; readonly feedback: string; readonly failedBoundary?: FailedBoundary };
  readonly canConsiderAdvice?: boolean;
  readonly requestFollowupReview?: boolean;
  readonly reviewSnapshot?: import("./step-lifecycle.ts").StepReviewSnapshot;
  readonly output: string;
  readonly deliveryCandidate?: RuntimeDeliveryCandidate;
  readonly stepSemanticFrame?: Readonly<{
    readonly completionBoundary: readonly string[];
    readonly evidenceMode: string;
    readonly phaseRole: string;
  }>;
  readonly messages: readonly ModelMessage[];
  readonly modelSteps: number;
  readonly toolEvidence: readonly AgentLoopToolEvidence[];
  readonly projectedToolEvidence: readonly AgentLoopToolEvidence[];
  readonly activatedSkillNames: readonly string[];
  /** Runtime-derived basis of the current admitted Step, excluding assessment bookkeeping. */
  readonly decisionBasisDigest?: string;
  /** Observation membership only; interpretation/publication cannot satisfy new_observation. */
  readonly observationBasisDigest?: string;
  readonly contextSummary?: string;
  readonly decisionWorkingSet?: import("./decision-working-set.ts").DecisionWorkingSet;
  readonly currentDecisionView?: import("./current-decision-view.ts").CurrentDecisionViewProjection;
  /** Complete Runtime facts for validation; never derived from the prompt projection. */
  readonly fullDecisionView?: import("./current-decision-view.ts").CurrentDecisionView;
}

export interface CandidateCompletionEvaluation {
  /** No acceptance decision has been committed while Execution considers these observations. */
  readonly advice?: { readonly findings: readonly ReviewFinding[]; readonly attempt: number };
  readonly approved: boolean;
  readonly feedback: string;
  /** Approval permits workflow progression; only the declared method describes the checks. */
  readonly approvalPolicy?: "auto_approve" | "execution" | "assessed";
  readonly assessmentMethod?: "rule" | "model";
  readonly skillQaPerformed?: boolean;
  /** Identity of a missing Runtime obligation, before any repair is attempted. */
  readonly completionGapBasis?: string;
  /** A holistic assessor rejected the candidate for a substantive gap. */
  readonly requiresEvidenceProgress?: boolean;
  /** Runtime blocked this candidate because that substantive gap has no new evidence. */
  readonly evidenceProgressBlocked?: boolean;
  readonly failedBoundary?: FailedBoundary;
  readonly assessmentReused?: boolean;
}
