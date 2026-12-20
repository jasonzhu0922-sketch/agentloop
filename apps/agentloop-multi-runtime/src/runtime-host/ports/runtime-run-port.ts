import type {
  RuntimeRunInputMessage,
  RuntimeArtifact,
  RuntimeArtifactPreview,
  RuntimeCommandOutput,
  RuntimeHumanLoopRequest,
  RuntimeHumanLoopResponse,
  RuntimeRecoveryDetail,
  RuntimeRunEvent,
  RuntimeRoundHistoryEntry,
  RuntimeToolArguments,
} from "../../shared/contracts.ts";

/**
 * The Host application's view of a local Runtime.
 *
 * This is deliberately smaller than the Runtime kernel's RunService: the
 * Host owns transport/admission, while planning, evidence, assessment and
 * terminal commitment stay behind this port in the Runtime implementation.
 */
export interface RuntimeHostRunPort {
  ensureConversation(actorUserId: string, conversationId: string, input: string): Promise<void>;
  startConversation(actorUserId: string, input: unknown, options?: {
    readonly conversationId?: string;
    readonly sourceIds?: readonly string[];
    /** Application-authorized Connector connection IDs resolved by the Host. */
    readonly connectorConnectionIds?: readonly string[];
    readonly allowDangerousTools?: boolean;
    readonly modelKey?: string;
  }, persistence?: { persist(run: { id: string; ownerUserId: string; conversationId?: string }): Promise<void> }): Promise<RuntimeHostRun>;
  get(actorUserId: string, runId: string): Promise<RuntimeHostRun>;
  submitInput?(actorUserId: string, runId: string, input: { readonly requestId: string; readonly text: string }): Promise<RuntimeRunInputMessage>;
  inputMessages?(actorUserId: string, runId: string): Promise<readonly RuntimeRunInputMessage[]>;
  roundHistory?(actorUserId: string, runId: string): Promise<readonly RuntimeRoundHistoryEntry[]>;
  cancel?(actorUserId: string, runId: string): Promise<RuntimeHostRun>;
  events?(actorUserId: string, runId: string): Promise<readonly RuntimeRunEvent[]>;
  latestEvent?(actorUserId: string, runId: string): Promise<RuntimeRunEvent | undefined>;
  processArtifacts?(actorUserId: string, runId: string): Promise<readonly RuntimeArtifact[]>;
  readProcessArtifact?(actorUserId: string, runId: string, artifactId: string): Promise<{
    readonly artifact: RuntimeArtifact;
    readonly content: Uint8Array;
  }>;
  previewProcessArtifact?(actorUserId: string, runId: string, artifactId: string): Promise<RuntimeArtifactPreview>;
  readCommandOutput?(actorUserId: string, runId: string, toolCallId: string, stream: "stdout" | "stderr"): Promise<RuntimeCommandOutput>;
  readToolArguments?(actorUserId: string, runId: string, toolCallId: string): Promise<RuntimeToolArguments>;
  advanceRecovery?(actorUserId: string, runId: string): Promise<RuntimeRecoveryDetail>;
  resumeRecovery?(actorUserId: string, runId: string): Promise<RuntimeHostRun>;
  checkpointForRun?(actorUserId: string, runId: string): Promise<RuntimeRunCheckpoint | undefined>;
  startFromCheckpoint?(actorUserId: string, checkpointId: string): Promise<RuntimeHostRun>;
  currentHumanLoop?(actorUserId: string, runId: string): Promise<RuntimeHumanLoopRequest | undefined>;
  respondHumanLoop?(actorUserId: string, runId: string, requestId: string, value: unknown, expectedRevision: unknown): Promise<RuntimeHumanLoopResponse>;
}

export interface RuntimeHostRun {
  readonly conversationId?: string;
  readonly usage?: import("../../shared/contracts.ts").RuntimeRunUsage;
  readonly id: string;
  readonly status: "running" | "completed" | "failed" | "cancelled";
  readonly modelKey?: string;
  readonly output?: string;
  readonly errorCode?: string;
  readonly finishedAt?: number;
}

export interface RuntimeRunCheckpoint {
  readonly id: string;
  readonly reason: "execution_authority_lost";
  readonly childRunId?: string;
}
