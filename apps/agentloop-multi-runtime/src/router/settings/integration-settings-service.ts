import type { IntegrationProbePayload } from "../../shared/integration-probe-contracts.ts";
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { MCP_HTTP_PROTOCOL_VERSIONS, parseMcpServersConfig, type SqlConnection, type McpServerRegistration } from "@zhujun/agentloop";
import type { AgentRegistry } from "../../platform/registry.ts";
import { canonicalJson, PlatformError } from "../../platform/contracts.ts";
import type { IntegrationConfiguration, PlatformMcpServer, PlatformWebSearch, HostIntegrationConfiguration } from "../../shared/integration-contracts.ts";

type Stored = { revision: number; updatedAt: number; iv: string; tag: string; ciphertext: string };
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
  private async read(): Promise<{ stored?: Stored; configuration: IntegrationConfiguration }> {
    const stored = await this.registry.get<Stored>(kind, id);
    if (!stored) return { configuration: {} };
    try {
      const cipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(stored.iv, "base64"));
      cipher.setAAD(Buffer.from(kind)); cipher.setAuthTag(Buffer.from(stored.tag, "base64"));
      return { stored, configuration: JSON.parse(Buffer.concat([cipher.update(Buffer.from(stored.ciphertext, "base64")), cipher.final()]).toString("utf8")) };
    } catch { throw new PlatformError("integration_credentials_unavailable", 503); }
  }
  async adminSnapshot() {
    const { stored, configuration } = await this.read();
    return { revision: stored?.revision ?? 0, updatedAt: stored?.updatedAt,
      mcpProtocolVersions: MCP_HTTP_PROTOCOL_VERSIONS,
      mcpConfigured: configuration.mcpServers !== undefined,
      mcpServers: (configuration.mcpServers ?? []).map(({ secret, ...server }) => ({ ...server, credentialConfigured: !!secret })),
      webSearch: configuration.webSearch ? (({ searchApiKey, ...search }) => ({ ...search, credentialConfigured: !!searchApiKey }))(configuration.webSearch) : undefined };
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
      const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", this.key, iv); cipher.setAAD(Buffer.from(kind));
      const ciphertext = Buffer.concat([cipher.update(canonicalJson(next), "utf8"), cipher.final()]);
      const saved: Stored = { revision: (stored?.revision ?? 0) + 1, updatedAt: Date.now(), iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), ciphertext: ciphertext.toString("base64") };
      if (stored) {
        const result = await this.database.prepare("UPDATE mr_platform_records SET payload = ? WHERE kind = ? AND id = ? AND payload = ?").run(canonicalJson(saved), kind, id, canonicalJson(stored));
        if (Number(result.changes) !== 1) throw new PlatformError("integration_settings_revision_conflict", 409);
      } else {
        try { await this.database.prepare("INSERT INTO mr_platform_records(kind,id,payload) VALUES (?,?,?)").run(kind, id, canonicalJson(saved)); }
        catch (error) { if (["23505", "ER_DUP_ENTRY", "ERR_SQLITE_ERROR"].includes(String((error as { code?: string }).code))) throw new PlatformError("integration_settings_revision_conflict", 409); throw error; }
      }
      await this.registry.put("integration-index", id, { mcpServers: (next.mcpServers ?? []).map(({ key, displayName, enabled }) => ({ key, displayName, enabled })) });
      await this.registry.audit(actor, "integrations.update", "integrations", { revision: saved.revision, mcpCount: next.mcpServers?.length, webSearchEnabled: next.webSearch?.enabled });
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
  async forHost(agentId: string, accessOnly = false): Promise<HostIntegrationConfiguration> {
    const { stored, configuration } = await this.read();
    const selected = new Set((await this.registry.agentSettings(agentId)).mcpServerKeys ?? []);
    const servers = configuration.mcpServers?.filter(server => server.enabled && selected.has(server.key));
    const stamp = (value: unknown) => createHmac("sha256", this.key).update(canonicalJson(value)).digest("hex");
    const stamps: Record<string, string> = {};
    for (const server of servers ?? []) stamps[`mcp:${server.key}`] = stamp(server);
    if (configuration.webSearch?.enabled) stamps.web_search = stamp(configuration.webSearch);
    return { schema: "agentloop.hostIntegrations/v1", revision: stored?.revision ?? 0, stamps,
      ...(!accessOnly && servers ? { mcpServers: servers.map(materializeServer) } : {}),
      ...(!accessOnly && configuration.webSearch ? { webSearch: configuration.webSearch } : {}) };
  }
}
function materializeServer(server: PlatformMcpServer): McpServerRegistration {
  const auth = server.authKind === "none" ? { kind: "none" as const } : server.authKind === "bearer" ? { kind: "custom_headers" as const, headers: { Authorization: `Bearer ${server.secret}` } }
    : server.authKind === "api_key_header" ? { kind: "api_key_header" as const, headerName: server.authName!, value: server.secret! }
    : { kind: "query_parameter" as const, parameterName: server.authName!, value: server.secret! };
  return { key: server.key, displayName: server.displayName, transport: "http", url: server.url, auth, trust: server.trust,
    ...(server.protocolVersion === undefined ? {} : { protocolVersion: server.protocolVersion }),
    ...(server.timeoutMs === undefined ? {} : { timeoutMs: server.timeoutMs }),
    ...(server.aliases === undefined ? {} : { aliases: server.aliases }),
    ...(server.capabilities === undefined ? {} : { capabilities: server.capabilities }) };
}

/** Validate using the loader's public contract, before encryption can hide a malformed declaration. */
function parseMcpMetadata(server: Record<string, any>, previous?: PlatformMcpServer): Pick<PlatformMcpServer, "transport" | "protocolVersion" | "timeoutMs" | "aliases" | "capabilities"> {
  const protocolVersion = server.protocolVersion === null || server.protocolVersion === "" ? undefined : server.protocolVersion ?? previous?.protocolVersion;
  const timeoutMs = server.timeoutMs === null ? undefined : server.timeoutMs ?? previous?.timeoutMs;
  const aliases = server.aliases === undefined ? previous?.aliases : server.aliases;
  const capabilities = server.capabilities === undefined ? previous?.capabilities : server.capabilities;
  try {
    if (protocolVersion !== undefined && !MCP_HTTP_PROTOCOL_VERSIONS.includes(protocolVersion)) throw invalid();
    if (server.transport !== undefined && server.transport !== "http") throw invalid();
    if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3_600_000)) throw invalid();
    const strings = (value: unknown) => {
      if (!Array.isArray(value) || value.length > 128 || value.some(item => typeof item !== "string" || !item.trim() || item.length > 160)) throw invalid();
    };
    if (aliases !== undefined) strings(aliases);
    if (capabilities !== undefined) {
      if (!Array.isArray(capabilities) || capabilities.length > 128) throw invalid();
      for (const raw of capabilities) {
        const capability = object(raw);
        only(capability, ["id", "category", "label", "description", "producesEvidenceKinds", "sourceKinds"]);
        if (capability.producesEvidenceKinds !== undefined) strings(capability.producesEvidenceKinds);
        if (capability.sourceKinds !== undefined) strings(capability.sourceKinds);
      }
    }
    const parsed = parseMcpServersConfig({ servers: [{ key: server.key, transport: "http", url: server.url,
      ...(protocolVersion === undefined ? {} : { protocolVersion }), ...(timeoutMs === undefined ? {} : { timeoutMs }), ...(aliases === undefined ? {} : { aliases }), ...(capabilities === undefined ? {} : { capabilities }) }] }).servers[0]!;
    return { ...(server.transport === undefined && previous?.transport === undefined ? {} : { transport: "http" }),
      ...(parsed.protocolVersion === undefined ? {} : { protocolVersion: parsed.protocolVersion }),
      ...(parsed.timeoutMs === undefined ? {} : { timeoutMs: parsed.timeoutMs }),
      ...(parsed.aliases === undefined ? {} : { aliases: parsed.aliases }),
      ...(parsed.capabilities === undefined ? {} : { capabilities: parsed.capabilities }) };
  } catch { throw new PlatformError("invalid_mcp_metadata", 400); }
}

function normalizeMcpServer(raw: unknown, previous?: PlatformMcpServer): PlatformMcpServer {
  const server = object(raw); only(server, ["key", "displayName", "url", "enabled", "authKind", "authName", "secret", "trust", "transport", "protocolVersion", "timeoutMs", "aliases", "capabilities"]);
  if (typeof server.key !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(server.key)
    || typeof server.displayName !== "string" || !server.displayName.trim() || server.displayName.length > 160 || typeof server.enabled !== "boolean"
    || !["none", "bearer", "api_key_header", "query_parameter"].includes(server.authKind) || !["trusted", "untrusted"].includes(server.trust)) throw invalid();
  const url = endpoint(server.url), named = ["api_key_header", "query_parameter"].includes(server.authKind);
  if (named && (typeof server.authName !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(server.authName))) throw invalid();
  const metadata = parseMcpMetadata(server, previous);
  const sameTarget = previous?.url === url && previous.authKind === server.authKind && previous.authName === (named ? server.authName : undefined);
  const value = server.authKind === "none" ? undefined : secret(server.secret) ?? (sameTarget ? previous?.secret : undefined);
  if (server.authKind !== "none" && !value) throw new PlatformError("integration_credential_required", 400);
  return { key: server.key, displayName: server.displayName.trim(), url, ...metadata, enabled: server.enabled, authKind: server.authKind, trust: server.trust,
    ...(named ? { authName: server.authName } : {}), ...(value ? { secret: value } : {}) };
}
function normalizeWebSearch(raw: unknown, previous?: PlatformWebSearch): PlatformWebSearch {
  const search = object(raw); only(search, ["enabled", "searchProvider", "searchEndpoint", "searchApiKey"]);
  if (typeof search.enabled !== "boolean" || !["bocha", "baidu", "bing"].includes(search.searchProvider)) throw invalid();
  const url = search.searchEndpoint ? endpoint(search.searchEndpoint) : undefined;
  const sameTarget = previous?.searchEndpoint === url && previous?.searchProvider === search.searchProvider;
  const value = secret(search.searchApiKey) ?? (sameTarget ? previous?.searchApiKey : undefined);
  if (search.enabled && (search.searchProvider === "bocha" || url) && (!url || !value)) throw new PlatformError("integration_credential_required", 400);
  return { enabled: search.enabled, searchProvider: search.searchProvider, ...(url ? { searchEndpoint: url } : {}), ...(value ? { searchApiKey: value } : {}) };
}
