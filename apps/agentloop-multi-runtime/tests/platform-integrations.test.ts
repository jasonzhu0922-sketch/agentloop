import { conversationDecisionArguments } from "../../../packages/agentloop/tests/fixtures/conversation-decision.ts";
import { PlanningRuntime } from "../../../packages/agentloop/dist/planning/goal-execution.js";
import { RESOLVER_ONLY_TEST_POLICY } from "../../../packages/agentloop/tests/fixtures/resolver-only-policy.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCipheriv } from "node:crypto";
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
import { HostDispatchStore } from "../src/runtime-host/persistence/host-dispatch-store.ts";

const mcp = { key: "amap-maps", displayName: "高德地图", url: "https://fixture.invalid/mcp", enabled: true, authKind: "query_parameter", authName: "key", trust: "untrusted" };
const routeCapability = { id: "spatial_planning.route", category: "spatial_planning", label: "Route planning", description: "Plan routes and travel options using this map source." };
const mcpMetadata = { transport: "http", timeoutMs: 15000, protocolVersion: "2025-03-26",
  aliases: ["高德", "高德MCP", "amap", "高德地图", "高德地图 MCP"],
  operationCapabilities: [{ toolName: "maps", capabilities: [routeCapability] }] };
const search = { enabled: true, searchAuth: { kind: "bearer" as const }, searchRequest: { body: { query: { binding: "query" as const }, count: { binding: "numResults" as const }, freshness: "noLimit", summary: true } }, searchResponse: { itemsPointer: "/data/webPages/value", titlePointer: "/name", urlPointer: "/url", snippetPointer: "/snippet" }, searchEndpoint: "https://fixture.invalid/search" };

test("retired encrypted operation metadata requires explicit migration and reopens through the same writer", async () => {
  const { integrations, registry, database } = await integrationFixture();
  try {
    const key = Buffer.alloc(32, 1), iv = Buffer.alloc(12, 2), cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from("platform-integrations"));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify({ mcpServers: [{ ...mcp,
      secret: "synthetic-migration-secret", capabilities: [routeCapability] }] })), cipher.final()]);
    await registry.put("platform-integrations", "current", { revision: 1, updatedAt: 1, iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"), ciphertext: ciphertext.toString("base64") });
    await assert.rejects(integrations.adminSnapshot(), /mcp_operation_capability_migration_required/);
    const migrated = await integrations.migrateOperationCapabilities({ [mcp.key]: [{ toolName: "maps", capabilityIds: [routeCapability.id] }] }, "migration-test");
    assert.equal(migrated.changed, true); assert.equal(migrated.revision, 2);
    const reopened = await new IntegrationSettingsService(database, registry, key).adminSnapshot();
    assert.deepEqual(reopened.mcpServers[0].operationCapabilities, [{ toolName: "maps", capabilities: [routeCapability] }]);
    assert.equal(reopened.mcpServers[0].credentialConfigured, true);
    assert.equal((await integrations.migrateOperationCapabilities({}, "migration-test")).changed, false);
    assert.equal((await integrations.adminSnapshot()).revision, 2);
  } finally { await database.close(); }
});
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
    await registry.saveAgentSettings({ agentId: "example", expectedRevision: 0, skillNames: ["*"], mcpBindings: [{key:mcp.key,toolAllowlist:"*"}] }, "admin");
    await registry.saveAgentSettings({ agentId: "example", expectedRevision: 1, skillNames: [] }, "old-client");
    assert.deepEqual((await registry.agentSettings("example")).mcpBindings?.map(b=>b.key), [mcp.key], "old clients preserve MCP selection");
    const snapshot = await integrations.adminSnapshot(); await db.close(); db = new AppDatabase(join(root, "control.db"));
    const reopened = new IntegrationSettingsService(db, new AgentRegistry(db), Buffer.alloc(32, 1));
    assert.deepEqual(await reopened.adminSnapshot(), snapshot);
    const loaded = await reopened.forHost("example", false, true, true);
    assert.equal((loaded.mcpServers![0].auth as { value: string }).value, "synthetic-mcp-key");
    assert.equal(loaded.webSearch!.searchApiKey, "synthetic-search-key");
    assert.equal(loaded.mcpServers![0].protocolVersion, "2025-03-26");
    assert.equal(loaded.mcpServers![0].timeoutMs, 15000);
    assert.deepEqual(loaded.mcpServers![0].aliases, mcpMetadata.aliases, "old-client edits and SQL reopen preserve aliases");
    assert.deepEqual(loaded.mcpServers![0].operationCapabilities, mcpMetadata.operationCapabilities, "capabilities survive the same boundary");
    await assert.rejects(new IntegrationSettingsService(db, new AgentRegistry(db), Buffer.alloc(32, 2)).adminSnapshot(), /credentials_unavailable/);
    const outcomes = await Promise.allSettled([reopened.save({ expectedRevision: 2, webSearch: search }, "one"), reopened.save({ expectedRevision: 2, webSearch: search }, "two")]);
    assert.equal(outcomes.filter(result => result.status === "fulfilled").length, 1);
  } finally { await db.close(); await rm(root, { recursive: true, force: true }); }
});

test("Report source updates require new immutable release and inventory identities", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const registry = new AgentRegistry(database); await new ControlPlaneStore(database,registry).ready();
    await registry.registerAgent({schema:"agentloop.agentManifest/v1",agentId:"report-agent",displayName:"Report Agent",description:"Local",capabilities:["document"]});
    const release={schema:"agentloop.agentRelease/v1" as const,agentId:"report-agent",releaseId:"report-headless-local",module:{specifier:"workspace:agents/report-agent",sha256:"1".repeat(64)},kernel:"local",skills:"1".repeat(64),python:"local",executionConfig:"local",modelKeys:["fixture"]};
    await registry.registerRelease(release);
    const binding={agentId:release.agentId,releaseId:release.releaseId,runtimeId:"report-local",storageDomainId:"report-data",protocolVersion:2 as const};
    await registry.registerDeployment({...binding,endpoint:"http://fixture",serviceTokenEnv:"HOST_TOKEN",modelKeys:["fixture"],capabilities:[]});await registry.activate(release.agentId,release.releaseId,"local-test");
    const oldSkills=[{name:"report",description:"Old description"}],newSkills=[{name:"report",description:"Current description"}];await registry.registerRuntimeSkills(binding,oldSkills);
    await registry.setUserAgents({tenantId:"tenant",userId:"user",agentIds:[release.agentId]},"local-test");await registry.saveAgentSettings({agentId:release.agentId,storageDomainId:binding.storageDomainId,skillNames:["report"],expectedRevision:0},"local-test");
    const nextRelease={...release,releaseId:"report-headless-next",module:{...release.module,sha256:"2".repeat(64)},skills:"2".repeat(64)};
    await assert.rejects(registry.registerRelease({...nextRelease,releaseId:release.releaseId}),/release_immutable/);
    assert.deepEqual((await registry.authorizationOptions(release.agentId)).skills,oldSkills);
    await registry.registerRelease(nextRelease);const nextBinding={...binding,releaseId:nextRelease.releaseId,runtimeId:"report-next"};
    await registry.registerDeployment({...nextBinding,endpoint:"http://next-fixture",serviceTokenEnv:"HOST_TOKEN",modelKeys:["fixture"],capabilities:[]});await registry.activate(release.agentId,nextRelease.releaseId,"local-test");
    assert.equal((await registry.authorizationOptions(release.agentId)).skills,undefined);await registry.registerRuntimeSkills(nextBinding,newSkills);
    assert.deepEqual((await registry.authorizationOptions(release.agentId)).skills,newSkills);assert.deepEqual((await registry.moduleAccess("tenant","user",binding)).skillNames,["report"]);
    await assert.rejects(registry.registerRuntimeSkills(nextBinding,oldSkills),/skill-catalog_immutable/);await registry.registerRelease(nextRelease);
    assert.deepEqual((await registry.authorizationOptions(release.agentId)).skills,newSkills);assert.deepEqual(await registry.release(release.agentId,release.releaseId),release);
    assert.equal((await registry.list<any>("audit")).some(row=>row.action==="release.local_latest_refresh"||row.action==="release.local_skill_catalog_reset"),false);
  } finally {await database.close();}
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
  const load = () => loadHostIntegrationTools({ client, webDisabled: true, webOptions: {}, warn: () => {} });
  const context = { grant: { runId: "integration-consumer", actorUserId:"test" } } as ToolExecutionContext;
  try {
    const legacy = await loadHostIntegrationTools({ client, webDisabled: true, webOptions: {}, warn: () => {}, ...{mcpConfigPath: legacyPath} });
    assert.deepEqual(legacy.mcp.loadedServers, []); assert.equal(calls.length,0,"no discovery without a binding");
    assert.equal(legacy.tools.some(tool => tool.name === "websearch"), false, "unsaved Router preserves disabled search environment");
    calls.length = 0;
    assert.equal((await api("/integrations", undefined, user.token)).status, 403);
    assert.equal((await api("/integrations", { expectedRevision: 0, webSearch: search }, user.token)).status, 403);
    const saved = await api("/integrations", { expectedRevision: 0, mcpServers: [{ ...mcp, ...mcpMetadata, trust: "trusted", url: origin + "/mcp", secret: "synthetic-mcp-key" }], webSearch: { ...search, searchEndpoint: origin + "/search", searchApiKey: "synthetic-search-key" } });
    assert.equal(saved.status, 200); assert.ok(!(await saved.text()).includes("synthetic-"));
    await assert.rejects(new RouterIntegrations({ routerUrl, runtimeId: "host", token }).load(), /denied/);
    await assert.rejects(new RouterIntegrations({ routerUrl, runtimeId: "host", token, binding: { ...f.binding, agentId: "other" } }).load(), /denied/);
    assert.deepEqual((await load()).mcp.loadedServers, [], "new catalog grants nothing by default");
    assert.equal((await api("/agent-settings", { agentId: "example", expectedRevision: 0, skillNames: ["*"], mcpBindings: [{key:"invented",toolAllowlist:"*"}] })).status, 400);
    assert.equal((await api("/agent-settings", { agentId: "example", expectedRevision: 0, skillNames: ["*"], mcpBindings: [{key:mcp.key,toolAllowlist:"*"}] })).status, 200);
    const host = await load(); assert.deepEqual(host.mcp.failedServers, []); assert.equal(host.mcp.loadedServers[0].toolCount, 1);
    assert.ok(!JSON.stringify(await client.load(true)).includes("synthetic-"), "live access response never carries secrets");
    const maps = host.tools.find(tool => tool.source?.id === mcp.key)!;
    assert.equal(maps.timeoutMs, 15000);
    assert.deepEqual(maps.source?.aliases, mcpMetadata.aliases);
    assert.deepEqual(maps.capabilities, [routeCapability]);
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
    assert.equal((await api("/agent-settings", { agentId: "example", expectedRevision: 1, skillNames: ["*"], mcpBindings: [] })).status, 200);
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
    const tools = await loadHostIntegrationTools({ client, webDisabled: false, webOptions: {}, warn: () => { warned = true; } });
    assert.equal(warned, true); assert.ok(tools.tools.some(tool => tool.name === "websearch"));
    await assert.rejects(new RouterIntegrations({ ...options, fetchImpl: async () => new Response("", { status: 403 }) }).load(), /denied/);
    await assert.rejects(new RouterIntegrations({ ...options, fetchImpl: async () => Response.json({ schema: "unknown" }) }).load(), /invalid/);
    await assert.rejects(client.load(true), /denied/, "an old Router cannot silently allow managed tool calls");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("public Agent factory preserves module tools alongside platform MCP/search tools in a real Run", async t => {
  const { createAgentRuntime } = await import("../src/platform/runtime-factory.ts");
  const { runtimePersistence } = await import("@zhujun/agentloop");
  const { model } = await import("./fixtures/platform-synthetic-model.ts");
  const root = await mkdtemp(join(tmpdir(), "integration-module-run-")), db = new AppDatabase(":memory:");
  const binding = { agentId: "example", releaseId: "r1", storageDomainId: "private", runtimeId: "host", protocolVersion: 2 as const };
  let names: string[] = []; const layouts: unknown[] = [];
  let knowledgeSeen = false;
  let plannedSource: import("@zhujun/agentloop").RuntimeTool["source"];
  let plannedCapabilities: import("@zhujun/agentloop").RuntimeTool["capabilities"];
  const plan = PlanningRuntime.prototype.plan;
  t.mock.method(PlanningRuntime.prototype, "plan", function (this: PlanningRuntime, ...args: Parameters<typeof plan>) {
    const [task] = args;
    knowledgeSeen = task.planningExtensionContexts?.some(context => context.extensionName === "example-knowledge" && context.advisory) === true;
    names = (task.availableTools ?? []).map(tool => tool.name);
    const tool = task.availableTools?.find(tool => tool.name === "mcp_amap_maps");
    plannedSource = tool?.source;
    plannedCapabilities = tool?.capabilities;
    return plan.apply(this, args);
  });
  const observed = { ...model, complete: async (input: Parameters<typeof model.complete>[0]) => { layouts.push(input.promptLayout); return model.complete(input); } };
  const tool = (name: string): import("@zhujun/agentloop").RuntimeTool => ({ name, description: "Synthetic capability", inputSchema: { type: "object" }, executionMode: "parallel", replaySafe: true, parse: value => value, execute: async () => ({ ok: true }) });
  const runtime = await createAgentRuntime({ runtimeId: "host", state: runtimePersistence(db), catalogue: db, namespace: "fixture", workspaceRoot: join(root, "workspace"), archiveRoot: join(root, "archive"),
    skillOptions: { skillDirectories: [] }, runOptions: { modelFactory: () => observed, promptLayout: "stable-prefix-v1" }, workPolicy: RESOLVER_ONLY_TEST_POLICY,
    platformTools: [{ ...tool("mcp_amap_maps"), capabilities: [routeCapability], source: { id: mcp.key, displayName: mcp.displayName, aliases: mcpMetadata.aliases, transport: "mcp" } }, tool("websearch")],
    module: { manifest: { schema: "agentloop.agentManifest/v1", agentId: "example", displayName: "Example", description: "Fixture", capabilities: [] }, prepare: () => ({ tools: [tool("module_business")],
      planningKnowledge: { name: "example-knowledge", forSkills: () => ({ schema: "agentloop.planningExtensionContext/v1", extensionName: "example-knowledge", kind: "domain_knowledge", content: { rule: "Use current MCP facts." } }) } }) },
    deployment: { ...binding, endpoint: "http://fixture", serviceTokenEnv: "HOST_TOKEN", modelKeys: ["fixture"], capabilities: [] },
    release: { schema: "agentloop.agentRelease/v1", agentId: "example", releaseId: "r1", module: { specifier: "fixture", sha256: "1".repeat(64) }, kernel: "fixture", skills: "fixture", python: "none", executionConfig: "fixture", modelKeys: ["fixture"] },
    authorize: async () => {}, resourceImporter: () => ({ importForRun: async () => [] }), maxConcurrentRuns: 1, attachmentToken: "unused" });
  try {
    const dispatched = await runtime.host.dispatch({ schema: "agentloop.runtimeDispatch/v2", binding, subject: { tenantId: "tenant", userId: "user" }, assignmentId: "integration-run", dispatchKey: "integration-run", conversationId: "integration-run", input: "Hello", allowDangerousTools: false, requestedModelKey: "fixture", resourceRefs: [] });
    let result = await runtime.host.getRun(dispatched.remoteRunId);
    for (let attempt = 0; attempt < 100 && result.status === "running"; attempt++) { await new Promise(resolve => setTimeout(resolve, 20)); result = await runtime.host.getRun(dispatched.remoteRunId); }
    assert.equal(result.status, "completed");
    assert.equal(knowledgeSeen, true, "knowledge reaches the Host-owned Planner");
    for (const name of ["mcp_amap_maps", "websearch", "module_business"]) assert.ok(names.includes(name), name + " must reach planner inventory");
    assert.deepEqual(plannedSource?.aliases, mcpMetadata.aliases);
    assert.deepEqual(plannedCapabilities, [routeCapability]);
    assert.ok(layouts.length > 0 && layouts.every(layout => layout === "stable-prefix-v1"));
  } finally { await runtime.close(); await db.close(); await rm(root, { recursive: true, force: true }); }
});


for (const [sample, origin, destination, withKnowledge, revokeAt] of [
  ["revoked-resolver", "A", "B", true, "resolver"],
  ["revoked-planner", "A", "B", true, "planner"],
  ["revoked-first-decision", "A", "B", true, "first_decision"],
  ["7e4f6bef", "人民广场", "西溪湿地", false], ["df267ce7", "宝山黄金广场", "杭州千岛湖", true],
  ["knowledge-only", "A", "B", true],
] as const) test(`${sample}: deployed Host uses kernel method selection before route execution without a named provider`, async t => {
  const { createAgentRuntime } = await import("../src/platform/runtime-factory.ts");
  const { runtimePersistence } = await import("@zhujun/agentloop");
  const root = await mkdtemp(join(tmpdir(), "route-method-")), db = new AppDatabase(":memory:");
  const state = runtimePersistence(db);
  const binding = { agentId: "example", releaseId: "r1", storageDomainId: "private", runtimeId: "host", protocolVersion: 2 as const };
  let revoked = false;
  const goal = "帮我规划上海到杭州的驾车路线";
  const calls: string[] = [];
  let plans = 0, asked = false;
  const operation = (name: string, capability = routeCapability): import("@zhujun/agentloop").RuntimeTool => ({
    name, description: "Fixture operation", source: { id: mcp.key, transport: "mcp" }, capabilities: [capability],
    inputSchema: { type: "object" }, effect: "read", executionMode: "parallel", replaySafe: true, parse: value => value,
    execute: async () => {
      calls.push(name);
      return { ...(/geo$/.test(name) ? { origin, destination, points: ["A", "B"] } : { route: "fixture-road", distanceKm: 222, minutes: 180 }),
        evidenceReceipt: { schema: "agentloop.toolEvidenceReceipt/v1", evidenceKinds: { satisfied: ["source_summary"], caveated: [], failed: [] } } };
    },
  });
  const geo = "mcp_amap_maps_geo", driving = "mcp_amap_maps_direction_driving", weather = "mcp_amap_maps_weather";
  const runtime = await createAgentRuntime({ runtimeId: "host", state, catalogue: db, namespace: "route",
    workspaceRoot: join(root, "workspace"), archiveRoot: join(root, "archive"), skillOptions: { skillDirectories: [] },
    platformTools: [operation(geo), operation(driving), operation(weather, { id: "weather.current", category: "weather", label: "Weather", description: "Current weather" })],
    module: { manifest: { schema: "agentloop.agentManifest/v1", agentId: "example", displayName: "Example", description: "Fixture", capabilities: [] },
      prepare: () => withKnowledge ? { planningKnowledge: { name: "route-knowledge", forSkills: () => ({
        schema: "agentloop.planningExtensionContext/v1", extensionName: "route-knowledge", kind: "domain_knowledge",
        content: { rule: "Use current MCP facts." },
      }) } } : {} },
    deployment: { ...binding, endpoint: "http://fixture", serviceTokenEnv: "HOST_TOKEN", modelKeys: ["fixture"], capabilities: [] },
    release: { schema: "agentloop.agentRelease/v1", agentId: "example", releaseId: "r1", module: { specifier: "fixture", sha256: "1".repeat(64) }, kernel: "fixture", skills: "fixture", python: "none", executionConfig: "fixture", modelKeys: ["fixture"] },
    ...(revokeAt === "resolver" || revokeAt === "planner" ? { workPolicy: RESOLVER_ONLY_TEST_POLICY } : {}),
    authorize: async () => { if (revoked) throw Error("fixture authorization revoked"); },
    resourceImporter: () => ({ importForRun: async () => [] }), maxConcurrentRuns: 1, attachmentToken: "unused",
    runOptions: { assessmentMode: "auto_approve", promptLayout: "history-prefix-v1", modelFactory: () => ({
      limits: { contextWindowTokens: 128000, maxOutputTokens: 4096 }, complete: async request => {
        const names = request.tools.map(tool => tool.name);
        const call = (name: string, args: Record<string, unknown>) => ({ content: "", finishReason: "tool_calls" as const,
          toolCalls: [{ id: name, name, arguments: args }] });
        if (names.includes("submit_first_decision")) {
          if (revokeAt) revoked = true;
          plans++;
          const schema = request.tools[0]!.inputSchema as any;
          const work = schema.oneOf.find((branch: any) => branch.title === "work");
          assert.ok(work.properties.capabilityIds.items.enum.includes(routeCapability.id));
          assert.equal(work.properties.skillIds, undefined);
          return call("submit_first_decision", conversationDecisionArguments(request, { taskIntent: { fileRequests: [] }, evidenceStrategy: "source_grounded", capabilityIds: [routeCapability.id] }));
        }
        if (names.includes("resolve_conversation_turn") && revokeAt === "resolver") revoked = true;
        if (names.includes("resolve_conversation_turn")) return call("resolve_conversation_turn", {
          mode: "execute", relation: "new_goal", inputs: [], effectiveGoal: goal,
          taskIntent: { fileRequests: [], operation: "analysis" },
          evidenceStrategy: "source_grounded", userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
        });
        if (request.phase === "planning") {
          plans++;
          assert.deepEqual(names, ["select_methods", "request_planning_input", "request_work_graph", "report_unavailable_method"]);
          const context = request.runtimeContext!.content;
          assert.equal(context.includes("Use current MCP facts."), withKnowledge);
          assert.equal(context.split(routeCapability.id).length, 2);
          assert.ok(context.includes(routeCapability.description) && context.includes("weather.current"));
          assert.ok(!context.includes(geo) && !context.includes(driving));
          assert.deepEqual((request.tools[0]!.inputSchema as any).required, ["capabilityIds"]);
          if (revokeAt === "planner") revoked = true;
          return call("select_methods", { capabilityIds: [routeCapability.id] });
        }
        assert.ok(names.includes(geo) && names.includes(driving) && !names.includes(weather), JSON.stringify(names));
        if (!asked) {
          asked = true;
          return call("request_human_loop", { kind: "input", title: "确认起终点", prompt: "从哪里出发，到哪里？",
            rationale: "城市范围内有多个起终点", evidenceRefs: [], resume: { mode: "continue_step" },
            responseSchema: { type: "form", fields: [
              { id: "origin", label: "起点", valueType: "text", required: true },
              { id: "destination", label: "终点", valueType: "text", required: true },
            ] } });
        }
        if (!calls.length) {
          const supplied = JSON.stringify([request.runtimeContext, request.messages]);
          assert.ok(supplied.includes(origin) && supplied.includes(destination));
          return call(geo, { origin, destination });
        }
        if (calls.length === 1) return call(driving, { points: ["A", "B"] });
        return { content: `${origin}到${destination}经 fixture-road，222 公里，180 分钟。`, finishReason: "stop", toolCalls: [] };
      },
    }) },
  });
  t.after(async () => { await runtime.close(); await db.close(); await rm(root, { recursive: true, force: true }); });
  const { remoteRunId } = await runtime.host.dispatch({ schema: "agentloop.runtimeDispatch/v2", binding,
    subject: { tenantId: "tenant", userId: "owner" }, assignmentId: sample, dispatchKey: sample,
    conversationId: sample, input: goal, allowDangerousTools: false, requestedModelKey: "fixture", resourceRefs: [] });
  await runtime.runs.whenRunIdle(remoteRunId);
  if (revokeAt) {
    const row = (await state.records.find("runs", { id: remoteRunId }))[0]!;
    const events = await runtime.runs.events(row.owner_user_id, remoteRunId);
    assert.equal(revoked, true);
    assert.equal(row.status, "failed");
    assert.equal(plans, revokeAt === "resolver" ? 0 : 1);
    assert.equal(events.some(e => e.type === "conversation.turn.resolved"), revokeAt === "planner");
    assert.ok(!events.some(e => ["plan.admitted", "planning.draft.received", "run.waiting_user"].includes(e.type)));
    assert.deepEqual(calls, []);
    return;
  }
  const question = await runtime.host.currentHumanLoop(remoteRunId);
  assert.ok(question);
  await runtime.host.respondHumanLoop(remoteRunId, question.id, { value: { origin, destination }, expectedRevision: question.revision });
  await runtime.runs.whenRunIdle(remoteRunId);
  const run = await runtime.host.getRun(remoteRunId);
  const owner = (await state.records.find("runs", { id: remoteRunId }))[0]!.owner_user_id;
  const events = await runtime.runs.events(owner, remoteRunId);
  assert.equal(run.status, "completed", JSON.stringify(events.filter(e => /failed|rejected/.test(e.type)).slice(-2)));
  assert.equal(plans, 1);
  assert.equal(events.filter(e => e.type === "human_loop.answered").length, 1);
  assert.deepEqual(calls, [geo, driving]);
  const step = events.find(e => e.type === "plan.step.started")!.data;
  assert.deepEqual(step.skillIds, []);
  assert.ok((step.requiredCapabilities as string[]).includes(routeCapability.id));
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
      { operationCapabilities: {} }, { operationCapabilities: [{ id: "route" }] },
      { operationCapabilities: [{ toolName: "maps", capabilities: [routeCapability, routeCapability] }] },
      { operationCapabilities: [{ toolName: "maps", capabilities: [{ ...routeCapability, descriptin: "typo must not silently disappear" }] }] },
    ];
    for (const metadata of bad) await assert.rejects(integrations.save({ expectedRevision: 1, mcpServers: [{ ...base, ...metadata }] }, "admin"), /invalid_mcp_metadata/);
    assert.equal((await integrations.adminSnapshot()).revision, 1);
    await integrations.save({ expectedRevision: 1, mcpServers: [{ ...base, ...mcpMetadata,
      operationCapabilities: [{ toolName: "maps", capabilities: [{ ...routeCapability, producesEvidenceKinds: ["route_options"], sourceKinds: ["map_service"] }] }] }] }, "admin");
    await registry.saveAgentSettings({ agentId: "example", expectedRevision: 0, skillNames: ["*"], mcpBindings: [{key:mcp.key,toolAllowlist:"*"}] }, "admin");
    let host = await integrations.forHost("example");
    assert.deepEqual(host.mcpServers![0].operationCapabilities![0].capabilities[0].producesEvidenceKinds, ["route_options"]);
    const stamp = host.stamps[`mcp:${mcp.key}`];
    await integrations.save({ expectedRevision: 2, mcpServers: [{ ...mcp, protocolVersion: null, timeoutMs: null, aliases: [], operationCapabilities: [] }] }, "admin");
    host = await integrations.forHost("example");
    assert.equal(host.mcpServers![0].protocolVersion, undefined);
    assert.equal(host.mcpServers![0].timeoutMs, undefined);
    assert.deepEqual(host.mcpServers![0].aliases, []); assert.deepEqual(host.mcpServers![0].operationCapabilities, []);
    assert.equal((host.mcpServers![0].auth as { value: string }).value, "synthetic-metadata-key");
    assert.notEqual(host.stamps[`mcp:${mcp.key}`], stamp, "changed metadata invalidates the previous loaded tools");
  } finally { await database.close(); }
});

test("dynamic MCP request headers resolve the authorized Run subject, fail closed on missing attributes, and reject forged bindings", async () => {
  const f = await integrationFixture();
  try {
    const identity = new IdentityService(f.database), admin = await identity.register("mcp-header-admin@example.test", "synthetic-long-password"), user = await identity.register("mcp-header-user@example.test", "synthetic-long-password");
    await f.registry.registerDeployment({ ...f.deployment, endpoint: "http://fixture", serviceTokenEnv: "HOST_TOKEN" });
    let userNumber: string | undefined = "000017";
    const accounts = { attributes: async (subject: { tenantId: string; userId: string }) => {
      if (subject.userId !== user.principal.userId) throw new Error("identity owner mismatch");
      return { ...(userNumber ? { userNumber } : {}), email: user.principal.email };
    }, assertEnabled: async () => {} };
    const runtime = createRuntimeServices({ deployments: [f.deployment], environment: { HOST_TOKEN: "synthetic-host-token" }, legacyGeneral: false,
      dispatchToken: "synthetic-dispatch-token", attachmentToken: "synthetic-attachment-token", store: f.store, registry: f.registry, integrations: f.integrations,
      authorizeSubject: accounts.assertEnabled, subjectAttributes: accounts.attributes });
    await f.integrations.save({ expectedRevision: 0, mcpServers: [{ key: "employee-ask", displayName: "Employee ask", enabled: true, authKind: "bearer", secret: "synthetic-app-token", trust: "untrusted", url: "https://fixture.invalid/mcp", requestHeaders: [{ name: "X-XAgent-Employee-No", source: "userAttribute", attribute: "userNumber" }] }] }, "admin");
    await f.registry.saveAgentSettings({ agentId: "example", expectedRevision: 0, skillNames: [], mcpBindings: [{key:"employee-ask",toolAllowlist:"*"}] }, "admin");
    await f.registry.setUserAgents({ tenantId: user.principal.tenantId, userId: user.principal.userId, agentIds: ["example"] }, "admin");
    await f.store.seedRuntimes([{ id: "host", endpoint: "http://fixture", profile: "general", capabilities: [], status: "ready", maxConcurrentRuns: 1, activeRunCount: 0 }]);
    await f.store.heartbeat({ generation:1,sequence:1,instances:[{binding:f.deployment,status:"ready",activeRunCount:0}],runtimeId: "host", status: "ready", activeRunCount: 0, queuedRunCount: 0, observedAt: Date.now() });
    const assignment = await f.store.reserve({ ...user.principal, ownerUserId: user.principal.userId, conversationId: "conversation-headers", clientMessageId: "message-headers", input: "query", agentId: "example", requestedModelKey: "fixture" }, { heartbeatTtlMs: 60_000, reservationTtlMs: 30_000 });
    const dispatch = { schema: "agentloop.runtimeDispatch/v2" as const, assignmentId: assignment.id, dispatchKey: assignment.dispatchKey, subject: { tenantId: user.principal.tenantId, userId: user.principal.userId }, conversationId: assignment.conversationId, input: "query", requestedModelKey: "fixture", allowDangerousTools: false, resourceRefs: [], binding: assignment.binding! };
    const router = createRuntimeServices({ deployments: [f.deployment], environment: { HOST_TOKEN: "synthetic-host-token" }, legacyGeneral: false,
      dispatchToken: "synthetic-dispatch-token", attachmentToken: "synthetic-attachment-token", store: f.store, registry: f.registry, integrations: f.integrations,
      authorizeSubject: accounts.assertEnabled, subjectAttributes: accounts.attributes });
    const response = await router.api.integrationConfiguration!({ runtimeId: "host", binding: { ...f.binding, runtimeId: "host" }, accessOnly: true,
      capabilities: ["mcp-request-headers-v1"], execution: { dispatch, serverKey: "employee-ask", stamp: (await f.integrations.forHost("example", false, true)).stamps["mcp:employee-ask"]! } }, "Bearer synthetic-host-token");
    assert.equal((response as { executionHeaders?: Record<string, string> }).executionHeaders?.["X-XAgent-Employee-No"], "000017");
    userNumber = undefined;
    await assert.rejects(router.api.integrationConfiguration!({ runtimeId: "host", binding: { ...f.binding, runtimeId: "host" }, accessOnly: true,
      capabilities: ["mcp-request-headers-v1"], execution: { dispatch, serverKey: "employee-ask", stamp: (await f.integrations.forHost("example", false, true)).stamps["mcp:employee-ask"]! } }, "Bearer synthetic-host-token"), /mcp_user_attribute_missing:userNumber/);
    await assert.rejects(router.api.integrationConfiguration!({ runtimeId: "host", binding: { ...f.binding, runtimeId: "host" }, accessOnly: true,
      capabilities: ["mcp-request-headers-v1"], execution: { dispatch: { ...dispatch, subject: { ...dispatch.subject, userId: "other-user" } }, serverKey: "employee-ask", stamp: (await f.integrations.forHost("example", false, true)).stamps["mcp:employee-ask"]! } }, "Bearer synthetic-host-token"), /dispatch_binding_denied/);
    void admin;
  } finally { await f.database.close(); }
});

test("MCP registry exposes and forwards the 2025-11-25 protocol version", async () => {
  const { integrations, registry, database } = await integrationFixture();
  try {
    await integrations.save({ expectedRevision: 0, mcpServers: [{ ...mcp, secret: "synthetic-protocol-key", protocolVersion: "2025-11-25" }] }, "admin");
    assert.ok((await integrations.adminSnapshot()).mcpProtocolVersions.includes("2025-11-25"));
    await registry.saveAgentSettings({ agentId: "example", expectedRevision: 0, skillNames: ["*"], mcpBindings: [{key:mcp.key,toolAllowlist:"*"}] }, "admin");
    const host = await integrations.forHost("example");
    assert.equal(host.mcpServers?.[0]?.protocolVersion, "2025-11-25");
  } finally { await database.close(); }
});

test("same Host settings limit native operations and invalidate a removed then restored binding",async t=>{
  const f=await integrationFixture();t.after(()=>f.database.close());
  await f.integrations.save({expectedRevision:0,mcpServers:[{...mcp,authKind:"none",authName:undefined}]},"admin");
  const bind=(expectedRevision:number, tools:string[])=>f.registry.saveAgentSettings({agentId:"example",expectedRevision,
    mcpBindings:[{key:mcp.key,toolAllowlist:tools}]},"admin");
  await bind(0,["read"]);
  const first=await f.integrations.forHost("example");
  assert.deepEqual(first.mcpServers?.[0]?.toolAllowlist,["read"]);
  await bind(1,[]);assert.deepEqual((await f.integrations.forHost("example")).mcpServers,[]);
  await bind(2,["read"]);assert.notDeepEqual((await f.integrations.forHost("example")).stamps,first.stamps);
});

test("endpoint and credential rotation invalidate only consumers and never revive earlier stamps",async t=>{
  const {database,registry,integrations}=await integrationFixture();
  t.after(()=>database.close());
  await registry.registerAgent({schema:"agentloop.agentManifest/v1",agentId:"second",displayName:"Second",description:"second",capabilities:[]});
  const original={...mcp,secret:"fixture-key"},other={...original,key:"other"};
  const save=(expectedRevision:number,left:typeof original)=>integrations.save({expectedRevision,mcpServers:[left,other]},"test");
  await save(0,original);
  for(const [agentId,key] of [["example",original.key],["second",other.key]]) {
    await registry.saveAgentSettings({agentId,expectedRevision:0,mcpBindings:[{key,toolAllowlist:["maps"]}]},"test");
  }
  const stamp=async(id:string)=>Object.values((await integrations.forHost(id,true)).stamps)[0];
  const initial=await stamp("example"),stable=await stamp("second");
  const unique=new Set([initial]);
  let revision=1;
  for(const left of [{...original,secret:"fixture-key-2"},original,{...original,url:"https://other.invalid/mcp"},original]){
    await save(revision++,left);
    unique.add(await stamp("example"));
    assert.equal(await stamp("second"),stable);
    await assert.rejects(integrations.executionHeaders("example",original.key,initial,{userId:"owner"}),/revoked/);
  }
  assert.equal(unique.size,5);
  const current=await integrations.forHost("example");
  const client=new RouterIntegrations({routerUrl:"http://fixture.invalid",runtimeId:"host",token:"test",
    fetchImpl:async()=>Response.json({...current,stamps:{}})});
  await assert.rejects(client.load(),/stamp_missing/);
});
