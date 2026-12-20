import { removeActionPolicyColumns } from "./action-record-schema.ts";
import { installHistorySearchSchema } from "./history-search-schema.ts";
import type { SqlConnection, SqlDialect, SqlStatement } from "./connection.ts";
import { SqliteConnection } from "./sqlite-connection.ts";
import { installAssessmentProfileSchema } from "./assessment-profile-schema.ts";
import { TIDB_KERNEL_SCHEMA_SQL } from "./tidb-schema-definitions.ts";
import { installRunRoundSchema } from "./run-round-schema.ts";
import { installIntentBudgetSchema, installPlanningBudgetSchema } from "./planning-budget-schema.ts";
import { installPlanningRecoverySchema } from "./planning-recovery-schema.ts";
import { installRoundResultSchema } from "./round-result-schema.ts";
import { installMultiPlanSchema } from "./multi-plan-schema.ts";
import { installRunInputSchema } from "./run-input-schema.ts";
import { installRoundScopeSchema } from "./round-scope-schema.ts";

/**
 * Schema owner and connection facade. Wraps any `SqlConnection`; the default
 * constructor keeps using the built-in SQLite adapter, embedded hosts and the
 * PostgreSQL deployment pass an injected connection via {@link AppDatabase.open}.
 *
 * The DDL below is written in the portable subset spoken by both SQLite and
 * PostgreSQL (TEXT/INTEGER columns, CHECK constraints, UNIQUE, FK actions).
 * Legacy-SQLite migration steps (PRAGMA introspection, table rebuilds) run
 * only on the sqlite dialect; fresh non-sqlite databases always start from
 * the canonical schema above.
 */
export class AppDatabase implements SqlConnection {
  readonly dialect: SqlDialect;
  readonly supportsRunEventTransactions = true;
  runEventStore?: import("./run-event-store.ts").RunEventStore;

  private readonly connection: SqlConnection;
  private readonly migrated: Promise<void>;

  constructor(filename: string);
  constructor(options: { connection: SqlConnection; schema?: "kernel" | "none" });
  constructor(filenameOrOptions: string | { connection: SqlConnection; schema?: "kernel" | "none" }) {
    if (typeof filenameOrOptions === "string") {
      this.connection = new SqliteConnection(filenameOrOptions);
    } else {
      this.connection = filenameOrOptions.connection;
    }
    this.dialect = this.connection.dialect;
    if (typeof filenameOrOptions === "string") {
      // The built-in SQLite adapter executes synchronously, so migration can
      // complete before the constructor returns and callers never observe an
      // uninitialized database.
      this.migrated = this.migrate();
      void this.migrated;
    } else {
      // A Router database owns only Router/control-plane state.  Do not leak
      // the Runtime kernel schema into it merely because both use AppDatabase
      // as a connection facade.
      this.migrated = filenameOrOptions.schema === "none" ? Promise.resolve() : this.migrate();
    }
  }

  /** Async construction path for injected connections (e.g. PostgreSQL). */
  static async open(options: { connection: SqlConnection; schema?: "kernel" | "none" }): Promise<AppDatabase> {
    const database = new AppDatabase(options);
    await database.migrated;
    return database;
  }

  /** Resolves once schema creation/migration finished. */
  ready(): Promise<void> {
    return this.migrated;
  }

  diagnosticEnvironment(): Readonly<Record<string, unknown>> {
    return this.connection.diagnosticEnvironment?.() ?? {};
  }

  /**
   * Installs the AgentLoop kernel schema for an externally orchestrated
   * migration. Multi Runtime calls this only from its versioned migration
   * ledger; direct embedded SQLite users retain constructor-time migration.
   */
  async installKernelSchema(): Promise<void> {
    await this.migrated;
    await this.migrate();
  }

  /** Versioned Runtime migrations use this without rerunning unrelated kernel DDL. */
  async installAssessmentProfileSchema(): Promise<void> {
    await this.migrated;
    await installAssessmentProfileSchema(this.connection);
  }

  async installActionRecordSchema(): Promise<void> {
    await this.migrated;
    await removeActionPolicyColumns(this.connection);
  }

  async installRunRoundSchema(): Promise<void> {
    await this.migrated;
    await installRunRoundSchema(this.connection);
  }

  async installPlanningBudgetSchema(): Promise<void> {
    await this.migrated;
    await installPlanningBudgetSchema(this.connection);
  }

  async installHistorySearchSchema(): Promise<void> {
    await this.migrated;
    await installHistorySearchSchema(this.connection);
  }

  async installIntentBudgetSchema(): Promise<void> {
    await this.migrated;
    await installIntentBudgetSchema(this.connection);
  }

  async installPlanningRecoverySchema(): Promise<void> {
    await this.migrated;
    await installPlanningRecoverySchema(this.connection);
  }

  async installRoundResultSchema(): Promise<void> {
    await this.migrated;
    await installRoundResultSchema(this.connection);
  }

  async installMultiPlanSchema(): Promise<void> {
    await this.migrated;
    await installMultiPlanSchema(this.connection);
  }

  async installRoundScopeSchema(): Promise<void> {
    await this.migrated;
    await installRoundScopeSchema(this.connection);
  }

  async installRunInputSchema(): Promise<void> {
    await this.migrated;
    await installRunInputSchema(this.connection);
    await this.connection.exec(`
      CREATE TABLE IF NOT EXISTS local_run_admissions (
        owner_user_id VARCHAR(191) NOT NULL, request_id VARCHAR(256) NOT NULL, fingerprint VARCHAR(64) NOT NULL,
        reservation_id VARCHAR(191) NOT NULL, run_id VARCHAR(191) UNIQUE, created_at BIGINT NOT NULL,
        run_deleted INTEGER NOT NULL DEFAULT 0 CHECK(run_deleted IN (0, 1)), PRIMARY KEY(owner_user_id, request_id)
      );
      CREATE TABLE IF NOT EXISTS local_runtime_dispatches (
        dispatch_key VARCHAR(191) PRIMARY KEY, assignment_id VARCHAR(191) NOT NULL, owner_user_id VARCHAR(191) NOT NULL,
        remote_run_id VARCHAR(191) NOT NULL, created_at BIGINT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runtime_deletions (
        run_id VARCHAR(191) PRIMARY KEY, last_seq BIGINT NOT NULL, deleted_at BIGINT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runtime_requests (
        scope VARCHAR(191) NOT NULL, request_id VARCHAR(191) NOT NULL,
        fingerprint VARCHAR(64) NOT NULL, run_id VARCHAR(191) NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        PRIMARY KEY(scope, request_id), UNIQUE(scope, run_id)
      );
      CREATE TABLE IF NOT EXISTS runtime_dispatches (
        dispatch_key VARCHAR(191) PRIMARY KEY, assignment_id VARCHAR(191) NOT NULL,
        owner_user_id VARCHAR(191) NOT NULL, remote_run_id VARCHAR(191) UNIQUE,
        state VARCHAR(32) NOT NULL, lease_expires_at BIGINT, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runtime_executors (
        remote_run_id VARCHAR(191) PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
        runtime_id VARCHAR(191) NOT NULL, dispatch_key VARCHAR(191) NOT NULL UNIQUE,
        owner_user_id VARCHAR(191) NOT NULL, accepted_at BIGINT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runtime_observations (
        scope VARCHAR(191) NOT NULL, id VARCHAR(191) NOT NULL, category VARCHAR(191) NOT NULL,
        created_at BIGINT NOT NULL, payload_json ${this.dialect === "tidb" ? "LONGTEXT" : "TEXT"} NOT NULL,
        PRIMARY KEY(scope, id)
      );
    `);
  }

  exec(sql: string): Promise<void> {
    return this.migrated.then(() => this.connection.exec(sql));
  }

  prepare(sql: string): SqlStatement {
    // `migrate()` is promise-based even for the synchronous SQLite adapter.
    // Constructing the engine statement here races that migration: SQLite
    // validates referenced tables during prepare(), so callers that create a
    // database and immediately prepare a statement can observe `no such
    // table` before the schema has been installed. Defer statement creation
    // until the same readiness barrier used by run/get/all.
    let statement: SqlStatement | undefined;
    const readyStatement = async (): Promise<SqlStatement> => {
      await this.migrated;
      return statement ??= this.connection.prepare(sql);
    };
    return {
      run: async (...params) => {
        return await (await readyStatement()).run(...params);
      },
      get: async (...params) => {
        return await (await readyStatement()).get(...params);
      },
      all: async (...params) => {
        return await (await readyStatement()).all(...params);
      },
    };
  }

  transaction<T>(operation: () => T | Promise<T>): Promise<T> {
    return this.migrated.then(() => this.runEventStore
      ? this.runEventStore.transaction(operation, callback => this.connection.transaction(callback))
      : this.connection.transaction(operation));
  }

  async close(): Promise<void> {
    await this.migrated;
    await this.connection.close();
  }

  private async dropUnsupportedTiDbCompositeForeignKeys(): Promise<void> {
    if (this.dialect !== "tidb") return;
    type ForeignKeyColumn = {
      table_name: string; constraint_name: string; column_name: string;
      referenced_table_name: string; referenced_column_name: string; ordinal_position: number;
    };
    const expected: Record<string, { referencedTable: string; pairs: readonly (readonly [string, string])[] }> = {
      plan_step_retirements: { referencedTable: "plan_steps", pairs: [["plan_id", "plan_id"], ["step_id", "step_id"]] },
      skill_compliance_assessments: { referencedTable: "plan_steps", pairs: [["plan_id", "plan_id"], ["step_id", "step_id"]] },
      run_round_results: { referencedTable: "run_rounds", pairs: [["run_id", "run_id"], ["round_number", "round_number"]] },
    };
    const rows = await this.connection.prepare(`
      SELECT table_name, constraint_name, column_name, referenced_table_name, referenced_column_name, ordinal_position
      FROM information_schema.key_column_usage
      WHERE table_schema = DATABASE() AND referenced_table_name IS NOT NULL
      ORDER BY table_name, constraint_name, ordinal_position
    `).all<ForeignKeyColumn>();
    const groups = new Map<string, ForeignKeyColumn[]>();
    for (const row of rows) {
      if (!(row.table_name in expected)) continue;
      const key = `${row.table_name}\0${row.constraint_name}`;
      groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    for (const group of groups.values()) {
      const table = group[0].table_name;
      const definition = expected[table];
      const pairs = [...group].sort((a, b) => a.ordinal_position - b.ordinal_position)
        .map(row => [row.column_name, row.referenced_column_name] as const);
      if (group[0].referenced_table_name !== definition.referencedTable
        || pairs.length !== definition.pairs.length
        || pairs.some((pair, index) => pair[0] !== definition.pairs[index][0] || pair[1] !== definition.pairs[index][1])) continue;
      const constraint = group[0].constraint_name;
      if (!/^[A-Za-z0-9_]+$/.test(constraint)) continue;
      await this.connection.exec(`ALTER TABLE \`${table}\` DROP FOREIGN KEY \`${constraint}\``);
    }
  }

  private async migrate(): Promise<void> {
    const canonicalSchema = `
      CREATE TABLE IF NOT EXISTS skills (
        id TEXT PRIMARY KEY,
        owner_user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        instructions TEXT NOT NULL,
        source_kind TEXT NOT NULL DEFAULT 'inline' CHECK(source_kind IN ('inline', 'package')),
        source_url TEXT,
        source_revision TEXT,
        package_root TEXT,
        entrypoint_path TEXT,
        package_hash TEXT,
        package_file_count INTEGER,
        package_total_bytes INTEGER,
        content_hash TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(owner_user_id, name)
      );
      CREATE INDEX IF NOT EXISTS skills_owner_idx ON skills(owner_user_id);

      CREATE TABLE IF NOT EXISTS discovered_skills (
        name TEXT PRIMARY KEY,
        description TEXT NOT NULL,
        source_directory TEXT NOT NULL,
        package_hash TEXT NOT NULL,
        file_count INTEGER NOT NULL,
        total_bytes INTEGER NOT NULL,
        agent_loop_json TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        synced_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        owner_user_id TEXT NOT NULL,
        title TEXT NOT NULL,
        visible_directories_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS conversations_owner_idx
        ON conversations(owner_user_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        owner_user_id TEXT NOT NULL,
        conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
        parent_run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
        depth INTEGER NOT NULL,
        allow_dangerous_tools INTEGER NOT NULL DEFAULT 0,
        model_key TEXT,
        status TEXT NOT NULL CHECK(status IN ('running', 'completed', 'failed', 'cancelled')),
        input TEXT NOT NULL,
        output TEXT,
        error_code TEXT,
        created_at INTEGER NOT NULL,
        finished_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS runs_owner_idx ON runs(owner_user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS runs_parent_idx ON runs(parent_run_id);

      CREATE TABLE IF NOT EXISTS canonical_run_states (
        run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
        state_id TEXT NOT NULL UNIQUE,
        intent_id TEXT NOT NULL UNIQUE,
        revision INTEGER NOT NULL,
        state_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS canonical_run_state_revisions (
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL,
        state_json TEXT NOT NULL,
        reason TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(run_id, revision)
      );

      CREATE TABLE IF NOT EXISTS plans (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        goal TEXT NOT NULL,
        selected_skill_ids_json TEXT NOT NULL,
        canonical_state_ref_json TEXT,
        input_bindings_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL CHECK(status IN ('admitted', 'running', 'completed', 'failed')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS plan_steps (
        plan_id TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
        step_id TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'leaf' CHECK(kind IN ('leaf', 'milestone')),
        parent_step_id TEXT,
        position INTEGER NOT NULL,
        objective TEXT NOT NULL,
        dependencies_json TEXT NOT NULL,
        role TEXT,
        refinement_state TEXT NOT NULL DEFAULT 'not_refinable'
          CHECK(refinement_state IN ('not_refinable', 'pending_facts', 'ready_to_refine', 'refining', 'refined')),
        required_facts_json TEXT NOT NULL DEFAULT '[]',
        skill_ids_json TEXT NOT NULL,
        required_capabilities_json TEXT NOT NULL DEFAULT '[]',
        recommended_tool_names_json TEXT NOT NULL,
        execution_binding_json TEXT,
        evidence_contract_json TEXT,
        success_criteria_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending', 'running', 'completed', 'failed')),
        output TEXT,
        evidence_json TEXT,
        error TEXT,
        repair_boundary_json TEXT,
        started_at INTEGER,
        finished_at INTEGER,
        PRIMARY KEY(plan_id, step_id),
        UNIQUE(plan_id, position)
      );
      CREATE INDEX IF NOT EXISTS plan_steps_status_idx ON plan_steps(plan_id, status, position);

      CREATE TABLE IF NOT EXISTS run_events (
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(run_id, seq)
      );

      CREATE TABLE IF NOT EXISTS run_event_sequences (
        run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
        next_seq INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS runtime_actions (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        plan_id TEXT REFERENCES plans(id) ON DELETE SET NULL,
        step_id TEXT,
        kind TEXT NOT NULL CHECK(kind IN ('planning', 'model_turn', 'tool_call', 'assessment', 'compaction', 'recovery_review')),
        state TEXT NOT NULL CHECK(state IN ('dispatched', 'succeeded', 'failed', 'recovery_required')),
        attempt INTEGER NOT NULL,
        max_attempts INTEGER NOT NULL,
        deadline_at INTEGER,
        lease_until INTEGER,
        fence INTEGER NOT NULL,
        revision INTEGER NOT NULL,
        metadata_json TEXT NOT NULL,
        result_ref TEXT,
        error_code TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        closed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS runtime_actions_run_idx ON runtime_actions(run_id, created_at);
      CREATE INDEX IF NOT EXISTS runtime_actions_recovery_idx ON runtime_actions(state, lease_until, deadline_at);

      CREATE TABLE IF NOT EXISTS human_loop_requests (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        plan_id TEXT REFERENCES plans(id) ON DELETE SET NULL,
        step_id TEXT,
        action_id TEXT REFERENCES runtime_actions(id) ON DELETE SET NULL,
        origin TEXT NOT NULL CHECK(origin IN ('skill', 'tool', 'planner', 'assessor', 'recovery')),
        kind TEXT NOT NULL CHECK(kind IN ('selection', 'input', 'confirmation', 'approval')),
        title TEXT NOT NULL,
        prompt TEXT NOT NULL,
        rationale TEXT NOT NULL,
        evidence_refs_json TEXT NOT NULL,
        response_schema_json TEXT NOT NULL,
        resume_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('open', 'answered', 'superseded', 'cancelled', 'expired')),
        revision INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS human_loop_requests_run_idx ON human_loop_requests(run_id, status, created_at);
      CREATE TABLE IF NOT EXISTS human_loop_responses (
        id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL UNIQUE REFERENCES human_loop_requests(id) ON DELETE CASCADE,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        request_revision INTEGER NOT NULL,
        response_json TEXT NOT NULL,
        actor_user_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS human_loop_responses_run_idx ON human_loop_responses(run_id, created_at);

      CREATE TABLE IF NOT EXISTS run_recovery_states (
        run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
        state TEXT NOT NULL CHECK(state IN ('waiting_recovery', 'waiting_user', 'ready_to_resume')),
        action_id TEXT NOT NULL REFERENCES runtime_actions(id) ON DELETE RESTRICT,
        question TEXT,
        resume_token TEXT,
        resume_lease_until INTEGER,
        resume_fence INTEGER,
        planning_token TEXT,
        planning_lease_until INTEGER,
        planning_fence INTEGER,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS run_recovery_states_action_idx ON run_recovery_states(action_id);

      CREATE TABLE IF NOT EXISTS run_checkpoints (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL UNIQUE REFERENCES runs(id) ON DELETE CASCADE,
        plan_id TEXT REFERENCES plans(id) ON DELETE SET NULL,
        action_id TEXT REFERENCES runtime_actions(id) ON DELETE SET NULL,
        reason TEXT NOT NULL CHECK(reason IN ('execution_authority_lost')),
        snapshot_json TEXT NOT NULL,
        child_run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
        created_at INTEGER NOT NULL,
        consumed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS run_checkpoints_child_idx ON run_checkpoints(child_run_id);

      CREATE TABLE IF NOT EXISTS recovery_decisions (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        action_id TEXT NOT NULL REFERENCES runtime_actions(id) ON DELETE CASCADE,
        expected_action_revision INTEGER NOT NULL,
        decision TEXT NOT NULL CHECK(decision IN ('resume_step', 'revise_plan', 'ask_user', 'fail')),
        rationale TEXT NOT NULL,
        evidence_refs_json TEXT NOT NULL,
        plan_revision_json TEXT,
        question TEXT,
        response_schema_json TEXT,
        state TEXT NOT NULL CHECK(state IN ('submitted', 'admitted', 'rejected')),
        rejection_code TEXT,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS recovery_decisions_run_idx ON recovery_decisions(run_id, created_at);
      CREATE INDEX IF NOT EXISTS recovery_decisions_action_idx ON recovery_decisions(action_id, created_at);

      CREATE TABLE IF NOT EXISTS recovery_user_responses (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        action_id TEXT NOT NULL REFERENCES runtime_actions(id) ON DELETE CASCADE,
        response TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS recovery_user_responses_run_idx
        ON recovery_user_responses(run_id, created_at);

      CREATE TABLE IF NOT EXISTS plan_revision_snapshots (
        plan_id TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        proposal_json TEXT NOT NULL,
        reason TEXT NOT NULL,
        action_id TEXT REFERENCES runtime_actions(id) ON DELETE SET NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(plan_id, version)
      );

      CREATE TABLE IF NOT EXISTS plan_step_retirements (
        plan_id TEXT NOT NULL,
        step_id TEXT NOT NULL,
        action_id TEXT REFERENCES runtime_actions(id) ON DELETE SET NULL,
        reason TEXT NOT NULL,
        retired_at INTEGER NOT NULL,
        PRIMARY KEY(plan_id, step_id),
        FOREIGN KEY(plan_id, step_id) REFERENCES plan_steps(plan_id, step_id) ON DELETE CASCADE
      );

      -- A recovery revision may explicitly carry a prior committed Result
      -- into a replacement leaf.  This is an authorization/lineage record,
      -- not a copied Result or a synthetic tool invocation.
      CREATE TABLE IF NOT EXISTS recovery_result_handoffs (
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        plan_id TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
        plan_version INTEGER NOT NULL,
        step_id TEXT NOT NULL,
        result_ref TEXT NOT NULL,
        source_plan_id TEXT NOT NULL REFERENCES plans(id) ON DELETE RESTRICT,
        source_step_id TEXT NOT NULL,
        source_action_id TEXT,
        owner_user_id TEXT NOT NULL,
        payload_sha256 TEXT NOT NULL,
        recovery_action_id TEXT NOT NULL REFERENCES runtime_actions(id) ON DELETE RESTRICT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(plan_id, step_id, result_ref),
        FOREIGN KEY(plan_id, step_id) REFERENCES plan_steps(plan_id, step_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS recovery_result_handoffs_result_idx
        ON recovery_result_handoffs(run_id, result_ref);

      CREATE TABLE IF NOT EXISTS plan_revision_assessments (
        id TEXT PRIMARY KEY,
        recovery_decision_id TEXT NOT NULL UNIQUE REFERENCES recovery_decisions(id) ON DELETE CASCADE,
        plan_id TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
        approved INTEGER NOT NULL CHECK(approved IN (0, 1)),
        feedback TEXT NOT NULL,
        evidence_refs_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS plan_revision_assessments_plan_idx
        ON plan_revision_assessments(plan_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS skill_compliance_assessments (
        id TEXT PRIMARY KEY,
        plan_id TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
        step_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        assessment_profile TEXT NOT NULL DEFAULT 'source_grounded'
          CHECK(assessment_profile IN ('deterministic', 'evidence_gate', 'lookup_lite', 'source_grounded', 'result_judged', 'risk_sensitive')),
        assessment_method TEXT NOT NULL DEFAULT 'model'
          CHECK(assessment_method IN ('rule', 'model')),
        approved INTEGER NOT NULL CHECK(approved IN (0, 1)),
        criteria_json TEXT NOT NULL,
        skills_json TEXT NOT NULL,
        claim_dependencies_json TEXT NOT NULL DEFAULT '[]',
        evidence_digest TEXT NOT NULL,
        feedback TEXT NOT NULL,
        failed_boundary_json TEXT,
        decision_bindings_json TEXT NOT NULL DEFAULT '[]',
        binding_json TEXT,
        inspection_json TEXT,
        created_at INTEGER NOT NULL,
        UNIQUE(plan_id, step_id, attempt),
        FOREIGN KEY(plan_id, step_id) REFERENCES plan_steps(plan_id, step_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS skill_assessment_step_idx
        ON skill_compliance_assessments(plan_id, step_id, attempt DESC);

      CREATE TABLE IF NOT EXISTS registered_artifacts (
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        artifact_id TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        conversation_id TEXT,
        descriptor_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(run_id, artifact_id)
      );

      CREATE TABLE IF NOT EXISTS run_outcomes (
        run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
        plan_id TEXT REFERENCES plans(id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK(status IN ('completed', 'failed', 'cancelled')),
        output TEXT,
        result_ref TEXT,
        result_json TEXT,
        delivery_receipt_json TEXT,
        reason_code TEXT NOT NULL,
        committed_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sources (
        id TEXT PRIMARY KEY,
        owner_user_id TEXT NOT NULL,
        conversation_id TEXT REFERENCES conversations(id) ON DELETE CASCADE,
        original_name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        extension TEXT NOT NULL,
        byte_size INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        storage_path TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN (
          'uploaded',
          'ready',
          'unsupported',
          'oversized',
          'unreadable',
          'extract_failed',
          'deleted'
        )),
        summary TEXT,
        token_estimate INTEGER NOT NULL DEFAULT 0,
        character_count INTEGER NOT NULL DEFAULT 0,
        truncated INTEGER NOT NULL DEFAULT 0 CHECK(truncated IN (0, 1)),
        error_code TEXT,
        error_message TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sources_owner_conversation_idx
        ON sources(owner_user_id, conversation_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS sources_sha_idx ON sources(owner_user_id, sha256);

      CREATE TABLE IF NOT EXISTS source_chunks (
        source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
        chunk_index INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('text', 'table', 'metadata')),
        locator TEXT NOT NULL,
        content TEXT NOT NULL,
        token_estimate INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(source_id, chunk_index)
      );

      CREATE TABLE IF NOT EXISTS run_sources (
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE RESTRICT,
        position INTEGER NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('user_supplied', 'derived')),
        created_at INTEGER NOT NULL,
        PRIMARY KEY(run_id, source_id),
        UNIQUE(run_id, position)
      );

      CREATE TABLE IF NOT EXISTS run_visible_directories (
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        directory_id TEXT NOT NULL,
        name TEXT NOT NULL,
        path TEXT NOT NULL,
        position INTEGER NOT NULL,
        PRIMARY KEY(run_id, directory_id),
        UNIQUE(run_id, position)
      );

      CREATE TABLE IF NOT EXISTS batches (
        id TEXT PRIMARY KEY,
        owner_user_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('running', 'completed', 'failed', 'cancelled')),
        concurrency INTEGER NOT NULL,
        failure_policy TEXT NOT NULL CHECK(failure_policy IN ('continue', 'fail-fast')),
        allow_dangerous_tools INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        finished_at INTEGER,
        UNIQUE(owner_user_id, idempotency_key)
      );
      CREATE INDEX IF NOT EXISTS batches_owner_idx ON batches(owner_user_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS batch_items (
        id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
        item_key TEXT NOT NULL,
        position INTEGER NOT NULL,
        input TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending', 'running', 'completed', 'failed', 'cancelled')),
        run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
        output TEXT,
        error_code TEXT,
        started_at INTEGER,
        finished_at INTEGER,
        UNIQUE(batch_id, item_key),
        UNIQUE(batch_id, position)
      );
      CREATE INDEX IF NOT EXISTS batch_items_status_idx ON batch_items(batch_id, status, position);

      CREATE TABLE IF NOT EXISTS audit_events (
        id TEXT PRIMARY KEY,
        actor_user_id TEXT,
        action TEXT NOT NULL,
        resource_type TEXT NOT NULL,
        resource_id TEXT,
        outcome TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS audit_actor_idx ON audit_events(actor_user_id, created_at DESC);
    `;
    await this.dropUnsupportedTiDbCompositeForeignKeys();
    await this.connection.exec(this.dialect === "tidb" ? TIDB_KERNEL_SCHEMA_SQL : canonicalSchema);
    await installRunRoundSchema(this.connection);
    await installHistorySearchSchema(this.connection);
    await installPlanningBudgetSchema(this.connection);
    await installPlanningRecoverySchema(this.connection);
    await installRoundResultSchema(this.connection);
    await installMultiPlanSchema(this.connection);
    await installRoundScopeSchema(this.connection);
    await installRunInputSchema(this.connection);
    await this.connection.exec(`
      CREATE TABLE IF NOT EXISTS local_run_admissions (
        owner_user_id VARCHAR(191) NOT NULL, request_id VARCHAR(256) NOT NULL, fingerprint VARCHAR(64) NOT NULL,
        reservation_id VARCHAR(191) NOT NULL, run_id VARCHAR(191) UNIQUE, created_at BIGINT NOT NULL,
        run_deleted INTEGER NOT NULL DEFAULT 0 CHECK(run_deleted IN (0, 1)), PRIMARY KEY(owner_user_id, request_id)
      );
      CREATE TABLE IF NOT EXISTS local_runtime_dispatches (
        dispatch_key VARCHAR(191) PRIMARY KEY, assignment_id VARCHAR(191) NOT NULL, owner_user_id VARCHAR(191) NOT NULL,
        remote_run_id VARCHAR(191) NOT NULL, created_at BIGINT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runtime_deletions (
        run_id VARCHAR(191) PRIMARY KEY, last_seq BIGINT NOT NULL, deleted_at BIGINT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runtime_requests (
        scope VARCHAR(191) NOT NULL, request_id VARCHAR(191) NOT NULL,
        fingerprint VARCHAR(64) NOT NULL, run_id VARCHAR(191) NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        PRIMARY KEY(scope, request_id), UNIQUE(scope, run_id)
      );
      CREATE TABLE IF NOT EXISTS runtime_dispatches (
        dispatch_key VARCHAR(191) PRIMARY KEY, assignment_id VARCHAR(191) NOT NULL,
        owner_user_id VARCHAR(191) NOT NULL, remote_run_id VARCHAR(191) UNIQUE,
        state VARCHAR(32) NOT NULL, lease_expires_at BIGINT, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runtime_executors (
        remote_run_id VARCHAR(191) PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
        runtime_id VARCHAR(191) NOT NULL, dispatch_key VARCHAR(191) NOT NULL UNIQUE,
        owner_user_id VARCHAR(191) NOT NULL, accepted_at BIGINT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runtime_observations (
        scope VARCHAR(191) NOT NULL, id VARCHAR(191) NOT NULL, category VARCHAR(191) NOT NULL,
        created_at BIGINT NOT NULL, payload_json ${this.dialect === "tidb" ? "LONGTEXT" : "TEXT"} NOT NULL,
        PRIMARY KEY(scope, id)
      );
    `);

    // Kernel boundary: business rows are owned by opaque host-provided user
    // ids, so business tables must not enforce foreign keys into any
    // application-owned users table. Databases created before this boundary
    // carried such keys; rebuild those tables forward-only, preserving every
    // row and leaving any host auth tables untouched.
    //
    // The remaining steps are SQLite-only legacy migrations driven by PRAGMA
    // introspection; databases on other dialects always start from the
    // canonical schema above and never need them.
    if (this.dialect === "sqlite") {
      await this.dropLegacyUserForeignKeys();
      await this.renameColumnIfNeeded("plan_steps", "required_tool_names_json", "recommended_tool_names_json", "TEXT NOT NULL DEFAULT '[]'");
      await this.connection.prepare("UPDATE plan_steps SET recommended_tool_names_json = '[]'").run();
      await this.ensureColumn("skills", "source_kind", "TEXT NOT NULL DEFAULT 'inline'");
      await this.ensureColumn("skills", "source_url", "TEXT");
      await this.ensureColumn("skills", "source_revision", "TEXT");
      await this.ensureColumn("skills", "package_root", "TEXT");
      await this.ensureColumn("skills", "entrypoint_path", "TEXT");
      await this.ensureColumn("skills", "package_hash", "TEXT");
      await this.ensureColumn("skills", "package_file_count", "INTEGER");
      await this.ensureColumn("skills", "package_total_bytes", "INTEGER");
      await this.ensureColumn("conversations", "visible_directories_json", "TEXT NOT NULL DEFAULT '[]'");
      await this.ensureColumn("runs", "allow_dangerous_tools", "INTEGER NOT NULL DEFAULT 0");
      await this.ensureColumn("runs", "conversation_id", "TEXT REFERENCES conversations(id) ON DELETE SET NULL");
      await this.ensureColumn("runs", "model_key", "TEXT");
      await this.ensureColumn("plans", "input_bindings_json", "TEXT NOT NULL DEFAULT '[]'");
      await this.ensureColumn("plans", "canonical_state_ref_json", "TEXT");
      await this.ensureColumn("plan_steps", "kind", "TEXT NOT NULL DEFAULT 'leaf'");
      await this.ensureColumn("plan_steps", "parent_step_id", "TEXT");
      await this.ensureColumn("plan_steps", "role", "TEXT");
      await this.ensureColumn("plan_steps", "refinement_state", "TEXT NOT NULL DEFAULT 'not_refinable'");
      await this.ensureColumn("plan_steps", "required_facts_json", "TEXT NOT NULL DEFAULT '[]'");
      await this.ensureColumn("plan_steps", "required_capabilities_json", "TEXT NOT NULL DEFAULT '[]'");
      await this.ensureColumn("plan_steps", "execution_binding_json", "TEXT");
      await this.ensureColumn("plan_steps", "evidence_contract_json", "TEXT");
      await this.ensureColumn("plan_steps", "repair_boundary_json", "TEXT");
      await this.migrateLegacyStepExecutionBindings();
      await this.ensureColumn("skill_compliance_assessments", "assessment_profile", "TEXT NOT NULL DEFAULT 'source_grounded'");
      await this.ensureColumn("skill_compliance_assessments", "assessment_method", "TEXT NOT NULL DEFAULT 'model'");
      await this.ensureColumn("skill_compliance_assessments", "failed_boundary_json", "TEXT");
      await this.ensureColumn("skill_compliance_assessments", "decision_bindings_json", "TEXT NOT NULL DEFAULT '[]'");
      await this.ensureColumn("skill_compliance_assessments", "claim_dependencies_json", "TEXT NOT NULL DEFAULT '[]'");
      await this.ensureColumn("skill_compliance_assessments", "binding_json", "TEXT");
      await this.ensureColumn("skill_compliance_assessments", "inspection_json", "TEXT");
      await this.ensureColumn("run_recovery_states", "resume_token", "TEXT");
      await this.ensureColumn("run_recovery_states", "resume_lease_until", "INTEGER");
      await this.ensureColumn("run_recovery_states", "resume_fence", "INTEGER");
      await this.ensureColumn("run_recovery_states", "planning_token", "TEXT");
      await this.ensureColumn("run_recovery_states", "planning_lease_until", "INTEGER");
      await this.ensureColumn("run_recovery_states", "planning_fence", "INTEGER");
      await this.ensureColumn("recovery_decisions", "response_schema_json", "TEXT");
      await this.ensureColumn("run_outcomes", "result_ref", "TEXT");
      await this.ensureColumn("run_outcomes", "result_json", "TEXT");
      await this.ensureColumn("run_outcomes", "delivery_receipt_json", "TEXT");
    }
    await removeActionPolicyColumns(this.connection);
    await this.ensureSkillAssessmentProfileConstraint();
    await this.connection.exec("CREATE INDEX IF NOT EXISTS runs_conversation_idx ON runs(conversation_id, created_at)");
    await this.connection.exec(`
      -- SQLite, PostgreSQL, and TiDB all permit multiple NULL values in a
      -- UNIQUE index.  A partial index is therefore unnecessary and would
      -- make the portable schema invalid on TiDB.
      CREATE UNIQUE INDEX IF NOT EXISTS runtime_actions_result_ref_idx
        ON runtime_actions(result_ref);
      CREATE UNIQUE INDEX IF NOT EXISTS run_outcomes_result_ref_idx
        ON run_outcomes(result_ref);
    `);
  }

  private async dropLegacyUserForeignKeys(): Promise<void> {
    const rebuilds: readonly {
      table: string;
      createSql: string;
      columns: string;
      indexes: readonly string[];
    }[] = [
      {
        table: "skills",
        columns: `
          id, owner_user_id, name, description, instructions, source_kind,
          source_url, source_revision, package_root, entrypoint_path,
          package_hash, package_file_count, package_total_bytes,
          content_hash, version, created_at, updated_at
        `,
        createSql: `
          CREATE TABLE skills (
            id TEXT PRIMARY KEY,
            owner_user_id TEXT NOT NULL,
            name TEXT NOT NULL,
            description TEXT NOT NULL,
            instructions TEXT NOT NULL,
            source_kind TEXT NOT NULL DEFAULT 'inline' CHECK(source_kind IN ('inline', 'package')),
            source_url TEXT,
            source_revision TEXT,
            package_root TEXT,
            entrypoint_path TEXT,
            package_hash TEXT,
            package_file_count INTEGER,
            package_total_bytes INTEGER,
            content_hash TEXT NOT NULL,
            version INTEGER NOT NULL DEFAULT 1,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            UNIQUE(owner_user_id, name)
          )
        `,
        indexes: ["CREATE INDEX IF NOT EXISTS skills_owner_idx ON skills(owner_user_id)"],
      },
      {
        table: "conversations",
        columns: "id, owner_user_id, title, visible_directories_json, created_at, updated_at",
        createSql: `
          CREATE TABLE conversations (
            id TEXT PRIMARY KEY,
            owner_user_id TEXT NOT NULL,
            title TEXT NOT NULL,
            visible_directories_json TEXT NOT NULL DEFAULT '[]',
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          )
        `,
        indexes: [
          "CREATE INDEX IF NOT EXISTS conversations_owner_idx ON conversations(owner_user_id, updated_at DESC)",
        ],
      },
      {
        table: "runs",
        columns: `
          id, owner_user_id, conversation_id, parent_run_id, depth,
          allow_dangerous_tools, model_key, status, input, output, error_code,
          created_at, finished_at
        `,
        createSql: `
          CREATE TABLE runs (
            id TEXT PRIMARY KEY,
            owner_user_id TEXT NOT NULL,
            conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
            parent_run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
            depth INTEGER NOT NULL,
            allow_dangerous_tools INTEGER NOT NULL DEFAULT 0,
            model_key TEXT,
            status TEXT NOT NULL CHECK(status IN ('running', 'completed', 'failed', 'cancelled')),
            input TEXT NOT NULL,
            output TEXT,
            error_code TEXT,
            created_at INTEGER NOT NULL,
            finished_at INTEGER
          )
        `,
        indexes: [
          "CREATE INDEX IF NOT EXISTS runs_owner_idx ON runs(owner_user_id, created_at DESC)",
          "CREATE INDEX IF NOT EXISTS runs_parent_idx ON runs(parent_run_id)",
          "CREATE INDEX IF NOT EXISTS runs_conversation_idx ON runs(conversation_id, created_at)",
        ],
      },
      {
        table: "sources",
        columns: `
          id, owner_user_id, conversation_id, original_name, mime_type,
          extension, byte_size, sha256, storage_path, status, summary,
          token_estimate, character_count, truncated, error_code, error_message,
          created_at, updated_at
        `,
        createSql: `
          CREATE TABLE sources (
            id TEXT PRIMARY KEY,
            owner_user_id TEXT NOT NULL,
            conversation_id TEXT REFERENCES conversations(id) ON DELETE CASCADE,
            original_name TEXT NOT NULL,
            mime_type TEXT NOT NULL,
            extension TEXT NOT NULL,
            byte_size INTEGER NOT NULL,
            sha256 TEXT NOT NULL,
            storage_path TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN (
              'uploaded',
              'ready',
              'unsupported',
              'oversized',
              'unreadable',
              'extract_failed',
              'deleted'
            )),
            summary TEXT,
            token_estimate INTEGER NOT NULL DEFAULT 0,
            character_count INTEGER NOT NULL DEFAULT 0,
            truncated INTEGER NOT NULL DEFAULT 0 CHECK(truncated IN (0, 1)),
            error_code TEXT,
            error_message TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          )
        `,
        indexes: [
          `CREATE INDEX IF NOT EXISTS sources_owner_conversation_idx
            ON sources(owner_user_id, conversation_id, created_at DESC)`,
          "CREATE INDEX IF NOT EXISTS sources_sha_idx ON sources(owner_user_id, sha256)",
        ],
      },
      {
        table: "batches",
        columns: `
          id, owner_user_id, idempotency_key, status, concurrency,
          failure_policy, allow_dangerous_tools, created_at, finished_at
        `,
        createSql: `
          CREATE TABLE batches (
            id TEXT PRIMARY KEY,
            owner_user_id TEXT NOT NULL,
            idempotency_key TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('running', 'completed', 'failed', 'cancelled')),
            concurrency INTEGER NOT NULL,
            failure_policy TEXT NOT NULL CHECK(failure_policy IN ('continue', 'fail-fast')),
            allow_dangerous_tools INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL,
            finished_at INTEGER,
            UNIQUE(owner_user_id, idempotency_key)
          )
        `,
        indexes: ["CREATE INDEX IF NOT EXISTS batches_owner_idx ON batches(owner_user_id, created_at DESC)"],
      },
      {
        table: "audit_events",
        columns: "id, actor_user_id, action, resource_type, resource_id, outcome, created_at",
        createSql: `
          CREATE TABLE audit_events (
            id TEXT PRIMARY KEY,
            actor_user_id TEXT,
            action TEXT NOT NULL,
            resource_type TEXT NOT NULL,
            resource_id TEXT,
            outcome TEXT NOT NULL,
            created_at INTEGER NOT NULL
          )
        `,
        indexes: ["CREATE INDEX IF NOT EXISTS audit_actor_idx ON audit_events(actor_user_id, created_at DESC)"],
      },
    ];
    if (!(await this.tableReferencesUsers("skills"))
      && !(await this.tableReferencesUsers("conversations"))
      && !(await this.tableReferencesUsers("runs"))
      && !(await this.tableReferencesUsers("sources"))
      && !(await this.tableReferencesUsers("batches"))
      && !(await this.tableReferencesUsers("audit_events"))) return;
    await this.connection.exec("PRAGMA foreign_keys = OFF");
    await this.connection.exec("PRAGMA legacy_alter_table = ON");
    try {
      for (const spec of rebuilds) {
        if (!(await this.tableReferencesUsers(spec.table))) continue;
        await this.connection.transaction(async () => {
          await this.connection.exec(`ALTER TABLE ${spec.table} RENAME TO ${spec.table}_legacy_fk`);
          await this.connection.exec(spec.createSql);
          await this.connection.exec(
            `INSERT INTO ${spec.table} (${spec.columns}) SELECT ${spec.columns} FROM ${spec.table}_legacy_fk`,
          );
          await this.connection.exec(`DROP TABLE ${spec.table}_legacy_fk`);
          for (const indexSql of spec.indexes) await this.connection.exec(indexSql);
        });
      }
    } finally {
      await this.connection.exec("PRAGMA legacy_alter_table = OFF");
      await this.connection.exec("PRAGMA foreign_keys = ON");
    }
  }

  private async tableReferencesUsers(table: string): Promise<boolean> {
    const keys = await this.connection.prepare(`PRAGMA foreign_key_list(${table})`).all() as unknown as Array<{ table?: string }>;
    return keys.some((key) => key.table === "users");
  }

  /**
   * Older Plans predate persisted execution bindings but retain the neutral
   * capability and tool columns from which a read-only historical binding can
   * be constructed. Do not overwrite a present (including malformed) binding:
   * that remains an integrity failure at the Plan boundary.
   */
  private async migrateLegacyStepExecutionBindings(): Promise<void> {
    if (this.dialect !== "sqlite") return;
    const rows = await this.connection.prepare(`
      SELECT plan_id, step_id, required_capabilities_json,
             recommended_tool_names_json, evidence_contract_json
      FROM plan_steps
      WHERE execution_binding_json IS NULL
    `).all() as Array<{
      plan_id: string;
      step_id: string;
      required_capabilities_json: string | null;
      recommended_tool_names_json: string | null;
      evidence_contract_json: string | null;
    }>;
    const update = this.connection.prepare(`
      UPDATE plan_steps SET execution_binding_json = ?
      WHERE plan_id = ? AND step_id = ? AND execution_binding_json IS NULL
    `);
    for (const row of rows) {
      const location = `${row.plan_id}/${row.step_id}`;
      const requiredCapabilities = parseLegacyStringArray(row.required_capabilities_json, location, "required capabilities");
      const resolvedToolNames = parseLegacyStringArray(row.recommended_tool_names_json, location, "recommended tool names");
      const evidenceKinds = parseLegacyEvidenceKinds(row.evidence_contract_json, location);
      await update.run(JSON.stringify({
        schema: "agentloop.stepExecutionBinding/v1",
        requiredCapabilities,
        resolvedToolNames,
        // Legacy rows lack source constraints and side-effect declarations.
        // This projection preserves history for recovery without granting new
        // authorization to a resumed execution.
        sourceKinds: [],
        sideEffect: "none",
        evidenceKinds,
      }), row.plan_id, row.step_id);
    }
  }

  private async ensureColumn(table: string, column: string, definition: string): Promise<void> {
    const columns = await this.connection.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{ name: string }>;
    if (columns.some((item) => item.name === column)) return;
    await this.connection.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }

  private async renameColumnIfNeeded(table: string, oldColumn: string, newColumn: string, newDefinition: string): Promise<void> {
    const columns = await this.connection.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{ name: string }>;
    const hasOld = columns.some((item) => item.name === oldColumn);
    const hasNew = columns.some((item) => item.name === newColumn);
    if (hasNew) return;
    if (hasOld) {
      await this.connection.exec(`ALTER TABLE ${table} RENAME COLUMN ${oldColumn} TO ${newColumn}`);
      return;
    }
    await this.connection.exec(`ALTER TABLE ${table} ADD COLUMN ${newColumn} ${newDefinition}`);
  }

  private async ensureSkillAssessmentProfileConstraint(): Promise<void> {
    await installAssessmentProfileSchema(this.connection);
  }

}

function parseLegacyStringArray(value: string | null, location: string, label: string): string[] {
  if (value === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(`Legacy Plan step ${location} has invalid ${label}`);
  }
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
    throw new Error(`Legacy Plan step ${location} has invalid ${label}`);
  }
  return [...new Set(parsed)];
}

function parseLegacyEvidenceKinds(value: string | null, location: string): string[] {
  if (value === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(`Legacy Plan step ${location} has invalid evidence contract`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Legacy Plan step ${location} has invalid evidence contract`);
  }
  const requiredKinds = (parsed as { requiredKinds?: unknown }).requiredKinds;
  if (requiredKinds === undefined) return [];
  if (!Array.isArray(requiredKinds) || requiredKinds.some((item) => typeof item !== "string")) {
    throw new Error(`Legacy Plan step ${location} has invalid evidence contract`);
  }
  return [...new Set(requiredKinds)];
}
