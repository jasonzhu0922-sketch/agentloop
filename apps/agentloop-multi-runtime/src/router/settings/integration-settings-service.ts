import { selectMcpServers } from "@zhujun/agentloop-agent";
import { canonicalWebSearchConnection, migrateLegacyWebSearch } from "../../shared/web-search-configuration.ts";
import type { IntegrationProbePayload } from "../../shared/integration-probe-contracts.ts";
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { MCP_HTTP_PROTOCOL_VERSIONS, DEFAULT_SEARCH_REQUEST, DEFAULT_SEARCH_RESPONSE, effectiveSearchAuth, assertSearchCredentials, parseMcpServersConfig, migrateOperationCapabilities as migrateCapabilityDocument, type SqlConnection, type McpServerRegistration } from "@zhujun/agentloop";
import type { AgentRegistry } from "../../platform/registry.ts";
import { canonicalJson, PlatformError } from "../../platform/contracts.ts";
import type { IntegrationConfiguration, PlatformMcpServer, PlatformWebSearch, HostIntegrationConfiguration } from "../../shared/integration-contracts.ts";
import { parseMcpRequestHeaders, validHeaderValue } from "../../shared/mcp-request-headers.ts";

type Stored = { serverRevisions?: Record<string,number>; revision: number; updatedAt: number; iv: string; tag: string; ciphertext: string };
const kind = "platform-integrations", id = "current";
const invalid = () => new PlatformError("invalid_integration_settings", 400);
function object(value: unknown): Record<string, any> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  return value as Record<string, any>;
}
function only(value: Record<string, any>, keys: string[]) { if (Object.keys(value).some(key => !keys.includes(key))) throw invalid(); }
function endpoint(value: unknown): string {
  if (typeof value !== "string" || value.length > 4096) throw invalid();
  let url: URL; try { url = new URL(value); } catch { throw invalid(); }
  // Credentials belong to the separate encrypted field, never URL/history/tool provenance.
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw invalid();
  return url.toString();
}
function secret(value: unknown): string | undefined {
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string" || !value.trim() || value.length > 4096 || /[\r\n]/.test(value)) throw invalid();
  return value.trim();
}
export class IntegrationSettingsService {
  private readonly database: SqlConnection;
  private readonly registry: AgentRegistry;
  private readonly key: Buffer;
  constructor(database: SqlConnection, registry: AgentRegistry, key: Buffer) {
    this.database = database; this.registry = registry; this.key = key;
    if (key.length !== 32) throw new Error("integration_key_invalid");
  }
  private async decodeStored(): Promise<{ stored?: Stored; configuration: IntegrationConfiguration }> {
    const stored = await this.registry.get<Stored>(kind, id);
    if (!stored) return { configuration: {} };
    try {
      const cipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(stored.iv, "base64"));
      cipher.setAAD(Buffer.from(kind)); cipher.setAuthTag(Buffer.from(stored.tag, "base64"));
      return { stored, configuration: JSON.parse(Buffer.concat([cipher.update(Buffer.from(stored.ciphertext, "base64")), cipher.final()]).toString("utf8")) };
    } catch { throw new PlatformError("integration_credentials_unavailable", 503); }
  }
  private async read() {
    const current = await this.decodeStored();
    if (current.configuration.webSearch && Object.hasOwn(current.configuration.webSearch, "searchProvider")) throw new PlatformError("web_search_configuration_migration_required", 409);
    if (current.configuration.mcpServers?.some(server => Object.hasOwn(server, "capabilities"))) throw new PlatformError("mcp_operation_capability_migration_required", 409);
    return current;
  }
  /** Explicit administrative conversion, never an execution-time fallback. */
  async migrateOperationCapabilities(bindings: Readonly<Record<string, Parameters<typeof migrateCapabilityDocument>[1]>>, actor: string) {
    let changed = false;
    await this.database.transaction(async () => {
      if (this.database.dialect === "postgres") await this.database.prepare("SELECT pg_advisory_xact_lock(hashtext(?))").get(kind);
      const { stored, configuration } = await this.decodeStored();
      const servers = configuration.mcpServers?.map(server => normalizeMcpServer(migrateCapabilityDocument(server, bindings[server.key]), server));
      const next = { ...configuration, ...(servers === undefined ? {} : { mcpServers: servers }) };
      if (canonicalJson(next) === canonicalJson(configuration)) return;
      await this.persistConfiguration(next, configuration, stored, actor, "integrations.operation_capability_migration");
      changed = true;
    });
    return { changed, ...(await this.adminSnapshot()) };
  }
  /** One-time stored configuration conversion; no legacy read path is retained. */
  async migrateWebSearchConfiguration(override?: { expectedRevision: number; expectedEndpoint: string;
    searchRequest?: PlatformWebSearch["searchRequest"]; searchResponse?: PlatformWebSearch["searchResponse"] }) {
    let changed = false;
    await this.database.transaction(async () => {
      if (this.database.dialect === "postgres") await this.database.prepare("SELECT pg_advisory_xact_lock(hashtext(?))").get(kind);
      const { stored, configuration } = await this.decodeStored(), search = configuration.webSearch;
      if (!search) return;
      if (override && (stored?.revision !== override.expectedRevision || search.searchEndpoint !== override.expectedEndpoint)) throw new PlatformError("integration_settings_revision_conflict", 409);
      if (!Object.hasOwn(search, "searchProvider") && !override) return;
      const converted = migrateLegacyWebSearch(search);
      const next = normalizeWebSearch({ ...converted,
        ...(override?.searchRequest ? { searchRequest: override.searchRequest } : {}),
        ...(override?.searchResponse ? { searchResponse: override.searchResponse } : {}) });
      if (canonicalJson(next) === canonicalJson(search)) return;
      await this.persistConfiguration({ ...configuration, webSearch: next }, configuration, stored, "search-configuration-migration", "integrations.web_search_migration");
      changed = true;
    });
    return { changed };
  }
  private async persistConfiguration(next: IntegrationConfiguration, previous: IntegrationConfiguration, stored: Stored | undefined, actor: string, auditEvent = "integrations.update") {
    const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", this.key, iv); cipher.setAAD(Buffer.from(kind));
    const ciphertext = Buffer.concat([cipher.update(canonicalJson(next), "utf8"), cipher.final()]);
    const serverRevisions = Object.fromEntries((next.mcpServers ?? []).map(server => {
      const before = previous.mcpServers?.find(item => item.key === server.key);
      return [server.key, before && canonicalJson(before) === canonicalJson(server)
        ? stored?.serverRevisions?.[server.key] ?? stored!.revision : (stored?.revision ?? 0) + 1];
    }));
    const saved: Stored = { serverRevisions, revision: (stored?.revision ?? 0) + 1, updatedAt: Date.now(), iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), ciphertext: ciphertext.toString("base64") };
    if (stored) {
      const result = await this.database.prepare("UPDATE mr_platform_records SET payload = ? WHERE kind = ? AND id = ? AND payload = ?").run(canonicalJson(saved), kind, id, canonicalJson(stored));
      if (Number(result.changes) !== 1) throw new PlatformError("integration_settings_revision_conflict", 409);
    } else {
      try { await this.database.prepare("INSERT INTO mr_platform_records(kind,id,payload) VALUES (?,?,?)").run(kind, id, canonicalJson(saved)); }
      catch (error) { if (["23505", "ER_DUP_ENTRY", "ERR_SQLITE_ERROR"].includes(String((error as { code?: string }).code))) throw new PlatformError("integration_settings_revision_conflict", 409); throw error; }
    }
    await this.registry.put("integration-index", id, { mcpServers: (next.mcpServers ?? []).map(({ key, displayName, enabled }) => ({ key, displayName, enabled })) });
    await this.registry.audit(actor, auditEvent, "integrations", { revision: saved.revision, mcpCount: next.mcpServers?.length, webSearchEnabled: next.webSearch?.enabled });
  }
  async adminSnapshot() {
    const { stored, configuration } = await this.read();
    return { revision: stored?.revision ?? 0, updatedAt: stored?.updatedAt,
      mcpProtocolVersions: MCP_HTTP_PROTOCOL_VERSIONS,
      searchDefaults: { request: DEFAULT_SEARCH_REQUEST, response: DEFAULT_SEARCH_RESPONSE },
      mcpConfigured: configuration.mcpServers !== undefined,
      mcpServers: (configuration.mcpServers ?? []).map(({ secret, ...server }) => ({ ...server, credentialConfigured: !!secret })),
      webSearch: configuration.webSearch ? (({ searchApiKey, searchSecretKey, ...search }) => ({ ...search,
        credentialConfigured: !!searchApiKey && (effectiveSearchAuth(search).kind !== "bws-hmac-sha256" || !!searchSecretKey),
        ...(effectiveSearchAuth(search).kind === "bws-hmac-sha256" ? { secretKeyConfigured: !!searchSecretKey } : {}) }))(configuration.webSearch) : undefined };
  }
  async save(body: unknown, actor: string) {
    const input = object(body); only(input, ["expectedRevision", "mcpServers", "webSearch"]);
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0 || input.mcpServers === undefined && input.webSearch === undefined) throw invalid();
    await this.database.transaction(async () => {
      if (this.database.dialect === "postgres") await this.database.prepare("SELECT pg_advisory_xact_lock(hashtext(?))").get(kind);
      const { stored, configuration: prior } = await this.read();
      if ((stored?.revision ?? 0) !== input.expectedRevision) throw new PlatformError("integration_settings_revision_conflict", 409);
      const next: IntegrationConfiguration = { ...prior };
      if (input.mcpServers !== undefined) {
        if (!Array.isArray(input.mcpServers) || input.mcpServers.length > 128) throw invalid();
        const keys = new Set<string>(), namespaces = new Set<string>();
        next.mcpServers = input.mcpServers.map((raw: unknown): PlatformMcpServer => {
          const source = object(raw);
          if (typeof source.key !== "string") throw invalid();
          const namespace = source.key.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
          if (keys.has(source.key) || namespaces.has(namespace)) throw invalid();
          const parsed = normalizeMcpServer(source, prior.mcpServers?.find(server => server.key === source.key));
          keys.add(parsed.key); namespaces.add(namespace); return parsed;
        });
      }
      if (input.webSearch !== undefined) next.webSearch = normalizeWebSearch(input.webSearch, prior.webSearch);
      await this.persistConfiguration(next, prior, stored, actor);
    });
    return this.adminSnapshot();
  }
  /** Resolve draft credentials exactly like save, but never publish, audit or bump revision. */
  async resolveProbe(body: unknown): Promise<IntegrationProbePayload> {
    const input = object(body); only(input, ["expectedRevision", "runtimeId", "kind", "serverKey", "server", "webSearch", "query"]);
    const { stored, configuration } = await this.read();
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) throw invalid();
    if ((stored?.revision ?? 0) !== input.expectedRevision) throw new PlatformError("integration_settings_revision_conflict", 409);
    if (input.kind === "mcp") {
      if (input.webSearch !== undefined || input.query !== undefined || (input.serverKey === undefined) === (input.server === undefined)) throw invalid();
      const raw = input.serverKey === undefined ? object(input.server) : configuration.mcpServers?.find(server => server.key === input.serverKey);
      if (!raw) throw new PlatformError("unknown_mcp_server", 404);
      return { kind: "mcp", server: materializeServer(normalizeMcpServer(raw, configuration.mcpServers?.find(server => server.key === raw.key))) };
    }
    if (input.kind !== "search" || input.server !== undefined || input.serverKey !== undefined) throw invalid();
    const search = input.webSearch === undefined ? configuration.webSearch : object(input.webSearch);
    if (!search || typeof (input.query ?? "AgentLoop") !== "string" || !(input.query ?? "AgentLoop").trim() || (input.query ?? "AgentLoop").length > 512) throw invalid();
    return { kind: "search", search: normalizeWebSearch({ ...search, enabled: true }, configuration.webSearch), query: (input.query ?? "AgentLoop").trim() };
  }
  async forHost(agentId: string, accessOnly = false, headerBindingsSupported = false, searchHttpSupported = false): Promise<HostIntegrationConfiguration> {
    const { stored, configuration } = await this.read();
    const search = configuration.webSearch;
    if (!accessOnly && search?.enabled && !searchHttpSupported && (search.searchEndpoint || search.searchEngine || search.searchAuth || search.searchRequest || search.searchResponse || search.searchSecretKey)) throw new PlatformError("web_search_host_upgrade_required", 409);
    const settings = await this.registry.agentSettings(agentId);
    const enabled = (configuration.mcpServers ?? []).filter(server => server.enabled);
    const registrations = selectMcpServers(enabled.map(materializeServer), settings.mcpBindings ?? []);
    const servers = enabled.filter(server => registrations.some(item => item.key === server.key));
    const dynamic = servers?.filter(server => server.requestHeaders?.some(header => header.source === "userAttribute")) ?? [];
    if (!accessOnly && dynamic.length && !headerBindingsSupported) throw new PlatformError("mcp_header_bindings_host_upgrade_required", 409);
    const stamp = (value: unknown) => createHmac("sha256", this.key).update(canonicalJson(value)).digest("hex");
    const stamps: Record<string, string> = {};
    for (const server of servers ?? []) stamps[`mcp:${server.key}`] = stamp([agentId, settings.revision, stored?.serverRevisions?.[server.key] ?? stored?.revision, server, registrations.find(r=>r.key===server.key)?.toolAllowlist ?? "*"]);
    if (configuration.webSearch?.enabled) stamps.web_search = stamp(configuration.webSearch);
    return { schema: "agentloop.hostIntegrations/v1", revision: stored?.revision ?? 0, stamps,
      ...(!accessOnly ? { mcpServers: registrations } : {}),
      ...(!accessOnly && dynamic.length ? { mcpRequestHeaders: Object.fromEntries(dynamic.map(server => [server.key, server.requestHeaders!])) } : {}),
      ...(!accessOnly && configuration.webSearch ? { webSearch: configuration.webSearch } : {}) };
  }
  async executionHeaders(agentId: string, serverKey: string, expectedStamp: string, attributes: { userId: string; email?: string; userNumber?: string }, lookup?: () => Promise<{email?:string;userNumber?:string}>) {
    const current = await this.forHost(agentId, false, true, true);
    if (current.stamps[`mcp:${serverKey}`] !== expectedStamp) throw new PlatformError("integration_changed_or_revoked_restart_host", 403);
    const headers: Record<string, string> = {};
    const bindings = current.mcpRequestHeaders?.[serverKey] ?? [];
    if (lookup && bindings.some(b=>b.source === "userAttribute" && b.attribute !== "userId"))
      attributes = {...await lookup(), userId:attributes.userId};
    for (const binding of bindings) {
      if (binding.source === "static") continue;
      const value = attributes[binding.attribute];
      if (!validHeaderValue(value)) throw new PlatformError(`mcp_user_attribute_missing:${binding.attribute}`, 422);
      headers[binding.name] = value;
    }
    return headers;
  }
}
function materializeServer(server: PlatformMcpServer): McpServerRegistration {
  const auth = server.authKind === "none" ? { kind: "none" as const } : server.authKind === "bearer" ? { kind: "custom_headers" as const, headers: { Authorization: `Bearer ${server.secret}` } }
    : server.authKind === "api_key_header" ? { kind: "api_key_header" as const, headerName: server.authName!, value: server.secret! }
    : { kind: "query_parameter" as const, parameterName: server.authName!, value: server.secret! };
  return { key: server.key, displayName: server.displayName, transport: "http", url: server.url, auth, trust: server.trust,
    ...(server.requestHeaders?.some(header => header.source === "static") ? { headers: Object.fromEntries(server.requestHeaders.filter(header => header.source === "static").map(header => [header.name, header.source === "static" ? header.value : ""])) } : {}),
    ...(server.protocolVersion === undefined ? {} : { protocolVersion: server.protocolVersion }),
    ...(server.timeoutMs === undefined ? {} : { timeoutMs: server.timeoutMs }),
    ...(server.aliases === undefined ? {} : { aliases: server.aliases }),
    ...(server.operationCapabilities === undefined ? {} : { operationCapabilities: server.operationCapabilities }) };
}

/** Validate using the loader's public contract, before encryption can hide a malformed declaration. */
function parseMcpMetadata(server: Record<string, any>, previous?: PlatformMcpServer): Pick<PlatformMcpServer, "transport" | "protocolVersion" | "timeoutMs" | "aliases" | "operationCapabilities"> {
  const protocolVersion = server.protocolVersion === null || server.protocolVersion === "" ? undefined : server.protocolVersion ?? previous?.protocolVersion;
  const timeoutMs = server.timeoutMs === null ? undefined : server.timeoutMs ?? previous?.timeoutMs;
  const aliases = server.aliases === undefined ? previous?.aliases : server.aliases;
  const operationCapabilities = server.operationCapabilities === undefined ? previous?.operationCapabilities : server.operationCapabilities;
  try {
    if (protocolVersion !== undefined && !MCP_HTTP_PROTOCOL_VERSIONS.includes(protocolVersion)) throw invalid();
    if (server.transport !== undefined && server.transport !== "http") throw invalid();
    if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3_600_000)) throw invalid();
    const strings = (value: unknown) => {
      if (!Array.isArray(value) || value.length > 128 || value.some(item => typeof item !== "string" || !item.trim() || item.length > 160)) throw invalid();
    };
    if (aliases !== undefined) strings(aliases);

    const parsed = parseMcpServersConfig({ servers: [{ key: server.key, transport: "http", url: server.url,
      ...(protocolVersion === undefined ? {} : { protocolVersion }), ...(timeoutMs === undefined ? {} : { timeoutMs }), ...(aliases === undefined ? {} : { aliases }), ...(operationCapabilities === undefined ? {} : { operationCapabilities }) }] }).servers[0]!;
    return { ...(server.transport === undefined && previous?.transport === undefined ? {} : { transport: "http" }),
      ...(parsed.protocolVersion === undefined ? {} : { protocolVersion: parsed.protocolVersion }),
      ...(parsed.timeoutMs === undefined ? {} : { timeoutMs: parsed.timeoutMs }),
      ...(parsed.aliases === undefined ? {} : { aliases: parsed.aliases }),
      ...(parsed.operationCapabilities === undefined ? {} : { operationCapabilities: parsed.operationCapabilities }) };
  } catch { throw new PlatformError("invalid_mcp_metadata", 400); }
}

function normalizeMcpServer(raw: unknown, previous?: PlatformMcpServer): PlatformMcpServer {
  const server = object(raw); only(server, ["key", "displayName", "url", "enabled", "authKind", "authName", "secret", "trust", "transport", "protocolVersion", "timeoutMs", "aliases", "operationCapabilities", "requestHeaders"]);
  if (typeof server.key !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(server.key)
    || typeof server.displayName !== "string" || !server.displayName.trim() || server.displayName.length > 160 || typeof server.enabled !== "boolean"
    || !["none", "bearer", "api_key_header", "query_parameter"].includes(server.authKind) || !["trusted", "untrusted"].includes(server.trust)) throw invalid();
  const url = endpoint(server.url), named = ["api_key_header", "query_parameter"].includes(server.authKind);
  if (named && (typeof server.authName !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(server.authName))) throw invalid();
  const metadata = parseMcpMetadata(server, previous);
  let requestHeaders;
  try { requestHeaders = server.requestHeaders === undefined ? previous?.requestHeaders : parseMcpRequestHeaders(server.requestHeaders); }
  catch { throw new PlatformError("invalid_mcp_request_headers", 400); }
  if (requestHeaders?.some(header => server.authKind === "api_key_header" && header.name.toLowerCase() === server.authName.toLowerCase())) throw new PlatformError("invalid_mcp_request_headers", 400);
  const sameTarget = previous?.url === url && previous.authKind === server.authKind && previous.authName === (named ? server.authName : undefined);
  const value = server.authKind === "none" ? undefined : secret(server.secret) ?? (sameTarget ? previous?.secret : undefined);
  if (server.authKind !== "none" && !value) throw new PlatformError("integration_credential_required", 400);
  return { key: server.key, displayName: server.displayName.trim(), url, ...metadata, enabled: server.enabled, authKind: server.authKind, trust: server.trust,
    ...(requestHeaders === undefined ? {} : { requestHeaders }),
    ...(named ? { authName: server.authName } : {}), ...(value ? { secret: value } : {}) };
}
function normalizeWebSearch(raw: unknown, previous?: PlatformWebSearch): PlatformWebSearch {
  const { enabled, ...connection } = object(raw);
  if (typeof enabled !== "boolean") throw invalid();
  let parsed;
  try { parsed = canonicalWebSearchConnection(connection); } catch { throw invalid(); }
  const auth = effectiveSearchAuth(parsed);
  const sameTarget = previous !== undefined && previous.searchEndpoint === parsed.searchEndpoint
    && canonicalJson(effectiveSearchAuth(previous)) === canonicalJson(auth);
  const key = auth.kind === "none" ? undefined : secret(parsed.searchApiKey) ?? (sameTarget ? previous?.searchApiKey : undefined);
  const sk = auth.kind !== "bws-hmac-sha256" ? undefined : secret(parsed.searchSecretKey) ?? (sameTarget ? previous?.searchSecretKey : undefined);
  const { searchApiKey: _key, searchSecretKey: _sk, ...metadata } = parsed;
  const result: PlatformWebSearch = { ...metadata, enabled, searchAuth: auth,
    ...(key ? { searchApiKey: key } : {}), ...(sk ? { searchSecretKey: sk } : {}) };
  if (enabled) {
    try { assertSearchCredentials(result); } catch { throw new PlatformError("integration_credential_required", 400); }
  }
  return result;
}
