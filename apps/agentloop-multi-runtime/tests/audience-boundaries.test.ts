import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, readdir } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { AppDatabase } from "@zhujun/agentloop";
import { IdentityService } from "@zhujun/agentloop-identity";
import { AgentRegistry } from "../src/platform/registry.ts";
import { executionScope, type AgentDeployment } from "../src/platform/contracts.ts";
import { platformAdminRequest } from "../src/router/admin/service/platform-admin-service.ts";
import { createRouterHttpServer, type RouterTaskApi } from "../src/router/api/router-api.ts";
import { createRuntimeServices } from "../src/router/composition/runtime-services.ts";
import { ControlPlaneStore } from "../src/router/persistence/control-plane-store.ts";
import { createWebServer } from "../web/server.mjs";

test("audience entrypoints reject user/service credential substitution before mutations", async t => {
  const db = new AppDatabase(":memory:"), accounts = new AppDatabase(":memory:");
  const registry = new AgentRegistry(db, false), store = new ControlPlaneStore(db, registry);
  await store.ready();
  const identity = new IdentityService(accounts);
  const admin = await identity.register("admin-boundary@example.test", "synthetic-boundary-password");
  const user = await identity.register("user-boundary@example.test", "synthetic-boundary-password");
  const deployment: AgentDeployment = { agentId: "synthetic", releaseId: "r1", storageDomainId: "isolated", runtimeId: "host", protocolVersion: 2,
    endpoint: "http://host.invalid", serviceTokenEnv: "TEST_HOST_TOKEN", modelKeys: ["fixture"], capabilities: [] };
  const token = "synthetic-host-service-credential";
  const services = createRuntimeServices({ deployments: [deployment], environment: { TEST_HOST_TOKEN: token }, legacyGeneral: false,
    dispatchToken: "synthetic-legacy-token", attachmentToken: "synthetic-attachment-token", registry, store });
  let submissions = 0, heartbeats = 0;
  const router: RouterTaskApi = { submit: async () => { submissions++; throw Error("unexpected submit"); }, assignment: async () => undefined,
    heartbeat: async () => { heartbeats++; } };
  const server = createRouterHttpServer(router, { identity, ...services.api,
    platformAdmin: (principal, method, path, body) => platformAdminRequest(registry, principal, [admin.principal], method, path, body) });
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); await accounts.close(); await db.close(); });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const request = (path: string, bearer: string, body?: unknown) => fetch(endpoint + path, {
    method: body === undefined ? "GET" : "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  for (const action of ["activate", "disable", "grant", "runtime-state"]) {
    const response = await request(`/v1/platform/admin/${action}`, user.token, { agentId: "synthetic", enabled: true });
    assert.equal(response.status, 403, action);
    assert.equal((await response.json()).error, "platform_admin_required");
  }
  assert.deepEqual(await registry.list("audit"), []);
  assert.deepEqual(await registry.list("active"), []);
  assert.deepEqual(await registry.list("grant"), []);
  assert.equal((await request("/v1/platform/admin", admin.token)).status, 200);
  assert.equal((await request("/v1/platform/admin", token)).status, 401);
  assert.equal((await request("/v3/tasks", token, {})).status, 401);
  const heartbeat = { status: "ready", activeRunCount: 0, queuedRunCount: 0,
    binding: { ...executionScope(deployment), runtimeId: deployment.runtimeId, protocolVersion: 2 } };
  assert.equal((await request("/v1/internal/runtimes/host/heartbeat", user.token, heartbeat)).status, 403);
  assert.equal((await request("/v1/internal/runtimes/host/heartbeat", admin.token, heartbeat)).status, 403);
  assert.equal((await request("/v1/internal/runtimes/host/heartbeat", token, { ...heartbeat, binding: { ...heartbeat.binding, agentId: "other" } })).status, 403);
  assert.equal(submissions, 0); assert.equal(heartbeats, 0);
  assert.equal((await request("/v1/internal/runtimes/host/heartbeat", token, heartbeat)).status, 204);
  assert.equal(heartbeats, 1);
});

test("canonical and legacy Web URLs serve the same owned assets without exposing server modules", async t => {
  const server = createWebServer();
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  for (const [oldPath, currentPath] of [["/app", "/user/index.html"], ["/pages/app.html", "/user/index.html"],
    ["/client/app.js", "/user/app.js"], ["/client/api/router-client.js", "/shared/api/router-client.js"],
    ["/pages/login.js", "/shared/auth/login.js"], ["/pages/downloads.css", "/shared/styles/downloads.css"],
    ["/styles/runtime-overrides.css", "/user/styles/runtime-overrides.css"],
    ["/pages/cloud-models.js", "/admin/cloud-models.js"], ["/platform-admin", "/admin/platform-admin.html"]]) {
    const old = await fetch(endpoint + oldPath), current = await fetch(endpoint + currentPath);
    assert.equal(old.status, 200, oldPath); assert.equal(current.status, 200, currentPath);
    assert.equal(await old.text(), await current.text(), oldPath);
  }
  for (const path of ["/server.mjs", "/server/admin/dev-runtime-control.mjs", "/server/shared/static-files.mjs", "/user/../../package.json"])
    assert.equal((await fetch(endpoint + path)).status, 404, path);
});

test("Web dependency graph keeps user, admin and shared ownership separate", async () => {
  const root = fileURLToPath(new URL("../web/", import.meta.url));
  for (const audience of ["user", "admin", "shared"]) {
    const directory = resolve(root, audience);
    for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".js")) continue;
      const file = resolve(entry.parentPath, entry.name), source = await readFile(file, "utf8");
      for (const match of source.matchAll(/(?:\bfrom\s*|\bimport\s*\()(["'])([^"']+)\1/g)) {
        const specifier = match[2];
        if (!specifier.startsWith(".")) continue;
        const target = resolve(dirname(file), specifier);
        for (const forbidden of audience === "shared" ? ["user", "admin", "server"] : [audience === "user" ? "admin" : "user", "server"])
          assert.ok(!target.startsWith(resolve(root, forbidden) + "/"), `${file} imports ${forbidden}: ${specifier}`);
      }
    }
  }
});
