import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { AppDatabase } from "@zhujun/agentloop";
import { IdentityService } from "@zhujun/agentloop-identity";
import { AgentRegistry } from "../../src/platform/registry.ts";
import { ControlPlaneStore } from "../../src/router/persistence/control-plane-store.ts";
import { RouterService } from "../../src/router/service/router-service.ts";
import { createRouterHttpServer } from "../../src/router/api/router-api.ts";
import { createRuntimeServices } from "../../src/router/composition/runtime-services.ts";
import { platformAdminRequest } from "../../src/router/admin/service/platform-admin-service.ts";
import { IntegrationSettingsService } from "../../src/router/settings/integration-settings-service.ts";
import { IntegrationProbeService } from "../../src/router/settings/integration-probe-service.ts";
import { createRuntimeHostHttpServer } from "../../src/runtime-host/api/runtime-host-api.ts";
import type { RuntimeHostService } from "../../src/runtime-host/service/runtime-host-service.ts";
export async function listen(server: Server): Promise<string> { server.listen(0, "127.0.0.1"); await once(server, "listening"); return `http://127.0.0.1:${(server.address() as { port: number }).port}`; }
export async function close(server: Server) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
export async function probeFixture(options: { probeSupported?: boolean } = {}) {
  const db = new AppDatabase(":memory:"), accounts = new AppDatabase(":memory:"), registry = new AgentRegistry(db), store = new ControlPlaneStore(db, registry); await store.ready();
  const identity = new IdentityService(accounts), owner = await identity.register("probe-admin@example.test", "synthetic-long-password"), user = await identity.register("probe-user@example.test", "synthetic-long-password");
  const calls: { path: string; method?: string; key?: string | null; auth?: string; protocol?: string; body: any }[] = [];
  const upstream = createServer(async (request, response) => {
    const url = new URL(request.url!, "http://fixture");
    let raw = ""; for await (const chunk of request) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    calls.push({ path: url.pathname, method: body.method ?? request.method, key: url.searchParams.get("key"), auth: request.headers.authorization, protocol: request.headers["mcp-protocol-version"] as string | undefined, body });
    response.setHeader("content-type", "application/json");
    if (url.pathname.endsWith("401")) { response.statusCode = 401; const value = url.searchParams.get("key") ?? request.headers.authorization ?? ""; response.end(JSON.stringify({ message: `Invalid key ${value} ${encodeURIComponent(value)}` })); return; }
    if (url.pathname.startsWith("/search")) { response.end(JSON.stringify({ data: { webPages: { value: url.pathname.endsWith("empty") ? [] : [{ name: "Fixture", url: "https://example.org/source", snippet: "Connection evidence" }] } } })); return; }
    if (url.pathname.endsWith("negotiated") && body.method !== "initialize" && request.headers["mcp-protocol-version"] !== "2025-03-26") { response.statusCode = 400; response.end("wrong negotiated version"); return; }
    if (request.method === "DELETE") { response.statusCode = 204; response.end(); return; }
    if (body.method === "notifications/initialized") { response.statusCode = 202; response.end(); return; }
    if (url.pathname.endsWith("slow")) { await new Promise(resolve => setTimeout(resolve, 100)); }
    const result = body.method === "initialize" ? { protocolVersion: url.pathname.endsWith("version") ? "2099-01-01" : url.pathname.endsWith("negotiated") ? "2025-03-26" : "2025-06-18", capabilities: {}, serverInfo: { name: "fixture", version: "1" } }
      : url.pathname.endsWith("malformed") ? { unknown: [] } : { tools: [{ name: "map_lookup", description: "Fixture", inputSchema: { type: "object" } }] };
    response.setHeader("mcp-session-id", "temporary-probe"); response.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
  });
  const origin = await listen(upstream), token = "synthetic-probe-host-token", secret = "synthetic-probe-secret+/?=";
  const binding = { agentId: "example", releaseId: "r1", storageDomainId: "private", runtimeId: "probe-host", protocolVersion: 2 as const };
  const host = createRuntimeHostHttpServer({} as RuntimeHostService, { dispatchToken: token, ...(options.probeSupported === false ? {} : { integrationProbe: { runtimeId: binding.runtimeId, binding } }), refresh: () => { throw new Error("probes must not require model refresh"); } });
  const hostUrl = await listen(host), deployment = { ...binding, endpoint: hostUrl, serviceTokenEnv: "HOST_TOKEN", modelKeys: ["fixture"], capabilities: [] };
  await registry.registerAgent({ schema: "agentloop.agentManifest/v1", agentId: "example", displayName: "Example", description: "Synthetic", capabilities: [] });
  await registry.registerRelease({ schema: "agentloop.agentRelease/v1", agentId: "example", releaseId: "r1", module: { specifier: "fixture", sha256: "1".repeat(64) }, kernel: "fixture", skills: "none", python: "none", executionConfig: "fixture", modelKeys: ["fixture"] });
  await registry.registerDeployment(deployment);
  await store.seedRuntimes([{ id: binding.runtimeId, endpoint: hostUrl, profile: "general", capabilities: [], maxConcurrentRuns: 1, activeRunCount: 0, status: "ready" }]);
  await store.heartbeat({ runtimeId: binding.runtimeId, status: "ready", activeRunCount: 0, queuedRunCount: 0, observedAt: Date.now() });
  const settings = new IntegrationSettingsService(db, registry, Buffer.alloc(32, 1));
  const mcp = { key: "amap-maps", displayName: "高德地图", enabled: true, authKind: "query_parameter", authName: "key", trust: "untrusted", url: origin + "/mcp", timeoutMs: 1000 };
  const search = { enabled: true, searchAuth: { kind: "bearer" as const }, searchRequest: { body: { query: { binding: "query" as const }, count: { binding: "numResults" as const }, freshness: "noLimit", summary: true } }, searchResponse: { itemsPointer: "/data/webPages/value", titlePointer: "/name", urlPointer: "/url", snippetPointer: "/snippet" }, searchEndpoint: origin + "/search" };
  await settings.save({ expectedRevision: 0, mcpServers: [{ ...mcp, secret }], webSearch: { ...search, searchApiKey: secret } }, "fixture");
  const services = createRuntimeServices({ deployments: [deployment], environment: { HOST_TOKEN: token }, legacyGeneral: false, dispatchToken: token, attachmentToken: token, store, registry, integrations: settings });
  const operations = () => store.adminOperations(120000), probes = new IntegrationProbeService(settings, operations, services.probeIntegration);
  const router = createRouterHttpServer(new RouterService({ store, endpointFactory: () => { throw new Error("no Run dispatch expected"); } }), { identity, ...services.api,
    platformAdmin: (principal, method, path, body) => platformAdminRequest(registry, principal, [owner.principal], method, path, body, undefined, undefined, operations, undefined, undefined, settings, probes) });
  const routerUrl = await listen(router);
  const api = (path: string, body?: unknown, bearer = owner.token) => fetch(routerUrl + "/v1/platform/admin" + path, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { api, routerUrl, hostUrl, owner, user, settings, probes, registry, store, calls, secret, origin, mcp, search, binding, token,
    close: async () => { await close(router); await close(host); await close(upstream); await db.close(); await accounts.close(); } };
}
