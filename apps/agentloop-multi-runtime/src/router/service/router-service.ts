import { LEGACY_GENERAL_SCOPE } from "../../platform/contracts.ts";
import type { RuntimeHumanLoopSubmission } from "../../shared/contracts.ts";
import type { AgentRegistry } from "../../platform/registry.ts";
import { controlBinding } from "../../shared/runtime-binding.ts";
import { assertCloudTask } from "./cloud-task-policy.ts";
import type { RuntimeArtifact, RuntimeCommandOutput, RuntimeControlPort, RuntimeDispatchEnvelope, RuntimeModelSummary, RuntimeRecoveryDetail, RuntimeRoundHistoryEntry, RuntimeRunEvent, RuntimeRunStatus, RuntimeToolArguments, SubmitConversationTask } from "../../shared/contracts.ts";
import {
  RuntimeCapacityError,
  RuntimeDispatchOutcomeUnknownError,
  type ControlPlaneRepository,
  type DispatchFailure,
  type RouterArtifactCatalog,
  type RuntimeCatalogEntry,
  type StoredAssignment,
} from "../ports/control-plane-contracts.ts";

export interface RouterDispatchFailureLog {
  readonly assignmentId: string;
  readonly runtimeId: string;
  readonly conversationId: string;
  readonly dispatchKey: string;
  readonly code: string;
  /** Redacted operational diagnostic. It is never stored in the control plane. */
  readonly diagnostic: string;
}

export class RouterService {
  private readonly store: ControlPlaneRepository;
  private readonly endpointFactory: (endpoint: string, assignment?: StoredAssignment) => RuntimeControlPort;
  private readonly heartbeatTtlMs: number;
  private readonly reservationTtlMs: number;
  private readonly now: () => number;
  private readonly artifactsCatalog?: RouterArtifactCatalog;
  private readonly onDispatchFailure?: (event: RouterDispatchFailureLog) => void;
  private readonly registry?: AgentRegistry;
  private observationCursor = "";
  private reconciliation?: Promise<void>;

  constructor(input: {
    readonly registry?: AgentRegistry;
    readonly store: ControlPlaneRepository;
    readonly endpointFactory: (endpoint: string, assignment?: StoredAssignment) => RuntimeControlPort;
    readonly heartbeatTtlMs?: number;
    readonly reservationTtlMs?: number;
    readonly now?: () => number;
    readonly artifactsCatalog?: RouterArtifactCatalog;
    readonly onDispatchFailure?: (event: RouterDispatchFailureLog) => void;
  }) {
    this.store = input.store;
    this.registry = input.registry;
    this.endpointFactory = (endpoint, assignment) => {
      if (!/^https?:\/\//.test(endpoint)) throw Object.assign(new Error("retired_device_runtime: use Desktop for device execution"), { statusCode: 410 });
      return input.endpointFactory(endpoint, assignment);
    };
    this.heartbeatTtlMs = input.heartbeatTtlMs ?? 15_000;
    this.reservationTtlMs = input.reservationTtlMs ?? 30_000;
    this.now = input.now ?? Date.now;
    this.artifactsCatalog = input.artifactsCatalog;
    this.onDispatchFailure = input.onDispatchFailure;
  }

  async agents(tenantId: string, userId: string) { return await this.registry?.agents(tenantId, userId) ?? []; }

  async authorizeAssignment(id: string, tenantId: string, userId: string): Promise<boolean> {
    if (!this.store.authorizeAssignment) throw new Error("persistent_authorization_not_configured");
    return (await this.store.authorizeAssignment(id, tenantId, userId)) !== undefined;
  }

  async submit(task: SubmitConversationTask): Promise<StoredAssignment> {
    assertCloudTask(task);
    let assignment = await this.store.reserve(task, {
      heartbeatTtlMs: this.heartbeatTtlMs,
      reservationTtlMs: this.reservationTtlMs,
      now: this.now(),
    });
    if (assignment.status !== "reserved") return assignment;
    const endpoint = this.endpointFactory(assignment.runtimeEndpoint, assignment);
    try {
      const result = await endpoint.dispatch(toEnvelope(task, assignment));
      await this.store.markAccepted(assignment.id, result.remoteRunId, this.now());
      assignment = (await this.store.assignment(assignment.id)) ?? assignment;
      return assignment;
    } catch (error) {
      if (error instanceof RuntimeDispatchOutcomeUnknownError) throw error;
      const failure = dispatchFailureFor(error);
      await this.store.markDispatchFailure(assignment.id, failure, this.now());
      this.emitDispatchFailure({
        assignmentId: assignment.id,
        runtimeId: assignment.runtimeId,
        conversationId: assignment.conversationId,
        dispatchKey: assignment.dispatchKey,
        code: failure.code,
        diagnostic: diagnosticFor(error),
      });
      if (isRuntimeCapacityFailure(error)) throw new RuntimeCapacityError("runtime_capacity_exhausted");
      const failed = await this.store.assignment(assignment.id);
      if (failed?.status === "failed") return failed;
      throw error;
    }
  }

  async models(tenantId?: string, ownerUserId?: string, agentId = "general-agent", conversationId?: string): Promise<readonly RuntimeModelSummary[]> {
    const scope = this.registry && tenantId && ownerUserId ? conversationId && this.store.authorizeConversation ? await this.store.authorizeConversation(tenantId, ownerUserId, conversationId, agentId) : await this.registry.resolve(tenantId, ownerUserId, agentId) : undefined;
    const deployments = this.registry ? await this.registry.list<import("../../platform/contracts.ts").AgentDeployment>("deployment") : [];
    const matching = scope ? deployments.filter(d => d.agentId === scope.agentId && d.releaseId === scope.releaseId && d.storageDomainId === scope.storageDomainId) : [];
    const seen = new Map<string, RuntimeModelSummary>();
    // Only cloud Host catalogs participate in the Web model selection.
    const catalogs = await Promise.all((await this.store.runtimeEndpoints()).filter(runtime => matching.some(d => d.runtimeId === runtime.id) || (agentId === "general-agent" && (!this.registry || scope?.releaseId === LEGACY_GENERAL_SCOPE.releaseId) && !deployments.some(d => d.runtimeId === runtime.id))).map(async (runtime) => {
      const d = matching.find(item=>item.runtimeId===runtime.id && item.endpoint===runtime.endpoint);
      if (!d && deployments.some(item=>item.runtimeId===runtime.id)) return [];
      try {
        return await this.endpointFactory(runtime.endpoint).models?.(d && {
          agentId:d.agentId,releaseId:d.releaseId,storageDomainId:d.storageDomainId,runtimeId:d.runtimeId,protocolVersion:2
        }) ?? [];
      } catch { return []; }
    }));
    for (const models of catalogs) for (const model of models) if (!seen.has(model.key)) seen.set(model.key, model);
    return [...seen.values()].sort((left, right) => left.key.localeCompare(right.key));
  }

  /** Reconcile projection only. Never dispatch, resume, cancel, or infer failure from transport errors. */
  reconcileAssignments(limit = 100): Promise<void> {
    if (this.reconciliation !== undefined) return this.reconciliation;
    this.reconciliation = this.reconcileAssignmentBatch(limit).finally(() => { this.reconciliation = undefined; });
    return this.reconciliation;
  }

  private async reconcileAssignmentBatch(limit: number): Promise<void> {
    let assignments = await this.store.unsettledAssignments(this.observationCursor, limit);
    if (assignments.length === 0 && this.observationCursor !== "") {
      this.observationCursor = "";
      assignments = await this.store.unsettledAssignments("", limit);
    }
    assignments = assignments.filter(assignment => !assignment.runtimeEndpoint.startsWith("local-runtime://"));
    for (let offset = 0; offset < assignments.length; offset += 4) {
      await Promise.all(assignments.slice(offset, offset + 4).map(async (assignment) => {
        let run: RuntimeRunStatus | undefined;
        try {
          run = await this.endpointFactory(assignment.runtimeEndpoint, assignment).getRun?.(assignment.remoteRunId);
          if (run !== undefined && run.remoteRunId === assignment.remoteRunId) await this.observeHostRun(assignment, run);
        }
        catch { return; } // Keep the last observed state; retry on a later pass.
      }));
    }
    this.observationCursor = assignments.at(-1)?.id ?? "";
  }

  async runtimes(tenantId?: string, ownerUserId?: string): Promise<readonly RuntimeCatalogEntry[]> {
    return await this.store.runtimeCatalog(tenantId, ownerUserId);
  }

  async conversations(
    tenantId: string,
    ownerUserId: string,
    page: { readonly limit: number; readonly offset: number },
  ) {
    return await this.store.listConversations(tenantId, ownerUserId, page);
  }

  async conversation(tenantId: string, ownerUserId: string, conversationId: string) {
    return await this.store.conversation(tenantId, ownerUserId, conversationId);
  }

  async deleteConversation(tenantId: string, ownerUserId: string, conversationId: string): Promise<void> {
    await this.store.deleteConversation(tenantId, ownerUserId, conversationId);
  }

  async assignment(id: string): Promise<{ readonly assignment: StoredAssignment; readonly run?: RuntimeRunStatus } | undefined> {
    const assignment = await this.store.assignment(id);
    if (assignment === undefined) return undefined;
    if (assignment.remoteRunId.length === 0 || assignment.runtimeEndpoint.startsWith("local-runtime://")) return { assignment };
    try {
      const run = await this.endpointFactory(assignment.runtimeEndpoint, assignment).getRun?.(assignment.remoteRunId);
      if (run !== undefined && run.remoteRunId === assignment.remoteRunId) await this.observeHostRun(assignment, run);
      const refreshed = await this.store.assignment(id);
      return {
        assignment: refreshed ?? assignment,
        ...(run === undefined ? {} : { run: mergeObservedFailure(run, refreshed ?? assignment) }),
      };
    } catch {
      return { assignment: ["completed","failed","cancelled"].includes(assignment.status) ? assignment : { ...assignment, status: "unknown" } };
    }
  }

  async artifacts(id: string): Promise<{ readonly assignment: StoredAssignment; readonly artifacts: readonly RuntimeArtifact[] } | undefined> {
    const assignment = await this.store.assignment(id);
    if (assignment === undefined) return undefined;
    if (assignment.remoteRunId.length === 0) return { assignment, artifacts: [] };
    const catalogued = await this.artifactsCatalog?.list(assignment.id) ?? [];
    let artifacts: readonly RuntimeArtifact[];
    try { artifacts = await this.endpointFactory(assignment.runtimeEndpoint, assignment).artifacts?.(assignment.remoteRunId) ?? []; }
    catch (error) { if (assignment.binding && catalogued.length) return { assignment, artifacts: catalogued }; throw error; }
    const current = await this.captureArtifacts(assignment, artifacts);
    const ids = new Set(current.map(item => item.id));
    return { assignment, artifacts: [...current, ...catalogued.filter(item => !ids.has(item.id))] };
  }

  async inputMessages(id: string) {
    const assignment = await this.store.assignment(id);
    if (assignment === undefined || !assignment.remoteRunId) throw new RangeError("assignment_not_found");
    const endpoint = this.endpointFactory(assignment.runtimeEndpoint, assignment);
    if (endpoint.inputMessages === undefined) throw new TypeError("runtime_input_not_available");
    return await endpoint.inputMessages(assignment.remoteRunId);
  }
  async submitInput(id: string, input: { requestId: string; text: string }) {
    const assignment = await this.store.assignment(id);
    if (assignment === undefined || !assignment.remoteRunId) throw new RangeError("assignment_not_found");
    const endpoint = this.endpointFactory(assignment.runtimeEndpoint, assignment);
    if (endpoint.submitInput === undefined) throw new TypeError("runtime_input_not_available");
    return await endpoint.submitInput(assignment.remoteRunId, input);
  }

  async rounds(id: string): Promise<{ readonly assignment: StoredAssignment; readonly rounds: readonly RuntimeRoundHistoryEntry[] } | undefined> {
    const assignment = await this.store.assignment(id);
    if (assignment === undefined) return undefined;
    if (assignment.remoteRunId.length === 0) return { assignment, rounds: [] };
    const rounds = await this.endpointFactory(assignment.runtimeEndpoint, assignment).rounds?.(assignment.remoteRunId) ?? [];
    return { assignment, rounds };
  }

  async readArtifact(id: string, artifactId: string): Promise<{ readonly assignment: StoredAssignment; readonly artifact: RuntimeArtifact; readonly content: Uint8Array } | undefined> {
    const assignment = await this.store.assignment(id);
    if (assignment === undefined || assignment.remoteRunId.length === 0) return undefined;
    if (assignment.binding && ["completed", "failed", "cancelled"].includes(assignment.status)) {
      const archived = await this.artifactsCatalog?.read(assignment.id, artifactId);
      if (archived) return { assignment, ...archived };
    }
    const endpoint = this.endpointFactory(assignment.runtimeEndpoint, assignment);
    const registered = (await endpoint.artifacts?.(assignment.remoteRunId) ?? []).some(item => item.id === artifactId && item.registration?.status === "registered");
    if (registered) {
      const snapshot = await endpoint.readArtifact?.(assignment.remoteRunId, artifactId);
      return snapshot === undefined ? undefined : { assignment, ...snapshot };
    }
    const catalogued = await this.artifactsCatalog?.read(assignment.id, artifactId);
    if (catalogued !== undefined) return { assignment, ...catalogued };
    const result = await this.endpointFactory(assignment.runtimeEndpoint, assignment).readArtifact?.(assignment.remoteRunId, artifactId);
    return result === undefined ? undefined : { assignment, ...result };
  }

  async previewArtifact(id: string, artifactId: string): Promise<{ readonly assignment: StoredAssignment; readonly preview: unknown } | undefined> {
    const assignment = await this.store.assignment(id);
    if (assignment === undefined || assignment.remoteRunId.length === 0) return undefined;
    if (assignment.binding && ["completed", "failed", "cancelled"].includes(assignment.status)) { const archived = await this.artifactsCatalog?.preview(assignment.id, artifactId); if (archived !== undefined) return { assignment, preview: archived }; }
    const endpoint = this.endpointFactory(assignment.runtimeEndpoint, assignment);
    const registered = (await endpoint.artifacts?.(assignment.remoteRunId) ?? []).some(item => item.id === artifactId && item.registration?.status === "registered");
    if (registered) {
      const snapshot = await endpoint.previewArtifact?.(assignment.remoteRunId, artifactId);
      return snapshot === undefined ? undefined : { assignment, preview: snapshot };
    }
    const catalogued = await this.artifactsCatalog?.preview(assignment.id, artifactId);
    if (catalogued !== undefined) return { assignment, preview: catalogued };
    const preview = await this.endpointFactory(assignment.runtimeEndpoint, assignment).previewArtifact?.(assignment.remoteRunId, artifactId);
    return preview === undefined ? undefined : { assignment, preview };
  }

  async cancel(id: string): Promise<{ readonly assignment: StoredAssignment; readonly run: RuntimeRunStatus }> {
    const assignment = await this.store.assignment(id);
    if (assignment === undefined || assignment.remoteRunId.length === 0) throw new RangeError("assignment is not cancellable");
    const endpoint = this.endpointFactory(assignment.runtimeEndpoint, assignment);
    if (endpoint.cancelRun === undefined) throw new TypeError("Runtime endpoint does not support cancellation");
    const run = await endpoint.cancelRun(assignment.remoteRunId);
    await this.store.observeRun(assignment.id, run, this.now());
    return { assignment: (await this.store.assignment(id)) ?? assignment, run };
  }

  async events(id: string, afterSeq: number): Promise<{ readonly assignment: StoredAssignment; readonly events: readonly RuntimeRunEvent[] } | undefined> {
    const assignment = await this.store.assignment(id);
    if (assignment === undefined) return undefined;
    if (assignment.remoteRunId.length === 0) return { assignment, events: [] };
    const events = await this.endpointFactory(assignment.runtimeEndpoint, assignment).events?.(assignment.remoteRunId, afterSeq) ?? [];
    const terminalEventRun = terminalRunFromEvents(events, assignment.remoteRunId);
    if (terminalEventRun === undefined) return { assignment, events };

    // A terminal event is only a lightweight notification. Hydrate it from
    // the Host before emitting it to the browser, so the persisted turn and
    // shared artifact catalog are already coherent when the UI handles the
    // event and requests its final products.
    const terminalRun = await this.hydrateTerminalEventRun(assignment, terminalEventRun);
    await this.store.observeRun(id, terminalRun, this.now());
    return { assignment: (await this.store.assignment(id)) ?? assignment, events };
  }

  async latestEvent(id: string): Promise<{ readonly assignment: StoredAssignment; readonly event?: RuntimeRunEvent } | undefined> {
    const assignment = await this.store.assignment(id);
    if (assignment === undefined) return undefined;
    if (assignment.remoteRunId.length === 0) return { assignment };
    const event = await this.endpointFactory(assignment.runtimeEndpoint, assignment).latestEvent?.(assignment.remoteRunId);
    return { assignment, ...(event === undefined ? {} : { event }) };
  }

  async commandOutput(id: string, toolCallId: string, stream: "stdout" | "stderr"): Promise<{ readonly assignment: StoredAssignment; readonly output: RuntimeCommandOutput } | undefined> {
    const assignment = await this.store.assignment(id);
    if (assignment === undefined || assignment.remoteRunId.length === 0) return undefined;
    const output = await this.endpointFactory(assignment.runtimeEndpoint, assignment).commandOutput?.(assignment.remoteRunId, toolCallId, stream);
    return output === undefined ? undefined : { assignment, output };
  }

  async toolArguments(id: string, toolCallId: string): Promise<{ readonly assignment: StoredAssignment; readonly arguments: RuntimeToolArguments } | undefined> {
    const assignment = await this.store.assignment(id);
    if (assignment === undefined || assignment.remoteRunId.length === 0) return undefined;
    const argumentsContent = await this.endpointFactory(assignment.runtimeEndpoint, assignment).toolArguments?.(assignment.remoteRunId, toolCallId);
    return argumentsContent === undefined ? undefined : { assignment, arguments: argumentsContent };
  }

  async advanceRecovery(id: string): Promise<{ readonly assignment: StoredAssignment; readonly recovery: RuntimeRecoveryDetail } | undefined> {
    const assignment = await this.store.assignment(id);
    if (assignment === undefined || assignment.remoteRunId.length === 0) return undefined;
    const endpoint = this.endpointFactory(assignment.runtimeEndpoint, assignment);
    const advanceRecovery = endpoint.advanceRecovery?.bind(endpoint);
    if (advanceRecovery === undefined) throw new TypeError("Runtime endpoint does not support recovery advance");
    return { assignment, recovery: await advanceRecovery(assignment.remoteRunId) };
  }

  async resumeRecovery(id: string): Promise<{ readonly assignment: StoredAssignment; readonly run: RuntimeRunStatus } | undefined> {
    const assignment = await this.store.assignment(id);
    if (assignment === undefined || assignment.remoteRunId.length === 0) return undefined;
    const endpoint = this.endpointFactory(assignment.runtimeEndpoint, assignment);
    const resumeRecovery = endpoint.resumeRecovery?.bind(endpoint);
    if (resumeRecovery === undefined) throw new TypeError("Runtime endpoint does not support recovery resume");
    const run = await resumeRecovery(assignment.remoteRunId);
    await this.store.observeRun(assignment.id, run, this.now());
    return { assignment: (await this.store.assignment(id)) ?? assignment, run };
  }

  async startFromCheckpoint(id: string): Promise<{ readonly assignment: StoredAssignment; readonly run: RuntimeRunStatus } | undefined> {
    const assignment = await this.store.assignment(id);
    if (assignment === undefined || assignment.remoteRunId.length === 0) return undefined;
    const endpoint = this.endpointFactory(assignment.runtimeEndpoint, assignment);
    const start = endpoint.startFromCheckpoint?.bind(endpoint);
    if (start === undefined) throw new TypeError("Runtime endpoint does not support checkpoint continuation");
    const run = await start(assignment.remoteRunId);
    const continuation = await this.store.createContinuationAssignment(assignment.id, run.remoteRunId, this.now());
    return { assignment: continuation, run };
  }

  async currentHumanLoop(id: string) {
    const assignment = await this.store.assignment(id);
    if (assignment === undefined || assignment.remoteRunId.length === 0) return undefined;
    const request = await this.endpointFactory(assignment.runtimeEndpoint, assignment).currentHumanLoop?.(assignment.remoteRunId);
    return { assignment, request };
  }

  async respondHumanLoop(id: string, requestId: string, input: RuntimeHumanLoopSubmission) {
    const assignment = await this.store.assignment(id);
    if (assignment === undefined || assignment.remoteRunId.length === 0) return undefined;
    const resources = input.supplementalResources;
    if (resources) {
      if (resources.subject.tenantId !== assignment.tenantId || resources.subject.userId !== assignment.ownerUserId
        || resources.conversationId !== assignment.conversationId) throw new TypeError("planning_input_scope_mismatch");
      if (!this.store.prepareHumanLoopResourceImport || !this.store.finishHumanLoopResourceImport) throw new TypeError("planning_input_resources_not_supported");
      await this.store.prepareHumanLoopResourceImport(id, requestId, input.expectedRevision, resources.refs.map(ref => ref.attachmentId));
    }
    try {
      const response = await this.endpointFactory(assignment.runtimeEndpoint, assignment).respondHumanLoop?.(assignment.remoteRunId, requestId, input);
      return response === undefined ? undefined : { assignment, response };
    } finally {
      if (resources) await this.store.finishHumanLoopResourceImport!(id, requestId, input.expectedRevision);
    }
  }

  async heartbeat(input: Parameters<ControlPlaneRepository["heartbeat"]>[0]): Promise<void> {
    await this.store.heartbeat(input);
  }

  private async captureArtifacts(assignment: StoredAssignment, artifacts: readonly RuntimeArtifact[]): Promise<readonly RuntimeArtifact[]> {
    if (this.artifactsCatalog === undefined || artifacts.length === 0) return artifacts;
    if (assignment.binding) return await this.artifactsCatalog.capture({ assignmentId: assignment.id, tenantId: assignment.tenantId, ownerUserId: assignment.ownerUserId, conversationId: assignment.conversationId, remoteRunId: assignment.remoteRunId, artifacts });
    const registered = artifacts.filter(item => item.registration?.status === "registered");
    const legacy = artifacts.filter(item => item.registration?.status !== "registered");
    const captured = await this.artifactsCatalog.capture({
      assignmentId: assignment.id, tenantId: assignment.tenantId, ownerUserId: assignment.ownerUserId,
      conversationId: assignment.conversationId, remoteRunId: assignment.remoteRunId, artifacts: legacy,
    });
    return [...registered, ...captured];
  }

  private async hydrateTerminalEventRun(assignment: StoredAssignment, eventRun: RuntimeRunStatus): Promise<RuntimeRunStatus> {
    const endpoint = this.endpointFactory(assignment.runtimeEndpoint, assignment);
    if (endpoint.getRun === undefined) return eventRun;
    const hostRun = await endpoint.getRun(assignment.remoteRunId);
    if (hostRun.remoteRunId !== assignment.remoteRunId) throw new TypeError("terminal_event_run_identity_mismatch");
    if (!isTerminalRunStatus(hostRun.status)) throw new TypeError("terminal_event_host_status_not_terminal");
    if (hostRun.artifacts !== undefined && hostRun.artifacts.length > 0) await this.captureArtifacts(assignment, hostRun.artifacts);
    // The terminal event is the source of the exact completion instant; some
    // Host status APIs omit finishedAt even though their event stream records it.
    return {
      ...hostRun,
      ...(hostRun.output === undefined && eventRun.output !== undefined ? { output: eventRun.output } : {}),
      ...(hostRun.partialOutput === undefined && eventRun.partialOutput !== undefined ? { partialOutput: eventRun.partialOutput } : {}),
      ...(hostRun.errorCode === undefined && eventRun.errorCode !== undefined ? { errorCode: eventRun.errorCode } : {}),
      ...(hostRun.errorMessage === undefined && eventRun.errorMessage !== undefined ? { errorMessage: eventRun.errorMessage } : {}),
      ...(eventRun.finishedAt === undefined ? {} : { finishedAt: eventRun.finishedAt }),
    };
  }

  /**
   * Host status polling is the terminal-state authority.  Persist its artifact
   * receipts before projecting a terminal status, so the Router does not
   * advertise a completed assignment whose shared-workspace artifacts have
   * never been captured.  On a transient shared-workspace error the caller
   * keeps the assignment unsettled and retries the complete observation.
   */
  private async observeHostRun(assignment: StoredAssignment, run: RuntimeRunStatus): Promise<void> {
    if (run.artifacts !== undefined && run.artifacts.length > 0) await this.captureArtifacts(assignment, run.artifacts);
    await this.store.observeRun(assignment.id, run, this.now());
  }

  private emitDispatchFailure(event: RouterDispatchFailureLog): void {
    try { this.onDispatchFailure?.(event); } catch {
      // Logging cannot change the result of an already persisted dispatch failure.
    }
  }

}


export { RuntimeCapacityError } from "../ports/control-plane-contracts.ts";

function isRuntimeCapacityFailure(error: unknown): boolean {
  return error instanceof Error && error.message === "runtime_capacity_exhausted";
}

function dispatchFailureFor(error: unknown): DispatchFailure {
  if (isRuntimeCapacityFailure(error)) {
    return { code: "runtime_capacity_exhausted", message: "Runtime 当前没有可用容量，请稍后重试。" };
  }
  return { code: "runtime_dispatch_failed", message: "Runtime 未能接收本次任务，请稍后重试。" };
}

function diagnosticFor(error: unknown): string {
  const raw = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  const redacted = raw
    .replace(/\bauthorization\b["']?\s*[:=]\s*Bearer\s+[^\s,;]+/gi, "authorization=[redacted]")
    .replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [redacted]")
    .replace(/\b(authorization|token|api[_-]?key|secret|password|cookie|session)\b["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1=[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  return redacted.length <= 512 ? redacted : `${redacted.slice(0, 511)}…`;
}

function terminalRunFromEvents(events: readonly RuntimeRunEvent[], remoteRunId: string): RuntimeRunStatus | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event === undefined) continue;
    if (event.type === "run.completed") return { remoteRunId, status: "completed", finishedAt: event.createdAt };
    if (event.type === "run.cancelled") return { remoteRunId, status: "cancelled", finishedAt: event.createdAt };
    if (event.type === "run.failed") {
      return {
        remoteRunId,
        status: "failed",
        finishedAt: event.createdAt,
        ...(stringValue(event.data.code) === undefined ? {} : { errorCode: stringValue(event.data.code) }),
        ...(stringValue(event.data.message) === undefined ? {} : { errorMessage: stringValue(event.data.message) }),
      };
    }
  }
  return undefined;
}

function isTerminalRunStatus(status: RuntimeRunStatus["status"]): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function mergeObservedFailure(run: RuntimeRunStatus, assignment: StoredAssignment): RuntimeRunStatus {
  if (run.status !== "failed") return run;
  return {
    ...run,
    ...(run.errorCode === undefined && assignment.errorCode !== undefined ? { errorCode: assignment.errorCode } : {}),
    ...(run.errorMessage === undefined && assignment.errorMessage !== undefined ? { errorMessage: assignment.errorMessage } : {}),
  };
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function toEnvelope(task: SubmitConversationTask, assignment: StoredAssignment): RuntimeDispatchEnvelope {
  return {
    ...(assignment.binding ? { schema: "agentloop.runtimeDispatch/v2" as const, binding: assignment.binding } : { schema: "agentloop.runtimeDispatch/v1" as const }),
    assignmentId: assignment.id,
    dispatchKey: assignment.dispatchKey,
    subject: { tenantId: task.tenantId, userId: task.ownerUserId },
    conversationId: task.conversationId,
    input: task.input,
    executionTarget: task.executionTarget ?? { kind: "cloud_pool", ...(task.requestedProfile === undefined ? {} : { profile: task.requestedProfile }) },
    dataPolicy: task.dataPolicy ?? { mode: "cloud" },
    ...(task.requestedRuntimeId === undefined ? {} : { requestedRuntimeId: task.requestedRuntimeId }),
    ...(task.requestedProfile === undefined ? {} : { requestedProfile: task.requestedProfile }),
    ...(task.requestedModelKey === undefined ? {} : { requestedModelKey: task.requestedModelKey }),
    allowDangerousTools: task.allowDangerousTools !== false,
    resourceRefs: task.resourceRefs ?? [],
  };
}
