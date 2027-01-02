import { PlanningRuntime } from "../../../packages/agentloop/dist/planning/goal-execution.js";
import { RESOLVER_ONLY_TEST_POLICY } from "../../../packages/agentloop/tests/fixtures/resolver-only-policy.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { AppDatabase, runtimePersistence, removeSkillPackage, type ToolExecutionContext } from "@zhujun/agentloop";
import { IdentityService } from "@zhujun/agentloop-identity";
import { chromium } from "playwright-core";
import { AgentRegistry } from "../src/platform/registry.ts";
import { LEGACY_GENERAL_SCOPE } from "../src/platform/contracts.ts";
import { ControlPlaneStore } from "../src/router/persistence/control-plane-store.ts";
import { RouterService } from "../src/router/service/router-service.ts";
import { platformAdminRequest } from "../src/router/admin/service/platform-admin-service.ts";
import { IntegrationSettingsService } from "../src/router/settings/integration-settings-service.ts";
import { createRuntimeServices } from "../src/router/composition/runtime-services.ts";
import { createRouterHttpServer } from "../src/router/api/router-api.ts";
import { RouterIntegrations, loadHostIntegrationTools } from "../src/runtime-host/service/router-integrations.ts";
import { createAgentRuntime } from "../src/platform/runtime-factory.ts";
import { createRuntimeHostHttpServer } from "../src/runtime-host/api/runtime-host-api.ts";
import { createWebServer } from "../web/server.mjs";
// @ts-expect-error Browser ES module has no TypeScript declarations.
import { enabledAgentIds } from "../web/admin/user-agent-picker.js";
import { model } from "./fixtures/platform-synthetic-model.ts";

async function listen(server: ReturnType<typeof createServer>) {
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
async function close(server: ReturnType<typeof createServer>) {
  server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
}
const manifest = { schema: "agentloop.agentManifest/v1" as const, agentId: "general-agent", displayName: "Custom general", description: "Explicit deployment", capabilities: [] };

test("default Router executable bootstraps managed general identity from its actual deployment configuration", { timeout: 30000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "builtin-router-startup-"));
  const hostProbe=createServer(), hostUrl=await listen(hostProbe); await close(hostProbe);
  const portProbe = createServer(), origin = await listen(portProbe); await close(portProbe);
  const path = join(root, "router.sqlite"), config = join(root, "runtimes.json");
  await writeFile(config, JSON.stringify({ schema: "agentloop.multiRuntimeConfig/v1", runtimes: [{ id: "actual-general-host", endpoint: hostUrl, profile: "general", capabilities: [], maxConcurrentRuns: 1 }] }));
  const child = spawn(process.execPath, [fileURLToPath(new URL("../src/router/main.ts", import.meta.url))], { env: { ...process.env,
    HOST: "127.0.0.1", PORT: new URL(origin).port, AGENT_PLATFORM_CONFIG_PATH: "", RUNTIME_CONFIG_PATH: config,
    AGENTLOOP_ROUTER_STATE_DRIVER: "sqlite", AGENTLOOP_ROUTER_STATE_SQLITE_PATH: path,
    IDENTITY_SERVICE_URL: "http://127.0.0.1:9", PLATFORM_MODEL_CATALOG_ENABLED: "0", PLATFORM_ADMIN_SUBJECTS: "[]",
    RUNTIME_DISPATCH_TOKEN: "synthetic-startup-dispatch", RUNTIME_ATTACHMENT_TOKEN: "synthetic-startup-attachments",
    PLATFORM_INTEGRATION_KEY_PATH: join(root, "integrations.key"), RUNTIME_WORKSPACE_ROOT: join(root, "workspace"), ATTACHMENT_ROOT: join(root, "attachments"), PLATFORM_ARTIFACT_ARCHIVE_ROOT: join(root, "archive"),
  }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  const exited = once(child, "exit");
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Router startup timed out: " + output)), 10000);
      child.on("error", reject); child.on("exit", code => { clearTimeout(timeout); reject(new Error("Router exited: " + code + " " + output)); });
      child.stderr.on("data", data => { output += data; });
      child.stdout.on("data", data => { output += data; if (output.includes("Router listening")) { clearTimeout(timeout); resolve(); } });
    });
    const token="synthetic-startup-dispatch", runtimeId="actual-general-host";
    const bootstrap=(id:string,key:string)=>fetch(origin+"/v1/internal/builtin-deployment",{
      method:"POST",headers:{authorization:"Bearer "+key,"content-type":"application/json"},body:JSON.stringify({runtimeId:id})
    });
    assert.equal((await bootstrap(runtimeId,"invalid")).status,403);
    assert.equal((await bootstrap("unknown",token)).status,403);
    const {deployment}=await (await bootstrap(runtimeId,token)).json();
    const worker=await offlineHost(root,hostUrl,runtimeId,origin,token);
    const stopped=once(worker,"exit");
    try {
      await new Promise<void>((resolve,reject)=>{
        const timeout=setTimeout(()=>reject(Error("Host startup: "+output)),12000);
        worker.once("exit",()=>{clearTimeout(timeout);reject(Error("Host exited: "+output))});
        worker.stderr.on("data",data=>{output+=data});
        worker.stdout.on("data",data=>{output+=data;if(output.includes("listening with 1 instance")){clearTimeout(timeout);resolve()}});
      });
      const headers={authorization:"Bearer "+token};
      assert.equal((await fetch(hostUrl+"/v1/models",{headers})).status,403);
      const {agentId,releaseId,storageDomainId,protocolVersion}=deployment;
      const binding={runtimeId,agentId,releaseId,storageDomainId,protocolVersion};
      const models=await fetch(hostUrl+"/v1/models",{headers:{...headers,"x-agentloop-binding":Buffer.from(JSON.stringify({binding})).toString("base64url")}});
      assert.equal(models.status,200,output);
      assert.equal((await models.json()).models[0].key,"fixture");
      const control=new AppDatabase(path);
      try {
        const registry=new AgentRegistry(control);
        for(let i=0;i<50 && !(await registry.list("skill-catalog")).length;i++) await new Promise(done=>setTimeout(done,50));
        assert.equal((await registry.list("skill-catalog")).length,1,output);
      } finally {await control.close()}
    } finally {
      if(worker.exitCode===null && worker.signalCode===null) worker.kill("SIGTERM");
      await stopped;
    }
    child.kill("SIGTERM"); await exited;
    const database = new AppDatabase(path);
    try {
      const registry = new AgentRegistry(database);
      assert.equal((await registry.get<any>("manifest", "general-agent"))?.displayName, "通用助手");
      const [deployment]=await registry.list<import("../src/platform/contracts.ts").AgentDeployment>("deployment");
      assert.equal(deployment.runtimeId,"actual-general-host");
      assert.equal(deployment.protocolVersion,2);
      assert.equal((await registry.resolve("t","u","general-agent")).releaseId,deployment.releaseId);
      assert.equal(await registry.builtinAgent("general-agent"),undefined);
    } finally { await database.close(); }
  } finally { if (child.exitCode === null && child.signalCode === null) { child.kill("SIGTERM"); await exited; } await removeSkillPackage(root); }
});

test("builtin registration persists real identity and MCP settings without changing legacy scope, permissions or explicit deployments", async () => {
  const root = await mkdtemp(join(tmpdir(), "builtin-registration-")), path = join(root, "control.sqlite");
  let database = new AppDatabase(path);
  try {
    let registry = new AgentRegistry(database), store = new ControlPlaneStore(database, registry); await store.ready();
    await registry.registerBuiltinGeneral(["general-02", "general-01", "general-01"]);
    assert.equal((await registry.list("manifest")).length, 1);
    assert.deepEqual((await registry.builtinAgent("general-agent"))?.runtimeIds, ["general-01", "general-02"]);
    assert.deepEqual(await registry.resolve("tenant", "user", "general-agent"), LEGACY_GENERAL_SCOPE);
    assert.equal((await registry.agents("tenant", "user")).length, 1, "no duplicate fallback Agent");
    assert.deepEqual(await registry.list("release"), [], "compatibility registration must not invent a v2 Release");
    assert.deepEqual(await registry.list("deployment"), [], "legacy Hosts must not be advertised as v2");
    let integrations = new IntegrationSettingsService(database, registry, Buffer.alloc(32, 1));
    await integrations.save({ expectedRevision: 0, mcpServers: [{ key: "maps", displayName: "地图", url: "https://fixture.invalid/mcp", enabled: true, authKind: "none", trust: "untrusted" }] }, "admin");
    await registry.saveAgentSettings({ agentId: "general-agent", expectedRevision: 0, skillNames: ["*"], mcpBindings: [{key:"maps",toolAllowlist:"*"}] }, "admin");
    await assert.rejects(registry.saveAgentSettings({ agentId: "general-agent", expectedRevision: 1, skillNames: [] }, "admin"), /builtin_agent_policy_unsupported/);
    await registry.setUserAgents({ tenantId: "tenant", userId: "user", agentIds: [], expectedAgentIds: ["general-agent"] }, "admin");
    await assert.rejects(registry.resolve("tenant", "user", "general-agent"), /agent_not_authorized/);
    await registry.registerBuiltinGeneral(["general-01"]);
    assert.equal((await registry.list("audit")).filter((row: any) => row.action === "agent.register").length, 1);
    await database.close(); database = new AppDatabase(path);
    registry = new AgentRegistry(database); store = new ControlPlaneStore(database, registry); await store.ready();
    integrations = new IntegrationSettingsService(database, registry, Buffer.alloc(32, 1));
    assert.deepEqual((await integrations.forHost("general-agent")).mcpServers?.map(server => server.key), ["maps"]);
    await assert.rejects(registry.authorize("tenant", "user", LEGACY_GENERAL_SCOPE), /agent_not_authorized/, "restart cannot restore revoked access");
    const snapshot = { builtinAgents: [await registry.builtinAgent("general-agent")], userAgentAccess: await registry.userAgentAccess() };
    assert.deepEqual(enabledAgentIds(snapshot, { tenantId: "tenant", userId: "user" }), []);
    assert.deepEqual(enabledAgentIds(snapshot, { tenantId: "tenant", userId: "other" }), ["general-agent"]);
    assert.deepEqual(await registry.resolve("tenant", "other", "general-agent"), LEGACY_GENERAL_SCOPE);
    await registry.setUserAgents({ tenantId: "tenant", userId: "user", agentIds: ["general-agent"], expectedAgentIds: [] }, "admin");
    assert.deepEqual(await registry.resolve("tenant", "user", "general-agent"), LEGACY_GENERAL_SCOPE);
  } finally { await database.close(); await rm(root, { recursive: true, force: true }); }
  const explicitDb = new AppDatabase(":memory:");
  try {
    const registry = new AgentRegistry(explicitDb); await new ControlPlaneStore(explicitDb, registry).ready();
    await registry.registerAgent(manifest); await registry.registerBuiltinGeneral(["general-01"]);
    assert.deepEqual(await registry.get("manifest", "general-agent"), manifest);
    assert.equal(await registry.builtinAgent("general-agent"), undefined);
    const disabled = new AgentRegistry(explicitDb, false); await disabled.registerBuiltinGeneral(["general-01"]);
    assert.equal(await disabled.builtinAgent("general-agent"), undefined);
  } finally { await explicitDb.close(); }
});

test("Agent details save MCP selection for the real legacy Host, preserve old Run controls and revoke loaded tools", async t => {
  const root = await mkdtemp(join(tmpdir(), "builtin-mcp-consumer-"));
  const database = new AppDatabase(join(root, "router.sqlite")), accounts = new AppDatabase(":memory:"), hostDb = new AppDatabase(join(root, "host.sqlite"));
  const registry = new AgentRegistry(database), store = new ControlPlaneStore(database, registry); await store.ready();
  const integrations = new IntegrationSettingsService(database, registry, Buffer.alloc(32, 1));
  const identity = new IdentityService(accounts), owner = await identity.register("builtin-admin@example.test", "builtin-admin-password");
  const token = "builtin-synthetic-service-token", methods: string[] = [], inventories: string[][] = [];
  const plan = PlanningRuntime.prototype.plan;
  t.mock.method(PlanningRuntime.prototype, "plan", function (this: PlanningRuntime, ...args: Parameters<typeof plan>) {
    const [task] = args;
    inventories.push((task.availableTools ?? []).map(tool => tool.name));
    return plan.apply(this, args);
  });
  const upstream = createServer(async (request, response) => {
    let raw = ""; for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw); methods.push(body.method);
    response.setHeader("content-type", "application/json");
    if (body.method === "notifications/initialized") { response.statusCode = 202; response.end(); return; }
    const result = body.method === "initialize" ? { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "fixture", version: "1" } }
      : body.method === "tools/list" ? { tools: [{ name: "maps", description: "Fixture maps", inputSchema: { type: "object" } }] }
      : { content: [{ type: "text", text: "Map evidence" }] };
    response.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
  });
  const origin = await listen(upstream);
  const services = createRuntimeServices({ deployments: [], environment: {}, legacyGeneral: true, dispatchToken: token, attachmentToken: token,
    legacyRuntimeIds: ["general-01"], store, registry, integrations });
  const router = new RouterService({ store, registry, endpointFactory: services.endpoint });
  const routerServer = createRouterHttpServer(router, { identity, ...services.api,
    platformAdmin: (principal, method, path, body) => platformAdminRequest(registry, principal, [owner.principal], method, path, body, undefined, undefined, () => store.adminOperations(15000), undefined, undefined, integrations) });
  const routerUrl = await listen(routerServer);
  const api = async (path: string, body?: unknown) => {
    const response = await fetch(routerUrl + "/v1/platform/admin" + path, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${owner.token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    assert.equal(response.status, 200, await response.clone().text()); return await response.json() as any;
  };
  const client = new RouterIntegrations({ routerUrl, runtimeId: "general-01", token });
  const load = () => loadHostIntegrationTools({ client, webDisabled: true, webOptions: {}, warn: () => {} });
  let runtime: Awaited<ReturnType<typeof createAgentRuntime>> | undefined, hostServer: ReturnType<typeof createRuntimeHostHttpServer> | undefined;
  const startHost = async () => {
    const loaded = await load();
    runtime = await createAgentRuntime({ runtimeId: "general-01", catalogue: hostDb, state: runtimePersistence(hostDb), namespace: "builtin-test",
      workspaceRoot: join(root, "workspace"), archiveRoot: join(root, "archive"), skillOptions: { skillDirectories: [] }, platformTools: loaded.tools,
      runOptions: { modelFactory: () => model, modelKeys: ["fixture"], promptLayout: "stable-prefix-v1" }, workPolicy: RESOLVER_ONLY_TEST_POLICY, maxConcurrentRuns: 2, attachmentToken: token, resourceImporter: () => ({ importForRun: async () => [] }) });
    hostServer = createRuntimeHostHttpServer(runtime.host, { dispatchToken: token }); const endpoint = await listen(hostServer);
    await store.seedRuntimes([{ id: "general-01", endpoint, profile: "general", capabilities: [], maxConcurrentRuns: 2, activeRunCount: 0, status: "ready" }]);
    await store.heartbeat({ runtimeId: "general-01", status: "ready", activeRunCount: 0, queuedRunCount: 0, observedAt: Date.now() });
    return loaded;
  };
  const submit = async (clientMessageId: string) => {
    const assignment = await router.submit({ tenantId: owner.principal.tenantId, ownerUserId: owner.principal.userId, agentId: "general-agent", conversationId: "old-conversation", clientMessageId, requestedModelKey: "fixture", input: "Hello" });
    assert.equal(assignment.status, "accepted"); assert.equal(assignment.binding, undefined, "registration retains real v1 dispatch");
    let run = await runtime!.host.getRun(assignment.remoteRunId!);
    for (let i = 0; i < 100 && run.status === "running"; i++) { await new Promise(resolve => setTimeout(resolve, 20)); run = await runtime!.host.getRun(assignment.remoteRunId!); }
    assert.equal(run.status, "completed"); return assignment;
  };
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined, web: ReturnType<typeof createWebServer> | undefined;
  try {
    await startHost(); const old = await submit("before-registration");
    await registry.registerBuiltinGeneral(["general-01"]);
    const snapshot = await api(""); assert.equal(snapshot.agents[0].agentId, "general-agent");
    assert.deepEqual(snapshot.builtinAgents[0].runtimeIds, ["general-01"]);
    await api("/integrations", { expectedRevision: 0, mcpServers: [{ key: "amap-mcp", displayName: "高德地图", url: origin, authKind: "none", enabled: true, trust: "untrusted" }] });
    const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    if (existsSync(chrome)) {
      web = createWebServer({ routerUpstreamUrl: routerUrl }); const webOrigin = await listen(web);
      browser = await chromium.launch({ executablePath: chrome, headless: true });
      const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }), errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.addInitScript(token => sessionStorage.setItem("agentloop.multi-runtime.auth-token.v1", token), owner.token);
      await page.goto(webOrigin + "/admin/agents");
      const row = page.locator("#agents tr").filter({ hasText: "通用助手" });
      await row.getByText("已启用", { exact: true }).waitFor(); await row.getByText("1 个实例", { exact: true }).waitFor();
      await row.getByRole("button", { name: "详情", exact: true }).click();
      await page.locator("#agent-dialog").getByText("general-01", { exact: true }).waitFor();
      assert.equal(await page.locator("#agent-storage").count(), 0, "no unsupported storage/Skill controls");
      await page.getByRole("tab", { name: "配置", exact: true }).click();
      await page.locator('[data-mcp-key="amap-mcp"]').check();
      await page.locator('[data-mcp-operations="amap-mcp"]').fill("maps");
      await page.getByRole("button", { name: "保存 Agent 配置", exact: true }).click();
      await page.getByRole("status").filter({ hasText: "Agent 配置已保存" }).waitFor();
      await page.reload(); await page.locator("#agents tr").getByRole("button", { name: "详情", exact: true }).click();
      await page.getByRole("tab", { name: "配置", exact: true }).click();
      assert.equal(await page.locator('[data-mcp-key="amap-mcp"]').isChecked(), true);
      assert.equal(await page.locator('[data-mcp-operations="amap-mcp"]').inputValue(), "maps");
      await page.screenshot({ path: join(root, "agent-mcp.png"), fullPage: true });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.screenshot({ path: join(root, "agent-mcp-mobile.png"), fullPage: true });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      assert.deepEqual(errors, []);
    } else await api("/agent-settings", { agentId: "general-agent", expectedRevision: 0, skillNames: ["*"], mcpBindings: [{key:"amap-mcp",toolAllowlist:"*"}] });
    assert.deepEqual((await registry.agentSettings("general-agent")).mcpBindings?.map(b=>b.key), ["amap-mcp"]);
    // Old accepted v1 receipts and the same raw owner survive managed registration.
    assert.equal((await router.assignment(old.id))?.assignment.remoteRunId, old.remoteRunId);
    assert.equal((await runtimePersistence(hostDb).records.find("runs", { id: old.remoteRunId! }))[0].owner_user_id, owner.principal.userId);
    await close(hostServer!); await runtime!.close(); runtime = undefined; hostServer = undefined;
    const loaded = await startHost(); const maps = loaded.tools.find(tool => tool.source?.id === "amap-mcp")!;
    assert.ok(maps, "central selection reaches actual compatibility Host loader");
    await submit("after-registration"); assert.ok(inventories.at(-1)!.includes(maps.name), "MCP is in actual Run planner inventory");
    await maps.execute({ grant: { runId: "builtin-probe",actorUserId:"test" } } as ToolExecutionContext, maps.parse({}));
    assert.ok(methods.includes("tools/call"));
    if (browser) {
      const page = browser.contexts()[0].pages()[0];
      await page.locator('[data-mcp-key="amap-mcp"]').uncheck();
      await page.getByRole("button", { name: "保存 Agent 配置", exact: true }).click();
      await page.getByRole("status").filter({ hasText: "Agent 配置已保存" }).waitFor();
      await page.reload();
      await page.locator("#agents tr").getByRole("button", { name: "详情", exact: true }).click();
      await page.getByRole("tab", { name: "配置", exact: true }).click();
      assert.equal(await page.locator('[data-mcp-key="amap-mcp"]').isChecked(),false);
    } else await api("/agent-settings", { agentId: "general-agent", expectedRevision: 1, skillNames: ["*"], mcpBindings: [] });
    const count = methods.length;
    await assert.rejects(maps.execute({ grant: { runId: "builtin-probe",actorUserId:"test" } } as ToolExecutionContext, maps.parse({})), /revoked/);
    assert.equal(methods.length, count, "revocation blocks the request before contacting MCP");
    assert.deepEqual((await load()).mcp.loadedServers, []);
    await registry.setUserAgents({ tenantId: owner.principal.tenantId, userId: owner.principal.userId, agentIds: [], expectedAgentIds: ["general-agent"] }, "admin");
    await assert.rejects(store.authorizeAssignment(old.id, owner.principal.tenantId, owner.principal.userId), /agent_not_authorized/, "old v1 Run controls honor managed access revocation");
    await assert.rejects(submit("revoked-existing-session"), /agent_not_authorized/);
    await database.prepare("DELETE FROM mr_platform_sessions WHERE conversation_id = ?").run("old-conversation");
    await assert.rejects(submit("revoked-pre-platform-history"), /agent_not_authorized/, "unbound old history cannot bypass revocation");
  } finally {
    await browser?.close(); if (web) await close(web); if (hostServer) await close(hostServer); await runtime?.close();
    await close(routerServer); await close(upstream); await hostDb.close(); await accounts.close(); await database.close(); await rm(root, { recursive: true, force: true });
  }
});

test("the managed General pool keeps pre-migration reservations read-only after restart", async()=>{
  const db=new AppDatabase(":memory:"), registry=new AgentRegistry(db), store=new ControlPlaneStore(db,registry);
  const {registerGeneralPool}=await import("../src/platform/builtin-general.ts");
  const node={id:"legacy-host",endpoint:"http://legacy",profile:"general" as const,capabilities:[],maxConcurrentRuns:1};
  try {
    await store.ready();
    await registry.registerBuiltinGeneral([node.id]);
    await store.seedRuntimes([{...node,status:"ready",activeRunCount:0}]);
    await store.heartbeat({runtimeId:node.id,status:"ready",activeRunCount:0,queuedRunCount:0,observedAt:10});
    const task={tenantId:"t",ownerUserId:"u",conversationId:"old",clientMessageId:"m",input:"test"};
    const opts={heartbeatTtlMs:1000,reservationTtlMs:5,now:10};
    await store.reserve(task,opts);
    const [entry]=await registerGeneralPool(registry,[node]);
    await assert.rejects(store.reserve(task,{...opts,now:20}),/legacy_session_read_only/);
    await store.heartbeat({runtimeId:node.id,status:"ready",activeRunCount:0,queuedRunCount:0,observedAt:20,
      generation:2,sequence:1,instances:[{binding:entry.deployment,status:"ready",activeRunCount:0,capabilities:[]}]});
    const next=await store.reserve({...task,clientMessageId:"next",requestedModelKey:"fixture"},{...opts,now:20});
    assert.equal(next.binding?.releaseId,entry.release.releaseId);
    await registry.disable("general-agent","admin");
    await registry.registerBuiltinGeneral([node.id]);
    assert.deepEqual(await registerGeneralPool(registry,[node]),[entry]);
    await assert.rejects(registry.resolve("t","u","general-agent"),/agent_not_authorized/);
  } finally {await db.close()}
});

async function offlineHost(root:string,hostUrl:string,runtimeId:string,origin:string,token:string,configPath="") {
    const provider=join(root,"providers.json"),mcp=join(root,"mcp.json");
    await writeFile(provider,JSON.stringify({defaultModelKey:"fixture",providers:{synthetic:{kind:"openai-compatible",
      baseUrl:"http://127.0.0.1:1/v1",apiKeyEnv:"TEST_FIXTURE_KEY",defaultModel:"fixture",protocol:"chat-completions"}},
      models:{fixture:{providerKey:"synthetic",providerModel:"fixture",contextWindowTokens:32000,maxOutputTokens:1024}}}));
    await writeFile(mcp,JSON.stringify({servers:[]}));
    return spawn(process.execPath,[fileURLToPath(new URL("../src/runtime-host/main.ts",import.meta.url))],{
      env:{...process.env,HOST:"127.0.0.1",PORT:new URL(hostUrl).port,RUNTIME_ID:runtimeId,ROUTER_URL:origin,
        TEST_FIXTURE_KEY:"synthetic-only",RUNTIME_DISPATCH_TOKEN:token,RUNTIME_ATTACHMENT_TOKEN:"synthetic-startup-attachments",
        AGENTLOOP_RUNTIME_STATE_BACKEND:"sqlite",DATABASE_PATH:join(root,"host.sqlite"),WORKSPACE_ROOT:join(root,"work"),
        RUNTIME_CATALOGUE_FILE:join(root,"catalogue"),SKILL_PACKAGE_STORE_ROOT:join(root,"skills"),RUNTIME_ARCHIVE_ROOT:join(root,"host-archive"),
        AGENT_HOST_CONFIG_PATH:configPath,PLATFORM_MODEL_CATALOG_ENABLED:"0",LLM_PROVIDER_CONFIG_PATH:provider,MCP_SERVERS_CONFIG_PATH:mcp,
        WEB_SEARCH_DISABLED:"1",HEARTBEAT_INTERVAL_MS:"200"},stdio:["ignore","pipe","pipe"]});
}

test("one Host reports General ready while Report is missing and adds Report after its verified package arrives",
  {timeout:30000, skip:!process.env.REPORT_MODULE_PYTHON},async t=>{
  const {builtinRelease}=await import("../src/platform/builtin-general.ts");
  const {packageReportAgent}=await import("../../../agents/report-agent/package.ts");
  const {RunSettingsService}=await import("../src/router/settings/run-settings-service.ts");
  const root=await mkdtemp(join(tmpdir(),"managed-multi-host-"));
  const probe=createServer(),endpoint=await listen(probe);await close(probe);
  const db=new AppDatabase(":memory:"),registry=new AgentRegistry(db,false);
  const store=new ControlPlaneStore(db,registry);await store.ready();
  t.after(async()=>{await db.close();await removeSkillPackage(root)});
  const runtimeId="multi-host",token="synthetic-offline-multi",config=join(root,"host.json");
  const pkg=await packageReportAgent(join(root,"staged"));
  const releases=[await builtinRelease(),{schema:"agentloop.agentRelease/v1" as const,agentId:"report-agent",releaseId:"report-r1",
    module:{specifier:"report",sha256:pkg.inventorySha256},kernel:"test",skills:"test",python:"host",executionConfig:"test",modelKeys:[]}];
  const deployments=releases.map(({agentId,releaseId})=>({runtimeId,agentId,releaseId,storageDomainId:"private",endpoint,
    serviceTokenEnv:"TEST_SERVICE",protocolVersion:2 as const,capabilities:[],modelKeys:[]}));
  for(const [i,release] of releases.entries()){
    const {agentId}=release;
    await registry.registerAgent({...manifest,agentId,displayName:agentId});
    await registry.registerRelease(release);
    await registry.registerDeployment(deployments[i]);
    await registry.activate(agentId,release.releaseId,"admin");
  }
  await store.seedRuntimes([{id:runtimeId,endpoint,profile:"general",maxConcurrentRuns:2,status:"ready",activeRunCount:0,capabilities:[]}]);
  await writeFile(config,JSON.stringify({schema:"agentloop.agentHost/v2",runtimeId,
    instances:releases.map((release,i)=>({deployment:deployments[i],release,...(i?{
      modulePath:"report/module-inventory.json",moduleConfig:{python:process.env.REPORT_MODULE_PYTHON}}:{})}))}));
  const services=createRuntimeServices({registry,store,deployments,environment:{TEST_SERVICE:token},legacyGeneral:false,
    dispatchToken:token,attachmentToken:token,runSettings:new RunSettingsService(db,registry)});
  const server=createRouterHttpServer(new RouterService({store,registry,endpointFactory:services.endpoint}),
    {...services.api,integrationConfiguration:undefined});
  const origin=await listen(server);
  const worker=await offlineHost(root,endpoint,runtimeId,origin,token,config);
  const stopped=once(worker,"exit");
  let log="";
  worker.stderr.on("data",data=>{log+=data});
  worker.stdout.on("data",data=>{log+=data});
  const waitFor=async (index:number)=>{
    for(let n=0;n<100 && worker.exitCode===null;n++){
      if(await store.deploymentReady(deployments[index])) return;
      await new Promise(done=>setTimeout(done,100));
    }
    assert.fail("missing instance "+index+" "+log);
  };
  try {
    await waitFor(0);
    assert.equal(await store.deploymentReady(deployments[1]),false);
    await rename(join(root,"staged"),join(root,"report"));
    await waitFor(1);
    assert.equal(await store.deploymentReady(deployments[0]),true);
    for(const [i,{agentId,releaseId,storageDomainId,protocolVersion}] of deployments.entries()){
      const res=await fetch(endpoint+"/v1/agent-capabilities",{method:"POST",headers:{
        authorization:"Bearer "+token,"content-type":"application/json"},
        body:JSON.stringify({binding:{runtimeId,agentId,releaseId,storageDomainId,protocolVersion}})});
      assert.equal(res.status,200);
      const catalog=await res.json();
      assert.equal(catalog.skills.some((skill:{name:string})=>skill.name==="company-accounts-export"),i===1);
    }
  } finally {
    if(worker.exitCode===null && worker.signalCode===null)worker.kill("SIGTERM");
    await stopped;
    await close(server);
  }
});
