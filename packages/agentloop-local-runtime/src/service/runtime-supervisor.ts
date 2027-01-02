import { LocalRuntimeSupervisorError } from "../contracts/host.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import type { LocalAgentProfile } from "../configuration/agent-profile.ts";
import type { AppDatabase, SkillLoadDiagnostic } from "@zhujun/agentloop";
import {
  LocalRuntimeConfigurationStore,
  type LegacyLocalRuntimeConfigurationMigration,
  type LocalRuntimeConfiguration,
  type LocalRuntimeConfigurationInput,
  type ResolvedLocalRuntimeConfiguration,
} from "../configuration/local-runtime-configuration-store.ts";

export type LocalRuntimeLifecycleStatus = "ready" | "draining" | "restarting" | "stopped" | "failed";
type PendingAction = "restart" | "stop";

/** Per-Runtime admission limit for device-local execution unless deployment overrides it. */
export const DEFAULT_LOCAL_RUNTIME_MAX_CONCURRENT_RUNS = 10;

export type { LocalRuntimeDefinition, LocalRuntimeControl } from "../contracts/host.ts";
import type { LocalRuntimeDefinition, LocalRuntimeControl, LocalRuntimeMcpDiagnostic } from "../contracts/host.ts";

export interface LocalRuntimeSummary extends LocalRuntimeDefinition {
  readonly executorVerification?: LocalRuntimeControl["executorVerification"];
  readonly skillDiagnostics?: readonly SkillLoadDiagnostic[];
  readonly mcpDiagnostics?: readonly LocalRuntimeMcpDiagnostic[];
  readonly iconKey: string;
  readonly status: LocalRuntimeLifecycleStatus;
  readonly activeRunCount: number;
  readonly pendingAction?: PendingAction;
  readonly updatedAt: number;
  readonly extensionSkillCount: number;
  readonly extensionSkillNames: readonly string[];
  readonly mcpServerCount: number;
  readonly mcpServerNames: readonly string[];
}

export type LocalRuntimeReclaimer = (definition: LocalRuntimeDefinition) => Promise<void>;

interface RuntimeRow {
  runtime_id: string;
  display_name: string;
  storage_key: string;
  is_default: number;
  status: LocalRuntimeLifecycleStatus;
  pending_action: PendingAction | null;
  updated_at: number;
}

/** Device-level authority for isolated Local Runtime instances and lifecycle. */
export class LocalRuntimeSupervisor {
  private readonly instances = new Map<string, LocalRuntimeControl>();
  private readonly pendingAdmissions = new Map<string, number>();
  private readonly runtimeUses = new Map<string, number>();
  private readonly runtimeMutations = new Map<string, Promise<void>>();
  private deviceReconfiguration = false;
  private readonly reconfigurationContext = new AsyncLocalStorage<symbol>();
  private reconfigurationOwner?: symbol;
  private readonly listeners = new Set<() => void>();
  private readonly database: AppDatabase;
  private readonly factory: (definition: LocalRuntimeDefinition, configuration: ResolvedLocalRuntimeConfiguration) => Promise<LocalRuntimeControl>;
  private readonly configurations: LocalRuntimeConfigurationStore;
  private readonly reclaimer: LocalRuntimeReclaimer;
  private readonly maxConcurrentRuns: number;

  constructor(
    database: AppDatabase,
    factory: (definition: LocalRuntimeDefinition, configuration: ResolvedLocalRuntimeConfiguration) => Promise<LocalRuntimeControl>,
    reclaimer: LocalRuntimeReclaimer = async () => undefined,
    maxConcurrentRuns = DEFAULT_LOCAL_RUNTIME_MAX_CONCURRENT_RUNS,
    configurations: LocalRuntimeConfigurationStore = new LocalRuntimeConfigurationStore(database),
  ) {
    if (!Number.isSafeInteger(maxConcurrentRuns) || maxConcurrentRuns < 1) {
      throw new TypeError("maxConcurrentRuns must be a positive integer");
    }
    this.database = database;
    this.factory = factory;
    this.configurations = configurations;
    this.reclaimer = reclaimer;
    this.maxConcurrentRuns = maxConcurrentRuns;
  }

  async ready(defaultRuntimeId: string, legacyMigration: LegacyLocalRuntimeConfigurationMigration = {}): Promise<void> {
    let legacyRows: Array<{ runtime_id: string }> = [];
    try {
      legacyRows = await this.database.prepare("SELECT runtime_id FROM local_runtime_instances").all() as Array<{ runtime_id: string }>;
    } catch {
      // A fresh Supervisor database has no Runtime table yet.
    }
    const legacyRuntimeIds = new Set(legacyRows.map((row) => row.runtime_id));
    await this.database.exec(`
      CREATE TABLE IF NOT EXISTS local_runtime_instances (
        runtime_id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        storage_key TEXT NOT NULL UNIQUE,
        is_default INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL CHECK(status IN ('ready', 'draining', 'restarting', 'stopped', 'failed')),
        pending_action TEXT CHECK(pending_action IS NULL OR pending_action IN ('restart', 'stop')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS local_runtime_operations (
        id TEXT PRIMARY KEY,
        runtime_id TEXT NOT NULL REFERENCES local_runtime_instances(runtime_id) ON DELETE CASCADE,
        operation TEXT NOT NULL,
        status TEXT NOT NULL,
        detail TEXT,
        created_at INTEGER NOT NULL,
        completed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS local_runtime_operations_runtime_idx
        ON local_runtime_operations(runtime_id, created_at DESC);
    `);
    await this.configurations.ready();
    const count = await this.database.prepare("SELECT COUNT(*) AS count FROM local_runtime_instances").get() as { count: number };
    if (Number(count.count) === 0) {
      const now = Date.now();
      await this.database.prepare(`
        INSERT INTO local_runtime_instances(runtime_id, display_name, storage_key, is_default, status, created_at, updated_at)
        VALUES (?, '本机 Runtime', 'default', 1, 'ready', ?, ?)
      `).run(defaultRuntimeId, now, now);
    }
    await this.enforceSingleDefault();
    await this.database.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS local_runtime_instances_one_default_idx
        ON local_runtime_instances(is_default) WHERE is_default = 1;
    `);
    const rows = await this.rows();
    const legacySkillPackageIds = legacyRuntimeIds.size === 0 ? [] : await this.configurations.allValidSkillPackageIds();
    for (const row of rows) {
      if (!await this.configurations.hasConfiguration(row.runtime_id)) {
        if (legacyRuntimeIds.has(row.runtime_id)) {
          await this.configurations.initializeFromLegacy(row.runtime_id, legacySkillPackageIds, legacyMigration);
        } else {
          await this.configurations.initializeFromLegacy(row.runtime_id, []);
        }
      }
      await this.configurations.initializePrimaryAgent(row.runtime_id, legacyRuntimeIds.has(row.runtime_id));
      const configurationRequiresCredentials = (await this.configurations.missingCredentialServerKeys(row.runtime_id)).length > 0;
      if (configurationRequiresCredentials) {
        await this.database.prepare(`
          UPDATE local_runtime_instances SET status = 'stopped', pending_action = NULL, updated_at = ? WHERE runtime_id = ?
        `).run(Date.now(), row.runtime_id);
        this.statusCache.set(row.runtime_id, "stopped");
      }
      if (configurationRequiresCredentials || row.status === "stopped") continue;
      try {
        await this.startInstance(toDefinition(row), row.status);
        if (row.pending_action !== null) {
          if (!this.hasActiveWorkForRuntime(row.runtime_id)) await this.completePending(row.runtime_id);
        } else if (row.status === "restarting" || row.status === "failed") {
          await this.updateState(row.runtime_id, "ready", null);
        }
      } catch {
        // A Runtime whose MCP catalog cannot be built must remain visible for
        // repair, but must never be advertised as ready.  Keep the Agent
        // process alive so another local Runtime can continue operating.
        await this.updateState(row.runtime_id, "failed", null);
      }
    }
  }

  /** Preserve one stable default even when upgrading a legacy device database. */
  private async enforceSingleDefault(): Promise<void> {
    const current = await this.database.prepare(`
      SELECT runtime_id FROM local_runtime_instances WHERE is_default = 1 ORDER BY created_at, runtime_id
    `).all() as Array<{ runtime_id: string }>;
    const selected = current[0] ?? await this.database.prepare(`
      SELECT runtime_id FROM local_runtime_instances ORDER BY created_at, runtime_id LIMIT 1
    `).get() as { runtime_id: string } | undefined;
    if (selected === undefined) return;
    await this.database.prepare(`
      UPDATE local_runtime_instances SET is_default = CASE WHEN runtime_id = ? THEN 1 ELSE 0 END
    `).run(selected.runtime_id);
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async list(): Promise<readonly LocalRuntimeSummary[]> {
    return Promise.all((await this.rows()).map(async (row) => {
      const configuration = await this.configurations.configuration(row.runtime_id);
      return {
        ...toDefinition(row),
        ...(this.instances.get(row.runtime_id)?.executorVerification
          ? { executorVerification: this.instances.get(row.runtime_id)!.executorVerification } : {}),
        ...(this.instances.get(row.runtime_id)?.skillDiagnostics?.length
          ? { skillDiagnostics: this.instances.get(row.runtime_id)!.skillDiagnostics } : {}),
        ...(this.instances.get(row.runtime_id)?.mcpDiagnostics?.length
          ? { mcpDiagnostics: this.instances.get(row.runtime_id)!.mcpDiagnostics } : {}),
        iconKey: configuration.iconKey,
        status: row.status,
        activeRunCount: (this.instances.get(row.runtime_id)?.activeRunIds.size ?? 0) + (this.pendingAdmissions.get(row.runtime_id) ?? 0),
        ...(row.pending_action === null ? {} : { pendingAction: row.pending_action }),
        updatedAt: row.updated_at,
        extensionSkillCount: configuration.skills.length,
        extensionSkillNames: configuration.skills.map((skill) => skill.displayName),
        mcpServerCount: configuration.mcpServers.length,
        mcpServerNames: configuration.mcpServers.map((server) => server.displayName),
      };
    }));
  }

  advertisements(): readonly {
    runtimeId: string;
    displayName: string;
    profile: "general";
    capabilities: readonly string[];
    maxConcurrentRuns: number;
    status: "ready" | "draining";
    catalogVersion: string;
  }[] {
    return [...this.instances.values()].map((runtime) => ({
      runtimeId: runtime.id,
      displayName: runtime.displayName,
      profile: "general",
      capabilities: [],
      maxConcurrentRuns: this.maxConcurrentRuns,
      status: this.statusFromCache(runtime.id) === "ready" ? "ready" : "draining",
      catalogVersion: "1",
    }));
  }

  runtime(runtimeId: string, requireReady = false): LocalRuntimeControl {
    const runtime = this.instances.get(runtimeId);
    if (runtime === undefined) throw new LocalRuntimeSupervisorError(409, "runtime_not_running");
    if (requireReady && this.statusFromCache(runtimeId) !== "ready") throw new LocalRuntimeSupervisorError(409, "runtime_draining");
    return runtime;
  }

  /** Snapshot of currently running controls for device-local diagnostics. */
  controls(): readonly LocalRuntimeControl[] {
    return [...this.instances.values()];
  }

  /** Lease a control for an asynchronous business/read operation. A pending
   * stop/restart cannot tear down its database until the lease is released. */
  async withRuntimeUse<T>(runtimeId: string, operation: (runtime: LocalRuntimeControl) => Promise<T>): Promise<T> {
    if (this.deviceReconfiguration) throw new LocalRuntimeSupervisorError(409, "runtime_reconfiguration_in_progress");
    if (this.runtimeMutations.has(runtimeId)) throw new LocalRuntimeSupervisorError(409, "runtime_operation_in_progress");
    const runtime = this.runtime(runtimeId);
    this.runtimeUses.set(runtimeId, (this.runtimeUses.get(runtimeId) ?? 0) + 1);
    try { return await operation(runtime); }
    finally {
      const remaining = (this.runtimeUses.get(runtimeId) ?? 1) - 1;
      if (remaining === 0) this.runtimeUses.delete(runtimeId);
      else this.runtimeUses.set(runtimeId, remaining);
      if (!this.hasActiveWorkForRuntime(runtimeId)) await this.withRuntimeMutation(runtimeId, () => this.completePending(runtimeId), true);
    }
  }

  async admitRun<T>(runtimeId: string, start: (runtime: LocalRuntimeControl) => Promise<{ readonly runId: string; readonly value: T }>): Promise<T> {
    if (this.deviceReconfiguration) throw new LocalRuntimeSupervisorError(409, "runtime_reconfiguration_in_progress");
    // A lifecycle mutation takes ownership before its first database await.
    // Do not admit work against a ready cache while stop/delete is in flight.
    if (this.runtimeMutations.has(runtimeId)) throw new LocalRuntimeSupervisorError(409, "runtime_operation_in_progress");
    const runtime = this.runtime(runtimeId, true);
    if (this.activeWorkCount(runtimeId) >= this.maxConcurrentRuns) {
      throw new LocalRuntimeSupervisorError(429, "runtime_capacity_exhausted");
    }
    this.pendingAdmissions.set(runtimeId, (this.pendingAdmissions.get(runtimeId) ?? 0) + 1);
    this.emit();
    try {
      const started = await start(runtime);
      runtime.activeRunIds.add(started.runId);
      return started.value;
    } finally {
      const remaining = Math.max(0, (this.pendingAdmissions.get(runtimeId) ?? 1) - 1);
      if (remaining === 0) this.pendingAdmissions.delete(runtimeId);
      else this.pendingAdmissions.set(runtimeId, remaining);
      if (!this.hasActiveWorkForRuntime(runtimeId)) {
        await this.withRuntimeMutation(runtimeId, () => this.completePending(runtimeId), true);
      }
      this.emit();
    }
  }

  async create(displayName: string, configuration: LocalRuntimeConfigurationInput = {}): Promise<LocalRuntimeSummary> {
    const name = displayName.trim();
    if (name.length < 1 || name.length > 100) throw new LocalRuntimeSupervisorError(400, "runtime_display_name_invalid");
    const id = `local_runtime_${randomUUID()}`;
    return this.withRuntimeMutation(id, () => this.createUnlocked(id, name, configuration));
  }

  private async createUnlocked(id: string, name: string, configuration: LocalRuntimeConfigurationInput): Promise<LocalRuntimeSummary> {
    const now = Date.now();
    await this.database.transaction(async () => {
      await this.database.prepare(`
        INSERT INTO local_runtime_instances(runtime_id, display_name, storage_key, is_default, status, created_at, updated_at)
        VALUES (?, ?, ?, 0, 'ready', ?, ?)
      `).run(id, name, id, now, now);
      await this.configurations.apply(id, configuration);
      await this.configurations.initializePrimaryAgent(id, false);
    });
    try {
      await this.startInstance({ id, displayName: name, storageKey: id, isDefault: false }, "ready");
      await this.operation(id, "create", "completed");
    } catch (error) {
      await this.updateState(id, "failed", null);
      await this.operation(id, "create", "failed", error);
      throw error;
    }
    return (await this.list()).find((runtime) => runtime.id === id)!;
  }

  async rename(runtimeId: string, displayName: string): Promise<LocalRuntimeSummary> {
    const name = displayName.trim();
    if (name.length < 1 || name.length > 100) throw new LocalRuntimeSupervisorError(400, "runtime_display_name_invalid");
    return this.withRuntimeMutation(runtimeId, () => this.renameUnlocked(runtimeId, name));
  }

  private async renameUnlocked(runtimeId: string, name: string): Promise<LocalRuntimeSummary> {
    await this.row(runtimeId);
    await this.database.prepare(`
      UPDATE local_runtime_instances SET display_name = ?, updated_at = ? WHERE runtime_id = ?
    `).run(name, Date.now(), runtimeId);
    await this.operation(runtimeId, "rename", "completed");
    this.emit();
    return this.summary(runtimeId);
  }

  async configuration(runtimeId: string): Promise<LocalRuntimeConfiguration> {
    await this.row(runtimeId);
    return this.configurations.configuration(runtimeId);
  }

  /** Verify just this agent under the device gate. No business call can cross the swap. */
  async saveAgentProfile(profile:LocalAgentProfile, previous?:LocalAgentProfile) {
    if (!this.reconfigurationOwner || this.reconfigurationContext.getStore()!==this.reconfigurationOwner)
      throw new LocalRuntimeSupervisorError(409,"runtime_operation_in_progress");
    const runtime = this.runtime(profile.runtimeId, true);
    const prepare = runtime.prepareAgent;
    if (!prepare) throw new LocalRuntimeSupervisorError(409, "agent_mount_failed");
    let staged: Awaited<ReturnType<typeof prepare>> | undefined;
    try {
      await this.configurations.writeAgent(profile, previous, async () => {
        const resolved = await this.configurations.resolveAgent({ ...profile, revision: profile.revision + 1 });
        try { staged = await prepare(resolved); }
        catch { throw new LocalRuntimeSupervisorError(409, "agent_mount_failed"); }
      });
    } catch (error) {
      await staged?.discard();
      throw error;
    }
    await staged!.commit();
    this.emit();
  }

  async updateConfiguration(runtimeId: string, configuration: LocalRuntimeConfigurationInput, displayName?: string, expectedRevision?: string): Promise<LocalRuntimeConfiguration> {
    return this.withRuntimeMutation(runtimeId, async () => {
      const row = await this.row(runtimeId);
      if (row.status !== "stopped" || this.instances.has(runtimeId)) {
        throw new LocalRuntimeSupervisorError(409, "runtime_must_be_stopped_for_configuration");
      }
      if (expectedRevision !== undefined && expectedRevision !== createHash("sha256").update(JSON.stringify(await this.configurations.configuration(runtimeId))).digest("hex")) {
        throw new LocalRuntimeSupervisorError(409, "runtime_configuration_stale");
      }
      const name = displayName?.trim();
      if (name !== undefined && (name.length < 1 || name.length > 100)) throw new LocalRuntimeSupervisorError(400, "runtime_display_name_invalid");
      await this.configurations.apply(runtimeId, configuration);
      if (name !== undefined) {
        await this.database.prepare(`
          UPDATE local_runtime_instances SET display_name = ?, updated_at = ? WHERE runtime_id = ?
        `).run(name, Date.now(), runtimeId);
      }
      await this.operation(runtimeId, "configure", "completed");
      this.emit();
      return this.configurations.configuration(runtimeId);
    });
  }

  /**
   * Reclaim an idle, non-default Runtime and all of its Runtime-owned state.
   * Device-level shared storage is deliberately outside this lifecycle.
   */
  async remove(runtimeId: string): Promise<{ readonly runtimeId: string; readonly reclaimedData: true }> {
    return this.withRuntimeMutation(runtimeId, () => this.removeUnlocked(runtimeId));
  }

  private async removeUnlocked(runtimeId: string): Promise<{ readonly runtimeId: string; readonly reclaimedData: true }> {
    const row = await this.row(runtimeId);
    if (row.is_default === 1) throw new LocalRuntimeSupervisorError(409, "default_runtime_cannot_be_deleted");
    if (this.hasActiveWorkForRuntime(runtimeId)) {
      throw new LocalRuntimeSupervisorError(409, "runtime_active_runs_prevent_delete");
    }
    const runtime = this.instances.get(runtimeId);
    if (runtime !== undefined) {
      await this.updateState(runtimeId, "draining", null);
      await runtime.close?.();
      await runtime.database.close();
      this.instances.delete(runtimeId);
      this.statusCache.set(runtimeId, "stopped");
    }
    try {
      await this.reclaimer(toDefinition(row));
    } catch (error) {
      // The control record remains stopped so a failed filesystem cleanup can
      // be retried safely without reviving a partially reclaimed Runtime.
      await this.updateState(runtimeId, "stopped", null);
      this.emit();
      throw new LocalRuntimeSupervisorError(500, `runtime_resource_cleanup_failed:${error instanceof Error ? error.message : String(error)}`);
    }
    // MCP credentials belong to the device catalog. Deleting a Runtime only
    // cascades its bindings; it must never remove a shared catalog secret.
    await this.database.prepare("DELETE FROM local_runtime_instances WHERE runtime_id = ?").run(runtimeId);
    this.statusCache.delete(runtimeId);
    this.emit();
    return { runtimeId, reclaimedData: true };
  }

  hasActiveWork(): boolean {
    return [...new Set([...this.instances.keys(), ...this.pendingAdmissions.keys(), ...this.runtimeUses.keys()])]
      .some((runtimeId) => this.hasActiveWorkForRuntime(runtimeId));
  }

  async withDeviceReconfiguration<T>(operation: () => Promise<T>): Promise<T> {
    if (this.deviceReconfiguration || this.runtimeMutations.size > 0) throw new LocalRuntimeSupervisorError(409, "runtime_operation_in_progress");
    if (this.hasActiveWork()) throw new LocalRuntimeSupervisorError(409, "runtime_active_runs_prevent_reconfiguration");
    this.deviceReconfiguration = true;
    const owner = Symbol("device-reconfiguration");
    this.reconfigurationOwner = owner;
    try { return await this.reconfigurationContext.run(owner, operation); }
    finally {
      this.reconfigurationOwner = undefined;
      this.deviceReconfiguration = false;
    }
  }

  /** Recreate every running instance after a device-level configuration change. */
  async reloadRunningInstances(): Promise<void> {
    // Existing configuration transactions may reload and roll back while
    // holding the device gate. Only that async context can reuse its ownership.
    if (this.reconfigurationOwner !== undefined && this.reconfigurationContext.getStore() === this.reconfigurationOwner) {
      return this.reloadRunningInstancesUnlocked();
    }
    return this.withDeviceReconfiguration(() => this.reloadRunningInstancesUnlocked());
  }

  private async reloadRunningInstancesUnlocked(): Promise<void> {
    if (this.hasActiveWork()) throw new LocalRuntimeSupervisorError(409, "runtime_active_runs_prevent_reconfiguration");
    const rows = await this.rows();
    for (const runtime of this.instances.values()) { await runtime.close?.(); await runtime.database.close(); }
    this.instances.clear();
    let firstError: unknown;
    for (const row of rows) {
      if (row.status === "stopped") continue;
      try {
        const status = row.status === "draining" ? "draining" : "ready";
        await this.startInstance(toDefinition(row), status);
        // A rollback/retry may be recovering a row marked failed by the prior
        // attempt. Persist the successful state, not just the advertisement cache.
        await this.updateState(row.runtime_id, status, row.pending_action);
      } catch (error) {
        await this.updateState(row.runtime_id, "failed", null);
        firstError ??= error;
      }
    }
    this.emit();
    if (firstError !== undefined) throw firstError;
  }

  async drain(runtimeId: string): Promise<LocalRuntimeSummary> {
    return this.withRuntimeMutation(runtimeId, () => this.drainUnlocked(runtimeId));
  }

  private async drainUnlocked(runtimeId: string): Promise<LocalRuntimeSummary> {
    this.runtime(runtimeId);
    await this.updateState(runtimeId, "draining", null);
    await this.operation(runtimeId, "drain", "completed");
    this.emit();
    return this.summary(runtimeId);
  }

  async restart(runtimeId: string): Promise<LocalRuntimeSummary> {
    return this.withRuntimeMutation(runtimeId, () => this.restartUnlocked(runtimeId));
  }

  private async restartUnlocked(runtimeId: string): Promise<LocalRuntimeSummary> {
    this.runtime(runtimeId);
    await this.updateState(runtimeId, "draining", "restart");
    await this.operation(runtimeId, "restart", this.hasActiveWorkForRuntime(runtimeId) ? "waiting_for_drain" : "running");
    this.emit();
    if (!this.hasActiveWorkForRuntime(runtimeId)) await this.completePending(runtimeId);
    return this.summary(runtimeId);
  }

  async stop(runtimeId: string): Promise<LocalRuntimeSummary> {
    return this.withRuntimeMutation(runtimeId, () => this.stopUnlocked(runtimeId));
  }

  private async stopUnlocked(runtimeId: string): Promise<LocalRuntimeSummary> {
    const row = await this.row(runtimeId);
    if (!this.instances.has(runtimeId)) {
      if (row.status !== "failed") throw new LocalRuntimeSupervisorError(409, "runtime_not_running");
      await this.updateState(runtimeId, "stopped", null);
      await this.operation(runtimeId, "stop", "completed");
      this.emit();
      return this.summary(runtimeId);
    }
    await this.updateState(runtimeId, "draining", "stop");
    await this.operation(runtimeId, "stop", this.hasActiveWorkForRuntime(runtimeId) ? "waiting_for_drain" : "running");
    this.emit();
    if (!this.hasActiveWorkForRuntime(runtimeId)) await this.completePending(runtimeId);
    return this.summary(runtimeId);
  }

  async start(runtimeId: string): Promise<LocalRuntimeSummary> {
    return this.withRuntimeMutation(runtimeId, () => this.startUnlocked(runtimeId));
  }

  private async startUnlocked(runtimeId: string): Promise<LocalRuntimeSummary> {
    const row = await this.row(runtimeId);
    if (this.instances.has(runtimeId) && row.status === "draining" && row.pending_action === null) {
      await this.updateState(runtimeId, "ready", null);
      await this.operation(runtimeId, "start", "completed");
      this.emit();
      return this.summary(runtimeId);
    }
    if (row.status !== "stopped" && this.instances.has(runtimeId)) return this.summary(runtimeId);
    await this.startInstance(toDefinition(row), "ready");
    await this.updateState(runtimeId, "ready", null);
    await this.operation(runtimeId, "start", "completed");
    this.emit();
    return this.summary(runtimeId);
  }

  async runSettled(runtimeId: string, runId: string): Promise<void> {
    const runtime = this.instances.get(runtimeId);
    if (runtime === undefined) return;
    // A cancellation/terminal record can precede the execution coroutine's
    // cleanup. Legacy transports must not turn that early status into teardown.
    if (runtime.runs.isRunExecuting?.(runId) === true) return;
    runtime.activeRunIds.delete(runId);
    if (!this.hasActiveWorkForRuntime(runtimeId)) {
      await this.withRuntimeMutation(runtimeId, () => this.completePending(runtimeId), true);
    }
    this.emit();
  }

  async close(): Promise<void> {
    for (const runtime of this.instances.values()) { await runtime.close?.(); await runtime.database.close(); }
    this.instances.clear();
    await this.database.close();
  }

  private readonly statusCache = new Map<string, LocalRuntimeLifecycleStatus>();

  private statusFromCache(runtimeId: string): LocalRuntimeLifecycleStatus {
    return this.statusCache.get(runtimeId) ?? "stopped";
  }

  private async startInstance(definition: LocalRuntimeDefinition, status: LocalRuntimeLifecycleStatus): Promise<void> {
    const runtime = await this.factory(definition, await this.configurations.resolve(definition.id));
    this.instances.set(definition.id, runtime);
    this.statusCache.set(definition.id, status === "draining" ? "draining" : "ready");
  }

  private async completePending(runtimeId: string): Promise<void> {
    const row = await this.row(runtimeId);
    if (row.pending_action === null) return;
    const runtime = this.instances.get(runtimeId);
    if (this.hasActiveWorkForRuntime(runtimeId)) return;
    if (row.pending_action === "stop") {
      await runtime?.close?.();
      await runtime?.database.close();
      this.instances.delete(runtimeId);
      this.statusCache.set(runtimeId, "stopped");
      await this.updateState(runtimeId, "stopped", null);
      await this.finishOperation(runtimeId, "stop", "completed");
      this.emit();
      return;
    }
    await this.updateState(runtimeId, "restarting", "restart");
    this.statusCache.set(runtimeId, "restarting");
    this.emit();
    await runtime?.close?.();
    await runtime?.database.close();
    this.instances.delete(runtimeId);
    try {
      await this.startInstance(toDefinition(row), "ready");
      await this.updateState(runtimeId, "ready", null);
      await this.finishOperation(runtimeId, "restart", "completed");
    } catch (error) {
      this.statusCache.set(runtimeId, "failed");
      await this.updateState(runtimeId, "failed", null);
      await this.finishOperation(runtimeId, "restart", "failed", error);
      throw error;
    } finally {
      this.emit();
    }
  }

  private async summary(runtimeId: string): Promise<LocalRuntimeSummary> {
    const summary = (await this.list()).find((runtime) => runtime.id === runtimeId);
    if (summary === undefined) throw new LocalRuntimeSupervisorError(404, "runtime_not_found");
    return summary;
  }

  private async rows(): Promise<RuntimeRow[]> {
    return await this.database.prepare(`
      SELECT runtime_id, display_name, storage_key, is_default, status, pending_action, updated_at
      FROM local_runtime_instances ORDER BY is_default DESC, created_at, runtime_id
    `).all() as RuntimeRow[];
  }

  private async row(runtimeId: string): Promise<RuntimeRow> {
    const row = await this.database.prepare(`
      SELECT runtime_id, display_name, storage_key, is_default, status, pending_action, updated_at
      FROM local_runtime_instances WHERE runtime_id = ?
    `).get(runtimeId) as RuntimeRow | undefined;
    if (row === undefined) throw new LocalRuntimeSupervisorError(404, "runtime_not_found");
    return row;
  }

  private async updateState(runtimeId: string, status: LocalRuntimeLifecycleStatus, pendingAction: PendingAction | null): Promise<void> {
    const now = Date.now();
    await this.database.prepare(`
      UPDATE local_runtime_instances SET status = ?, pending_action = ?, updated_at = ? WHERE runtime_id = ?
    `).run(status, pendingAction, now, runtimeId);
    this.statusCache.set(runtimeId, status);
  }

  private async operation(runtimeId: string, operation: string, status: string, detail?: unknown): Promise<void> {
    const now = Date.now();
    await this.database.prepare(`
      INSERT INTO local_runtime_operations(id, runtime_id, operation, status, detail, created_at, completed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      `runtime_operation_${randomUUID()}`,
      runtimeId,
      operation,
      status,
      detail === undefined ? null : detail instanceof Error ? detail.message : String(detail),
      now,
      ["completed", "failed"].includes(status) ? now : null,
    );
  }

  private async finishOperation(runtimeId: string, operation: string, status: "completed" | "failed", detail?: unknown): Promise<void> {
    await this.database.prepare(`
      UPDATE local_runtime_operations SET status = ?, detail = ?, completed_at = ?
      WHERE id = (
        SELECT id FROM local_runtime_operations WHERE runtime_id = ? AND operation = ? AND completed_at IS NULL
        ORDER BY created_at DESC LIMIT 1
      )
    `).run(status, detail === undefined ? null : detail instanceof Error ? detail.message : String(detail), Date.now(), runtimeId, operation);
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  private hasActiveWorkForRuntime(runtimeId: string): boolean {
    return this.activeWorkCount(runtimeId) > 0 || (this.runtimeUses.get(runtimeId) ?? 0) > 0;
  }

  private activeWorkCount(runtimeId: string): number {
    return (this.instances.get(runtimeId)?.activeRunIds.size ?? 0) + (this.pendingAdmissions.get(runtimeId) ?? 0);
  }

  private async withRuntimeMutation<T>(runtimeId: string, operation: () => Promise<T>, waitForExisting = false): Promise<T> {
    if (this.deviceReconfiguration) throw new LocalRuntimeSupervisorError(409, "runtime_reconfiguration_in_progress");
    while (this.runtimeMutations.has(runtimeId)) {
      if (!waitForExisting) throw new LocalRuntimeSupervisorError(409, "runtime_operation_in_progress");
      await this.runtimeMutations.get(runtimeId);
    }
    let release!: () => void;
    const completion = new Promise<void>((resolve) => { release = resolve; });
    this.runtimeMutations.set(runtimeId, completion);
    try {
      return await operation();
    } finally {
      if (this.runtimeMutations.get(runtimeId) === completion) this.runtimeMutations.delete(runtimeId);
      release();
    }
  }
}

export { LocalRuntimeSupervisorError } from "../contracts/host.ts";

function toDefinition(row: RuntimeRow): LocalRuntimeDefinition {
  return {
    id: row.runtime_id,
    displayName: row.display_name,
    storageKey: row.storage_key,
    isDefault: row.is_default === 1,
  };
}
