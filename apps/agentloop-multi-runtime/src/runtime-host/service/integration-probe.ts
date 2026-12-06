import { randomUUID } from "node:crypto";
import { createWebTools, parseMcpServersConfig, probeMcpServer, type ToolExecutionContext } from "@zhujun/agentloop";
import { probeSecrets, safeProbeText, type IntegrationProbePayload, type IntegrationProbeResult } from "../../shared/integration-probe-contracts.ts";

/** Uses the actual Host transport. Does not register tools, create Runs or mutate saved settings. */
export async function probeHostIntegration(runtimeId: string, raw: unknown): Promise<IntegrationProbeResult> {
  const start = Date.now(), payload = raw as IntegrationProbePayload;
  if (!payload || !["mcp", "search"].includes(payload.kind)) throw new Error("invalid_integration_probe");
  const base = { kind: payload.kind, runtimeId, checkedAt: start };
  let stage = payload.kind === "mcp" ? "initialize" : "search";
  let secrets: string[] = [];
  try {
    secrets = probeSecrets(payload);
    if (payload.kind === "mcp") {
      const server = parseMcpServersConfig({ servers: [payload.server] }).servers[0]!;
      const result = await probeMcpServer({ ...server, timeoutMs: Math.min(server.timeoutMs ?? 10000, 10000) }, { environment: {} });
      stage = result.stage;
      const negotiation = result.ok && result.serverProtocolVersion !== result.requestedProtocolVersion ? `已协商协议 ${result.serverProtocolVersion}（请求 ${result.requestedProtocolVersion}）。` : "";
      const summary = !result.ok ? result.message ?? "MCP 连接失败" : result.toolCount
        ? `${negotiation}MCP 握手和工具发现成功：${result.toolCount} 个工具${result.hasMore ? '（当前页，尚有后续页）' : ''}。未执行业务工具。`
        : "MCP 已连通，但没有发现可用工具，请检查服务和工具权限。";
      return { ...base, status: !result.ok ? "failure" : result.toolCount ? "success" : "warning", stage,
        summary: safeProbeText(summary, secrets), elapsedMs: Date.now() - start,
        ...(result.serverProtocolVersion ? { protocolVersion: safeProbeText(result.serverProtocolVersion, secrets, 64) } : {}),
        ...(result.toolCount === undefined ? {} : { toolCount: result.toolCount }),
        ...(result.toolNames ? { toolNames: result.toolNames.map(name => safeProbeText(name, secrets, 160)) } : {}) };
    }
    if (!payload.search || typeof payload.query !== "string" || !payload.query.trim() || payload.query.length > 512) throw new Error("invalid_search_probe");
    const tool = createWebTools({ ...payload.search, fetchTimeoutMs: 10000 }).find(tool => tool.name === "websearch")!;
    const result = await tool.execute({ grant: { runId: `integration-probe-${randomUUID()}` } } as ToolExecutionContext, tool.parse({ query: payload.query, numResults: 1 })) as { returned: number };
    if (!Number.isSafeInteger(result.returned) || result.returned < 0) throw new Error("invalid_search_probe_response");
    return { ...base, status: result.returned ? "success" : "warning", stage, elapsedMs: Date.now() - start,
      resultCount: result.returned, summary: result.returned ? `搜索请求成功，返回 ${result.returned} 条结果。` : "请求已返回，但没有可用搜索结果，尚不能确认搜索可用；请检查响应协议或更换测试词。" };
  } catch (error) {
    return { ...base, status: "failure", stage, elapsedMs: Date.now() - start, summary: safeProbeText(error instanceof Error ? error.message : String(error), secrets) };
  }
}
