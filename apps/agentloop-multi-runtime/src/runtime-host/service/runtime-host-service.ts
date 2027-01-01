import type { RuntimeHumanLoopSubmission } from "../../shared/contracts.ts";
import { controlBinding } from "../../shared/runtime-binding.ts";
import { canonicalJson, executionScope, PlatformError, assertScope, type AgentExecutionBinding } from "../../platform/contracts.ts";
import type { PortableResourceRef, RuntimeArtifact, RuntimeArtifactPreview, RuntimeCommandOutput, RuntimeControlPort, RuntimeDispatchEnvelope, RuntimeDispatchResult, RuntimeHumanLoopRequest, RuntimeHumanLoopResponse, RuntimeRecoveryDetail, RuntimeRoundHistoryEntry, RuntimeRunEvent, RuntimeRunStatus, RuntimeToolArguments } from "../../shared/contracts.ts";
import { HostDispatchStore, RuntimeDispatchInFlightError } from "../persistence/host-dispatch-store.ts";
import type { RuntimeHostRunPort } from "../ports/runtime-run-port.ts";

export interface ResourceImporter {
  importForRun(input: {
    readonly subject: RuntimeDispatchEnvelope["subject"];
    readonly dispatch?: RuntimeDispatchEnvelope;
    readonly conversationId: string;
    readonly resources: readonly PortableResourceRef[];
  }): Promise<readonly string[]>;
}

/** One admission critical section per node, shared by new work and resumed work. */
export class NodeAdmission {
  private tail = Promise.resolve();
  private readonly limit:number;
  private readonly ledger:HostDispatchStore;
  constructor(limit:number, ledger:HostDispatchStore) {this.limit=limit; this.ledger=ledger;}
  async enter<T>(operation:()=>Promise<T>):Promise<T> {
    let release!:()=>void;
    const previous=this.tail;
    this.tail=new Promise<void>(resolve=>{release=resolve});
    await previous;
    try {
      if (await this.ledger.activeRunCount() >= this.limit) throw new RuntimeHostCapacityError("runtime_full");
      return await operation();
    } finally { release(); }
  }
}

export interface RuntimeCapacityGate {
  readonly node?: NodeAdmission;
  readonly maxConcurrentRuns: number;
  activeRunCount(): Promise<number>;
}

/** A Runtime Host owns local AgentLoop Runs and never accepts local directory grants. */
export class RuntimeHostService implements RuntimeControlPort {
  private readonly dispatches = new Map<string, Promise<RuntimeDispatchResult>>();
  private readonly ownersByRunId = new Map<string, string>();
  private readonly runs: RuntimeHostRunPort;
  private readonly resourceImporter: ResourceImporter;
  private readonly capacity?: RuntimeCapacityGate;
  private readonly dispatchStore?: HostDispatchStore;
  private readonly deployment?: AgentExecutionBinding;
  private readonly serviceConnectionIds?:readonly string[];
  private readonly authorize?: (envelope: RuntimeDispatchEnvelope) => Promise<void>;
  private readonly fingerprints = new Map<string, string>();
  private draining = false;
  private admissionTail: Promise<void> = Promise.resolve();

  constructor(
    runs: RuntimeHostRunPort,
    resourceImporter: ResourceImporter,
    capacity?: RuntimeCapacityGate,
    dispatchStore?: HostDispatchStore,
    policy?: { serviceConnectionIds?:readonly string[]; deployment: AgentExecutionBinding; authorize(envelope: RuntimeDispatchEnvelope): Promise<void>; modelKeys: readonly string[] | (() => readonly string[]); },
  ) {
    this.runs = runs;
    this.resourceImporter = resourceImporter;
    this.capacity = capacity;
    this.dispatchStore = dispatchStore;
    this.serviceConnectionIds=policy?.serviceConnectionIds;
    this.deployment = policy ? { ...executionScope(policy.deployment), runtimeId: policy.deployment.runtimeId, protocolVersion: 2 } : undefined;
    this.authorize = policy ? async envelope => {
      if (!envelope.requestedModelKey || !(typeof policy.modelKeys === "function" ? policy.modelKeys() : policy.modelKeys).includes(envelope.requestedModelKey)) throw new PlatformError("model_not_authorized", 403);
      await policy.authorize(envelope);
    } : undefined;
  }

  drain(): void { this.draining = true; }
  get isDraining() {return this.draining;}
  get pending() {return this.pendingCount;}
  private pendingCount = 0;

  async assertControlBinding(remoteRunId: string, header: string | undefined, modelKey?:string): Promise<void> {
    const envelope = await this.dispatchStore?.envelopeForRun(remoteRunId);
    if (!this.deployment && !envelope) return; // Explicit legacy host adapter only.
    if (!envelope || envelope.schema !== "agentloop.runtimeDispatch/v2" || !header) throw new PlatformError("run_binding_required", 403);
    if (!this.deployment || canonicalJson(envelope.binding) !== canonicalJson(this.deployment)) throw new PlatformError("run_binding_mismatch",403);
    const expected = controlBinding(envelope);
    if (header !== expected || modelKey!==undefined && envelope.requestedModelKey!==modelKey) throw new PlatformError("run_binding_mismatch", 403);
    await this.authorize?.(envelope);
  }

  private async owner(id:string) {
    if (!this.deployment) return this.ownersByRunId.get(id) ?? this.dispatchStore?.ownerForRun(id);
    const receipt = await this.dispatchStore?.envelopeForRun(id);
    if (!receipt?.binding || canonicalJson(receipt.binding) !== canonicalJson(this.deployment)) throw new PlatformError("run_binding_mismatch",403);
    await this.authorize!(receipt);
    return this.dispatchStore!.ownerForRun(id);
  }

  async getRun(remoteRunId: string): Promise<RuntimeRunStatus> {
    const ownerUserId = await this.owner(remoteRunId);
    if (ownerUserId === undefined) throw new TypeError("runtime run not found");
    const run = await this.runs.get(ownerUserId, remoteRunId);
    const checkpoint = await this.runs.checkpointForRun?.(ownerUserId, remoteRunId);
    return {
      remoteRunId: run.id,
      status: run.status,
      ...(run.usage === undefined ? {} : { usage: run.usage }),
      ...(run.modelKey === undefined ? {} : { modelKey: run.modelKey }),
      ...(run.output === undefined ? {} : { output: run.output }),
      ...(run.errorCode === undefined ? {} : { errorCode: run.errorCode }),
      ...(run.finishedAt === undefined ? {} : { finishedAt: run.finishedAt }),
      ...(this.runs.processArtifacts === undefined ? {} : { artifacts: await this.runs.processArtifacts(ownerUserId, remoteRunId) }),
      ...(checkpoint === undefined ? {} : {
        checkpoint: {
          id: checkpoint.id,
          reason: checkpoint.reason,
          ...(checkpoint.childRunId === undefined ? {} : { childRunId: checkpoint.childRunId }),
        },
      }),
    };
  }

  async artifacts(remoteRunId: string): Promise<readonly RuntimeArtifact[]> {
    const ownerUserId = await this.owner(remoteRunId);
    if (ownerUserId === undefined) throw new TypeError("runtime run not found");
    if (this.runs.processArtifacts === undefined) throw new TypeError("runtime artifact query is not configured");
    return await this.runs.processArtifacts(ownerUserId, remoteRunId);
  }

  async submitInput(remoteRunId: string, input: { requestId: string; text: string }) {
    const owner = await this.owner(remoteRunId);
    if (owner === undefined || this.runs.submitInput === undefined) throw new TypeError("runtime input is not available");
    return await this.runs.submitInput(owner, remoteRunId, input);
  }
  async inputMessages(remoteRunId: string) {
    const owner = await this.owner(remoteRunId);
    if (owner === undefined || this.runs.inputMessages === undefined) throw new TypeError("runtime input is not available");
    return await this.runs.inputMessages(owner, remoteRunId);
  }

  async rounds(remoteRunId: string): Promise<readonly RuntimeRoundHistoryEntry[]> {
    const ownerUserId = await this.owner(remoteRunId);
    if (ownerUserId === undefined) throw new TypeError("runtime run not found");
    if (this.runs.roundHistory === undefined) throw new TypeError("runtime round history is not configured");
    return await this.runs.roundHistory(ownerUserId, remoteRunId);
  }

  async readArtifact(remoteRunId: string, artifactId: string): Promise<{ readonly artifact: RuntimeArtifact; readonly content: Uint8Array }> {
    const ownerUserId = await this.owner(remoteRunId);
    if (ownerUserId === undefined) throw new TypeError("runtime run not found");
    if (this.runs.readProcessArtifact === undefined) throw new TypeError("runtime artifact read is not configured");
    return await this.runs.readProcessArtifact(ownerUserId, remoteRunId, artifactId);
  }

  async previewArtifact(remoteRunId: string, artifactId: string): Promise<RuntimeArtifactPreview> {
    const ownerUserId = await this.owner(remoteRunId);
    if (ownerUserId === undefined) throw new TypeError("runtime run not found");
    if (this.runs.previewProcessArtifact === undefined) throw new TypeError("runtime artifact preview is not configured");
    return await this.runs.previewProcessArtifact(ownerUserId, remoteRunId, artifactId);
  }

  async cancelRun(remoteRunId: string): Promise<RuntimeRunStatus> {
    const ownerUserId = await this.owner(remoteRunId);
    if (ownerUserId === undefined) throw new TypeError("runtime run not found");
    if (this.runs.cancel === undefined) throw new TypeError("runtime cancellation is not configured");
    const run = await this.runs.cancel(ownerUserId, remoteRunId);
    return {
      remoteRunId: run.id,
      status: run.status,
      ...(run.modelKey === undefined ? {} : { modelKey: run.modelKey }),
      ...(run.output === undefined ? {} : { output: run.output }),
      ...(run.errorCode === undefined ? {} : { errorCode: run.errorCode }),
      ...(run.finishedAt === undefined ? {} : { finishedAt: run.finishedAt }),
    };
  }

  async events(remoteRunId: string, afterSeq: number): Promise<readonly RuntimeRunEvent[]> {
    const ownerUserId = await this.owner(remoteRunId);
    if (ownerUserId === undefined) throw new TypeError("runtime run not found");
    if (this.runs.events === undefined) throw new TypeError("runtime event query is not configured");
    return (await this.runs.events(ownerUserId, remoteRunId))
      .filter((event) => event.seq > afterSeq)
      .map((event) => projectTerminalEvent(event));
  }

  async latestEvent(remoteRunId: string): Promise<RuntimeRunEvent | undefined> {
    const ownerUserId = await this.owner(remoteRunId);
    if (ownerUserId === undefined) throw new TypeError("runtime run not found");
    if (this.runs.latestEvent === undefined) throw new TypeError("runtime event query is not configured");
    const event = await this.runs.latestEvent(ownerUserId, remoteRunId);
    return event === undefined ? undefined : projectTerminalEvent(event);
  }

  async commandOutput(remoteRunId: string, toolCallId: string, stream: "stdout" | "stderr"): Promise<RuntimeCommandOutput> {
    const ownerUserId = await this.owner(remoteRunId);
    if (ownerUserId === undefined) throw new TypeError("runtime run not found");
    if (this.runs.readCommandOutput === undefined) throw new TypeError("runtime command output query is not configured");
    return await this.runs.readCommandOutput(ownerUserId, remoteRunId, toolCallId, stream);
  }

  async toolArguments(remoteRunId: string, toolCallId: string): Promise<RuntimeToolArguments> {
    const ownerUserId = await this.owner(remoteRunId);
    if (ownerUserId === undefined) throw new TypeError("runtime run not found");
    if (this.runs.readToolArguments === undefined) throw new TypeError("runtime tool arguments query is not configured");
    return await this.runs.readToolArguments(ownerUserId, remoteRunId, toolCallId);
  }

  async advanceRecovery(remoteRunId: string): Promise<RuntimeRecoveryDetail> {
    const ownerUserId = await this.owner(remoteRunId);
    if (ownerUserId === undefined || this.runs.advanceRecovery === undefined) throw new TypeError("runtime recovery advance is not configured");
    return await this.runs.advanceRecovery(ownerUserId, remoteRunId);
  }

  async resumeRecovery(remoteRunId: string): Promise<RuntimeRunStatus> {
    const ownerUserId = await this.owner(remoteRunId);
    if (ownerUserId === undefined || this.runs.resumeRecovery === undefined) throw new TypeError("runtime recovery resume is not configured");
    const run = await this.admit(() => this.runs.resumeRecovery!(ownerUserId, remoteRunId));
    return {
      remoteRunId: run.id,
      status: run.status,
      ...(run.modelKey === undefined ? {} : { modelKey: run.modelKey }),
      ...(run.output === undefined ? {} : { output: run.output }),
      ...(run.errorCode === undefined ? {} : { errorCode: run.errorCode }),
      ...(run.finishedAt === undefined ? {} : { finishedAt: run.finishedAt }),
    };
  }

  async startFromCheckpoint(remoteRunId: string): Promise<RuntimeRunStatus> {
    const ownerUserId = await this.owner(remoteRunId);
    if (ownerUserId === undefined || this.runs.checkpointForRun === undefined || this.runs.startFromCheckpoint === undefined) {
      throw new TypeError("runtime checkpoint continuation is not configured");
    }
    const checkpoint = await this.runs.checkpointForRun(ownerUserId, remoteRunId);
    if (checkpoint === undefined) throw new TypeError("runtime checkpoint not found");
    const run = await this.admit(() => this.runs.startFromCheckpoint!(ownerUserId, checkpoint.id));
    await this.dispatchStore?.recordContinuation(remoteRunId, run.id);
    this.ownersByRunId.set(run.id, ownerUserId);
    return {
      remoteRunId: run.id,
      status: run.status,
      ...(run.output === undefined ? {} : { output: run.output }),
      ...(run.errorCode === undefined ? {} : { errorCode: run.errorCode }),
      ...(run.finishedAt === undefined ? {} : { finishedAt: run.finishedAt }),
    };
  }

  async currentHumanLoop(remoteRunId: string): Promise<RuntimeHumanLoopRequest | undefined> {
    const ownerUserId = await this.owner(remoteRunId);
    if (ownerUserId === undefined || this.runs.currentHumanLoop === undefined) throw new TypeError("runtime Human-in-the-Loop query is not configured");
    return this.runs.currentHumanLoop(ownerUserId, remoteRunId);
  }

  async respondHumanLoop(remoteRunId: string, requestId: string, input: RuntimeHumanLoopSubmission): Promise<RuntimeHumanLoopResponse> {
    const ownerUserId = await this.owner(remoteRunId);
    if (ownerUserId === undefined || this.runs.respondHumanLoop === undefined) throw new TypeError("runtime Human-in-the-Loop response is not configured");
    let value = input.value;
    if (input.supplementalResources) {
      const request = await this.currentHumanLoop(remoteRunId), resources = input.supplementalResources;
      const run = await this.runs.get(ownerUserId, remoteRunId);
      if (request?.id !== requestId || request.revision !== input.expectedRevision || request.status !== "open"
        || resources.conversationId !== run.conversationId) throw new TypeError("planning_input_scope_mismatch");
      const envelope = await this.dispatchStore?.envelopeForRun(remoteRunId);
      if (this.deployment) {
        if (!envelope || envelope.schema !== "agentloop.runtimeDispatch/v2") throw new TypeError("planning_input_binding_unavailable");
        await this.authorize?.(envelope);
        if (canonicalJson(resources.subject) !== canonicalJson(envelope.subject)) throw new TypeError("planning_input_subject_mismatch");
      } else if (resources.subject.userId !== ownerUserId) throw new TypeError("planning_input_subject_mismatch");
      const schema = request.responseSchema as { type?: string; fields?: { id: string; valueType: string }[] };
      const answers = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
      const fields = schema.type === "form" ? (schema.fields ?? []).filter(field => field.valueType === "source_files") : [];
      const requested = fields.flatMap(field => Array.isArray(answers[field.id]) ? answers[field.id] as string[] : []);
      if (!Array.isArray(resources.refs) || resources.refs.length > 20 || resources.refs.length !== new Set(requested).size
        || new Set(resources.refs.map(ref => ref.attachmentId)).size !== resources.refs.length
        || resources.refs.some(ref => !requested.includes(ref.attachmentId))) throw new TypeError("planning_input_resources_mismatch");
      const ids = await this.resourceImporter.importForRun({ subject: { ...resources.subject, userId: ownerUserId },
        conversationId: resources.conversationId, resources: resources.refs, ...(envelope ? { dispatch: envelope } : {}) });
      if (ids.length !== resources.refs.length) throw new TypeError("planning_input_import_incomplete");
      const byId = new Map(resources.refs.map((ref, index) => [ref.attachmentId, ids[index]]));
      value = { ...answers, ...Object.fromEntries(fields.map(field => [field.id, (answers[field.id] as string[]).map(id => byId.get(id))])) };
    }
    return this.admit(() => this.runs.respondHumanLoop!(ownerUserId, remoteRunId, requestId, value, input.expectedRevision));
  }

  dispatch(envelope: RuntimeDispatchEnvelope): Promise<RuntimeDispatchResult> {
    assertRuntimeDispatchEnvelope(envelope);
    if (this.deployment && (envelope.schema !== "agentloop.runtimeDispatch/v2" || canonicalJson(envelope.binding) !== canonicalJson(this.deployment))) throw new PlatformError("deployment_binding_mismatch", 403);
    if (!this.deployment && envelope.schema === "agentloop.runtimeDispatch/v2") throw new PlatformError("deployment_not_configured", 503);
    const fingerprint = canonicalJson(envelope);
    if (this.fingerprints.has(envelope.dispatchKey) && this.fingerprints.get(envelope.dispatchKey) !== fingerprint) throw new PlatformError("dispatch_content_conflict");
    this.fingerprints.set(envelope.dispatchKey, fingerprint);
    const existing = this.dispatches.get(envelope.dispatchKey);
    if (existing !== undefined) return this.authorize ? this.authorize(envelope).then(() => existing) : existing;
    this.pendingCount++;
    const started = this.start(envelope).finally(()=>{this.pendingCount--;}).catch(error => { this.dispatches.delete(envelope.dispatchKey); throw error; });
    this.dispatches.set(envelope.dispatchKey, started);
    return started;
  }

  private async start(envelope: RuntimeDispatchEnvelope): Promise<RuntimeDispatchResult> {
    await this.authorize?.(envelope);

    if (this.dispatchStore !== undefined) {
      const claim = await this.dispatchStore.claim({
        dispatchKey: envelope.dispatchKey,
        assignmentId: envelope.assignmentId,
        ownerUserId: await this.dispatchStore.actorFor(envelope),
        now: Date.now(),
        leaseMs: 30_000,
        ...(envelope.schema === "agentloop.runtimeDispatch/v2" ? { envelope } : {}),
      });
      if (claim.kind === "accepted") {
        this.ownersByRunId.set(claim.remoteRunId, claim.ownerUserId);
        return { remoteRunId: claim.remoteRunId };
      }
      if (claim.kind === "in_flight") throw new RuntimeDispatchInFlightError("Runtime dispatch is already being admitted");
    }
    let entered = false;
    try {
      return await this.startClaimed(envelope, () => { entered = true; });
    } catch (error) {
      // After entering the runtime port only an accepted receipt can settle this key.
      if (entered && this.dispatchStore) throw new RuntimeDispatchInFlightError("Runtime dispatch is already being admitted");
      await this.dispatchStore?.release(envelope.dispatchKey);
      throw error;
    }
  }

  private async startClaimed(envelope: RuntimeDispatchEnvelope, onEnter:()=>void): Promise<RuntimeDispatchResult> {
    if (this.draining) throw new RuntimeHostCapacityError("runtime_draining");
    const actor = await this.dispatchStore?.actorFor(envelope) ?? envelope.subject.userId;
    const sourceIds = await this.resourceImporter.importForRun({
      subject: { ...envelope.subject, userId: actor },
      conversationId: envelope.conversationId,
      resources: envelope.resourceRefs,
      dispatch: envelope,
    });
    const run = await this.admit(async () => {
      if (this.draining) throw new RuntimeHostCapacityError("runtime_draining");
      await this.authorize?.(envelope);
      await this.runs.ensureConversation(actor, envelope.conversationId, envelope.input);
      onEnter();
      return await this.runs.startConversation(actor, envelope.input, {
          conversationId: envelope.conversationId,
          sourceIds,
          ...(this.serviceConnectionIds?.length ? {connectorConnectionIds:this.serviceConnectionIds}:{}),
          allowDangerousTools: envelope.allowDangerousTools,
          ...(envelope.requestedModelKey === undefined ? {} : { modelKey: envelope.requestedModelKey }),
        }, { persist: async record => { await this.dispatchStore?.accept(envelope.dispatchKey, record.id); } });
    });
    await this.dispatchStore?.accept(envelope.dispatchKey, run.id);
    this.ownersByRunId.set(run.id, actor);
    return { remoteRunId: run.id };
  }

  private async admit<T>(operation: () => Promise<T>): Promise<T> {
    if (this.capacity === undefined) return await operation();
    let release!: () => void;
    const previous = this.admissionTail;
    this.admissionTail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      const check = async () => {
      const active = await this.capacity!.activeRunCount();
      if (active >= this.capacity!.maxConcurrentRuns) throw new RuntimeHostCapacityError("Runtime Host has no remaining capacity");
      return await operation();
      };
      return this.capacity.node ? await this.capacity.node.enter(check) : await check();
    } finally {
      release();
    }
  }
}


function projectTerminalEvent(event: { readonly seq: number; readonly type: string; readonly data: Readonly<Record<string, unknown>>; readonly createdAt: number }): RuntimeRunEvent {
  return {
    seq: event.seq,
    type: event.type,
    // A failed Run's generic output is execution evidence.  Only an explicit
    // Host projection may be rendered as a user-facing partial result.
    data: event.data,
    createdAt: event.createdAt,
  };
}

function hasText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export class RuntimeHostCapacityError extends Error {}

export function assertRuntimeDispatchEnvelope(input: unknown): asserts input is RuntimeDispatchEnvelope {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("runtime dispatch must be an object");
  }
  if (Object.hasOwn(input, "visibleDirectories")) {
    throw new TypeError("visibleDirectories are disabled for cloud Runtime Hosts");
  }
  if (Object.hasOwn(input, "localUploadedSourceIds")) {
    throw new TypeError("localUploadedSourceIds belong to Desktop and cannot be dispatched to cloud Runtime Hosts");
  }
  if (Object.hasOwn(input, "connectorConnectionIds")) {
    throw new TypeError("personal Connector connections belong to Desktop and cannot be dispatched to cloud Runtime Hosts");
  }
  const value = input as Record<string, unknown>;
  if (Object.hasOwn(value, "messageAttachments")) throw new TypeError("messageAttachments belong to Desktop");
  if (Object.hasOwn(value, "localDirectoryScopeIds")) throw new TypeError("localDirectoryScopeIds belong to Desktop");
  if (value.executionTarget !== undefined && (!isRecord(value.executionTarget) || value.executionTarget.kind !== "cloud_pool")) throw new TypeError("cloud_pool execution is required");
  if (value.dataPolicy !== undefined && (!isRecord(value.dataPolicy) || value.dataPolicy.mode !== "cloud")) throw new TypeError("cloud data policy is required");
  if (typeof value.requestedModelKey === "string" && value.requestedModelKey.startsWith("local:")) throw new TypeError("Desktop is required for local models");
  if (value.schema === "agentloop.runtimeDispatch/v2") {
    assertScope(value.binding);
    const binding = value.binding as unknown as Record<string, unknown>;
    if (binding.protocolVersion !== 2 || typeof binding.runtimeId !== "string" || !binding.runtimeId) throw new TypeError("invalid_runtime_binding");
  } else if (value.schema !== "agentloop.runtimeDispatch/v1") throw new TypeError("unsupported runtime dispatch schema");
  for (const field of ["assignmentId", "dispatchKey", "conversationId", "input"]) {
    if (typeof value[field] !== "string" || value[field].length === 0) throw new TypeError(`${field} must be a non-empty string`);
  }
  if (value.allowDangerousTools !== true && value.allowDangerousTools !== false) {
    throw new TypeError("allowDangerousTools must be a boolean");
  }
  if (Object.hasOwn(value, "conversationIntent")) {
    throw new TypeError("conversationIntent is Runtime-owned and cannot be supplied by Router dispatch");
  }
  if (!isRecord(value.subject) || nonEmptyString(value.subject.tenantId) === undefined || nonEmptyString(value.subject.userId) === undefined) {
    throw new TypeError("subject must contain tenantId and userId");
  }

  if (!Array.isArray(value.resourceRefs)) throw new TypeError("resourceRefs must be an array");
  for (const [index, resource] of value.resourceRefs.entries()) {
    if (!isRecord(resource)) throw new TypeError(`resourceRefs[${index}] must be an object`);
    for (const field of ["attachmentId", "uri", "sha256", "mediaType", "originalName"]) {
      if (nonEmptyString(resource[field]) === undefined) throw new TypeError(`resourceRefs[${index}].${field} must be a non-empty string`);
    }
    if (typeof resource.byteSize !== "number" || !Number.isSafeInteger(resource.byteSize) || resource.byteSize < 0) {
      throw new TypeError(`resourceRefs[${index}].byteSize must be a non-negative integer`);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
