import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { AppDatabase, SqliteConnection } from "@zhujun/agentloop";
import { IdentityService } from "@zhujun/agentloop-identity";
import { chromium } from "playwright-core";
import { platformAdminRequest } from "../src/router/admin/service/platform-admin-service.ts";
import { createRouterHttpServer } from "../src/router/api/router-api.ts";
import { createWebServer } from "../web/server.mjs";
import { AgentRegistry } from "../src/platform/registry.ts";
const execute = promisify(execFile);
const appRoot = fileURLToPath(new URL("..", import.meta.url));
test("trusted directory CLI persists unpublished business Agents idempotently without granting execution access", async t => {
  const root = await mkdtemp(join(tmpdir(), "platform-directory-")); t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "router.sqlite");
  const command = () => execute(process.execPath, ["scripts/register-platform.ts", "examples/business-agent-directory/platform.json"], {
    cwd: appRoot, env: { ...process.env, AGENTLOOP_ROUTER_STATE_DRIVER: "sqlite", AGENTLOOP_ROUTER_STATE_SQLITE_PATH: path },
  });
  const first = JSON.parse((await command()).stdout), second = JSON.parse((await command()).stdout);
  assert.deepEqual(first, second); assert.deepEqual(first.registeredAgents, ["hr-agent", "report-agent"]);
  const database = await AppDatabase.open({ connection: new SqliteConnection(path), schema: "none" }); t.after(() => database.close());
  const registry = new AgentRegistry(database, true);
  assert.equal((await registry.list("manifest")).length, 2);
  for (const kind of ["release", "deployment", "active", "grant"]) assert.deepEqual(await registry.list(kind), []);
  assert.deepEqual((await registry.agents("synthetic-tenant", "synthetic-user")).map(a => a.agentId), ["general-agent"]);
  await assert.rejects(registry.resolve("synthetic-tenant", "synthetic-user", "hr-agent"), /unknown_agent/);
  await assert.rejects(registry.registerAgent({ schema: "agentloop.agentManifest/v1", agentId: "hr-agent", displayName: "conflicting", description: "", capabilities: [] }), /manifest_immutable/);
  const audit = await registry.list<{ action: string }>("audit"); assert.ok(audit.every(entry => entry.action === "platform.register"));
  const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"; if (!existsSync(chrome)) return;
  const accounts = new AppDatabase(":memory:"); t.after(() => accounts.close());
  const identity = new IdentityService(accounts), admin = await identity.register("directory-admin@example.test", "synthetic-directory-password");
  const router = createRouterHttpServer({ submit: async () => { throw Error("unexpected submission"); }, assignment: async () => undefined }, {
    identity, platformAdmin: (p, m, path, body) => platformAdminRequest(registry, p, [admin.principal], m, path, body),
  });
  router.listen(0, "127.0.0.1"); await once(router, "listening");
  t.after(async () => { router.closeAllConnections(); await new Promise<void>(done => router.close(() => done())); });
  const web = createWebServer({ routerUpstreamUrl: `http://127.0.0.1:${(router.address() as { port: number }).port}` });
  web.listen(0, "127.0.0.1"); await once(web, "listening");
  t.after(async () => { web.closeAllConnections(); await new Promise<void>(done => web.close(() => done())); });
  const browser = await chromium.launch({ executablePath: chrome, headless: true }); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }), errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.addInitScript(token => sessionStorage.setItem("agentloop.multi-runtime.auth-token.v1", token), admin.token);
  await page.goto(`http://127.0.0.1:${(web.address() as { port: number }).port}/admin/agents`);
  await page.locator("#agents tr").filter({ hasText: "HR Agent" }).waitFor();
  assert.equal(await page.locator("#agents tr").count(), 2);
  for (const name of ["HR Agent", "Report Agent"]) {
    const row = page.locator("#agents tr").filter({ hasText: name });
    await row.getByText("未发布", { exact: true }).waitFor(); await row.getByText("0 个实例", { exact: true }).waitFor();
    assert.equal(await row.getByRole("button", { name: "禁用", exact: true }).count(), 0);
  }
  assert.equal(await page.getByRole("link", { name: "Release 管理", exact: true }).count(), 0);
  const evidence = fileURLToPath(new URL("../../../docs/verification/multi-agent-platform-20261205/business-directory/", import.meta.url));
  await mkdir(evidence, { recursive: true }); await page.screenshot({ path: join(evidence, "registered-unpublished-agents.png"), fullPage: true });
  await page.locator("#agents tr").filter({hasText:"HR Agent"}).getByRole("button",{name:"详情",exact:true}).click();
  await page.getByRole("tab", { name: "部署版本", exact: true }).click();
  await page.getByRole("heading", { name: "当前部署", exact: true }).waitFor();
  await page.getByText("尚未发布", { exact: true }).waitFor();
  await page.screenshot({ path: join(evidence, "agent-settings.png"), fullPage: true });
  assert.deepEqual(errors, []);
});
