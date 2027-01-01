import assert from "node:assert/strict";
import test from "node:test";
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AppDatabase } from "@zhujun/agentloop";
import { IdentityService } from "@zhujun/agentloop-identity";
import { AgentRegistry } from "../src/platform/registry.ts";
import { executionScope, type AgentDeployment } from "../src/platform/contracts.ts";
import { ControlPlaneStore } from "../src/router/persistence/control-plane-store.ts";
import { createRouterHttpServer } from "../src/router/api/router-api.ts";
import { RouterService } from "../src/router/service/router-service.ts";
import { HttpRuntimeControl } from "../src/router/runtime-control/http-runtime-control.ts";
import { controlBinding } from "../src/shared/runtime-binding.ts";

async function startWorker(child: ChildProcess, message: any): Promise<any> {
  const ready = new Promise((resolve, reject) => { child.once("message", (result: any) => result.type === "ready" ? resolve(result) : reject(Error(result.error))); child.once("error", reject); });
  child.send(message); return ready;
}

test("separate Host processes run three modules through one authenticated Router; SSE reconnects and controls stay pinned", { timeout: 30000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "platform-process-")); const db = new AppDatabase(":memory:"), accounts = new AppDatabase(":memory:");
  const registry = new AgentRegistry(db, false), store = new ControlPlaneStore(db, registry); await store.ready();
  const identity = new IdentityService(accounts); const session = await identity.register("process-fixture@example.test", "synthetic-password-1234");
  const token = "synthetic-service-transport"; const deployments = new Map<string, AgentDeployment>(); const children: ChildProcess[] = [];
  const router = new RouterService({ store, registry, endpointFactory: (endpoint, assignment) => new HttpRuntimeControl(endpoint, `Bearer ${token}`, assignment?.binding ? controlBinding({ schema: "agentloop.runtimeDispatch/v2", binding: assignment.binding, assignmentId: assignment.controlAssignmentId ?? assignment.id, dispatchKey: assignment.controlDispatchKey ?? assignment.dispatchKey, conversationId: assignment.conversationId, subject: { tenantId: assignment.tenantId, userId: assignment.ownerUserId } }) : undefined) });
  const server = createRouterHttpServer(router, { identity,
    authorizeRuntimeDispatch: async (envelope, authorization) => { assert.equal(authorization, `Bearer ${token}`); await store.authorizeDispatch(envelope); },
    moduleAccess: async (request: any, authorization) => { assert.equal(authorization, `Bearer ${token}`); const d = deployments.get(request.runtimeId)!; return registry.moduleAccess(request.subject.tenantId, request.subject.userId, d); },
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening"); const endpoint = `http://127.0.0.1:${(server.address() as any).port}`;
  const request = async (path: string, body?: unknown) => { const response = await fetch(endpoint + path, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${session.token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }); assert.equal(response.status, body ? 202 : 200, JSON.stringify(await response.clone().json())); return response.json(); };
  try {
    const pids = new Set();
    for (const [agentId, runtimeId] of [["first", "first-a"], ["second", "second-a"], ["third", "third-a"]]) {
      const dir = join(root, runtimeId); await mkdir(dir);
      const deployment: AgentDeployment = { agentId, runtimeId, releaseId: "r1", storageDomainId: agentId, protocolVersion: 2, endpoint: "http://unbound", serviceTokenEnv: "FIXTURE_TOKEN", modelKeys: ["fixture"], capabilities: [] };
      const release = { schema: "agentloop.agentRelease/v1" as const, agentId, releaseId: "r1", module: { specifier: "synthetic", sha256: "1".repeat(64) }, kernel: "fixture", skills: "none", python: "none", executionConfig: "fixture", modelKeys: ["fixture"] };
      const child = fork(fileURLToPath(new URL("./fixtures/platform-host-worker.ts", import.meta.url)), [], { stdio: ["ignore", "ignore", "pipe", "ipc"] }); children.push(child);
      const ready = await startWorker(child, { type: "start", root: dir, deployment, release, routerUrl: endpoint, token }); pids.add(ready.pid);
      const registered = { ...deployment, endpoint: ready.endpoint }; deployments.set(runtimeId, registered);
      await registry.registerAgent({ schema: "agentloop.agentManifest/v1", agentId, displayName: agentId, description: "Synthetic process test", capabilities: [] }); await registry.registerRelease(release); await registry.registerDeployment(registered); await registry.activate(agentId, "r1", "fixture");
      await registry.setUserAgents({ tenantId: session.principal.tenantId, userId: session.principal.userId, agentIds: (await registry.enabledAgentIds(session.principal.tenantId, session.principal.userId)).concat(agentId) }, "fixture");
      await store.seedRuntimes([{ id: runtimeId, endpoint: ready.endpoint, profile: "general", capabilities: [], maxConcurrentRuns: 2, activeRunCount: 0, status: "ready" }]);
      await store.heartbeat({ generation:1,sequence:1,instances:[{binding:registered,status:"ready",activeRunCount:0,capabilities:registered.capabilities}],runtimeId, activeRunCount: 0, queuedRunCount: 0, status: "ready", observedAt: Date.now() });
    }
    assert.equal(pids.size, 3); assert.equal((await request("/v1/agents")).agents.length, 3);
    const assignments = await Promise.all(["first", "second", "third"].map(agentId => request("/v3/tasks", { schema: "agentloop.task/v3", agentId, conversationId: agentId, clientMessageId: "m", input: "Hello", requestedModelKey: "fixture", executionTarget: { kind: "cloud_pool" }, dataPolicy: { mode: "cloud" } }).then(body => body.assignment)));
    for (const assignment of assignments) {
      let projection;
      for (let i = 0; i < 100; i++) { projection = await request(`/v1/assignments/${assignment.id}`); if (projection.run?.status !== "running") break; await new Promise(resolve => setTimeout(resolve, 20)); }
      assert.equal(projection.run.status, "completed"); assert.equal(projection.assignment.runtimeId, assignment.runtimeId);
      const events = await request(`/v1/assignments/${assignment.id}/events`); assert.ok(events.events.some((e: any) => e.type === "run.completed"));
      const afterSeq = events.events.at(-1).seq;
      const reconnect = await fetch(`${endpoint}/v1/assignments/${assignment.id}/events/stream?afterSeq=${afterSeq}`, { headers: { authorization: `Bearer ${session.token}` }, signal: AbortSignal.timeout(5000) });
      assert.equal(reconnect.status, 200); const stream = await reconnect.text(); assert.match(stream, /event: run.snapshot/); assert.match(stream, /"status":"completed"/);
      const history = await request(`/v1/conversations/${assignment.conversationId}`); assert.equal(history.turns[0].assignment.id, assignment.id);
    }
  } finally {
    for (const child of children) { if (child.exitCode !== null) continue; child.send({ type: "stop" }); const done = once(child, "exit"); await Promise.race([done, new Promise(resolve => setTimeout(resolve, 3000))]); if (child.exitCode === null) child.kill(); }
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }); await db.close(); await accounts.close(); await rm(root, { recursive: true, force: true });
  }
});
