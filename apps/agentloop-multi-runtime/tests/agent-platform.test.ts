import assert from "node:assert/strict";
import test from "node:test";
import { AppDatabase } from "@zhujun/agentloop";
import { AgentRegistry } from "../src/platform/registry.ts";
import { canonicalJson, type AgentDeployment, type AgentRelease } from "../src/platform/contracts.ts";
import { ControlPlaneStore } from "../src/router/persistence/control-plane-store.ts";
import { RouterService } from "../src/router/service/router-service.ts";
import { RuntimeDispatchOutcomeUnknownError } from "../src/router/ports/control-plane-contracts.ts";

const manifest = (agentId: string) => ({ schema: "agentloop.agentManifest/v1" as const, agentId, displayName: agentId, description: "synthetic fixture", capabilities: ["document"] });
export const release = (agentId: string, releaseId = "r1"): AgentRelease => ({ schema: "agentloop.agentRelease/v1", agentId, releaseId, module: { specifier: "synthetic-fixture", sha256: "1".repeat(64) }, kernel: "sha256:kernel-fixture", skills: "sha256:skills-fixture", python: "none", executionConfig: "sha256:config-fixture", modelKeys: ["fixture"] });
export const deployment = (agentId: string, runtimeId: string, releaseId = "r1"): AgentDeployment => ({ agentId, releaseId, runtimeId, storageDomainId: "domain", protocolVersion: 2, endpoint: `http://${runtimeId}`, serviceTokenEnv: "FIXTURE_HOST_TOKEN", modelKeys: ["fixture"], capabilities: ["document"] });
export async function fixture() {
  const db = new AppDatabase(":memory:");
  const registry = new AgentRegistry(db, false);
  const store = new ControlPlaneStore(db, registry); await store.ready();
  for (const agent of ["report", "hr", "third"]) {
    await registry.registerAgent(manifest(agent)); await registry.registerRelease(release(agent));
    await registry.activate(agent, "r1", "test-admin");

  }
  for (const d of [deployment("report", "report-a"), deployment("report", "report-b"), deployment("hr", "hr-a"), deployment("third", "third-a")]) {
    await registry.registerDeployment(d);
    await store.seedRuntimes([{ id: d.runtimeId, endpoint: d.endpoint, profile: "general", capabilities: d.capabilities, activeRunCount: 0, status: "ready", maxConcurrentRuns: 1 }], 100);
    await store.heartbeat({ generation:1,sequence:1,instances:[{binding:d,status:"ready",activeRunCount:0,capabilities:d.capabilities}],runtimeId: d.runtimeId, activeRunCount: 0, queuedRunCount: 0, status: "ready", observedAt: 100 });
  }
  await registry.setUserAgents({ tenantId: "tenant", userId: "user", agentIds: ["report", "hr", "third"] }, "test-admin");
  const task = (conversationId: string, agentId = "report") => ({ tenantId: "tenant", ownerUserId: "user", agentId, conversationId, clientMessageId: "message", input: "synthetic", requestedModelKey: "fixture", allowDangerousTools: false });
  return { db, store, registry, task };
}

test("platform JSON survives nested persistence and immutable Release rejects drift", async () => {
  assert.deepEqual(JSON.parse(canonicalJson({ z: [null, { b: 2, a: "text" }], a: true })), { a: true, z: [null, { a: "text", b: 2 }] });
  const f = await fixture();
  try {
    await assert.rejects(f.registry.registerRelease({ ...release("report"), python: "drift" }), /release_immutable/);
    assert.equal((await f.registry.agents("tenant", "other")).length, 0);
    await f.registry.disable("report", "test-admin");
    assert.equal((await f.registry.agents("tenant", "user")).some(a => a.agentId === "report"), false);
  } finally { await f.db.close(); }
});

test("admin operations reports live admission health and unknown stale capacity without treating SQL ready as liveness", async () => {
  const f = await fixture();
  try {
    const current = await f.store.adminOperations(1000, 101);
    assert.equal(current.runtimeNodes.length, 4);
    assert.equal(current.runtimeNodes[0].status, "ready");
    assert.equal(current.runtimeNodes[0].activeRunCount, 0);
    await f.registry.setRuntimeState("report-a", "draining", "test-admin");
    const drain = (await f.store.adminOperations(1000, 101)).runtimeNodes.find(n => n.id === "report-a")!;
    assert.equal(drain.status, "draining"); assert.equal(drain.heartbeatStatus, "ready");
    const stale = (await f.store.adminOperations(1000, 1101)).runtimeNodes;
    assert.ok(stale.every(n => n.status === "offline" && n.activeRunCount === null && n.queuedRunCount === null));
    assert.ok(stale.every(n => n.lastHeartbeatAt === 100));
  } finally { await f.db.close(); }
});

test("Agent/Release/domain/model capacity selection and durable endpoint survive deployment changes", async () => {
  const f = await fixture();
  const input = { heartbeatTtlMs: 1000, reservationTtlMs: 100, now: 101 };
  try {
    const a = await f.store.reserve(f.task("a"), input);
    const b = await f.store.reserve(f.task("b"), input);
    assert.equal(a.binding?.agentId, "report"); assert.notEqual(a.runtimeId, b.runtimeId);
    const hr = await f.store.reserve(f.task("c", "hr"), input); assert.equal(hr.runtimeId, "hr-a");
    const third = await f.store.reserve(f.task("d", "third"), input); assert.equal(third.runtimeId, "third-a");
    await assert.rejects(f.store.reserve({ ...f.task("a"), agentId: "hr" }, input), /idempotency_conflict/);
    for (const patch of [{ input: "changed" }, { requestedModelKey: "other" }, { resourceRefs: [{ attachmentId: "fake" }] }, { allowDangerousTools: true }, { requestedProfile: "artifact" }] as any[]) {
      await assert.rejects(f.store.reserve({ ...f.task("a"), ...patch }, input), /idempotency_conflict/);
    }
    await f.store.seedRuntimes([{ id: a.runtimeId, endpoint: "http://changed", profile: "general", capabilities: [], activeRunCount: 0, status: "ready", maxConcurrentRuns: 1 }]);
    assert.equal((await f.store.assignment(a.id))?.runtimeEndpoint, a.runtimeEndpoint);
    const retry = await f.store.reserve(f.task("a"), { ...input, now: 999 });
    assert.equal(retry.id, a.id); assert.equal(retry.dispatchKey, a.dispatchKey); assert.equal(retry.runtimeId, a.runtimeId);
  } finally { await f.db.close(); }
});

test("session follows the current implementation without rewriting history; permission revocation blocks existing bindings", async () => {
  const f = await fixture(); const input = { heartbeatTtlMs: 1000, reservationTtlMs: 1000, now: 101 };
  try {
    const a = await f.store.reserve(f.task("session"), input); await f.store.markAccepted(a.id, "run", 102);
    await f.store.observeRun(a.id, { remoteRunId: "run", status: "completed" }, 103);
    const d = deployment("report",a.runtimeId,"r2");
    await f.registry.installCurrent([{deployment:d,release:release("report","r2")}]);
    await f.store.heartbeat({generation:2,sequence:1,instances:[{binding:d,status:"ready",activeRunCount:0,capabilities:d.capabilities}],runtimeId:d.runtimeId,activeRunCount:0,queuedRunCount:0,status:"ready",observedAt:104});
    assert.equal((await f.store.authorizeAssignment(a.id,"tenant","user"))?.binding?.releaseId,"r1");
    assert.equal((await f.store.reserve(f.task("session"),input)).id,a.id);
    const next = await f.store.reserve({ ...f.task("session"), clientMessageId: "next" }, input);
    assert.equal(next.binding?.releaseId, "r2");
    assert.equal(next.runtimeId,a.runtimeId);
    await assert.rejects(f.registry.installCurrent([]),/runtime_has_unsettled_assignments/);
    await assert.rejects(f.store.reserve({ ...f.task("new"), requestedModelKey: "bad" }, input), /model_not_authorized/);
    await assert.rejects(f.store.reserve({ ...f.task("session", "hr"), clientMessageId: "attack" }, input), /conversation_agent_conflict/);
    await f.registry.setUserAgents({ tenantId: "tenant", userId: "user", agentIds: ["hr", "third"] }, "test-admin");
    await assert.rejects(f.store.authorizeAssignment(a.id, "tenant", "user"), /agent_not_authorized/);
    assert.equal(await f.store.authorizeAssignment(a.id, "tenant", "other"), undefined);
  } finally { await f.db.close(); }
});

test("unknown dispatch is retried with original instance and key after lease expiry", async () => {
  const f = await fixture(); let time = 101; const envelopes: any[] = [];
  const router = new RouterService({ store: f.store, now: () => time, reservationTtlMs: 10, endpointFactory: endpoint => ({ dispatch: async envelope => {
    envelopes.push({ endpoint, envelope }); if (envelopes.length === 1) throw new RuntimeDispatchOutcomeUnknownError("lost"); return { remoteRunId: "one-run" };
  } }) });
  try {
    await assert.rejects(router.submit(f.task("lost")), /lost/); time = 200;
    const result = await router.submit(f.task("lost"));
    assert.equal(result.remoteRunId, "one-run"); assert.deepEqual(envelopes[0], envelopes[1]);
  } finally { await f.db.close(); }
});

test("startup updates the implementation but preserves disabled state and admins cannot switch historical packages", async () => {
  const f = await fixture();
  const { platformAdminRequest } = await import("../src/router/admin/service/platform-admin-service.ts");
  const { registerPlatformConfig } = await import("../src/platform/deployment-config.ts");
  const principal = { tenantId: "tenant", userId: "user", email: "fixture@example.test" };
  const admins = [{ tenantId: "tenant", userId: "user" }];
  const config = {
    schema: "agentloop.platformConfig/v3" as const, legacyGeneral: false,
    agents: [], releases: [release("report", "r2")], initialActive: [],
    runtimes: [{ ...deployment("report", "report-new", "r2"), maxConcurrentRuns: 1 }],
    deployments: [deployment("report","report-new","r2")].map(({endpoint,serviceTokenEnv,...binding})=>binding),
    currentReleases: [{ agentId: "report", releaseId: "r2" }],
  };
  try {
    await f.registry.disable("report", "test-admin");
    await registerPlatformConfig(f.registry, config);
    assert.deepEqual(await f.registry.get("active", "report"), { agentId: "report", releaseId: "r2", enabled: false });
    await assert.rejects(platformAdminRequest(f.registry, principal, admins, "POST", "/v1/platform/admin/activate",
      { agentId: "report", releaseId: "r2" }, async () => true), /unexpected_admin_field/);
    assert.equal((await f.registry.release("report", "r1")).releaseId, "r1");
    await assert.rejects(registerPlatformConfig(f.registry, { ...config, currentReleases: [...config.currentReleases, ...config.currentReleases] }), /invalid_current_releases/);
  } finally { await f.db.close(); }
});

test("administrator grant and drain operations are authorized, audited, and survive bootstrap", async () => {
  const f = await fixture();
  const { platformAdminRequest } = await import("../src/router/admin/service/platform-admin-service.ts");
  const principal = { tenantId: "tenant", userId: "user", email: "fixture@example.test" };
  try {
    await assert.rejects(platformAdminRequest(f.registry, principal, [], "POST", "/v1/platform/admin/disable", { agentId: "report" }), /platform_admin_required/);
    const admins = [{ tenantId: "tenant", userId: "user" }];
    await assert.rejects(platformAdminRequest(f.registry, principal, admins, "POST", "/v1/platform/admin/activate", { agentId: "report" }, async () => false), /release_has_no_ready_deployment/);
    await platformAdminRequest(f.registry, principal, admins, "POST", "/v1/platform/admin/runtime-state", { runtimeId: "report-a", status: "draining" });
    const assignment = await f.store.reserve(f.task("drain"), { heartbeatTtlMs: 1000, reservationTtlMs: 1000, now: 101 });
    assert.equal(assignment.runtimeId, "report-b");
    await platformAdminRequest(f.registry, principal, admins, "POST", "/v1/platform/admin/user-agents", { tenantId: "tenant", userId: "user", agentIds: ["hr", "third"] });
    await assert.rejects(f.registry.resolve("tenant", "user", "report"), /agent_not_authorized/);
    assert.ok((await f.registry.list("audit")).length >= 3);
  } finally { await f.db.close(); }
});
