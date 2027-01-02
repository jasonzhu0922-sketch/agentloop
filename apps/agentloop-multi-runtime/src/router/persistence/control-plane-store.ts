import { bindingKey } from "@zhujun/agentloop-agent";
import { createHash } from "node:crypto";
import { AgentRegistry } from "../../platform/registry.ts";
import { canonicalJson, LEGACY_GENERAL_SCOPE, PlatformError, type AgentExecutionScope, type AgentExecutionBinding, type AgentDeployment } from "../../platform/contracts.ts";
import { assertCloudTask } from "../service/cloud-task-policy.ts";
import { randomUUID } from "node:crypto";
import { publicRuntimeDeliveryText, sqlForDialect, upsertSql, type SqlConnection, type SqlValue } from "@zhujun/agentloop";
import { TIDB_CONTROL_PLANE_SCHEMA_SQL } from "./tidb-schema.ts";
import type {
  ConversationAttachmentSnapshot,
  ExecutionLocation,
  PortableResourceRef,
  RuntimeInstance,
  RuntimeKind,
  RuntimeProfile,
  RuntimeRunStatus,
  SubmitConversationTask,
} from "../../shared/contracts.ts";
import {
  ConversationDispatchInProgressError,
  ConversationRuntimeBindingError,
  RuntimeCapacityError,
  type AssignmentStatus,
  type ControlPlaneRepository,
  type DispatchFailure,
  type RuntimeCatalogEntry,
  type RuntimeHeartbeat,
  type StoredAssignment,
  type StoredConversationPage,
  type StoredConversationTurn,
  type StoredRuntimeEndpoint,
} from "../ports/control-plane-contracts.ts";
import type { AdminRunQuery, AdminRunRecord } from "../admin/ports/runs.ts";
import { migrateRouterState } from "./state-migrations.ts";

interface TaskRow {
  id: string;
  tenant_id: string;
  owner_user_id: string;
  conversation_id: string;
  client_message_id: string;
  input: string;
  requested_runtime_id: string | null;
  requested_profile: string | null;
  execution_target_json: string;
  data_policy_json: string;
  required_capabilities_json: string;
  requested_model_key: string | null;
  allow_dangerous_tools: number;
  resource_refs_json: string;
  message_attachments_json: string;
  local_directory_scope_ids_json: string;
  status: string;
}

interface AssignmentRow {
  binding_json: string | null;
  bound_endpoint: string | null;
  id: string;
  runtime_id: string;
  endpoint: string;
  dispatch_key: string;
  remote_run_id: string | null;
  status: AssignmentStatus;
  reservation_expires_at: number | null;
  error_code: string | null;
  error_message: string | null;
  tenant_id: string;
  owner_user_id: string;
  conversation_id: string;
}

/** Durable Router control-plane state. It owns neither AgentLoop Runs nor their Evidence. */
export class ControlPlaneStore implements ControlPlaneRepository {
  private readonly database: SqlConnection;
  /** Liveness/capacity snapshots are process-local; heartbeats never write SQL. */
  private readonly runtimeHeartbeats = new Map<string, RuntimeHeartbeat>();
  private readonly registeredRuntimeIds = new Set<string>();

  readonly registry: AgentRegistry;
  constructor(database: SqlConnection, registry?: AgentRegistry) {
    this.database = database;
    this.registry = registry ?? new AgentRegistry(database);
  }

  async ready(): Promise<void> {
    await migrateRouterState(this.database);
    // Local Runtime registration/control was retired in favor of Desktop. A
    // legacy accepted assignment has no Router-reachable endpoint and the
    // reconciler deliberately skips it, so it can never become terminal on
    // its own. Close only those orphaned local assignments; completed local
    // history remains readable and cloud work is never touched.
    await this.retireUnsettledDeviceAssignments();
    const runtimes = await this.database.prepare("SELECT id FROM mr_runtime_nodes").all() as Array<{ id: string }>;
    for (const runtime of runtimes) this.registeredRuntimeIds.add(runtime.id);
  }

  private async retireUnsettledDeviceAssignments(now = Date.now()): Promise<void> {
    await this.database.transaction(async () => {
      await this.database.prepare(`
        UPDATE mr_assignments
        SET status = 'failed', reservation_expires_at = NULL,
            error_code = 'retired_device_runtime',
            error_message = 'Device Runtime registration has retired; use Desktop for device execution',
            updated_at = ?
        WHERE status IN ('reserved', 'accepted', 'unknown')
          AND runtime_id IN (SELECT id FROM mr_runtime_nodes WHERE kind = 'local')
      `).run(now);
      await this.database.prepare(`
        UPDATE mr_tasks SET status = 'failed', updated_at = ?
        WHERE status = 'running'
          AND NOT EXISTS (
            SELECT 1 FROM mr_assignments active
            WHERE active.task_id = mr_tasks.id
              AND active.status IN ('reserved', 'accepted', 'unknown')
          )
          AND EXISTS (
            SELECT 1 FROM mr_assignments retired
            JOIN mr_runtime_nodes runtime ON runtime.id = retired.runtime_id
            WHERE retired.task_id = mr_tasks.id
              AND retired.status = 'failed'
              AND retired.error_code = 'retired_device_runtime'
              AND runtime.kind = 'local'
          )
      `).run(now);
    });
  }

  /** Invoked only by the versioned schema migration registry. */
  async installSchema(): Promise<void> {
    const canonicalSchema = `
      CREATE TABLE IF NOT EXISTS mr_runtime_nodes (
        id TEXT PRIMARY KEY,
        display_name TEXT,
        endpoint TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'cloud',
        device_id TEXT,
        tenant_id TEXT,
        owner_user_id TEXT,
        connection_id TEXT,
        connection_epoch INTEGER,
        lease_expires_at INTEGER,
        catalog_version TEXT,
        profile TEXT NOT NULL,
        capabilities_json TEXT NOT NULL,
        max_concurrent_runs INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'offline',
        active_run_count INTEGER NOT NULL DEFAULT 0,
        queued_run_count INTEGER NOT NULL DEFAULT 0,
        last_heartbeat_at INTEGER,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mr_tasks (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        client_message_id TEXT NOT NULL,
        input TEXT NOT NULL,
        requested_runtime_id TEXT,
        requested_profile TEXT,
        execution_target_json TEXT NOT NULL DEFAULT '{"kind":"cloud_pool"}',
        data_policy_json TEXT NOT NULL DEFAULT '{"mode":"cloud"}',
        required_capabilities_json TEXT NOT NULL,
        requested_model_key TEXT,
        allow_dangerous_tools INTEGER NOT NULL,
        resource_refs_json TEXT NOT NULL,
        message_attachments_json TEXT NOT NULL DEFAULT '[]',
        local_directory_scope_ids_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(tenant_id, owner_user_id, conversation_id, client_message_id)
      );
      CREATE TABLE IF NOT EXISTS mr_assignments (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES mr_tasks(id) ON DELETE CASCADE,
        runtime_id TEXT NOT NULL REFERENCES mr_runtime_nodes(id),
        dispatch_key TEXT NOT NULL UNIQUE,
        remote_run_id TEXT,
        status TEXT NOT NULL,
        reservation_expires_at INTEGER,
        error_code TEXT,
        error_message TEXT,
        last_observed_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS mr_assignments_task_idx ON mr_assignments(task_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS mr_assignments_runtime_state_idx ON mr_assignments(runtime_id, status, reservation_expires_at);
      CREATE TABLE IF NOT EXISTS mr_conversation_dispatch_locks (
        tenant_id TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        assignment_id TEXT NOT NULL UNIQUE REFERENCES mr_assignments(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY(tenant_id, owner_user_id, conversation_id)
      );
      CREATE TABLE IF NOT EXISTS mr_turns (
        assignment_id TEXT PRIMARY KEY REFERENCES mr_assignments(id) ON DELETE CASCADE,
        tenant_id TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        client_message_id TEXT NOT NULL,
        runtime_id TEXT NOT NULL,
        execution_location TEXT NOT NULL DEFAULT 'cloud',
        model_key TEXT,
        user_input TEXT,
        assistant_output TEXT,
        status TEXT NOT NULL,
        error_code TEXT,
        created_at INTEGER NOT NULL,
        completed_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS mr_turns_conversation_idx ON mr_turns(tenant_id, owner_user_id, conversation_id, created_at);
      CREATE TABLE IF NOT EXISTS mr_conversation_runtime_migrations (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        assignment_id TEXT NOT NULL REFERENCES mr_assignments(id) ON DELETE CASCADE,
        previous_runtime_id TEXT NOT NULL REFERENCES mr_runtime_nodes(id),
        selected_runtime_id TEXT NOT NULL REFERENCES mr_runtime_nodes(id),
        reason TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS mr_conversation_runtime_migrations_conversation_idx
        ON mr_conversation_runtime_migrations(tenant_id, owner_user_id, conversation_id, created_at DESC);
    `;
    await this.database.exec(this.database.dialect === "tidb" ? TIDB_CONTROL_PLANE_SCHEMA_SQL : canonicalSchema);
    // PostgreSQL deployments always start from the canonical schema above.
    // PRAGMA is exclusively a SQLite legacy-schema inspection mechanism.
    if (this.database.dialect === "sqlite") {
      const taskColumns = await this.database.prepare("PRAGMA table_info(mr_tasks)").all() as Array<{ name: string }>;
      if (!taskColumns.some((column) => column.name === "requested_runtime_id")) {
        await this.database.exec("ALTER TABLE mr_tasks ADD COLUMN requested_runtime_id TEXT");
      }
      if (!taskColumns.some((column) => column.name === "execution_target_json")) {
        await this.database.exec(`ALTER TABLE mr_tasks ADD COLUMN execution_target_json TEXT NOT NULL DEFAULT '{"kind":"cloud_pool"}'`);
      }
      if (!taskColumns.some((column) => column.name === "data_policy_json")) {
        await this.database.exec(`ALTER TABLE mr_tasks ADD COLUMN data_policy_json TEXT NOT NULL DEFAULT '{"mode":"cloud"}'`);
      }
      if (!taskColumns.some((column) => column.name === "local_directory_scope_ids_json")) {
        await this.database.exec("ALTER TABLE mr_tasks ADD COLUMN local_directory_scope_ids_json TEXT NOT NULL DEFAULT '[]'");
      }
      if (!taskColumns.some((column) => column.name === "message_attachments_json")) {
        await this.database.exec("ALTER TABLE mr_tasks ADD COLUMN message_attachments_json TEXT NOT NULL DEFAULT '[]'");
      }
      const runtimeColumns = await this.database.prepare("PRAGMA table_info(mr_runtime_nodes)").all() as Array<{ name: string }>;
      for (const [name, definition] of [
        ["kind", "TEXT NOT NULL DEFAULT 'cloud'"],
        ["device_id", "TEXT"],
        ["tenant_id", "TEXT"],
        ["owner_user_id", "TEXT"],
        ["connection_id", "TEXT"],
        ["connection_epoch", "INTEGER"],
        ["lease_expires_at", "INTEGER"],
        ["catalog_version", "TEXT"],
        ["display_name", "TEXT"],
      ] as const) {
        if (!runtimeColumns.some((column) => column.name === name)) {
          await this.database.exec(`ALTER TABLE mr_runtime_nodes ADD COLUMN ${name} ${definition}`);
        }
      }
      const assignmentColumns = await this.database.prepare("PRAGMA table_info(mr_assignments)").all() as Array<{ name: string }>;
      if (!assignmentColumns.some((column) => column.name === "error_code")) {
        await this.database.exec("ALTER TABLE mr_assignments ADD COLUMN error_code TEXT");
      }
      if (!assignmentColumns.some((column) => column.name === "error_message")) {
        await this.database.exec("ALTER TABLE mr_assignments ADD COLUMN error_message TEXT");
      }
      const turnColumns = await this.database.prepare("PRAGMA table_info(mr_turns)").all() as Array<{ name: string }>;
      if (!turnColumns.some((column) => column.name === "execution_location")) {
        await this.database.exec("ALTER TABLE mr_turns ADD COLUMN execution_location TEXT NOT NULL DEFAULT 'cloud'");
        // Old rows predate durable provenance. Recover the immutable location
        // from their Task policy once, while it is still available locally.
        await this.database.exec(`
          UPDATE mr_turns
          SET execution_location = CASE
            WHEN (SELECT data_policy_json FROM mr_tasks t JOIN mr_assignments a ON a.task_id = t.id WHERE a.id = mr_turns.assignment_id) = '{"mode":"local"}' THEN 'local'
            WHEN (SELECT data_policy_json FROM mr_tasks t JOIN mr_assignments a ON a.task_id = t.id WHERE a.id = mr_turns.assignment_id) = '{"mode":"strict_local"}' THEN 'strict_local'
            ELSE 'cloud'
          END
        `);
      }
      if (!turnColumns.some((column) => column.name === "model_key")) {
        await this.database.exec("ALTER TABLE mr_turns ADD COLUMN model_key TEXT");
      }
    }
  }

  async seedRuntimes(runtimes: readonly (RuntimeInstance & { readonly endpoint: string })[], now = Date.now()): Promise<void> {
    await this.database.transaction(async () => {
      const statement = this.database.prepare(upsertSql({
        dialect: this.database.dialect,
        insert: `INSERT INTO mr_runtime_nodes(id, display_name, endpoint, kind, profile, capabilities_json, max_concurrent_runs, status, active_run_count, queued_run_count, updated_at)
          VALUES (?, ?, ?, 'cloud', ?, ?, ?, 'offline', 0, 0, ?)`,
        conflictTarget: "id",
        sqliteAndPostgresUpdate: "display_name = excluded.display_name, endpoint = excluded.endpoint, profile = excluded.profile, capabilities_json = excluded.capabilities_json, max_concurrent_runs = excluded.max_concurrent_runs, updated_at = excluded.updated_at",
        tidbUpdate: "display_name = VALUES(display_name), endpoint = VALUES(endpoint), profile = VALUES(profile), capabilities_json = VALUES(capabilities_json), max_concurrent_runs = VALUES(max_concurrent_runs), updated_at = VALUES(updated_at)",
      }));
      for (const runtime of runtimes) {
        await statement.run(runtime.id, runtime.displayName ?? null, runtime.endpoint, runtime.profile, JSON.stringify(runtime.capabilities), runtime.maxConcurrentRuns, now);
        this.registeredRuntimeIds.add(runtime.id);
      }
    });
  }

  /** Global admin index; authorization is enforced before this port is called.
   * One row per assignment (including dispatch failures and checkpoint children).
   * Strict-local historical payloads never cross this boundary. */
  async adminRuns(query: AdminRunQuery, assignmentId?: string): Promise<{ runs: AdminRunRecord[]; hasMore: boolean; nextOffset?: number }> {
    const conditions = ["1 = 1"], params: SqlValue[] = [];
    for (const [value, column] of [[query.status, "a.status"], [query.runtimeId, "a.runtime_id"], [query.modelKey, "COALESCE(o.model_key, turn.model_key)"]] as const) {
      if (value) { conditions.push(`${column} = ?`); params.push(value); }
    }
    if (assignmentId) { conditions.push("a.id = ?"); params.push(assignmentId); }
    if (query.query) {
      // Literal case-insensitive substring search; %, _ are not wildcards.
      const columns = ["a.id", "a.remote_run_id", "t.owner_user_id", "t.tenant_id", "t.conversation_id", "t.requested_model_key", "o.model_key", "turn.model_key", "CASE WHEN t.data_policy_json = '{\"mode\":\"strict_local\"}' THEN '' ELSE t.input END"];
      conditions.push(`(${columns.map(column => `LOWER(COALESCE(${column}, '')) LIKE ? ESCAPE '!'`).join(" OR ")})`);
      const value = `%${query.query.toLowerCase().replaceAll("!", "!!").replaceAll("%", "!%").replaceAll("_", "!_")}%`;
      params.push(...columns.map(() => value));
    }
    const rows = await this.database.prepare(`
      SELECT a.id, a.remote_run_id, a.runtime_id, a.status, a.error_code, a.error_message,
        a.created_at, a.updated_at, t.tenant_id, t.owner_user_id, t.conversation_id, t.requested_model_key,
        ${assignmentId ? "t.input" : "SUBSTR(t.input, 1, 240)"} AS input,
        t.data_policy_json, n.display_name, b.binding_json,
        COALESCE(o.model_key, turn.model_key) AS model_key,
        ${assignmentId ? "turn.assistant_output" : "SUBSTR(turn.assistant_output, 1, 240)"} AS output,
        turn.completed_at, o.usage_json, o.observed_at
      FROM mr_assignments a JOIN mr_tasks t ON t.id = a.task_id
      LEFT JOIN mr_runtime_nodes n ON n.id = a.runtime_id
      LEFT JOIN mr_platform_assignment_bindings b ON b.assignment_id = a.id
      LEFT JOIN mr_turns turn ON turn.assignment_id = a.id
      LEFT JOIN mr_run_observations o ON o.assignment_id = a.id
      WHERE ${conditions.join(" AND ")}
      ORDER BY a.created_at DESC, a.id DESC LIMIT ? OFFSET ?
    `).all(...params, query.limit + 1, query.offset) as Array<{
      id: string; remote_run_id: string | null; runtime_id: string; status: string; error_code: string | null; error_message: string | null;
      created_at: number; updated_at: number; tenant_id: string; owner_user_id: string; conversation_id: string; requested_model_key: string | null;
      input: string; data_policy_json: string; display_name: string | null; binding_json: string | null; model_key: string | null;
      output: string | null; completed_at: number | null; usage_json: string | null; observed_at: number | null;
    }>;
    const runs = rows.slice(0, query.limit).map(row => {
      const strict = executionLocationFromDataPolicy(row.data_policy_json) === "strict_local";
      return { assignmentId: row.id, remoteRunId: row.remote_run_id || undefined, tenantId: row.tenant_id, userId: row.owner_user_id,
        conversationId: row.conversation_id, agentId: row.binding_json ? JSON.parse(row.binding_json).agentId : "general-agent",
        runtimeId: row.runtime_id, runtimeDisplayName: row.display_name ?? undefined,
        requestedModelKey: row.requested_model_key ?? undefined, modelKey: row.model_key ?? undefined,
        input: strict ? "[严格本地内容不在平台展示]" : row.input, output: strict ? undefined : row.output ?? undefined,
        status: row.status, errorCode: row.error_code ?? undefined, errorMessage: row.error_message ?? undefined,
        createdAt: Number(row.created_at), updatedAt: Number(row.updated_at), finishedAt: row.completed_at === null ? undefined : Number(row.completed_at),
        observedAt: row.observed_at === null ? undefined : Number(row.observed_at), usage: strict || !row.usage_json ? undefined : JSON.parse(row.usage_json),
      };
    });
    const hasMore = rows.length > query.limit;
    return { runs, hasMore, ...(hasMore ? { nextOffset: query.offset + query.limit } : {}) };
  }

  async deploymentReady(binding: AgentExecutionBinding, now = Date.now(), ttlMs = 15_000): Promise<boolean> {
    const {runtimeId}=binding;
    const heartbeat = this.runtimeHeartbeats.get(runtimeId);
    const administrative = await this.registry.get<{ status: string }>("runtime-state", runtimeId);
    return await this.registry.deploymentEnabled(binding) && !!heartbeat?.instances?.some(i=>bindingKey(i.binding)===bindingKey(binding) && i.status==="ready") && heartbeat.status === "ready" && heartbeat.observedAt >= now - ttlMs && (!administrative || administrative.status === "ready");
  }

  async heartbeat(heartbeat: RuntimeHeartbeat): Promise<void> {
    if (!Number.isSafeInteger(heartbeat.activeRunCount) || heartbeat.activeRunCount < 0) throw new TypeError("activeRunCount must be a non-negative integer");
    if (!Number.isSafeInteger(heartbeat.queuedRunCount) || heartbeat.queuedRunCount < 0) throw new TypeError("queuedRunCount must be a non-negative integer");
    if (heartbeat.maxConcurrentRuns !== undefined && (!Number.isSafeInteger(heartbeat.maxConcurrentRuns) || heartbeat.maxConcurrentRuns < 1)) {
      throw new TypeError("maxConcurrentRuns must be a positive integer");
    }
    if (!this.registeredRuntimeIds.has(heartbeat.runtimeId)) throw new TypeError("runtime is not statically registered");
    const ids=heartbeat.activeAssignmentIds;
    if(ids!==undefined && (!Array.isArray(ids) || ids.length>Math.min(1024,heartbeat.activeRunCount) ||
       ids.some(id=>typeof id!=="string" || !id || id.length>256) || new Set(ids).size!==ids.length))
      throw new TypeError("invalid_active_assignments");
    const previous=this.runtimeHeartbeats.get(heartbeat.runtimeId);
    if (heartbeat.instances !== undefined) {
      if (!Array.isArray(heartbeat.instances) || !Number.isSafeInteger(heartbeat.sequence) || !Number.isSafeInteger(heartbeat.generation)
        || heartbeat.sequence!<1 || heartbeat.generation!<1) throw new TypeError("invalid_snapshot");
      const keys=new Set<string>();
      for (const i of heartbeat.instances) {
        const key=bindingKey(i.binding);
        if (keys.has(key) || i.binding.runtimeId!==heartbeat.runtimeId || !["ready","draining","offline"].includes(i.status)
          || !Number.isSafeInteger(i.activeRunCount) || i.activeRunCount<0
          || i.maxConcurrentRuns!==undefined && (!Number.isSafeInteger(i.maxConcurrentRuns)||i.maxConcurrentRuns<1)
          || i.code!==undefined && !/^[a-z_]{1,64}$/.test(i.code)
          || i.capabilities!==undefined && (!Array.isArray(i.capabilities)||i.capabilities.some((v:unknown)=>typeof v!=="string")))
          throw new TypeError("invalid_instance_heartbeat");
        keys.add(key);
      }
    }
    if (previous?.generation && (!heartbeat.generation || heartbeat.generation < previous.generation
      || heartbeat.generation===previous.generation && heartbeat.sequence!<=previous.sequence!)) throw new TypeError("stale_snapshot");
    this.runtimeHeartbeats.set(heartbeat.runtimeId, structuredClone(heartbeat));
  }

  private async currentNodes() {
    const deployed = (await this.registry.list<AgentDeployment>("deployment")).map(d=>d.runtimeId);
    const builtin = await this.registry.builtinAgent("general-agent");
    return new Set([...deployed,...builtin?.runtimeIds ?? []]);
  }

  async runtimeEndpoints(tenantId?: string, ownerUserId?: string): Promise<readonly StoredRuntimeEndpoint[]> {
    const current = await this.currentNodes();
    const rows = await this.database.prepare("SELECT id, endpoint FROM mr_runtime_nodes WHERE kind = 'cloud' ORDER BY id").all<StoredRuntimeEndpoint>();
    return rows.filter(row=>!current.size || current.has(row.id));
  }

  /** Admin projection uses the SAME live heartbeat authority as capacity admission. No SQL liveness fallback. */
  async adminOperations(heartbeatTtlMs = 15_000, now = Date.now()): Promise<import("../admin/ports/operations.ts").PlatformOperationsPort> {
    const nodes = await this.database.prepare("SELECT id, endpoint, max_concurrent_runs FROM mr_runtime_nodes WHERE kind = 'cloud' ORDER BY id")
      .all<{ id: string; endpoint: string; max_concurrent_runs: number }>();
    const states = await this.registry.list<{ runtimeId: string; status: "ready" | "draining" | "offline" }>("runtime-state");
    const current = await this.currentNodes();
    return { observedAt: now, runtimeNodes: nodes.filter(n=>!current.size || current.has(n.id)).map(node => {
      const heartbeat = this.runtimeHeartbeats.get(node.id), fresh = !!heartbeat && heartbeat.observedAt >= now - heartbeatTtlMs;
      const override = states.find(state => state.runtimeId === node.id)?.status;
      const heartbeatStatus = fresh ? heartbeat.status : "offline";
      return { id: node.id, endpoint: node.endpoint, heartbeatStatus, instances:fresh ? heartbeat.instances : undefined,
        ...(fresh && heartbeat.runSettings ? { runSettings: heartbeat.runSettings } : {}),
        status: heartbeatStatus === "offline" || override==="offline" ? "offline" : override==="draining" ? "draining" : heartbeatStatus,
        lastHeartbeatAt: heartbeat?.observedAt ?? null, activeRunCount: fresh ? heartbeat.activeRunCount : null,
        queuedRunCount: fresh ? heartbeat.queuedRunCount : null,
        maxConcurrentRuns: Math.min(Number(node.max_concurrent_runs), heartbeat?.maxConcurrentRuns ?? Number(node.max_concurrent_runs)) };
    }) };
  }

  /** Cloud Hosts only; old device registrations are retained as historical records. */
  async runtimeCatalog(_tenantId?: string, _ownerUserId?: string): Promise<readonly RuntimeCatalogEntry[]> {
    const rows = await this.database.prepare("SELECT id, display_name, profile, status FROM mr_runtime_nodes WHERE kind = 'cloud' ORDER BY id").all() as Array<{ id: string; display_name: string | null; profile: RuntimeProfile; status: "ready" | "draining" | "offline" }>;
    const current = await this.currentNodes();
    return rows.filter(n=>!current.size || current.has(n.id)).map(row => ({ id: row.id, ...(row.display_name === null ? {} : { displayName: row.display_name }), profile: row.profile, kind: "cloud", status: this.runtimeHeartbeats.get(row.id)?.status ?? row.status }));
  }

  /** Router-owned conversation index, ordered by the latest task activity. */
  async listConversations(
    tenantId: string,
    ownerUserId: string,
    page: { readonly limit: number; readonly offset: number },
  ): Promise<StoredConversationPage> {
    const rows = await this.database.prepare(`
      SELECT
        grouped.conversation_id,
        grouped.created_at,
        grouped.updated_at,
        grouped.run_count,
        (
          SELECT first_task.input
          FROM mr_tasks first_task
          WHERE first_task.tenant_id = grouped.tenant_id
            AND first_task.owner_user_id = grouped.owner_user_id
            AND first_task.conversation_id = grouped.conversation_id
          ORDER BY first_task.created_at ASC, first_task.id ASC
          LIMIT 1
        ) AS title,
        (
          SELECT latest_task.status
          FROM mr_tasks latest_task
          WHERE latest_task.tenant_id = grouped.tenant_id
            AND latest_task.owner_user_id = grouped.owner_user_id
            AND latest_task.conversation_id = grouped.conversation_id
          ORDER BY latest_task.created_at DESC, latest_task.id DESC
          LIMIT 1
        ) AS last_status
        ,(
          SELECT bound_assignment.runtime_id
          FROM mr_assignments bound_assignment
          JOIN mr_tasks bound_task ON bound_task.id = bound_assignment.task_id
          WHERE bound_task.tenant_id = grouped.tenant_id
            AND bound_task.owner_user_id = grouped.owner_user_id
            AND bound_task.conversation_id = grouped.conversation_id
            AND bound_assignment.remote_run_id IS NOT NULL
            AND bound_assignment.remote_run_id <> ''
          ORDER BY bound_assignment.created_at DESC, bound_assignment.id DESC
          LIMIT 1
        ) AS bound_runtime_id
        ,(
          SELECT bound_task.data_policy_json
          FROM mr_assignments bound_assignment
          JOIN mr_tasks bound_task ON bound_task.id = bound_assignment.task_id
          WHERE bound_task.tenant_id = grouped.tenant_id
            AND bound_task.owner_user_id = grouped.owner_user_id
            AND bound_task.conversation_id = grouped.conversation_id
            AND bound_assignment.remote_run_id IS NOT NULL
            AND bound_assignment.remote_run_id <> ''
          ORDER BY bound_assignment.created_at DESC, bound_assignment.id DESC
          LIMIT 1
        ) AS bound_data_policy_json
      FROM (
        SELECT tenant_id, owner_user_id, conversation_id,
          MIN(created_at) AS created_at,
          MAX(updated_at) AS updated_at,
          COUNT(*) AS run_count
        FROM mr_tasks
        WHERE tenant_id = ? AND owner_user_id = ?
        GROUP BY tenant_id, owner_user_id, conversation_id
      ) grouped
      ORDER BY grouped.updated_at DESC, grouped.conversation_id DESC
      LIMIT ? OFFSET ?
    `).all(tenantId, ownerUserId, page.limit + 1, page.offset) as Array<{
      conversation_id: string;
      title: string;
      created_at: number;
      updated_at: number;
      run_count: number;
      last_status: string;
      bound_runtime_id: string | null;
      bound_data_policy_json: string | null;
    }>;
    const visibleRows = rows.slice(0, page.limit);
    const conversations = await Promise.all(visibleRows.map(async (row) => {
      let scope: AgentExecutionScope;
      try { scope = await this.authorizeConversation(tenantId, ownerUserId, row.conversation_id); } catch (error) { if (error instanceof PlatformError && error.statusCode === 403) return undefined; throw error; }
      const executionLocation = row.bound_data_policy_json === null
        ? undefined
        : executionLocationFromDataPolicy(row.bound_data_policy_json);
      return {
        id: row.conversation_id,
        agentId: scope.agentId, releaseId: scope.releaseId,
        title: row.title.slice(0, 36),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        runCount: Number(row.run_count),
        lastStatus: row.last_status,
        ...(executionLocation === "local" || executionLocation === "strict_local"
          ? row.bound_runtime_id === null ? {} : { boundRuntimeId: row.bound_runtime_id }
          : {}),
        ...(executionLocation === undefined ? {} : { executionLocation }),
      };
    }));
    const hasMore = rows.length > page.limit;
    return {
      conversations: conversations.filter((item): item is NonNullable<typeof item> => item !== undefined),
      hasMore,
      ...(hasMore ? { nextOffset: page.offset + conversations.length } : {}),
    };
  }

  /** Chronological turn index; Run output and events remain Host-owned. */
  async conversation(
    tenantId: string,
    ownerUserId: string,
    conversationId: string,
  ): Promise<{ readonly turns: readonly StoredConversationTurn[] } | undefined> {
    const rows = await this.database.prepare(`
      SELECT
        t.client_message_id,
        t.input,
        t.requested_model_key,
        t.resource_refs_json,
        t.message_attachments_json,
        t.data_policy_json,
        t.created_at,
        t.updated_at,
        a.id AS assignment_id,
        a.runtime_id,
        runtime.display_name AS runtime_display_name,
        a.remote_run_id,
        a.status AS assignment_status,
        a.error_code,
        a.error_message,
        turn.assistant_output AS final_assistant_output,
        turn.status AS final_status,
        turn.error_code AS final_error_code,
        turn.model_key AS final_model_key,
        turn.completed_at AS final_completed_at
      FROM mr_tasks t
      LEFT JOIN (
        SELECT id, task_id, runtime_id, remote_run_id, status, error_code, error_message
        FROM (
          SELECT
            latest_assignment.id,
            latest_assignment.task_id,
            latest_assignment.runtime_id,
            latest_assignment.remote_run_id,
            latest_assignment.status,
            latest_assignment.error_code,
            latest_assignment.error_message,
            ROW_NUMBER() OVER (
              PARTITION BY latest_assignment.task_id
              ORDER BY latest_assignment.created_at DESC, latest_assignment.id DESC
            ) AS assignment_rank
          FROM mr_assignments latest_assignment
        ) ranked_assignments
        WHERE assignment_rank = 1
      ) a ON a.task_id = t.id
      LEFT JOIN mr_turns turn ON turn.assignment_id = a.id
      LEFT JOIN mr_runtime_nodes runtime ON runtime.id = a.runtime_id
      WHERE t.tenant_id = ? AND t.owner_user_id = ? AND t.conversation_id = ?
      ORDER BY t.created_at ASC, t.id ASC
    `).all(tenantId, ownerUserId, conversationId) as Array<{
      client_message_id: string;
      input: string;
      requested_model_key: string | null;
      resource_refs_json: string;
      message_attachments_json: string;
      data_policy_json: string;
      created_at: number;
      updated_at: number;
      assignment_id: string | null;
      runtime_id: string | null;
      runtime_display_name: string | null;
      remote_run_id: string | null;
      assignment_status: AssignmentStatus | null;
      error_code: string | null;
      error_message: string | null;
      final_assistant_output: string | null;
      final_status: "completed" | "failed" | "cancelled" | null;
      final_error_code: string | null;
      final_model_key: string | null;
      final_completed_at: number | null;
    }>;
    if (rows.length === 0) return undefined;
    return {
      turns: rows.map((row) => ({
        clientMessageId: row.client_message_id,
        input: row.input,
        ...(row.requested_model_key === null ? {} : { requestedModelKey: row.requested_model_key }),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        attachments: browserAttachments(row.message_attachments_json, row.resource_refs_json),
        ...(row.final_status === null || row.final_completed_at === null ? {} : {
          finalTurn: {
            status: row.final_status,
            ...(row.final_assistant_output === null ? {} : { assistantOutput: publicRuntimeDeliveryText(row.final_assistant_output) }),
            ...(row.final_error_code === null ? {} : { errorCode: row.final_error_code }),
            ...(row.final_model_key === null ? {} : { modelKey: row.final_model_key }),
            completedAt: row.final_completed_at,
          },
        }),
        ...(row.assignment_id === null || row.runtime_id === null || row.assignment_status === null ? {} : {
          assignment: {
            id: row.assignment_id,
            runtimeId: row.runtime_id,
            ...(row.runtime_display_name === null ? {} : { runtimeDisplayName: row.runtime_display_name }),
            executionLocation: executionLocationFromDataPolicy(row.data_policy_json),
            status: row.assignment_status,
            hasRun: row.remote_run_id !== null,
            ...(row.remote_run_id === null ? {} : { remoteRunId: row.remote_run_id }),
            ...(row.error_code === null ? {} : { errorCode: row.error_code }),
            ...(row.error_message === null ? {} : { errorMessage: row.error_message }),
          },
        }),
      })),
    };
  }

  /** Remove one persisted conversation only when no Runtime may still mutate it. */
  async deleteConversation(tenantId: string, ownerUserId: string, conversationId: string): Promise<void> {
    await this.database.transaction(async () => {
      const active = await this.database.prepare(`
        SELECT 1
        FROM mr_tasks task JOIN mr_assignments assignment ON assignment.task_id = task.id
        WHERE task.tenant_id = ? AND task.owner_user_id = ? AND task.conversation_id = ?
          AND assignment.status IN ('reserved', 'accepted', 'unknown')
        LIMIT 1
      `).get(tenantId, ownerUserId, conversationId);
      if (active !== undefined) throw new ConversationDeleteConflictError();
      await this.database.prepare(`
        DELETE FROM mr_tasks WHERE tenant_id = ? AND owner_user_id = ? AND conversation_id = ?
      `).run(tenantId, ownerUserId, conversationId);
      await this.database.prepare("DELETE FROM mr_platform_sessions WHERE tenant_id = ? AND owner_user_id = ? AND conversation_id = ?").run(tenantId, ownerUserId, conversationId);
    });
  }

  async reserve(task: SubmitConversationTask, input: { readonly heartbeatTtlMs: number; readonly reservationTtlMs: number; readonly now?: number }): Promise<StoredAssignment> {
    assertCloudTask(task);
    const now = input.now ?? Date.now();
    return await this.database.transaction(async () => {
      await this.expireReservations(now);
      const existing = await this.findTask(task);
      if (existing !== undefined) {
        assertCloudTask({ executionTarget: JSON.parse(existing.execution_target_json), dataPolicy: JSON.parse(existing.data_policy_json) });
        const prior = await this.database.prepare("SELECT scope_json, request_hash FROM mr_platform_task_bindings WHERE task_id = ?").get<{ scope_json: string; request_hash: string }>(existing.id);
        if (prior) {
          const scope = JSON.parse(prior.scope_json) as AgentExecutionScope;
          if ((task.agentId ?? "general-agent") !== scope.agentId || requestHash(task) !== prior.request_hash) throw new PlatformError("idempotency_conflict");
          const current = await this.registry.currentScope(task.tenantId,task.ownerUserId,scope);
          const original = await this.latestAssignment(existing.id);
          if (!original) throw new PlatformError("assignment_binding_missing");
          // Uncertain acknowledgements and expired leases never permit migration or a new dispatch key.
          if (!original.remote_run_id && canonicalJson(scope)===canonicalJson(LEGACY_GENERAL_SCOPE) &&
              await this.registry.get("active","general-agent")) throw new PlatformError("legacy_session_read_only",409);
          if (current.releaseId!==scope.releaseId && !["completed","failed","cancelled"].includes(original.status)) throw new PlatformError("assignment_implementation_changed",409);
          if (original.status === "expired") {
            await this.database.prepare("UPDATE mr_assignments SET status = 'reserved', reservation_expires_at = ? WHERE id = ?").run(now + input.reservationTtlMs, original.id);
            original.status = "reserved";
          }
          return toStoredAssignment(original);
        }
        if (requestHash(task) !== requestHash(taskFromRow(existing))) throw new PlatformError("idempotency_conflict");
        assertCloudTask({ executionTarget: JSON.parse(existing.execution_target_json), dataPolicy: JSON.parse(existing.data_policy_json) });
        const current = await this.latestAssignment(existing.id);
        if (!current?.remote_run_id && await this.registry.get("active","general-agent"))
          throw new PlatformError("legacy_session_read_only",409);
        if (current !== undefined && current.status !== "expired" && current.status !== "failed") {
          const assignment = toStoredAssignment(current);
          if (current.status === "reserved" && current.remote_run_id === null) {
            await this.acquireDispatchLock(existing, assignment, current.reservation_expires_at ?? now + input.reservationTtlMs);
          }
          return assignment;
        }
        const assignment = await this.reserveForTask(existing, now, input.heartbeatTtlMs, input.reservationTtlMs);
        await this.acquireDispatchLock(existing, assignment, now + input.reservationTtlMs);
        return assignment;
      }
      const scope = await this.sessionScope(task);
      const created: TaskRow = {
        id: `task_${randomUUID()}`,
        tenant_id: task.tenantId,
        owner_user_id: task.ownerUserId,
        conversation_id: task.conversationId,
        client_message_id: task.clientMessageId,
        input: task.input,
        requested_runtime_id: task.requestedRuntimeId ?? null,
        requested_profile: task.requestedProfile ?? null,
        execution_target_json: JSON.stringify(task.executionTarget ?? { kind: "cloud_pool", ...(task.requestedProfile === undefined ? {} : { profile: task.requestedProfile }) }),
        data_policy_json: JSON.stringify(task.dataPolicy ?? { mode: "cloud" }),
        required_capabilities_json: JSON.stringify(task.requiredCapabilities ?? []),
        requested_model_key: task.requestedModelKey ?? null,
        allow_dangerous_tools: task.allowDangerousTools !== false ? 1 : 0,
        resource_refs_json: JSON.stringify(task.resourceRefs ?? []),
        message_attachments_json: JSON.stringify(browserAttachmentsFromResourceRefs(task.resourceRefs ?? [])),
        local_directory_scope_ids_json: "[]",
        status: "dispatching",
      };
      await this.database.prepare(`
        INSERT INTO mr_tasks(id, tenant_id, owner_user_id, conversation_id, client_message_id, input, requested_runtime_id, requested_profile, execution_target_json, data_policy_json, required_capabilities_json, requested_model_key, allow_dangerous_tools, resource_refs_json, message_attachments_json, local_directory_scope_ids_json, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        created.id, created.tenant_id, created.owner_user_id, created.conversation_id, created.client_message_id,
        created.input, created.requested_runtime_id, created.requested_profile, created.execution_target_json, created.data_policy_json, created.required_capabilities_json, created.requested_model_key,
        created.allow_dangerous_tools, created.resource_refs_json, created.message_attachments_json, created.local_directory_scope_ids_json, created.status, now, now,
      );
      await this.database.prepare("INSERT INTO mr_platform_task_bindings(task_id, scope_json, request_hash) VALUES (?, ?, ?)").run(created.id, canonicalJson(scope), requestHash(task));
      const assignment = await this.reserveForTask(created, now, input.heartbeatTtlMs, input.reservationTtlMs);
      await this.acquireDispatchLock(created, assignment, now + input.reservationTtlMs);
      return assignment;
    });
  }

  async markAccepted(assignmentId: string, remoteRunId: string, now = Date.now()): Promise<void> {
    if (typeof remoteRunId !== "string" || remoteRunId.length === 0) throw new TypeError("remoteRunId must be a non-empty string");
    await this.database.transaction(async () => {
      const result = await this.database.prepare(`
        UPDATE mr_assignments SET remote_run_id = ?, status = 'accepted', reservation_expires_at = NULL, updated_at = ?
        WHERE id = ? AND status = 'reserved'
      `).run(remoteRunId, now, assignmentId);
      await this.database.prepare("DELETE FROM mr_conversation_dispatch_locks WHERE assignment_id = ?").run(assignmentId);
      if (result.changes === 0) return;
      await this.database.prepare(`UPDATE mr_tasks SET status = 'running', updated_at = ? WHERE id = (SELECT task_id FROM mr_assignments WHERE id = ?)`)
        .run(now, assignmentId);
    });
  }

  async markDispatchFailure(assignmentId: string, failure: DispatchFailure, now = Date.now()): Promise<void> {
    if (!isSafeDispatchFailure(failure)) throw new TypeError("invalid dispatch failure");
    await this.database.transaction(async () => {
      const result = await this.database.prepare(`
        UPDATE mr_assignments
        SET status = 'failed', reservation_expires_at = NULL, error_code = ?, error_message = ?, updated_at = ?
        WHERE id = ? AND status = 'reserved'
      `).run(failure.code, failure.message, now, assignmentId);
      await this.database.prepare("DELETE FROM mr_conversation_dispatch_locks WHERE assignment_id = ?").run(assignmentId);
      if (result.changes === 0) return;
      await this.database.prepare(`UPDATE mr_tasks SET status = 'failed', updated_at = ? WHERE id = (SELECT task_id FROM mr_assignments WHERE id = ?)`)
        .run(now, assignmentId);
    });
  }

  async createContinuationAssignment(parentAssignmentId: string, remoteRunId: string, now = Date.now()): Promise<StoredAssignment> {
    return await this.database.transaction(async () => {
      const parent = await this.database.prepare(`
        SELECT a.task_id, a.runtime_id, a.created_at FROM mr_assignments a WHERE a.id = ?
      `).get(parentAssignmentId) as { task_id: string; runtime_id: string; created_at: number } | undefined;
      if (parent === undefined) throw new RangeError("parent assignment not found");
      const continuationAt = Math.max(now, parent.created_at + 1);
      const id = `assignment_${randomUUID()}`;
      await this.database.prepare(`
        INSERT INTO mr_assignments(
          id, task_id, runtime_id, dispatch_key, remote_run_id, status,
          reservation_expires_at, last_observed_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'accepted', NULL, ?, ?, ?)
      `).run(id, parent.task_id, parent.runtime_id, `checkpoint_${randomUUID()}`, remoteRunId, continuationAt, continuationAt, continuationAt);
      await this.database.prepare("UPDATE mr_tasks SET status = 'running', updated_at = ? WHERE id = ?")
        .run(continuationAt, parent.task_id);
      await this.database.prepare("INSERT INTO mr_platform_assignment_bindings(assignment_id,binding_json,endpoint) SELECT ?,binding_json,endpoint FROM mr_platform_assignment_bindings WHERE assignment_id = ?").run(id, parentAssignmentId);
      const row = await this.database.prepare(assignmentSelect("WHERE a.id = ?")).get(id) as AssignmentRow;
      return toStoredAssignment(row);
    });
  }

  async observeRun(assignmentId: string, run: RuntimeRunStatus, now = Date.now()): Promise<void> {
    const status = run.status === "running" ? "accepted" : run.status;
    const finishedAt = Number.isSafeInteger(run.finishedAt) && run.finishedAt! >= 0 ? run.finishedAt! : null;
    const completedAt = terminalTurnCompletedAt(finishedAt, now);
    const provenance = await this.database.prepare(`
      SELECT t.data_policy_json, a.remote_run_id FROM mr_assignments a JOIN mr_tasks t ON t.id = a.task_id WHERE a.id = ?
    `).get(assignmentId) as { data_policy_json: string; remote_run_id: string | null } | undefined;
    if (provenance === undefined) throw new RangeError("assignment not found");
    if (provenance.remote_run_id !== run.remoteRunId) throw new TypeError("run observation identity mismatch");
    const executionLocation = executionLocationFromDataPolicy(provenance.data_policy_json);
    await this.database.transaction(async () => {
      // A Host Run is terminal once completed, failed, or cancelled.  A late
      // status poll must not turn that durable terminal projection back into
      // an in-progress Assignment.
      const updated = await this.database.prepare(`
        UPDATE mr_assignments
        SET status = ?,
          error_code = CASE WHEN ? = 'failed' THEN COALESCE(?, error_code) ELSE error_code END,
          error_message = CASE WHEN ? = 'failed' THEN COALESCE(?, error_message) ELSE error_message END,
          last_observed_at = ?, updated_at = CASE WHEN ? = 'accepted' THEN updated_at ELSE ? END
        WHERE id = ? AND status NOT IN ('completed', 'failed', 'cancelled')
      `)
        .run(
          status,
          status,
          run.errorCode ?? null,
          status,
          run.errorMessage ?? null,
          now,
          status,
          now,
          assignmentId,
        );
      // Terminal records can be enriched after upgrading an old Host, but a
      // delayed running receipt cannot overwrite terminal provenance or usage.
      const current = await this.database.prepare("SELECT status FROM mr_assignments WHERE id = ?").get<{ status: string }>(assignmentId);
      if (current?.status === status && executionLocation !== "strict_local") {
        await this.database.prepare(upsertSql({
          dialect: this.database.dialect,
          insert: "INSERT INTO mr_run_observations(assignment_id, model_key, usage_json, observed_at) VALUES (?, ?, ?, ?)",
          conflictTarget: "assignment_id",
          sqliteAndPostgresUpdate: "model_key = COALESCE(excluded.model_key, mr_run_observations.model_key), usage_json = COALESCE(excluded.usage_json, mr_run_observations.usage_json), observed_at = excluded.observed_at",
          tidbUpdate: "model_key = COALESCE(VALUES(model_key), model_key), usage_json = COALESCE(VALUES(usage_json), usage_json), observed_at = VALUES(observed_at)",
        })).run(assignmentId, run.modelKey ?? null, run.usage === undefined ? null : JSON.stringify(run.usage), now);
      }
      if (updated.changes === 0) return;
      if (status !== "accepted") {
        // Observation time belongs to the assignment. Conversation recency must
        // use the Host's activity time, never the time a poll happens to discover it.
        // An unknown finish time must not manufacture new user-visible activity.
        const taskProjection = terminalTaskProjectionUpdate(status, assignmentId, finishedAt);
        await this.database.prepare(taskProjection.sql).run(...taskProjection.params);
        await this.database.prepare(upsertSql({
          dialect: this.database.dialect,
          insert: `INSERT INTO mr_turns(
            assignment_id, tenant_id, owner_user_id, conversation_id, client_message_id,
            runtime_id, execution_location, model_key, user_input, assistant_output, status, error_code, created_at, completed_at
          )
          SELECT a.id, t.tenant_id, t.owner_user_id, t.conversation_id, t.client_message_id,
            a.runtime_id, ?, ?,
            CASE WHEN t.data_policy_json = '{"mode":"strict_local"}' THEN NULL ELSE t.input END,
            CASE WHEN t.data_policy_json = '{"mode":"strict_local"}' THEN NULL ELSE ? END,
            ?, ?, t.created_at, ?
          FROM mr_assignments a JOIN mr_tasks t ON t.id = a.task_id
          WHERE a.id = ? AND t.data_policy_json <> '{"mode":"strict_local"}'`,
          conflictTarget: "assignment_id",
          sqliteAndPostgresUpdate: "assistant_output = excluded.assistant_output, status = excluded.status, error_code = excluded.error_code, model_key = COALESCE(excluded.model_key, mr_turns.model_key), completed_at = excluded.completed_at",
          tidbUpdate: "assistant_output = VALUES(assistant_output), status = VALUES(status), error_code = VALUES(error_code), model_key = COALESCE(VALUES(model_key), model_key), completed_at = VALUES(completed_at)",
        })).run(executionLocation, run.modelKey ?? null, run.output ?? run.partialOutput ?? null, status, run.errorCode ?? null, completedAt, assignmentId);
      }
    });
  }

  async authorizeDispatch(envelope: import("../../shared/contracts.ts").RuntimeDispatchEnvelope): Promise<void> {
    const assignment = await this.authorizeAssignment(envelope.assignmentId, envelope.subject.tenantId, envelope.subject.userId);
    if (!assignment || !assignment.binding || canonicalJson(assignment.binding) !== canonicalJson(envelope.binding)
      || assignment.dispatchKey !== envelope.dispatchKey || assignment.conversationId !== envelope.conversationId) throw new PlatformError("dispatch_binding_denied", 403);
  }

  async authorizeAttachment(assignmentId: string, attachmentId: string): Promise<void> {
    const row = await this.database.prepare("SELECT t.resource_refs_json FROM mr_tasks t JOIN mr_assignments a ON a.task_id = t.id WHERE a.id = ?").get<{ resource_refs_json: string }>(assignmentId);
    if (row && (JSON.parse(row.resource_refs_json) as PortableResourceRef[]).some(ref => ref.attachmentId === attachmentId)) return;
    const pending = await this.database.prepare("SELECT attachment_ids_json FROM mr_human_loop_resource_imports WHERE assignment_id = ? AND expires_at > ?")
      .all<{ attachment_ids_json: string }>(assignmentId, Date.now());
    if (!pending.some(row => (JSON.parse(row.attachment_ids_json) as string[]).includes(attachmentId))) throw new PlatformError("attachment_binding_denied", 403);
  }

  async prepareHumanLoopResourceImport(assignmentId: string, requestId: string, revision: number, attachmentIds: readonly string[]): Promise<void> {
    if (!attachmentIds.length || attachmentIds.length > 20 || new Set(attachmentIds).size !== attachmentIds.length) throw new PlatformError("invalid_planning_resources", 400);
    const insert = "INSERT INTO mr_human_loop_resource_imports(assignment_id, request_id, request_revision, attachment_ids_json, expires_at) VALUES (?, ?, ?, ?, ?)";
    const refs = JSON.stringify(attachmentIds), now = Date.now(), expires = now + Math.max(60_000, attachmentIds.length * 35_000);
    await this.database.transaction(async () => {
      await this.database.prepare(sqlForDialect(this.database.dialect, {
        sqlite: `${insert} ON CONFLICT DO NOTHING`, postgres: `${insert} ON CONFLICT DO NOTHING`,
        tidb: `${insert} ON DUPLICATE KEY UPDATE assignment_id = assignment_id`,
      })).run(assignmentId, requestId, revision, refs, expires);
      await this.database.prepare("UPDATE mr_human_loop_resource_imports SET attachment_ids_json = ?, expires_at = ? WHERE assignment_id = ? AND request_id = ? AND request_revision = ? AND expires_at <= ?")
        .run(refs, expires, assignmentId, requestId, revision, now);
      const current = await this.database.prepare("SELECT attachment_ids_json FROM mr_human_loop_resource_imports WHERE assignment_id = ? AND request_id = ? AND request_revision = ?")
        .get<{ attachment_ids_json: string }>(assignmentId, requestId, revision);
      if (current?.attachment_ids_json !== refs) throw new PlatformError("planning_input_submission_in_flight", 409);
    });
  }

  async finishHumanLoopResourceImport(assignmentId: string, requestId: string, revision: number): Promise<void> {
    await this.database.prepare("DELETE FROM mr_human_loop_resource_imports WHERE assignment_id = ? AND request_id = ? AND request_revision = ?")
      .run(assignmentId, requestId, revision);
  }

  async authorizeConversation(tenantId: string, userId: string, conversationId: string, agentId?: string): Promise<AgentExecutionScope> {
    const row = await this.database.prepare("SELECT scope_json FROM mr_platform_sessions WHERE tenant_id = ? AND owner_user_id = ? AND conversation_id = ?").get<{ scope_json: string }>(tenantId, userId, conversationId);
    const scope: AgentExecutionScope = row ? JSON.parse(row.scope_json) : LEGACY_GENERAL_SCOPE;
    if (agentId && scope.agentId !== agentId) throw new PlatformError("conversation_agent_conflict");
    return this.registry.currentScope(tenantId,userId,scope);
  }

  async bindUploadSession(tenantId: string, userId: string, conversationId: string, agentId: string): Promise<AgentExecutionScope> {
    return await this.database.transaction(() => this.sessionScope({ tenantId, ownerUserId: userId, conversationId, agentId, clientMessageId: "upload", input: "upload" }));
  }

  async authorizeAssignment(id: string, tenantId: string, userId: string): Promise<StoredAssignment | undefined> {
    const assignment = await this.assignment(id);
    if (!assignment || assignment.tenantId !== tenantId || assignment.ownerUserId !== userId) return undefined;
    await this.registry.currentScope(tenantId, userId, assignment.binding
      ? { agentId: assignment.binding.agentId, releaseId: assignment.binding.releaseId, storageDomainId: assignment.binding.storageDomainId }
      : LEGACY_GENERAL_SCOPE);
    return assignment;
  }

  async assignment(id: string): Promise<StoredAssignment | undefined> {
    const row = await this.database.prepare(assignmentSelect("WHERE a.id = ?")).get(id) as AssignmentRow | undefined;
    return row === undefined ? undefined : toStoredAssignment(row);
  }

  /** Keyset batches avoid starving later assignments when a Host stays unreachable. */
  async unsettledAssignments(afterId: string, limit: number): Promise<readonly StoredAssignment[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new RangeError("invalid reconciliation batch size");
    const rows = await this.database.prepare(assignmentSelect(
      "WHERE a.status IN ('accepted', 'unknown') AND a.remote_run_id IS NOT NULL AND a.remote_run_id <> '' AND a.id > ? ORDER BY a.id LIMIT ?",
    )).all(afterId, limit) as AssignmentRow[];
    return rows.map(toStoredAssignment);
  }

  private async reserveForTask(task: TaskRow, now: number, heartbeatTtlMs: number, reservationTtlMs: number): Promise<StoredAssignment> {
    assertCloudTask({ executionTarget: JSON.parse(task.execution_target_json), dataPolicy: JSON.parse(task.data_policy_json) });
    const scoped = await this.database.prepare("SELECT scope_json FROM mr_platform_task_bindings WHERE task_id = ?").get<{ scope_json: string }>(task.id);
    const scope: AgentExecutionScope = scoped ? JSON.parse(scoped.scope_json) : LEGACY_GENERAL_SCOPE;
    const deployments = await this.registry.list<AgentDeployment>("deployment");
    const matching = deployments.filter(d => d.agentId === scope.agentId && d.releaseId === scope.releaseId && d.storageDomainId === scope.storageDomainId);
    const legacy = canonicalJson(scope) === canonicalJson(LEGACY_GENERAL_SCOPE);
    if(legacy && await this.registry.get("active","general-agent")) throw new PlatformError("legacy_session_read_only",409);
    const selectedRuntimeId = task.requested_runtime_id;
    if (selectedRuntimeId !== null) {
      const configured = await this.database.prepare("SELECT id FROM mr_runtime_nodes WHERE id = ?").get(selectedRuntimeId) as { id: string } | undefined;
      if (configured === undefined) throw new TypeError(`Runtime \"${selectedRuntimeId}\" is not registered`);
    }
    const candidates = await this.database.prepare(`
      SELECT n.id, n.endpoint, n.kind, n.device_id, n.tenant_id, n.owner_user_id, n.profile, n.capabilities_json, n.max_concurrent_runs
      FROM mr_runtime_nodes n WHERE n.kind = 'cloud'
    `).all() as Array<{
      id: string; endpoint: string; kind: RuntimeKind; device_id: string | null; tenant_id: string | null; owner_user_id: string | null; profile: RuntimeProfile; capabilities_json: string; max_concurrent_runs: number;
    }>;
    const required = JSON.parse(task.required_capabilities_json) as string[];
    // Keep the database-facing name snake_case. PostgreSQL folds unquoted
    // camelCase aliases to lowercase, while SQLite and TiDB preserve them;
    // reading `runtimeId` here would turn a real affinity into undefined only
    // after switching the shared control plane to PostgreSQL.
    const affinity = await this.database.prepare(`
      SELECT a.runtime_id AS runtime_id, t.data_policy_json AS data_policy_json
      FROM mr_assignments a JOIN mr_tasks t ON t.id = a.task_id
      WHERE t.tenant_id = ? AND t.owner_user_id = ? AND t.conversation_id = ?
        -- A reservation prevents capacity oversubscription while dispatch is
        -- in flight, but it has not started a Run and must not establish the
        -- execution-location/local-Runtime binding. Binding begins only after
        -- the Host accepts the dispatch and supplies a remote Run id.
        AND a.remote_run_id IS NOT NULL
        AND a.remote_run_id <> ''
      ORDER BY a.created_at DESC LIMIT 1
    `).get(task.tenant_id, task.owner_user_id, task.conversation_id) as { runtime_id: string; data_policy_json: string } | undefined;
    const affinityLocation = affinity === undefined ? undefined : executionLocationFromDataPolicy(affinity.data_policy_json);
    const eligibleCandidates = [];
    for (const node of candidates) {
      const administrative = await this.registry.get<{ status: string }>("runtime-state", node.id);
      if (administrative && administrative.status !== "ready") continue;
      const heartbeat = this.runtimeHeartbeats.get(node.id);
      if (heartbeat === undefined || heartbeat.status !== "ready" || heartbeat.observedAt < now - heartbeatTtlMs) continue;
      const target = matching.find(d=>d.runtimeId===node.id);
      if (target) {
        if (!await this.registry.deploymentEnabled(target)) continue;
        const instance=heartbeat.instances?.find(item=>bindingKey(item.binding)===bindingKey(target));
        if (!instance || instance.status!=="ready" || !required.every(cap=>target.capabilities.includes(cap) && instance.capabilities?.includes(cap))) continue;
        if (instance.maxConcurrentRuns && instance.activeRunCount+await this.pendingAdmissionCount(heartbeat,target)>=instance.maxConcurrentRuns) continue;
      }
      eligibleCandidates.push({
        ...node,
        active_run_count: heartbeat.activeRunCount,
        queued_run_count: heartbeat.queuedRunCount,
        max_concurrent_runs: Math.min(heartbeat.maxConcurrentRuns ?? node.max_concurrent_runs, node.max_concurrent_runs),
        pending_admissions: await this.pendingAdmissionCount(heartbeat),
      });
    }
    if (affinity !== undefined && affinityLocation !== "cloud") {
      throw new ConversationRuntimeBindingError(affinity.runtime_id, "conflict");
    }
    const eligible = eligibleCandidates
      .filter(node => (!scoped || legacy || !affinity || !matching.some(d=>d.runtimeId===affinity.runtime_id) || node.id === affinity.runtime_id)
        && (matching.some(d => d.runtimeId === node.id) || (legacy && !deployments.some(d => d.runtimeId === node.id)))
        && (selectedRuntimeId === null || node.id === selectedRuntimeId)
        && (task.requested_profile === null || node.profile === task.requested_profile)
        && required.every(capability => (JSON.parse(node.capabilities_json) as string[]).includes(capability)))
      .filter((node) => node.active_run_count + Number(node.pending_admissions) < node.max_concurrent_runs)
      .sort((left, right) => score(left) - score(right) || left.id.localeCompare(right.id));
    const selected = eligible[0];
    if (selected === undefined && affinity !== undefined && affinityLocation !== "cloud") {
      throw new ConversationRuntimeBindingError(affinity.runtime_id, "unavailable");
    }
    if (selected === undefined && selectedRuntimeId !== null) {
      throw new RuntimeCapacityError(`Runtime \"${selectedRuntimeId}\" is not ready or has no reservable capacity slot`);
    }
    if (selected === undefined) throw new RuntimeCapacityError("No healthy Runtime has a reservable capacity slot");
    const id = `assignment_${randomUUID()}`;
    const dispatchKey = `dispatch_${randomUUID()}`;
    const expires = now + reservationTtlMs;
    await this.database.prepare(`
      INSERT INTO mr_assignments(id, task_id, runtime_id, dispatch_key, status, reservation_expires_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'reserved', ?, ?, ?)
    `).run(id, task.id, selected.id, dispatchKey, expires, now, now);
    const deployment = matching.find(d => d.runtimeId === selected.id);
    const binding: AgentExecutionBinding = { ...scope, runtimeId: selected.id, protocolVersion: 2 };
    if (scoped && deployment) await this.database.prepare("INSERT INTO mr_platform_assignment_bindings(assignment_id,binding_json,endpoint) VALUES (?,?,?)").run(id, canonicalJson({ ...binding, controlAssignmentId: id, controlDispatchKey: dispatchKey }), deployment.endpoint);
    const row = await this.database.prepare(assignmentSelect("WHERE a.id = ?")).get(id) as AssignmentRow;
    return toStoredAssignment(row);
  }

  private async sessionScope(task: SubmitConversationTask): Promise<AgentExecutionScope> {
    const row = await this.database.prepare("SELECT scope_json FROM mr_platform_sessions WHERE tenant_id = ? AND owner_user_id = ? AND conversation_id = ?").get<{ scope_json: string }>(task.tenantId, task.ownerUserId, task.conversationId);
    let scope: AgentExecutionScope;
    if (row) {
      scope = JSON.parse(row.scope_json);
      if (scope.agentId !== (task.agentId ?? "general-agent")) throw new PlatformError("conversation_agent_conflict");
      const current = await this.registry.currentScope(task.tenantId,task.ownerUserId,scope);
      if (current.releaseId!==scope.releaseId) {
        await this.database.prepare("UPDATE mr_platform_sessions SET scope_json=? WHERE tenant_id=? AND owner_user_id=? AND conversation_id=?")
          .run(canonicalJson(current),task.tenantId,task.ownerUserId,task.conversationId);
        scope=current;
      }
    } else {
      // Existing general history cannot be claimed by a business Agent.
      const old = await this.database.prepare("SELECT id FROM mr_tasks WHERE tenant_id = ? AND owner_user_id = ? AND conversation_id = ? LIMIT 1").get(task.tenantId, task.ownerUserId, task.conversationId);
      if (old && task.agentId && task.agentId !== "general-agent") throw new PlatformError("conversation_agent_conflict");
      scope = await this.registry.resolve(task.tenantId, task.ownerUserId, task.agentId ?? "general-agent");
      await this.database.prepare("INSERT INTO mr_platform_sessions(tenant_id,owner_user_id,conversation_id,scope_json) VALUES (?,?,?,?)").run(task.tenantId, task.ownerUserId, task.conversationId, canonicalJson(scope));
    }
    if (task.clientMessageId !== "upload" && scope.releaseId !== LEGACY_GENERAL_SCOPE.releaseId) {
      const release = await this.registry.release(scope.agentId, scope.releaseId);
      const head = await this.registry.get<{ revision: number }>("model-catalog-head", "current");
      const catalog = head ? await this.registry.get<{ configuration: { models: Record<string, unknown> } }>("model-catalog-revision", String(head.revision)) : undefined;
      const allowed = catalog ? Object.keys(catalog.configuration.models) : release.modelKeys;
      // The default pool without a central catalog verifies the live model on its bound Host.
      const hostCatalog=!catalog && !allowed.length && release.module.specifier==="builtin:general-agent";
      if (!task.requestedModelKey || !hostCatalog && !allowed.includes(task.requestedModelKey)) throw new PlatformError("model_not_authorized", 403);
    }
    return scope;
  }

  private async pendingAdmissionCount(heartbeat:RuntimeHeartbeat, binding?:AgentExecutionBinding): Promise<number> {
    const active=new Set(heartbeat.activeAssignmentIds);
    const rows=await this.database.prepare(`
      SELECT a.id,b.binding_json FROM mr_assignments a LEFT JOIN mr_platform_assignment_bindings b ON a.id=b.assignment_id
      WHERE a.runtime_id=? AND (a.status IN ('unknown','reserved') OR (a.status='accepted' AND a.updated_at>?))
    `).all<{id:string;binding_json:string|null}>(heartbeat.runtimeId,heartbeat.observedAt);
    return rows.filter(row=>!active.has(row.id) && (!binding ||
      row.binding_json && bindingKey(JSON.parse(row.binding_json))===bindingKey(binding))).length;
  }

  private async acquireDispatchLock(task: TaskRow, assignment: StoredAssignment, expiresAt: number): Promise<void> {
    const statement = this.database.dialect === "tidb"
      ? `INSERT IGNORE INTO mr_conversation_dispatch_locks(tenant_id, owner_user_id, conversation_id, assignment_id, expires_at) VALUES (?, ?, ?, ?, ?)`
      : `INSERT INTO mr_conversation_dispatch_locks(tenant_id, owner_user_id, conversation_id, assignment_id, expires_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(tenant_id, owner_user_id, conversation_id) DO NOTHING`;
    const result = await this.database.prepare(statement).run(
      task.tenant_id, task.owner_user_id, task.conversation_id, assignment.id, expiresAt,
    );
    if (result.changes > 0) return;
    const owner = await this.database.prepare(`
      SELECT assignment_id FROM mr_conversation_dispatch_locks
      WHERE tenant_id = ? AND owner_user_id = ? AND conversation_id = ?
    `).get(task.tenant_id, task.owner_user_id, task.conversation_id) as { assignment_id: string } | undefined;
    if (owner?.assignment_id !== assignment.id) throw new ConversationDispatchInProgressError();
  }

  private async expireReservations(now: number): Promise<void> {
    await this.database.prepare(`UPDATE mr_assignments SET status = 'expired', updated_at = ? WHERE status = 'reserved' AND reservation_expires_at < ? AND NOT EXISTS (SELECT 1 FROM mr_platform_assignment_bindings b WHERE b.assignment_id = mr_assignments.id)`)
      .run(now, now);
    await this.database.prepare(`UPDATE mr_tasks SET status = 'queued', updated_at = ? WHERE status = 'dispatching' AND id IN (SELECT task_id FROM mr_assignments WHERE status = 'expired')`)
      .run(now);
    await this.database.prepare("DELETE FROM mr_conversation_dispatch_locks WHERE expires_at < ? AND NOT EXISTS (SELECT 1 FROM mr_platform_assignment_bindings b WHERE b.assignment_id = mr_conversation_dispatch_locks.assignment_id)").run(now);
  }

  private async findTask(task: SubmitConversationTask): Promise<TaskRow | undefined> {
    return await this.database.prepare(`
      SELECT id, tenant_id, owner_user_id, conversation_id, client_message_id, input, requested_runtime_id, requested_profile, execution_target_json, data_policy_json, required_capabilities_json, requested_model_key, allow_dangerous_tools, resource_refs_json, message_attachments_json, local_directory_scope_ids_json, status
      FROM mr_tasks WHERE tenant_id = ? AND owner_user_id = ? AND conversation_id = ? AND client_message_id = ?
    `).get(task.tenantId, task.ownerUserId, task.conversationId, task.clientMessageId) as TaskRow | undefined;
  }

  private async latestAssignment(taskId: string): Promise<AssignmentRow | undefined> {
    return await this.database.prepare(assignmentSelect("WHERE a.task_id = ? ORDER BY a.created_at DESC LIMIT 1")).get(taskId) as AssignmentRow | undefined;
  }
}

/**
 * A PostgreSQL parameter used only in `? IS NULL` has no inferred type.  Keep
 * the unknown-finish branch free of timestamp parameters rather than asking a
 * database driver to manufacture a timestamp from NULL.
 */
export function terminalTaskProjectionUpdate(
  status: Exclude<AssignmentStatus, "reserved" | "accepted" | "unknown" | "expired">,
  assignmentId: string,
  finishedAt: number | null,
): { readonly sql: string; readonly params: readonly SqlValue[] } {
  const latestAssignment = `
    id = (SELECT task_id FROM mr_assignments WHERE id = ?)
      AND ? = (SELECT latest.id FROM mr_assignments latest WHERE latest.task_id = mr_tasks.id ORDER BY latest.created_at DESC, latest.id DESC LIMIT 1)
  `;
  if (finishedAt === null) {
    return {
      sql: `UPDATE mr_tasks SET status = ? WHERE ${latestAssignment}`,
      params: [status, assignmentId, assignmentId],
    };
  }
  return {
    sql: `UPDATE mr_tasks SET status = ?, updated_at = CASE WHEN ? < created_at THEN created_at ELSE ? END WHERE ${latestAssignment}`,
    params: [status, finishedAt, finishedAt, assignmentId, assignmentId],
  };
}

/** Resolve the terminal instant before SQL binding so PostgreSQL sees one typed value. */
export function terminalTurnCompletedAt(finishedAt: number | null, observedAt: number): number {
  return finishedAt ?? observedAt;
}

export async function installControlPlaneSchema(database: SqlConnection): Promise<void> {
  await new ControlPlaneStore(database).installSchema();
}

export class ConversationDeleteConflictError extends Error {
  readonly statusCode = 409;

  constructor() { super("conversation_active_runs_prevent_delete"); }
}

function assignmentSelect(where: string): string {
  return `
    SELECT a.id, a.runtime_id, n.endpoint, a.dispatch_key, a.remote_run_id, a.status, a.reservation_expires_at, a.error_code, a.error_message,
      t.tenant_id, t.owner_user_id, t.conversation_id, binding.binding_json, binding.endpoint AS bound_endpoint
    FROM mr_assignments a JOIN mr_runtime_nodes n ON n.id = a.runtime_id JOIN mr_tasks t ON t.id = a.task_id
    LEFT JOIN mr_platform_assignment_bindings binding ON binding.assignment_id = a.id
    ${where}
  `;
}

function toStoredAssignment(row: AssignmentRow): StoredAssignment {
  if (row.remote_run_id === null && row.status !== "reserved" && row.status !== "failed" && row.status !== "expired") {
    throw new TypeError("non-admitted assignment has an invalid status");
  }
  return {
    id: row.id,
    runtimeId: row.runtime_id,
    dispatchKey: row.dispatch_key,
    remoteRunId: row.remote_run_id ?? "",
    tenantId: row.tenant_id,
    conversationId: row.conversation_id,
    ownerUserId: row.owner_user_id,
    status: row.status,
    runtimeEndpoint: row.bound_endpoint ?? row.endpoint,
    ...(row.binding_json ? (() => {
      const b = JSON.parse(row.binding_json);
      return { binding: { agentId: b.agentId, releaseId: b.releaseId, storageDomainId: b.storageDomainId, runtimeId: b.runtimeId, protocolVersion: b.protocolVersion } as AgentExecutionBinding,
        controlAssignmentId: b.controlAssignmentId ?? row.id, controlDispatchKey: b.controlDispatchKey ?? row.dispatch_key };
    })() : {}),
    ...(row.reservation_expires_at === null ? {} : { reservationExpiresAt: row.reservation_expires_at }),
    ...(row.error_code === null ? {} : { errorCode: row.error_code }),
    ...(row.error_message === null ? {} : { errorMessage: row.error_message }),
  };
}

function isSafeDispatchFailure(value: DispatchFailure): boolean {
  return typeof value.code === "string" && value.code.length > 0 && value.code.length <= 128
    && typeof value.message === "string" && value.message.trim().length > 0 && value.message.length <= 1_024;
}

function score(node: { active_run_count: number; queued_run_count: number; pending_admissions: number; max_concurrent_runs: number }): number {
  return (node.active_run_count + Number(node.pending_admissions) + node.queued_run_count * 0.5) / node.max_concurrent_runs;
}

/** Task policies are immutable after admission, so they are safe provenance. */
function executionLocationFromDataPolicy(value: string): ExecutionLocation {
  try {
    const policy = JSON.parse(value) as { mode?: unknown };
    if (policy.mode === "local" || policy.mode === "strict_local" || policy.mode === "cloud") return policy.mode;
  } catch {
    // A malformed legacy policy must not be presented as local execution.
  }
  return "cloud";
}

function browserAttachments(value: string, fallbackResourceRefs: string): StoredConversationTurn["attachments"] {
  const snapshots = parseAttachmentSnapshots(value);
  return snapshots.length > 0 ? snapshots : browserAttachmentsFromResourceRefsJson(fallbackResourceRefs);
}

function browserAttachmentsFromResourceRefsJson(value: string): StoredConversationTurn["attachments"] {
  try {
    const refs = JSON.parse(value) as unknown;
    return browserAttachmentsFromResourceRefs(Array.isArray(refs) ? refs as readonly PortableResourceRef[] : []);
  } catch {
    return [];
  }
}

function browserAttachmentsFromResourceRefs(refs: readonly PortableResourceRef[]): StoredConversationTurn["attachments"] {
  return refs.flatMap((ref) => {
    if (ref === null || typeof ref !== "object") return [];
    const item = ref as Partial<PortableResourceRef>;
    if (typeof item.attachmentId !== "string" || typeof item.originalName !== "string") return [];
    return [{
      id: item.attachmentId,
      originalName: item.originalName,
      mediaType: typeof item.mediaType === "string" ? item.mediaType : "application/octet-stream",
      byteSize: typeof item.byteSize === "number" ? item.byteSize : 0,
    }];
  });
}

function parseAttachmentSnapshots(value: string): StoredConversationTurn["attachments"] {
  try {
    const snapshots = JSON.parse(value) as unknown;
    if (!Array.isArray(snapshots)) return [];
    return snapshots.flatMap((snapshot) => {
      if (snapshot === null || typeof snapshot !== "object") return [];
      const item = snapshot as Partial<ConversationAttachmentSnapshot>;
      if (typeof item.id !== "string" || typeof item.originalName !== "string") return [];
      return [{
        id: item.id,
        originalName: item.originalName,
        mediaType: typeof item.mediaType === "string" ? item.mediaType : "application/octet-stream",
        byteSize: typeof item.byteSize === "number" && Number.isSafeInteger(item.byteSize) && item.byteSize >= 0 ? item.byteSize : 0,
      }];
    });
  } catch {
    return [];
  }
}

function requestHash(task: SubmitConversationTask): string {
  return createHash("sha256").update(canonicalJson({ agentId: task.agentId ?? "general-agent", input: task.input,
    executionTarget: task.executionTarget ?? { kind: "cloud_pool", ...(task.requestedProfile ? { profile: task.requestedProfile } : {}) }, dataPolicy: task.dataPolicy ?? { mode: "cloud" },
    requestedRuntimeId: task.requestedRuntimeId ?? null, requestedProfile: task.requestedProfile ?? null,
    requiredCapabilities: [...(task.requiredCapabilities ?? [])].sort(), requestedModelKey: task.requestedModelKey ?? null,
    allowDangerousTools: task.allowDangerousTools !== false, resourceRefs: task.resourceRefs ?? [] })).digest("hex");
}
function taskFromRow(row: TaskRow): SubmitConversationTask {
  return { tenantId: row.tenant_id, ownerUserId: row.owner_user_id, conversationId: row.conversation_id, clientMessageId: row.client_message_id,
    input: row.input, requestedRuntimeId: row.requested_runtime_id ?? undefined, requestedProfile: row.requested_profile as RuntimeProfile | undefined,
    executionTarget: JSON.parse(row.execution_target_json), dataPolicy: JSON.parse(row.data_policy_json), requiredCapabilities: JSON.parse(row.required_capabilities_json),
    requestedModelKey: row.requested_model_key ?? undefined, allowDangerousTools: row.allow_dangerous_tools !== 0, resourceRefs: JSON.parse(row.resource_refs_json) };
}
