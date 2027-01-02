import type {
  ConversationAttachmentSnapshot,
  ExecutionLocation,
  PortableResourceRef,
  RuntimeAssignment,
  RuntimeArtifact,
  RuntimeArtifactPreview,
  RuntimeInstance,
  RuntimeKind,
  RuntimeProfile,
  RuntimeRunStatus,
  SubmitConversationTask,
} from "../../shared/contracts.ts";

/** Router-owned state transitions. Persistence adapters must not invent extra states. */
export type AssignmentStatus = "reserved" | "accepted" | "completed" | "failed" | "cancelled" | "unknown" | "expired";

export interface InstanceHeartbeat {
  binding: import("@zhujun/agentloop-agent").AgentExecutionBinding;
  status: "ready"|"offline"|"draining";
  activeRunCount: number;
  maxConcurrentRuns?: number;
  capabilities?: readonly string[];
  code?: string;
}
export interface RuntimeHeartbeat {
  readonly activeAssignmentIds?: readonly string[];
  readonly instances?: readonly InstanceHeartbeat[];
  readonly generation?: number;
  readonly sequence?: number;
  readonly runSettings?: import("../../shared/run-settings-contracts.ts").ActiveRunSettings;
  /** Ephemeral liveness/capacity observation; it is never part of durable Router state. */
  readonly runtimeId: string;
  readonly status: "ready" | "draining" | "offline";
  readonly activeRunCount: number;
  readonly queuedRunCount: number;
  /** The limit enforced by this Host's local admission gate. */
  readonly maxConcurrentRuns?: number;
  readonly observedAt: number;
}

export interface StoredAssignment extends RuntimeAssignment {
  readonly status: AssignmentStatus;
  readonly reservationExpiresAt?: number;
  readonly runtimeEndpoint: string;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

/** A Router-owned failure that occurred before a Runtime admitted a Run. */
export interface DispatchFailure {
  readonly code: string;
  /** Safe, user-observable text. Never pass an upstream exception here. */
  readonly message: string;
}

export interface StoredRuntimeEndpoint {
  readonly id: string;
  readonly endpoint: string;
}

export interface RuntimeCatalogEntry {
  readonly id: string;
  readonly displayName?: string;
  readonly profile: RuntimeProfile;
  readonly kind: RuntimeKind;
  readonly deviceId?: string;
  readonly status: "ready" | "draining" | "offline";
}

export interface StoredConversationSummary {
  readonly agentId?: string;
  readonly releaseId?: string;
  readonly id: string;
  readonly title: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly runCount: number;
  readonly lastStatus: string;
  /** Only Local execution binds the conversation to an exact Runtime. */
  readonly boundRuntimeId?: string;
  readonly executionLocation?: ExecutionLocation;
}

export interface StoredConversationPage {
  readonly conversations: readonly StoredConversationSummary[];
  readonly hasMore: boolean;
  readonly nextOffset?: number;
}

export interface StoredConversationTurn {
  readonly clientMessageId: string;
  readonly input: string;
  /** The user's selection, independent from the model resolved by the Runtime. */
  readonly requestedModelKey?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly attachments: readonly ConversationAttachmentSnapshot[];
  readonly finalTurn?: {
    readonly status: "completed" | "failed" | "cancelled";
    readonly assistantOutput?: string;
    readonly errorCode?: string;
    /** The actual model resolved by the owning Runtime, never a request hint. */
    readonly modelKey?: string;
    readonly completedAt: number;
  };
  readonly assignment?: {
    readonly id: string;
    readonly runtimeId: string;
    readonly runtimeDisplayName?: string;
    readonly executionLocation: ExecutionLocation;
    readonly status: AssignmentStatus;
    readonly hasRun: boolean;
    readonly remoteRunId?: string;
    readonly errorCode?: string;
    readonly errorMessage?: string;
  };
}

/**
 * Router application port. It exposes control-plane operations rather than
 * SQL primitives, so scheduling remains independent of the database adapter.
 */
export interface ControlPlaneRepository {
  seedRuntimes(runtimes: readonly (RuntimeInstance & { readonly endpoint: string })[], now?: number): Promise<void>;
  heartbeat(heartbeat: RuntimeHeartbeat): Promise<void>;
  runtimeEndpoints(tenantId?: string, ownerUserId?: string): Promise<readonly StoredRuntimeEndpoint[]>;
  runtimeCatalog(tenantId?: string, ownerUserId?: string): Promise<readonly RuntimeCatalogEntry[]>;
  listConversations(tenantId: string, ownerUserId: string, page: { readonly limit: number; readonly offset: number }): Promise<StoredConversationPage>;
  conversation(tenantId: string, ownerUserId: string, conversationId: string): Promise<{ readonly turns: readonly StoredConversationTurn[] } | undefined>;
  deleteConversation(tenantId: string, ownerUserId: string, conversationId: string): Promise<void>;
  reserve(task: SubmitConversationTask, input: { readonly heartbeatTtlMs: number; readonly reservationTtlMs: number; readonly now?: number }): Promise<StoredAssignment>;
  markAccepted(assignmentId: string, remoteRunId: string, now?: number): Promise<void>;
  markDispatchFailure(assignmentId: string, failure: DispatchFailure, now?: number): Promise<void>;
  createContinuationAssignment(parentAssignmentId: string, remoteRunId: string, now?: number): Promise<StoredAssignment>;
  observeRun(assignmentId: string, run: RuntimeRunStatus, now?: number): Promise<void>;
  authorizeConversation?(tenantId: string, userId: string, conversationId: string, agentId?: string): Promise<import("../../platform/contracts.ts").AgentExecutionScope>;
  authorizeAssignment?(id: string, tenantId: string, userId: string): Promise<StoredAssignment | undefined>;
  assignment(id: string): Promise<StoredAssignment | undefined>;
  prepareHumanLoopResourceImport?(assignmentId: string, requestId: string, revision: number, attachmentIds: readonly string[]): Promise<void>;
  finishHumanLoopResourceImport?(assignmentId: string, requestId: string, revision: number): Promise<void>;
  unsettledAssignments(afterId: string, limit: number): Promise<readonly StoredAssignment[]>;
}

/** Router's verified artifact projection boundary. A Blob store can replace the shared-workspace adapter. */
export interface RouterArtifactCatalog {
  capture(input: {
    readonly assignmentId: string; readonly tenantId: string; readonly ownerUserId: string;
    readonly conversationId: string; readonly remoteRunId: string; readonly artifacts: readonly RuntimeArtifact[];
  }): Promise<readonly RuntimeArtifact[]>;
  list(assignmentId: string): Promise<readonly RuntimeArtifact[]>;
  read(assignmentId: string, artifactId: string): Promise<{ readonly artifact: RuntimeArtifact; readonly content: Uint8Array } | undefined>;
  preview(assignmentId: string, artifactId: string): Promise<RuntimeArtifactPreview | undefined>;
}

/** Admission is an application concern even when SQL implements the reservation. */
export class RuntimeCapacityError extends Error {
  readonly statusCode = 429;
  readonly code = "runtime_capacity_exhausted";
}

/** A conversation cannot cross execution locations or move between specialized Local Runtimes. */
export class ConversationRuntimeBindingError extends Error {
  readonly statusCode = 409;
  readonly code: "conversation_runtime_conflict" | "conversation_runtime_unavailable";

  constructor(runtimeId: string, reason: "conflict" | "unavailable") {
    super(reason === "conflict"
      ? "当前会话的执行位置或本机 Runtime 与本次请求不一致；请新建会话后再切换。"
      : `当前会话绑定的本机 Runtime ${runtimeId} 暂不可用；为避免能力和上下文错配，系统不会自动迁移，请恢复该 Runtime 或新建会话。`);
    this.code = reason === "conflict" ? "conversation_runtime_conflict" : "conversation_runtime_unavailable";
  }
}

/** A second turn cannot race the dispatch that will establish Runtime ownership. */
export class ConversationDispatchInProgressError extends Error {
  readonly statusCode = 409;
  readonly code = "conversation_dispatch_in_progress";

  constructor() {
    super("当前会话仍在分配 Runtime；请等待本轮派发完成后再提交。");
  }
}

/**
 * A dispatch request may have reached the Host even though its acknowledgement
 * was lost. The Router must retain the reservation and retry its idempotent
 * dispatch key instead of incorrectly declaring the Assignment failed.
 */
export class RuntimeDispatchOutcomeUnknownError extends Error {}
