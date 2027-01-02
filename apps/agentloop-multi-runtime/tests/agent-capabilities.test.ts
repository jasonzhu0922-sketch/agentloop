import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { existsSync } from "node:fs";
import test from "node:test";
import { chromium } from "playwright-core";
import { AppDatabase, runtimePersistence, removeSkillPackage, type RuntimeTool } from "@zhujun/agentloop";
import { bundledSkillDirectories } from "@zhujun/agentloop-skills";
import { IdentityService } from "@zhujun/agentloop-identity";
import { SkillAssetService } from "../src/platform/skills/skill-assets.ts";
import { AgentRegistry } from "../src/platform/registry.ts";
import type { AgentDeployment, AgentRelease } from "../src/platform/contracts.ts";
import { createAgentRuntime } from "../src/platform/runtime-factory.ts";
import { ControlPlaneStore } from "../src/router/persistence/control-plane-store.ts";
import { createRuntimeServices } from "../src/router/composition/runtime-services.ts";
import { AgentCapabilityService } from "../src/router/admin/service/agent-capability-service.ts";
import { platformAdminRequest } from "../src/router/admin/service/platform-admin-service.ts";
import { createRuntimeHostHttpServer } from "../src/runtime-host/api/runtime-host-api.ts";
import { createRouterHttpServer } from "../src/router/api/router-api.ts";
import { createWebServer } from "../web/server.mjs";
import { model } from "./fixtures/platform-synthetic-model.ts";

async function listen(server: ReturnType<typeof createServer>) { server.listen(0, "127.0.0.1"); await once(server, "listening"); return `http://127.0.0.1:${(server.address() as { port: number }).port}`; }
async function close(server: ReturnType<typeof createServer>) { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); }
const tool = (name: string): RuntimeTool<unknown> => ({ name, description: `${name} description`, inputSchema: { type: "object" }, executionMode: "parallel", replaySafe: true, parse: value => value, execute: async () => { throw Error("inventory must not execute"); } });

test("actual Agent Host catalog reaches authenticated management detail with kernel, domain and integration metadata", { timeout: 60000 }, async t => {
  const cleanups: (() => unknown)[] = [];
  t.after(async () => { for (const cleanup of cleanups.reverse()) await cleanup(); });
  const root = await mkdtemp(join(tmpdir(), "agent-capabilities-"));
  const control = new AppDatabase(":memory:"), hostDb = new AppDatabase(":memory:"), accounts = new AppDatabase(":memory:");
  cleanups.push(async () => { await hostDb.close(); await accounts.close(); await control.close(); await rm(root, { recursive: true, force: true }); });
  const registry = new AgentRegistry(control), store = new ControlPlaneStore(control, registry); await store.ready();
  const identity = new IdentityService(accounts), admin = await identity.register("capabilities@example.test", "synthetic-capabilities-password");
  const manifest = { schema: "agentloop.agentManifest/v1" as const, agentId: "business", displayName: "业务助手", description: "test", capabilities: [] };
  const release: AgentRelease = { schema: "agentloop.agentRelease/v1", agentId: "business", releaseId: "r1", module: { specifier: "fixture", sha256: "1".repeat(64) }, kernel: "fixture", skills: "fixture", python: "none", executionConfig: "fixture", modelKeys: ["fixture"] };
  const deployment: AgentDeployment = { agentId: "business", releaseId: "r1", storageDomainId: "domain", runtimeId: "business-01", protocolVersion: 2, endpoint: "http://127.0.0.1:9", serviceTokenEnv: "BUSINESS_TOKEN", modelKeys: ["fixture"], capabilities: [] };
  const custom = join(root, "custom"), domain = join(root, "domain");
  for (const [path, name] of [[custom, "host-skill"], [domain, "business-skill"]]) {
    await mkdir(join(path, name), { recursive: true }); await writeFile(join(path, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} description\n---\n\n# Instructions\n`);
  }
  await writeFile(join(domain, "business-skill", "entry.py"), "print('unused')");
  await writeFile(join(domain, "business-skill", "agentloop.executors.json"), JSON.stringify({ schema: "agentloop.skillExecutors/v2", executors: [{
    id: "workflow", description: "Domain workflow", command: "python3", script: "entry.py", actions: [{ id: "inspect", description: "Inspect business inputs",
      inputs: [], args: ["inspect"], result: "Inspection metadata", effect: "read", replayPolicy: "safe" }],
  }] }));
  const runtime = await createAgentRuntime({ runtimeId: deployment.runtimeId, deployment, release, module: { manifest, prepare: () => ({ skillSelection:[{name:"pdf",origin:"kernel"},{name:"host-skill",origin:"host"},{name:"business-skill",origin:"agent"}],skillOptions: { skillDirectories: [domain] }, tools: [tool("business_tool")] }) },
    state: runtimePersistence(hostDb), catalogue: hostDb, namespace: "capabilities", workspaceRoot: join(root, "workspace"), archiveRoot: join(root, "archive"),
    skillOptions: { skillDirectories: [...bundledSkillDirectories(), custom] }, runOptions: { modelFactory: () => model, tools: [tool("host_tool")] },
    platformTools: [{...tool("mcp_fixture"),source:{id:"fixture",transport:"mcp",toolName:"read"}}], maxConcurrentRuns: 1, attachmentToken: "synthetic-attachment-token", authorize: async () => {}, moduleAccess: async () => ({ skillNames: ["*"] }) });
  cleanups.push(() => runtime.close());
  const token = "synthetic-capabilities-token";
  // Wire binding consists solely of execution identity, never deployment configuration.
  const { agentId, releaseId, storageDomainId, runtimeId, protocolVersion } = deployment;
  const binding = { agentId, releaseId, storageDomainId, runtimeId, protocolVersion };
  const boundHost = createRuntimeHostHttpServer(runtime.host, { dispatchToken: token, capabilityCatalog: runtime.capabilityCatalog, integrationProbe: { runtimeId, binding } });
  const endpoint = await listen(boundHost); cleanups.push(() => close(boundHost));
  assert.equal((await fetch(endpoint + "/v1/agent-capabilities", { method: "POST", body: "{}" })).status, 401);
  assert.equal((await fetch(endpoint + "/v1/agent-capabilities", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: "{}" })).status, 403);
  await registry.registerAgent(manifest); await registry.registerRelease(release); await registry.registerDeployment({ ...deployment, endpoint }); await registry.activate(agentId, releaseId, "test");
  await registry.registerRelease({ ...release, releaseId: 'previous' });
  await registry.registerDeployment({ ...deployment, runtimeId: 'business-old', releaseId: 'previous', endpoint: 'http://127.0.0.1:8' });
  await registry.registerBuiltinGeneral(["general-01", "old-host", "offline-host"]);
  const general = createRuntimeHostHttpServer(runtime.host, { dispatchToken: token, capabilityCatalog: runtime.capabilityCatalog, integrationProbe: { runtimeId: "general-01" } });
  const generalUrl = await listen(general); cleanups.push(() => close(general));
  const oldHost = createRuntimeHostHttpServer(runtime.host, { dispatchToken: token }); const oldUrl = await listen(oldHost); cleanups.push(() => close(oldHost));
  for (const [id, url] of [[runtimeId, endpoint], ["general-01", generalUrl], ["old-host", oldUrl], ["offline-host", oldUrl]]) {
    await store.seedRuntimes([{ id, endpoint: url, profile: "general", capabilities: [], maxConcurrentRuns: 1, activeRunCount: 0, status: "ready" }]);
    if (id !== "offline-host") await store.heartbeat({ runtimeId: id, status: "ready", activeRunCount: 0, queuedRunCount: 0, observedAt: Date.now() });
  }
  const services = createRuntimeServices({ deployments: [{ ...deployment, endpoint }], environment: { BUSINESS_TOKEN: token }, legacyGeneral: true, legacyRuntimeIds: ["general-01", "old-host", "offline-host"], dispatchToken: token, attachmentToken: token, registry, store });
  const assets = new SkillAssetService(control,registry,join(root,"assets"));
  const skill = await assets.registerSource(join(custom,"host-skill"),"platform","host");
  cleanups.push(() => removeSkillPackage(assets.root));
  assets.sources.set(skill.skillId,skill);
  const capabilities = new AgentCapabilityService(registry, () => store.adminOperations(60000), services.agentCapabilities);
  const router = createRouterHttpServer({ submit: async () => { throw Error("not used"); }, assignment: async () => undefined, heartbeat: async () => {} }, { identity,
    platformAdmin: (principal, method, path, body) => platformAdminRequest(registry, principal, [admin.principal], method, path, body, undefined, undefined, () => store.adminOperations(60000), undefined, undefined, undefined, undefined, undefined, capabilities, assets) });
  const routerUrl = await listen(router); cleanups.push(() => close(router));
  const path = "/v1/platform/admin/agents/business/capabilities";
  assert.equal((await fetch(routerUrl + path)).status, 401);
  const data = await (await fetch(routerUrl + path, { headers: { authorization: `Bearer ${admin.token}` } })).json() as any;
  const inventory = data.runtimes[0]; assert.equal(inventory.status, "available");
  for(const field of ["runtimeId","agentId","releaseId","storageDomainId"] as const)assert.equal(inventory[field],deployment[field]);
  assert.equal(inventory.executor.nodeVersion,process.versions.node);
  assert.match(inventory.executor.pythonVersion,/^3\./);
  assert.deepEqual(inventory.executor.databaseDrivers,["sqlite3"]);
  assert.deepEqual(inventory.tools.find((item:any)=>item.name==="mcp_fixture").mcp,{key:"fixture",toolName:"read"});
  assert.ok(inventory.skills.some((item: any) => item.name === "pdf" && item.origin === "kernel"));
  assert.ok(inventory.skills.some((item: any) => item.name === "business-skill" && item.origin === "agent"));
  assert.ok(inventory.skills.some((item: any) => item.name === "host-skill" && item.origin === "host"));
  for (const [name, origin] of [["computer_run_command", "kernel"], ["business_tool", "agent"], ["mcp_fixture", "integration"]]) assert.ok(inventory.tools.some((item: any) => item.name === name && item.origin === origin));
  assert.ok(inventory.tools.some((item: any) => item.availability === "uploaded_source"));
  assert.ok(inventory.tools.some((item: any) => item.name === "business-skill/workflow/inspect" && item.origin === "agent" && item.skillName === "business-skill" && item.availability === "skill"));
  assert.equal(JSON.stringify(data).includes(root), false);
  const dirtyCatalog = new AgentCapabilityService(registry, () => store.adminOperations(60000), async () => ({ ...inventory, executor:{nodeVersion:"secret",databaseDrivers:["secret"]}, credential: "secret", tools: inventory.tools.map((item: any) => ({ ...item, inputSchema: { secret: true } })) }));
  assert.equal(JSON.stringify(await dirtyCatalog.detail("business")).includes("secret"), false);
  await assert.rejects(platformAdminRequest(registry, admin.principal, [], "GET", path, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, capabilities), /platform_admin_required/);
  const builtin = await capabilities.detail("general-agent");
  assert.equal(builtin.runtimes.find(item => item.runtimeId === "general-01")?.status, "available");
  assert.equal(builtin.runtimes.find(item => item.runtimeId === "old-host")?.status, "unavailable");
  assert.equal(builtin.runtimes.find(item => item.runtimeId === "offline-host")?.status, "unavailable");
  await assert.rejects(capabilities.detail("missing"), /agent_not_found/);
  assert.equal(data.currentReleaseId, 'r1');
  const history = data.runtimes.find((item: any) => item.runtimeId === 'business-old');
  assert.equal(history.current, false); assert.equal(history.status, 'historical'); assert.equal(history.skills, undefined);
  const probed: string[] = [];
  const offlineCurrent = new AgentCapabilityService(registry, async () => ({ observedAt: Date.now(), runtimeNodes: [
    { id: runtimeId, status: 'offline' }, { id: 'business-old', status: 'ready' },
  ] } as any), async node => { probed.push(node.id); throw Error('must not probe history'); });
  const offline = await offlineCurrent.detail('business');
  assert.equal(offline.runtimes.find(item => item.current)?.runtimeId, runtimeId);
  assert.equal(offline.runtimes.find(item => item.current)?.status, 'unavailable'); assert.deepEqual(probed, []);
  await registry.disable(agentId, 'test');
  assert.equal((await offlineCurrent.detail(agentId)).runtimes.find(item => item.current)?.runtimeId, runtimeId, 'disabled current release is not history');
  await registry.activate(agentId, 'previous', 'test');
  assert.equal((await offlineCurrent.detail(agentId)).runtimes.find(item => item.current)?.runtimeId, 'business-old', 'release selection, not id order, determines current instances');
  await registry.activate(agentId, releaseId, 'test');
  const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  assert.ok(existsSync(chrome), "Chrome required to verify management UI");
  const web = createWebServer({ routerUpstreamUrl: routerUrl }), webUrl = await listen(web); cleanups.push(() => close(web));
  const browser = await chromium.launch({ executablePath: chrome, headless: true }); cleanups.push(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }), errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.addInitScript(token => sessionStorage.setItem("agentloop.multi-runtime.auth-token.v1", token), admin.token);
  await page.goto(webUrl + "/admin/agents");
  await page.locator('[data-agent="business"]').click();
  await page.getByRole("tab", { name: "Skills", exact: true }).click();
  const picker=page.locator("#agent-skill-bindings");
  await picker.getByRole("checkbox",{name:/host-skill/}).click();
  await picker.locator("[data-skill-selected-list]").getByText("host-skill",{exact:true}).waitFor();
  assert.equal(await picker.locator("select").count(),0);
  await picker.getByRole("button",{name:"保存选择"}).click();
  await picker.getByText("已保存，重启后加载。",{exact:true}).waitFor();
  assert.deepEqual((await assets.bindingDraft(agentId)).bindings,[{versionId:skill.versionId}]);
  assert.equal((await registry.list("deployment")).length,2);
  await page.getByRole("tab", { name: "能力目录", exact: true }).click();
  await page.locator("#agent-capabilities").getByText("business_tool", { exact: true }).waitFor();
  await page.locator("#agent-capabilities").getByText("Node " + process.versions.node,{exact:true}).waitFor();
  await page.locator("#agent-capabilities").getByText("fixture / read", {exact:true}).waitFor();
  await page.locator("#agent-capabilities").getByText("未选择", {exact:true}).waitFor();
  await page.locator("#agent-capabilities").getByText("pdf", { exact: true }).waitFor();
  await page.locator("#agent-capabilities").getByText("内核内置", { exact: true }).first().waitFor();
  assert.equal(await page.locator('#agent-capabilities').getByText('business-old', { exact: true }).count(), 0);
  const output = join(root, "screenshots"); await mkdir(output, { recursive: true });
  assert.equal(await page.locator('#agent-panel-overview').isVisible(), false);
  await page.getByRole('tab', { name: '配置', exact: true }).click();
  assert.equal(await page.locator('#agent-settings').isVisible(), true);
  await page.getByRole('tab', { name: '运行实例', exact: true }).click();
  assert.equal(await page.locator('#agent-settings').isVisible(), false);
  const deploymentPanel = page.locator('.agent-current-deployment');
  await deploymentPanel.getByRole('heading', { name: '运行实例', exact: true }).waitFor();
  assert.equal(await deploymentPanel.getByText(deployment.runtimeId, { exact: true }).isVisible(), true);
  assert.equal(await deploymentPanel.getByText('business-old', { exact: true }).count(), 0);
  await page.getByRole('tab', { name: '概览', exact: true }).click();
  await page.getByRole('tab', { name: '概览', exact: true }).press('ArrowRight');
  assert.equal(await page.getByRole('tab', { name: '模型', exact: true }).getAttribute('aria-selected'), 'true');
  await page.getByRole('tab', { name: '能力目录', exact: true }).click();
  await page.screenshot({ path: join(output, "business-desktop.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.equal(await page.locator("#agent-dialog").evaluate(element => element.scrollWidth <= element.clientWidth), true);
  await page.screenshot({ path: join(output, "business-mobile.png") });
  await page.locator("#agent-dialog [data-close]").click();
  await page.locator('[data-agent="general-agent"]').click();
  await page.getByRole("tab", { name: "能力目录", exact: true }).click();
  await page.locator("#agent-capabilities").getByText("能力目录未获取，请检查实例连接及 Host 版本后重试。", { exact: true }).waitFor();
  assert.deepEqual(errors, []);
});
