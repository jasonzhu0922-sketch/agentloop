import {bindingKey} from "@zhujun/agentloop-agent";
import { createHash, randomUUID } from "node:crypto";
import { AppError, runtimePersistence, type RuntimePersistence } from "@zhujun/agentloop";
import type { LocalRuntimeControl } from "../contracts/host.ts";
import type { LocalRunInput } from "./local-runtime.ts";

const scope="local-agent-binding/v1";
export function localAgentOwner(owner: string, binding: LocalRuntimeControl["binding"]) {
  if (!binding || binding.agentId === "general-agent") return owner;
  return "agent:" + createHash("sha256").update(JSON.stringify([owner, bindingKey(binding)])).digest("hex");
}
export async function assertLocalBinding(state:RuntimePersistence,binding:import("@zhujun/agentloop-agent").AgentExecutionBinding,runId:string,owner:string) {
  const pin = (await state.records.find("runtime_observations",{scope,id:runId}))[0];
  const executor = (await state.records.find("runtime_executors",{remote_run_id:runId,owner_user_id:owner}))[0];
  if (!executor || executor.runtime_id !== binding.runtimeId || pin?.payload_json !== bindingKey(binding))
    throw new AppError("NOT_FOUND","local_run_binding_unverified",404);
  return [pin.payload_json, executor.dispatch_key];
}

export async function localOwnedRuns(runtime:LocalRuntimeControl, migrate = false){
  const state=runtime.runtimeState??runtimePersistence(runtime.database), ids:string[]=[];
  for(const row of await state.records.find("local_run_admissions")){
    if(!row.run_id || row.run_deleted) continue;
    const owner=(await state.records.find("runtime_executors",{remote_run_id:row.run_id}))[0];
    if(!owner || owner.owner_user_id!==row.owner_user_id || owner.runtime_id!==runtime.executionRuntimeId) continue;
    let pinned=(await state.records.find("runtime_observations",{scope,id:row.run_id}))[0];
    if(migrate && !pinned && runtime.binding?.agentId==="general-agent"
      && runtime.binding.releaseId==="builtin-v1" && !row.owner_user_id.startsWith("agent:")
      && owner.dispatch_key==="local:"+row.owner_user_id+":"+row.request_id
      && (await state.records.find("runs",{id:row.run_id, owner_user_id:row.owner_user_id})).length===1) {
      await state.records.insert("runtime_observations",{scope,id:row.run_id,category:"binding",
        created_at:Date.now(),payload_json:bindingKey(runtime.binding)},"ignore");
      pinned=(await state.records.find("runtime_observations",{scope,id:row.run_id}))[0];
    }
    if(pinned && runtime.binding && pinned.payload_json===bindingKey(runtime.binding)) ids.push(row.run_id);
  }
  return ids;
}
interface AdmissionRow { fingerprint: string; reservation_id: string; run_id: string | null; run_deleted: number }
type StartedRun = Awaited<ReturnType<LocalRuntimeControl["runs"]["startConversation"]>>;
interface AdmissionResult { readonly run: StartedRun; readonly replayed: boolean }
export interface LocalRunAdmissionHooks {
  admit?<T>(start: (runtime: LocalRuntimeControl) => Promise<{ runId: string; value: T }>): Promise<T>;
  settled?(runId: string): Promise<void>;
  readonly maxConcurrentRuns?: number;
  readonly validateModel?: (modelKey: string) => void;
}

export async function initializeLocalRunAdmissions(runtimeDatabase: LocalRuntimeControl["database"]): Promise<void> {
  await runtimeDatabase.transaction(async () => {
    await runtimeDatabase.exec(`CREATE TABLE IF NOT EXISTS local_run_admissions (
      owner_user_id TEXT NOT NULL, request_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
      reservation_id TEXT NOT NULL, run_id TEXT, created_at INTEGER NOT NULL,
      run_deleted INTEGER NOT NULL DEFAULT 0 CHECK(run_deleted IN (0, 1)),
      PRIMARY KEY(owner_user_id, request_id), UNIQUE(run_id)
    )`);
    const columns = await runtimeDatabase.prepare("PRAGMA table_info(local_run_admissions)").all() as Array<{ name: string }>;
    if (!columns.some(column => column.name === "run_deleted")) {
      await runtimeDatabase.exec("ALTER TABLE local_run_admissions ADD COLUMN run_deleted INTEGER NOT NULL DEFAULT 0 CHECK(run_deleted IN (0, 1))");
    }
    // Preserve request identity when Kernel deletes a conversation. This mark
    // participates in the deletion transaction; absent, unmarked Runs remain
    // integrity failures rather than silently becoming safe to execute again.
    await runtimeDatabase.exec(`CREATE TRIGGER IF NOT EXISTS local_run_admissions_mark_run_deleted
      AFTER DELETE ON runs BEGIN
        UPDATE local_run_admissions SET run_deleted = 1
        WHERE run_id = OLD.id AND owner_user_id = OLD.owner_user_id;
      END`);
  });
}

function conflict(message: string): AppError { return new AppError("CONFLICT", message, 409); }

/** One coordinator per live control. Reservations survive process loss; an
 * unbound reservation is never retried automatically. Run binding is committed
 * atomically with Kernel Run/source creation, not after the model has started.
 */
export class LocalRunAdmissionService {
  private readonly state: RuntimePersistence;
  private readonly inFlight = new Map<string, { fingerprint: string; promise: Promise<AdmissionResult> }>();
  private pending = 0;
  private settlementError?: unknown;
  private readonly watched = new Set<string>();
  private readonly background = new Set<Promise<void>>();
  constructor(private readonly runtime: LocalRuntimeControl, private readonly hooks: LocalRunAdmissionHooks = {}) {
    this.state = runtime.runtimeState ?? runtimePersistence(runtime.database);
    const capacity = hooks.maxConcurrentRuns ?? 10;
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new TypeError("maxConcurrentRuns must be a positive integer");
  }

  start(owner: string, input: LocalRunInput, legacy?: { dispatchKey: string; assignmentId: string }, principal=owner): Promise<StartedRun> {
    return this.startResult(owner, input, legacy,principal).then(result => result.run);
  }

  startResult(owner: string, input: LocalRunInput, legacy?: { dispatchKey: string; assignmentId: string }, principal=owner): Promise<AdmissionResult> {
    input = { input: input.input, modelKey: input.modelKey, conversationId: input.conversationId,
      requestId: input.requestId, allowDangerousTools: input.allowDangerousTools,
      directoryScopeIds: input.directoryScopeIds === undefined ? undefined : [...input.directoryScopeIds],
      uploadedSourceIds: input.uploadedSourceIds === undefined ? undefined : [...input.uploadedSourceIds],
      connectorConnectionIds: input.connectorConnectionIds === undefined ? undefined : [...input.connectorConnectionIds] };
    const requestId = input.requestId ?? randomUUID();
    if (typeof requestId !== "string" || !requestId.trim() || requestId.length > 256) return Promise.reject(new TypeError("request_id_invalid"));
    // Hash only the defined business fields; omitted connector selection and []
    // remain distinct. Do not persist raw prompts or credentials in this ledger.
    const fingerprint = createHash("sha256").update(JSON.stringify({
      ...(this.runtime.binding && this.runtime.binding.agentId!=="general-agent" ? {binding:bindingKey(this.runtime.binding)} : {}),
      input: input.input, modelKey: input.modelKey, conversationId: input.conversationId ?? null,
      directoryScopeIds: input.directoryScopeIds ?? [], uploadedSourceIds: input.uploadedSourceIds ?? [],
      connectorConnectionIds: input.connectorConnectionIds ?? null, allowDangerousTools: input.allowDangerousTools ?? false,
    })).digest("hex");
    const key = JSON.stringify([owner, requestId]);
    const pending = this.inFlight.get(key);
    if (pending !== undefined) return pending.fingerprint === fingerprint ? pending.promise : Promise.reject(conflict("request_id_payload_conflict"));
    const promise = Promise.resolve().then(() => this.startOnce(owner, requestId, fingerprint, input,principal, legacy))
      .finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, { fingerprint, promise });
    return promise;
  }

  private async row(owner: string, requestId: string): Promise<AdmissionRow | undefined> {
    const row = (await this.state.records.find("local_run_admissions", { owner_user_id: owner, request_id: requestId }))[0];
    if (row?.run_id && (await this.state.records.find("runtime_deletions", { run_id: row.run_id })).length) return { ...row, run_deleted: 1 };
    return row;
  }

  private async startOnce(owner: string, requestId: string, fingerprint: string, input: LocalRunInput, principal:string, legacy?: { dispatchKey: string; assignmentId: string }): Promise<AdmissionResult> {
    if (principal!==owner && await this.row(principal,requestId)) throw conflict("request_id_payload_conflict");
    const existing = await this.row(owner, requestId);
    if (existing !== undefined) {
      if (existing.fingerprint !== fingerprint) throw conflict("request_id_payload_conflict");
      if (existing.run_deleted) throw new AppError("NOT_FOUND", "admission_run_deleted", 410);
      if (existing.run_id === null) throw conflict("admission_outcome_unknown");
      return { run: await this.runtime.runs.get(owner, existing.run_id), replayed: true };
    }
    if (legacy !== undefined) {
      const previous = (await this.state.records.find("local_runtime_dispatches", { dispatch_key: legacy.dispatchKey }))[0];
      if (previous !== undefined) {
        if (previous.owner_user_id !== owner) throw conflict("local_runtime_dispatch_owner_mismatch");
        return { run: await this.runtime.runs.get(owner, previous.remote_run_id), replayed: true };
      }
    }
    await this.refresh();
    const run = await this.admit(async runtime => {
      if (!input.modelKey) throw new AppError("MODEL_ERROR", "model_required", 400);
      if (this.hooks.validateModel !== undefined) this.hooks.validateModel(input.modelKey);
      else if (!runtime.modelKeys.includes(input.modelKey)) throw new AppError("MODEL_ERROR", "local_model_unavailable", 409);
      if(runtime.binding && runtime.binding.agentId!=="general-agent" && input.directoryScopeIds?.length) throw conflict("directory_scope_not_granted");
      runtime.assertCurrentAccess?.();
      if (input.connectorConnectionIds?.some(id=>!runtime.connectorConnectionIds.includes(id))) throw conflict("connector_scope_not_granted");
      const visibleDirectories = await runtime.scopes.paths(input.directoryScopeIds ?? []);
      const reservation = randomUUID();
      const claimed = await this.state.transaction(async () => {
        if(runtime.binding) {
          const scope="local-agent-request/v1",id=createHash("sha256").update(JSON.stringify([principal,requestId])).digest("hex");
          const payload_json=bindingKey(runtime.binding);
          await this.state.records.insert("runtime_observations",{scope,id,category:"binding",created_at:Date.now(),payload_json},"ignore");
          const row=(await this.state.records.find("runtime_observations",{scope,id}))[0];
          if(row?.payload_json!==payload_json) throw conflict("request_id_payload_conflict");
        }
        await this.state.records.insert("local_run_admissions", { owner_user_id: owner, request_id: requestId,
          fingerprint, reservation_id: reservation, created_at: Date.now() }, "ignore");
        return this.row(owner, requestId);
      });
      if (claimed?.reservation_id !== reservation) {
        if (claimed?.fingerprint !== fingerprint) throw conflict("request_id_payload_conflict");
        if (claimed.run_deleted) throw new AppError("NOT_FOUND", "admission_run_deleted", 410);
        if (claimed.run_id === null) throw conflict("admission_outcome_unknown");
        return { runId: claimed.run_id, value: await runtime.runs.get(owner, claimed.run_id) };
      }
      try {
        if (input.conversationId !== undefined) await runtime.runs.ensureConversation(owner, input.conversationId, input.input);
        const started = await runtime.runs.startConversation(owner, input.input, {
          conversationId: input.conversationId, modelKey: input.modelKey, visibleDirectories,
          sourceIds: input.uploadedSourceIds ?? [], allowDangerousTools: input.allowDangerousTools ?? false,
          connectorConnectionIds: runtime.deployment?.serviceConnectionIds?.length
            ? [...new Set([...runtime.deployment.serviceConnectionIds,...(input.connectorConnectionIds??runtime.connectorConnectionIds??[])])]
            : input.connectorConnectionIds ?? runtime.connectorConnectionIds,
        }, { persist: async run => {
          const changed = await this.state.records.update("local_run_admissions", { owner_user_id: owner, request_id: requestId,
            reservation_id: reservation, run_id: null }, () => ({ run_id: run.id }));
          if (changed !== 1) throw conflict("admission_reservation_lost");
          if(runtime.binding) await this.state.records.insert("runtime_observations",{scope,id:run.id,category:"binding",created_at:Date.now(),payload_json:bindingKey(runtime.binding)});
          if (legacy !== undefined) await this.state.records.insert("local_runtime_dispatches", { dispatch_key: legacy.dispatchKey,
            assignment_id: legacy.assignmentId, owner_user_id: owner, remote_run_id: run.id, created_at: Date.now() });
          if (runtime.executionRuntimeId) await this.state.records.insert("runtime_executors", { remote_run_id: run.id,
            runtime_id: runtime.executionRuntimeId, dispatch_key: `local:${owner}:${requestId}`, owner_user_id: owner, accepted_at: Date.now() });
        } });
        return { runId: started.id, value: started };
      } catch (error) {
        const persisted = await this.row(owner, requestId);
        if (persisted?.run_id != null) {
          // Commit may have succeeded even when a subsequent notification failed.
          // Preserve its identity; never start a second Run on a lost response.
          return { runId: persisted.run_id, value: await runtime.runs.get(owner, persisted.run_id) };
        }
        // The same transaction would have attached run_id if a Run had committed.
        // Only this provably uncommitted attempt may release its reservation.
        await this.state.records.remove("local_run_admissions", { owner_user_id: owner, request_id: requestId,
          reservation_id: reservation, run_id: null });
        throw error;
      }
    });
    this.watch(run.id);
    return { run, replayed: false };
  }

  async resume<T>(runId:string,operation:()=>Promise<T>){
    const result=await this.admit(async()=>({runId,value:await operation()}));
    this.watch(runId);
    return result;
  }

  private async admit<T>(start: (runtime: LocalRuntimeControl) => Promise<{ runId: string; value: T }>): Promise<T> {
    if (this.hooks.admit !== undefined) return this.hooks.admit(start);
    if (this.pending + this.runtime.activeRunIds.size >= (this.hooks.maxConcurrentRuns ?? 10)) throw new AppError("CONFLICT", "runtime_capacity_exhausted", 429);
    this.pending++;
    try {
      const started = await start(this.runtime);
      this.runtime.activeRunIds.add(started.runId);
      return started.value;
    } finally { this.pending--; }
  }

  private watch(runId: string): void {
    if (this.watched.has(runId)) return;
    this.watched.add(runId);
    const task = this.runtime.runs.whenRunIdle(runId).then(() => this.refresh()).catch(error => {
      // Retain and surface the failure to the next API/close, not a detached
      // unhandled rejection or a silently successful lifecycle transition.
      this.settlementError = error;
    }).finally(() => { this.watched.delete(runId); this.background.delete(task); });
    this.background.add(task);
  }

  /** Call only after refresh confirms no active work; never wait on a live model during close. */
  async flushSettlements(): Promise<void> { await Promise.all([...this.background]); await this.refresh(); }

  async assertControl(runId: string, owner: string) {
    if (!this.runtime.binding) return;
    await assertLocalBinding(this.state,this.runtime.binding,runId,owner);
  }

  async refresh(): Promise<void> {
    if (this.settlementError !== undefined) {
      const error = this.settlementError; this.settlementError = undefined;
      throw error;
    }
    const rows = [];
    for (const admission of await this.state.records.find("local_run_admissions")) {
      if (!admission.run_id) continue;
      if(this.runtime.binding){
        const pinned=(await this.state.records.find("runtime_observations",{scope,id:admission.run_id}))[0];
        if(pinned?.payload_json!==bindingKey(this.runtime.binding)) continue;
      }
      const run = (await this.state.records.find("runs", { id: admission.run_id, owner_user_id: admission.owner_user_id }))[0];
      const recovery = (await this.state.records.find("run_recovery_states", { run_id: admission.run_id }))[0];
      const deleted = (await this.state.records.find("runtime_deletions", { run_id: admission.run_id })).length > 0;
      rows.push({ ...admission, run_id: admission.run_id, run_deleted: admission.run_deleted || Number(deleted), status: run?.status ?? null,
        recovery_state: recovery?.state ?? null, planning_token: recovery?.planning_token ?? null, resume_token: recovery?.resume_token ?? null });
    }
    const settled: string[] = [];
    for (const row of rows) {
      if (row.status === null && !row.run_deleted) throw conflict("admission_run_missing");
      const paused = (row.recovery_state === "waiting_recovery" || row.recovery_state === "waiting_user")
        && row.planning_token === null && row.resume_token === null;
      if ((row.status === "running" && !paused) || this.runtime.runs.isRunExecuting(row.run_id)) this.runtime.activeRunIds.add(row.run_id);
      else if (this.runtime.activeRunIds.delete(row.run_id)) settled.push(row.run_id);
    }
    for (const runId of settled) await this.hooks.settled?.(runId);
  }
}
