import {deploymentFingerprint} from "../src/platform/release-policy.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AppDatabase, CanonicalRunStateRepository, runtimePersistence, type ModelInvocation } from "@zhujun/agentloop";
import { AgentRegistry } from "../src/platform/registry.ts";
import { ControlPlaneStore } from "../src/router/persistence/control-plane-store.ts";
import { RouterService } from "../src/router/service/router-service.ts";
import { RunSettingsService } from "../src/router/settings/run-settings-service.ts";
import { platformAdminRequest } from "../src/router/admin/service/platform-admin-service.ts";
import { createRuntimeServices } from "../src/router/composition/runtime-services.ts";
import { createRouterHttpServer } from "../src/router/api/router-api.ts";
import { loadRouterRunSettings, runtimeOptionsFromSettings } from "../src/runtime-host/service/router-run-settings.ts";
import { createAgentRuntime } from "../src/platform/runtime-factory.ts";
import { ModelCatalogService } from "../src/router/models/model-catalog-service.ts";
import { IdentityService } from "@zhujun/agentloop-identity";
import { model } from "./fixtures/platform-synthetic-model.ts";

const admin = { tenantId: "tenant", userId: "admin", email: "admin@example.test" };
test("run settings own the latest layout, persist, reject stale or retired writes and audit accepted changes", async () => {
  const root = await mkdtemp(join(tmpdir(), "platform-run-settings-")); let db = new AppDatabase(join(root, "settings.db"));
  try {
    let registry = new AgentRegistry(db); await new ControlPlaneStore(db, registry).ready();
    let settings = new RunSettingsService(db, registry);
    assert.equal((await settings.snapshot()).saved, false);
    const defaults = { assessmentMode: "advisory" as const };
    assert.deepEqual(runtimeOptionsFromSettings(await settings.snapshot(), defaults), { ...defaults, promptLayout: "history-prefix-v2" });
    await assert.rejects(platformAdminRequest(registry, { ...admin, userId: "other" }, [admin], "GET", "/v1/platform/admin/run-settings", undefined, undefined, undefined, undefined, undefined, settings), /platform_admin_required/);
    for (const body of [{ expectedRevision: 0, assessmentMode: "auto", promptLayout: "legacy" }, { expectedRevision: 0, assessmentMode: "advisory", promptLayout: "unknown" }, { expectedRevision: 0, assessmentMode: "advisory", promptLayout: "legacy", extra: true }]) await assert.rejects(settings.save(body, "admin"), /invalid_run_settings/);
    const results = await Promise.allSettled([settings.save({ expectedRevision: 0, assessmentMode: "auto_approve" }, "admin"), settings.save({ expectedRevision: 0, assessmentMode: "advisory" }, "admin")]);
    assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
    assert.equal(results.filter(result => result.status === "rejected").length, 1);
    const saved = await settings.snapshot();
    assert.deepEqual(await settings.save({ expectedRevision: saved.revision, assessmentMode: saved.assessmentMode }, "admin"), saved,
      "saving an unchanged policy must not create a restart-only revision");
    assert.deepEqual(runtimeOptionsFromSettings(saved, defaults), { assessmentMode: "auto_approve", promptLayout: "history-prefix-v2" });
    await db.close(); db = new AppDatabase(join(root, "settings.db")); registry = new AgentRegistry(db); settings = new RunSettingsService(db, registry);
    assert.deepEqual(await settings.snapshot(), saved);
    await registry.put("model-catalog-revision", "old", { configuration: { providers: { p: { runtimeContextPlacement: "user-envelope" } }, models: { m: { providerKey: "p" } } } });
    await assert.rejects(settings.save({ expectedRevision: saved.revision, assessmentMode: "advisory" }, "admin"), /placement_conflict/);
    assert.deepEqual(await settings.snapshot(), saved);
    assert.equal((await registry.list("audit")).length, 1);
  } finally { await db.close(); await rm(root, { recursive: true, force: true }); }
});

test("authenticated admin save reaches Host startup and real Runs, while old Hosts and Runs keep their settings", async () => {
  const root = await mkdtemp(join(tmpdir(), "platform-run-http-")), db = new AppDatabase(":memory:"), accounts = new AppDatabase(":memory:");
  const registry = new AgentRegistry(db), store = new ControlPlaneStore(db, registry); await store.ready();
  await store.seedRuntimes([{ id: "host", endpoint: "http://fixture", profile: "general", capabilities: [], maxConcurrentRuns: 2, activeRunCount: 0, status: "ready" }]);
  const settings = new RunSettingsService(db, registry), identity = new IdentityService(accounts);
  const owner = await identity.register("run-admin@example.test", "synthetic-long-password"), other = await identity.register("run-user@example.test", "synthetic-long-password");
  const token = "fixture-service-token";
  const services = createRuntimeServices({ deployments: [], environment: {}, legacyGeneral: true, dispatchToken: token, attachmentToken: token, store, registry, legacyRuntimeIds: ["host"], runSettings: settings });
  const server = createRouterHttpServer(new RouterService({ store, endpointFactory: services.endpoint }), { identity, ...services.api,
    platformAdmin: (principal, method, path, body) => platformAdminRequest(registry, principal, [owner.principal], method, path, body, undefined, undefined, () => store.adminOperations(), undefined, settings),
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening"); const url = `http://127.0.0.1:${(server.address() as any).port}`;
  const api = async (method: string, body?: unknown, auth = owner.token) => fetch(url + "/v1/platform/admin/run-settings", { method, headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const hostDb = new AppDatabase(join(root, "host.db")); let runtime: Awaited<ReturnType<typeof createAgentRuntime>> | undefined;
  const seen: ModelInvocation[] = [];
  const start = async () => {
    const config = await loadRouterRunSettings({ routerUrl: url, runtimeId: "host", token });
    const options = runtimeOptionsFromSettings(config, { assessmentMode: "auto_approve" });
    return createAgentRuntime({ runtimeId: "host", state: runtimePersistence(hostDb), catalogue: hostDb, namespace: "settings", workspaceRoot: join(root, "workspace"), archiveRoot: join(root, "archive"),
      skillOptions: { skillDirectories: [] }, runOptions: { ...options, modelFactory: () => ({ ...model, complete: async invocation => { seen.push(invocation); return model.complete(invocation); } }) }, maxConcurrentRuns: 2, attachmentToken: token });
  };
  try {
    assert.equal((await api("GET", undefined, other.token)).status, 403);
    assert.equal((await api("POST", { expectedRevision: 0, assessmentMode: "advisory", promptLayout: "stable-prefix-v1" }, other.token)).status, 403);
    await assert.rejects(loadRouterRunSettings({ routerUrl: url, runtimeId: "host", token: "wrong-token" }), /denied/);
    await assert.rejects(loadRouterRunSettings({ routerUrl: url, runtimeId: "unknown-host", token }), /denied/);
    runtime = await start();
    assert.equal((await api("POST", { expectedRevision: 0, assessmentMode: "advisory" })).status, 200);
    const old = await runtime.runs.executeConversation("owner", "hello");
    assert.equal(old.status, "completed");
    assert.equal((await new CanonicalRunStateRepository(hostDb).get(old.id)).assessmentMode, "auto_approve");
    assert.ok(seen.every(invocation => invocation.promptLayout === "history-prefix-v2"));
    await runtime.close(); runtime = await start(); seen.length = 0;
    const current = await runtime.runs.executeConversation("owner", "hello");
    assert.equal(current.status, "completed");
    assert.equal((await new CanonicalRunStateRepository(hostDb).get(current.id)).assessmentMode, "advisory");
    assert.equal((await new CanonicalRunStateRepository(hostDb).get(old.id)).assessmentMode, "auto_approve");
    assert.ok(seen.some(invocation => invocation.tools.some(tool => tool.name === "submit_review")));
    assert.ok(seen.every(invocation => invocation.promptLayout === "history-prefix-v2"));
    const heartbeat = await fetch(url + "/v1/internal/runtimes/host/heartbeat", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ status: "ready", activeRunCount: 0, queuedRunCount: 0, runSettings: { revision: 1, assessmentMode: "advisory", promptLayout: "history-prefix-v2" } }) });
    assert.equal(heartbeat.status, 204);
    const snapshot = await (await api("GET")).json() as any;
    assert.equal(snapshot.runtimeNodes[0].runSettings.revision, 1);
    assert.equal((await store.adminOperations(1, Date.now() + 100)).runtimeNodes[0].runSettings, undefined, "stale heartbeat cannot prove adoption");
  } finally { await runtime?.close(); await hostDb.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await db.close(); await accounts.close(); await rm(root, { recursive: true, force: true }); }
});

test("old Router fallback is explicit; auth and invalid settings never silently fall back", async () => {
  const options = { routerUrl: "http://fixture", runtimeId: "host", token: "token" };
  assert.equal(await loadRouterRunSettings({ ...options, fetchImpl: async () => new Response("", { status: 404 }) }), undefined);
  await assert.rejects(loadRouterRunSettings({ ...options, fetchImpl: async () => new Response("", { status: 403 }) }), /denied/);
  await assert.rejects(loadRouterRunSettings({ ...options, fetchImpl: async () => Response.json({ schema: "agentloop.platformRunSettings/v2", revision: 1, saved: true, assessmentMode: "advisory", promptLayout: "invalid" }) }), /invalid_run_settings/);
});


test("saved prefix policy rejects a later incompatible model and v2 Hosts require their exact deployment binding", async () => {
  const db = new AppDatabase(":memory:"), registry = new AgentRegistry(db), store = new ControlPlaneStore(db, registry); await store.ready();
  try {
    const settings = new RunSettingsService(db, registry);
    await settings.save({ expectedRevision: 0, assessmentMode: "auto_approve" }, "admin");
    const models = new ModelCatalogService(db, registry, Buffer.alloc(32, 1));
    const config = { defaultModelKey: "fixture", providers: { p: { kind: "openai-compatible", baseUrl: "https://fixture.invalid/v1", apiKeyEnv: "KEY", defaultModel: "fixture", runtimeContextPlacement: "user-envelope", promptLayout: "legacy" } }, models: { fixture: { providerKey: "p", providerModel: "fixture", contextWindowTokens: 32000, maxOutputTokens: 1024 } } };
    await assert.rejects(models.seed(config, { KEY: "synthetic-secret" }), /placement_conflict/);
    assert.equal((await registry.list("model-catalog-revision")).length, 0);
    const binding = { agentId: "report", releaseId: "r1", storageDomainId: "private", runtimeId: "report-host", protocolVersion: 2 as const };
    const deployment={ ...binding, endpoint: "http://fixture", serviceTokenEnv: "HOST_TOKEN", modelKeys: ["fixture"], capabilities: [] };
    const release={schema:"agentloop.agentRelease/v1" as const,agentId:"report",releaseId:"r1",module:{specifier:"fixture",sha256:"1".repeat(64)},kernel:"fixture",skills:"fixture",python:"none",executionConfig:"fixture",modelKeys:["fixture"]};
    await registry.registerAgent({schema:"agentloop.agentManifest/v1",agentId:"report",displayName:"Report",description:"Test",capabilities:[]});
    await registry.registerRelease(release);
    const services = createRuntimeServices({ deployments: [deployment], environment: { HOST_TOKEN: "synthetic-service-token" }, legacyGeneral: false, dispatchToken: "unused", attachmentToken: "unused", store, registry, runSettings: settings });
    const request = services.api.runSettingsConfiguration!;
    await assert.rejects(request({ runtimeId: binding.runtimeId }, "Bearer synthetic-service-token"), /binding_denied/);
    await assert.rejects(request({ runtimeId: binding.runtimeId, binding: { ...binding, agentId: "other" } }, "Bearer synthetic-service-token"), /binding_denied/);
    await assert.rejects(request({runtimeId:binding.runtimeId,binding,fingerprint:deploymentFingerprint({deployment,release:{...release,kernel:"other"}})},"Bearer synthetic-service-token"),/build_mismatch/);
    assert.deepEqual(await request({ runtimeId: binding.runtimeId, binding, fingerprint:deploymentFingerprint({deployment,release}) }, "Bearer synthetic-service-token"), await settings.snapshot());
  } finally { await db.close(); }
});

for (const mode of ["model", "auto_approve"]) for (const layout of ["history-prefix-v1", "history-prefix-v2"]) test("v1 Router settings upgrade once: " + mode + " / " + layout, async () => {
  const db = new AppDatabase(":memory:");
  try {
    const registry = new AgentRegistry(db);
    await new ControlPlaneStore(db, registry).ready();
    await registry.put("runtime-run-settings", "current", { schema: "agentloop.platformRunSettings/v1", saved: true,
      revision: 8, assessmentMode: mode, promptLayout: layout, updatedAt: 42 });
    const settings = new RunSettingsService(db, registry);
    await settings.migratePolicy();
    await settings.migratePolicy();
    const saved = await settings.snapshot();
    assert.equal(saved.schema, "agentloop.platformRunSettings/v2");
    assert.equal(saved.revision, 9);
    assert.equal(saved.assessmentMode, mode === "model" ? "advisory" : mode);
    assert.equal(saved.promptLayout, "history-prefix-v2");
  } finally { await db.close(); }
});


for (const layout of ["legacy", "stable-prefix-v1", "history-prefix-v1"]) test(`saved ${layout} migrates once while old Host heartbeat stays truthful`, async () => {
  const db = new AppDatabase(":memory:");
  try {
    const registry = new AgentRegistry(db), store = new ControlPlaneStore(db, registry); await store.ready();
    await store.seedRuntimes([{ id: "old-host", endpoint: "http://fixture", profile: "general", capabilities: [], maxConcurrentRuns: 2, activeRunCount: 0, status: "ready" }]);
    const previous = { schema: "agentloop.platformRunSettings/v2", saved: true, revision: 4,
      assessmentMode: "auto_approve", promptLayout: layout, updatedAt: 42 };
    await registry.put("runtime-run-settings", "current", previous);
    await store.heartbeat({ runtimeId: "old-host", status: "ready", activeRunCount: 1, queuedRunCount: 0,
      runSettings: { revision: 4, assessmentMode: "auto_approve", promptLayout: layout as "legacy" }, observedAt: Date.now() });
    const settings = new RunSettingsService(db, registry);
    await settings.migratePolicy(); await settings.migratePolicy();
    const current = await settings.snapshot();
    assert.equal(current.revision, 5); assert.equal(current.promptLayout, "history-prefix-v2");
    assert.equal(current.assessmentMode, "auto_approve");
    const audit = await registry.list<{ detail: { before: unknown; after: unknown } }>("audit");
    assert.equal(audit.length, 1); assert.deepEqual(audit[0]!.detail.before, previous); assert.deepEqual(audit[0]!.detail.after, current);
    const operations = await store.adminOperations();
    assert.equal(operations.runtimeNodes[0]!.runSettings!.revision, 4);
    assert.equal(operations.runtimeNodes[0]!.runSettings!.promptLayout, layout);
    await assert.rejects(settings.save({ expectedRevision: 5, assessmentMode: "auto_approve", promptLayout: layout }, "admin"), /invalid_run_settings/);
  } finally { await db.close(); }
});
