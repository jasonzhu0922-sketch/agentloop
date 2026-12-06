import assert from "node:assert/strict";
import test from "node:test";
import { AppDatabase } from "@zhujun/agentloop";
import { AgentRegistry, installPlatformSchema } from "../src/platform/registry.ts";
import { ControlPlaneStore } from "../src/router/persistence/control-plane-store.ts";
import { platformAdminRequest } from "../src/router/admin/service/platform-admin-service.ts";
import type { AgentDeployment, AgentRelease, AgentGrant } from "../src/platform/contracts.ts";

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
  const request = (body: unknown) => platformAdminRequest(registry, principal, [principal], "POST", "/v1/platform/admin/grant", body);
  return { registry, request, db };
}

test("new authorization selects Agent-owned domain, checks Skill catalog and preserves existing data binding", async t => {
  const { registry, request } = await fixture(t);
  const snapshot = await platformAdminRequest(registry, principal, [principal], "GET", "/v1/platform/admin") as any;
  assert.deepEqual(snapshot.authorizationOptions[0].skills, loadedSkills);
  assert.equal(snapshot.authorizationOptions[0].configurationIssue, undefined);
  await request({ ...grant, catalogReleaseId: "r1" });
  assert.deepEqual(await registry.moduleAccess("tenant", "user", { agentId: "example", releaseId: "r1", storageDomainId: "private" }), { skillNames: ["first"] });
  await assert.rejects(request({ ...grant, skillNames: ["invented"] }), /unknown_agent_skill/);
  await assert.rejects(request({ ...grant, skillNames: "first" }), /invalid_skill_grant/);
  await request({ ...grant, skillNames: ["*"] });
  await registry.registerRelease({ ...release("r2"), defaultStorageDomainId: "new-private" });
  await registry.registerDeployment(deployment("host-new", "new-private", "r2")); await registry.activate("example", "r2", "fixture");
  await registry.registerRuntimeSkills({ agentId: "example", releaseId: "r2", runtimeId: "host-new", storageDomainId: "new-private", protocolVersion: 2 }, [{ name: "second", description: "Updated" }]);
  await assert.rejects(request({ ...grant, catalogReleaseId: "r1" }), /agent_skill_catalog_changed/);
  await request({ ...grant, skillNames: ["second"], catalogReleaseId: "r2" });
  assert.equal((await registry.list<AgentGrant>("grant"))[0].storageDomainId, "private", "editing capability grants cannot relocate existing data");
  await request({ ...grant, enabled: false, skillNames: [] });
  await assert.rejects(registry.authorize("tenant", "user", { agentId: "example", releaseId: "r1", storageDomainId: "private" }), /agent_not_authorized/);
  await registry.initializeGrant({ ...grant, storageDomainId: "private", skillNames: ["*"] });
  assert.equal((await registry.list<AgentGrant>("grant"))[0].enabled, false);
});

test("multiple domains require deployment default, never first-item selection", async t => {
  const { registry, request } = await fixture(t);
  await registry.registerDeployment(deployment("host-other", "other-private"));
  assert.equal((await registry.authorizationOptions("example")).configurationIssue, "agent_default_storage_required");
  await assert.rejects(request(grant), /agent_default_storage_required/);
  const next = { ...release("r2"), defaultStorageDomainId: "other-private" };
  await registry.registerRelease(next);
  await registry.registerDeployment(deployment("v2a", "private", "r2"));
  await registry.activate("example", "r2", "fixture");
  await registry.registerRuntimeSkills({ agentId: "example", releaseId: "r2", runtimeId: "v2a", storageDomainId: "private", protocolVersion: 2 }, loadedSkills);
  await assert.rejects(request(grant), /agent_default_storage_not_deployed/);
  await registry.registerDeployment(deployment("v2b", "other-private", "r2"));
  await request(grant); assert.equal((await registry.list<AgentGrant>("grant"))[0].storageDomainId, "other-private");
});

test("legacy releases and grants remain readable and revocable without fabricating a catalog", async t => {
  const { registry, request } = await fixture(t, null);
  assert.equal((await registry.authorizationOptions("example")).skills, undefined);
  await assert.rejects(request({ ...grant, skillNames: [] }), /agent_skill_catalog_unavailable/);
  // Previous API clients keep their explicit domain contract.
  await request({ ...grant, storageDomainId: "historical", skillNames: ["old-skill"] });
  await request({ ...grant, skillNames: ["old-skill"] });
  await assert.rejects(request({ ...grant, skillNames: ["*"] }), /agent_skill_catalog_unavailable/);
  await registry.disable("example", "fixture");
  await request({ ...grant, enabled: false, skillNames: [] });
  assert.equal((await registry.list<AgentGrant>("grant"))[0].storageDomainId, "historical");
});

test("catalog registration rejects duplicates and metadata that could expose Skill bodies", async t => {
  const { registry } = await fixture(t);
  for (const catalog of [[{ name: "*", description: "invalid" }], [{ name: "same", description: "one" }, { name: "same", description: "two" }], [{ name: "first", description: "one", instructions: "private body" }]]) {
    await assert.rejects(registry.registerRuntimeSkills({ agentId: "example", releaseId: "r1", runtimeId: "host", storageDomainId: "private", protocolVersion: 2 }, catalog), /invalid_skill_catalog/);
  }
  await assert.rejects(registry.registerRuntimeSkills({ agentId: "example", releaseId: "r1", runtimeId: "host", storageDomainId: "private", protocolVersion: 2 }, []), /skill-catalog_immutable/);
  await registry.registerRuntimeSkills({ agentId: "example", releaseId: "r1", runtimeId: "host", storageDomainId: "private", protocolVersion: 2 }, [...loadedSkills].reverse());
});

test("an explicitly empty catalog permits Agent access without Skills, while a directory-only Agent cannot be granted", async t => {
  const { registry, request } = await fixture(t, []);
  assert.deepEqual((await registry.authorizationOptions("example")).skills, []);
  await request({ ...grant, skillNames: [] });
  assert.deepEqual((await registry.moduleAccess("tenant", "user", { agentId: "example", releaseId: "r1", storageDomainId: "private" })).skillNames, []);
  await registry.registerAgent({ schema: "agentloop.agentManifest/v1", agentId: "unpublished", displayName: "Unpublished", description: "Synthetic", capabilities: [] });
  assert.deepEqual(await registry.authorizationOptions("unpublished"), { agentId: "unpublished", configurationIssue: "agent_not_published" });
  await assert.rejects(request({ ...grant, agentId: "unpublished", skillNames: [] }), /agent_skill_catalog_unavailable|agent_not_published/);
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
  await registry.initializeGrant({ ...grant, userId: "new-user", storageDomainId: "private", skillNames: ["*"] });
  await assert.rejects(registry.authorize("tenant", "new-user", { agentId: "example", releaseId: "r1", storageDomainId: "private" }), /agent_not_authorized/, "bootstrap cannot resurrect access revoked through checklist");
});

test("Agent management owns shared Skill policy and new-session storage; existing Run bindings and legacy restrictions survive", async t => {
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
  await registry.grant({ ...grant, userId: "legacy", storageDomainId: "private", skillNames: ["first"] }, "fixture");
  assert.deepEqual(await registry.moduleAccess("tenant", "legacy", scope), { skillNames: [] }, "global policy caps historical per-user grants");
  await registry.setUserAgents({ tenantId: "tenant", userId: "legacy", agentIds: ["example"] }, "fixture");
  assert.deepEqual(await registry.moduleAccess("tenant", "legacy", scope), { skillNames: [] }, "saving an unchanged checklist does not silently broaden legacy permissions");
  assert.equal((await registry.resolve("tenant", "legacy", "example")).storageDomainId, "private");
  await request({ agentId: "example", skillNames: ["*"], expectedRevision: 2, catalogReleaseId: "r1" });
  assert.deepEqual(await registry.moduleAccess("tenant", "legacy", scope), { skillNames: ["first"] });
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
    await store.heartbeat({ runtimeId: runtime.runtimeId, status: "ready", activeRunCount: 0, queuedRunCount: 0, observedAt: 100 });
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

test("an explicit legacy grant update keeps its original meaning after using the Agent checklist", async t => {
  const { registry, request } = await fixture(t);
  const scope = { agentId: "example", releaseId: "r1", storageDomainId: "private" };
  await registry.setUserAgents({ tenantId: "tenant", userId: "new-user", agentIds: ["example"] }, "fixture");
  assert.deepEqual(await registry.moduleAccess("tenant", "new-user", scope), { skillNames: ["*"] });
  await request({ ...grant, userId: "new-user", storageDomainId: "private", skillNames: ["first"] });
  assert.deepEqual(await registry.moduleAccess("tenant", "new-user", scope), { skillNames: ["first"] });
  await request({ ...grant, userId: "new-user", storageDomainId: "private", enabled: false });
  await assert.rejects(registry.moduleAccess("tenant", "new-user", scope), /agent_not_authorized/);
});
