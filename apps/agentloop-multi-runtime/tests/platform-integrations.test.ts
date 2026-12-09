import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AppDatabase, type ToolExecutionContext } from "@zhujun/agentloop";
import { IdentityService } from "@zhujun/agentloop-identity";
import { AgentRegistry } from "../src/platform/registry.ts";
import { ControlPlaneStore } from "../src/router/persistence/control-plane-store.ts";
import { RouterService } from "../src/router/service/router-service.ts";
import { IntegrationSettingsService } from "../src/router/settings/integration-settings-service.ts";
import { platformAdminRequest } from "../src/router/admin/service/platform-admin-service.ts";
import { createRuntimeServices } from "../src/router/composition/runtime-services.ts";
import { createRouterHttpServer } from "../src/router/api/router-api.ts";
import { RouterIntegrations, loadHostIntegrationTools } from "../src/runtime-host/service/router-integrations.ts";

const mcp = { key: "amap-maps", displayName: "高德地图", url: "https://fixture.invalid/mcp", enabled: true, authKind: "query_parameter", authName: "key", trust: "untrusted" };
const mcpMetadata = { transport: "http", timeoutMs: 15000, protocolVersion: "2025-03-26",
  aliases: ["高德", "高德MCP", "amap", "高德地图", "高德地图 MCP"],
  capabilities: [{ id: "spatial_planning.route", category: "spatial_planning", label: "Route planning", description: "Plan routes and travel options using this map source." }] };
const search = { enabled: true, searchProvider: "bocha", searchEndpoint: "https://fixture.invalid/search" };
async function listen(server: ReturnType<typeof createServer>): Promise<string> { server.listen(0, "127.0.0.1"); await once(server, "listening"); return `http://127.0.0.1:${(server.address() as { port: number }).port}`; }
async function close(server: ReturnType<typeof createServer>) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }

export async function integrationFixture(database = new AppDatabase(":memory:")) {
  const registry = new AgentRegistry(database), store = new ControlPlaneStore(database, registry); await store.ready();
  await registry.registerAgent({ schema: "agentloop.agentManifest/v1", agentId: "example", displayName: "示例 Agent", description: "Test", capabilities: [] });
  await registry.registerRelease({ schema: "agentloop.agentRelease/v1", agentId: "example", releaseId: "r1", module: { specifier: "fixture", sha256: "1".repeat(64) }, kernel: "fixture", skills: "none", python: "none", executionConfig: "fixture", modelKeys: ["fixture"] });
  const deployment = { agentId: "example", releaseId: "r1", runtimeId: "host", storageDomainId: "private", protocolVersion: 2 as const, endpoint: "http://fixture", serviceTokenEnv: "HOST_TOKEN", modelKeys: ["fixture"], capabilities: [] };
  const binding = { agentId: "example", releaseId: "r1", runtimeId: "host", storageDomainId: "private", protocolVersion: 2 };
  await registry.registerDeployment(deployment); await registry.activate("example", "r1", "fixture");
  const integrations = new IntegrationSettingsService(database, registry, Buffer.alloc(32, 1));
  return { database, registry, store, integrations, deployment, binding };
}

test("encrypted integration settings survive reopen, retain only same-target secrets and reject stale/invalid saves", async () => {
  const root = await mkdtemp(join(tmpdir(), "integration-settings-")); let db = new AppDatabase(join(root, "control.db"));
  try {
    const { registry, integrations } = await integrationFixture(db);
    assert.equal((await integrations.adminSnapshot()).mcpConfigured, false);
    await integrations.save({ expectedRevision: 0, mcpServers: [{ ...mcp, ...mcpMetadata, secret: "synthetic-mcp-key" }], webSearch: { ...search, searchApiKey: "synthetic-search-key" } }, "admin");
    const serialized = JSON.stringify(await registry.list("platform-integrations")) + JSON.stringify(await registry.list("audit")) + JSON.stringify(await integrations.adminSnapshot());
    assert.ok(!serialized.includes("synthetic-mcp-key")); assert.ok(!serialized.includes("synthetic-search-key"));
    await integrations.save({ expectedRevision: 1, mcpServers: [{ ...mcp }], webSearch: search }, "admin");
    await assert.rejects(integrations.save({ expectedRevision: 1, webSearch: search }, "admin"), /revision_conflict/);
    for (const payload of [
      { mcpServers: [{ ...mcp, url: "https://new.invalid/mcp" }] },
      { webSearch: { ...search, searchEndpoint: "https://new.invalid/search" } },
      { mcpServers: [{ ...mcp, authKind: "api_key_header", authName: "X-Key" }] },
    ]) await assert.rejects(integrations.save({ expectedRevision: 2, ...payload }, "admin"), /credential_required/);
    for (const payload of [
      { mcpServers: [{ ...mcp, url: "https://fixture.invalid/mcp?key=leaked" }] },
      { mcpServers: [{ ...mcp }, { ...mcp, key: "AMAP_maps" }] },
      { webSearch: { ...search, searchEndpoint: "https://user:pass@fixture.invalid/search" } },
      { mcpServers: [{ ...mcp, command: "sh" }] },
    ]) await assert.rejects(integrations.save({ expectedRevision: 2, ...payload }, "admin"), /invalid_integration/);
    await registry.saveAgentSettings({ agentId: "example", expectedRevision: 0, skillNames: ["*"], mcpServerKeys: [mcp.key] }, "admin");
    await registry.saveAgentSettings({ agentId: "example", expectedRevision: 1, skillNames: [] }, "old-client");
    assert.deepEqual((await registry.agentSettings("example")).mcpServerKeys, [mcp.key], "old clients preserve MCP selection");
    const snapshot = await integrations.adminSnapshot(); await db.close(); db = new AppDatabase(join(root, "control.db"));
    const reopened = new IntegrationSettingsService(db, new AgentRegistry(db), Buffer.alloc(32, 1));
    assert.deepEqual(await reopened.adminSnapshot(), snapshot);
    const loaded = await reopened.forHost("example");
    assert.equal((loaded.mcpServers![0].auth as { value: string }).value, "synthetic-mcp-key");
    assert.equal(loaded.webSearch!.searchApiKey, "synthetic-search-key");
    assert.equal(loaded.mcpServers![0].protocolVersion, "2025-03-26");
    assert.equal(loaded.mcpServers![0].timeoutMs, 15000);
    assert.deepEqual(loaded.mcpServers![0].aliases, mcpMetadata.aliases, "old-client edits and SQL reopen preserve aliases");
    assert.deepEqual(loaded.mcpServers![0].capabilities, mcpMetadata.capabilities, "capabilities survive the same boundary");
    await assert.rejects(new IntegrationSettingsService(db, new AgentRegistry(db), Buffer.alloc(32, 2)).adminSnapshot(), /credentials_unavailable/);
    const outcomes = await Promise.allSettled([reopened.save({ expectedRevision: 2, webSearch: search }, "one"), reopened.save({ expectedRevision: 2, webSearch: search }, "two")]);
    assert.equal(outcomes.filter(result => result.status === "fulfilled").length, 1);
  } finally { await db.close(); await rm(root, { recursive: true, force: true }); }
});

test("local latest Report Agent refreshes the configured release snapshot on restart", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const registry = new AgentRegistry(database);
    await new ControlPlaneStore(database, registry).ready();
    await registry.registerAgent({ schema: "agentloop.agentManifest/v1", agentId: "report-agent", displayName: "Report Agent", description: "Local", capabilities: ["document"] });
    const release = { schema: "agentloop.agentRelease/v1" as const, agentId: "report-agent", releaseId: "report-headless-local", module: { specifier: "workspace:agents/report-agent", sha256: "1".repeat(64) }, kernel: "local", skills: "1".repeat(64), python: "local", executionConfig: "local", modelKeys: ["fixture"] };
    await registry.registerRelease(release);
    const binding = { agentId: release.agentId, releaseId: release.releaseId, runtimeId: "report-local", storageDomainId: "report-data", protocolVersion: 2 as const };
    await registry.registerDeployment({ ...binding, endpoint: "http://fixture", serviceTokenEnv: "HOST_TOKEN", modelKeys: ["fixture"], capabilities: [] });
    await registry.activate(release.agentId, release.releaseId, "local-test");
    const oldSkills = [{ name: "report", description: "Old description" }];
    const newSkills = [{ name: "report", description: "Current description" }];
    await registry.registerRuntimeSkills(binding, oldSkills);
    await registry.setUserAgents({ tenantId: "tenant", userId: "user", agentIds: [release.agentId] }, "local-test");
    await registry.saveAgentSettings({ agentId: release.agentId, storageDomainId: binding.storageDomainId, skillNames: ["report"], expectedRevision: 0 }, "local-test");
    const nextRelease = { ...release, module: { ...release.module, sha256: "2".repeat(64) }, skills: "2".repeat(64) };
    await registry.registerLocalLatestRelease(nextRelease, "local-test");
    assert.equal((await registry.release("report-agent", release.releaseId)).module.sha256, "2".repeat(64));
    assert.equal((await registry.authorizationOptions(release.agentId)).skills, undefined, "old catalog must not describe the refreshed package");
    await registry.registerRuntimeSkills(binding, newSkills);
    assert.deepEqual((await registry.authorizationOptions(release.agentId)).skills, newSkills);
    assert.deepEqual(await registry.resolve("tenant", "user", release.agentId), { agentId: release.agentId, releaseId: release.releaseId, storageDomainId: binding.storageDomainId });
    assert.deepEqual((await registry.moduleAccess("tenant", "user", binding)).skillNames, ["report"], "refresh preserves current Skill policy and existing session authorization");
    await assert.rejects(registry.registerRuntimeSkills(binding, oldSkills), /skill-catalog_immutable/, "replicas cannot disagree within a launch");
    // Recover databases already affected by the bug: release was updated, catalog was not.
    await registry.registerLocalLatestRelease(nextRelease, "local-test");
    assert.equal((await registry.authorizationOptions(release.agentId)).skills, undefined, "same-hash restart also reloads the Host Skill projection");
    await registry.registerRuntimeSkills(binding, newSkills);
    await registry.registerRelease(nextRelease);
    assert.deepEqual((await registry.authorizationOptions(release.agentId)).skills, newSkills, "ordinary release registration cannot reset catalogs");
    assert.equal((await registry.list<any>("audit")).some(row => row.action === "release.local_latest_refresh"), true);
    assert.equal((await registry.list<any>("audit")).filter(row => row.action === "release.local_skill_catalog_reset").length, 2);
    await assert.rejects(registry.registerLocalLatestRelease({ ...release, releaseId: "other-agent-r1" }, "local-test"), /invalid_local_latest_report_release/);
  } finally { await database.close(); }
});

test("admin HTTP registration and Agent selection reach real Host MCP handshake, tool call, search POST and immediate revocation", async () => {
  const f = await integrationFixture(), accounts = new AppDatabase(":memory:"), identity = new IdentityService(accounts);
  const owner = await identity.register("integration-admin@example.test", "synthetic-long-password"), user = await identity.register("integration-user@example.test", "synthetic-long-password");
  const token = "synthetic-service-token", calls: { path: string; key?: string | null; authorization?: string; protocol?: string; body: any }[] = [];
  const upstream = createServer(async (request, response) => {
    let raw = ""; for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw), url = new URL(request.url!, "http://fixture");
    calls.push({ path: url.pathname, key: url.searchParams.get("key"), authorization: request.headers.authorization, protocol: request.headers["mcp-protocol-version"] as string | undefined, body });
    response.setHeader("content-type", "application/json");
    if (url.pathname === "/search") { response.end(JSON.stringify({ data: { webPages: { value: [{ name: "Fixture source", url: "https://example.org/source", snippet: "Search evidence" }] } } })); return; }
    if (body.method === "notifications/initialized") { response.statusCode = 202; response.end(); return; }
    const result = body.method === "initialize" ? { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "fixture", version: "1" } }
      : body.method === "tools/list" ? { tools: [{ name: "maps", description: "Fixture maps", inputSchema: { type: "object" } }] }
      : { content: [{ type: "text", text: "Fixture map evidence" }] };
    response.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
  });
  const origin = await listen(upstream);
  const root = await mkdtemp(join(tmpdir(), "integration-legacy-file-")), legacyPath = join(root, "mcp.json");
  await writeFile(legacyPath, JSON.stringify({ servers: [{ key: "legacy-file", transport: "http", url: origin + "/mcp" }] }));
  const services = createRuntimeServices({ deployments: [f.deployment], environment: { HOST_TOKEN: token }, legacyGeneral: false, dispatchToken: token, attachmentToken: token, store: f.store, registry: f.registry, integrations: f.integrations });
  const router = createRouterHttpServer(new RouterService({ store: f.store, endpointFactory: () => { throw new Error("unused"); } }), { identity, ...services.api,
    platformAdmin: (principal, method, path, body) => platformAdminRequest(f.registry, principal, [owner.principal], method, path, body, undefined, undefined, undefined, undefined, undefined, f.integrations) });
  const routerUrl = await listen(router);
  const api = (path: string, body?: unknown, bearer = owner.token) => fetch(routerUrl + "/v1/platform/admin" + path, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const client = new RouterIntegrations({ routerUrl, runtimeId: "host", binding: f.binding, token });
  const load = () => loadHostIntegrationTools({ client, mcpConfigPath: "/nonexistent/deployment-mcp.json", webDisabled: true, webOptions: {}, warn: () => {} });
  const context = { grant: { runId: "integration-consumer" } } as ToolExecutionContext;
  try {
    const legacy = await loadHostIntegrationTools({ client, mcpConfigPath: legacyPath, webDisabled: true, webOptions: {}, warn: () => {} });
    assert.equal(legacy.mcp.loadedServers[0].key, "legacy-file", "new unsaved Router preserves deployment MCP file");
    assert.equal(legacy.tools.some(tool => tool.name === "websearch"), false, "unsaved Router preserves disabled search environment");
    calls.length = 0;
    assert.equal((await api("/integrations", undefined, user.token)).status, 403);
    assert.equal((await api("/integrations", { expectedRevision: 0, webSearch: search }, user.token)).status, 403);
    const saved = await api("/integrations", { expectedRevision: 0, mcpServers: [{ ...mcp, ...mcpMetadata, trust: "trusted", url: origin + "/mcp", secret: "synthetic-mcp-key" }], webSearch: { ...search, searchEndpoint: origin + "/search", searchApiKey: "synthetic-search-key" } });
    assert.equal(saved.status, 200); assert.ok(!(await saved.text()).includes("synthetic-"));
    await assert.rejects(new RouterIntegrations({ routerUrl, runtimeId: "host", token }).load(), /denied/);
    await assert.rejects(new RouterIntegrations({ routerUrl, runtimeId: "host", token, binding: { ...f.binding, agentId: "other" } }).load(), /denied/);
    assert.deepEqual((await load()).mcp.loadedServers, [], "new catalog grants nothing by default");
    assert.equal((await api("/agent-settings", { agentId: "example", expectedRevision: 0, skillNames: ["*"], mcpServerKeys: ["invented"] })).status, 400);
    assert.equal((await api("/agent-settings", { agentId: "example", expectedRevision: 0, skillNames: ["*"], mcpServerKeys: [mcp.key] })).status, 200);
    const host = await load(); assert.deepEqual(host.mcp.failedServers, []); assert.equal(host.mcp.loadedServers[0].toolCount, 1);
    assert.ok(!JSON.stringify(await client.load(true)).includes("synthetic-"), "live access response never carries secrets");
    const maps = host.tools.find(tool => tool.source?.id === mcp.key)!;
    assert.equal(maps.timeoutMs, 15000);
    assert.deepEqual(maps.source?.aliases, mcpMetadata.aliases);
    assert.deepEqual(maps.source?.capabilities, mcpMetadata.capabilities);
    assert.equal(maps.source?.displayName, "高德地图");
    const registryConfig = (await client.load())!.mcpServers![0];
    assert.equal(registryConfig.transport, "http"); assert.equal(registryConfig.trust, "trusted");
    await maps.execute(context, maps.parse({}));
    assert.equal(calls.find(call => call.body.method === "initialize")!.key, "synthetic-mcp-key");
    assert.equal(calls.find(call => call.body.method === "tools/call")!.key, "synthetic-mcp-key");
    for (const method of ["notifications/initialized", "tools/list", "tools/call"]) assert.equal(calls.find(call => call.body.method === method)!.protocol, "2025-03-26");
    const web = host.tools.find(tool => tool.name === "websearch")!;
    await web.execute(context, web.parse({ query: "Fixture evidence", numResults: 3 }));
    const request = calls.find(call => call.path === "/search")!;
    assert.equal(request.authorization, "Bearer synthetic-search-key"); assert.equal(request.body.query, "Fixture evidence"); assert.equal(request.body.count, 3); assert.equal(request.body.freshness, "noLimit");
    await f.integrations.save({ expectedRevision: 1, mcpServers: [{ ...mcp, url: origin + "/mcp", secret: "rotated-mcp-key" }] }, "admin");
    await assert.rejects(maps.execute(context, maps.parse({})), /revoked/, "old credentials stop immediately after rotation");
    const refreshed = (await load()).tools.find(tool => tool.source?.id === mcp.key)!;
    await refreshed.execute(context, refreshed.parse({}));
    assert.equal(calls.filter(call => call.body.method === "tools/call").at(-1)!.key, "rotated-mcp-key");
    assert.equal((await api("/agent-settings", { agentId: "example", expectedRevision: 1, skillNames: ["*"], mcpServerKeys: [] })).status, 200);
    const count = calls.length; await assert.rejects(refreshed.execute(context, refreshed.parse({})), /revoked/); assert.equal(calls.length, count);
    await f.integrations.save({ expectedRevision: 2, webSearch: { ...search, enabled: false, searchEndpoint: origin + "/search" } }, "admin");
    await assert.rejects(web.execute(context, web.parse({ query: "Fixture evidence" })), /revoked/);
    const restarted = await load(); assert.deepEqual(restarted.mcp.loadedServers, []); assert.ok(!restarted.tools.some(tool => tool.name === "websearch")); assert.ok(restarted.tools.some(tool => tool.name === "webfetch"));
    assert.deepEqual((await f.integrations.forHost("different-agent")).mcpServers, []);
  } finally { await close(router); await close(upstream); await f.database.close(); await accounts.close(); await rm(root, { recursive: true, force: true }); }
});

test("old Router and unsaved settings preserve deployment behavior; denied and malformed replies never fall back", async () => {
  const root = await mkdtemp(join(tmpdir(), "integration-legacy-"));
  const options = { routerUrl: "http://fixture", runtimeId: "host", token: "synthetic" };
  try {
    let warned = false;
    const client = new RouterIntegrations({ ...options, fetchImpl: async () => new Response("", { status: 404 }) });
    const tools = await loadHostIntegrationTools({ client, mcpConfigPath: join(root, "absent.json"), webDisabled: false, webOptions: {}, warn: () => { warned = true; } });
    assert.equal(warned, true); assert.ok(tools.tools.some(tool => tool.name === "websearch"));
    await assert.rejects(new RouterIntegrations({ ...options, fetchImpl: async () => new Response("", { status: 403 }) }).load(), /denied/);
    await assert.rejects(new RouterIntegrations({ ...options, fetchImpl: async () => Response.json({ schema: "unknown" }) }).load(), /invalid/);
    await assert.rejects(client.load(true), /denied/, "an old Router cannot silently allow managed tool calls");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("public Agent factory preserves module tools alongside platform MCP/search tools in a real Run", async () => {
  const { createAgentRuntime } = await import("../src/platform/runtime-factory.ts");
  const { ModelPlanner, runtimePersistence } = await import("@zhujun/agentloop");
  const { model } = await import("./fixtures/platform-synthetic-model.ts");
  const root = await mkdtemp(join(tmpdir(), "integration-module-run-")), db = new AppDatabase(":memory:");
  const binding = { agentId: "example", releaseId: "r1", storageDomainId: "private", runtimeId: "host", protocolVersion: 2 as const };
  let names: string[] = []; const layouts: unknown[] = [];
  let plannedSource: import("@zhujun/agentloop").RuntimeTool["source"];
  const observed = { ...model, complete: async (input: Parameters<typeof model.complete>[0]) => { layouts.push(input.promptLayout); return model.complete(input); } };
  const tool = (name: string): import("@zhujun/agentloop").RuntimeTool => ({ name, description: "Synthetic capability", inputSchema: { type: "object" }, executionMode: "parallel", replaySafe: true, parse: value => value, execute: async () => ({ ok: true }) });
  const runtime = await createAgentRuntime({ runtimeId: "host", state: runtimePersistence(db), catalogue: db, namespace: "fixture", workspaceRoot: join(root, "workspace"), archiveRoot: join(root, "archive"),
    skillOptions: { skillDirectories: [] }, runOptions: { modelFactory: () => observed, promptLayout: "stable-prefix-v1", plannerFactory: adapter => {
      const planner = new ModelPlanner(adapter); return { plan: (task, signal, emit) => { names = (task.availableTools ?? []).map(tool => tool.name); plannedSource = task.availableTools?.find(tool => tool.name === "mcp_amap_maps")?.source; return planner.plan(task, signal, emit); } };
    } },
    platformTools: [{ ...tool("mcp_amap_maps"), source: { id: mcp.key, displayName: mcp.displayName, aliases: mcpMetadata.aliases, capabilities: mcpMetadata.capabilities, transport: "mcp" } }, tool("websearch")],
    module: { manifest: { schema: "agentloop.agentManifest/v1", agentId: "example", displayName: "Example", description: "Fixture", capabilities: [] }, prepare: () => ({ runOptions: { tools: [tool("module_business")] } }) },
    deployment: { ...binding, endpoint: "http://fixture", serviceTokenEnv: "HOST_TOKEN", modelKeys: ["fixture"], capabilities: [] },
    release: { schema: "agentloop.agentRelease/v1", agentId: "example", releaseId: "r1", module: { specifier: "fixture", sha256: "1".repeat(64) }, kernel: "fixture", skills: "fixture", python: "none", executionConfig: "fixture", modelKeys: ["fixture"] },
    authorize: async () => {}, resourceImporter: () => ({ importForRun: async () => [] }), maxConcurrentRuns: 1, attachmentToken: "unused" });
  try {
    const dispatched = await runtime.host.dispatch({ schema: "agentloop.runtimeDispatch/v2", binding, subject: { tenantId: "tenant", userId: "user" }, assignmentId: "integration-run", dispatchKey: "integration-run", conversationId: "integration-run", input: "Hello", allowDangerousTools: false, requestedModelKey: "fixture", resourceRefs: [] });
    let result = await runtime.host.getRun(dispatched.remoteRunId);
    for (let attempt = 0; attempt < 100 && result.status === "running"; attempt++) { await new Promise(resolve => setTimeout(resolve, 20)); result = await runtime.host.getRun(dispatched.remoteRunId); }
    assert.equal(result.status, "completed");
    for (const name of ["mcp_amap_maps", "websearch", "module_business"]) assert.ok(names.includes(name), name + " must reach planner inventory");
    assert.deepEqual(plannedSource?.aliases, mcpMetadata.aliases);
    assert.deepEqual(plannedSource?.capabilities, mcpMetadata.capabilities);
    assert.ok(layouts.length > 0 && layouts.every(layout => layout === "stable-prefix-v1"));
  } finally { await runtime.close(); await db.close(); await rm(root, { recursive: true, force: true }); }
});


test("MCP metadata validates the loader contract and supports explicit clearing without changing credentials", async () => {
  const { integrations, registry, database } = await integrationFixture();
  try {
    const base = { ...mcp, secret: "synthetic-metadata-key" };
    await integrations.save({ expectedRevision: 0, mcpServers: [base] }, "old-client");
    assert.equal((await integrations.adminSnapshot()).mcpServers[0].aliases, undefined, "old records do not require migration");
    const bad = [
      { protocolVersion: "2099-01-01" }, { timeoutMs: 0 }, { timeoutMs: 1.5 }, { timeoutMs: 3_600_001 }, { transport: "stdio" },
      { aliases: "高德" }, { aliases: ["  "] }, { aliases: [false] },
      { capabilities: {} }, { capabilities: [{ id: "route" }] },
      { capabilities: [mcpMetadata.capabilities[0], mcpMetadata.capabilities[0]] },
      { capabilities: [{ ...mcpMetadata.capabilities[0], descriptin: "typo must not silently disappear" }] },
    ];
    for (const metadata of bad) await assert.rejects(integrations.save({ expectedRevision: 1, mcpServers: [{ ...base, ...metadata }] }, "admin"), /invalid_mcp_metadata/);
    assert.equal((await integrations.adminSnapshot()).revision, 1);
    await integrations.save({ expectedRevision: 1, mcpServers: [{ ...base, ...mcpMetadata,
      capabilities: [{ ...mcpMetadata.capabilities[0], producesEvidenceKinds: ["route_options"], sourceKinds: ["map_service"] }] }] }, "admin");
    await registry.saveAgentSettings({ agentId: "example", expectedRevision: 0, skillNames: ["*"], mcpServerKeys: [mcp.key] }, "admin");
    let host = await integrations.forHost("example");
    assert.deepEqual(host.mcpServers![0].capabilities![0].producesEvidenceKinds, ["route_options"]);
    const stamp = host.stamps[`mcp:${mcp.key}`];
    await integrations.save({ expectedRevision: 2, mcpServers: [{ ...mcp, protocolVersion: null, timeoutMs: null, aliases: [], capabilities: [] }] }, "admin");
    host = await integrations.forHost("example");
    assert.equal(host.mcpServers![0].protocolVersion, undefined);
    assert.equal(host.mcpServers![0].timeoutMs, undefined);
    assert.deepEqual(host.mcpServers![0].aliases, []); assert.deepEqual(host.mcpServers![0].capabilities, []);
    assert.equal((host.mcpServers![0].auth as { value: string }).value, "synthetic-metadata-key");
    assert.notEqual(host.stamps[`mcp:${mcp.key}`], stamp, "changed metadata invalidates the previous loaded tools");
  } finally { await database.close(); }
});
