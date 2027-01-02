import { generalAgentModule } from "@zhujun/agentloop-agent";
import type { LocalAgentProfile, ResolvedAgentProfile } from "./agent-profile.ts";
import type { ResolvedLocalRuntimeConfiguration } from "../contracts/host.ts";
export type { ResolvedLocalRuntimeConfiguration } from "../contracts/host.ts";
import { createHash, randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { LocalModelConfigurationStore } from "./local-model-configuration-store.ts";
import {
  parseWebSearchConfiguration,
  assertSearchCredentials,
  effectiveSearchAuth,
  DEFAULT_SEARCH_REQUEST,
  DEFAULT_SEARCH_RESPONSE,
  type WebSearchConfiguration,
  scanSkillDirectory,
  detectSkillDeclaration,
  inspectSkillPackage,
  parseSkillDeclaration,
  SKILL_DECLARATION_EDITOR_SCHEMA,
  type SkillDeclaration,
  parseMcpServersConfig,
  type AppDatabase,
  type McpServersConfig,
  type McpServerRegistration,
  type SkillLoadDiagnostic,
} from "@zhujun/agentloop";
import type { WebToolsOptions } from "@zhujun/agentloop";

export type LocalSkillPackageSourceKind = "custom_directory" | "uploaded";

export const DEFAULT_RUNTIME_ICON = "xuanwu" as const;
export const RUNTIME_ICON_KEYS = ["xuanwu", "qinglong", "baihu", "zhuque", "qilin", "taotie", "yinglong", "pixiu"] as const;
export type RuntimeIconKey = typeof RUNTIME_ICON_KEYS[number];
export function runtimeIconKey(value: unknown): RuntimeIconKey {
  if (typeof value !== "string" || !(RUNTIME_ICON_KEYS as readonly string[]).includes(value)) {
    throw new LocalRuntimeConfigurationStoreError(400, "runtime_icon_invalid");
  }
  return value as RuntimeIconKey;
}

export interface LocalSkillPackageSummary {
  readonly packageId: string;
  readonly skillName: string;
  readonly displayName: string;
  readonly description: string;
  readonly sourceKind: LocalSkillPackageSourceKind;
  readonly validationStatus: "valid" | "invalid";
  readonly validationDetail?: string;
  readonly metadataSource?: "package" | "legacy-frontmatter" | "detected";
  readonly metadataNeedsReview: boolean;
  readonly metadataRevision?: number;
  readonly metadataGenerationMethod?: "none" | "legacy-projection" | "deterministic" | "model" | "deterministic+model" | "user";
  readonly metadataGenerationStatus?: LocalSkillMetadataGeneration["generationStatus"];
  readonly metadataModelKey?: string;
  readonly updatedAt: number;
}

export interface LocalSkillMetadata {
  readonly packageId: string;
  readonly packageHash: string;
  readonly name: string;
  readonly description: string;
  readonly declaration: SkillDeclaration;
  readonly source: "package" | "legacy-frontmatter" | "detected";
  readonly editable: boolean;
  readonly revision: number;
  readonly generation: Readonly<Record<string, unknown>>;
  readonly fields: Readonly<Record<string, LocalSkillMetadataField>>;
  readonly editorSchema: typeof SKILL_DECLARATION_EDITOR_SCHEMA;
  readonly semanticTagOptions: readonly string[];
}

export interface LocalSkillMetadataGeneration {
  readonly generationMethod: "none" | "legacy-projection" | "deterministic" | "model" | "deterministic+model" | "user";
  readonly generationStatus: "not-needed" | "completed" | "fallback" | "failed";
  readonly modelKey?: string;
  readonly attemptedModelKeys?: readonly string[];
  readonly generationError?: string;
  readonly fields?: Readonly<Record<string, LocalSkillMetadataField>>;
  readonly packageEvidence?: {
    readonly documents: readonly { readonly path: string; readonly kind: string; readonly sha256: string; readonly lineCount: number; readonly truncated: boolean }[];
    readonly omitted: readonly { readonly path: string; readonly reason: string }[];
  };
}

export interface LocalSkillMetadataField {
  readonly origin: "package" | "legacy" | "detected" | "suggested" | "user";
  readonly confidence?: "high" | "medium" | "low";
  readonly editable: boolean;
  readonly evidence: readonly string[];
}

export type LocalRuntimeMcpAuthentication =
  | { readonly kind: "none" }
  | { readonly kind: "bearer"; readonly credentialConfigured: boolean }
  | { readonly kind: "api_key_header"; readonly headerName: string; readonly credentialConfigured: boolean }
  | { readonly kind: "basic"; readonly username: string; readonly credentialConfigured: boolean }
  | { readonly kind: "query_parameter"; readonly parameterName: string; readonly credentialConfigured: boolean }
  | { readonly kind: "custom_headers"; readonly headerNames: readonly string[]; readonly credentialConfigured: boolean };

export interface LocalRuntimeMcpServerConfiguration {
  readonly id: string;
  readonly displayName: string;
  readonly key: string;
  readonly transport: "http";
  readonly url: string;
  readonly protocolVersion?: string;
  readonly timeoutMs?: number;
  readonly auth: LocalRuntimeMcpAuthentication;
  readonly toolAllowlist?: readonly string[];
  readonly toolBlocklist?: readonly string[];
  readonly trust?: "trusted" | "untrusted";
  readonly aliases?: readonly string[];
  readonly operationCapabilities?: NonNullable<McpServerRegistration["operationCapabilities"]>;
}

export interface LocalRuntimeMcpServerWrite {
  readonly id?: string;
  readonly displayName: string;
  readonly key: string;
  readonly transport: "http";
  readonly url: string;
  readonly protocolVersion?: string;
  readonly timeoutMs?: number;
  readonly auth:
    | { readonly kind: "none" }
    | { readonly kind: "bearer"; readonly secretStorageKey?: string }
    | { readonly kind: "api_key_header"; readonly headerName: string; readonly secretStorageKey?: string }
    | { readonly kind: "basic"; readonly username: string; readonly secretStorageKey?: string }
    | { readonly kind: "query_parameter"; readonly parameterName: string; readonly secretStorageKey?: string }
    | { readonly kind: "custom_headers"; readonly headerNames: readonly string[]; readonly secretStorageKey?: string };
  readonly toolAllowlist?: readonly string[];
  readonly toolBlocklist?: readonly string[];
  readonly trust?: "trusted" | "untrusted";
  readonly aliases?: readonly string[];
  readonly operationCapabilities?: NonNullable<McpServerRegistration["operationCapabilities"]>;
}

export interface LocalRuntimeMcpServerInput {
  readonly id?: string;
  readonly displayName: string;
  readonly key: string;
  readonly transport: "http";
  readonly url: string;
  readonly protocolVersion?: string;
  readonly timeoutMs?: number;
  readonly auth:
    | { readonly kind: "none" }
    | { readonly kind: "bearer"; readonly token?: string }
    | { readonly kind: "api_key_header"; readonly headerName: string; readonly value?: string }
    | { readonly kind: "basic"; readonly username: string; readonly password?: string }
    | { readonly kind: "query_parameter"; readonly parameterName: string; readonly value?: string }
    | { readonly kind: "custom_headers"; readonly headers?: Readonly<Record<string, string>>; readonly headerNames?: readonly string[] };
  readonly toolAllowlist?: readonly string[];
  readonly toolBlocklist?: readonly string[];
  readonly trust?: "trusted" | "untrusted";
  readonly aliases?: readonly string[];
  readonly operationCapabilities?: NonNullable<McpServerRegistration["operationCapabilities"]>;
}

export interface LocalRuntimeConfigurationInput {
  readonly iconKey?: string;
  readonly skillPackageIds?: readonly string[];
  /** Device MCP catalog item ids selected by this Runtime. */
  readonly mcpServerIds?: readonly string[];
  /** @deprecated Compatibility input for older embedded hosts. New callers configure the device catalog separately. */
  readonly mcpServers?: readonly LocalRuntimeMcpServerInput[];
}

export interface LocalRuntimeMemoryConfigurationInput {
  readonly enabled?: boolean;
  /** The semantic settlement model must be selected from the local catalog. */
  readonly settlementModelKey?: string;
}

export interface LocalWebSearchConfigurationInput extends WebSearchConfiguration {
  readonly enabled?: boolean;
  readonly searchProvider?: WebToolsOptions["searchProvider"];
}

type StoredWebSearch = Omit<LocalWebSearchConfigurationInput, "enabled" | "searchApiKey" | "searchSecretKey"> & { readonly enabled: boolean };

export interface ResolvedLocalWebSearchConfiguration extends StoredWebSearch {
  readonly credentialConfigured: boolean;
  readonly secretKeyConfigured?: boolean;
  /** Search alone is unavailable; the saved opt-in and Runtime remain intact. */
  readonly unavailableReason?: "web_search_credentials_missing";
}

interface LocalRuntimeConfigurationStorageInput {
  readonly iconKey?: string;
  readonly skillPackageIds?: readonly string[];
  readonly mcpServerIds?: readonly string[];
  readonly mcpServers?: readonly LocalRuntimeMcpServerWrite[];
}

export interface LocalRuntimeConfiguration {
  readonly runtimeId: string;
  readonly iconKey: RuntimeIconKey;
  readonly skills: readonly LocalSkillPackageSummary[];
  readonly mcpServers: readonly LocalRuntimeMcpServerConfiguration[];
  readonly mcpServerIds: readonly string[];
  readonly memory?: ResolvedLocalMemoryConfiguration;
  readonly updatedAt: number;
}

export interface LocalRuntimeSecretStore {
  write(values: Readonly<Record<string, string>>): Promise<string>;
  read(secretStorageKey: string): Promise<Readonly<Record<string, string>> | undefined>;
  remove(secretStorageKey: string): Promise<void>;
  listKeys(): Promise<readonly string[]>;
}


export interface ResolvedLocalMemoryConfiguration {
  readonly enabled: boolean;
  readonly settlementModelKey?: string;
}
export interface LocalRuntimeDeviceStorageInput {
  readonly workspaceRoot: string;
  readonly uploadStorageRoot: string;
}
export interface ResolvedLocalRuntimeDeviceStorage {
  readonly workspaceRoot: string;
  readonly uploadStorageRoot: string;
}

export interface LegacyLocalRuntimeConfigurationMigration {
  readonly mcpConfiguration?: McpServersConfig;
  readonly integrationEnvironment?: Readonly<Record<string, string | undefined>>;
}

export interface LegacyLocalRuntimeConfigurationMigrationResult {
  readonly missingCredentialServerKeys: readonly string[];
}

interface SkillPackageRow {
  package_id: string;
  skill_name: string;
  display_name: string;
  source_kind: LocalSkillPackageSourceKind;
  storage_key: string;
  manifest_json: string;
  validation_status: "valid" | "invalid";
  validation_detail: string | null;
  updated_at: number;
  metadata_revision?: number | null;
  active_metadata_source?: string | null;
  active_generation_method?: string | null;
  active_generation_json?: string | null;
}

interface McpServerRow {
  updated_at: number;
  mcp_server_id: string;
  display_name: string;
  source_key: string;
  transport: "http";
  url: string;
  protocol_version: string | null;
  timeout_ms: number | null;
  auth_kind: LocalRuntimeMcpServerWrite["auth"]["kind"];
  auth_config_json: string;
  secret_storage_key: string | null;
  tool_policy_json: string;
}

const EMPTY_SECRET_STORE: LocalRuntimeSecretStore = {
  async write() { throw new LocalRuntimeConfigurationStoreError(501, "local_runtime_secret_store_unavailable"); },
  async read() { return undefined; },
  async remove() {},
  async listKeys() { return []; },
};

function normalizeDeviceStorage(input: LocalRuntimeDeviceStorageInput): ResolvedLocalRuntimeDeviceStorage {
  if (!input || typeof input.workspaceRoot !== "string" || typeof input.uploadStorageRoot !== "string") throw new LocalRuntimeConfigurationStoreError(400, "device_storage_invalid");
  const workspaceRoot = input.workspaceRoot.trim(), uploadStorageRoot = input.uploadStorageRoot.trim();
  if (!isAbsolute(workspaceRoot) || !isAbsolute(uploadStorageRoot)) throw new LocalRuntimeConfigurationStoreError(400, "device_storage_paths_must_be_absolute");
  const workspace = resolve(workspaceRoot), uploads = resolve(uploadStorageRoot);
  if (workspace === uploads) throw new LocalRuntimeConfigurationStoreError(400, "device_storage_paths_must_differ");
  return { workspaceRoot: workspace, uploadStorageRoot: uploads };
}

function normalizeWebSearchConfiguration(input: LocalWebSearchConfigurationInput) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new LocalRuntimeConfigurationStoreError(400, "web_search_configuration_invalid");
  const { enabled = true, searchProvider: provider, ...connection } = input;
  if (typeof enabled !== "boolean") throw new LocalRuntimeConfigurationStoreError(400, "web_search_configuration_invalid");
  if (provider !== undefined && provider !== "bocha" && provider !== "baidu" && provider !== "bing") throw new LocalRuntimeConfigurationStoreError(400, "web_search_provider_invalid");
  let parsed: WebSearchConfiguration;
  try { parsed = parseWebSearchConfiguration(connection); }
  catch (error) {
    const detail = error instanceof Error ? error.message : "";
    const code = detail.includes(": searchEndpoint") ? "web_search_endpoint_invalid"
      : detail.includes(": searchRequest") ? "web_search_request_invalid"
      : detail.includes(": searchResponse") ? "web_search_response_invalid"
      : detail.includes(": searchAuth") ? "web_search_auth_invalid" : "web_search_configuration_invalid";
    throw new LocalRuntimeConfigurationStoreError(400, code);
  }
  const { searchApiKey, searchSecretKey, ...target } = parsed;
  if (provider && (target.searchEngine || target.searchAuth || target.searchRequest || target.searchResponse)) {
    throw new LocalRuntimeConfigurationStoreError(400, "web_search_configuration_invalid");
  }
  // Embedded endpoint-only presets rely on the WebTools response detector.
  // Explicit HTTP connections use the same request and mapping defaults as Multi Runtime.
  const http = target.searchEndpoint && (target.searchAuth || target.searchRequest || target.searchResponse);
  const stored: StoredWebSearch = { enabled, ...target, ...(provider ? { searchProvider: provider } : {}),
    ...(http ? { searchAuth: effectiveSearchAuth(parsed),
      searchRequest: parsed.searchRequest?.method === "GET" ? parsed.searchRequest : { ...DEFAULT_SEARCH_REQUEST, ...parsed.searchRequest },
      searchResponse: parsed.searchResponse ?? DEFAULT_SEARCH_RESPONSE } : {}) };
  return { stored, searchApiKey: searchApiKey?.trim(), searchSecretKey: searchSecretKey?.trim() };
}

/** Supervisor-owned authority for per-Runtime Skills and device-catalog MCP bindings. */
export class LocalRuntimeConfigurationStore {
  private readonly packageRoots = new Map<string, string>();
  private readonly database: AppDatabase;
  private readonly secretStore: LocalRuntimeSecretStore;
  private readonly customSkillDirectories: readonly string[];
  private readonly uploadedPackageRoot?: string;
  private readonly modelConfigurations?: LocalModelConfigurationStore;
  private readonly sharedMcpCatalog: boolean;
  private readonly webSearchSecrets: LocalRuntimeSecretStore;
  private readonly additionalSecretReferences: () => Promise<readonly string[]>;

  constructor(
    database: AppDatabase,
    secretStore: LocalRuntimeSecretStore = EMPTY_SECRET_STORE,
    customSkillDirectories: readonly string[] = [],
    uploadedPackageRoot?: string,
    modelConfigurations?: LocalModelConfigurationStore,
    additionalSecretReferences: () => Promise<readonly string[]> = async () => [],
    sharedMcpCatalog = false,
    webSearchSecrets: LocalRuntimeSecretStore = EMPTY_SECRET_STORE,
  ) {
    this.database = database;
    this.secretStore = secretStore;
    this.customSkillDirectories = customSkillDirectories;
    this.uploadedPackageRoot = uploadedPackageRoot;
    this.modelConfigurations = modelConfigurations;
    this.additionalSecretReferences = additionalSecretReferences;
    this.sharedMcpCatalog = sharedMcpCatalog;
    this.webSearchSecrets = webSearchSecrets;
  }

  async ready(): Promise<void> {
    await this.database.exec(`
      CREATE TABLE IF NOT EXISTS local_skill_packages (
        package_id TEXT PRIMARY KEY,
        skill_name TEXT NOT NULL,
        display_name TEXT NOT NULL,
        source_kind TEXT NOT NULL CHECK(source_kind IN ('custom_directory', 'uploaded')),
        storage_key TEXT NOT NULL UNIQUE,
        manifest_json TEXT NOT NULL,
        validation_status TEXT NOT NULL CHECK(validation_status IN ('valid', 'invalid')),
        validation_detail TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS local_skill_metadata_revisions (
        package_id TEXT NOT NULL REFERENCES local_skill_packages(package_id) ON DELETE CASCADE,
        package_hash TEXT NOT NULL,
        revision INTEGER NOT NULL,
        metadata_source TEXT NOT NULL,
        generation_method TEXT NOT NULL,
        declaration_json TEXT NOT NULL,
        field_metadata_json TEXT NOT NULL,
        generation_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('active', 'superseded', 'invalid')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(package_id, revision)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS local_skill_metadata_active_idx
        ON local_skill_metadata_revisions(package_id)
        WHERE status = 'active';
      CREATE TABLE IF NOT EXISTS local_runtime_configurations (
        runtime_id TEXT PRIMARY KEY REFERENCES local_runtime_instances(runtime_id) ON DELETE CASCADE,
        updated_at INTEGER NOT NULL,
        icon_key TEXT NOT NULL DEFAULT 'xuanwu',
        memory_enabled INTEGER NOT NULL DEFAULT 0,
        settlement_model_key TEXT
      );
      CREATE TABLE IF NOT EXISTS local_memory_configuration (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
        updated_at INTEGER NOT NULL,
        memory_enabled INTEGER NOT NULL DEFAULT 0,
        settlement_model_key TEXT
      );
      CREATE TABLE IF NOT EXISTS local_device_storage_configuration (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
        updated_at INTEGER NOT NULL,
        workspace_root TEXT NOT NULL,
        upload_storage_root TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS local_web_search_configuration (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
        configuration_json TEXT NOT NULL,
        secret_storage_key TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS local_agent_profiles (
        runtime_id TEXT NOT NULL REFERENCES local_runtime_instances(runtime_id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL, display_name TEXT NOT NULL, icon_key TEXT NOT NULL,
        description TEXT NOT NULL, knowledge TEXT NOT NULL, revision INTEGER NOT NULL,
        mcp_ids TEXT NOT NULL, connector_ids TEXT NOT NULL,
        PRIMARY KEY(runtime_id,agent_id)
      );
      CREATE TABLE IF NOT EXISTS local_runtime_skill_bindings (
        runtime_id TEXT NOT NULL REFERENCES local_runtime_instances(runtime_id) ON DELETE CASCADE,
        package_id TEXT NOT NULL REFERENCES local_skill_packages(package_id),
        created_at INTEGER NOT NULL,
        agent_id TEXT NOT NULL DEFAULT 'general-agent',
        PRIMARY KEY(runtime_id, agent_id, package_id)
      );
      CREATE TABLE IF NOT EXISTS local_device_mcp_servers (
        mcp_server_id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        source_key TEXT NOT NULL,
        transport TEXT NOT NULL CHECK(transport = 'http'),
        url TEXT NOT NULL,
        protocol_version TEXT,
        timeout_ms INTEGER,
        auth_kind TEXT NOT NULL CHECK(auth_kind IN ('none', 'bearer', 'api_key_header', 'basic', 'query_parameter', 'custom_headers')),
        auth_config_json TEXT NOT NULL,
        secret_storage_key TEXT,
        tool_policy_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS local_device_mcp_server_source_key_idx
        ON local_device_mcp_servers(source_key);
      CREATE TABLE IF NOT EXISTS local_runtime_mcp_bindings (
        runtime_id TEXT NOT NULL REFERENCES local_runtime_instances(runtime_id) ON DELETE CASCADE,
        mcp_server_id TEXT NOT NULL REFERENCES local_device_mcp_servers(mcp_server_id),
        created_at INTEGER NOT NULL,
        PRIMARY KEY(runtime_id, mcp_server_id)
      );
    `);
    const bindingColumns = await this.database.prepare("PRAGMA table_info(local_runtime_skill_bindings)").all() as {name:string}[];
    if (!bindingColumns.some(c=>c.name==="agent_id")) await this.database.transaction(async () => {
      await this.database.exec(`
        ALTER TABLE local_runtime_skill_bindings RENAME TO old_runtime_skill_bindings;
        CREATE TABLE local_runtime_skill_bindings (
          runtime_id TEXT NOT NULL REFERENCES local_runtime_instances(runtime_id) ON DELETE CASCADE,
          package_id TEXT NOT NULL REFERENCES local_skill_packages(package_id),
          created_at INTEGER NOT NULL, agent_id TEXT NOT NULL DEFAULT 'general-agent',
          PRIMARY KEY(runtime_id,agent_id,package_id)
        );
        INSERT INTO local_runtime_skill_bindings(runtime_id,package_id,created_at)
          SELECT runtime_id,package_id,created_at FROM old_runtime_skill_bindings;
        DROP TABLE old_runtime_skill_bindings;
      `);
    });
    // An old development build briefly made source_key unique. It is only a
    // display/tool namespace, not a device-catalog identity.
    await this.database.exec("DROP INDEX IF EXISTS local_device_mcp_server_source_key_idx");
    await this.database.exec("CREATE INDEX IF NOT EXISTS local_device_mcp_server_source_key_idx ON local_device_mcp_servers(source_key)");
    await this.migrateMemoryConfigurationColumns();
    await this.migrateRuntimeIconColumn();
    await this.migrateMcpServerTableForQueryAuthentication();
    await this.migrateRuntimeMcpServersToDeviceCatalog();
    await this.removeOrphanedSecrets();
    await this.synchronizeCustomDirectories(this.customSkillDirectories);
    await this.restoreUploadedPackages();
  }

  private async migrateRuntimeIconColumn(): Promise<void> {
    const columns = await this.database.prepare("PRAGMA table_info(local_runtime_configurations)").all() as Array<{ name: string }>;
    if (!columns.some(column => column.name === "icon_key")) {
      await this.database.exec("ALTER TABLE local_runtime_configurations ADD COLUMN icon_key TEXT NOT NULL DEFAULT 'xuanwu'");
    }
    const placeholders = RUNTIME_ICON_KEYS.map(() => "?").join(", ");
    await this.database.prepare(`UPDATE local_runtime_configurations SET icon_key = 'xuanwu' WHERE icon_key IS NULL OR icon_key = '' OR icon_key NOT IN (${placeholders})`)
      .run(...RUNTIME_ICON_KEYS);
  }

  private async migrateMemoryConfigurationColumns(): Promise<void> {
    const columns = await this.database.prepare("PRAGMA table_info(local_runtime_configurations)").all() as Array<{ name: string }>;
    const names = new Set(columns.map((column) => column.name));
    if (!names.has("memory_enabled")) await this.database.exec("ALTER TABLE local_runtime_configurations ADD COLUMN memory_enabled INTEGER NOT NULL DEFAULT 0");
    if (!names.has("settlement_model_key")) await this.database.exec("ALTER TABLE local_runtime_configurations ADD COLUMN settlement_model_key TEXT");
    const device = await this.database.prepare("SELECT singleton FROM local_memory_configuration WHERE singleton = 1").get() as { singleton: number } | undefined;
    if (device === undefined) {
      const legacy = await this.database.prepare(`
        SELECT memory_enabled, settlement_model_key FROM local_runtime_configurations
        WHERE memory_enabled = 1 OR settlement_model_key IS NOT NULL
        ORDER BY updated_at DESC LIMIT 1
      `).get() as { memory_enabled: number; settlement_model_key: string | null } | undefined;
      await this.database.prepare(`
        INSERT INTO local_memory_configuration(singleton, updated_at, memory_enabled, settlement_model_key)
        VALUES (1, ?, ?, ?)
      `).run(Date.now(), legacy?.memory_enabled === 1 ? 1 : 0, legacy?.settlement_model_key ?? null);
    }
  }

  private async removeOrphanedSecrets(): Promise<void> {
    const referencedRows = await this.database.prepare(`
      SELECT DISTINCT secret_storage_key FROM local_device_mcp_servers WHERE secret_storage_key IS NOT NULL
    `).all() as Array<{ secret_storage_key: string }>;
    // This vault may be shared with other device-owned configuration stores.
    // Only the composition root knows all owners. Resolve every owner's live
    // references before deleting anything; a failed lookup aborts cleanup.
    const referenced = new Set([
      ...referencedRows.map((row) => row.secret_storage_key),
      ...await this.additionalSecretReferences(),
    ]);
    const orphaned = (await this.secretStore.listKeys()).filter((key) => !referenced.has(key));
    await Promise.all(orphaned.map((key) => this.secretStore.remove(key)));
  }

  private async migrateMcpServerTableForQueryAuthentication(): Promise<void> {
    const table = await this.database.prepare(`
      SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'local_runtime_mcp_servers'
    `).get() as { sql: string } | undefined;
    if (table === undefined || table.sql.includes("'query_parameter'")) return;
    await this.database.exec(`
      ALTER TABLE local_runtime_mcp_servers RENAME TO local_runtime_mcp_servers_before_query_auth;
      CREATE TABLE local_runtime_mcp_servers (
        mcp_server_id TEXT PRIMARY KEY,
        runtime_id TEXT NOT NULL REFERENCES local_runtime_instances(runtime_id) ON DELETE CASCADE,
        display_name TEXT NOT NULL,
        source_key TEXT NOT NULL,
        transport TEXT NOT NULL CHECK(transport = 'http'),
        url TEXT NOT NULL,
        protocol_version TEXT,
        timeout_ms INTEGER,
        auth_kind TEXT NOT NULL CHECK(auth_kind IN ('none', 'bearer', 'api_key_header', 'basic', 'query_parameter', 'custom_headers')),
        auth_config_json TEXT NOT NULL,
        secret_storage_key TEXT,
        tool_policy_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(runtime_id, source_key)
      );
      INSERT INTO local_runtime_mcp_servers(
        mcp_server_id, runtime_id, display_name, source_key, transport, url, protocol_version,
        timeout_ms, auth_kind, auth_config_json, secret_storage_key, tool_policy_json, created_at, updated_at
      )
      SELECT
        mcp_server_id, runtime_id, display_name, source_key, transport, url, protocol_version,
        timeout_ms, auth_kind, auth_config_json, secret_storage_key, tool_policy_json, created_at, updated_at
      FROM local_runtime_mcp_servers_before_query_auth;
      DROP TABLE local_runtime_mcp_servers_before_query_auth;
    `);
  }

  /**
   * The legacy table coupled server definitions and Runtime ownership. Copy
   * every row before retiring it: an id is now a device catalog item and its
   * former owner gets a binding. We deliberately do not merge equal keys,
   * because equal names do not prove equal credentials or policies.
   */
  private async migrateRuntimeMcpServersToDeviceCatalog(): Promise<void> {
    const legacy = await this.database.prepare(`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'local_runtime_mcp_servers'
    `).get() as { name: string } | undefined;
    if (legacy === undefined) return;
    await this.database.transaction(async () => {
      const rows = await this.database.prepare(`
        SELECT mcp_server_id, runtime_id, display_name, source_key, transport, url, protocol_version,
               timeout_ms, auth_kind, auth_config_json, secret_storage_key, tool_policy_json, created_at, updated_at
        FROM local_runtime_mcp_servers
      `).all() as Array<McpServerRow & { runtime_id: string; created_at: number; updated_at: number }>;
      for (const row of rows) {
        await this.database.prepare(`
          INSERT OR IGNORE INTO local_device_mcp_servers(
            mcp_server_id, display_name, source_key, transport, url, protocol_version, timeout_ms,
            auth_kind, auth_config_json, secret_storage_key, tool_policy_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(row.mcp_server_id, row.display_name, row.source_key, row.transport, row.url, row.protocol_version,
          row.timeout_ms, row.auth_kind, row.auth_config_json, row.secret_storage_key, row.tool_policy_json,
          row.created_at, row.updated_at);
        await this.database.prepare(`
          INSERT OR IGNORE INTO local_runtime_mcp_bindings(runtime_id, mcp_server_id, created_at) VALUES (?, ?, ?)
        `).run(row.runtime_id, row.mcp_server_id, row.created_at);
      }
      await this.database.exec("DROP TABLE local_runtime_mcp_servers");
    });
  }

  async synchronizeCustomDirectories(directories: readonly string[]): Promise<readonly LocalSkillPackageSummary[]> {
    const now = Date.now();
    const discoveredPackageIds = new Set<string>();
    let hasLoadFailures = false;
    await this.database.prepare(`
      UPDATE local_skill_packages
      SET validation_status = 'invalid', validation_detail = 'skill_package_not_available', updated_at = ?
      WHERE source_kind = 'custom_directory'
    `).run(now);
    for (const directory of directories) {
      const scan = await scanSkillDirectory(directory);
      hasLoadFailures ||= scan.diagnostics.length > 0;
      for (const diagnostic of scan.diagnostics) {
        if (diagnostic.skillName === undefined) continue;
        const storageKey = `custom:${createHash("sha256").update(resolve(directory)).digest("hex")}:${diagnostic.skillName}`;
        const packageId = `local_skill_${createHash("sha256").update(storageKey).digest("hex").slice(0, 32)}`;
        this.packageRoots.delete(packageId);
        await this.database.prepare(`
          INSERT INTO local_skill_packages(
            package_id, skill_name, display_name, source_kind, storage_key, manifest_json,
            validation_status, validation_detail, created_at, updated_at
          ) VALUES (?, ?, ?, 'custom_directory', ?, '{}', 'invalid', ?, ?, ?)
          ON CONFLICT(package_id) DO UPDATE SET
            validation_status = 'invalid', validation_detail = excluded.validation_detail, updated_at = excluded.updated_at
        `).run(packageId, diagnostic.skillName, diagnostic.skillName, storageKey, diagnostic.message, now, now);
      }
      for (const entry of scan.entries) {
        const storageKey = `custom:${createHash("sha256").update(resolve(directory)).digest("hex")}:${entry.inspection.name}`;
        const packageId = `local_skill_${createHash("sha256").update(storageKey).digest("hex").slice(0, 32)}`;
        discoveredPackageIds.add(packageId);
        this.packageRoots.set(packageId, entry.inspection.root);
        await this.database.prepare(`
          INSERT INTO local_skill_packages(
            package_id, skill_name, display_name, source_kind, storage_key, manifest_json,
            validation_status, validation_detail, created_at, updated_at
          ) VALUES (?, ?, ?, 'custom_directory', ?, ?, 'valid', NULL, ?, ?)
          ON CONFLICT(package_id) DO UPDATE SET
            skill_name = excluded.skill_name,
            display_name = excluded.display_name,
            manifest_json = excluded.manifest_json,
            validation_status = 'valid',
            validation_detail = NULL,
            updated_at = excluded.updated_at
        `).run(
          packageId,
          entry.inspection.name,
          entry.inspection.name,
          storageKey,
          JSON.stringify({
            description: entry.inspection.description,
            packageHash: entry.inspection.packageHash,
            fileCount: entry.inspection.fileCount,
            totalBytes: entry.inspection.totalBytes,
            ...(entry.inspection.declarationSource === undefined ? {} : { metadataSource: entry.inspection.declarationSource }),
            ...(entry.inspection.agentLoop === undefined ? {} : { agentLoop: entry.inspection.agentLoop }),
          }),
          now,
          now,
        );
      }
    }
    const staleRows = await this.database.prepare(`
      SELECT package_id FROM local_skill_packages
      WHERE source_kind = 'custom_directory' AND validation_status = 'invalid'
    `).all() as Array<{ package_id: string }>;
    for (const row of staleRows) {
      if (discoveredPackageIds.has(row.package_id)) continue;
      this.packageRoots.delete(row.package_id);
      // Invalid scans do not authorize deleting the user's Runtime bindings.
      if (hasLoadFailures) continue;
      await this.database.transaction(async () => {
        await this.database.prepare("DELETE FROM local_runtime_skill_bindings WHERE package_id = ?").run(row.package_id);
        await this.database.prepare("DELETE FROM local_skill_packages WHERE package_id = ?").run(row.package_id);
      });
      this.packageRoots.delete(row.package_id);
    }
    return this.listSkillPackages();
  }

  async listSkillPackages(): Promise<readonly LocalSkillPackageSummary[]> {
    const rows = await this.database.prepare(`
      SELECT p.package_id, p.skill_name, p.display_name, p.source_kind, p.storage_key, p.manifest_json,
             p.validation_status, p.validation_detail, p.updated_at,
             r.revision AS metadata_revision,
             r.metadata_source AS active_metadata_source,
             r.generation_method AS active_generation_method,
             r.generation_json AS active_generation_json
      FROM local_skill_packages p
      LEFT JOIN local_skill_metadata_revisions r
        ON r.package_id = p.package_id AND r.status = 'active'
      ORDER BY p.display_name, p.package_id
    `).all() as SkillPackageRow[];
    return rows.map(toSkillSummary);
  }

  async registerUploadedPackage(input: {
    readonly storageKey: string;
    readonly root: string;
    readonly metadataSource?: "package" | "legacy-frontmatter" | "detected";
    readonly inspection: {
      readonly name: string;
      readonly description: string;
      readonly packageHash: string;
      readonly fileCount: number;
      readonly totalBytes: number;
      readonly agentLoop?: unknown;
      readonly declaration?: SkillDeclaration;
      readonly metadataSource?: "package" | "legacy-frontmatter" | "detected";
      readonly instructions?: string;
      readonly files?: readonly string[];
    };
    readonly metadataDeclaration?: SkillDeclaration;
    readonly metadataGeneration?: LocalSkillMetadataGeneration;
  }): Promise<LocalSkillPackageSummary> {
    if (!/^uploaded-[0-9a-f]{64}$/.test(input.storageKey)) throw new LocalRuntimeConfigurationStoreError(400, "skill_package_storage_key_invalid");
    const matches = await this.database.prepare("SELECT package_id, storage_key FROM local_skill_packages WHERE source_kind = 'uploaded' AND skill_name = ? ORDER BY created_at, package_id").all(input.inspection.name) as Array<{ package_id: string; storage_key: string }>;
    const selected = matches.find(row => row.storage_key === input.storageKey) ?? matches[0];
    const packageId = selected?.package_id ?? `local_skill_${input.inspection.packageHash.slice(0, 32)}`;
    const changing = matches.some(row => row.package_id !== packageId || row.storage_key !== input.storageKey);
    if (changing) {
      for (const row of matches) await this.assertSkillRuntimeStopped(row.package_id);
    }
    const metadataDeclaration = input.metadataDeclaration ?? input.inspection.declaration ?? detectSkillDeclaration(
      input.inspection.name,
      input.inspection.description,
      input.inspection.instructions ?? "",
      input.inspection.files ?? [],
      input.inspection.files?.includes("agentloop.executors.json") ?? false,
    );
    const metadataGeneration = input.metadataGeneration ?? {
      generationMethod: (input.inspection.metadataSource ?? input.metadataSource) === "legacy-frontmatter" ? "legacy-projection" as const : input.inspection.declaration === undefined ? "deterministic" as const : "none" as const,
      generationStatus: "fallback" as const,
    };
    const metadataSource = input.inspection.metadataSource ?? input.metadataSource ?? (input.inspection.declaration === undefined ? "detected" : "package");
    const now = Date.now();
    await this.database.transaction(async () => {
      for (const duplicate of matches.filter(row => row.package_id !== packageId)) {
        await this.database.prepare("INSERT OR IGNORE INTO local_runtime_skill_bindings(runtime_id, agent_id, package_id, created_at) SELECT runtime_id, agent_id, ?, created_at FROM local_runtime_skill_bindings WHERE package_id = ?").run(packageId, duplicate.package_id);
        await this.database.prepare("DELETE FROM local_runtime_skill_bindings WHERE package_id = ?").run(duplicate.package_id);
        await this.database.prepare("DELETE FROM local_skill_metadata_revisions WHERE package_id = ?").run(duplicate.package_id);
        await this.database.prepare("DELETE FROM local_skill_packages WHERE package_id = ?").run(duplicate.package_id);
      }
      if (selected && selected.storage_key !== input.storageKey) await this.database.prepare("DELETE FROM local_skill_metadata_revisions WHERE package_id = ?").run(packageId);
      await this.database.prepare(`
        INSERT INTO local_skill_packages(
          package_id, skill_name, display_name, source_kind, storage_key, manifest_json,
          validation_status, validation_detail, created_at, updated_at
        ) VALUES (?, ?, ?, 'uploaded', ?, ?, 'valid', NULL, ?, ?)
        ON CONFLICT(package_id) DO UPDATE SET
          skill_name = excluded.skill_name,
          display_name = excluded.display_name,
          storage_key = excluded.storage_key,
          manifest_json = excluded.manifest_json,
          validation_status = 'valid',
          validation_detail = NULL,
          updated_at = excluded.updated_at
      `).run(
        packageId,
        input.inspection.name,
        input.inspection.name,
        input.storageKey,
        JSON.stringify({
          description: input.inspection.description,
          packageHash: input.inspection.packageHash,
          fileCount: input.inspection.fileCount,
          totalBytes: input.inspection.totalBytes,
          ...(input.inspection.agentLoop === undefined ? {} : { agentLoop: input.inspection.agentLoop }),
        }),
        now,
        now,
      );
      const existingRevision = await this.database.prepare(
        "SELECT revision FROM local_skill_metadata_revisions WHERE package_id = ? AND status = 'active' LIMIT 1",
      ).get(packageId) as { revision: number } | undefined;
      if (existingRevision === undefined) {
        await this.database.prepare(`
          INSERT INTO local_skill_metadata_revisions(
            package_id, package_hash, revision, metadata_source, generation_method,
            declaration_json, field_metadata_json, generation_json, status, created_at, updated_at
          ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, 'active', ?, ?)
        `).run(
          packageId,
          input.inspection.packageHash,
          metadataSource,
          metadataGeneration.generationMethod,
          JSON.stringify(metadataDeclaration),
          JSON.stringify(metadataGeneration.fields ?? {}),
          JSON.stringify(metadataGeneration),
          now,
          now,
        );
      }
    });
    for (const duplicate of matches.filter(row => row.package_id !== packageId)) this.packageRoots.delete(duplicate.package_id);
    if (this.uploadedPackageRoot) for (const old of matches) {
      if (old.storage_key !== input.storageKey && /^uploaded-[0-9a-f]{64}$/.test(old.storage_key)) {
        await rm(resolve(this.uploadedPackageRoot, old.storage_key), { recursive: true, force: true });
      }
    }
    this.packageRoots.set(packageId, input.root);
    return (await this.listSkillPackages()).find((skill) => skill.packageId === packageId)!;
  }

  async skillMetadata(packageId: string): Promise<LocalSkillMetadata> {
    const row = await this.skillPackageRow(packageId);
    const root = this.packageRoots.get(packageId);
    if (root === undefined || row.validation_status !== "valid") throw new LocalRuntimeConfigurationStoreError(409, "skill_package_not_available");
    const inspection = await inspectSkillPackage(root);
    let revision = await this.activeMetadataRevision(packageId);
    if (revision === undefined) {
      const declaration = inspection.declaration ?? detectSkillDeclaration(
        inspection.name,
        inspection.description,
        inspection.instructions,
        inspection.files,
        inspection.files.includes("agentloop.executors.json"),
      );
      const metadataSource = inspection.declarationSource ?? "detected";
      const generationMethod = inspection.declarationSource === "legacy-frontmatter"
        ? "legacy-projection"
        : inspection.declarationSource === "package" ? "none" : "deterministic";
      const generationStatus = inspection.declarationSource === undefined ? "fallback" : "not-needed";
      const now = Date.now();
      await this.database.prepare(`
        INSERT OR IGNORE INTO local_skill_metadata_revisions(
          package_id, package_hash, revision, metadata_source, generation_method,
          declaration_json, field_metadata_json, generation_json, status, created_at, updated_at
        ) VALUES (?, ?, 1, ?, ?, ?, '{}', ?, 'active', ?, ?)
      `).run(
        packageId,
        inspection.packageHash,
        metadataSource,
        generationMethod,
        JSON.stringify(declaration),
        JSON.stringify({ generationMethod, generationStatus }),
        now,
        now,
      );
      revision = await this.activeMetadataRevision(packageId);
    }
    if (revision === undefined) throw new LocalRuntimeConfigurationStoreError(409, "skill_metadata_missing");
    if (revision.package_hash !== inspection.packageHash) {
      throw new LocalRuntimeConfigurationStoreError(409, "skill_metadata_revision_stale");
    }
    const declaration = parseSkillDeclaration(JSON.parse(revision.declaration_json));
    const source = revision.metadata_source === "legacy-frontmatter" || revision.metadata_source === "detected" || revision.metadata_source === "package"
      ? revision.metadata_source
      : inspection.declarationSource ?? "detected";
    // Use this account's current library declarations, including packages whose
    // metadata editor has never been opened. Saved revisions override manifests.
    const tagSources = await this.database.prepare(`
      SELECT p.manifest_json, r.declaration_json
      FROM local_skill_packages p
      LEFT JOIN local_skill_metadata_revisions r ON r.package_id = p.package_id AND r.status = 'active'
      WHERE p.validation_status = 'valid'
    `).all() as Array<{ manifest_json: string; declaration_json: string | null }>;
    const tagField = SKILL_DECLARATION_EDITOR_SCHEMA.groups[1].fields[0];
    const tagPattern = new RegExp(tagField.pattern);
    const tagOptions = new Set(declaration.activation.semanticTags);
    for (const entry of tagSources) {
      const metadata = entry.declaration_json === null
        ? parseRecord(entry.manifest_json, "stored Skill manifest").agentLoop
        : parseRecord(entry.declaration_json, "stored Skill declaration").activation;
      const tags = (metadata as { semanticTags?: unknown } | undefined)?.semanticTags;
      if (Array.isArray(tags)) for (const tag of tags) {
        if (typeof tag === "string" && tag.length <= tagField.maxLength && tagPattern.test(tag)) tagOptions.add(tag);
      }
    }
    return {
      packageId,
      packageHash: inspection.packageHash,
      name: inspection.name,
      description: inspection.description,
      declaration,
      source,
      editable: row.source_kind === "uploaded",
      revision: revision.revision,
      generation: parseRecord(revision.generation_json, "stored Skill metadata generation"),
      fields: parseRecord(revision.field_metadata_json, "stored Skill metadata fields") as Readonly<Record<string, LocalSkillMetadataField>>,
      editorSchema: SKILL_DECLARATION_EDITOR_SCHEMA,
      semanticTagOptions: [...tagOptions].sort(),
    };
  }

  async inspectSkill(packageId: string) {
    const metadata = await this.skillMetadata(packageId);
    const root = this.packageRoots.get(packageId);
    if (root === undefined) throw new LocalRuntimeConfigurationStoreError(409, "skill_package_not_available");
    const inspection = await inspectSkillPackage(root);
    if (inspection.packageHash !== metadata.packageHash) throw new LocalRuntimeConfigurationStoreError(409, "skill_metadata_revision_stale");
    return { metadata, inspection };
  }

  private async assertSkillRuntimeStopped(packageId: string): Promise<void> {
    const active = await this.database.prepare(`SELECT i.status FROM local_runtime_skill_bindings b JOIN local_runtime_instances i ON i.runtime_id = b.runtime_id WHERE b.package_id = ? AND i.status <> 'stopped' LIMIT 1`).get(packageId);
    if (active) throw new LocalRuntimeConfigurationStoreError(409, "skill_runtime_active");
  }

  async removeUploadedPackage(packageId: string): Promise<void> {
    const row = await this.skillPackageRow(packageId);
    if (row.source_kind !== "uploaded") throw new LocalRuntimeConfigurationStoreError(403, "skill_package_not_removable");
    const binding = await this.database.prepare("SELECT runtime_id FROM local_runtime_skill_bindings WHERE package_id = ? LIMIT 1").get(packageId);
    if (binding) throw new LocalRuntimeConfigurationStoreError(409, "skill_package_referenced");
    await this.database.transaction(async () => {
      await this.database.prepare("DELETE FROM local_skill_metadata_revisions WHERE package_id = ?").run(packageId);
      await this.database.prepare("DELETE FROM local_skill_packages WHERE package_id = ?").run(packageId);
    });
    this.packageRoots.delete(packageId);
    if (this.uploadedPackageRoot && /^uploaded-[0-9a-f]{64}$/.test(row.storage_key)) {
      await rm(resolve(this.uploadedPackageRoot, row.storage_key), { recursive: true, force: true });
    }
  }

  /** Create a new metadata revision without changing the immutable uploaded package. */
  async updateSkillMetadata(packageId: string, value: unknown, expectedRevision?: number): Promise<LocalSkillPackageSummary> {
    const row = await this.skillPackageRow(packageId);
    if (row.source_kind !== "uploaded") throw new LocalRuntimeConfigurationStoreError(403, "skill_metadata_not_editable");
    let activeBinding: { status: string } | undefined;
    try {
      activeBinding = await this.database.prepare(`
        SELECT i.status FROM local_runtime_skill_bindings b
        JOIN local_runtime_instances i ON i.runtime_id = b.runtime_id
        WHERE b.package_id = ? AND i.status <> 'stopped' LIMIT 1
      `).get(packageId) as { status: string } | undefined;
    } catch (error) {
      if (!(error instanceof Error) || !/no such table/i.test(error.message)) throw error;
    }
    if (activeBinding !== undefined) throw new LocalRuntimeConfigurationStoreError(409, "skill_metadata_runtime_active");
    const root = this.packageRoots.get(packageId);
    if (root === undefined) throw new LocalRuntimeConfigurationStoreError(409, "skill_package_not_available");
    const before = await inspectSkillPackage(root);
    let declaration: SkillDeclaration;
    try { declaration = parseSkillDeclaration(value); }
    catch (error) { throw new LocalRuntimeConfigurationStoreError(400, error instanceof Error && /^skill_[a-z0-9_]+$/u.test(error.message) ? error.message : "skill_declaration_invalid"); }
    if (declaration.identity.name !== before.name || declaration.identity.description !== before.description) {
      throw new LocalRuntimeConfigurationStoreError(409, "skill_identity_immutable");
    }
    const active = await this.activeMetadataRevision(packageId);
    if (expectedRevision !== undefined && active?.revision !== expectedRevision) throw new LocalRuntimeConfigurationStoreError(409, "skill_metadata_revision_stale");
    if (active !== undefined && active.package_hash !== before.packageHash) {
      throw new LocalRuntimeConfigurationStoreError(409, "skill_metadata_revision_stale");
    }
    const nextRevision = (active?.revision ?? 0) + 1;
    const now = Date.now();
    const metadataSource = active?.metadata_source === "package"
      || active?.metadata_source === "legacy-frontmatter"
      || active?.metadata_source === "detected"
      ? active.metadata_source
      : before.declarationSource ?? "detected";
    await this.database.transaction(async () => {
      await this.database.prepare("UPDATE local_skill_metadata_revisions SET status = 'superseded', updated_at = ? WHERE package_id = ? AND status = 'active'").run(now, packageId);
      await this.database.prepare(`
        INSERT INTO local_skill_metadata_revisions(
          package_id, package_hash, revision, metadata_source, generation_method,
          declaration_json, field_metadata_json, generation_json, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'user', ?, ?, ?, 'active', ?, ?)
      `).run(
        packageId,
        before.packageHash,
        nextRevision,
        metadataSource,
        JSON.stringify(declaration),
        JSON.stringify(userMetadataFields()),
        JSON.stringify({ generationMethod: "user", generationStatus: "completed", createdAt: now }),
        now,
        now,
      );
      await this.database.prepare("UPDATE local_skill_packages SET updated_at = ? WHERE package_id = ?").run(now, packageId);
    });
    return (await this.listSkillPackages()).find((skill) => skill.packageId === packageId)!;
  }

  async allValidSkillPackageIds(): Promise<readonly string[]> {
    const rows = await this.database.prepare(`
      SELECT package_id FROM local_skill_packages WHERE validation_status = 'valid' ORDER BY package_id
    `).all() as Array<{ package_id: string }>;
    return rows.map((row) => row.package_id);
  }

  private async activeMetadataRevision(packageId: string): Promise<{
    readonly revision: number;
    readonly package_hash: string;
    readonly metadata_source: string;
    readonly declaration_json: string;
    readonly field_metadata_json: string;
    readonly generation_json: string;
  } | undefined> {
    return await this.database.prepare(`
      SELECT revision, package_hash, metadata_source, declaration_json, field_metadata_json, generation_json
      FROM local_skill_metadata_revisions
      WHERE package_id = ? AND status = 'active'
      ORDER BY revision DESC LIMIT 1
    `).get(packageId) as {
      revision: number;
      package_hash: string;
      metadata_source: string;
      declaration_json: string;
      field_metadata_json: string;
      generation_json: string;
    } | undefined;
  }

  async hasConfiguration(runtimeId: string): Promise<boolean> {
    return await this.database.prepare(`
      SELECT runtime_id FROM local_runtime_configurations WHERE runtime_id = ?
    `).get(runtimeId) !== undefined;
  }

  async initialize(runtimeId: string, input: LocalRuntimeConfigurationStorageInput = {}): Promise<void> {
    await this.replaceStored(runtimeId, input);
  }

  async initializeFromLegacy(
    runtimeId: string,
    skillPackageIds: readonly string[],
    migration: LegacyLocalRuntimeConfigurationMigration = {},
  ): Promise<LegacyLocalRuntimeConfigurationMigrationResult> {
    const createdSecretKeys: string[] = [];
    const missingCredentialServerKeys: string[] = [];
    const storedServers: LocalRuntimeMcpServerWrite[] = [];
    try {
      for (const server of migration.mcpConfiguration?.servers ?? []) {
        const converted = await this.storeLegacyMcpServer(
          runtimeId,
          server,
          migration.mcpConfiguration?.defaultTrust,
          migration.integrationEnvironment ?? {},
          createdSecretKeys,
        );
        storedServers.push(converted.server);
        if (!converted.credentialConfigured) missingCredentialServerKeys.push(server.key);
      }
      await this.replaceStored(runtimeId, { skillPackageIds, mcpServers: storedServers }, true);
      return { missingCredentialServerKeys };
    } catch (error) {
      await Promise.all(createdSecretKeys.map((key) => this.secretStore.remove(key).catch(() => undefined)));
      throw error;
    }
  }

  async apply(runtimeId: string, input: LocalRuntimeConfigurationInput): Promise<void> {
    if (input.mcpServerIds !== undefined) {
      if (input.mcpServers !== undefined) throw new LocalRuntimeConfigurationStoreError(400, "mcp_configuration_ambiguous");
      await this.replaceStored(runtimeId, { iconKey: input.iconKey, skillPackageIds: input.skillPackageIds, mcpServerIds: input.mcpServerIds });
      return;
    }
    // Compatibility path for older local hosts. Definitions are still stored
    // once in the device catalog; the Runtime only receives their bindings.
    const existingRows = await this.mcpRows(runtimeId);
    const existingById = new Map(existingRows.map((row) => [row.mcp_server_id, row]));
    const createdSecretKeys: string[] = [];
    const storedServers: LocalRuntimeMcpServerWrite[] = [];
    try {
      for (const server of input.mcpServers ?? []) {
        const existing = server.id === undefined ? undefined : existingById.get(server.id);
        if (server.id !== undefined && existing === undefined) throw new LocalRuntimeConfigurationStoreError(404, "mcp_server_not_found");
        const auth = await this.storeAuthentication(server.auth, this.credentialAuthority(server, existing), createdSecretKeys);
        storedServers.push({ ...server, auth });
      }
      await this.replaceStored(runtimeId, { iconKey: input.iconKey, skillPackageIds: input.skillPackageIds, mcpServers: storedServers });
    } catch (error) {
      await Promise.all(createdSecretKeys.map((key) => this.secretStore.remove(key).catch(() => undefined)));
      throw error;
    }
  }

  async deviceMcpServers(): Promise<readonly LocalRuntimeMcpServerConfiguration[]> {
    return (await this.deviceMcpRows()).map(toPublicMcpServer);
  }

  async saveDeviceMcpServer(server: LocalRuntimeMcpServerInput): Promise<LocalRuntimeMcpServerConfiguration> {
    const existing = server.id === undefined ? undefined : await this.deviceMcpRow(server.id);
    if (server.id !== undefined && existing === undefined) throw new LocalRuntimeConfigurationStoreError(404, "mcp_server_not_found");
    const createdSecretKeys: string[] = [];
    try {
      const auth = await this.storeAuthentication(server.auth, this.credentialAuthority(server, existing), createdSecretKeys);
      const stored = validateMcpServers([{ ...server, auth }])[0]!;
      if (this.sharedMcpCatalog) {
        const others = (await this.deviceMcpRows()).filter(row => row.mcp_server_id !== server.id);
        if (others.some(row => row.source_key === stored.key.trim())) throw new LocalRuntimeConfigurationStoreError(409, "mcp_server_key_duplicate");
      }
      const id = await this.upsertDeviceMcpServer(stored, Date.now());
      return toPublicMcpServer((await this.deviceMcpRow(id))!);
    } catch (error) {
      await Promise.all(createdSecretKeys.map(key => this.secretStore.remove(key).catch(() => undefined)));
      throw error;
    }
  }

  async removeDeviceMcpServer(id: string): Promise<void> {
    const server = await this.deviceMcpRow(id);
    if (server === undefined) throw new LocalRuntimeConfigurationStoreError(404, "mcp_server_not_found");
    const references = await this.database.prepare(`
      SELECT b.runtime_id, i.display_name FROM local_runtime_mcp_bindings b
      JOIN local_runtime_instances i ON i.runtime_id = b.runtime_id
      WHERE b.mcp_server_id = ? ORDER BY i.display_name LIMIT 20
    `).all(id) as Array<{ runtime_id: string; display_name: string }>;
    if (references.length && !this.sharedMcpCatalog) throw new LocalRuntimeConfigurationStoreError(409, "mcp_server_referenced_by_runtime");
    if (this.sharedMcpCatalog) await this.database.prepare("DELETE FROM local_runtime_mcp_bindings WHERE mcp_server_id = ?").run(id);
    await this.database.transaction(async () => {
      await this.database.prepare(`UPDATE local_agent_profiles SET revision=revision+1,
        mcp_ids=(SELECT json_group_array(value) FROM json_each(mcp_ids) WHERE value<>?)
        WHERE EXISTS(SELECT 1 FROM json_each(mcp_ids) WHERE value=?)`).run(id,id);
      await this.database.prepare("DELETE FROM local_device_mcp_servers WHERE mcp_server_id = ?").run(id);
    });
    await this.removeOrphanedSecrets();
  }

  async previewDeviceMcpServer(server: LocalRuntimeMcpServerInput) {
    const existing = server.id === undefined ? undefined : await this.deviceMcpRow(server.id);
    if (server.id !== undefined && existing === undefined) throw new LocalRuntimeConfigurationStoreError(404, "mcp_server_not_found");
    return this.previewMcpServerWithExisting(server, existing);
  }

  private credentialAuthority(server: LocalRuntimeMcpServerInput, existing?: McpServerRow): McpServerRow | undefined {
    if (!existing || existing.url !== server.url || existing.auth_kind !== server.auth.kind) return undefined;
    const config = JSON.parse(existing.auth_config_json) as Record<string, unknown>;
    const auth = server.auth;
    if ((auth.kind === "api_key_header" && config.headerName !== auth.headerName)
      || (auth.kind === "basic" && config.username !== auth.username)
      || (auth.kind === "query_parameter" && config.parameterName !== auth.parameterName)
      || (auth.kind === "custom_headers" && auth.headerNames !== undefined && JSON.stringify(config.headerNames) !== JSON.stringify(auth.headerNames))) return undefined;
    return existing;
  }

  /** Resolve a draft for a connection probe without writing credentials or configuration. */
  async previewMcpServer(runtimeId: string, server: LocalRuntimeMcpServerInput) {
    const existing = server.id === undefined ? undefined : (await this.mcpRows(runtimeId)).find(row => row.mcp_server_id === server.id);
    if (server.id !== undefined && !existing) throw new LocalRuntimeConfigurationStoreError(404, "mcp_server_not_found");
    return this.previewMcpServerWithExisting(server, existing);
  }

  private async previewMcpServerWithExisting(server: LocalRuntimeMcpServerInput, existing?: McpServerRow) {
    const values = new Map<string, Readonly<Record<string, string>>>();
    const transient: LocalRuntimeSecretStore = {
      async write(value) { const key = `probe_${randomUUID()}`; values.set(key, value); return key; },
      read: async key => values.get(key) ?? await this.secretStore.read(key),
      async remove(key) { values.delete(key); }, async listKeys() { return [...values.keys()]; },
    };
    const temporary = new LocalRuntimeConfigurationStore(this.database, transient);
    const auth = await temporary.storeAuthentication(server.auth, this.credentialAuthority(server, existing), []);
    const stored = validateMcpServers([{ ...server, auth }])[0]!;
    const environment: Record<string, string | undefined> = {};
    const registration = await temporary.resolveMcpServer({
      updated_at:0, mcp_server_id: server.id ?? "probe", display_name: stored.displayName, source_key: stored.key, transport: "http", url: stored.url,
      protocol_version: stored.protocolVersion ?? null, timeout_ms: stored.timeoutMs ?? 5000,
      auth_kind: auth.kind, auth_config_json: JSON.stringify(nonSecretAuthConfig(auth)),
      secret_storage_key: auth.kind === "none" ? null : auth.secretStorageKey ?? null,
      tool_policy_json: JSON.stringify(stored),
    }, environment);
    return { registration, environment };
  }

  private async replaceStored(runtimeId: string, input: LocalRuntimeConfigurationStorageInput, allowMissingCredentials = false): Promise<void> {
    const skillPackageIds = unique(input.skillPackageIds ?? []);
    const mcpServers = validateMcpServers(input.mcpServers ?? [], allowMissingCredentials);
    const mcpServerIds = unique(input.mcpServerIds ?? mcpServers.map(server => server.id!).filter((id): id is string => id !== undefined));
    if (input.mcpServerIds !== undefined) await this.assertDeviceMcpServers(mcpServerIds);
    const existingBindings = await this.database.prepare(
      "SELECT package_id FROM local_runtime_skill_bindings WHERE runtime_id = ? AND agent_id = 'general-agent'",
    ).all(runtimeId) as Array<{ package_id: string }>;
    const existingPackageIds = new Set(existingBindings.map(row => row.package_id));
    // Quarantine preserves the user's existing bindings for repair. Keeping or
    // removing one must not block unrelated edits; only new bindings enable a
    // package and therefore require it to be available and valid.
    await this.assertValidPackages(skillPackageIds.filter(id => !existingPackageIds.has(id)));
    const existing = await this.database.prepare("SELECT icon_key FROM local_runtime_configurations WHERE runtime_id = ?").get(runtimeId) as { icon_key?: string } | undefined;
    const iconKey = runtimeIconKey(input.iconKey ?? existing?.icon_key ?? DEFAULT_RUNTIME_ICON);
    const now = Date.now();
    await this.database.transaction(async () => {
      await this.database.prepare(`
        INSERT INTO local_runtime_configurations(runtime_id, updated_at, icon_key, memory_enabled, settlement_model_key) VALUES (?, ?, ?, 0, NULL)
        ON CONFLICT(runtime_id) DO UPDATE SET updated_at = excluded.updated_at,
          icon_key = excluded.icon_key, memory_enabled = 0, settlement_model_key = NULL
      `).run(runtimeId, now, iconKey);
      if (skillPackageIds.length !== existingPackageIds.size || skillPackageIds.some(id=>!existingPackageIds.has(id)))
        await this.database.prepare("UPDATE local_agent_profiles SET revision=revision+1 WHERE runtime_id=? AND agent_id='general-agent'").run(runtimeId);
      await this.database.prepare("DELETE FROM local_runtime_skill_bindings WHERE runtime_id = ? AND agent_id = 'general-agent'").run(runtimeId);
      for (const packageId of skillPackageIds) {
        await this.database.prepare(`
          INSERT INTO local_runtime_skill_bindings(runtime_id, package_id, created_at) VALUES (?, ?, ?)
        `).run(runtimeId, packageId, now);
      }
      await this.database.prepare("DELETE FROM local_runtime_mcp_bindings WHERE runtime_id = ?").run(runtimeId);
      for (const server of mcpServers) {
        const id = await this.upsertDeviceMcpServer(server, now);
        await this.insertMcpBinding(runtimeId, id, now);
      }
      for (const id of mcpServerIds) await this.insertMcpBinding(runtimeId, id, now);
    });
  }

  private async storeLegacyMcpServer(
    runtimeId: string,
    server: McpServerRegistration,
    defaultTrust: "trusted" | "untrusted" | undefined,
    environment: Readonly<Record<string, string | undefined>>,
    createdSecretKeys: string[],
  ): Promise<{ readonly server: LocalRuntimeMcpServerWrite; readonly credentialConfigured: boolean }> {
    if (server.headers !== undefined && server.auth !== undefined && server.auth.kind !== "none") {
      throw new LocalRuntimeConfigurationStoreError(409, `legacy_mcp_headers_with_auth_unsupported:${server.key}`);
    }
    const auth = server.headers !== undefined
      ? await this.storeLegacyHeaders(server.headers, createdSecretKeys)
      : await this.storeLegacyAuthentication(server.auth, environment, createdSecretKeys);
    return {
      server: {
        id: `local_mcp_legacy_${createHash("sha256").update(`${runtimeId}\0${server.key}`).digest("hex").slice(0, 32)}`,
        displayName: server.key,
        key: server.key,
        transport: server.transport,
        url: server.url,
        ...(server.protocolVersion === undefined ? {} : { protocolVersion: server.protocolVersion }),
        ...(server.timeoutMs === undefined ? {} : { timeoutMs: server.timeoutMs }),
        auth: auth.auth,
        ...(server.toolAllowlist === undefined ? {} : { toolAllowlist: server.toolAllowlist }),
        ...(server.toolBlocklist === undefined ? {} : { toolBlocklist: server.toolBlocklist }),
        ...((server.trust ?? defaultTrust) === undefined ? {} : { trust: server.trust ?? defaultTrust }),
        ...(server.aliases === undefined ? {} : { aliases: server.aliases }),
        ...(server.operationCapabilities === undefined ? {} : { operationCapabilities: server.operationCapabilities }),
      },
      credentialConfigured: auth.credentialConfigured,
    };
  }

  private async storeLegacyAuthentication(
    auth: McpServerRegistration["auth"],
    environment: Readonly<Record<string, string | undefined>>,
    createdSecretKeys: string[],
  ): Promise<{ readonly auth: LocalRuntimeMcpServerWrite["auth"]; readonly credentialConfigured: boolean }> {
    if (auth === undefined || auth.kind === "none") return { auth: { kind: "none" }, credentialConfigured: true };
    if (auth.kind === "bearer") {
      const token = legacyEnvironmentValue(environment, auth.tokenEnv);
      const key = token === undefined ? undefined : await this.writeMigratedSecret({ token }, createdSecretKeys);
      return { auth: { kind: "bearer", ...(key === undefined ? {} : { secretStorageKey: key }) }, credentialConfigured: key !== undefined };
    }
    if (auth.kind === "api_key_header") {
      const key = await this.writeMigratedSecret({ value: auth.value }, createdSecretKeys);
      return { auth: { kind: "api_key_header", headerName: auth.headerName, secretStorageKey: key }, credentialConfigured: true };
    }
    if (auth.kind === "query_parameter") {
      const key = await this.writeMigratedSecret({ value: auth.value }, createdSecretKeys);
      return { auth: { kind: "query_parameter", parameterName: auth.parameterName, secretStorageKey: key }, credentialConfigured: true };
    }
    if (auth.kind === "custom_headers") return this.storeLegacyHeaders(auth.headers, createdSecretKeys);
    if (auth.kind === "query") {
      const value = legacyEnvironmentValue(environment, auth.secretEnv);
      const key = value === undefined ? undefined : await this.writeMigratedSecret({ value }, createdSecretKeys);
      return { auth: { kind: "query_parameter", parameterName: auth.name, ...(key === undefined ? {} : { secretStorageKey: key }) }, credentialConfigured: key !== undefined };
    }
    if (auth.kind === "headers") return this.storeLegacyHeaders(auth.headers, createdSecretKeys);
    const headers: Record<string, string> = {};
    let complete = true;
    for (const [headerName, environmentName] of Object.entries(auth.headerEnvs)) {
      const value = legacyEnvironmentValue(environment, environmentName);
      if (value === undefined) complete = false;
      else headers[headerName] = value;
    }
    if (!complete) return { auth: { kind: "custom_headers", headerNames: Object.keys(auth.headerEnvs) }, credentialConfigured: false };
    return this.storeLegacyHeaders(headers, createdSecretKeys);
  }

  private async storeLegacyHeaders(
    headers: Readonly<Record<string, string>>,
    createdSecretKeys: string[],
  ): Promise<{ readonly auth: LocalRuntimeMcpServerWrite["auth"]; readonly credentialConfigured: boolean }> {
    const headerNames = Object.keys(headers);
    if (headerNames.length === 0) return { auth: { kind: "none" }, credentialConfigured: true };
    const secretStorageKey = await this.writeMigratedSecret(headers, createdSecretKeys);
    return { auth: { kind: "custom_headers", headerNames, secretStorageKey }, credentialConfigured: true };
  }

  private async writeMigratedSecret(values: Readonly<Record<string, string>>, createdSecretKeys: string[]): Promise<string> {
    const key = await this.secretStore.write(values);
    createdSecretKeys.push(key);
    return key;
  }

  private async storeAuthentication(
    auth: LocalRuntimeMcpServerInput["auth"],
    existing: McpServerRow | undefined,
    createdSecretKeys: string[],
  ): Promise<LocalRuntimeMcpServerWrite["auth"]> {
    if (auth.kind === "none") return auth;
    const retain = (): string | undefined => existing?.auth_kind === auth.kind ? existing.secret_storage_key ?? undefined : undefined;
    if (auth.kind === "bearer") {
      const key = auth.token === undefined ? retain() : await this.secretStore.write({ token: auth.token });
      if (auth.token !== undefined) createdSecretKeys.push(key!);
      if (key === undefined) throw new LocalRuntimeConfigurationStoreError(400, "mcp_credential_required");
      return { kind: auth.kind, secretStorageKey: key };
    }
    if (auth.kind === "api_key_header") {
      const key = auth.value === undefined ? retain() : await this.secretStore.write({ value: auth.value });
      if (auth.value !== undefined) createdSecretKeys.push(key!);
      if (key === undefined) throw new LocalRuntimeConfigurationStoreError(400, "mcp_credential_required");
      return { kind: auth.kind, headerName: auth.headerName, secretStorageKey: key };
    }
    if (auth.kind === "basic") {
      const key = auth.password === undefined ? retain() : await this.secretStore.write({ password: auth.password });
      if (auth.password !== undefined) createdSecretKeys.push(key!);
      if (key === undefined) throw new LocalRuntimeConfigurationStoreError(400, "mcp_credential_required");
      return { kind: auth.kind, username: auth.username, secretStorageKey: key };
    }
    if (auth.kind === "query_parameter") {
      const key = auth.value === undefined ? retain() : await this.secretStore.write({ value: auth.value });
      if (auth.value !== undefined) createdSecretKeys.push(key!);
      if (key === undefined) throw new LocalRuntimeConfigurationStoreError(400, "mcp_credential_required");
      return { kind: auth.kind, parameterName: auth.parameterName, secretStorageKey: key };
    }
    if (auth.headers !== undefined) {
      const headerNames = Object.keys(auth.headers);
      const key = await this.secretStore.write(auth.headers);
      createdSecretKeys.push(key);
      return { kind: auth.kind, headerNames, secretStorageKey: key };
    }
    const key = retain();
    if (key === undefined) throw new LocalRuntimeConfigurationStoreError(400, "mcp_credential_required");
    const headerNames = auth.headerNames ?? requiredStringArray(parseRecord(existing!.auth_config_json, "stored MCP auth config").headerNames, "stored MCP custom header names");
    return { kind: auth.kind, headerNames, secretStorageKey: key };
  }

  async configuration(runtimeId: string): Promise<LocalRuntimeConfiguration> {
    const configuration = await this.database.prepare(`
      SELECT updated_at, icon_key FROM local_runtime_configurations WHERE runtime_id = ?
    `).get(runtimeId) as { updated_at: number; icon_key?: string } | undefined;
    if (configuration === undefined) throw new LocalRuntimeConfigurationStoreError(404, "runtime_configuration_not_found");
    const skillRows = await this.database.prepare(`
      SELECT p.package_id, p.skill_name, p.display_name, p.source_kind, p.storage_key,
             p.manifest_json, p.validation_status, p.validation_detail, p.updated_at
      FROM local_runtime_skill_bindings b
      JOIN local_skill_packages p ON p.package_id = b.package_id
      WHERE b.runtime_id = ? AND b.agent_id = 'general-agent' ORDER BY p.display_name, p.package_id
    `).all(runtimeId) as SkillPackageRow[];
    const mcpRows = await this.mcpRows(runtimeId);
    const memory = await this.deviceMemory();
    return {
      runtimeId,
      iconKey: runtimeIconKey(configuration.icon_key ?? DEFAULT_RUNTIME_ICON),
      skills: skillRows.map(toSkillSummary),
      mcpServers: mcpRows.map(toPublicMcpServer),
      mcpServerIds: mcpRows.map(row => row.mcp_server_id),
      // Keep the legacy public shape for the default-off state. Resolved
      // Runtime configuration always carries the explicit boolean used by the
      // factory; enabled Memory is exposed to management clients.
      ...(memory.enabled ? { memory } : {}),
      updatedAt: configuration.updated_at,
    };
  }

  async secretStorageKeysForRuntime(runtimeId: string): Promise<readonly string[]> {
    // Retained for host compatibility. Device catalog secrets are deliberately
    // not Runtime-owned and must not be removed on Runtime deletion.
    void runtimeId;
    return [];
  }

  async missingCredentialServerKeys(runtimeId: string): Promise<readonly string[]> {
    const missing: string[] = [];
    for (const row of await this.mcpRows(runtimeId)) {
      if (row.auth_kind === "none") continue;
      const secret = row.secret_storage_key === null ? undefined : await this.secretStore.read(row.secret_storage_key);
      if (secret !== undefined) continue;
      missing.push(row.source_key);
      if (row.secret_storage_key !== null) {
        await this.database.prepare(`
          UPDATE local_device_mcp_servers SET secret_storage_key = NULL, updated_at = ? WHERE mcp_server_id = ?
        `).run(Date.now(), row.mcp_server_id);
      }
    }
    return missing;
  }

  async removeSecrets(secretStorageKeys: readonly string[]): Promise<void> {
    await Promise.all(unique(secretStorageKeys).map((key) => this.secretStore.remove(key)));
  }

  // Existing Desktop installations previously enabled the whole account library.
  // Snapshot their grants once. New catalog entries never grant access.
  async initializePrimaryAgent(runtimeId: string, existing: boolean) {
    if (!this.sharedMcpCatalog || await this.database.prepare(
      "SELECT 1 FROM local_agent_profiles WHERE runtime_id=? AND agent_id='general-agent'"
    ).get(runtimeId)) return;
    const connections = existing && await this.database.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='desktop_connector_settings'"
    ).get() ? await this.database.prepare("SELECT id FROM desktop_connector_settings WHERE enabled=1").all() as {id:string}[] : [];
    const servers = existing ? await this.deviceMcpRows() : [];
    await this.database.prepare(`
      INSERT INTO local_agent_profiles
        (runtime_id,agent_id,display_name,icon_key,description,knowledge,revision,mcp_ids,connector_ids)
      SELECT i.runtime_id,'general-agent',CASE WHEN i.is_default THEN ? ELSE i.display_name END,
        c.icon_key,'','',0,?,?
      FROM local_runtime_instances i JOIN local_runtime_configurations c ON c.runtime_id=i.runtime_id
      WHERE i.runtime_id=?
    `).run(generalAgentModule.manifest.displayName, JSON.stringify(servers.map(s=>s.mcp_server_id)),
      JSON.stringify(connections.map(c=>c.id)),runtimeId);
  }

  async agentProfiles(runtimeId: string): Promise<LocalAgentProfile[]> {
    const rows = await this.database.prepare("SELECT * FROM local_agent_profiles WHERE runtime_id = ? ORDER BY rowid")
      .all(runtimeId) as Array<{ agent_id:string; display_name:string; icon_key:string; description:string; knowledge:string; revision:number; mcp_ids:string; connector_ids:string }>;
    const bindings = await this.database.prepare("SELECT agent_id, package_id FROM local_runtime_skill_bindings WHERE runtime_id = ? ORDER BY package_id")
      .all(runtimeId) as Array<{agent_id:string; package_id:string}>;
    return rows.map(row => ({
      runtimeId, agentId: row.agent_id, displayName: row.display_name, iconKey: row.icon_key,
      description: row.description, knowledge: row.knowledge, revision: row.revision,
      skillPackageIds: bindings.filter(b=>b.agent_id === row.agent_id).map(b=>b.package_id),
      mcpServerIds: JSON.parse(row.mcp_ids), connectorConnectionIds: JSON.parse(row.connector_ids),
    }));
  }

  async writeAgent(profile: LocalAgentProfile, previous: LocalAgentProfile | undefined, verify:()=>Promise<void>) {
    const {runtimeId, agentId, skillPackageIds, mcpServerIds} = profile;
    await this.assertValidPackages(skillPackageIds.filter(id=>!previous?.skillPackageIds.includes(id)));
    await this.assertDeviceMcpServers(mcpServerIds);
    const icon = runtimeIconKey(profile.iconKey);
    await this.database.transaction(async () => {
      const prior = (await this.agentProfiles(runtimeId)).find(p=>p.agentId===agentId);
      if ((prior?.revision ?? 0) !== profile.revision)
        throw new LocalRuntimeConfigurationStoreError(409,"agent_revision_stale");
      await this.database.prepare(`INSERT INTO local_agent_profiles
        (runtime_id,agent_id,display_name,icon_key,description,knowledge,revision,mcp_ids,connector_ids)
        VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(runtime_id,agent_id) DO UPDATE SET
        display_name=excluded.display_name, icon_key=excluded.icon_key, description=excluded.description,
        knowledge=excluded.knowledge, revision=excluded.revision, mcp_ids=excluded.mcp_ids, connector_ids=excluded.connector_ids`)
        .run(runtimeId,agentId,profile.displayName,icon,profile.description,profile.knowledge,profile.revision+1,
          JSON.stringify(mcpServerIds),JSON.stringify(profile.connectorConnectionIds));
      await this.database.prepare("DELETE FROM local_runtime_skill_bindings WHERE runtime_id=? AND agent_id=?").run(runtimeId,agentId);
      for (const id of skillPackageIds) await this.database.prepare(
        "INSERT INTO local_runtime_skill_bindings(runtime_id,agent_id,package_id,created_at) VALUES (?,?,?,?)"
      ).run(runtimeId,agentId,id,Date.now());
      await verify();
    });
  }

  private async resolveSkills(runtimeId: string, agentId: string) {
    const packageRows = await this.database.prepare(`
      SELECT p.package_id, p.skill_name, p.source_kind, p.validation_status, p.validation_detail
      FROM local_runtime_skill_bindings b
      JOIN local_skill_packages p ON p.package_id = b.package_id
      WHERE b.runtime_id = ? AND b.agent_id = ? ORDER BY p.package_id
    `).all(runtimeId,agentId) as Array<{ package_id: string; skill_name: string; source_kind: LocalSkillPackageSourceKind; validation_status: string; validation_detail: string | null }>;
    const skillDiagnostics: SkillLoadDiagnostic[] = [];
    const customSkillDirectories: string[] = [];
    const skillPackageDeclarations: Array<NonNullable<ResolvedLocalRuntimeConfiguration["skillPackageDeclarations"]>[number]> = [];
    const skillNames: string[] = [];
    for (const row of packageRows) {
      const root = this.packageRoots.get(row.package_id);
      if (row.validation_status !== "valid" || root === undefined) {
        skillDiagnostics.push({ sourceDirectory: root ?? row.package_id, skillName: row.skill_name,
          stage: "discovery", code: "SKILL_PACKAGE_INVALID", message: row.validation_detail ?? "skill_package_not_available" });
        continue;
      }
      if (row.source_kind === "uploaded") {
        try {
          const metadata = await this.skillMetadata(row.package_id);
          skillPackageDeclarations.push({ packageRoot: root, packageHash: metadata.packageHash, declaration: metadata.declaration });
        } catch (error) {
          if (!(error instanceof LocalRuntimeConfigurationStoreError)) throw error;
          skillDiagnostics.push({ sourceDirectory: root, skillName: row.skill_name,
            stage: "discovery", code: "SKILL_PACKAGE_INVALID", message: error.message });
          continue;
        }
      }
      customSkillDirectories.push(root);
      skillNames.push(row.skill_name);
    }
    return {customSkillDirectories,skillPackageDeclarations,skillNames,...(skillDiagnostics.length ? {skillDiagnostics} : {})};
  }

  async resolveAgent(profile: LocalAgentProfile, rows?: readonly McpServerRow[], primary?: ResolvedAgentProfile["skills"] & { skillNames: string[] }): Promise<ResolvedAgentProfile> {
    const skills = primary ?? await this.resolveSkills(profile.runtimeId, profile.agentId);
    const servers = rows ?? await this.mcpRows(profile.runtimeId);
    return { ...profile, skills, skillNames: skills.skillNames,
      mcpKeys: servers.filter(row => profile.mcpServerIds.includes(row.mcp_server_id)).map(row => row.source_key) };
  }

  async resolve(runtimeId: string): Promise<ResolvedLocalRuntimeConfiguration> {
    const primary = await this.resolveSkills(runtimeId,"general-agent");
    const environment: Record<string, string | undefined> = {};
    const mcpServers: McpServerRegistration[] = [];
    const mcpRows = await this.mcpRows(runtimeId);
    if (new Set(mcpRows.map(row=>row.source_key)).size !== mcpRows.length)
      throw new LocalRuntimeConfigurationStoreError(409,"mcp_server_key_duplicate");
    for (const row of mcpRows) {
      mcpServers.push(await this.resolveMcpServer(row, environment));
    }
    const configuration = await this.database.prepare(`SELECT runtime_id FROM local_runtime_configurations WHERE runtime_id = ?`).get(runtimeId) as { runtime_id: string } | undefined;
    if (configuration === undefined) throw new LocalRuntimeConfigurationStoreError(404, "runtime_configuration_not_found");
    const memory = await this.deviceMemory();
    await this.assertValidMemoryConfiguration(memory);
    const search = await this.webSearchResolution();
    const webSearch = search.options;
    const profiles: ResolvedAgentProfile[] = [];
    for (const profile of await this.agentProfiles(runtimeId)) {
      profiles.push(await this.resolveAgent(profile, mcpRows, profile.agentId === "general-agent" ? primary : undefined));
    }
    return { ...primary, profiles, mcpRevisions:Object.fromEntries(mcpRows.map(row=>[row.source_key,row.updated_at])), mcpServers, integrationEnvironment: environment,
      ...(webSearch === undefined ? {} : { webSearch }),
      webSearchAvailability: { enabled: search.configuration.enabled, credentialConfigured: search.configuration.credentialConfigured,
        ...(search.configuration.unavailableReason === undefined ? {} : { unavailableReason: search.configuration.unavailableReason }) }, memory,
      ...(this.modelConfigurations === undefined ? {} : { modelConfiguration: await this.modelConfigurations.resolve() }) };
  }

  async deviceWebSearchConfiguration(defaults?: WebToolsOptions): Promise<ResolvedLocalWebSearchConfiguration> {
    const row = await this.database.prepare(`SELECT configuration_json, secret_storage_key FROM local_web_search_configuration WHERE singleton = 1`).get() as { configuration_json: string; secret_storage_key: string | null } | undefined;
    if (row === undefined) {
      if (defaults === undefined) return { enabled: false, credentialConfigured: false };
      const { searchProvider, searchEngine, searchEndpoint, searchApiKey, searchSecretKey, searchAuth, searchRequest, searchResponse } = defaults;
      return this.applyDeviceWebSearch({ enabled: true, searchProvider, searchEngine, searchEndpoint, searchApiKey, searchSecretKey, searchAuth, searchRequest, searchResponse });
    }
    return await this.publicWebSearch();
  }

  async prepareDeviceWebSearch(input: LocalWebSearchConfigurationInput) {
    const { stored, searchApiKey, searchSecretKey } = normalizeWebSearchConfiguration(input);
    const previous = await this.database.prepare(`SELECT configuration_json, secret_storage_key FROM local_web_search_configuration WHERE singleton = 1`).get() as { configuration_json: string; secret_storage_key: string | null } | undefined;
    const prior = previous && JSON.parse(previous.configuration_json) as StoredWebSearch;
    // Existing presets with a saved key use Bearer when auth is implicit.
    const auth = stored.searchAuth, oldAuth = prior?.searchAuth;
    const sameTarget = prior && prior.searchProvider === stored.searchProvider && prior.searchEndpoint === stored.searchEndpoint
      && (oldAuth?.kind ?? "bearer") === (auth?.kind ?? "bearer")
      && (!auth || !("name" in auth) || (oldAuth && "name" in oldAuth && oldAuth.name === auth.name));
    const priorSecrets = stored.enabled && sameTarget && previous?.secret_storage_key ? await this.webSearchSecrets.read(previous.secret_storage_key) : undefined;
    const key = stored.enabled && auth?.kind !== "none" ? searchApiKey || priorSecrets?.WEB_SEARCH_API_KEY : undefined;
    const secret = stored.enabled && auth?.kind === "bws-hmac-sha256" ? searchSecretKey || priorSecrets?.WEB_SEARCH_SECRET_KEY : undefined;
    const { enabled, ...target } = stored;
    const options: WebToolsOptions = { ...target, ...(key ? { searchApiKey: key } : {}), ...(secret ? { searchSecretKey: secret } : {}) };
    if (enabled) {
      if (!target.searchEndpoint && (target.searchProvider === "bocha" || target.searchRequest || target.searchResponse || (auth && auth.kind !== "none") || (!target.searchProvider && key))) {
        throw new LocalRuntimeConfigurationStoreError(400, "web_search_endpoint_required");
      }
      if (target.searchProvider === "bocha" && !key) throw new LocalRuntimeConfigurationStoreError(400, "web_search_api_key_required");
      try { if (target.searchEndpoint) assertSearchCredentials(options); }
      catch { throw new LocalRuntimeConfigurationStoreError(400, !key ? "web_search_api_key_required" : "web_search_secret_key_required"); }
    }
    return { stored, options, previous };
  }

  async applyDeviceWebSearch(input: LocalWebSearchConfigurationInput): Promise<ResolvedLocalWebSearchConfiguration> {
    const { stored, options, previous } = await this.prepareDeviceWebSearch(input);
    const values: Record<string, string> = {};
    if (options.searchApiKey) values.WEB_SEARCH_API_KEY = options.searchApiKey;
    if (options.searchSecretKey) values.WEB_SEARCH_SECRET_KEY = options.searchSecretKey;
    const secretStorageKey = Object.keys(values).length ? await this.webSearchSecrets.write(values) : null;
    try {
      await this.database.prepare(`INSERT INTO local_web_search_configuration(singleton, configuration_json, secret_storage_key, updated_at)
        VALUES (1, ?, ?, ?) ON CONFLICT(singleton) DO UPDATE SET configuration_json = excluded.configuration_json,
        secret_storage_key = excluded.secret_storage_key, updated_at = excluded.updated_at`).run(JSON.stringify(stored), secretStorageKey, Date.now());
    } catch (error) {
      if (secretStorageKey !== null) await this.webSearchSecrets.remove(secretStorageKey);
      throw error;
    }
    if (previous?.secret_storage_key && previous.secret_storage_key !== secretStorageKey) await this.webSearchSecrets.remove(previous.secret_storage_key).catch(() => undefined);
    return await this.publicWebSearch();
  }

  async deviceMemoryConfiguration(): Promise<ResolvedLocalMemoryConfiguration> {
    return await this.deviceMemory();
  }

  async deviceStorageConfiguration(defaults: LocalRuntimeDeviceStorageInput): Promise<ResolvedLocalRuntimeDeviceStorage> {
    const row = await this.database.prepare(`SELECT workspace_root, upload_storage_root FROM local_device_storage_configuration WHERE singleton = 1`).get() as { workspace_root: string; upload_storage_root: string } | undefined;
    if (row !== undefined) return normalizeDeviceStorage({ workspaceRoot: row.workspace_root, uploadStorageRoot: row.upload_storage_root });
    const storage = normalizeDeviceStorage(defaults); await this.restoreDeviceStorage(storage); return storage;
  }
  async applyDeviceStorage(input: LocalRuntimeDeviceStorageInput): Promise<ResolvedLocalRuntimeDeviceStorage> {
    const storage = normalizeDeviceStorage(input); await this.restoreDeviceStorage(storage); return storage;
  }
  async restoreDeviceStorage(storage: ResolvedLocalRuntimeDeviceStorage): Promise<void> {
    await this.database.prepare(`INSERT INTO local_device_storage_configuration(singleton, updated_at, workspace_root, upload_storage_root)
      VALUES (1, ?, ?, ?) ON CONFLICT(singleton) DO UPDATE SET updated_at = excluded.updated_at,
      workspace_root = excluded.workspace_root, upload_storage_root = excluded.upload_storage_root`).run(Date.now(), storage.workspaceRoot, storage.uploadStorageRoot);
  }

  async applyDeviceMemory(input: LocalRuntimeMemoryConfigurationInput): Promise<void> {
    const memory = normalizeMemoryConfiguration(input);
    await this.assertValidMemoryConfiguration(memory);
    await this.restoreDeviceMemory(memory);
  }

  async restoreDeviceMemory(memory: ResolvedLocalMemoryConfiguration): Promise<void> {
    await this.database.prepare(`
      INSERT INTO local_memory_configuration(singleton, updated_at, memory_enabled, settlement_model_key)
      VALUES (1, ?, ?, ?)
      ON CONFLICT(singleton) DO UPDATE SET updated_at = excluded.updated_at,
        memory_enabled = excluded.memory_enabled, settlement_model_key = excluded.settlement_model_key
    `).run(Date.now(), memory.enabled ? 1 : 0, memory.settlementModelKey ?? null);
  }

  private async deviceMemory(): Promise<ResolvedLocalMemoryConfiguration> {
    const row = await this.database.prepare(`
      SELECT memory_enabled, settlement_model_key FROM local_memory_configuration WHERE singleton = 1
    `).get() as { memory_enabled: number; settlement_model_key: string | null } | undefined;
    return resolvedMemory(row?.memory_enabled === 1, row?.settlement_model_key ?? null);
  }

  private async publicWebSearch(): Promise<ResolvedLocalWebSearchConfiguration> {
    return (await this.webSearchResolution()).configuration;
  }

  private async webSearchResolution(): Promise<{ configuration: ResolvedLocalWebSearchConfiguration; options?: WebToolsOptions }> {
    const row = await this.database.prepare(`SELECT configuration_json, secret_storage_key FROM local_web_search_configuration WHERE singleton = 1`).get() as { configuration_json: string; secret_storage_key: string | null } | undefined;
    if (row === undefined) return { configuration: { enabled: false, credentialConfigured: false } };
    const { enabled, ...target } = JSON.parse(row.configuration_json) as StoredWebSearch;
    const values = row.secret_storage_key === null ? undefined : await this.webSearchSecrets.read(row.secret_storage_key);
    const key = values?.WEB_SEARCH_API_KEY?.trim();
    const signed = target.searchAuth?.kind === "bws-hmac-sha256";
    const secret = signed ? values?.WEB_SEARCH_SECRET_KEY?.trim() : undefined;
    // A saved credential reference is not proof that its secret still exists.
    // Do not load unauthenticated tools or switch providers when a key is lost;
    // preserve the user's configuration and isolate the loss to search.
    const needsKey = row.secret_storage_key !== null || target.searchProvider === "bocha" || effectiveSearchAuth(target).kind !== "none";
    const credentialsMissing = enabled && ((needsKey && !key) || (signed && !secret));
    const configuration: ResolvedLocalWebSearchConfiguration = { enabled, ...target, credentialConfigured: Boolean(key),
      ...(signed ? { secretKeyConfigured: Boolean(secret) } : {}),
      ...(credentialsMissing ? { unavailableReason: "web_search_credentials_missing" } : {}) };
    return { configuration, ...(!enabled || credentialsMissing ? {} : { options: { ...target, ...(key ? { searchApiKey: key } : {}), ...(secret ? { searchSecretKey: secret } : {}) } }) };
  }

  private async assertValidMemoryConfiguration(memory: ResolvedLocalMemoryConfiguration): Promise<void> {
    if (memory.settlementModelKey !== undefined && !memory.settlementModelKey.startsWith("local:")) {
      throw new LocalRuntimeConfigurationStoreError(400, "memory_settlement_model_must_be_local");
    }
    if (memory.enabled && memory.settlementModelKey === undefined) {
      throw new LocalRuntimeConfigurationStoreError(400, "memory_settlement_model_required");
    }
    if (!memory.enabled || this.modelConfigurations === undefined) return;
    const available = await this.modelConfigurations.orderedModelKeys();
    if (!available.includes(memory.settlementModelKey!)) throw new LocalRuntimeConfigurationStoreError(409, "memory_settlement_model_unavailable");
  }

  private async assertValidPackages(packageIds: readonly string[]): Promise<void> {
    for (const packageId of packageIds) {
      const row = await this.database.prepare(`
        SELECT validation_status FROM local_skill_packages WHERE package_id = ?
      `).get(packageId) as { validation_status: string } | undefined;
      if (row === undefined) throw new LocalRuntimeConfigurationStoreError(404, "skill_package_not_found");
      if (row.validation_status !== "valid") throw new LocalRuntimeConfigurationStoreError(409, "skill_package_invalid");
      if (!this.packageRoots.has(packageId)) throw new LocalRuntimeConfigurationStoreError(409, "skill_package_not_available");
    }
  }

  private async skillPackageRow(packageId: string): Promise<SkillPackageRow> {
    const row = await this.database.prepare(`
      SELECT package_id, skill_name, display_name, source_kind, storage_key, manifest_json,
             validation_status, validation_detail, updated_at
      FROM local_skill_packages WHERE package_id = ?
    `).get(packageId) as SkillPackageRow | undefined;
    if (row === undefined) throw new LocalRuntimeConfigurationStoreError(404, "skill_package_not_found");
    return row;
  }

  private async restoreUploadedPackages(): Promise<void> {
    if (this.uploadedPackageRoot === undefined) return;
    const rows = await this.database.prepare(`
      SELECT package_id, storage_key FROM local_skill_packages WHERE source_kind = 'uploaded'
    `).all() as Array<{ package_id: string; storage_key: string }>;
    for (const row of rows) {
      if (!/^uploaded-[0-9a-f]{64}$/.test(row.storage_key)) {
        await this.markPackageUnavailable(row.package_id);
        continue;
      }
      const root = resolve(this.uploadedPackageRoot, row.storage_key);
      const inspection = await inspectSkillPackage(root).catch(() => undefined);
      if (inspection === undefined || row.storage_key !== `uploaded-${inspection.packageHash}`) {
        await this.markPackageUnavailable(row.package_id);
        continue;
      }
      this.packageRoots.set(row.package_id, inspection.root);
      await this.database.prepare(`
        UPDATE local_skill_packages SET validation_status = 'valid', validation_detail = NULL WHERE package_id = ?
      `).run(row.package_id);
    }
  }

  private async markPackageUnavailable(packageId: string): Promise<void> {
    await this.database.prepare(`
      UPDATE local_skill_packages
      SET validation_status = 'invalid', validation_detail = 'skill_package_not_available', updated_at = ?
      WHERE package_id = ?
    `).run(Date.now(), packageId);
  }

  private async upsertDeviceMcpServer(server: LocalRuntimeMcpServerWrite, now: number): Promise<string> {
    const authConfig = nonSecretAuthConfig(server.auth);
    const secretStorageKey = server.auth.kind === "none" ? null : server.auth.secretStorageKey ?? null;
    const id = server.id ?? `local_mcp_${randomUUID()}`;
    await this.database.prepare(`
      INSERT INTO local_device_mcp_servers(
        mcp_server_id, display_name, source_key, transport, url, protocol_version,
        timeout_ms, auth_kind, auth_config_json, secret_storage_key, tool_policy_json, created_at, updated_at
      ) VALUES (?, ?, ?, 'http', ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(mcp_server_id) DO UPDATE SET
        display_name = excluded.display_name, source_key = excluded.source_key, transport = excluded.transport,
        url = excluded.url, protocol_version = excluded.protocol_version, timeout_ms = excluded.timeout_ms,
        auth_kind = excluded.auth_kind, auth_config_json = excluded.auth_config_json,
        secret_storage_key = excluded.secret_storage_key, tool_policy_json = excluded.tool_policy_json,
        updated_at = MAX(local_device_mcp_servers.updated_at+1, excluded.updated_at)
      WHERE display_name IS NOT excluded.display_name OR source_key IS NOT excluded.source_key
        OR url IS NOT excluded.url OR protocol_version IS NOT excluded.protocol_version OR timeout_ms IS NOT excluded.timeout_ms
        OR auth_kind IS NOT excluded.auth_kind OR auth_config_json IS NOT excluded.auth_config_json
        OR secret_storage_key IS NOT excluded.secret_storage_key OR tool_policy_json IS NOT excluded.tool_policy_json
    `).run(
      id,
      server.displayName.trim(),
      server.key.trim(),
      server.url,
      server.protocolVersion ?? null,
      server.timeoutMs ?? null,
      server.auth.kind,
      JSON.stringify(authConfig),
      secretStorageKey,
      JSON.stringify({
        ...(server.toolAllowlist === undefined ? {} : { toolAllowlist: server.toolAllowlist }),
        ...(server.toolBlocklist === undefined ? {} : { toolBlocklist: server.toolBlocklist }),
        ...(server.trust === undefined ? {} : { trust: server.trust }),
        ...(server.aliases === undefined ? {} : { aliases: server.aliases }),
        ...(server.operationCapabilities === undefined ? {} : { operationCapabilities: server.operationCapabilities }),
      }),
      now,
      now,
    );
    return id;
  }

  private async mcpRows(runtimeId: string): Promise<McpServerRow[]> {
    if (this.sharedMcpCatalog) return this.deviceMcpRows();
    return await this.database.prepare(`
      SELECT s.updated_at, s.mcp_server_id, s.display_name, s.source_key, s.transport, s.url, s.protocol_version,
             timeout_ms, auth_kind, auth_config_json, secret_storage_key, tool_policy_json
      FROM local_runtime_mcp_bindings b
      JOIN local_device_mcp_servers s ON s.mcp_server_id = b.mcp_server_id
      WHERE b.runtime_id = ? ORDER BY s.display_name, s.mcp_server_id
    `).all(runtimeId) as McpServerRow[];
  }

  private async deviceMcpRows(): Promise<McpServerRow[]> {
    return await this.database.prepare(`
      SELECT updated_at, mcp_server_id, display_name, source_key, transport, url, protocol_version,
             timeout_ms, auth_kind, auth_config_json, secret_storage_key, tool_policy_json
      FROM local_device_mcp_servers ORDER BY display_name, mcp_server_id
    `).all() as McpServerRow[];
  }

  private async deviceMcpRow(id: string): Promise<McpServerRow | undefined> {
    return await this.database.prepare(`
      SELECT updated_at, mcp_server_id, display_name, source_key, transport, url, protocol_version,
             timeout_ms, auth_kind, auth_config_json, secret_storage_key, tool_policy_json
      FROM local_device_mcp_servers WHERE mcp_server_id = ?
    `).get(id) as McpServerRow | undefined;
  }

  private async assertDeviceMcpServers(ids: readonly string[]): Promise<void> {
    const sourceKeys = new Set<string>();
    for (const id of ids) {
      const server = await this.deviceMcpRow(id);
      if (server === undefined) throw new LocalRuntimeConfigurationStoreError(404, "mcp_server_not_found");
      if (sourceKeys.has(server.source_key)) throw new LocalRuntimeConfigurationStoreError(409, "mcp_server_key_duplicate");
      sourceKeys.add(server.source_key);
    }
  }

  private async insertMcpBinding(runtimeId: string, mcpServerId: string, now: number): Promise<void> {
    await this.database.prepare(`
      INSERT OR IGNORE INTO local_runtime_mcp_bindings(runtime_id, mcp_server_id, created_at) VALUES (?, ?, ?)
    `).run(runtimeId, mcpServerId, now);
  }

  private async resolveMcpServer(row: McpServerRow, environment: Record<string, string | undefined>): Promise<McpServerRegistration> {
    const authConfig = parseRecord(row.auth_config_json, "stored MCP auth config");
    const policy = parseRecord(row.tool_policy_json, "stored MCP tool policy");
    if (Object.hasOwn(policy, "capabilities")) throw new LocalRuntimeConfigurationStoreError(409, "mcp_operation_capability_migration_required");
    const toolAllowlist = optionalNonEmptyStringArray(policy.toolAllowlist, "stored MCP tool allowlist");
    const toolBlocklist = optionalNonEmptyStringArray(policy.toolBlocklist, "stored MCP tool blocklist");
    const registration: Record<string, unknown> = {
      key: row.source_key,
      displayName: row.display_name,
      transport: row.transport,
      url: row.url,
      ...(row.protocol_version === null ? {} : { protocolVersion: row.protocol_version }),
      ...(row.timeout_ms === null ? {} : { timeoutMs: row.timeout_ms }),
      ...(toolAllowlist === undefined ? {} : { toolAllowlist }),
      ...(toolBlocklist === undefined ? {} : { toolBlocklist }),
      ...(policy.trust === undefined ? {} : { trust: policy.trust }),
      ...(policy.aliases === undefined ? {} : { aliases: policy.aliases }),
      ...(policy.operationCapabilities === undefined ? {} : { operationCapabilities: policy.operationCapabilities }),
    };
    if (row.auth_kind === "none") registration.auth = { kind: "none" };
    else {
      if (row.secret_storage_key === null) throw new LocalRuntimeConfigurationStoreError(409, "mcp_credential_not_configured");
      const secret = await this.secretStore.read(row.secret_storage_key);
      if (secret === undefined) throw new LocalRuntimeConfigurationStoreError(409, "mcp_credential_not_configured");
      const prefix = `LOCAL_RUNTIME_MCP_${createHash("sha256").update(row.mcp_server_id).digest("hex").slice(0, 16).toUpperCase()}`;
      if (row.auth_kind === "bearer") {
        environment[`${prefix}_TOKEN`] = requiredSecret(secret, "token");
        registration.auth = { kind: "bearer", tokenEnv: `${prefix}_TOKEN` };
      } else if (row.auth_kind === "api_key_header") {
        const headerName = requiredString(authConfig.headerName, "stored MCP API key header name");
        environment[`${prefix}_API_KEY`] = requiredSecret(secret, "value");
        registration.auth = { kind: "headers_env", headerEnvs: { [headerName]: `${prefix}_API_KEY` } };
      } else if (row.auth_kind === "basic") {
        const username = requiredString(authConfig.username, "stored MCP basic username");
        environment[`${prefix}_AUTHORIZATION`] = `Basic ${Buffer.from(`${username}:${requiredSecret(secret, "password")}`).toString("base64")}`;
        registration.auth = { kind: "headers_env", headerEnvs: { Authorization: `${prefix}_AUTHORIZATION` } };
      } else if (row.auth_kind === "query_parameter") {
        const parameterName = requiredString(authConfig.parameterName, "stored MCP query parameter name");
        environment[`${prefix}_QUERY`] = requiredSecret(secret, "value");
        registration.auth = { kind: "query", name: parameterName, secretEnv: `${prefix}_QUERY` };
      } else {
        const headerNames = requiredStringArray(authConfig.headerNames, "stored MCP custom header names");
        const headerEnvs: Record<string, string> = {};
        for (const [index, headerName] of headerNames.entries()) {
          const environmentKey = `${prefix}_HEADER_${index}`;
          environment[environmentKey] = requiredSecret(secret, headerName);
          headerEnvs[headerName] = environmentKey;
        }
        registration.auth = { kind: "headers_env", headerEnvs };
      }
    }
    return parseMcpServersConfig({ servers: [registration] }, "stored Runtime MCP configuration").servers[0]!;
  }
}

export class LocalRuntimeConfigurationStoreError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

function validateMcpServers(servers: readonly LocalRuntimeMcpServerWrite[], allowMissingCredentials = false): readonly LocalRuntimeMcpServerWrite[] {
  const keys = new Set<string>();
  const namespaces = new Set<string>();
  const normalized: LocalRuntimeMcpServerWrite[] = [];
  for (const server of servers) {
    if (Object.hasOwn(server, "capabilities")) throw new LocalRuntimeConfigurationStoreError(400, "mcp_source_capabilities_retired");
    if (server.displayName.trim().length < 1 || server.displayName.trim().length > 100) throw new LocalRuntimeConfigurationStoreError(400, "mcp_configuration_invalid");
    let endpoint: URL;
    try { endpoint = new URL(server.url); } catch { throw new LocalRuntimeConfigurationStoreError(400, "mcp_configuration_invalid"); }
    if ((endpoint.protocol !== "http:" && endpoint.protocol !== "https:") || endpoint.username !== "" || endpoint.password !== "") {
      throw new LocalRuntimeConfigurationStoreError(400, "mcp_configuration_invalid");
    }
    for (const name of endpoint.searchParams.keys()) {
      if (/(?:token|secret|password|api[-_]?key|auth)/i.test(name)) throw new LocalRuntimeConfigurationStoreError(400, "mcp_secret_must_use_auth_fields");
    }
    const parsed = parseMcpServersConfig({ servers: [{
      key: server.key,
      displayName: server.displayName,
      transport: server.transport,
      url: server.url,
      ...(server.protocolVersion === undefined ? {} : { protocolVersion: server.protocolVersion }),
      ...(server.timeoutMs === undefined ? {} : { timeoutMs: server.timeoutMs }),
      ...(server.toolAllowlist === undefined ? {} : { toolAllowlist: server.toolAllowlist }),
      ...(server.toolBlocklist === undefined ? {} : { toolBlocklist: server.toolBlocklist }),
      ...(server.trust === undefined ? {} : { trust: server.trust }),
      ...(server.aliases === undefined ? {} : { aliases: server.aliases }),
      ...(server.operationCapabilities === undefined ? {} : { operationCapabilities: server.operationCapabilities }),
      auth: { kind: "none" },
    }] }, "Runtime MCP configuration").servers[0]!;
    if (keys.has(parsed.key)) throw new LocalRuntimeConfigurationStoreError(409, "mcp_source_key_conflict");
    const namespace = parsed.key.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
    if (namespaces.has(namespace)) throw new LocalRuntimeConfigurationStoreError(409, "mcp_source_key_conflict");
    keys.add(parsed.key);
    namespaces.add(namespace);
    if (server.auth.kind !== "none") {
      if (server.auth.secretStorageKey === undefined) {
        if (!allowMissingCredentials) throw new LocalRuntimeConfigurationStoreError(400, "mcp_credential_required");
      } else if (server.auth.secretStorageKey.trim().length === 0) throw new LocalRuntimeConfigurationStoreError(400, "mcp_configuration_invalid");
    }
    const { toolAllowlist: _toolAllowlist, toolBlocklist: _toolBlocklist, ...rest } = server;
    normalized.push({
      ...rest,
      ...(parsed.toolAllowlist === undefined || parsed.toolAllowlist.length === 0 ? {} : { toolAllowlist: parsed.toolAllowlist }),
      ...(parsed.toolBlocklist === undefined || parsed.toolBlocklist.length === 0 ? {} : { toolBlocklist: parsed.toolBlocklist }),
    });
  }
  return normalized;
}

function nonSecretAuthConfig(auth: LocalRuntimeMcpServerWrite["auth"]): Record<string, unknown> {
  if (auth.kind === "api_key_header") return { headerName: auth.headerName };
  if (auth.kind === "basic") return { username: auth.username };
  if (auth.kind === "query_parameter") return { parameterName: auth.parameterName };
  if (auth.kind === "custom_headers") return { headerNames: unique(auth.headerNames) };
  return {};
}

function toSkillSummary(row: SkillPackageRow): LocalSkillPackageSummary {
  const manifest = parseRecord(row.manifest_json, "stored Skill manifest");
  const generation = row.active_generation_json === null || row.active_generation_json === undefined
    ? undefined
    : parseRecord(row.active_generation_json, "stored Skill metadata generation");
  const metadataSource = validMetadataSource(row.active_metadata_source)
    ?? validMetadataSource(manifest.metadataSource);
  const generationMethod = validGenerationMethod(row.active_generation_method)
    ?? validGenerationMethod(manifest.metadataGenerationMethod);
  const metadataGenerationStatus = generation?.generationStatus;
  const metadataModelKey = typeof generation?.modelKey === "string"
    ? generation.modelKey
    : typeof manifest.metadataModelKey === "string" ? manifest.metadataModelKey : undefined;
  return {
    packageId: row.package_id,
    skillName: row.skill_name,
    displayName: row.display_name,
    description: typeof manifest.description === "string" ? manifest.description : "",
    sourceKind: row.source_kind,
    validationStatus: row.validation_status,
    ...(row.validation_detail === null ? {} : { validationDetail: row.validation_detail }),
    ...(metadataSource === undefined ? {} : { metadataSource }),
    metadataNeedsReview: generationMethod === "user"
      || metadataSource === "package"
      || manifest.metadataReviewed === true
      ? false
      : metadataSource !== undefined,
    ...(row.metadata_revision === null || row.metadata_revision === undefined ? {} : { metadataRevision: row.metadata_revision }),
    ...(generationMethod === undefined ? {} : { metadataGenerationMethod: generationMethod }),
    ...(metadataGenerationStatus === "not-needed" || metadataGenerationStatus === "completed" || metadataGenerationStatus === "fallback" || metadataGenerationStatus === "failed" ? { metadataGenerationStatus } : {}),
    ...(metadataModelKey === undefined ? {} : { metadataModelKey }),
    updatedAt: row.updated_at,
  };
}

function validMetadataSource(value: unknown): LocalSkillPackageSummary["metadataSource"] | undefined {
  return value === "package" || value === "legacy-frontmatter" || value === "detected" ? value : undefined;
}

function validGenerationMethod(value: unknown): LocalSkillPackageSummary["metadataGenerationMethod"] | undefined {
  return value === "none"
    || value === "legacy-projection"
    || value === "deterministic"
    || value === "model"
    || value === "deterministic+model"
    || value === "user"
    ? value
    : undefined;
}

function userMetadataFields(): Readonly<Record<string, LocalSkillMetadataField>> {
  const editable = { origin: "user" as const, editable: true, evidence: [] as readonly string[] };
  const readonlyField = { origin: "user" as const, editable: false, evidence: [] as readonly string[] };
  return {
    "activation.semanticTags": editable,
    "activation.intentExamples": editable,
    "workflow.roles": editable,
    "workflow.artifactKinds": editable,
    "workflow.sourceKinds": editable,
    "workflow.qaKinds": editable,
    "workflow.requiredSkills": editable,
    "requirements.python.version": editable,
    "requirements.python.packages": editable,
    "requirements.python.files": editable,
    "requirements.commands": editable,
    "requirements.environment": editable,
    "requirements.mcpServers": editable,
    "identity.name": readonlyField,
    "identity.description": readonlyField,
  };
}

function toPublicMcpServer(row: McpServerRow): LocalRuntimeMcpServerConfiguration {
  const authConfig = parseRecord(row.auth_config_json, "stored MCP auth config");
  const policy = parseRecord(row.tool_policy_json, "stored MCP tool policy");
    if (Object.hasOwn(policy, "capabilities")) throw new LocalRuntimeConfigurationStoreError(409, "mcp_operation_capability_migration_required");
  const toolAllowlist = optionalNonEmptyStringArray(policy.toolAllowlist, "stored MCP tool allowlist");
  const toolBlocklist = optionalNonEmptyStringArray(policy.toolBlocklist, "stored MCP tool blocklist");
  const credentialConfigured = row.secret_storage_key !== null;
  const auth: LocalRuntimeMcpAuthentication = row.auth_kind === "none"
    ? { kind: "none" }
    : row.auth_kind === "bearer"
      ? { kind: "bearer", credentialConfigured }
      : row.auth_kind === "api_key_header"
        ? { kind: "api_key_header", headerName: requiredString(authConfig.headerName, "stored MCP API key header name"), credentialConfigured }
        : row.auth_kind === "basic"
          ? { kind: "basic", username: requiredString(authConfig.username, "stored MCP basic username"), credentialConfigured }
          : row.auth_kind === "query_parameter"
            ? { kind: "query_parameter", parameterName: requiredString(authConfig.parameterName, "stored MCP query parameter name"), credentialConfigured }
            : { kind: "custom_headers", headerNames: requiredStringArray(authConfig.headerNames, "stored MCP custom header names"), credentialConfigured };
  return {
    id: row.mcp_server_id,
    displayName: row.display_name,
    key: row.source_key,
    transport: row.transport,
    url: row.url,
    ...(row.protocol_version === null ? {} : { protocolVersion: row.protocol_version }),
    ...(row.timeout_ms === null ? {} : { timeoutMs: row.timeout_ms }),
    auth,
    ...(toolAllowlist === undefined ? {} : { toolAllowlist }),
    ...(toolBlocklist === undefined ? {} : { toolBlocklist }),
    ...(policy.trust === undefined ? {} : { trust: policy.trust === "trusted" ? "trusted" as const : "untrusted" as const }),
    ...(policy.aliases === undefined ? {} : { aliases: requiredStringArray(policy.aliases, "stored MCP aliases") }),
    ...(policy.operationCapabilities === undefined ? {} : { operationCapabilities: policy.operationCapabilities as NonNullable<McpServerRegistration["operationCapabilities"]> }),
  };
}

function parseRecord(raw: string, label: string): Record<string, unknown> {
  const value = JSON.parse(raw) as unknown;
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) throw new TypeError(`${label} must be a non-empty string`);
  return value;
}

function optionalNonEmptyStringArray(value: unknown, label: string): readonly string[] | undefined {
  if (value === undefined) return undefined;
  const values = requiredStringArray(value, label);
  return values.length === 0 ? undefined : values;
}

function requiredStringArray(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.length === 0)) throw new TypeError(`${label} must be a string array`);
  return value as readonly string[];
}

function requiredSecret(secret: Readonly<Record<string, string>>, name: string): string {
  const value = secret[name];
  if (value === undefined || value.length === 0) throw new LocalRuntimeConfigurationStoreError(409, "mcp_credential_not_configured");
  return value;
}

function unique(values: readonly string[]): readonly string[] {
  const result = [...new Set(values)];
  if (result.some((value) => typeof value !== "string" || value.trim().length === 0)) throw new LocalRuntimeConfigurationStoreError(400, "runtime_configuration_invalid");
  if (result.length !== values.length) throw new LocalRuntimeConfigurationStoreError(409, "runtime_configuration_duplicate_value");
  return result;
}

function normalizeMemoryConfiguration(input: LocalRuntimeMemoryConfigurationInput | undefined): ResolvedLocalMemoryConfiguration {
  const enabled = input?.enabled === true;
  const settlementModelKey = input?.settlementModelKey?.trim();
  if (input !== undefined && input.enabled !== undefined && typeof input.enabled !== "boolean") {
    throw new LocalRuntimeConfigurationStoreError(400, "memory_configuration_invalid");
  }
  if (settlementModelKey !== undefined && (settlementModelKey.length === 0 || settlementModelKey.length > 200)) {
    throw new LocalRuntimeConfigurationStoreError(400, "memory_configuration_invalid");
  }
  if (!enabled && settlementModelKey !== undefined) {
    throw new LocalRuntimeConfigurationStoreError(400, "memory_model_requires_memory_enabled");
  }
  return { enabled, ...(settlementModelKey === undefined ? {} : { settlementModelKey }) };
}

function resolvedMemory(enabled: boolean, settlementModelKey: string | null): ResolvedLocalMemoryConfiguration {
  return { enabled, ...(settlementModelKey === null ? {} : { settlementModelKey }) };
}

function legacyEnvironmentValue(environment: Readonly<Record<string, string | undefined>>, name: string): string | undefined {
  const value = environment[name];
  return value === undefined || value.trim().length === 0 ? undefined : value;
}
