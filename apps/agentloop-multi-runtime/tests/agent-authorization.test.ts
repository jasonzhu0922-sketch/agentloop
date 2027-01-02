import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPlatformConfig, registerPlatformConfig } from "../src/platform/deployment-config.ts";
import { migrateRouterState } from "../src/router/persistence/state-migrations.ts";
import { AppDatabase } from "@zhujun/agentloop";
import { AgentRegistry, installPlatformSchema } from "../src/platform/registry.ts";
import { ControlPlaneStore } from "../src/router/persistence/control-plane-store.ts";
import { platformAdminRequest } from "../src/router/admin/service/platform-admin-service.ts";
import type { AgentDeployment, AgentRelease } from "../src/platform/contracts.ts";

const release = (releaseId = "r1"): AgentRelease => ({ schema: "agentloop.agentRelease/v1", agentId: "example", releaseId,
  module: { specifier: "synthetic", sha256: "1".repeat(64) }, kernel: "fixture", skills: "fixture", python: "none", executionConfig: "fixture", modelKeys: ["fixture"],
});
const loadedSkills = [{ name: "first", displayName: "第一项能力", description: "Synthetic one" }, { name: "second", description: "Synthetic two" }];
const deployment = (runtimeId: string, storageDomainId = "private", releaseId = "r1"): AgentDeployment => ({ agentId: "example", releaseId, runtimeId, storageDomainId,
  protocolVersion: 2, endpoint: `http://${runtimeId}`, serviceTokenEnv: "FIXTURE_TOKEN", modelKeys: ["fixture"], capabilities: [] });
const principal = { tenantId: "tenant", userId: "admin", email: "synthetic@example.test" };
const grant = { tenantId: "tenant", userId: "user", agentId: "example", enabled: true, skillNames: ["first"] };
async function fixture(t: test.TestContext, reportedSkills: unknown = loadedSkills) {
  const db = new AppDatabase(":memory:"); t.after(() => db.close()); await installPlatformSchema(db);
  const registry = new AgentRegistry(db, false);
  await registry.registerAgent({ schema: "agentloop.agentManifest/v1", agentId: "example", displayName: "Example", description: "Synthetic", capabilities: [] });
  await registry.registerRelease(release()); await registry.activate("example", "r1", "fixture");
  await registry.registerDeployment(deployment("host"));
  if (reportedSkills !== null) await registry.registerRuntimeSkills({ agentId: "example", releaseId: "r1", runtimeId: "host", storageDomainId: "private", protocolVersion: 2 }, reportedSkills);
  return { registry, db };
}

test("only unified Agent access and shared policy control authorization", async t => {
  const { registry } = await fixture(t);
  const scope = { agentId: "example", releaseId: "r1", storageDomainId: "private" };
  await assert.rejects(registry.authorize("tenant", "user", scope), /agent_not_authorized/);
  await registry.setUserAgents({ tenantId: "tenant", userId: "user", agentIds: ["example"] }, "fixture");
  await registry.saveAgentSettings({ agentId: "example", skillNames: ["first"], expectedRevision: 0 }, "fixture");
  assert.deepEqual(await registry.moduleAccess("tenant", "user", scope), { skillNames: ["first"] });
  await assert.rejects(platformAdminRequest(registry, principal, [principal], "POST", "/v1/platform/admin/grant", grant), /unknown_admin_action/);
  const snapshot = await platformAdminRequest(registry, principal, [principal], "GET", "/v1/platform/admin") as object;
  assert.equal(Object.hasOwn(snapshot, "grants"), false);
  await registry.setUserAgents({ tenantId: "tenant", userId: "user", agentIds: [] }, "fixture");
  await assert.rejects(registry.moduleAccess("tenant", "user", scope), /agent_not_authorized/);
});

test("platform config v2 rejects old grants instead of reviving access on restart", async t => {
  const { registry } = await fixture(t), root = await mkdtemp(join(tmpdir(), "agent-access-config-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = { schema: "agentloop.platformConfig/v3" as const, legacyGeneral: false, agents: [], releases: [], runtimes:[], deployments: [], initialActive: [] };
  const path = join(root, "platform.json");
  await writeFile(path, JSON.stringify(config)); assert.equal((await readPlatformConfig(path)).schema, config.schema);
  await writeFile(path, JSON.stringify({ ...config, schema: "agentloop.platformConfig/v1" }));
  await assert.rejects(readPlatformConfig(path), /invalid_platform_config/);
  await assert.rejects(registerPlatformConfig(registry, { ...config, schema: "agentloop.platformConfig/v1" } as never), /invalid_platform_config/);
  await writeFile(path, JSON.stringify({ ...config, grants: [] }));
  await assert.rejects(readPlatformConfig(path), /legacy_agent_grants_removed/);
  await assert.rejects(registerPlatformConfig(registry, { ...config, grants: [grant] } as never), /legacy_agent_grants_removed/);
});

test("multiple deployment domains require an Agent default for new sessions", async t => {
  const { registry } = await fixture(t);
  await registry.registerDeployment(deployment("other-host", "other-private"));
  await registry.setUserAgents({ tenantId: "tenant", userId: "user", agentIds: ["example"] }, "fixture");
  await assert.rejects(registry.resolve("tenant", "user", "example"), /agent_default_storage_required/);
  await registry.saveAgentSettings({ agentId: "example", skillNames: [], storageDomainId: "other-private", expectedRevision: 0 }, "fixture");
  assert.equal((await registry.resolve("tenant", "user", "example")).storageDomainId, "other-private");
});

test("Router migration upgrades access once, preserves revocations and removes granular grants", async t => {
  const { registry, db } = await fixture(t);
  const key = (user: string) => createHash("sha256").update(JSON.stringify(["tenant", user, "example"])).digest("hex");
  await registry.put("grant", key("old"), { ...grant, userId: "old", storageDomainId: "old-domain" });
  await registry.put("grant", key("disabled"), { ...grant, userId: "disabled", enabled: false });
  await registry.setUserAgents({ tenantId: "tenant", userId: "user", agentIds: ["example"] }, "fixture");
  await registry.setUserAgents({ tenantId: "tenant", userId: "user", agentIds: [] }, "fixture");
  await registry.put("grant", key("user"), grant);
  await migrateRouterState(db); await migrateRouterState(db);
  assert.deepEqual(await registry.list("grant"), []);
  assert.deepEqual(await registry.moduleAccess("tenant", "old", { agentId: "example", releaseId: "r1", storageDomainId: "private" }), { skillNames: ["*"] });
  assert.equal((await registry.resolve("tenant", "old", "example")).storageDomainId, "private");
  for (const user of ["user", "disabled"]) await assert.rejects(registry.resolve("tenant", user, "example"), /agent_not_authorized/);
  const migrated = (await registry.userAgentAccess()).find(item => item.userId === "old")!;
  assert.deepEqual(Object.keys(migrated).sort(), ["agentId", "enabled", "tenantId", "userId"]);
  // A stale record injected after the completed upgrade is not a runtime fallback.
  await registry.put("grant", key("ghost"), { ...grant, userId: "ghost" });
  await assert.rejects(registry.resolve("tenant", "ghost", "example"), /agent_not_authorized/);
});

test("catalog registration rejects duplicates and metadata that could expose Skill bodies", async t => {
  const { registry } = await fixture(t);
  for (const catalog of [[{ name: "*", description: "invalid" }], [{ name: "same", description: "one" }, { name: "same", description: "two" }], [{ name: "first", description: "one", instructions: "private body" }]]) {
    await assert.rejects(registry.registerRuntimeSkills({ agentId: "example", releaseId: "r1", runtimeId: "host", storageDomainId: "private", protocolVersion: 2 }, catalog), /invalid_skill_catalog/);
  }
  await assert.rejects(registry.registerRuntimeSkills({ agentId: "example", releaseId: "r1", runtimeId: "host", storageDomainId: "private", protocolVersion: 2 }, []), /skill-catalog_immutable/);
  await registry.registerRuntimeSkills({ agentId: "example", releaseId: "r1", runtimeId: "host", storageDomainId: "private", protocolVersion: 2 }, [...loadedSkills].reverse());
});

test("user checklist can pre-authorize unpublished Agents without any Skill or storage configuration", async t => {
  const { registry } = await fixture(t, null);
  await registry.registerAgent({ schema: "agentloop.agentManifest/v1", agentId: "pending", displayName: "Pending", description: "Synthetic", capabilities: [] });
  const request = (body: unknown) => platformAdminRequest(registry, principal, [principal], "POST", "/v1/platform/admin/user-agents", body);
  await request({ tenantId: "tenant", userId: "new-user", agentIds: ["example", "pending"], expectedAgentIds: [] });
  const snapshot = await platformAdminRequest(registry, principal, [principal], "GET", "/v1/platform/admin") as any;
  assert.equal(snapshot.userAgentAccess.filter((access: any) => access.userId === "new-user" && access.enabled).length, 2);
  assert.deepEqual(await registry.moduleAccess("tenant", "new-user", { agentId: "example", releaseId: "r1", storageDomainId: "private" }), { skillNames: ["*"] });
  await assert.rejects(registry.resolve("tenant", "new-user", "pending"), /unknown_agent/);
  await assert.rejects(request({ tenantId: "tenant", userId: "new-user", agentIds: [], expectedAgentIds: [] }), /user_agents_revision_conflict/);
  await assert.rejects(request({ tenantId: "tenant", userId: "new-user", agentIds: ["example", "invented"] }), /invalid_agent_selection/);
  await assert.rejects(request({ tenantId: "tenant", userId: "new-user", agentIds: ["example", "example"] }), /invalid_agent_selection/);
  assert.equal((await registry.userAgentAccess()).filter(access => access.userId === "new-user" && access.enabled).length, 2);
  await request({ tenantId: "tenant", userId: "new-user", agentIds: [], expectedAgentIds: ["pending", "example"] });
  assert.deepEqual(await registry.list("grant"), []);
  await assert.rejects(registry.authorize("tenant", "new-user", { agentId: "example", releaseId: "r1", storageDomainId: "private" }), /agent_not_authorized/, "bootstrap cannot resurrect access revoked through checklist");
});

test("Agent management owns shared Skill policy and new-session storage; existing Run bindings stay independent of shared policy", async t => {
  const { registry } = await fixture(t);
  const scope = { agentId: "example", releaseId: "r1", storageDomainId: "private" };
  for (const userId of ["one", "two"]) await registry.setUserAgents({ tenantId: "tenant", userId, agentIds: ["example"] }, "fixture");
  const request = (body: unknown) => platformAdminRequest(registry, principal, [principal], "POST", "/v1/platform/admin/agent-settings", body);
  await request({ agentId: "example", skillNames: ["first"], storageDomainId: "private", expectedRevision: 0, catalogReleaseId: "r1" });
  for (const userId of ["one", "two"]) assert.deepEqual(await registry.moduleAccess("tenant", userId, scope), { skillNames: ["first"] });
  await assert.rejects(request({ agentId: "example", skillNames: ["invented"], expectedRevision: 1 }), /unknown_agent_skill/);
  await assert.rejects(request({ agentId: "example", skillNames: ["first"], storageDomainId: "not-deployed", expectedRevision: 1 }), /agent_storage_not_deployed/);
  await assert.rejects(request({ agentId: "example", skillNames: ["second"], expectedRevision: 0 }), /agent_settings_revision_conflict/);
  await registry.registerDeployment(deployment("alternate-host", "alternate"));
  await request({ agentId: "example", skillNames: ["second"], storageDomainId: "alternate", expectedRevision: 1, catalogReleaseId: "r1" });
  assert.equal((await registry.resolve("tenant", "one", "example")).storageDomainId, "alternate");
  for (const userId of ["one", "two"]) assert.deepEqual(await registry.moduleAccess("tenant", userId, scope), { skillNames: ["second"] }, "old Run scope remains authorized, Skill policy updates live");
});

test("user checklist and Agent configuration endpoints require platform administration and reject mixed settings", async t => {
  const { registry } = await fixture(t);
  await assert.rejects(platformAdminRequest(registry, principal, [], "POST", "/v1/platform/admin/user-agents", { tenantId: "tenant", userId: "user", agentIds: ["example"] }), /platform_admin_required/);
  await assert.rejects(platformAdminRequest(registry, principal, [], "POST", "/v1/platform/admin/agent-settings", { agentId: "example", skillNames: [], expectedRevision: 0 }), /platform_admin_required/);
  await assert.rejects(platformAdminRequest(registry, principal, [principal], "POST", "/v1/platform/admin/user-agents", { tenantId: "tenant", userId: "user", agentIds: ["example"], skillNames: ["*"] }), /unexpected_admin_field/);
});

test("actual task admission follows Agent storage configuration for new sessions and preserves the old session binding", async t => {
  const { registry, db } = await fixture(t);
  const store = new ControlPlaneStore(db, registry); await store.ready();
  await registry.registerDeployment(deployment("alternate-host", "alternate"));
  for (const runtime of [deployment("host"), deployment("alternate-host", "alternate")]) {
    await store.seedRuntimes([{ id: runtime.runtimeId, endpoint: runtime.endpoint, profile: "general", capabilities: [], activeRunCount: 0, status: "ready", maxConcurrentRuns: 4 }], 100);
    await store.heartbeat({ generation:1,sequence:1,instances:[{binding:runtime,status:"ready",activeRunCount:0,capabilities:runtime.capabilities}],runtimeId: runtime.runtimeId, status: "ready", activeRunCount: 0, queuedRunCount: 0, observedAt: 100 });
  }
  await registry.setUserAgents({ tenantId: "tenant", userId: "new-user", agentIds: ["example"] }, "fixture");
  await registry.saveAgentSettings({ agentId: "example", storageDomainId: "private", skillNames: ["*"], expectedRevision: 0 }, "fixture");
  const task = (conversationId: string, clientMessageId = "message") => ({ tenantId: "tenant", ownerUserId: "new-user", agentId: "example", conversationId, clientMessageId, input: "Synthetic", requestedModelKey: "fixture", allowDangerousTools: false });
  const options = { now: 101, heartbeatTtlMs: 1000, reservationTtlMs: 1000 };
  const first = await store.reserve(task("old-session"), options);
  await store.markAccepted(first.id, "run", 102); await store.observeRun(first.id, { remoteRunId: "run", status: "completed" }, 103);
  await registry.saveAgentSettings({ agentId: "example", storageDomainId: "alternate", skillNames: ["*"], expectedRevision: 1 }, "fixture");
  const next = await store.reserve(task("new-session"), options), continuation = await store.reserve(task("old-session", "next"), options);
  assert.equal(first.runtimeId, "host"); assert.equal(next.runtimeId, "alternate-host"); assert.equal(continuation.runtimeId, "host");
  assert.equal(next.binding?.storageDomainId, "alternate"); assert.equal(continuation.binding?.storageDomainId, "private");
  await registry.setUserAgents({ tenantId: "tenant", userId: "new-user", agentIds: [] }, "fixture");
  await assert.rejects(store.authorizeAssignment(first.id, "tenant", "new-user"), /agent_not_authorized/);
  await assert.rejects(store.reserve(task("old-session", "revoked"), options), /agent_not_authorized/);
});
