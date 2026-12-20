import type { RuntimeHumanLoopSubmission } from "../../shared/contracts.ts";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { RuntimeRunInputMessage, RuntimeArtifact, RuntimeArtifactPreview, RuntimeCommandOutput, RuntimeDispatchEnvelope, RuntimeHumanLoopRequest, RuntimeHumanLoopResponse, RuntimeModelSummary, RuntimeRecoveryDetail, RuntimeRoundHistoryEntry, RuntimeRunEvent, RuntimeRunStatus, RuntimeToolArguments, SubmitConversationTask } from "../../shared/contracts.ts";
import type { IdentityService, Principal } from "../identity/service.ts";
import type { RouterAttachmentBroker } from "./task-submission.ts";

export interface RouterTaskApi {
  agents?(tenantId: string, userId: string): Promise<readonly import("../../platform/contracts.ts").AgentSummary[]>;
  authorizeAssignment?(id: string, tenantId: string, userId: string): Promise<boolean>;
  inputMessages?(id: string): Promise<readonly RuntimeRunInputMessage[]>;
  submitInput?(id: string, input: { requestId: string; text: string }): Promise<RuntimeRunInputMessage>;

  submit(task: SubmitConversationTask): Promise<{ readonly id: string; readonly tenantId: string; readonly ownerUserId: string }>;
  models?(tenantId?: string, ownerUserId?: string, agentId?: string, conversationId?: string): Promise<readonly RuntimeModelSummary[]>;
  runtimes?(tenantId?: string, ownerUserId?: string): Promise<readonly { id: string; profile: string }[]>;
  conversations?(tenantId: string, ownerUserId: string, page: { readonly limit: number; readonly offset: number }): Promise<{
    readonly conversations: readonly {
      readonly id: string;
      readonly title: string;
      readonly createdAt: number;
      readonly updatedAt: number;
      readonly runCount: number;
      readonly lastStatus: string;
      readonly boundRuntimeId?: string;
      readonly executionLocation?: "cloud" | "local" | "strict_local";
    }[];
    readonly hasMore: boolean;
    readonly nextOffset?: number;
  }>;
  conversation?(tenantId: string, ownerUserId: string, conversationId: string): Promise<{
    readonly turns: readonly {
      readonly clientMessageId: string;
      readonly input: string;
      readonly requestedModelKey?: string;
      readonly createdAt: number;
      readonly updatedAt: number;
      readonly attachments: readonly { readonly id: string; readonly originalName: string; readonly mediaType: string; readonly byteSize: number }[];
      readonly assignment?: {
        readonly id: string;
        readonly runtimeId: string;
        readonly status: string;
        readonly hasRun: boolean;
        readonly remoteRunId?: string;
        readonly errorCode?: string;
        readonly errorMessage?: string;
      };
    }[];
  } | undefined>;
  deleteConversation?(tenantId: string, ownerUserId: string, conversationId: string): Promise<void>;
  assignment(id: string): Promise<{ readonly assignment: { readonly tenantId: string; readonly ownerUserId: string; readonly conversationId?: string }; readonly run?: RuntimeRunStatus } | undefined>;
  artifacts?(id: string): Promise<{ readonly assignment: { readonly tenantId: string; readonly ownerUserId: string }; readonly artifacts: readonly RuntimeArtifact[] } | undefined>;
  rounds?(id: string): Promise<{ readonly assignment: { readonly tenantId: string; readonly ownerUserId: string }; readonly rounds: readonly RuntimeRoundHistoryEntry[] } | undefined>;
  readArtifact?(id: string, artifactId: string): Promise<{ readonly assignment: { readonly tenantId: string; readonly ownerUserId: string }; readonly artifact: RuntimeArtifact; readonly content: Uint8Array } | undefined>;
  previewArtifact?(id: string, artifactId: string): Promise<{ readonly assignment: { readonly tenantId: string; readonly ownerUserId: string }; readonly preview: RuntimeArtifactPreview } | undefined>;
  heartbeat?(input: { readonly runtimeId: string; readonly status: "ready" | "draining" | "offline"; readonly activeRunCount: number; readonly queuedRunCount: number; readonly maxConcurrentRuns?: number; readonly observedAt: number; readonly runSettings?: import("../../shared/run-settings-contracts.ts").ActiveRunSettings }): Promise<void>;
  cancel?(id: string): Promise<{ readonly assignment: { readonly tenantId: string; readonly ownerUserId: string }; readonly run: RuntimeRunStatus }>;
  events?(id: string, afterSeq: number): Promise<{ readonly assignment: { readonly tenantId: string; readonly ownerUserId: string }; readonly events: readonly RuntimeRunEvent[] } | undefined>;
  latestEvent?(id: string): Promise<{ readonly assignment: { readonly tenantId: string; readonly ownerUserId: string }; readonly event?: RuntimeRunEvent } | undefined>;
  commandOutput?(id: string, toolCallId: string, stream: "stdout" | "stderr"): Promise<{ readonly assignment: { readonly tenantId: string; readonly ownerUserId: string }; readonly output: RuntimeCommandOutput } | undefined>;
  toolArguments?(id: string, toolCallId: string): Promise<{ readonly assignment: { readonly tenantId: string; readonly ownerUserId: string }; readonly arguments: RuntimeToolArguments } | undefined>;
  advanceRecovery?(id: string): Promise<{ readonly assignment: { readonly tenantId: string; readonly ownerUserId: string }; readonly recovery: RuntimeRecoveryDetail } | undefined>;
  resumeRecovery?(id: string): Promise<{ readonly assignment: { readonly tenantId: string; readonly ownerUserId: string }; readonly run: RuntimeRunStatus } | undefined>;
  startFromCheckpoint?(id: string): Promise<{ readonly assignment: { readonly id: string; readonly tenantId: string; readonly ownerUserId: string }; readonly run: RuntimeRunStatus } | undefined>;
  currentHumanLoop?(id: string): Promise<{ readonly assignment: { readonly tenantId: string; readonly ownerUserId: string }; readonly request: RuntimeHumanLoopRequest | undefined } | undefined>;
  respondHumanLoop?(id: string, requestId: string, input: RuntimeHumanLoopSubmission): Promise<{ readonly assignment: { readonly tenantId: string; readonly ownerUserId: string }; readonly response: RuntimeHumanLoopResponse } | undefined>;
}

export type RouterHttpOptions = {
  readonly integrationConfiguration?: (body: unknown, authorization: string | undefined) => Promise<unknown>;
  readonly runSettingsConfiguration?: (body: unknown, authorization: string | undefined) => Promise<unknown>;
  readonly modelConfiguration?: (body: unknown, authorization: string | undefined) => Promise<unknown>;
  readonly platformAdmin?: (principal: Principal, method: string | undefined, path: string, body?: unknown, authorization?: string) => Promise<unknown>;
  readonly authorizeConversation?: (tenantId: string, userId: string, conversationId: string, agentId?: string, bind?: boolean) => Promise<unknown>;
  readonly registerRuntimeSkills?: (body: unknown, authorization: string | undefined) => Promise<unknown>;
  readonly moduleAccess?: (body: unknown, authorization: string | undefined) => Promise<unknown>;
  readonly authorizeRuntime?: (runtimeId: string, authorization: string | undefined, binding: unknown) => void | Promise<void>;
  readonly authorizeRuntimeDispatch?: (envelope: RuntimeDispatchEnvelope, authorization: string | undefined) => Promise<void>;
  readonly authorizeRuntimeAttachment?: (id: string, authorization: string | undefined, binding: string | undefined) => Promise<void>;
  readonly identity?: Pick<IdentityService, "register" | "login" | "authenticate" | "revoke"> & Partial<Pick<IdentityService, "changePassword" | "updateProfile">> & {
    reportPresence?(authorization: string | string[] | undefined, report: import("@zhujun/agentloop-identity").ClientPresenceReport): Promise<void>;
  };
  readonly attachments?: RouterAttachmentBroker;
  readonly runtimeAttachmentToken?: string;
  readonly runtimeDispatchToken?: string;
  readonly webOrigin?: string;
};
interface RouterHttpContext {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  router: RouterTaskApi;
}

export interface UserRouterHttpContext extends RouterHttpContext {
  principal: Principal;
  options: Pick<RouterHttpOptions, "identity" | "attachments" | "authorizeConversation">;
}

export interface AdminRouterHttpContext extends RouterHttpContext {
  principal: Principal;
  options: Pick<RouterHttpOptions, "platformAdmin">;
}

export interface HostRouterHttpContext extends RouterHttpContext {
  options: Pick<RouterHttpOptions, "integrationConfiguration" | "runSettingsConfiguration" | "modelConfiguration" | "attachments" | "registerRuntimeSkills" | "moduleAccess" | "authorizeRuntime" | "authorizeRuntimeDispatch" | "authorizeRuntimeAttachment" | "runtimeAttachmentToken" | "runtimeDispatchToken">;
}
