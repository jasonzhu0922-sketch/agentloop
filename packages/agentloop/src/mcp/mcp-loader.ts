import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { resolve } from "node:path";
import { AppError, badRequest } from "../shared/errors.ts";
import { requireRecord, requireString } from "../shared/validation.ts";
import { inspectToolOutput } from "../runtime/tool-output-protocol.ts";
import type { RuntimeTool, ToolCapability, ToolExecutionContext } from "../tools/tool-registry.ts";

const MCP_PROTOCOL_VERSION = "2025-06-18";
/** Versions implemented by this HTTP tools client; older HTTP+SSE and unlisted revisions need separate support. */
export const MCP_HTTP_PROTOCOL_VERSIONS: readonly string[] = Object.freeze(["2025-11-25", "2025-06-18", "2025-03-26"]);
const MCP_CLIENT_NAME = "agentloop";
const MCP_CLIENT_VERSION = "0.1.0";
const DEFAULT_MCP_REQUEST_TIMEOUT_MS = 30_000;

export interface McpServersConfig {
  readonly defaultTrust?: "trusted" | "untrusted";
  readonly servers: readonly McpServerRegistration[];
}

export interface McpServerRegistration {
  readonly key: string;
  /** Host-approved user-facing label; keys can encode configuration identity. */
  readonly displayName?: string;
  readonly transport: "http";
  readonly url: string;
  /** Preferred version in initialize; the server may negotiate another supported HTTP version. */
  readonly protocolVersion?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly auth?: McpAuthConfig;
  readonly trust?: "trusted" | "untrusted";
  readonly timeoutMs?: number;
  readonly toolAllowlist?: readonly string[];
  readonly toolBlocklist?: readonly string[];
  /** Host-owned matching terms for an explicitly requested ToolSource. */
  readonly aliases?: readonly string[];
  /** Exact discovery operation names; unmapped operations inherit no capability. */
  readonly operationCapabilities?: readonly { readonly toolName: string; readonly capabilities: readonly ToolCapability[] }[];
}

export type McpAuthConfig =
  | { readonly kind: "none" }
  | { readonly kind: "bearer"; readonly tokenEnv: string }
  | { readonly kind: "headers"; readonly headers: Readonly<Record<string, string>> }
  /** Resolve each named HTTP header from a deployment-owned environment variable. */
  | { readonly kind: "headers_env"; readonly headerEnvs: Readonly<Record<string, string>> }
  | { readonly kind: "query"; readonly name: string; readonly secretEnv: string }
  /** Direct API-key header value, using the same contract as Local Agent runtime configuration. */
  | { readonly kind: "api_key_header"; readonly headerName: string; readonly value: string }
  /** Direct query value, using the same contract as Local Agent runtime configuration. */
  | { readonly kind: "query_parameter"; readonly parameterName: string; readonly value: string }
  /** Direct custom header values, using the same contract as Local Agent runtime configuration. */
  | { readonly kind: "custom_headers"; readonly headers: Readonly<Record<string, string>> };

export interface LoadedMcpIntegration {
  readonly tools: readonly RuntimeTool<unknown>[];
  readonly loadedServers: readonly LoadedMcpServer[];
  readonly failedServers: readonly FailedMcpServer[];
  /** Dispose connections owned by this loaded integration when its Host stops. */
  close?(): Promise<void>;
}

export interface LoadedMcpServer {
  readonly key: string;
  readonly transport: "http";
  readonly toolCount: number;
}

export interface FailedMcpServer {
  readonly key: string;
  readonly transport: "http";
  readonly message: string;
}

export interface McpSessionFactory {
  create(server: McpServerRegistration, options?: { readonly disposable?: boolean }): Promise<McpSession>;
}

export interface McpSession {
  request(method: string, params?: Record<string, unknown>, signal?: AbortSignal, requestHeaders?: Readonly<Record<string, string>>): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

/** Deployment-owned values used to resolve MCP credentials. */
export interface McpLoaderOptions {
  /** Per-server HTTP discovery budget across initialization and tools/list. Does not change tool execution. */
  readonly discoveryTimeoutMs?: number;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  /** Trusted Host callback. Undefined retains the existing shared connection. Never exposed to the model. */
  readonly resolveExecutionHeaders?: (server: McpServerRegistration, context: ToolExecutionContext) => Promise<Readonly<Record<string, string>> | undefined>;
}

/** Non-mutating connection check using the same HTTP/session transport as loaded Tools. */
export interface McpConnectionProbe {
  readonly ok: boolean;
  readonly stage: "initialize" | "initialized" | "tools/list";
  readonly requestedProtocolVersion: string;
  readonly serverProtocolVersion?: string;
  readonly toolCount?: number;
  readonly toolNames?: readonly string[];
  readonly hasMore?: boolean;
  readonly message?: string;
}
export async function probeMcpServer(server: McpServerRegistration, options: McpLoaderOptions = {}): Promise<McpConnectionProbe> {
  const requestedProtocolVersion = server.protocolVersion ?? MCP_PROTOCOL_VERSION;
  let stage: McpConnectionProbe["stage"] = "initialize", serverProtocolVersion: string | undefined;
  let session: McpSession | undefined;
  try {
    session = await createHttpMcpSession(server, options.environment ?? process.env, (response, accepted) => {
      if (typeof response.result?.protocolVersion === "string") serverProtocolVersion = response.result.protocolVersion.slice(0, 64);
      if (accepted) stage = "initialized";
    });
    stage = "tools/list";
    const result = await session.request("tools/list");
    if (!Array.isArray(result.tools) || result.tools.some(tool => !isRecord(tool) || typeof tool.name !== "string" || !tool.name || !isRecord(tool.inputSchema))) throw new Error("Invalid MCP tools/list response");
    const tools = applyToolFilters(server, result.tools as McpToolDefinition[]);
    return { ok: true, stage, requestedProtocolVersion, serverProtocolVersion, toolCount: tools.length,
      toolNames: tools.slice(0, 20).map(tool => tool.name.slice(0, 160)), hasMore: typeof result.nextCursor === "string" && !!result.nextCursor };
  } catch (error) {
    return { ok: false, stage, requestedProtocolVersion, ...(serverProtocolVersion ? { serverProtocolVersion } : {}), message: error instanceof Error ? error.message : String(error) };
  } finally { await session?.close().catch(() => undefined); }
}

export async function loadMcpToolsFromConfigFile(path: string, options: McpLoaderOptions = {}): Promise<LoadedMcpIntegration> {
  const raw = await fs.readFile(resolve(path), "utf8");
  return loadMcpToolsFromConfigDocument(raw, `MCP server configuration file ${resolve(path)}`, options);
}

export async function loadOptionalMcpToolsFromConfigFile(path: string, options: McpLoaderOptions = {}): Promise<LoadedMcpIntegration> {
  const resolved = resolve(path);
  try {
    const raw = await fs.readFile(resolved, "utf8");
    return loadMcpToolsFromConfigDocument(raw, `MCP server configuration file ${resolved}`, options);
  } catch (error) {
    if (isMissingFileError(error)) {
      return { tools: [], loadedServers: [], failedServers: [] };
    }
    throw error;
  }
}

export async function loadMcpToolsFromConfigDocument(raw: string, label: string, options: McpLoaderOptions = {}): Promise<LoadedMcpIntegration> {
  return loadMcpToolsFromConfig(parseMcpServersConfig(JSON.parse(raw), label), options);
}

export async function loadMcpToolsFromConfig(config: McpServersConfig, options: McpLoaderOptions = {}): Promise<LoadedMcpIntegration> {
  const environment = options.environment ?? process.env;
  return loadMcpToolsFromConfigWithFactory(config, {
    create: async (server, sessionOptions) => createHttpMcpSession(server, environment, undefined, sessionOptions?.disposable,
      sessionOptions?.disposable ? undefined : options.discoveryTimeoutMs),
  }, options);
}

export async function loadMcpToolsFromConfigWithFactory(
  config: McpServersConfig,
  factory: McpSessionFactory,
  options: McpLoaderOptions = {},
): Promise<LoadedMcpIntegration> {
  const loadedServers: LoadedMcpServer[] = [];
  const failedServers: FailedMcpServer[] = [];
  const tools: RuntimeTool<unknown>[] = [];
  const disposers: Array<() => Promise<void>> = [];
  for (const server of config.servers) {
    try {
      const session = await factory.create(server);
      const discoveredTools = await listAllTools(session);
      const filteredTools = applyToolFilters(server, discoveredTools);
      const trust = server.trust ?? config.defaultTrust ?? "untrusted";
      const names = new Map(filteredTools.map(tool => [tool.name, `mcp_${normalizeNamePart(server.key)}_${normalizeNamePart(tool.name)}`]));
      const execution = executionSessionPool(server, session, factory, options.resolveExecutionHeaders);
      disposers.push(execution.close);
      const materialized = filteredTools.map((tool) => createRuntimeTool(server, trust, session, tool, names, execution.call));
      loadedServers.push({ key: server.key, transport: server.transport, toolCount: materialized.length });
      tools.push(...materialized);
    } catch (error) {
      failedServers.push({
        key: server.key,
        transport: server.transport,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  validateUniqueToolNames(tools);
  return { tools, loadedServers, failedServers, close: async () => { await Promise.all(disposers.map(dispose => dispose())); } };
}

/** Connections containing user headers are isolated by trusted Run identity and exact header values. */
function executionSessionPool(server: McpServerRegistration, shared: McpSession, factory: McpSessionFactory, resolve: McpLoaderOptions["resolveExecutionHeaders"]) {
  type Entry = { session: Promise<McpSession>; used: number; active: number };
  const sessions = new Map<string, Entry>();
  const dispose = async (entry: Entry) => { await (await entry.session).close().catch(() => undefined); };
  return {
    close: async () => { const entries = [...sessions.values()]; sessions.clear(); await Promise.allSettled(entries.map(dispose)); await shared.close(); },
    call: async (context: ToolExecutionContext, params: Record<string, unknown>) => {
      const headers = await resolve?.(server, context);
      if (headers === undefined) return shared.request("tools/call", params, context.signal);
      if (!context.grant.runId || !context.grant.actorUserId) throw new Error("mcp_execution_identity_required");
      const exactHeaders = [...new Headers(headers).entries()].sort(([a], [b]) => a.localeCompare(b));
      const key = createHash("sha256").update(JSON.stringify([context.grant.actorUserId, context.grant.runId, exactHeaders])).digest("hex");
      const now = Date.now();
      for (const [id, entry] of sessions) if (!entry.active && now - entry.used > 15 * 60_000) { sessions.delete(id); await dispose(entry).catch(() => undefined); }
      let entry = sessions.get(key);
      if (!entry) {
        if (sessions.size >= 128) throw new Error("mcp_execution_session_capacity");
        entry = { session: factory.create(server, { disposable: true }), used: now, active: 0 };
        sessions.set(key, entry);
      }
      entry.active++;
      try {
        let connection: McpSession;
        try { connection = await entry.session; }
        catch (error) { sessions.delete(key); throw error; }
        // The initial handshake may have crossed an account change or revocation.
        const current = await resolve!(server, context);
        if (!current || JSON.stringify([...new Headers(current).entries()].sort(([a], [b]) => a.localeCompare(b))) !== JSON.stringify(exactHeaders))
          throw new Error("mcp_execution_scope_changed");
        return await connection.request("tools/call", params, context.signal, current);
      } finally { entry.active--; entry.used = Date.now(); }
    },
  };
}

export function parseMcpServersConfig(value: unknown, label = "MCP server configuration"): McpServersConfig {
  const record = requireRecord(value, label);
  const serversValue = record.servers;
  if (!Array.isArray(serversValue)) throw badRequest(`${label}.servers must be an array`);
  const serverKeys = new Set<string>();
  const toolNamespaces = new Set<string>();
  const servers = serversValue.map((server, index) => {
    const parsed = parseMcpServerRegistration(server, `${label}.servers[${index}]`);
    if (serverKeys.has(parsed.key)) throw badRequest(`${label}.servers contains duplicate key ${parsed.key}`);
    const toolNamespace = normalizeNamePart(parsed.key);
    if (toolNamespaces.has(toolNamespace)) {
      throw badRequest(`${label}.servers contains duplicate normalized key ${toolNamespace}`);
    }
    serverKeys.add(parsed.key);
    toolNamespaces.add(toolNamespace);
    return parsed;
  });
  const defaultTrust = record.defaultTrust === undefined ? undefined : parseTrust(record.defaultTrust, `${label}.defaultTrust`);
  return { ...(defaultTrust === undefined ? {} : { defaultTrust }), servers };
}

function parseMcpServerRegistration(value: unknown, label: string): McpServerRegistration {
  const record = requireRecord(value, label);
  if (Object.hasOwn(record, "capabilities")) throw badRequest(`${label}.capabilities is retired; migrate to operationCapabilities with exact discovered toolName bindings`);
  const key = requireString(record.key, `${label}.key`, { min: 1, max: 80 });
  const transport = requireString(record.transport, `${label}.transport`);
  if (transport !== "http") throw badRequest(`${label}.transport must be "http"`);
  const timeoutMs = record.timeoutMs === undefined ? undefined : parsePositiveInteger(record.timeoutMs, `${label}.timeoutMs`);
  return {
    key,
    ...(record.displayName === undefined ? {} : { displayName: requireString(record.displayName, `${label}.displayName`, { min: 1, max: 160 }) }),
    transport: "http",
    url: requireString(record.url, `${label}.url`, { min: 1 }),
    ...(record.protocolVersion === undefined ? {} : { protocolVersion: requireString(record.protocolVersion, `${label}.protocolVersion`, { min: 1 }) }),
    ...(record.headers === undefined ? {} : { headers: parseStringRecord(record.headers, `${label}.headers`) }),
    ...(record.auth === undefined ? {} : { auth: parseMcpAuthConfig(record.auth, `${label}.auth`) }),
    ...(record.trust === undefined ? {} : { trust: parseTrust(record.trust, `${label}.trust`) }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(record.toolAllowlist === undefined ? {} : { toolAllowlist: parseStringArray(record.toolAllowlist, `${label}.toolAllowlist`) }),
    ...(record.toolBlocklist === undefined ? {} : { toolBlocklist: parseStringArray(record.toolBlocklist, `${label}.toolBlocklist`) }),
    ...(record.aliases === undefined ? {} : { aliases: parseStringArray(record.aliases, `${label}.aliases`) }),
    ...(record.operationCapabilities === undefined ? {} : { operationCapabilities: parseOperationCapabilities(record.operationCapabilities, `${label}.operationCapabilities`) }),
  };
}

function parseMcpAuthConfig(value: unknown, label: string): McpAuthConfig {
  const record = requireRecord(value, label);
  const kind = requireString(record.kind, `${label}.kind`);
  if (kind === "none") return { kind };
  if (kind === "bearer") return { kind, tokenEnv: requireString(record.tokenEnv, `${label}.tokenEnv`, { min: 1 }) };
  if (kind === "headers") return { kind, headers: parseStringRecord(record.headers, `${label}.headers`) };
  if (kind === "headers_env") return { kind, headerEnvs: parseStringRecord(record.headerEnvs, `${label}.headerEnvs`) };
  if (kind === "query") {
    return {
      kind,
      name: requireString(record.name, `${label}.name`, { min: 1 }),
      secretEnv: requireString(record.secretEnv, `${label}.secretEnv`, { min: 1 }),
    };
  }
  if (kind === "api_key_header") {
    return {
      kind,
      headerName: requireString(record.headerName, `${label}.headerName`, { min: 1 }),
      value: requireString(record.value, `${label}.value`, { min: 1 }),
    };
  }
  if (kind === "query_parameter") {
    return {
      kind,
      parameterName: requireString(record.parameterName, `${label}.parameterName`, { min: 1 }),
      value: requireString(record.value, `${label}.value`, { min: 1 }),
    };
  }
  if (kind === "custom_headers") return { kind, headers: parseStringRecord(record.headers, `${label}.headers`) };
  throw badRequest(`${label}.kind must be one of none|bearer|headers|headers_env|query|api_key_header|query_parameter|custom_headers`);
}

function applyToolFilters(server: McpServerRegistration, tools: readonly McpToolDefinition[]): readonly McpToolDefinition[] {
  const allowlist = server.toolAllowlist === undefined ? undefined : new Set(server.toolAllowlist);
  const blocklist = server.toolBlocklist === undefined ? new Set<string>() : new Set(server.toolBlocklist);
  return tools.filter((tool) => {
    if (allowlist !== undefined && !allowlist.has(tool.name)) return false;
    if (blocklist.has(tool.name)) return false;
    return true;
  });
}

interface McpToolDefinition {
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly inputSchema?: unknown;
  readonly annotations?: { readonly readOnlyHint?: boolean; readonly destructiveHint?: boolean };
}

interface JsonRpcResponse {
  readonly jsonrpc?: unknown;
  readonly id?: unknown;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
  readonly _mcpSessionId?: string;
}

function createRuntimeTool(
  server: McpServerRegistration,
  trust: "trusted" | "untrusted",
  session: McpSession,
  tool: McpToolDefinition,
  names: ReadonlyMap<string, string>,
  executeCall?: (context: ToolExecutionContext, params: Record<string, unknown>) => Promise<Record<string, unknown>>,
): RuntimeTool<unknown> {
  const toolName = `mcp_${normalizeNamePart(server.key)}_${normalizeNamePart(tool.name)}`;
  return {
    name: toolName,
    capabilities: server.operationCapabilities?.find(operation => operation.toolName === tool.name)?.capabilities ?? [],
    // Only host-trusted source metadata can establish read-only authority.
    // Replay safety remains independent: MCP calls are not replayed blindly.
    ...(trust === "trusted" && tool.annotations?.readOnlyHint === true && tool.annotations.destructiveHint !== true
      ? { effect: "read" as const } : {}),
    description: [tool.title, tool.description, `source=${server.key}`, `trust=${trust}`].filter(Boolean).join(" "),
    source: {
      id: server.key,
      ...(server.displayName === undefined ? {} : { displayName: server.displayName }),
      toolName: tool.name,
      ...(server.aliases === undefined ? {} : { aliases: server.aliases }),
      transport: "mcp",
    },
    inputSchema: isRecord(tool.inputSchema) ? tool.inputSchema as Record<string, unknown> : { type: "object" },
    observation: {
      capture: async (context, input) => ({ capability: `mcp.${server.key}.${tool.name}`, recipeVersion: "1",
        implementationVersion: "mcp-http-result-v1", arguments: input, dependencies: [],
        sourceScope: { serverKey: server.key, toolName: tool.name, actorUserId: context.grant.actorUserId,
          runId: context.grant.runId, protocolVersion: server.protocolVersion ?? MCP_PROTOCOL_VERSION } }),
      selections: (_input, value) => {
        const result = isRecord(value) ? value : {}, raw = isRecord(result.raw) ? result.raw : {};
        return [{ role: "value", pointer: Object.hasOwn(raw, "structuredContent") ? "/raw/structuredContent" : "/raw/content" },
          { role: "status", pointer: "/isError" }];
      },
    },
    assessmentResult: value => {
      const result = isRecord(value) ? value : {};
      const raw = isRecord(result.raw) ? result.raw : {};
      return { kind: "result", selections: [{ role: "value", pointer: Object.hasOwn(raw, "structuredContent")
        ? "/raw/structuredContent" : Array.isArray(raw.content) ? "/raw/content" : "" }] };
    },
    executionMode: "exclusive",
    replaySafe: false,
    timeoutMs: server.timeoutMs,
    maxResultCharacters: 120_000,
    parse(value) {
      if (!isRecord(value)) {
        throw new AppError("BAD_REQUEST", "MCP tool arguments must be a JSON object", 422, {
          code: "invalid_tool_argument", phase: "prepare", tool: toolName,
          path: "/", keyword: "type", expectedType: "object",
        });
      }
      return value;
    },
    async execute(context, input) {
      const params = { name: tool.name, arguments: input };
      const result = executeCall ? await executeCall(context, params) : await session.request("tools/call", params, context.signal);
      return normalizeToolCallResult(server, tool, result, names);
    },
  };
}

function normalizeToolCallResult(server: McpServerRegistration, tool: McpToolDefinition, result: Record<string, unknown>, names: ReadonlyMap<string, string>): Record<string, unknown> {
  const content = Array.isArray(result.content) ? result.content : [];
  const text = content
    .map((item) => (isRecord(item) && item.type === "text" && typeof item.text === "string" ? item.text : JSON.stringify(item)))
    .join("\n");
  const structuredSourceSummary = structuredMcpSourceSummary(result, server, tool);
  // Opt-in only through MCP structuredContent. Ordinary MCP content remains
  // opaque. Continuations name tools in this server's advertised namespace;
  // they cannot target arbitrary kernel tools or a different MCP server.
  const payload = isRecord(result.structuredContent) ? result.structuredContent : undefined;
  const declaration = inspectToolOutput(payload);
  let toolOutput = payload?.toolOutput;
  if (declaration.kind === "valid") {
    const next = declaration.output.continuation;
    toolOutput = { ...declaration.output, ...(next ? { continuation: { ...next,
      actions: next.actions.map(action => ({ ...action, name: names.get(action.name) ?? "" })) } } : {}) };
  }
  return {
    schema: "agentloop.mcpToolResult/v1",
    ...(toolOutput === undefined ? {} : { toolOutput }),
    serverKey: server.key,
    toolName: tool.name,
    ...(text.length === 0 ? {} : { text }),
    content,
    isError: result.isError === true,
    raw: result,
    evidenceReceipt: structuredSourceSummary ?? {
      schema: "agentloop.toolEvidenceReceipt/v1",
      sourceType: "mcp",
      receiptId: createHash("sha256").update(`${server.key}:${tool.name}:${JSON.stringify(result)}`).digest("hex").slice(0, 32),
      sourceRefs: [{ serverKey: server.key, toolName: tool.name, transport: server.transport, url: server.url }],
      facts: [],
      caveats: [],
      evidenceKinds: { satisfied: ["mcp_tool_call"], caveated: [], failed: [] },
    },
  };
}

function structuredMcpSourceSummary(
  result: Record<string, unknown>,
  server: McpServerRegistration,
  tool: McpToolDefinition,
): Record<string, unknown> | undefined {
  if (result.isError === true) return undefined;
  const payload = parseStructuredMcpPayload(result);
  if (payload === undefined) return undefined;
  const fields = summarizeStructuredMcpPayload(payload);
  const tabularFacts = tabularMcpFacts(payload);
  const declaredEvidenceKinds = new Set(
    (server.operationCapabilities?.find(operation => operation.toolName === tool.name)?.capabilities ?? []).flatMap((capability) => capability.producesEvidenceKinds ?? [])
      .filter((kind): kind is string => typeof kind === "string" && kind.trim().length > 0),
  );
  if (!declaredEvidenceKinds.has("source_summary") && !declaredEvidenceKinds.has("schema_summary")
    && !declaredEvidenceKinds.has("record_counts")) return undefined;
  const semanticFacts = tabularFacts === undefined
    ? []
    : structuredTabularEvidenceFacts(tabularFacts, declaredEvidenceKinds);
  const receiptId = createHash("sha256").update(`${server.key}:${tool.name}:${JSON.stringify({ payload, fields })}`).digest("hex").slice(0, 32);
  return {
    schema: "agentloop.toolEvidenceReceipt/v1",
    sourceType: "mcp",
    receiptId,
    sourceRefs: [{ serverKey: server.key, toolName: tool.name, transport: server.transport, url: server.url }],
    facts: [
      ...(declaredEvidenceKinds.has("source_summary") ? [{
        kind: "source_summary",
        toolName: tool.name,
        textPreview: summarizeStructuredMcpTextPreview(fields),
        fields,
      }] : []),
      ...(tabularFacts === undefined ? [] : [
        {
          kind: "structured_result_shape",
          fieldCount: tabularFacts.fieldNames.length,
          fields: tabularFacts.fieldNames,
          returnedRows: tabularFacts.returnedRows,
          countSemantics: "response_rows",
        },
      ]),
      ...semanticFacts,
    ],
    caveats: [],
    evidenceKinds: {
      satisfied: [
        "mcp_tool_call",
        ...(declaredEvidenceKinds.has("source_summary") ? ["source_summary"] : []),
        ...semanticFacts.map((fact) => fact.kind),
      ],
      caveated: [],
      failed: [],
    },
  };
}

/**
 * Promote only host-declared, structurally observable MCP facts.  The adapter
 * does not infer business meaning from arbitrary field names; schema and row
 * count receipts require the corresponding capability declaration and a
 * recognizable tabular response shape.
 */
function structuredTabularEvidenceFacts(
  tabular: { readonly fieldNames: readonly string[]; readonly returnedRows: number },
  declaredEvidenceKinds: ReadonlySet<string>,
): readonly { readonly kind: "schema_summary" | "record_counts" }[] {
  const normalizedFields = tabular.fieldNames.map((field) => field.trim().toUpperCase());
  const schemaFieldNames = new Set([
    "COLNAME", "COLUMN_NAME", "TYPENAME", "TYPE_NAME", "DATA_TYPE", "LENGTH", "SCALE",
    "NULLS", "NULLABLE", "DEFAULT", "KEYSEQ", "KEY_SEQUENCE", "COLNO", "COLUMN_NO", "REMARKS",
  ]);
  const schemaSignalCount = normalizedFields.filter((field) => schemaFieldNames.has(field)).length;
  const countField = normalizedFields.some((field) => /^(?:COUNT|CNT|ROW_COUNT|ROW_CNT|RECORD_COUNT|TOTAL_COUNT)$/u.test(field));
  const facts: Array<{ readonly kind: "schema_summary" | "record_counts" }> = [];
  if (
    declaredEvidenceKinds.has("schema_summary")
    && tabular.returnedRows > 0
    && schemaSignalCount >= 2
    && normalizedFields.some((field) => field === "COLNAME" || field === "COLUMN_NAME")
  ) {
    facts.push({ kind: "schema_summary" });
  }
  if (declaredEvidenceKinds.has("record_counts") && tabular.returnedRows > 0 && countField) {
    facts.push({ kind: "record_counts" });
  }
  return facts;
}

/** A fields/rows payload describes this response window, not table cardinality. */
function tabularMcpFacts(payload: Record<string, unknown>): { fieldNames: string[]; returnedRows: number } | undefined {
  if (!Array.isArray(payload.fields) || !Array.isArray(payload.rows)) return undefined;
  const fieldNames = payload.fields.map((field, index) => {
    if (typeof field === "string" && field.trim().length > 0) return field;
    if (isRecord(field)) {
      for (const key of ["name", "field", "column", "label"]) {
        const value = field[key];
        if (typeof value === "string" && value.trim().length > 0) return value;
      }
    }
    return `column_${index + 1}`;
  });
  return { fieldNames, returnedRows: payload.rows.length };
}

function parseStructuredMcpPayload(result: Record<string, unknown>): Record<string, unknown> | undefined {
  if (isRecord(result.structuredContent)) return result.structuredContent;
  const candidates: unknown[] = [];
  if (typeof result.text === "string") candidates.push(result.text);
  if (Array.isArray(result.content)) candidates.push(...result.content);
  for (const candidate of candidates) {
    const text = typeof candidate === "string"
      ? candidate
      : isRecord(candidate) && typeof candidate.text === "string"
        ? candidate.text
        : undefined;
    if (text === undefined) continue;
    try {
      const parsed = JSON.parse(text) as unknown;
      return isRecord(parsed) ? parsed : { response: parsed };
    } catch {
      continue;
    }
  }
  return undefined;
}


function summarizeStructuredMcpPayload(payload: Record<string, unknown>, maxFields = 12): Array<{ readonly name: string; readonly value: string }> {
  const fields: Array<{ readonly name: string; readonly value: string }> = [];
  const pushField = (name: string, value: unknown): void => {
    if (fields.length >= maxFields) return;
    const text = stringifyStructuredValue(value);
    if (text === undefined) return;
    fields.push({ name, value: text });
  };
  const visit = (value: unknown, path: string, depth: number): void => {
    if (fields.length >= maxFields) return;
    if (isScalarValue(value)) {
      pushField(path, value);
      return;
    }
    if (Array.isArray(value)) {
      pushField(`${path}Count`, value.length);
      if (value.length === 0 || depth >= 2) return;
      const sampleLimit = Math.min(value.length, path.includes("steps") ? 1 : 2);
      for (let index = 0; index < sampleLimit && fields.length < maxFields; index += 1) {
        visit(value[index], `${path}[${index}]`, depth + 1);
      }
      return;
    }
    if (!isRecord(value)) return;
    for (const key of Object.keys(value).sort()) {
      if (fields.length >= maxFields) return;
      visit((value as Record<string, unknown>)[key], path.length === 0 ? key : `${path}.${key}`, depth + 1);
    }
  };
  visit(payload, "", 0);
  return fields;
}

function summarizeStructuredMcpTextPreview(fields: readonly { readonly name: string; readonly value: string }[]): string {
  return fields.slice(0, 6).map((field) => `${field.name}=${field.value}`).join("; ");
}

function isScalarValue(value: unknown): value is string | number | boolean | null {
  return value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

function stringifyStructuredValue(value: unknown): string | undefined {
  if (value === null) return "null";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
}

async function listAllTools(session: McpSession): Promise<readonly McpToolDefinition[]> {
  const result = await session.request("tools/list");
  const tools = Array.isArray(result.tools) ? result.tools : [];
  return tools.flatMap((tool) => {
    if (!isRecord(tool) || typeof tool.name !== "string") return [];
    return [{
      name: tool.name,
      ...(typeof tool.title === "string" ? { title: tool.title } : {}),
      ...(typeof tool.description === "string" ? { description: tool.description } : {}),
      ...(tool.inputSchema === undefined ? {} : { inputSchema: tool.inputSchema }),
      ...(isRecord(tool.annotations) ? { annotations: {
        ...(typeof tool.annotations.readOnlyHint === "boolean" ? { readOnlyHint: tool.annotations.readOnlyHint } : {}),
        ...(typeof tool.annotations.destructiveHint === "boolean" ? { destructiveHint: tool.annotations.destructiveHint } : {}),
      } } : {}),
    }];
  });
}

async function createHttpMcpSession(server: McpServerRegistration, environment: Readonly<Record<string, string | undefined>>, inspectInitialize?: (response: JsonRpcResponse, accepted: boolean) => void, disposable = false, discoveryTimeoutMs?: number): Promise<McpSession> {
  const baseUrl = resolveHttpRequestUrl(server, environment);
  const requestedVersion = server.protocolVersion ?? MCP_PROTOCOL_VERSION;
  if (!MCP_HTTP_PROTOCOL_VERSIONS.includes(requestedVersion)) throw new Error(`Unsupported MCP requested protocol version: ${requestedVersion.slice(0, 64)}`);
  let protocolVersion = requestedVersion;
  const startupTimeoutMs = server.timeoutMs ?? DEFAULT_MCP_REQUEST_TIMEOUT_MS;
  const deadline = discoveryTimeoutMs === undefined ? undefined : AbortSignal.timeout(discoveryTimeoutMs);
  const startupSignal = () => deadline
    ? AbortSignal.any([deadline, AbortSignal.timeout(startupTimeoutMs)]) : AbortSignal.timeout(startupTimeoutMs);
  const headers = createMcpRequestHeaders(server, environment, "initialize", protocolVersion, { includeProtocolVersion: false });
  const initResponse = await postJsonRpc(baseUrl, headers, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion,
      capabilities: { tools: {} },
      clientInfo: { name: MCP_CLIENT_NAME, version: MCP_CLIENT_VERSION },
    },
  }, startupSignal());
  if (initResponse._mcpSessionId !== undefined) headers.set("mcp-session-id", initResponse._mcpSessionId);
  const closeProbeSession = async () => {
    if ((inspectInitialize || disposable) && headers.has("mcp-session-id")) {
      const response = await fetch(baseUrl, { method: "DELETE", headers, signal: AbortSignal.timeout(2000) });
      await response.body?.cancel();
    }
  };
  try {
    inspectInitialize?.(initResponse, false);
    if (initResponse.error) throw new Error(`MCP initialize rejected: ${initResponse.error.message}`);
    const result = initResponse.result;
    if (initResponse.jsonrpc !== "2.0" || ![1, "1"].includes(initResponse.id as number | string) || !isRecord(result)
      || typeof result.protocolVersion !== "string" || !result.protocolVersion || result.protocolVersion.length > 64) throw new Error("Invalid MCP initialize response");
    if (!MCP_HTTP_PROTOCOL_VERSIONS.includes(result.protocolVersion)) throw new Error(`Unsupported MCP server protocol version: ${result.protocolVersion}; requested ${requestedVersion}`);
    protocolVersion = result.protocolVersion;
    headers.set("mcp-protocol-version", protocolVersion);
    inspectInitialize?.(initResponse, true);
    await postNotification(baseUrl, createMcpRequestHeadersFrom(headers, protocolVersion, "notifications/initialized"), {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    }, startupSignal());
  } catch (error) { await closeProbeSession().catch(() => undefined); throw error; }
  let requestId = 2;
  return {
    request: (method, params, signal, requestHeaders) => requestHttpJsonRpc(baseUrl, headers, protocolVersion, method, params,
      signal ?? (method === "tools/list" ? startupSignal() : AbortSignal.timeout(startupTimeoutMs)), requestId++, requestHeaders),
    // Only disposable probe sessions are closed; loaded Tool sessions keep their existing lifecycle.
    close: closeProbeSession,
  };
}

async function requestHttpJsonRpc(
  url: URL,
  headers: Headers,
  protocolVersion: string,
  method: string,
  params: Record<string, unknown> | undefined,
  signal?: AbortSignal,
  requestId = 99,
  requestHeaders?: Readonly<Record<string, string>>,
): Promise<Record<string, unknown>> {
  headers = createMcpRequestHeadersFrom(headers, protocolVersion, method, params);
  for (const [name, value] of Object.entries(requestHeaders ?? {})) headers.set(name, value);
  const response = await postJsonRpc(url, headers, {
    jsonrpc: "2.0",
    id: requestId,
    method,
    ...(params === undefined ? {} : { params }),
  }, signal);
  if (response.error !== undefined) {
    throw new AppError("TOOL_EXECUTION_ERROR", response.error.message, 502, { code: response.error.code, data: response.error.data });
  }
  return response.result ?? {};
}

async function postJsonRpc(
  url: URL,
  headers: Headers,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<JsonRpcResponse> {
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
    signal,
  });
  if (!response.ok && response.status !== 202) {
    const errorBody = await response.text().catch(() => "");
    const suffix = errorBody.trim().length > 0 ? `: ${errorBody.trim().slice(0, 500)}` : "";
    throw new AppError("INTERNAL_ERROR", `MCP server responded with HTTP ${response.status}${suffix}`, response.status);
  }
  const sessionId = response.headers.get("mcp-session-id") ?? undefined;
  const json = await readJsonRpcResponse(response, payload.id);
  return { ...json, ...(sessionId === undefined ? {} : { _mcpSessionId: sessionId }) };
}

async function postNotification(
  url: URL,
  headers: Headers,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<void> {
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
    signal,
  });
  if (!response.ok && response.status !== 202 && response.status !== 204) {
    const errorBody = await response.text().catch(() => "");
    const suffix = errorBody.trim().length > 0 ? `: ${errorBody.trim().slice(0, 500)}` : "";
    throw new AppError("INTERNAL_ERROR", `MCP server responded with HTTP ${response.status}${suffix}`, response.status);
  }
}

function createMcpRequestHeaders(
  server: McpServerRegistration,
  environment: Readonly<Record<string, string | undefined>>,
  method: string,
  protocolVersion: string,
  options: { readonly includeProtocolVersion?: boolean } = {},
): Headers {
  const headers = new Headers({
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    "mcp-method": method,
    ...resolveHttpAuthHeaders(server, environment),
    ...(server.headers ?? {}),
  });
  if (options.includeProtocolVersion !== false) {
    headers.set("mcp-protocol-version", protocolVersion);
  }
  return headers;
}

function createMcpRequestHeadersFrom(
  headers: Headers,
  protocolVersion: string,
  method: string,
  params?: Record<string, unknown>,
): Headers {
  const cloned = new Headers(headers);
  cloned.set("accept", "application/json, text/event-stream");
  cloned.set("content-type", "application/json");
  cloned.set("mcp-method", method);
  cloned.set("mcp-protocol-version", protocolVersion);
  if (method === "tools/call" && typeof params?.name === "string" && params.name.length > 0) {
    cloned.set("mcp-name", params.name);
  } else if (method === "resources/read" && typeof params?.uri === "string" && params.uri.length > 0) {
    cloned.set("mcp-name", params.uri);
  } else if (method === "prompts/get" && typeof params?.name === "string" && params.name.length > 0) {
    cloned.set("mcp-name", params.name);
  } else {
    cloned.delete("mcp-name");
  }
  return cloned;
}

async function readJsonRpcResponse(response: Response, requestId: unknown): Promise<JsonRpcResponse> {
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.startsWith("application/json")) {
    return await response.json() as JsonRpcResponse;
  }
  if (contentType.startsWith("text/event-stream")) {
    return await readSseJsonRpcResponse(response, requestId);
  }
  return await response.json() as JsonRpcResponse;
}

async function readSseJsonRpcResponse(response: Response, requestId: unknown): Promise<JsonRpcResponse> {
  if (response.body === null) {
    throw new AppError("INTERNAL_ERROR", "MCP server returned an empty SSE response", response.status);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (value !== undefined) buffer += decoder.decode(value, { stream: !done });
      while (true) {
        const separator = /\r?\n\r?\n/.exec(buffer);
        if (separator?.index === undefined) break;
        const eventText = buffer.slice(0, separator.index).replace(/\r\n/g, "\n");
        buffer = buffer.slice(separator.index + separator[0].length);
        const json = parseSseJsonRpcEvent(eventText, requestId);
        if (json !== undefined) {
          await reader.cancel().catch(() => undefined);
          return json;
        }
      }
      if (done) break;
    }
  } finally {
    reader.releaseLock();
  }
  throw new AppError("INTERNAL_ERROR", "MCP server returned SSE without a JSON-RPC response", response.status);
}

function parseSseJsonRpcEvent(eventText: string, requestId: unknown): JsonRpcResponse | undefined {
  const dataLines = eventText
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trimStart());
  if (dataLines.length === 0) return undefined;
  const payload = dataLines.join("\n");
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  if ("id" in parsed && parsed.id !== requestId && parsed.id !== String(requestId)) return undefined;
  if (parsed.result === undefined && parsed.error === undefined) return undefined;
  return parsed as JsonRpcResponse;
}

function resolveHttpAuthHeaders(server: McpServerRegistration, environment: Readonly<Record<string, string | undefined>>): Readonly<Record<string, string>> {
  const auth = server.auth;
  if (auth === undefined || auth.kind === "none") return {};
  if (auth.kind === "bearer") {
    const token = environment[auth.tokenEnv];
    if (token === undefined || token.trim().length === 0) {
      throw new AppError("MODEL_ERROR", `Missing MCP bearer token env ${auth.tokenEnv} for server ${server.key}`, 503);
    }
    return { authorization: `Bearer ${token}` };
  }
  if (auth.kind === "headers" || auth.kind === "custom_headers") return auth.headers;
  if (auth.kind === "api_key_header") return { [auth.headerName]: auth.value };
  if (auth.kind === "headers_env") {
    const headers: Record<string, string> = {};
    for (const [header, envName] of Object.entries(auth.headerEnvs)) {
      const value = environment[envName];
      if (value === undefined || value.trim().length === 0) {
        throw new AppError("MODEL_ERROR", `Missing MCP header env ${envName} for header ${header} on server ${server.key}`, 503);
      }
      headers[header] = value;
    }
    return headers;
  }
  return {};
}

function resolveHttpRequestUrl(server: McpServerRegistration, environment: Readonly<Record<string, string | undefined>>): URL {
  const url = new URL(server.url);
  const auth = server.auth;
  if (auth === undefined || (auth.kind !== "query" && auth.kind !== "query_parameter")) return url;
  const parameterName = auth.kind === "query_parameter" ? auth.parameterName : auth.name;
  const token = auth.kind === "query_parameter" ? auth.value : environment[auth.secretEnv];
  if (token === undefined || token.trim().length === 0) {
    const source = auth.kind === "query_parameter" ? "direct value" : `secret env ${auth.secretEnv}`;
    throw new AppError("MODEL_ERROR", `Missing MCP query ${source} for server ${server.key}`, 503);
  }
  url.searchParams.set(parameterName, token);
  return url;
}

function parseTrust(value: unknown, label: string): "trusted" | "untrusted" {
  if (value === "trusted" || value === "untrusted") return value;
  throw badRequest(`${label} must be "trusted" or "untrusted"`);
}

function parsePositiveInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw badRequest(`${label} must be a positive integer`);
  return value;
}

function parseStringRecord(value: unknown, label: string): Readonly<Record<string, string>> {
  const record = requireRecord(value, label);
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(record)) result[key] = requireString(entry, `${label}.${key}`, { min: 1 });
  return result;
}

function parseStringArray(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value)) throw badRequest(`${label} must be an array`);
  return value.map((item, index) => requireString(item, `${label}[${index}]`, { min: 1 }));
}

function parseOperationCapabilities(value: unknown, label: string): NonNullable<McpServerRegistration["operationCapabilities"]> {
  if (!Array.isArray(value) || value.length > 128) throw badRequest(`${label} must be an array of at most 128 operations`);
  const seen = new Set<string>();
  return value.map((entry, index) => {
    const item = requireRecord(entry, `${label}[${index}]`);
    if (Object.keys(item).some(key => !["toolName", "capabilities"].includes(key))) throw badRequest(`${label}[${index}] contains unknown fields`);
    const toolName = requireString(item.toolName, `${label}[${index}].toolName`, { min: 1, max: 256 });
    if (seen.has(toolName)) throw badRequest(`${label} contains duplicate operation ${toolName}`);
    seen.add(toolName);
    return { toolName, capabilities: parseToolCapabilities(item.capabilities, `${label}[${index}].capabilities`) };
  });
}

function parseToolCapabilities(value: unknown, label: string): readonly ToolCapability[] {
  if (!Array.isArray(value) || value.length > 128) throw badRequest(`${label} must be an array of at most 128 capabilities`);
  const seen = new Set<string>();
  return value.map((entry, index) => {
    const itemLabel = `${label}[${index}]`;
    const record = requireRecord(entry, itemLabel);
    if (Object.keys(record).some(key => !["id", "category", "label", "description", "producesEvidenceKinds", "sourceKinds"].includes(key))) throw badRequest(`${itemLabel} contains unknown fields`);
    const id = requireString(record.id, `${itemLabel}.id`, { min: 1, max: 160 });
    if (seen.has(id)) throw badRequest(`${label} contains duplicate capability ${id}`);
    seen.add(id);
    const category = requireString(record.category, `${itemLabel}.category`, { min: 1, max: 80 });
    const labelValue = record.label === undefined ? undefined : requireString(record.label, `${itemLabel}.label`, { min: 1, max: 160 });
    const description = record.description === undefined ? undefined : requireString(record.description, `${itemLabel}.description`, { min: 1, max: 1_000 });
    const producesEvidenceKinds = record.producesEvidenceKinds === undefined
      ? undefined
      : parseStringArray(record.producesEvidenceKinds, `${itemLabel}.producesEvidenceKinds`);
    const sourceKinds = record.sourceKinds === undefined
      ? undefined
      : parseStringArray(record.sourceKinds, `${itemLabel}.sourceKinds`);
    return {
      id,
      category,
      ...(labelValue === undefined ? {} : { label: labelValue }),
      ...(description === undefined ? {} : { description }),
      ...(producesEvidenceKinds === undefined ? {} : { producesEvidenceKinds }),
      ...(sourceKinds === undefined ? {} : { sourceKinds }),
    };
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeNamePart(value: string): string {
  const lower = value.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return lower.length === 0 ? "unnamed" : lower;
}

function validateUniqueToolNames(tools: readonly RuntimeTool<unknown>[]): void {
  const seen = new Set<string>();
  for (const tool of tools) {
    if (seen.has(tool.name)) throw new AppError("CONFLICT", `Duplicate MCP tool name after normalization: ${tool.name}`, 409);
    seen.add(tool.name);
  }
}

function isMissingFileError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "ENOENT";
}
