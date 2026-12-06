import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { AppDatabase, runtimePersistence } from "@zhujun/agentloop";
import { createRouterHttpServer } from "../src/router/api/router-api.ts";
import { ControlPlaneStore } from "../src/router/persistence/control-plane-store.ts";
import { RouterService } from "../src/router/service/router-service.ts";
import { IdentityService } from "@zhujun/agentloop-identity";
import { createRuntimeHostHttpServer } from "../src/runtime-host/api/runtime-host-api.ts";
import { RuntimeHostService } from "../src/runtime-host/service/runtime-host-service.ts";
import { HostDispatchStore } from "../src/runtime-host/persistence/host-dispatch-store.ts";
import type { RuntimeHostRunPort } from "../src/runtime-host/ports/runtime-run-port.ts";
import { HttpRuntimeControl } from "../src/router/runtime-control/http-runtime-control.ts";
import { controlBinding } from "../src/shared/runtime-binding.ts";
import type { RuntimeDispatchEnvelope } from "../src/shared/contracts.ts";

async function listen(server: ReturnType<typeof createRouterHttpServer>) {
  server.listen(0, "127.0.0.1"); await once(server, "listening"); return `http://127.0.0.1:${(server.address() as any).port}`;
}
async function close(server: ReturnType<typeof createRouterHttpServer>) { await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }); }

test("all assignment HTTP routes reject another principal before contacting Runtime, including recovery/HIL/preview/SSE", async t => {
  const db = new AppDatabase(":memory:"); const store = new ControlPlaneStore(db); await store.ready();
  const accounts = new AppDatabase(":memory:");
  const identity = new IdentityService(accounts);
  const owner = await identity.register("owner-platform@example.test", "long-platform-password");
  const other = await identity.register("other-platform@example.test", "long-platform-password");
  let reads = 0;
  const remote = { dispatch: async () => ({ remoteRunId: "run" }), getRun: async () => { reads++; return { remoteRunId: "run", status: "running" as const }; } };
  const router = new RouterService({ store, endpointFactory: () => new Proxy(remote, { get(target, key) { if (key in target) return target[key as keyof typeof target]; return async () => { reads++; throw new Error("unauthorized remote call"); }; } }) });
  await store.seedRuntimes([{ id: "host", endpoint: "http://host", profile: "general", capabilities: [], maxConcurrentRuns: 2, activeRunCount: 0, status: "ready" }]);
  await store.heartbeat({ runtimeId: "host", status: "ready", activeRunCount: 0, queuedRunCount: 0, observedAt: Date.now() });
  const assignment = await router.submit({ tenantId: owner.principal.tenantId, ownerUserId: owner.principal.userId, conversationId: "private", clientMessageId: "m", input: "synthetic" });
  const server = createRouterHttpServer(router, { identity }); const endpoint = await listen(server);
  t.after(async () => { await close(server); await db.close(); await accounts.close(); });
  for (const [method, path] of [["GET", ""], ["POST", "/cancel"], ["POST", "/recovery/advance"], ["POST", "/recovery/resume"], ["POST", "/checkpoint/start"], ["GET", "/human-loop/current"], ["POST", "/human-loop/h/respond"], ["GET", "/artifacts"], ["GET", "/artifacts/a"], ["GET", "/artifacts/a/preview"], ["GET", "/events"], ["GET", "/events/latest"], ["GET", "/events/stream"], ["GET", "/rounds"], ["GET", "/messages"], ["POST", "/messages"], ["GET", "/commands/tool/stdout"], ["GET", "/tool-arguments/tool"]]) {
    const response = await fetch(`${endpoint}/v1/assignments/${assignment.id}${path}`, { method, headers: { authorization: `Bearer ${other.token}`, "content-type": "application/json" }, ...(method === "POST" ? { body: "{}" } : {}) });
    assert.equal(response.status, 404, `${method} ${path}`);
  }
  assert.equal(reads, 0);
  assert.equal((await fetch(`${endpoint}/v1/assignments/${assignment.id}`, { headers: { authorization: `Bearer ${owner.token}` } })).status, 200);
  assert.equal(reads, 1);
});

test("v2 Host validates exact deployment and persistent request content; restart retains run controls and wrong service binding has no side effect", async t => {
  const db = new AppDatabase(":memory:"); const ledger = new HostDispatchStore(db, "fixture-host");
  const binding = { agentId: "synthetic", releaseId: "r1", storageDomainId: "domain", runtimeId: "fixture-host", protocolVersion: 2 as const };
  let starts = 0, cancels = 0, authorized = true;
  const port: RuntimeHostRunPort = {
    ensureConversation: async () => {}, startConversation: async (owner, _input, _options, persist) => {
      starts++; await runtimePersistence(db).records.insert("runs", { id: "kernel-run", owner_user_id: owner, depth: 0, allow_dangerous_tools: 0, status: "running", input: "synthetic", created_at: Date.now() }); await persist?.persist({ id: "kernel-run", ownerUserId: owner }); return { id: "kernel-run", status: "running" };
    }, get: async () => ({ id: "kernel-run", status: "running" }),
    cancel: async () => { cancels++; return { id: "kernel-run", status: "cancelled" }; },
  };
  const policy = { deployment: binding, modelKeys: ["fixture"], authorize: async () => { if (!authorized) throw new Error("revoked"); } };
  const host = () => new RuntimeHostService(port, { importForRun: async () => [] }, undefined, ledger, policy);
  let server = createRuntimeHostHttpServer(host(), { dispatchToken: "fixture-service-token" }); let endpoint = await listen(server);
  t.after(async () => { await close(server); await db.close(); });
  const envelope: RuntimeDispatchEnvelope = { schema: "agentloop.runtimeDispatch/v2", binding, assignmentId: "assignment", dispatchKey: "dispatch", subject: { tenantId: "tenant", userId: "user" }, conversationId: "conversation", input: "synthetic", allowDangerousTools: false, requestedModelKey: "fixture", resourceRefs: [] };
  const client = () => new HttpRuntimeControl(endpoint, "Bearer fixture-service-token", controlBinding(envelope));
  assert.equal((await client().dispatch(envelope)).remoteRunId, "kernel-run");
  assert.equal((await client().dispatch(envelope)).remoteRunId, "kernel-run"); assert.equal(starts, 1);
  await assert.rejects(client().dispatch({ ...envelope, input: "conflict" }), /dispatch_content_conflict/);
  await assert.rejects(client().dispatch({ ...envelope, binding: { ...binding, agentId: "other" } }), /deployment_binding_mismatch/);
  assert.equal(starts, 1);
  await close(server); server = createRuntimeHostHttpServer(host(), { dispatchToken: "fixture-service-token" }); endpoint = await listen(server);
  await assert.rejects(new HttpRuntimeControl(endpoint, "Bearer fixture-service-token").cancelRun("kernel-run"), /run_binding_required/);
  await assert.rejects(new HttpRuntimeControl(endpoint, "Bearer fixture-service-token", "forged").cancelRun("kernel-run"), /run_binding_mismatch/);
  assert.equal(cancels, 0);
  assert.equal((await client().getRun("kernel-run")).remoteRunId, "kernel-run");
  authorized = false; await assert.rejects(client().cancelRun("kernel-run"), /revoked/); assert.equal(cancels, 0);
  authorized = true; await client().cancelRun("kernel-run"); assert.equal(cancels, 1);
  await assert.rejects(client().dispatch({ ...envelope, input: "conflict-after-restart" }), /dispatch_content_conflict/); assert.equal(starts, 1);
});
