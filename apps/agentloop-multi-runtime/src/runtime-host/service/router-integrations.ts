import { createHash, createHmac, randomBytes } from "node:crypto";
import { AppError, parseWebSearchConfiguration, assertSearchCredentials, createWebTools, loadMcpToolsFromConfig, parseMcpServersConfig, type RuntimeTool, type ToolExecutionContext } from "@zhujun/agentloop";
import type { HostIntegrationConfiguration } from "../../shared/integration-contracts.ts";
import type { RuntimeDispatchEnvelope } from "../../shared/contracts.ts";
import { parseMcpRequestHeaders, validHeaderValue } from "../../shared/mcp-request-headers.ts";

type RouterIntegrationOptions = { routerUrl: string; runtimeId: string; token: string; binding?: unknown; fetchImpl?: typeof fetch;
  executionForRun?: (runId: string, actorUserId: string) => Promise<RuntimeDispatchEnvelope | undefined> };
export class RouterIntegrations {
  private readonly scopeKey = randomBytes(32);
  private readonly options: RouterIntegrationOptions;
  constructor(options: RouterIntegrationOptions) { this.options = options; }
  async load(accessOnly = false, execution?: { dispatch: RuntimeDispatchEnvelope; serverKey: string; stamp: string }): Promise<HostIntegrationConfiguration | undefined> {
    const response = await (this.options.fetchImpl ?? fetch)(new URL("/v1/internal/integrations", this.options.routerUrl), {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000), headers: { authorization: `Bearer ${this.options.token}`, "content-type": "application/json" },
      body: JSON.stringify({ runtimeId: this.options.runtimeId, ...(this.options.binding ? { binding: this.options.binding } : {}), accessOnly, capabilities: ["mcp-request-headers-v1", "search-http-configuration-v2"], ...(execution ? { execution } : {}) }),
    });
    if (response.status === 404 && !accessOnly) return undefined;
    if (!response.ok) {
      const error = await response.json().catch(() => ({})) as { error?: string };
      if (typeof error.error === "string" && /^mcp_user_attribute_missing:(userNumber|userId|email)$/.test(error.error)) throw new Error(error.error);
      if(response.status===403) throw new AppError("FORBIDDEN","router_integrations_denied:403",403);
      throw new Error(`router_integrations_denied:${response.status}`);
    }
    const text = await response.text(); if (text.length > 2_000_000) throw new Error("router_integrations_oversize");
    const value = JSON.parse(text) as HostIntegrationConfiguration;
    if (value.schema !== "agentloop.hostIntegrations/v1" || !Number.isSafeInteger(value.revision) || value.revision < 0 || !value.stamps || typeof value.stamps !== "object"
      || Object.values(value.stamps).some(stamp => typeof stamp !== "string" || !/^[a-f0-9]{64}$/.test(stamp))) throw new Error("router_integrations_invalid");
    if (value.mcpServers !== undefined) {
      parseMcpServersConfig({ servers: value.mcpServers });
      if (value.mcpServers.some(s=>!value.stamps["mcp:"+s.key])) throw Error("router_integration_stamp_missing");
    }
    for (const bindings of Object.values(value.mcpRequestHeaders ?? {})) parseMcpRequestHeaders(bindings);
    if (value.executionHeaders !== undefined && Object.values(value.executionHeaders).some(header => !validHeaderValue(header))) throw new Error("router_integrations_invalid");
    if (value.webSearch !== undefined) {
      const { enabled, ...search } = value.webSearch;
      if (typeof enabled !== "boolean" || !search.searchAuth) throw new Error("router_integrations_invalid");
      parseWebSearchConfiguration(search);
      if (enabled) assertSearchCredentials(search);
    }
    return value;
  }
  async scopedHeaders(serverKey: string, context: ToolExecutionContext, initial: HostIntegrationConfiguration) {
    const headers = await this.executionHeaders(serverKey, context, initial);
    const server = initial.mcpServers?.find(s => s.key === serverKey);
    if (!server?.operationCapabilities?.some(op => op.capabilities.some(c => c.category === "company_directory"))) return headers;
    const stamp = initial.stamps["mcp:" + serverKey];
    const { actorUserId, runId } = context.grant;
    if (!actorUserId || !runId || !stamp || new Headers(headers).has("x-agentloop-execution-scope")) throw new Error("mcp_execution_scope_invalid");
    // Host-local, opaque and tied to the effective binding and user attributes.
    const scope = createHmac("sha256", this.scopeKey).update(JSON.stringify([
      actorUserId, runId, serverKey, stamp, Object.entries(headers ?? {}).sort(),
    ])).digest("hex");
    return { ...headers, "x-agentloop-execution-scope": scope };
  }
  async executionHeaders(serverKey: string, context: ToolExecutionContext, initial: HostIntegrationConfiguration) {
    if (!initial.stamps["mcp:" + serverKey]) throw new AppError("FORBIDDEN","router_integration_stamp_missing",403);
    if (!initial.mcpRequestHeaders?.[serverKey] && !this.options.executionForRun) {
      if ((await this.load(true))?.stamps["mcp:" + serverKey] !== initial.stamps["mcp:" + serverKey])
        throw new AppError("FORBIDDEN","integration_changed_or_revoked_restart_host",403);
      return undefined;
    }
    const dispatch = await this.options.executionForRun?.(context.grant.runId, context.grant.actorUserId);
    if (!dispatch) throw new Error("mcp_execution_binding_missing");
    const resolved = await this.load(true, { dispatch, serverKey, stamp: initial.stamps[`mcp:${serverKey}`]! });
    if (!resolved?.executionHeaders || resolved.stamps[`mcp:${serverKey}`] !== initial.stamps[`mcp:${serverKey}`]) throw new Error("mcp_execution_headers_unavailable_or_revoked");
    return resolved.executionHeaders;
  }
  /** Check immediately before an external operation. Changed credentials/endpoints also revoke old tools. */
  guard(tool: RuntimeTool<unknown>, identity: string, initial: HostIntegrationConfiguration): RuntimeTool<unknown> {
    const expected = initial.stamps[identity];
    if (!expected) throw new Error("router_integration_stamp_missing");
    return { ...tool, execute: async (context, input) => {
      const current = await this.load(true);
      if (current?.stamps[identity] !== expected) throw new AppError("FORBIDDEN","integration_changed_or_revoked_restart_host",403);
      return tool.execute(context, input);
    } };
  }
}
/** One startup composition path for both the executable Host and consumption tests. */
export async function loadHostIntegrationTools(options: {
  client: RouterIntegrations; webDisabled: boolean;
  webOptions: Parameters<typeof createWebTools>[0]; warn(message: string): void;
}, prepared?: {
  central?: HostIntegrationConfiguration;
  headers(key: string, context: ToolExecutionContext): Record<string, string> | undefined;
}) {
  const central = prepared ? prepared.central : await options.client.load();
  if (!central) options.warn("Router integration catalog unavailable. MCP disabled.");
  const mcp = await loadMcpToolsFromConfig({ servers: central?.mcpServers ?? [] }, {
    resolveExecutionHeaders: async (server, context) => ({
      ...await options.client.scopedHeaders(server.key, context, central!),
      ...prepared?.headers(server.key, context),
    }),
  });
  const assertCurrent = async () => {
    if (!mcp.tools.length) return;
    const current = await options.client.load(true);
    if (mcp.tools.some(tool => current?.stamps["mcp:" + tool.source!.id] !== central!.stamps["mcp:" + tool.source!.id]))
      throw new AppError("FORBIDDEN","integration_changed_or_revoked_restart_host",403);
  };
  // Preserve the discovery boundary for operators. A ready Host can
  // still have an unavailable provider or an unmapped remote operation.
  for (const server of central?.mcpServers ?? []) {
    const bindings = server.operationCapabilities ?? [];
    if (mcp.failedServers.some(item => item.key === server.key)) {
      options.warn(`mcp_discovery_failed server=${server.key} unavailableBindings=${bindings.length}`);
      continue;
    }
    const discovered = mcp.tools.filter(tool => tool.source?.id === server.key);
    const missing = bindings.filter(binding => !discovered.some(t => t.source?.toolName === binding.toolName));
    const unmapped = discovered.filter(tool => !tool.capabilities?.length);
    if (missing.length) options.warn(`mcp_operation_missing server=${server.key} count=${missing.length}`);
    if (unmapped.length) options.warn(`mcp_operation_unmapped server=${server.key} count=${unmapped.length}`);
  }
  const web = central?.webSearch === undefined ? (options.webDisabled ? [] : createWebTools(options.webOptions))
    : createWebTools(central.webSearch).filter(tool => central.webSearch!.enabled || tool.name !== "websearch");
  const tools = [...web.map(tool => tool.name === "websearch" && central?.webSearch?.enabled ? options.client.guard(tool, "web_search", central) : tool),
    ...mcp.tools];
  const stamps = Object.entries(central?.stamps ?? {}).filter(([key])=>key.startsWith("mcp:")).sort();
  const capabilityRevision = stamps.length ? createHash("sha256").update(JSON.stringify(stamps)).digest("hex") : undefined;
  return { tools, mcp, assertCurrent, capabilityRevision, revision: central?.revision };
}
