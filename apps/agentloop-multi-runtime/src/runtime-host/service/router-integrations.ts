import { createWebTools, loadMcpToolsFromConfig, loadOptionalMcpToolsFromConfigFile, parseMcpServersConfig, type RuntimeTool } from "@zhujun/agentloop";
import type { HostIntegrationConfiguration } from "../../shared/integration-contracts.ts";

type RouterIntegrationOptions = { routerUrl: string; runtimeId: string; token: string; binding?: unknown; fetchImpl?: typeof fetch };
export class RouterIntegrations {
  private readonly options: RouterIntegrationOptions;
  constructor(options: RouterIntegrationOptions) { this.options = options; }
  async load(accessOnly = false): Promise<HostIntegrationConfiguration | undefined> {
    const response = await (this.options.fetchImpl ?? fetch)(new URL("/v1/internal/integrations", this.options.routerUrl), {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000), headers: { authorization: `Bearer ${this.options.token}`, "content-type": "application/json" },
      body: JSON.stringify({ runtimeId: this.options.runtimeId, ...(this.options.binding ? { binding: this.options.binding } : {}), accessOnly }),
    });
    if (response.status === 404 && !accessOnly) return undefined;
    if (!response.ok) throw new Error(`router_integrations_denied:${response.status}`);
    const text = await response.text(); if (text.length > 2_000_000) throw new Error("router_integrations_oversize");
    const value = JSON.parse(text) as HostIntegrationConfiguration;
    if (value.schema !== "agentloop.hostIntegrations/v1" || !Number.isSafeInteger(value.revision) || value.revision < 0 || !value.stamps || typeof value.stamps !== "object"
      || Object.values(value.stamps).some(stamp => typeof stamp !== "string" || !/^[a-f0-9]{64}$/.test(stamp))) throw new Error("router_integrations_invalid");
    if (value.mcpServers !== undefined) parseMcpServersConfig({ servers: value.mcpServers });
    if (value.webSearch !== undefined && (typeof value.webSearch.enabled !== "boolean" || !["bocha", "baidu", "bing"].includes(value.webSearch.searchProvider))) throw new Error("router_integrations_invalid");
    return value;
  }
  /** Check immediately before an external operation. Changed credentials/endpoints also revoke old tools. */
  guard(tool: RuntimeTool<unknown>, identity: string, initial: HostIntegrationConfiguration): RuntimeTool<unknown> {
    const expected = initial.stamps[identity];
    if (!expected) throw new Error("router_integration_stamp_missing");
    return { ...tool, execute: async (context, input) => {
      const current = await this.load(true);
      if (current?.stamps[identity] !== expected) throw new Error("integration_changed_or_revoked_restart_host");
      return tool.execute(context, input);
    } };
  }
}
/** One startup composition path for both the executable Host and consumption tests. */
export async function loadHostIntegrationTools(options: {
  client: RouterIntegrations; mcpConfigPath: string; webDisabled: boolean;
  webOptions: Parameters<typeof createWebTools>[0]; warn(message: string): void;
}) {
  const central = await options.client.load();
  if (!central) options.warn("Router does not support integration settings; using deployment MCP and web search configuration.");
  const mcp = central?.mcpServers === undefined ? await loadOptionalMcpToolsFromConfigFile(options.mcpConfigPath)
    : await loadMcpToolsFromConfig({ servers: central.mcpServers });
  const web = central?.webSearch === undefined ? (options.webDisabled ? [] : createWebTools(options.webOptions))
    : createWebTools(central.webSearch).filter(tool => central.webSearch!.enabled || tool.name !== "websearch");
  const tools = [...web.map(tool => tool.name === "websearch" && central?.webSearch?.enabled ? options.client.guard(tool, "web_search", central) : tool),
    ...mcp.tools.map(tool => central?.mcpServers !== undefined ? options.client.guard(tool, `mcp:${tool.source!.id}`, central) : tool)];
  return { tools, mcp, revision: central?.revision };
}
