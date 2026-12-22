import { createDefaultPlanner } from "@zhujun/agentloop-planner-default";
import { OPEN_WORK_POLICY as defaultPolicy } from "@zhujun/agentloop";
import { createDefaultResolver } from "@zhujun/agentloop-resolver-default";
import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppDatabase, RunService, SkillService } from "@zhujun/agentloop";
import { IdentityService } from "@zhujun/agentloop-identity";
import { ControlPlaneStore } from "../src/router/persistence/control-plane-store.ts";
import { RouterService } from "../src/router/service/router-service.ts";
import { createRouterHttpServer } from "../src/router/api/router-api.ts";
import { FileAttachmentBroker } from "../src/router/attachments/attachment-broker.ts";
import { RuntimeHostService } from "../src/runtime-host/service/runtime-host-service.ts";
import { createRuntimeHostHttpServer } from "../src/runtime-host/api/runtime-host-api.ts";
import { HttpResourceImporter } from "../src/runtime-host/infrastructure/http-resource-importer.ts";
import { HttpRuntimeControl } from "../src/router/runtime-control/http-runtime-control.ts";
import type { RuntimeHumanLoopRequest } from "../src/shared/contracts.ts";
import type { RuntimeDispatchEnvelope } from "../src/shared/contracts.ts";
import { HostDispatchStore } from "../src/runtime-host/persistence/host-dispatch-store.ts";

for (const origin of ["planner", "tool", "recovery"] as const) test(`authenticated ${origin} HIL uploads cross Router/Host HTTP as immutable owner-scoped sources`, async t => {
  const root = await mkdtemp(join(tmpdir(), "planning-input-http-"));
  const db = new AppDatabase(":memory:"), runtimeDb = new AppDatabase(":memory:"), accountDb = new AppDatabase(":memory:");
  const store = new ControlPlaneStore(db); await store.ready();
  const identity = new IdentityService(accountDb), session = await identity.register("planning-input@example.test", "long-test-password-123");
  const principal = session.principal, conversationId = "planning-conversation";
  const sourceRuns = new RunService({ decisions: { resolver: createDefaultResolver(), planner: createDefaultPlanner(), workPolicy: defaultPolicy }, database: runtimeDb, skills: new SkillService(runtimeDb), workspaceRoot: root,
    modelFactory: () => { throw new Error("The source store must not invoke a model"); } });
  let importer: HttpResourceImporter, accepted: Record<string, unknown> | undefined, imports = 0, open = true;
  const request: RuntimeHumanLoopRequest = { schema: "agentloop.humanLoopRequest/v1", id: "question", runId: "kernel-run", origin,
    kind: "input", title: "Required input", prompt: "Upload both source objects", rationale: "Specific objects are required", evidenceRefs: [],
    status: "open", revision: 1, createdAt: 1, resume: { mode: "recovery_review" },
    responseSchema: { type: "form", fields: [{ id: "objects", label: "Sources", valueType: "source_files", required: true, minFiles: 2, maxFiles: 2 }] } };
  const host = new RuntimeHostService({ ensureConversation: async () => {}, startConversation: async () => ({ id: "kernel-run", status: "running", conversationId }),
    get: async () => ({ id: "kernel-run", status: "running", conversationId }),
    currentHumanLoop: async () => open ? request : undefined,
    respondHumanLoop: async (owner, runId, requestId, value, expectedRevision) => {
      assert.equal(owner, principal.userId); assert.equal(runId, "kernel-run"); assert.equal(requestId, request.id); assert.equal(expectedRevision, 1);
      accepted = value as Record<string, unknown>; open = false;
      return { schema: "agentloop.humanLoopResponse/v1", id: "answer", requestId, runId, actorUserId: owner,
        requestRevision: 1, value, createdAt: Date.now() };
    },
  }, { importForRun: async input => { if (input.resources.length) imports++; return importer.importForRun(input); } });
  const hostServer = createRuntimeHostHttpServer(host, { dispatchToken: "dispatch-test-token" });
  hostServer.listen(0, "127.0.0.1"); await once(hostServer, "listening");
  const hostUrl = `http://127.0.0.1:${(hostServer.address() as { port: number }).port}`;
  const router = new RouterService({ store, endpointFactory: endpoint => new HttpRuntimeControl(endpoint, "Bearer dispatch-test-token") });
  let broker: FileAttachmentBroker;
  const routerServer = createRouterHttpServer(router, { identity, runtimeAttachmentToken: "attachment-test-token",
    authorizeRuntimeAttachment: async (id, authorization) => {
      assert.equal(authorization, 'Bearer attachment-test-token');
      await store.authorizeAttachment(assignmentId, id);
    },
    attachments: { upload: input => broker.upload(input), resolveForTask: input => broker.resolveForTask(input), readForRuntime: id => broker.readForRuntime(id) } });
  routerServer.listen(0, "127.0.0.1"); await once(routerServer, "listening");
  const routerUrl = `http://127.0.0.1:${(routerServer.address() as { port: number }).port}`;
  broker = new FileAttachmentBroker(join(root, "attachments"), routerUrl);
  importer = new HttpResourceImporter(sourceRuns, "attachment-test-token", routerUrl);
  t.after(async () => {
    for (const server of [routerServer, hostServer]) await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    await sourceRuns.closeRunEvents(); await runtimeDb.close(); await db.close(); await accountDb.close(); await rm(root, { recursive: true, force: true });
  });
  await store.seedRuntimes([{ id: "host", endpoint: hostUrl, profile: "general", capabilities: [], maxConcurrentRuns: 2, activeRunCount: 0, status: "ready" }]);
  await store.heartbeat({ runtimeId: "host", status: "ready", activeRunCount: 0, queuedRunCount: 0, observedAt: Date.now() });
  let assignmentId = '';
  const assignment = await router.submit({ tenantId: principal.tenantId, ownerUserId: principal.userId, conversationId, clientMessageId: "input", input: "Process the specified objects" });
  assignmentId = assignment.id;
  const beforeUpgrade = await store.assignment(assignment.id);
  // Reopen a pre-feature Router schema with an already accepted assignment.
  // Old migration checksums and task/dispatch contents remain unchanged.
  await db.exec('DROP TABLE mr_human_loop_resource_imports');
  await db.prepare("DELETE FROM mr_schema_migrations WHERE id = ?").run('router/0010_human_loop_resource_imports');
  await store.ready();
  assert.deepEqual(await store.assignment(assignment.id), beforeUpgrade);
  const headers = { authorization: `Bearer ${session.token}`, "content-type": "application/json" };
  const ids: string[] = [];
  for (const [index, text] of ["First input", "Second input"].entries()) {
    const response = await fetch(`${routerUrl}/v1/attachments`, { method: "POST", headers,
      body: JSON.stringify({ conversationId, originalName: `source-${index}.txt`, contentBase64: Buffer.from(text).toString("base64") }) });
    assert.equal(response.status, 201); ids.push((await response.json()).attachment.id);
  }
  const url = `${routerUrl}/v1/assignments/${assignment.id}/human-loop/${request.id}/respond`;
  await assert.rejects(store.authorizeAttachment(assignment.id, ids[0]!));
  await store.prepareHumanLoopResourceImport(assignment.id, request.id, 1, ids);
  await assert.rejects(store.prepareHumanLoopResourceImport(assignment.id, request.id, 1, ['changed-attachment']), /submission_in_flight/);
  await store.authorizeAttachment(assignment.id, ids[0]!);
  await store.finishHumanLoopResourceImport(assignment.id, request.id, 1);
  const send = (revision: number) => fetch(url, { method: "POST", headers, body: JSON.stringify({ value: { objects: ids }, expectedRevision: revision,
    supplementalResources: { refs: [{ uri: "https://untrusted.invalid/" }] } }) });
  assert.equal((await send(2)).status, 409); assert.equal(imports, 0);
  const response = await send(1);
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(imports, 1);
  const local = accepted!.objects as string[];
  assert.equal(local.length, 2);
  assert.ok(local.every(id => id.startsWith("src_") && !ids.includes(id)));
  assert.equal((await sourceRuns.source(principal.userId, local[0]!)).originalName, "source-0.txt");
  await assert.rejects(sourceRuns.source("another-user", local[0]!));
  assert.equal((await send(1)).status, 409); assert.equal(imports, 1);
  await assert.rejects(store.authorizeAttachment(assignment.id, ids[0]!));
});

for (const origin of ["planner", "tool", "recovery"] as const) test(`deployed Host reauthorizes ${origin} HIL uploads and rejects changed subjects before importing`, async t => {
  const database = new AppDatabase(':memory:'); t.after(() => database.close());
  const ledger = new HostDispatchStore(database, 'host');
  const binding = { agentId: 'agent', releaseId: 'release', storageDomainId: 'domain', runtimeId: 'host', protocolVersion: 2 as const };
  let authorized = true, imported = 0;
  const envelope: RuntimeDispatchEnvelope = { schema: 'agentloop.runtimeDispatch/v2', binding,
    assignmentId: 'assignment', dispatchKey: 'dispatch', subject: { tenantId: 'tenant', userId: 'user' },
    conversationId: 'conversation', input: 'Process specified inputs', allowDangerousTools: false, requestedModelKey: 'fixture', resourceRefs: [] };
  const request: RuntimeHumanLoopRequest = { schema: 'agentloop.humanLoopRequest/v1', id: 'question', runId: 'run', origin,
    kind: 'input', title: 'Input', prompt: 'Upload source', rationale: 'Required existing object', status: 'open', revision: 1, createdAt: 1,
    evidenceRefs: [], resume: { mode: 'recovery_review' }, responseSchema: { type: 'form', fields: [{ id: 'source', valueType: 'source_files' }] } };
  const host = new RuntimeHostService({ ensureConversation: async () => {}, startConversation: async owner => {
    await database.prepare("INSERT INTO runs(id, owner_user_id, depth, allow_dangerous_tools, status, input, created_at) VALUES (?, ?, 0, 0, 'running', ?, ?)")
      .run('run', owner, envelope.input, Date.now());
    return { id: 'run', status: 'running', conversationId: 'conversation' };
  },
    get: async () => ({ id: 'run', status: 'running', conversationId: 'conversation' }), currentHumanLoop: async () => request,
    respondHumanLoop: async (owner, runId, requestId, value) => ({ schema: 'agentloop.humanLoopResponse/v1', id: 'answer', actorUserId: owner,
      runId, requestId, requestRevision: 1, value, createdAt: 1 }),
  }, { importForRun: async input => { imported += input.resources.length; return input.resources.map(() => 'src_imported'); } }, undefined, ledger,
  { deployment: binding, modelKeys: ['fixture'], authorize: async () => { if (!authorized) throw new Error('revoked'); } });
  await host.dispatch(envelope);
  const input = { expectedRevision: 1, value: { source: ['attachment'] }, supplementalResources: {
    subject: envelope.subject, conversationId: envelope.conversationId,
    refs: [{ attachmentId: 'attachment', uri: 'https://router.invalid/source', sha256: 'a'.repeat(64), byteSize: 1, originalName: 'source.txt', mediaType: 'text/plain' }],
  } };
  authorized = false;
  await assert.rejects(host.respondHumanLoop('run', request.id, input), /revoked/);
  assert.equal(imported, 0);
  authorized = true;
  await assert.rejects(host.respondHumanLoop('run', request.id, { ...input, supplementalResources: {
    ...input.supplementalResources, subject: { tenantId: 'tenant', userId: 'another-user' },
  } }), /subject_mismatch/);
  assert.equal(imported, 0);
  const response = await host.respondHumanLoop('run', request.id, input);
  assert.deepEqual(response.value, { source: ['src_imported'] });
  assert.equal(imported, 1);
});
