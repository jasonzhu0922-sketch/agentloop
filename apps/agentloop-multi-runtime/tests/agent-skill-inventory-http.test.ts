import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, mkdir, writeFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import test from "node:test";
import { AppDatabase, runtimePersistence, removeSkillPackage, discoverSkillDirectory } from "@zhujun/agentloop";
import { bundledSkillDirectories } from "@zhujun/agentloop-skills";
import { IdentityService } from "@zhujun/agentloop-identity";
import { AgentRegistry } from "../src/platform/registry.ts";
import { generalAgentModule, type AgentModule } from "../src/platform/agent-module.ts";
import { createAgentRuntime } from "../src/platform/runtime-factory.ts";
import { ControlPlaneStore } from "../src/router/persistence/control-plane-store.ts";
import { createRuntimeServices } from "../src/router/composition/runtime-services.ts";
import { createRouterHttpServer } from "../src/router/api/router-api.ts";
import { platformAdminRequest } from "../src/router/admin/service/platform-admin-service.ts";
import { RouterSkillCatalog } from "../src/runtime-host/service/router-skill-catalog.ts";
import { model } from "./fixtures/platform-synthetic-model.ts";

const listen = async (server: ReturnType<typeof createServer>) => { server.listen(0, "127.0.0.1"); await once(server, "listening"); return `http://127.0.0.1:${(server.address() as { port: number }).port}`; };
const close = async (server: ReturnType<typeof createServer>) => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); };

test("Agent creation automatically exposes its own and actual bundled kernel Skills through authenticated Router inventory and current grants", async t => {
  const root = await mkdtemp(join(tmpdir(), "agent-inventory-http-"));
  const control = new AppDatabase(":memory:"), hostDb = new AppDatabase(":memory:"), accounts = new AppDatabase(":memory:");
  const identity = new IdentityService(accounts), admin = await identity.register("inventory-admin@example.test", "synthetic-inventory-password"), user = await identity.register("inventory-user@example.test", "synthetic-inventory-password");
  const registry = new AgentRegistry(control, false), store = new ControlPlaneStore(control, registry); await store.ready();
  const binding = { agentId: "example", releaseId: "r1", runtimeId: "example-host", storageDomainId: "private", protocolVersion: 2 as const };
  const deployment = { ...binding, endpoint: "http://fixture", serviceTokenEnv: "FIXTURE_TOKEN", modelKeys: ["fixture"], capabilities: [] };
  const release = { schema: "agentloop.agentRelease/v1" as const, agentId: binding.agentId, releaseId: "r1", module: { specifier: "synthetic", sha256: "1".repeat(64) }, kernel: "fixture", skills: "fixture", python: "none", executionConfig: "fixture", modelKeys: ["fixture"] };
  const manifest = { schema: "agentloop.agentManifest/v1" as const, agentId: "example", displayName: "Example", description: "Synthetic", capabilities: [] };
  await registry.registerAgent(manifest); await registry.registerRelease(release); await registry.registerDeployment(deployment); await registry.activate("example", "r1", "fixture");
  const token = "synthetic-host-service-token";
  const services = createRuntimeServices({ deployments: [deployment], environment: { FIXTURE_TOKEN: token }, registry, store, legacyGeneral: false, dispatchToken: "unused", attachmentToken: "unused" });
  const router = createRouterHttpServer({ submit: async () => { throw Error("unexpected submission"); }, assignment: async () => undefined }, {
    ...services.api, identity, platformAdmin: (p, m, path, body) => platformAdminRequest(registry, p, [admin.principal], m, path, body),
  });
  const routerUrl = await listen(router);
  let runtime: Awaited<ReturnType<typeof createAgentRuntime>> | undefined;
  t.after(async () => {
    await runtime?.close(); await close(router); await hostDb.close(); await control.close(); await accounts.close();
    for (const name of await readdir(join(root, "packages", "discovered")).catch(() => [])) await removeSkillPackage(join(root, "packages", "discovered", name));
    await rm(root, { recursive: true, force: true });
  });
  const request = (path: string, body?: unknown, authorization = `Bearer ${admin.token}`) => fetch(routerUrl + path, { headers: { authorization, "content-type": "application/json" }, ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }) });
  const snapshot = async () => await (await request("/v1/platform/admin")).json();
  assert.equal((await snapshot()).authorizationOptions[0].skills, undefined, "no hand-maintained release checklist");
  await mkdir(join(root, "business", "example-business"), { recursive: true });
  await writeFile(join(root, "business", "example-business", "SKILL.md"), "---\nname: example-business\ndescription: Synthetic business capability\n---\nPrivate business workflow.\n");
  const module: AgentModule = { manifest, prepare: async context => ({ ...await generalAgentModule.prepare(context), skillOptions: { skillDirectories: [join(root, "business")] } }) };
  runtime = await createAgentRuntime({ runtimeId: binding.runtimeId, state: runtimePersistence(hostDb), catalogue: hostDb, namespace: "fixture", workspaceRoot: join(root, "workspace"), archiveRoot: join(root, "archive"),
    skillOptions: { skillDirectories: bundledSkillDirectories(), packageStoreRoot: join(root, "packages") },
    runOptions: { modelFactory: () => model, modelKeys: ["fixture"], requireExplicitModel: true, promptLayout: "stable-prefix-v1" },
    maxConcurrentRuns: 1, attachmentToken: "unused", module, deployment, release, authorize: async () => {},
    moduleAccess: subject => registry.moduleAccess(subject.tenantId, subject.userId, binding), resourceImporter: () => ({ importForRun: async () => [] }),
  });
  const kernelNames = (await Promise.all(bundledSkillDirectories().map(directory => discoverSkillDirectory(directory)))).flat().map(entry => entry.inspection.name);
  assert.ok(kernelNames.length > 0);
  assert.deepEqual(runtime.skillCatalog.map(skill => skill.name).sort(), [...kernelNames, "example-business"].sort());
  const body = { runtimeId: binding.runtimeId, binding, skills: runtime.skillCatalog };
  assert.equal((await request("/v1/internal/agent-skills", body)).status, 403, "ordinary admin token cannot pretend to be Host");
  assert.equal((await request("/v1/internal/agent-skills", { ...body, binding: { ...binding, agentId: "other" } }, `Bearer ${token}`)).status, 403);
  const publisher = new RouterSkillCatalog({ routerUrl, token, binding, skills: runtime.skillCatalog });
  await publisher.synchronize(); await publisher.synchronize();
  const catalog = (await snapshot()).authorizationOptions[0].skills;
  assert.deepEqual(catalog, runtime.skillCatalog); assert.ok(!JSON.stringify(catalog).includes(root)); assert.ok(!JSON.stringify(catalog).includes("Private business workflow"));
  assert.equal((await registry.release("example", "r1") as any).skillCatalog, undefined, "no independent release declaration needed");
  const skillNames = ["example-business", kernelNames[0]];
  assert.equal((await request("/v1/platform/admin/agent-settings", { agentId: "example", skillNames, storageDomainId: "private", expectedRevision: 0, catalogReleaseId: "r1" })).status, 200);
  const grant = { tenantId: user.principal.tenantId, userId: user.principal.userId, agentIds: ["example"] };
  assert.equal((await request("/v1/platform/admin/user-agents", grant)).status, 200);
  const envelope = { schema: "agentloop.runtimeDispatch/v2" as const, binding, subject: user.principal, assignmentId: "assignment", dispatchKey: "dispatch", conversationId: "conversation", input: "Hello", allowDangerousTools: false, requestedModelKey: "fixture", resourceRefs: [] };
  const run = await runtime.host.dispatch(envelope);
  let rows = await runtimePersistence(hostDb).records.find("runs");
  for (let i = 0; i < 100 && rows.some(row => row.status === "running"); i++) { await new Promise(resolve => setTimeout(resolve, 20)); rows = await runtimePersistence(hostDb).records.find("runs"); }
  const row = rows.find(row => row.id === run.remoteRunId)!;
  assert.equal(row.status, "completed");
  assert.deepEqual((await runtime.skills.resolveForConversation(row.owner_user_id)).map(skill => skill.name).sort(), [...skillNames].sort());
  assert.equal((await request("/v1/platform/admin/agent-settings", { agentId: "example", skillNames: [kernelNames[0]], expectedRevision: 1, storageDomainId: "private", catalogReleaseId: "r1" })).status, 200);
  assert.deepEqual((await runtime.skills.resolveForConversation(row.owner_user_id)).map(skill => skill.name), [kernelNames[0]], "revocation applies on next resolution");
  assert.equal((await request("/v1/platform/admin/user-agents", { ...grant, agentIds: [] })).status, 200);
  await assert.rejects(runtime.skills.resolveForConversation(row.owner_user_id), /agent_not_authorized/);
  assert.equal((await request("/v1/internal/agent-skills", { ...body, skills: [] }, `Bearer ${token}`)).status, 409, "same release cannot drift between Hosts");
});

test("new Host explicitly supports an older Router and retries inventory synchronization when it is upgraded", async t => {
  let supported = false, calls = 0; const warnings: string[] = [];
  const server = createServer((_req, res) => { calls++; res.statusCode = supported ? 200 : 404; res.end("{}"); });
  const routerUrl = await listen(server); t.after(() => close(server));
  const publisher = new RouterSkillCatalog({ routerUrl, token: "fixture", binding: { agentId: "example", releaseId: "r1", runtimeId: "host", storageDomainId: "private", protocolVersion: 2 }, skills: [], warn: message => warnings.push(message) });
  await publisher.synchronize(); await publisher.synchronize(); assert.equal(warnings.length, 1); assert.equal(calls, 2);
  supported = true; await publisher.synchronize(); await publisher.synchronize(); assert.equal(calls, 3);
});
