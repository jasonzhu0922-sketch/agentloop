import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Server } from "node:http";
import test from "node:test";
import { AppDatabase, SqliteConnection } from "@zhujun/agentloop";
import { IdentityService, RemoteIdentityService } from "@zhujun/agentloop-identity";
import { chromium } from "playwright-core";
import { AccountUserManagement } from "../../agentloop-account-service/src/user-management.ts";
import { createAccountServer } from "../../agentloop-account-service/src/server.ts";
import { IntegrationSettingsService } from "../src/router/settings/integration-settings-service.ts";
import { ModelCatalogService } from "../src/router/models/model-catalog-service.ts";
import { AgentRegistry } from "../src/platform/registry.ts";
import { ControlPlaneStore } from "../src/router/persistence/control-plane-store.ts";
import { AccountUserClient } from "../src/router/admin/infrastructure/account-user-client.ts";
import { platformAdminRequest } from "../src/router/admin/service/platform-admin-service.ts";
import { createRouterHttpServer } from "../src/router/api/router-api.ts";
import { createWebServer } from "../web/server.mjs";
import { createRuntimeServices } from "../src/router/composition/runtime-services.ts";

async function listen(server: Server) { server.listen(0, "127.0.0.1"); await once(server, "listening"); return `http://127.0.0.1:${(server.address() as { port: number }).port}`; }
async function close(server: Server) { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); }
async function fixture(legacyThinkingOwner?: "model" | "provider", protocol = "chat-completions", timeoutMs?: number) {
  const root = await mkdtemp(join(tmpdir(), "platform-user-admin-"));
  const db = new SqliteConnection(join(root, "accounts.sqlite")), control = new AppDatabase(":memory:");
  const users = new AccountUserManagement(db), local = new IdentityService(db, undefined, undefined, users);
  await local.ready(); await users.ready();
  const password = "synthetic-user-admin-password", admin = await local.register("admin-users@example.test", password, "测试管理员");
  const ordinary = await local.register("ordinary-users@example.test", password, "测试用户");
  const serviceToken = "synthetic-account-service-token-123456789";
  const account = createAccountServer(local, { administration: { users, serviceToken, administrators: [admin.principal] } });
  const accountUrl = await listen(account), identity = new RemoteIdentityService(accountUrl), client = new AccountUserClient(accountUrl, serviceToken);
  const registry = new AgentRegistry(control, false), store = new ControlPlaneStore(control, registry); await store.ready();
  await registry.registerAgent({ schema: "agentloop.agentManifest/v1", agentId: "third", displayName: "第三模块", description: "Synthetic", capabilities: [] });
  await registry.registerRelease({ schema: "agentloop.agentRelease/v1", agentId: "third", releaseId: "r1", packagedAt: Date.UTC(2026, 11, 10, 12), module: { specifier: "fixture", sha256: "1".repeat(64) }, kernel: "fixture", skills: "fixture", python: "none", executionConfig: "fixture", modelKeys: ["fixture"] });
  await registry.registerDeployment({ agentId: "third", releaseId: "r1", storageDomainId: "third-domain", runtimeId: "host", protocolVersion: 2, endpoint: "http://host.invalid", serviceTokenEnv: "FIXTURE", modelKeys: ["fixture"], capabilities: [] });
  await registry.activate("third", "r1", "fixture");
  await registry.registerRuntimeSkills({ agentId: "third", releaseId: "r1", runtimeId: "host", storageDomainId: "third-domain", protocolVersion: 2 }, [{ name: "synthetic-skill", displayName: "合成测试能力", description: "测试用的业务能力。" }, { name: "second-skill", displayName: "第二项能力", description: "仅在管理员勾选后提供。" }]);
  await store.seedRuntimes([{ id: "host", endpoint: "http://host.invalid", profile: "general", capabilities: [], status: "ready", maxConcurrentRuns: 4, activeRunCount: 0 }]);
  await store.heartbeat({generation:1,sequence:1,instances:[{binding:{agentId:"third",releaseId:"r1",storageDomainId:"third-domain",runtimeId:"host",protocolVersion:2},status:"ready",activeRunCount:1}], runtimeId: "host", status: "ready", activeRunCount: 1, queuedRunCount: 0, maxConcurrentRuns: 4, observedAt: Date.now() });
  const integrations = new IntegrationSettingsService(control, registry, Buffer.alloc(32, 8));
  const models = new ModelCatalogService(control, registry, Buffer.alloc(32, 7));
  const legacyThinking = { enableThinking: false, reasoningEffort: "none", ...(protocol === "chat-completions" ? { thinkingMode: "enabled", thinkingEffort: "high", planningThinkingMode: "enabled" } : {}) };
  await models.seed({
    defaultProvider: "synthetic", defaultModelKey: "initial",
    providers: { synthetic: { kind: "openai-compatible", baseUrl: "https://synthetic.invalid/v1", defaultModel: "initial", apiKeyEnv: "SYNTHETIC_KEY", ...(timeoutMs === undefined ? {} : { timeoutMs }), ...(legacyThinkingOwner ? { protocol } : {}), ...(legacyThinkingOwner === "provider" ? legacyThinking : {}) } },
    models: {
      initial: { providerKey: "synthetic", providerModel: "initial", displayName: "初始合成模型", ...(legacyThinkingOwner === "model" ? legacyThinking : {}) },
      ...(legacyThinkingOwner ? { sibling: { providerKey: "synthetic", providerModel: "sibling", displayName: "共享连接模型" } } : {}),
    },
  }, { SYNTHETIC_KEY: "synthetic-original-key" });
  const router = createRouterHttpServer({ submit: async () => { throw Error("unexpected submit"); }, assignment: async () => undefined }, { identity,
    platformAdmin: (principal, method, path, body, authorization) => platformAdminRequest(registry, principal, [admin.principal], method, path, body, async (agentId, releaseId) => {
      for (const deployment of await registry.list<import("../src/platform/contracts.ts").AgentDeployment>("deployment")) if (deployment.agentId === agentId && deployment.releaseId === releaseId && await store.deploymentReady(deployment)) return true;
      return false;
    }, { client, authorization }, () => store.adminOperations(), models, undefined, integrations) });
  const routerUrl = await listen(router);
  async function request(path: string, body?: unknown, token = admin.token) {
    return fetch(routerUrl + "/v1/platform/admin" + path, { headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }) });
  }
  return { root, db, control, users, local, admin, ordinary, password, serviceToken, accountUrl, routerUrl, client, registry, store, models, request,
    async close() { await close(router); await close(account); await db.close(); await control.close(); await rm(root, { recursive: true, force: true }); } };
}

test("account authority and Router admin support users without exposing credentials; disable/revoke persist and deny subsequent access", async t => {
  const f = await fixture(); t.after(() => f.close());
  let userId: string;
  assert.equal((await f.request("/users", undefined, f.ordinary.token)).status, 403);
  assert.equal((await f.request("/users", { email: "unauthorized@example.test", password: f.password }, f.ordinary.token)).status, 403);
  assert.equal((await f.db.prepare("SELECT id FROM mr_identity_users WHERE email = ?").get("unauthorized@example.test")), undefined);
  const direct = await fetch(f.accountUrl + "/v1/admin/users", { headers: { authorization: `Bearer ${f.admin.token}` } }); assert.equal(direct.status, 403);
  const ordinaryDirect = await fetch(f.accountUrl + "/v1/admin/users", { headers: { authorization: `Bearer ${f.ordinary.token}`, "x-agentloop-account-service-token": f.serviceToken } }); assert.equal(ordinaryDirect.status, 403);
  const created = await f.request("/users", { email: "Created@example.test", password: f.password, displayName: "合成账号", userNumber: "000017" }); assert.equal(created.status, 200);
  const body = await created.json(); userId = body.user.userId; assert.equal(body.token, undefined); assert.equal(body.user.email, "created@example.test");
  assert.equal(body.user.userNumber, "000017");
  assert.equal((await f.db.prepare("SELECT id FROM mr_identity_sessions WHERE user_id = ?").all(userId)).length, 0);
  const accountIdentity = new RemoteIdentityService(f.accountUrl);
  const session = await accountIdentity.login("created@example.test", f.password), second = await accountIdentity.login("created@example.test", f.password);
  assert.equal(session.principal.userNumber, "000017");
  const currentProfile = () => fetch(f.routerUrl + "/v1/auth/me", { headers: { authorization: `Bearer ${session.token}` } });
  assert.equal((await currentProfile()).status, 200);
  assert.equal((await (await currentProfile()).json()).user.userNumber, "000017");
  assert.equal((await fetch(f.routerUrl + "/v1/auth/profile", { method: "POST", headers: { authorization: `Bearer ${session.token}`, "content-type": "application/json" }, body: JSON.stringify({ displayName: "合成用户", userNumber: "999999" }) })).status, 400, "users cannot edit their administrator-maintained number");
  const deployment = (await f.registry.list<import("../src/platform/contracts.ts").AgentDeployment>("deployment"))[0];
  await f.registry.setUserAgents({ ...session.principal, agentIds: [deployment.agentId] }, "fixture");
  await f.registry.saveAgentSettings({ agentId: deployment.agentId, skillNames: ["synthetic-skill"], expectedRevision: 0 }, "fixture");
  const runtimeServices = createRuntimeServices({ deployments: [deployment], environment: { FIXTURE: "synthetic-host-service-token" }, legacyGeneral: false,
    dispatchToken: "unused", attachmentToken: "unused", store: new ControlPlaneStore(f.control, f.registry), registry: f.registry, authorizeSubject: subject => f.client.assertEnabled(subject) });
  const moduleRequest = () => runtimeServices.api.moduleAccess!({ runtimeId: deployment.runtimeId, binding: { agentId:deployment.agentId, runtimeId:deployment.runtimeId, releaseId:deployment.releaseId, storageDomainId:deployment.storageDomainId, protocolVersion:2 }, subject: session.principal }, "Bearer synthetic-host-service-token");
  assert.deepEqual((await moduleRequest() as { skillNames: string[] }).skillNames, ["synthetic-skill"]);
  const list = await (await f.request("/users?query=CREATED&limit=1&offset=0")).json(); assert.equal(list.users.length, 1); assert.equal(list.users[0].activeSessionCount, 2);
  const ordinaryList = await (await f.request("/users?role=platform")).json();
  assert.ok(ordinaryList.users.every((u: any) => !u.platformAdministrator)); assert.equal(ordinaryList.users.length, 2);
  const adminList = await (await f.request("/users?role=administrator")).json(); assert.equal(adminList.users.length, 1); assert.equal(adminList.users[0].userId, f.admin.principal.userId);
  assert.equal((await (await f.request("/users/summary?role=platform")).json()).total, 2);
  assert.equal((await (await f.request("/users/summary?role=administrator")).json()).total, 1);
  const stats = await (await f.request("/users/summary")).json(); assert.equal(stats.total, 3); assert.equal(stats.enabled, 3);
  assert.equal((await f.request("/users?limit=1000")).status, 400);
  const firstPage = await (await f.request("/users?limit=1")).json(); assert.equal(firstPage.hasMore, true); assert.equal(firstPage.nextOffset, 1);
  const secondPage = await (await f.request("/users?limit=1&offset=1")).json(); assert.notEqual(firstPage.users[0].userId, secondPage.users[0].userId);
  const encoded = JSON.stringify(list); for (const secret of [f.password, session.token, "password_hash", "token_hash"]) assert.ok(!encoded.includes(secret));
  assert.equal((await f.request(`/users/${userId}`, { displayName: "更新姓名" })).status, 200);
  assert.equal((await f.request(`/users/${userId}`, { userNumber: "000018" })).status, 200);
  assert.equal((await (await f.request("/users?query=000018")).json()).users[0].userNumber, "000018");
  assert.equal((await accountIdentity.authenticate(`Bearer ${session.token}`)).userNumber, "000018", "attribute changes are visible without reissuing the user session");
  assert.equal((await f.local.authenticate(`Bearer ${session.token}`)).displayName, "更新姓名");
  assert.equal((await f.request(`/users/${userId}`, { enabled: false, role: "admin" })).status, 400);
  assert.equal((await f.request(`/users/${f.admin.principal.userId}`, { enabled: false })).status, 409);
  assert.equal((await f.request(`/users/${userId}`, { enabled: false })).status, 200);
  const disabledUsers = await (await f.request("/users?state=disabled")).json(); assert.equal(disabledUsers.users.length, 1); assert.equal(disabledUsers.users[0].userId, userId);
  assert.equal((await (await f.request("/users/summary")).json()).disabled, 1);
  for (const token of [session.token, second.token]) await assert.rejects(f.local.authenticate(`Bearer ${token}`), /invalid|expired/i);
  await assert.rejects(f.local.login("created@example.test", f.password), /account_disabled/);
  await assert.rejects(f.client.assertEnabled(session.principal), /account_disabled/);
  await assert.rejects(moduleRequest(), /account_disabled/, "already admitted Host cannot keep resolving revoked user Skills");
  const reopened = new SqliteConnection(join(f.root, "accounts.sqlite"));
  try {
    const persisted = new AccountUserManagement(reopened); await persisted.ready(); await assert.rejects(persisted.assertEnabled(session.principal), /account_disabled/);
    const restartedIdentity = new IdentityService(reopened, undefined, undefined, persisted);
    await assert.rejects(restartedIdentity.login("created@example.test", f.password), /account_disabled/);
  }
  finally { await reopened.close(); }
  assert.equal((await f.request(`/users/${userId}`, { enabled: true })).status, 200);
  const relogin = await f.local.login("created@example.test", f.password); await f.client.assertEnabled(relogin.principal);
  assert.deepEqual((await moduleRequest() as { skillNames: string[] }).skillNames, ["synthetic-skill"]);
  assert.equal((await f.request(`/users/${userId}/revoke-sessions`, {})).status, 200);
  await assert.rejects(f.local.authenticate(`Bearer ${relogin.token}`));
  const resetSession = await f.local.login("created@example.test", f.password);
  assert.equal((await f.request(`/users/${userId}/reset-password`, { password: "short" })).status, 400);
  assert.equal((await f.request(`/users/${userId}/reset-password`, { password: "new-synthetic-password-123" }, f.ordinary.token)).status, 403);
  assert.equal((await f.request(`/users/${userId}/reset-password`, { password: "new-synthetic-password-123" })).status, 200);
  await assert.rejects(f.local.authenticate(`Bearer ${resetSession.token}`));
  await assert.rejects(f.local.login("created@example.test", f.password));
  assert.equal((await f.local.login("created@example.test", "new-synthetic-password-123")).principal.userId, userId);
  const audits = await (await f.request("/users/audit")).json(); assert.deepEqual(new Set(audits.audit.map((a: any) => a.action)), new Set(["user.create", "user.profile.update", "user.number.update", "user.disable", "user.enable", "user.sessions.revoke", "user.password.reset"]));
  assert.deepEqual(await f.control.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'ac_%' OR name LIKE 'mr_identity_%'").all(), [], "Router has no account data tables");
});

const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
for (const protocol of ["chat-completions", "responses"]) for (const owner of ["model", "provider"] as const) test(`model console replaces ${owner} legacy thinking controls when reasoning changes (${protocol})`, { skip: !existsSync(chrome), timeout: 30000 }, async t => {
  const f = await fixture(owner, protocol); t.after(() => f.close());
  const original = await f.models.adminSnapshot();
  const web = createWebServer({ routerUpstreamUrl: f.routerUrl, platformModelCatalog: true });
  const url = await listen(web); t.after(() => close(web));
  const browser = await chromium.launch({ executablePath: chrome, headless: true }); t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(url + "/login?next=/admin/models");
  await page.locator("#auth-email").fill("admin-users@example.test");
  await page.locator("#auth-password").fill(f.password); await page.locator("#auth-submit").click();
  const edit = () => page.locator(".model-row").filter({ hasText: "初始合成模型" }).getByRole("button", { name: "编辑", exact: true }).click();
  const save = async () => {
    const response = page.waitForResponse(r => r.url().includes("/models") && r.request().method() === "POST");
    await page.locator("#form-dialog button[type=submit]").click();
    const result = await response; assert.equal(result.status(), 200, await result.text());
    await page.locator("#form-dialog").waitFor({ state: "hidden" });
  };
  await edit(); await save();
  assert.deepEqual((await f.models.adminSnapshot()).configuration, original.configuration, "unrelated saves preserve legacy controls");
  for (const reasoning of ["none", "high", "provider-default"]) {
    const before = await f.models.adminSnapshot();
    await edit(); await page.locator("#reasoning").selectOption(reasoning); await save();
    const snapshot = await f.models.adminSnapshot(), key = snapshot.configuration.defaultModelKey;
    assert.notEqual(key, before.configuration.defaultModelKey);
    const model = snapshot.configuration.models[key], provider = snapshot.configuration.providers[String(model.providerKey)];
    assert.equal(model.reasoning, reasoning);
    for (const field of ["enableThinking", "reasoningEffort", "thinkingMode", "thinkingEffort", "planningThinkingMode"]) {
      assert.equal(Object.hasOwn(model, field), false); assert.equal(Object.hasOwn(provider, field), false);
    }
    assert.deepEqual(snapshot.configuration.models.sibling, original.configuration.models.sibling);
    assert.deepEqual(snapshot.configuration.providers.synthetic, original.configuration.providers.synthetic);
    assert.deepEqual((await f.models.forHost(1)).configuration, original.configuration);
    assert.equal((await f.models.forHost()).credentials.SYNTHETIC_KEY, "synthetic-original-key");
    await page.reload(); await edit();
    assert.equal(await page.locator("#reasoning").inputValue(), reasoning);
    await page.getByRole("button", { name: "取消", exact: true }).click();
  }
});

test("admin user browser creates, searches, edits, grants, disables and re-enables through real Router and account service", { skip: !existsSync(chrome) }, async t => {
  const f = await fixture(); t.after(() => f.close());
  await f.registry.registerAgent({ schema: "agentloop.agentManifest/v1", agentId: "zz-unpublished", displayName: "待发布助手", description: "Synthetic", capabilities: [] });
  const initialRelease = await f.registry.release("third", "r1");
  await f.registry.registerRelease({ ...initialRelease, releaseId: "r2" });
  const initialDeployment = (await f.registry.list<import("../src/platform/contracts.ts").AgentDeployment>("deployment"))[0];
  await f.registry.registerDeployment({ ...initialDeployment, runtimeId: "host-r2", releaseId: "r2", endpoint: "http://host-r2.invalid" });
  await f.registry.registerDeployment({ ...initialDeployment, runtimeId: "host-second", endpoint: "http://host-second.invalid" });
  await f.store.seedRuntimes([{ id: "host-r2", endpoint: "http://host-r2.invalid", profile: "general", capabilities: [], status: "ready", maxConcurrentRuns: 4, activeRunCount: 0 }]);
  await f.store.heartbeat({generation:1,sequence:1,instances:[{binding:{...initialDeployment,runtimeId:"host-r2",releaseId:"r2"},status:"ready",activeRunCount:0}], runtimeId: "host-r2", status: "ready", activeRunCount: 0, queuedRunCount: 0, maxConcurrentRuns: 4, observedAt: Date.now() });
  const web = createWebServer({ routerUpstreamUrl: f.routerUrl }); const url = await listen(web); t.after(() => close(web));
  const browser = await chromium.launch({ executablePath: chrome, headless: true }); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }), errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("dialog", dialog => { void dialog.accept(); });
  await page.goto(url + "/login?next=/admin/users");
  await page.locator("#auth-email").fill("admin-users@example.test"); await page.locator("#auth-password").fill(f.password); await page.locator("#auth-submit").click();
  await page.getByRole("heading", { name: "平台用户", exact: true }).waitFor(); await page.locator("#users tr").first().waitFor();
  await page.locator("#create-user-open").click();
  await page.locator("#create-email").fill("browser-synthetic@example.test"); await page.locator("#create-name").fill("浏览器测试"); await page.locator("#create-number").fill("000101"); await page.locator("#create-password").fill(f.password); await page.locator("#create-user button[type=submit]").click();
  const row = page.locator("#users tr").filter({ hasText: "browser-synthetic@example.test" }); await row.waitFor();
  await page.locator("#query").fill("browser-synthetic"); await page.locator("#search-form button").click(); await page.waitForFunction(() => document.querySelectorAll("#users tr").length === 1);
  await row.getByRole("button", { name: "资料与授权" }).click(); await page.locator("#display-name").fill("已更新姓名"); await page.locator("#user-number").fill("000102"); await page.locator("#save-profile").click(); await row.getByText("已更新姓名", { exact: false }).waitFor();
  assert.equal((await page.locator("#user-number").inputValue()), "000102");
  await page.getByRole("tab", { name: "Agent 授权", exact: true }).click();
  assert.equal(await page.locator("#grant-domain, #grant-skills, #grant-agent").count(), 0);
  assert.equal(await page.locator('[data-user-panel="access"]').getByText("Skill", { exact: false }).count(), 0);
  await page.getByRole("checkbox", { name: "第三模块", exact: false }).check();
  await page.getByRole("checkbox", { name: "待发布助手", exact: false }).check();
  const saved = page.waitForResponse(response => response.url().endsWith("/user-agents") && response.status() === 200);
  await page.locator("#save-grant").click(); await saved; await page.locator("#toast").filter({ hasText: "Agent 授权已更新" }).waitFor();
  const targetUser = await f.local.login("browser-synthetic@example.test", f.password);
  assert.deepEqual(await f.registry.moduleAccess(targetUser.principal.tenantId, targetUser.principal.userId, { agentId: "third", releaseId: "r1", storageDomainId: "third-domain" }), { skillNames: ["*"] });
  assert.equal((await f.registry.userAgentAccess()).find(access => access.userId === targetUser.principal.userId && access.agentId === "zz-unpublished")?.enabled, true);
  await assert.rejects(f.registry.resolve(targetUser.principal.tenantId, targetUser.principal.userId, "zz-unpublished"), /unknown_agent/);
  await page.getByRole("button", { name: "关闭用户详情", exact: true }).click();
  await row.getByRole("button", { name: "资料与授权" }).click();
  await page.getByRole("tab", { name: "Agent 授权", exact: true }).click();
  assert.equal(await page.getByRole("checkbox", { name: "第三模块", exact: false }).isChecked(), true);
  assert.equal(await page.getByRole("checkbox", { name: "待发布助手", exact: false }).isChecked(), true);
  await page.screenshot({ path: "/tmp/platform-agent-authorization-desktop.png", fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.locator("#user-drawer").evaluate(el => el.scrollWidth > el.clientWidth), false);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.screenshot({ path: "/tmp/platform-agent-authorization-mobile.png" });
  await page.locator("#save-grant").scrollIntoViewIfNeeded();
  await page.screenshot({ path: "/tmp/platform-agent-authorization-mobile-save.png" });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole("button", { name: "关闭用户详情", exact: true }).click();
  await row.getByRole("button", { name: "停用账号", exact: true }).click();
  await page.locator("#confirm-action").click(); await row.getByRole("button", { name: "恢复账号", exact: true }).waitFor();
  await row.getByRole("button", { name: "恢复账号", exact: true }).click(); await page.locator("#confirm-action").click(); await row.getByRole("button", { name: "停用账号", exact: true }).waitFor();
  await row.getByRole("button", { name: "资料与授权" }).click();
  await page.getByRole("tab", { name: "登录安全", exact: true }).click();
  await page.locator("#new-password").fill("browser-reset-password-123"); await page.locator("#save-password").click(); await page.locator("#confirm-action").click();
  await page.locator("#audit").filter({ hasText: "重置密码" }).waitFor();
  assert.equal((await f.local.login("browser-synthetic@example.test", "browser-reset-password-123")).principal.email, "browser-synthetic@example.test");
  await page.getByRole("button", { name: "关闭用户详情", exact: true }).click();
  await page.locator("#create-user-open").click();
  assert.equal(await page.locator("#create-password").inputValue(), "");
  await page.locator("#form-dialog [data-close]").first().click();
  await page.screenshot({ path: "/tmp/platform-console-users-20261205.png", fullPage: true });
  await page.getByRole("link", { name: "平台概览", exact: true }).click();
  await page.locator(".metric-grid").waitFor();
  await page.screenshot({ path: "/tmp/platform-console-overview-20261205.png", fullPage: true });
  await page.getByRole("link", { name: "管理员账号", exact: true }).click(); await page.locator("#users tr").first().waitFor();
  assert.equal(await page.locator("#users tr").count(), 1); assert.equal(await page.locator("#create-user-open").count(), 0);
  await page.getByRole("link", { name: "Agent 管理", exact: true }).click();
  await page.locator("#agents").waitFor(); await page.screenshot({ path: "/tmp/platform-console-agents-20261205.png", fullPage: true });
  await page.getByRole("row").filter({ hasText: "第三模块" }).getByRole("button", { name: "详情", exact: true }).click();
  await page.locator("#agent-dialog").waitFor();
  await page.getByRole("tab", { name: "配置", exact: true }).click();
  await page.getByRole("heading", { name: "Agent 配置", exact: true }).waitFor();
  await page.locator("#agent-storage").selectOption("third-domain");
  await page.getByRole("button", { name: "全选当前清单", exact: true }).click();
  await page.getByRole("checkbox", { name: "第二项能力", exact: false }).uncheck();
  const settingsSaved = page.waitForResponse(response => response.url().endsWith("/agent-settings") && response.status() === 200);
  await page.getByRole("button", { name: "保存 Agent 配置", exact: true }).click(); await settingsSaved;
  await page.locator("#toast").filter({ hasText: "Agent 配置已保存" }).waitFor();
  await page.waitForFunction(() => document.querySelector<HTMLInputElement>('#agent-skills [data-all-skills]')?.checked === false && document.querySelector<HTMLInputElement>('#agent-skills [data-skill-name="synthetic-skill"]')?.checked === true);
  await page.screenshot({ path: "/tmp/platform-agent-management-desktop.png", fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "保存 Agent 配置", exact: true }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: "/tmp/platform-agent-management-mobile.png" });
  assert.equal(await page.locator("#agent-dialog").evaluate(el => el.scrollWidth > el.clientWidth), false);
  await page.setViewportSize({ width: 1440, height: 1000 });

  assert.deepEqual((await f.registry.moduleAccess(targetUser.principal.tenantId, targetUser.principal.userId, { agentId: "third", releaseId: "r1", storageDomainId: "third-domain" })).skillNames, ["synthetic-skill"]);

  assert.equal(await page.getByRole("link", { name: "Release 管理", exact: true }).count(), 0);
  await page.getByRole("tab", { name: "部署版本" }).click();
  const current = page.locator("#agent-dialog .agent-current-deployment");
  await current.getByText("部署包 SHA-256").waitFor();
  assert.equal(await current.getByText("1".repeat(64), { exact: true }).count(), 1);
  assert.equal(await current.getByText(/2026.*12.*10/).count(), 1);
  assert.equal(await current.getByText("host", { exact: true }).count(), 1);
  assert.equal(await current.getByText("host-second", { exact: true }).count(), 1);
  assert.equal(await page.locator("#agent-dialog").getByText("历史部署").count(), 0);
  assert.equal(await current.getByText("host-r2", { exact: true }).count(), 0);
  const instanceRow=current.locator("tr").filter({has:page.getByText("host",{exact:true})});
  await instanceRow.getByRole("button",{name:"排空实例"}).click();
  await instanceRow.getByRole("button",{name:"恢复接单"}).click();
  await instanceRow.getByRole("button",{name:"排空实例"}).waitFor();
  assert.equal(await page.locator("#agent-dialog [data-release]").count(), 0);
  await page.locator("#agent-dialog [data-close]").click();
  await page.getByRole("link", { name: "Runtime 实例", exact: true }).click(); await page.locator("#runtime-rows").waitFor();
  await page.locator('[data-runtime="host"]').click(); await page.locator("#runtime-state").selectOption("draining");
  await page.locator("#form-dialog button[type=submit]").click(); await page.locator("#runtime-rows").getByText("排空中", { exact: true }).waitFor();
  await page.screenshot({ path: "/tmp/platform-console-runtimes-20261205.png", fullPage: true });
  await page.goto(url + "/admin/releases?agent=third"); await page.waitForURL("**/admin/agents?agent=third");
  await page.locator("#agent-dialog").waitFor(); await page.locator("#agent-dialog [data-close]").click();
  await page.getByRole("link", { name: "访问授权", exact: true }).click(); await page.locator("#resource-query").waitFor();
  await page.locator("[data-edit-grant]").first().click();
  assert.equal(await page.locator("#form-dialog [data-skill-name], #edit-domain").count(), 0);
  assert.equal(await page.getByRole("checkbox", { name: "第三模块", exact: false }).isChecked(), true);
  await page.getByRole("checkbox", { name: "第三模块", exact: false }).uncheck();
  await page.locator("#form-dialog button[type=submit]").click(); await page.locator("#form-dialog").waitFor({ state: "hidden" });
  await assert.rejects(f.registry.moduleAccess(targetUser.principal.tenantId, targetUser.principal.userId, { agentId: "third", releaseId: "r1", storageDomainId: "third-domain" }), /agent_not_authorized/);
  await page.getByRole("link", { name: "审计日志", exact: true }).click(); await page.locator("#audit").waitFor();
  await page.screenshot({ path: "/tmp/platform-user-management-20261205.png", fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 }); assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  assert.deepEqual(errors, []);
  const ordinaryContext = await browser.newContext();
  try {
    await ordinaryContext.addInitScript(token => sessionStorage.setItem("agentloop.multi-runtime.auth-token.v1", token), f.ordinary.token);
    const denied = await ordinaryContext.newPage(); await denied.goto(url + "/platform-admin");
    await denied.locator("#error-text").filter({ hasText: "没有平台管理员权限" }).waitFor();
    assert.equal(await denied.getByRole("button", { name: "激活版本", exact: true }).count(), 0);
  } finally { await ordinaryContext.close(); }
});


test("model console follows the model-centric editor through real account/Router persistence and blocks obsolete local writes", { skip: !existsSync(chrome) }, async t => {
  const f = await fixture(); t.after(() => f.close());
  const web = createWebServer({ routerUpstreamUrl: f.routerUrl, platformModelCatalog: true });
  const url = await listen(web); t.after(() => close(web));
  assert.equal((await fetch(url + "/cloud-models", { redirect: "manual" })).headers.get("location"), "/admin/models");
  assert.equal((await fetch(url + "/api/operations/model-configuration", { method: "POST", body: "{}" })).status, 409);
  const browser = await chromium.launch({ executablePath: chrome, headless: true }); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }), errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(url + "/login?next=/admin/models");
  await page.locator("#auth-email").fill("admin-users@example.test"); await page.locator("#auth-password").fill(f.password); await page.locator("#auth-submit").click();
  await page.locator(".model-row").first().waitFor();
  await page.locator("#new-model").click();
  const defaultCheckbox = page.getByRole("checkbox", { name: "设为默认模型", exact: true });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    const layout = await defaultCheckbox.evaluate(input => {
      const box = input.getBoundingClientRect(), label = input.closest("label")!.getBoundingClientRect();
      const text = document.createRange(); text.selectNodeContents(input.nextSibling!);
      const caption = text.getBoundingClientRect();
      return { width: box.width, height: box.height, rowHeight: label.height,
        gap: caption.left - box.right, centerOffset: Math.abs((caption.top + caption.bottom - box.top - box.bottom) / 2),
        overflow: document.querySelector("#form-dialog")!.scrollWidth > document.querySelector("#form-dialog")!.clientWidth };
    });
    assert.equal(layout.width, 16); assert.equal(layout.height, 16);
    assert.ok(layout.rowHeight <= 24); assert.ok(layout.gap >= 6 && layout.gap <= 10);
    assert.ok(layout.centerOffset < 3); assert.equal(layout.overflow, false);
    await page.screenshot({ path: `/tmp/agentloop-model-default-${width}.png` });
  }
  await defaultCheckbox.locator("..").click(); assert.equal(await defaultCheckbox.isChecked(), true);
  await defaultCheckbox.focus(); await page.keyboard.press("Space"); assert.equal(await defaultCheckbox.isChecked(), false);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.locator("#model-name").fill("推理测试模型"); await page.locator("#model-upstream").fill("synthetic-reasoner");
  await page.locator("#model-kind").selectOption("openai"); await page.locator("#model-protocol").selectOption("responses");
  await page.locator("#model-url").fill("https://synthetic-model.invalid/v1"); await page.locator("#model-secret").fill("synthetic-browser-key");
  await page.locator("#reasoning").selectOption("high"); await page.locator("details summary").click();
  await page.locator("#contextWindowTokens").fill("64000"); await page.locator("#maxOutputTokens").fill("4096");
  assert.equal(await page.locator("#timeoutMs").inputValue(), "");
  await page.locator("#timeoutMs").fill("300000");
  await page.locator("#model-options").fill('{"openai":{"store":false}}');
  await page.locator("#form-dialog button[type=submit]").click();
  const row = page.locator(".model-row").filter({ hasText: "推理测试模型" }); await row.waitFor();
  let snapshot = await f.models.adminSnapshot(); let key = Object.keys(snapshot.configuration.models).find(k => k !== "initial")!;
  assert.equal(snapshot.configuration.models[key].reasoning, "high");
  assert.equal(snapshot.configuration.models[key].timeoutMs, 300000);
  assert.equal((await f.models.forHost()).configuration.models[key].timeoutMs, 300000);
  assert.equal(snapshot.configuration.providers[String(snapshot.configuration.models[key].providerKey)].protocol, "responses");
  assert.ok(!JSON.stringify(await (await f.request("/models")).json()).includes("synthetic-browser-key"));
  await page.locator("#model-search").fill("推理测试"); assert.equal(await page.locator(".model-row").count(), 1);
  await row.getByRole("button", { name: "编辑", exact: true }).click(); assert.equal(await page.locator("#model-secret").inputValue(), "");
  await page.locator("details summary").click();
  assert.equal(await page.locator("#timeoutMs").inputValue(), "300000");
  await page.locator("#model-name").fill("推理测试模型更新"); await page.locator("#form-dialog button[type=submit]").click();
  await row.getByText("推理测试模型更新", { exact: true }).waitFor();
  assert.ok((await f.models.adminSnapshot()).configuration.models[key], "display-name edits retain model execution identity");
  await row.getByRole("button", { name: "设为默认", exact: true }).click(); await page.locator(".model-default-summary strong").filter({ hasText: "推理测试模型更新" }).waitFor();
  await page.locator("#model-search").fill("");
  await page.locator(".model-row").filter({ hasText: "推理测试模型更新" }).getByRole("button", { name: "轮换密钥" }).click();
  await page.locator("#rotation-key").fill("synthetic-rotated-key"); await page.locator("#form-dialog button[type=submit]").click();
  await page.locator("#form-dialog").waitFor({ state: "hidden" });
  snapshot = await f.models.adminSnapshot(); const providerKey = String(snapshot.configuration.models[key].providerKey);
  assert.ok(Object.values((await f.models.forHost()).credentials).includes("synthetic-rotated-key"));
  assert.equal(snapshot.credentialConfigured[providerKey], true);
  // A timeout-only edit uses the same versioned model policy as other execution parameters.
  const timeoutRevision = snapshot.revision, previousKey = key;
  await page.locator(".model-row").filter({ hasText: "推理测试模型更新" }).getByRole("button", { name: "编辑", exact: true }).click();
  await page.locator("details summary").click();
  await page.locator("#timeoutMs").fill("450000");
  await page.locator("#form-dialog button[type=submit]").click();
  await page.locator("#form-dialog").waitFor({ state: "hidden" });
  snapshot = await f.models.adminSnapshot(); key = snapshot.configuration.defaultModelKey;
  assert.notEqual(key, previousKey);
  assert.equal(snapshot.configuration.models[key].timeoutMs, 450000);
  assert.equal(snapshot.configuration.models[key].providerModel, "synthetic-reasoner");
  assert.equal((await f.models.forHost(timeoutRevision)).configuration.models[previousKey].timeoutMs, 300000);
  assert.ok(Object.values((await f.models.forHost()).credentials).includes("synthetic-rotated-key"));
  // A semantic edit receives a new execution identity while the old revision remains readable.
  const priorRevision = snapshot.revision;
  await page.locator(".model-row").filter({ hasText: "推理测试模型更新" }).getByRole("button", { name: "编辑", exact: true }).click();
  await page.locator("#model-upstream").fill("synthetic-reasoner-v2"); await page.locator("#form-dialog button[type=submit]").click();
  await page.locator(".model-row code").filter({ hasText: "synthetic-reasoner-v2" }).waitFor();
  snapshot = await f.models.adminSnapshot(); assert.notEqual(snapshot.configuration.defaultModelKey, key);
  assert.ok((await f.models.forHost(priorRevision)).configuration.models[key]);
  await page.locator(".model-row").filter({ hasText: "初始合成模型" }).getByRole("button", { name: "删除", exact: true }).click();
  await page.locator("#confirm-action").click(); await page.waitForFunction(() => document.querySelectorAll(".model-row").length === 1);
  const evidence = join(f.root, "model-management");
  await mkdir(evidence, { recursive: true }); await page.screenshot({ path: evidence + "/models-desktop.png", fullPage: true });
  await page.locator(".model-row").getByRole("button", { name: "编辑", exact: true }).click(); await page.locator("details summary").click();
  await page.screenshot({ path: evidence + "/model-editor.png", fullPage: true });
  await page.locator("#form-dialog [data-close]").first().click();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await page.screenshot({ path: evidence + "/models-mobile.png", fullPage: true });
  assert.deepEqual(errors, []);
});


test("model timeout overrides can be cleared without changing a shared provider or historical policy", { skip: !existsSync(chrome) }, async t => {
  const f = await fixture("provider", "chat-completions", 180000); t.after(() => f.close());
  const original = await f.models.adminSnapshot();
  const configuration = structuredClone(original.configuration);
  configuration.models.configured = { ...configuration.models.initial, displayName: "超时配置模型", timeoutMs: 300000 };
  configuration.defaultModelKey = "configured";
  await f.models.save({ expectedRevision: original.revision, configuration }, "admin");
  const prior = await f.models.adminSnapshot();
  const web = createWebServer({ routerUpstreamUrl: f.routerUrl, platformModelCatalog: true });
  const url = await listen(web); t.after(() => close(web));
  const browser = await chromium.launch({ executablePath: chrome, headless: true }); t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(url + "/login?next=/admin/models");
  await page.locator("#auth-email").fill("admin-users@example.test");
  await page.locator("#auth-password").fill(f.password); await page.locator("#auth-submit").click();
  await page.locator(".model-row").filter({ hasText: "超时配置模型" }).getByRole("button", { name: "编辑", exact: true }).click();
  await page.locator("details summary").click();
  assert.equal(await page.locator("#timeoutMs").inputValue(), "300000");
  await page.locator("#timeoutMs").fill("");
  await page.locator("#form-dialog button[type=submit]").click();
  await page.locator("#form-dialog").waitFor({ state: "hidden" });
  const current = await f.models.adminSnapshot(), key = current.configuration.defaultModelKey;
  assert.notEqual(key, "configured");
  assert.equal(Object.hasOwn(current.configuration.models[key], "timeoutMs"), false);
  assert.equal(current.configuration.providers[String(current.configuration.models[key].providerKey)].timeoutMs, 180000);
  assert.deepEqual(current.configuration.models.sibling, prior.configuration.models.sibling);
  assert.deepEqual(current.configuration.providers.synthetic, prior.configuration.providers.synthetic);
  assert.equal((await f.models.forHost(prior.revision)).configuration.models.configured.timeoutMs, 300000);
  await page.locator(".model-row").filter({ hasText: "超时配置模型" }).getByRole("button", { name: "编辑", exact: true }).click();
  await page.locator("details summary").click();
  assert.equal(await page.locator("#timeoutMs").inputValue(), "180000");
});

test("image model editor, Agent binding, disable and delete use the admin API without exposing credentials", { skip: !existsSync(chrome), timeout: 35000 }, async t => {
  const f = await fixture(); t.after(() => f.close());
  await f.registry.registerAgent({ schema: "agentloop.agentManifest/v1", agentId: "artist", displayName: "视觉设计师", description: "测试", capabilities: ["image"] });
  const web = createWebServer({ routerUpstreamUrl: f.routerUrl, platformModelCatalog: true });
  const url = await listen(web); t.after(() => close(web));
  const browser = await chromium.launch({ executablePath: chrome, headless: true }); t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(6500);
  await page.goto(url + "/login?next=/admin/models");
  await page.locator("#auth-email").fill("admin-users@example.test");
  await page.locator("#auth-password").fill(f.password);
  await page.locator("#auth-submit").click();
  await page.locator("#new-image-model").click();
  await page.locator("#image-name").fill("Astra 插画");
  await page.locator("#image-upstream").fill("art-fixture");
  await page.locator("#image-base").fill("https://art.invalid/v1");
  await page.locator("#image-protocol").selectOption("seektoken-jobs");
  await page.locator("#image-key").fill("fixture-art-key");
  await page.locator("#form-dialog button[type=submit]").click();
  const row = page.locator("[data-image-id]");
  await row.waitFor();
  await row.locator('[data-action="edit"]').click();
  assert.equal(await page.locator("#image-key").inputValue(), "");
  assert.equal(await page.locator("#image-protocol").inputValue(), "seektoken-jobs");
  await page.locator("#image-name").fill("Astra 新名称");
  await page.locator("#form-dialog button[type=submit]").click();
  await row.getByText("Astra 新名称").waitFor();
  await page.goto(url + "/admin/agents?agent=artist&tab=models");
  const select = page.locator("#agent-image-model");
  await select.selectOption({ index: 1 });
  const save = async () => {
    const response = page.waitForResponse(r => r.url().endsWith("/models/images") && r.request().method() === "POST");
    await page.locator(".image-binding button").click();
    assert.equal((await response).status(), 200);
  };
  await save();
  assert.equal((await f.models.images.forExecution("artist")).apiKey, "fixture-art-key");
  await page.goto(url + "/admin/models");
  await row.waitFor();
  assert.ok(await row.locator('[data-action="delete"]').isDisabled());
  await row.locator("a").click();
  await select.waitFor();
  assert.ok(await select.inputValue());
  await select.selectOption("");
  await save();
  await page.goto(url + "/admin/models");
  await row.locator('[data-action="delete"]').click();
  await page.locator("#confirm-action").click();
  await row.waitFor({ state: "detached" });
  assert.equal((await f.models.images.snapshot()).models.length, 0);
  assert.equal((await f.models.adminSnapshot()).revision, 1);
  const response = await f.request("/integrations", { expectedRevision: 0, mcpServers: [{
    key: "art", displayName: "模拟画室", authKind: "bearer", secret: "fixture-mcp-key", trust: "untrusted",
    enabled: true, url: "https://art.invalid/v1/mcp", operationCapabilities: [
      { toolName: "generate_image", capabilities: [{ id: "design.generate_image", category: "design" }] },
    ],
  }] });
  assert.equal(response.status, 200);
  await f.registry.saveAgentSettings({agentId:"artist",expectedRevision:0,mcpBindings:[{key:"art",toolAllowlist:["generate_image","get_image"]}]},"fixture");
  await page.goto(url + "/admin/agents?agent=artist&tab=models");
  await page.locator("#agent-image-binding").getByText(/已配置 MCP 服务.*模拟画室/).waitFor();
  assert.equal(await select.count(), 0);
  assert.doesNotMatch(await page.content(),/fixture-mcp-key/);
});
