import type { AgentExecutionBinding } from "../platform/contracts.ts";
export type RuntimeProfile = "general" | "artifact";
export type RuntimeStatus = "ready" | "draining" | "offline";
export type RuntimeKind = "cloud" | "local";

export type ExecutionTarget = { readonly kind: "cloud_pool"; readonly profile?: RuntimeProfile; readonly region?: string };
export type DataPolicy = { readonly mode: "cloud" };

/** The data plane that actually executed a conversation turn. */
export type ExecutionLocation = "cloud" | "local" | "strict_local"; // Historical provenance remains readable.

export interface RuntimeInstance {
  readonly id: string;
  /** Human-readable Runtime identity for user-facing provenance. */
  readonly displayName?: string;
  readonly kind?: RuntimeKind;
  readonly deviceId?: string;
  readonly profile: RuntimeProfile;
  readonly capabilities: readonly string[];
  readonly maxConcurrentRuns: number;
  readonly activeRunCount: number;
  readonly status: RuntimeStatus;
}

export interface PortableResourceRef {
  readonly attachmentId: string;
  readonly uri: string;
  readonly sha256: string;
  readonly mediaType: string;
  readonly originalName: string;
  readonly byteSize: number;
}

/**
 * User-visible attachment metadata retained with a conversation turn.  It is
 * deliberately limited to presentation metadata: no file content, URI, hash,
 * or local filesystem path crosses this boundary.
 */
export interface ConversationAttachmentSnapshot {
  readonly id: string;
  readonly originalName: string;
  readonly mediaType: string;
  readonly byteSize: number;
}

interface RuntimeDispatchBase {
  readonly assignmentId: string;
  readonly dispatchKey: string;
  readonly subject: { readonly tenantId: string; readonly userId: string };
  readonly conversationId: string;
  readonly input: string;
  readonly executionTarget?: ExecutionTarget;
  readonly dataPolicy?: DataPolicy;
  readonly requestedRuntimeId?: string;
  readonly requestedProfile?: RuntimeProfile;
  readonly requestedModelKey?: string;
  readonly allowDangerousTools: boolean;
  readonly resourceRefs: readonly PortableResourceRef[];
}

/** v1 is an explicit general-agent adapter; v2 requires complete execution ownership. */
export type RuntimeDispatchEnvelope = RuntimeDispatchBase & (
  | { readonly schema: "agentloop.runtimeDispatch/v1"; readonly binding?: never }
  | { readonly schema: "agentloop.runtimeDispatch/v2"; readonly binding: AgentExecutionBinding }
);

export interface FinalTurnSummary {
  readonly assignmentId: string;
  readonly remoteRunId: string;
  readonly status: "completed" | "failed" | "cancelled";
  readonly assistantOutput?: string;
  readonly errorCode?: string;
  readonly completedAt: number;
  readonly artifactRefs: readonly {
    readonly id: string;
    readonly name: string;
    readonly mimeType: string;
    readonly byteSize: number;
  }[];
}

export interface RuntimeDispatchResult {
  readonly remoteRunId: string;
}

/**
 * Stable Router-to-Host artifact projection. Runtime-only filesystem helpers
 * and acceptance implementation types never cross the process boundary.
 */
export interface RuntimeArtifact {
  readonly runId: string;
  readonly id: string;
  readonly path: string;
  readonly name: string;
  readonly bytes: number;
  readonly mimeType: string;
  readonly role: "final" | "process";
  readonly sourceTool: "register_artifacts" | "computer_write_file" | "computer_patch_file" | "computer_run_command" | "convert_artifact" | "verify_artifact_acceptance";
  readonly previewable: boolean;
  readonly registration?: { readonly status: "registered"; readonly versionId: string; readonly registeredAt: number; readonly sourceRunId: string };
  readonly title?: string;
  readonly artifactRef?: string;
  readonly sha256?: string;
  readonly verification?: {
    readonly file: "verified" | "unverified";
    readonly result: "accepted" | "unverified";
    readonly delivery: "committed" | "uncommitted";
    readonly targetIds: readonly string[];
    readonly limitations: readonly string[];
  };
}

/** Preview bodies are rendered by the browser artifact component; Router does not interpret their format-specific structure. */
export type RuntimeArtifactPreview = unknown;

/** Stable command-output reference projection. */
export interface RuntimeCommandOutput {
  readonly toolCallId: string;
  readonly stream: "stdout" | "stderr";
  readonly content: string;
  readonly path?: string;
  readonly sha256?: string;
  readonly bytes?: number;
  readonly characters?: number;
}

/** Stable tool-argument reference projection. The arguments remain JSON data rather than Runtime objects. */
export interface RuntimeToolArguments {
  readonly toolCallId: string;
  readonly arguments: unknown;
  readonly content: string;
  readonly path?: string;
  readonly sha256?: string;
  readonly bytes?: number;
  readonly characters?: number;
}

/** Router may address an open HIL request but never evaluates its Runtime-owned response schema. */
export interface RuntimeHumanLoopSubmission {
  readonly value: unknown;
  readonly expectedRevision: number;
  /** Router-resolved, immutable resources; never accepted directly from browser JSON. */
  readonly supplementalResources?: {
    readonly subject: { readonly tenantId: string; readonly userId: string };
    readonly conversationId: string;
    readonly refs: readonly PortableResourceRef[];
  };
}

export interface RuntimeHumanLoopRequest {
  readonly schema: "agentloop.humanLoopRequest/v1";
  readonly id: string;
  readonly runId: string;
  readonly planId?: string;
  readonly stepId?: string;
  readonly actionId?: string;
  readonly origin: string;
  readonly kind: string;
  readonly title: string;
  readonly prompt: string;
  readonly rationale: string;
  readonly evidenceRefs: readonly string[];
  readonly responseSchema: unknown;
  readonly resume: unknown;
  readonly status: string;
  readonly revision: number;
  readonly createdAt: number;
  readonly resolvedAt?: number;
}

export interface RuntimeHumanLoopResponse {
  readonly schema: "agentloop.humanLoopResponse/v1";
  readonly id: string;
  readonly requestId: string;
  readonly runId: string;
  readonly requestRevision: number;
  readonly value: unknown;
  readonly actorUserId: string;
  readonly createdAt: number;
}

/** Recovery policy is Host-owned. Router transports this opaque, JSON-compatible observation without interpreting it. */
export interface RuntimeRecoveryDetail {
  readonly state?: unknown;
  readonly action?: unknown;
  readonly decisions: readonly unknown[];
  readonly planRevisionAssessments: readonly unknown[];
  readonly userResponses: readonly unknown[];
}

/** Observed provider usage, summed once per model.request.completed event across every phase.
 * Missing fields mean unknown; sums can be partial (see request coverage). */
export interface RuntimeRunUsage {
  readonly requestCount: number;
  readonly completedRequests: number;
  readonly failedRequests: number;
  readonly reportedRequests: number;
  readonly cacheReportedRequests: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly cacheReadInputTokens?: number;
  readonly cacheWriteInputTokens?: number;
  /** Same completed requests with valid, explicitly reported cache reads and input totals. */
  readonly cacheReadCoveredRequests?: number;
  readonly cacheReadCoveredInputTokens?: number;
  readonly cacheReadCoveredTokens?: number;
}

export interface RuntimeRunStatus {
  readonly usage?: RuntimeRunUsage;
  readonly remoteRunId: string;
  readonly status: "running" | "completed" | "failed" | "cancelled";
  /**
   * The model key resolved by the owning Runtime for this Run.  This is
   * execution provenance, rather than the browser's requested model choice.
   */
  readonly modelKey?: string;
  readonly output?: string;
  /**
   * A Host-approved explanation for a failed Run. This is deliberately
   * separate from `output`, whose meaning is otherwise runtime-internal.
   */
  readonly partialOutput?: string;
  readonly errorCode?: string;
  /** User-observable terminal failure text projected from the Host Run event. */
  readonly errorMessage?: string;
  readonly finishedAt?: number;
  readonly artifacts?: readonly RuntimeArtifact[];
  readonly checkpoint?: {
    readonly id: string;
    readonly reason: "execution_authority_lost";
    readonly childRunId?: string;
  };
}

export interface RuntimePlanAdmission {
  readonly schema: "agentloop.planAdmission/v1";
  readonly policy: "progressive-v1";
  readonly mode: "final" | "provisional";
  readonly planningStateRevision: number;
  readonly executableStepIds: readonly string[];
  readonly obligationIds: readonly string[];
}

export interface RuntimeRoundHistoryEntry {
  readonly admission?: RuntimePlanAdmission;
  readonly roundScope?: { readonly kind: "delivery" | "prerequisite"; readonly targetIds: readonly string[]; readonly purpose: string; readonly completionBoundary: string; readonly continuation: string } | { readonly schema: "agentloop.roundScope/v2"; readonly kind: "exploration"; readonly supportsTargetIds: readonly string[]; readonly purpose: string; readonly completionBoundary: string; readonly continuation: string; readonly stopCondition: string };
  readonly roundNumber: number;
  readonly status: string;
  readonly planId?: string;
  readonly revision: number;
  readonly result?: {
    readonly schema: "agentloop.roundResult/v1";
    readonly runId: string;
    readonly roundNumber: number;
    readonly planId: string;
    readonly planVersion: number;
    readonly canonicalRevision: number;
    readonly admission?: RuntimePlanAdmission;
    readonly output: string;
    readonly reasonCode: string;
    readonly decision: {
      readonly kind: "complete_goal" | "next_round";
      readonly canonicalRevision: number;
      readonly openGapIds?: readonly string[];
      readonly openTargetIds?: readonly string[];
    };
    readonly steps: readonly { readonly stepId: string; readonly result: { readonly schema: "agentloop.resultRef/v1"; readonly resultId: string }; readonly assessmentId: string }[];
  };
}

export interface RuntimeRunEvent {
  readonly seq: number;
  readonly type: string;
  readonly data: Readonly<Record<string, unknown>>;
  readonly createdAt: number;
}

/** Public model metadata. Provider credentials and upstream model names stay on the Host. */
export interface RuntimeModelSummary {
  readonly key: string;
  readonly displayName: string;
  /** Optional catalog default; older Hosts retain first-model selection compatibility. */
  readonly isDefault?: boolean;
  readonly supportsRuntimePromptLayout?: boolean;
  readonly supportedPromptLayouts?: readonly ("legacy" | "stable-prefix-v1" | "history-prefix-v1" | "history-prefix-v2")[];
}

/** Router's transport-neutral control port for any Runtime execution target. */
export interface RuntimeControlPort {
  dispatch(envelope: RuntimeDispatchEnvelope): Promise<RuntimeDispatchResult>;
  models?(binding?:AgentExecutionBinding): Promise<readonly RuntimeModelSummary[]>;
  getRun?(remoteRunId: string): Promise<RuntimeRunStatus>;
  submitInput?(remoteRunId: string, input: { readonly requestId: string; readonly text: string }): Promise<RuntimeRunInputMessage>;
  inputMessages?(remoteRunId: string): Promise<readonly RuntimeRunInputMessage[]>;
  rounds?(remoteRunId: string): Promise<readonly RuntimeRoundHistoryEntry[]>;
  artifacts?(remoteRunId: string): Promise<readonly RuntimeArtifact[]>;
  readArtifact?(remoteRunId: string, artifactId: string): Promise<{ readonly artifact: RuntimeArtifact; readonly content: Uint8Array }>;
  previewArtifact?(remoteRunId: string, artifactId: string): Promise<RuntimeArtifactPreview>;
  cancelRun?(remoteRunId: string): Promise<RuntimeRunStatus>;
  events?(remoteRunId: string, afterSeq: number): Promise<readonly RuntimeRunEvent[]>;
  latestEvent?(remoteRunId: string): Promise<RuntimeRunEvent | undefined>;
  commandOutput?(remoteRunId: string, toolCallId: string, stream: "stdout" | "stderr"): Promise<RuntimeCommandOutput>;
  toolArguments?(remoteRunId: string, toolCallId: string): Promise<RuntimeToolArguments>;
  /** Advances the Host-owned recovery planner for a paused Run. */
  advanceRecovery?(remoteRunId: string): Promise<RuntimeRecoveryDetail>;
  /** Resumes a Host-admitted, replay-safe recovery action. */
  resumeRecovery?(remoteRunId: string): Promise<RuntimeRunStatus>;
  /** Starts a new child Run from the failed Run's persisted checkpoint. */
  startFromCheckpoint?(remoteRunId: string): Promise<RuntimeRunStatus>;
  currentHumanLoop?(remoteRunId: string): Promise<RuntimeHumanLoopRequest | undefined>;
  respondHumanLoop?(remoteRunId: string, requestId: string, input: RuntimeHumanLoopSubmission): Promise<RuntimeHumanLoopResponse>;
}


/**
 * Application-side integration boundary. A Runtime Host may call this gateway
 * with trusted run context; the Router resolves user/tenant policy and returns
 * a neutral upstream result. It never grants the Host a local path or a
 * long-lived browser/business credential.
 */
export interface RouterIntegrationGateway {
  invoke(input: RouterIntegrationInvocation): Promise<RouterIntegrationResult>;
}

export interface RouterIntegrationInvocation {
  readonly tenantId: string;
  readonly userId: string;
  readonly conversationId: string;
  readonly assignmentId: string;
  readonly remoteRunId: string;
  readonly integrationKey: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}

export interface RouterIntegrationResult {
  readonly schema: "agentloop.routerIntegrationResult/v1";
  readonly output: unknown;
  readonly expiresAt: string;
}

export interface SubmitConversationTask {
  /** v3 user protocol supplies only agentId; Release and storage domain are server-owned. */
  readonly agentId?: string;
  readonly tenantId: string;
  readonly ownerUserId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly input: string;
  readonly executionTarget?: ExecutionTarget;
  readonly dataPolicy?: DataPolicy;
  /** Optional explicit Host selection. Omit it to use Router load-balancing. */
  readonly requestedRuntimeId?: string;
  readonly requestedProfile?: RuntimeProfile;
  readonly requiredCapabilities?: readonly string[];
  readonly requestedModelKey?: string;
  readonly allowDangerousTools?: boolean;
  readonly resourceRefs?: readonly PortableResourceRef[];
}

export interface RuntimeAssignment {
  readonly binding?: AgentExecutionBinding;
  /** Original Host receipt retained for checkpoint continuations. */
  readonly controlAssignmentId?: string;
  readonly controlDispatchKey?: string;
  readonly id: string;
  readonly runtimeId: string;
  readonly dispatchKey: string;
  readonly remoteRunId: string;
  readonly tenantId: string;
  readonly conversationId: string;
  readonly ownerUserId: string;
}

/** Wire projection of a Runtime-owned input, with no competing Router writer. */
export interface RuntimeRunInputMessage {
  readonly id: string; readonly runId: string; readonly conversationId?: string; readonly requestId: string;
  readonly seq: number; readonly text: string;
  readonly status: "accepted" | "processing" | "applied" | "answered" | "needs_clarification" | "unprocessed";
  readonly decision?: Readonly<Record<string, unknown>>;
  readonly createdAt: number; readonly updatedAt: number;
}
