import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AppDatabase, SqliteConnection } from "@zhujun/agentloop";
import { IdentityService, RemoteIdentityService } from "@zhujun/agentloop-identity";
import { chromium } from "playwright-core";
import { ClientPresence, CLIENT_PRESENCE_TTL_MS } from "../../agentloop-account-service/src/client-presence.ts";
import { AccountUserManagement } from "../../agentloop-account-service/src/user-management.ts";
import { createAccountServer } from "../../agentloop-account-service/src/server.ts";
import { startDesktop } from "../../agentloop-desktop/src/application.ts";
import { CloudAccountAuth } from "../../agentloop-desktop/src/auth/cloud-auth.ts";
import { modelPort } from "../../../packages/agentloop-local-runtime/tests/fixtures/models.ts";
import { AgentRegistry } from "../src/platform/registry.ts";
import { ControlPlaneStore } from "../src/router/persistence/control-plane-store.ts";
import { AccountUserClient } from "../src/router/admin/infrastructure/account-user-client.ts";
import { platformAdminRequest } from "../src/router/admin/service/platform-admin-service.ts";
import { createRouterHttpServer } from "../src/router/api/router-api.ts";
import { createWebServer } from "../web/server.mjs";
import { clientPresenceMarkup } from "../web/admin/console-presence.js";

async function listen(server: Server) {
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
async function close(server: Server) {
  server.closeAllConnections(); await new Promise<void>(done => server.close(() => done()));
}
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "client-presence-"));
  const db = new SqliteConnection(join(root, "accounts.db")), control = new AppDatabase(":memory:");
  const users = new AccountUserManagement(db), identity = new IdentityService(db, undefined, undefined, users);
  await identity.ready(); await users.ready();
  const password = "synthetic-presence-password-123";
  const admin = await identity.register("admin-presence@example.test", password, "在线管理测试");
  const user = await identity.register("user-presence@example.test", password, "跨端在线用户");
  const serviceToken = "synthetic-presence-service-token-123456789";
  const account = createAccountServer(identity, { presence: new ClientPresence(db), administration: { users, serviceToken, administrators: [admin.principal] } });
  const accountUrl = await listen(account);
  const client = new AccountUserClient(accountUrl, serviceToken), registry = new AgentRegistry(control);
  const store = new ControlPlaneStore(control, registry); await store.ready();
  const router = createRouterHttpServer({ submit: async () => { throw Error("not used"); }, assignment: async () => undefined,
    agents: async () => [], models: async () => [], conversations: async () => ({ conversations: [], hasMore: false }) }, {
    identity: new RemoteIdentityService(accountUrl),
    platformAdmin: (principal, method, path, body, authorization) => platformAdminRequest(registry, principal, [admin.principal], method, path, body, undefined, { client, authorization }, () => store.adminOperations()),
  });
  const routerUrl = await listen(router), web = createWebServer({ routerUpstreamUrl: routerUrl }), webUrl = await listen(web);
  const skills = join(root, "skills"); await mkdir(skills);
  const desktop = await startDesktop({ mode: "development", dataDirectory: join(root, "desktop"), openBrowser: false,
    cloudAuth: new CloudAccountAuth(accountUrl), models: modelPort(), bundledSkillDirectories: [skills] });
  assert.equal(desktop.existing, false);
  const call = (path: string, body?: unknown, token = user.token) => fetch(webUrl + "/api" + path, {
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
  });
  async function row() {
    const response = await call("/v1/platform/admin/users?query=user-presence", undefined, admin.token);
    assert.equal(response.status, 200); return (await response.json()).users[0];
  }
  return { db, control, users, identity, admin, user, password, call, row, webUrl, desktop,
    async close() {
      if (!desktop.existing) await desktop.close();
      await close(web); await close(router); await close(account);
      await db.close(); await control.close(); await rm(root, { recursive: true, force: true });
    } };
}

test("Account Service aggregates real Web proxy and Desktop leases, survives service recreation, expires dead pages and revokes sessions", async t => {
  const f = await fixture(); t.after(() => f.close());
  let row = await f.row();
  assert.equal(row.activeSessionCount, 1);
  assert.deepEqual(row.presence.web, { online: false, connections: 0 }, "a valid login alone is not online");
  assert.equal((await f.call("/v1/auth/presence", { clientId: "web-document-0001", online: true })).status, 204);
  assert.equal((await f.call("/v1/auth/presence", { clientId: "web-document-0002", online: true })).status, 204);
  const login = await fetch(f.desktop.origin + "/api/auth/login", { method: "POST", headers: { origin: f.desktop.origin, "content-type": "application/json" },
    body: JSON.stringify({ email: f.user.principal.email, password: f.password }) });
  assert.equal(login.status, 200);
  const session = await login.json(), cookie = login.headers.get("set-cookie")!.split(";")[0];
  assert.equal(session.token, undefined, "cloud credentials stay outside Desktop renderer");
  const desktopReport = (body: unknown, csrf = session.csrfToken) => fetch(f.desktop.origin + "/api/presence", {
    method: "POST", headers: { origin: f.desktop.origin, cookie, "content-type": "application/json", "x-desktop-csrf": csrf }, body: JSON.stringify(body),
  });
  assert.equal((await desktopReport({ clientId: "desktop-page-0001", online: true }, "bad")).status, 403);
  assert.equal((await desktopReport({ clientId: "desktop-page-0001", online: true })).status, 200);
  row = await f.row();
  assert.deepEqual(row.presence.web, { online: true, connections: 2 });
  assert.deepEqual(row.presence.desktop, { online: true, connections: 1 });
  // A different service object reads the shared database, with no process-local liveness authority.
  const reopened = new AccountUserManagement(f.db); await reopened.ready();
  assert.equal((await reopened.list("user-presence", 20, 0)).users[0].presence.desktop.online, true);
  assert.deepEqual(await f.control.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'ac_%'").all(), []);
  assert.equal((await f.call("/v1/auth/presence", { clientId: "web-document-0001", online: false })).status, 204);
  assert.equal((await f.row()).presence.web.connections, 1, "closing one page preserves another page");
  await f.db.prepare("UPDATE ac_client_presence SET last_seen_at = ? WHERE client_type = 'web'").run(Date.now() - CLIENT_PRESENCE_TTL_MS);
  row = await f.row(); assert.equal(row.presence.web.online, false); assert.equal(row.presence.desktop.online, true);
  assert.equal((await f.call("/v1/auth/presence", { clientId: "web-document-0002", online: true })).status, 204);
  await f.call("/v1/auth/logout", {});
  row = await f.row(); assert.equal(row.presence.web.online, false); assert.equal(row.presence.desktop.online, true);
  await f.users.revokeSessions(f.admin.principal, f.user.principal.userId);
  row = await f.row(); assert.equal(row.presence.desktop.online, false); assert.equal(row.activeSessionCount, 0);
  assert.equal((await desktopReport({ clientId: "desktop-page-0001", online: true })).status, 401);
  assert.equal((await f.db.prepare("SELECT * FROM ac_client_presence").all()).length, 0);
  assert.equal((await f.call("/v1/auth/presence", { clientId: "web-document-0003", online: true })).status, 401);
});

test("presence reporting rejects unauthenticated/foreign fields and old client contracts remain optional", async t => {
  const f = await fixture(); t.after(() => f.close());
  assert.equal((await f.call("/v1/auth/presence", { clientId: "web-document-0001", online: true }, "invalid")).status, 401);
  for (const body of [ { clientId: "short", online: true }, { clientId: "web-document-0001", online: true, clientType: "desktop" },
    { clientId: "web-document-0001", online: true, userId: f.admin.principal.userId } ]) {
    assert.equal((await f.call("/v1/auth/presence", body)).status, 400);
  }
  assert.match(clientPresenceMarkup(), /Web 未知/); assert.match(clientPresenceMarkup(), /Desktop 未知/);
  assert.match(clientPresenceMarkup({ web: { online: true }, desktop: { online: false } }), /Web 在线/);
  assert.match(clientPresenceMarkup({ web: { online: true }, desktop: { online: false } }), /Desktop 离线/);
  const presence = new ClientPresence(f.db);
  for (let i = 0; i < 32; i++) await presence.report(`Bearer ${f.user.token}`, { clientId: `bounded-document-${String(i).padStart(4, "0")}`, clientType: "web", online: true });
  await assert.rejects(presence.report(`Bearer ${f.user.token}`, { clientId: "bounded-document-0032", clientType: "web", online: true }), /client_presence_limit/);
  await presence.report(`Bearer ${f.user.token}`, { clientId: "bounded-document-0000", clientType: "web", online: true });
  assert.equal((await f.row()).presence.web.connections, 32, "a full lease set can still renew existing pages");
  // Account/session state still overrides recent heartbeats.
  await f.users.update(f.admin.principal, f.user.principal.userId, { enabled: false }, []);
  assert.equal((await f.row()).presence.web.online, false);
  assert.equal((await f.db.prepare("SELECT * FROM ac_client_presence").all()).length, 0);
  await f.users.update(f.admin.principal, f.user.principal.userId, { enabled: true }, []);
  const newLogin = await f.identity.login(f.user.principal.email, f.password);
  await presence.report(`Bearer ${newLogin.token}`, { clientId: "reset-password-page-0001", clientType: "desktop", online: true });
  await f.users.resetPassword(f.identity, f.admin.principal, f.user.principal.userId, "reset-presence-password-123");
  assert.equal((await f.row()).presence.desktop.online, false);
});

const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
test("real Web and Desktop documents report to Account Service and admin users show both client states", { skip: !existsSync(chrome) }, async t => {
  const f = await fixture(); t.after(() => f.close());
  const browser = await chromium.launch({ executablePath: chrome, headless: true }); t.after(() => browser.close());
  const errors: string[] = [];
  const web = await browser.newPage(), desktop = await browser.newPage(), admin = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  for (const page of [web, desktop, admin]) page.on("pageerror", error => errors.push(error.message));
  async function login(page: typeof web, base: string, email: string, next = "") {
    await page.goto(base + "/login" + next);
    await page.locator("#auth-email").fill(email); await page.locator("#auth-password").fill(f.password);
    await page.locator("#auth-submit").click(); await page.waitForURL(url => url.pathname !== "/login");
  }
  await login(web, f.webUrl, f.user.principal.email);
  await login(desktop, f.desktop.origin, f.user.principal.email);
  await login(admin, f.webUrl, f.admin.principal.email, "?next=/admin/users");
  await admin.locator("#users [data-presence-user]").first().waitFor();
  await admin.locator("#refresh").click();
  await admin.waitForFunction(() => document.querySelector("[data-presence-user]")?.textContent?.includes("Desktop 在线"));
  const cell = admin.locator(`[data-presence-user="${f.user.principal.userId}"]`);
  assert.match(await cell.innerText(), /Web 在线/); assert.match(await cell.innerText(), /Desktop 在线/);
  await admin.screenshot({ path: "/tmp/agentloop-client-presence-admin.png", fullPage: true });
  await desktop.locator("#logout").click(); await desktop.waitForURL(url => url.pathname === "/login");
  await admin.locator("#refresh").click(); await admin.waitForFunction(() => document.querySelector("[data-presence-user]")?.textContent?.includes("Desktop 离线"));
  assert.match(await cell.innerText(), /Web 在线/);
  // Exercise the existing automatic refresh instead of clicking the refresh button.
  await web.close();
  await f.db.prepare("UPDATE ac_client_presence SET last_seen_at = ? WHERE client_type = 'web' AND session_hash IN (SELECT token_hash FROM mr_identity_sessions WHERE user_id = ?)")
    .run(Date.now() - CLIENT_PRESENCE_TTL_MS, f.user.principal.userId);
  await admin.waitForFunction(() => document.querySelector("[data-presence-user]")?.textContent?.includes("Web 离线"), undefined, { timeout: 25_000 });
  assert.deepEqual(errors, []);
});
