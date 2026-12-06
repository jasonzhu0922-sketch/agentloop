import { createHash } from "node:crypto";
import { canonicalJson, PlatformError } from "../../platform/contracts.ts";
import type { RuntimeDispatchEnvelope } from "../../shared/contracts.ts";
import { runtimePersistence, type RuntimePersistence, type RuntimePersistenceInput, type SqlConnection } from "@zhujun/agentloop";
import { TIDB_HOST_DISPATCH_SCHEMA_SQL } from "./tidb-schema.ts";
import { migrateRuntimeState } from "./state-migrations.ts";

export type DispatchClaim =
  | { readonly kind: "claimed" }
  | { readonly kind: "accepted"; readonly remoteRunId: string; readonly ownerUserId: string }
  | { readonly kind: "in_flight" };

/** Durable dispatch idempotency and execution ownership ledger in the shared state store. */
export class HostDispatchStore {
  private readonly database: RuntimePersistence;
  private readonly legacySchema?: SqlConnection;
  private readonly runtimeId: string;

  constructor(database: RuntimePersistenceInput, runtimeId = "legacy-runtime") {
    this.database = runtimePersistence(database);
    this.legacySchema = "records" in database ? undefined : database;
    this.runtimeId = runtimeId;
  }

  async ready(): Promise<void> {
    // Kernel factory owns the execution schema. Legacy Host DDL remains available to the migration registry.
  }

  /** Invoked only by the versioned schema migration registry. */
  async installSchema(): Promise<void> {
    const canonicalSchema = `
      CREATE TABLE IF NOT EXISTS mr_host_dispatches (
        dispatch_key TEXT PRIMARY KEY,
        assignment_id TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        remote_run_id TEXT,
        state TEXT NOT NULL,
        lease_expires_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      -- Every supported relational backend permits multiple NULL values in a
      -- UNIQUE index. Avoid a SQLite/PostgreSQL partial index so this durable
      -- Host ledger has the same invariant on TiDB.
      CREATE UNIQUE INDEX IF NOT EXISTS mr_host_dispatches_run_idx ON mr_host_dispatches(remote_run_id);
      CREATE TABLE IF NOT EXISTS mr_run_executors (
        remote_run_id TEXT PRIMARY KEY,
        runtime_id TEXT NOT NULL,
        dispatch_key TEXT NOT NULL UNIQUE,
        owner_user_id TEXT NOT NULL,
        accepted_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS mr_run_executors_runtime_idx ON mr_run_executors(runtime_id, accepted_at DESC);
    `;
    if (this.legacySchema) await this.legacySchema.exec(this.legacySchema.dialect === "tidb" ? TIDB_HOST_DISPATCH_SCHEMA_SQL : canonicalSchema);
  }

  async claim(input: { readonly dispatchKey: string; readonly assignmentId: string; readonly ownerUserId: string; readonly now: number; readonly leaseMs: number; readonly envelope?: RuntimeDispatchEnvelope }): Promise<DispatchClaim> {
    return await this.database.transaction(async () => {
      const existing = (await this.database.records.find("runtime_dispatches", { dispatch_key: input.dispatchKey }))[0];
      if (input.envelope) {
        const id = input.dispatchKey;
        const fingerprint = createHash("sha256").update(canonicalJson(input.envelope)).digest("hex");
        const prior = (await this.database.records.find("runtime_observations", { scope: "platform-dispatch/v2", id }))[0];
        if (prior) {
          if (JSON.parse(prior.payload_json).fingerprint !== fingerprint) throw new PlatformError("dispatch_content_conflict");
        } else {
          if (existing) throw new PlatformError("dispatch_identity_unavailable");
          await this.database.records.insert("runtime_observations", { scope: "platform-dispatch/v2", id, category: "dispatch", created_at: input.now,
            payload_json: canonicalJson({ fingerprint, envelope: input.envelope, runtimeId: this.runtimeId }) });
        }
        if (existing?.state === "starting") return { kind: "in_flight" };
      }
      if (existing && (existing.assignment_id !== input.assignmentId || existing.owner_user_id !== input.ownerUserId)) throw new PlatformError("dispatch_content_conflict");
      if (existing?.state === "accepted" && existing.remote_run_id !== null) {
        return { kind: "accepted", remoteRunId: existing.remote_run_id, ownerUserId: existing.owner_user_id };
      }
      if (existing?.state === "starting" && (existing.lease_expires_at ?? 0) >= input.now) return { kind: "in_flight" };
      await this.database.records.insert("runtime_dispatches", { dispatch_key: input.dispatchKey, assignment_id: input.assignmentId,
        owner_user_id: input.ownerUserId, state: "starting", lease_expires_at: input.now + input.leaseMs,
        created_at: existing?.created_at ?? input.now, updated_at: input.now }, "replace");
      return { kind: "claimed" };
    });
  }

  async accept(dispatchKey: string, remoteRunId: string, now = Date.now()): Promise<void> {
    await this.database.transaction(async () => {
      const prior = (await this.database.records.find("runtime_dispatches", { dispatch_key: dispatchKey }))[0];
      if (prior?.state === "accepted" && prior.remote_run_id === remoteRunId) return;
      const changed = await this.database.records.update("runtime_dispatches", { dispatch_key: dispatchKey, state: "starting" },
        () => ({ remote_run_id: remoteRunId, state: "accepted", lease_expires_at: null, updated_at: now }));
      if (!changed || !prior) throw new Error("Host dispatch claim was lost before Run acceptance");
      await this.database.records.insert("runtime_executors", { remote_run_id: remoteRunId, runtime_id: this.runtimeId,
        dispatch_key: dispatchKey, owner_user_id: prior.owner_user_id, accepted_at: now });
    });
  }

  async release(dispatchKey: string): Promise<void> {
    await this.database.records.remove("runtime_dispatches", { dispatch_key: dispatchKey, state: "starting" });
  }

  async ownerForRun(remoteRunId: string): Promise<string | undefined> {
    const row = (await this.database.records.find("runtime_dispatches", { remote_run_id: remoteRunId, state: "accepted" }))[0];
    if (!row) {
      const child = (await this.database.records.find("runtime_observations", { scope: "platform-continuation/v1", id: remoteRunId }))[0];
      const binding = child ? JSON.parse(child.payload_json) : undefined;
      return binding?.runtimeId === this.runtimeId ? binding.ownerUserId : undefined;
    }
    const executor = (await this.database.records.find("runtime_executors", { remote_run_id: remoteRunId }))[0];
    return executor?.runtime_id === this.runtimeId ? row.owner_user_id : undefined;
  }

  async actorFor(envelope: RuntimeDispatchEnvelope): Promise<string> {
    if (envelope.schema === "agentloop.runtimeDispatch/v1") return envelope.subject.userId;
    const scope = { subject: envelope.subject, agentId: envelope.binding.agentId, storageDomainId: envelope.binding.storageDomainId };
    const actor = `platform:${createHash("sha256").update(canonicalJson(scope)).digest("hex")}`;
    await this.database.transaction(async () => {
      const prior = (await this.database.records.find("runtime_observations", { scope: "platform-actor/v1", id: actor }))[0];
      if (!prior) await this.database.records.insert("runtime_observations", { scope: "platform-actor/v1", id: actor, category: "identity", created_at: Date.now(), payload_json: canonicalJson(scope) });
    });
    return actor;
  }

  async subjectForActor(actor: string): Promise<RuntimeDispatchEnvelope["subject"] | undefined> {
    const row = (await this.database.records.find("runtime_observations", { scope: "platform-actor/v1", id: actor }))[0];
    return row ? JSON.parse(row.payload_json).subject : undefined;
  }

  async recordContinuation(parentRunId: string, childRunId: string): Promise<void> {
    const parent = (await this.database.records.find("runtime_executors", { remote_run_id: parentRunId, runtime_id: this.runtimeId }))[0];
    if (!parent) throw new PlatformError("parent_executor_missing");
    // Kernel may have already persisted executor ownership for the child. Keep the original dispatch binding for controls.
    const existing = (await this.database.records.find("runtime_executors", { remote_run_id: childRunId }))[0];
    const source = await this.envelopeForRun(parentRunId);
    if (!source) return;
    await this.database.records.insert("runtime_observations", { scope: "platform-continuation/v1", id: childRunId, category: "binding", created_at: Date.now(), payload_json: canonicalJson({ envelope: source, ownerUserId: parent.owner_user_id, runtimeId: this.runtimeId }) }, "replace");
  }

  async envelopeForRun(remoteRunId: string): Promise<RuntimeDispatchEnvelope | undefined> {
    const executor = (await this.database.records.find("runtime_executors", { remote_run_id: remoteRunId, runtime_id: this.runtimeId }))[0];
    if (!executor) {
      const child = (await this.database.records.find("runtime_observations", { scope: "platform-continuation/v1", id: remoteRunId }))[0];
      const binding = child ? JSON.parse(child.payload_json) : undefined;
      return binding?.runtimeId === this.runtimeId ? binding.envelope : undefined;
    }
    const child = (await this.database.records.find("runtime_observations", { scope: "platform-continuation/v1", id: remoteRunId }))[0];
    if (child) return JSON.parse(child.payload_json).envelope;
    const row = (await this.database.records.find("runtime_observations", { scope: "platform-dispatch/v2", id: executor.dispatch_key }))[0];
    return row ? JSON.parse(row.payload_json).envelope : undefined;
  }

  async ownedRunIds(): Promise<readonly string[]> {
    const rows = (await this.database.records.find("runtime_executors", { runtime_id: this.runtimeId })).sort((a, b) => a.accepted_at - b.accepted_at || a.remote_run_id.localeCompare(b.remote_run_id));
    return rows.map((row) => row.remote_run_id);
  }

  /**
   * Counts only Runs this Host is actively executing, even when every Host
   * shares one database. A Run paused for durable recovery has no executing
   * model/tool action, so it must not retain an admission slot while it waits.
   */
  async activeRunCount(): Promise<number> {
    let count = 0;
    for (const id of await this.ownedRunIds()) {
      const run = (await this.database.records.find("runs", { id, status: "running" }))[0];
      if (run && !(await this.database.records.find("run_recovery_states", { run_id: id })).length) count++;
    }
    return count;
  }
}

export async function installHostDispatchSchema(database: SqlConnection): Promise<void> {
  await new HostDispatchStore(database).installSchema();
}

export class RuntimeDispatchInFlightError extends Error {}
