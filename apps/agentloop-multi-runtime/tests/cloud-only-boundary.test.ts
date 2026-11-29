import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile, access } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { AppDatabase } from '@zhujun/agentloop';
import { taskFromRequest, createRouterHttpServer } from '../src/router/api/router-api.ts';
import { ControlPlaneStore } from '../src/router/persistence/control-plane-store.ts';
import { RouterService } from '../src/router/service/router-service.ts';
import { assertRuntimeDispatchEnvelope } from '../src/runtime-host/service/runtime-host-service.ts';
import { createWebServer, runtimeConfigScript } from '../web/server.mjs';

const principal = { tenantId: 'tenant', userId: 'owner', email: 'owner@example.test' };
const task = { ...principal, ownerUserId: principal.userId, conversationId: 'conversation', clientMessageId: 'message', input: 'cloud task', requestedModelKey: 'model' };
const request = { schema: 'agentloop.task/v2', conversationId: 'conversation', clientMessageId: 'message', input: 'cloud task', requestedModelKey: 'model', executionTarget: { kind: 'cloud_pool' }, dataPolicy: { mode: 'cloud' } };
const cases = [
  { executionTarget: { kind: 'local_device', deviceId: 'device', runtimeId: 'runtime' } },
  { dataPolicy: { mode: 'local' } }, { dataPolicy: { mode: 'strict_local' } },
  { localDirectoryScopeIds: ['scope'] }, { localUploadedSourceIds: ['source'] },
  { messageAttachments: [] }, { connectorConnectionIds: ['connection'] },
  { requestedModelKey: 'local:model' },
];

test('HTTP task construction rejects every retired device input before resolving attachments', async () => {
  let resolutions = 0;
  const attachments = { resolveForTask() { resolutions++; return []; } } as never;
  for (const input of cases) await assert.rejects(taskFromRequest({ ...request, ...input }, principal, attachments, true), /Desktop|desktop_execution_required|not accepted/);
  assert.equal(resolutions, 0);
  assert.equal((await taskFromRequest(request, principal, attachments, true)).executionTarget?.kind, 'cloud_pool');
  assert.equal(resolutions, 1);
});

test('persistent Router denies device tasks before persistence and cloud tasks still dispatch once', async () => {
  const database = new AppDatabase(':memory:');
  try {
    const store = new ControlPlaneStore(database); await store.ready();
    await store.seedRuntimes([{ id: 'cloud', endpoint: 'http://cloud', profile: 'general', capabilities: [], maxConcurrentRuns: 2, activeRunCount: 0, status: 'ready' }], 1000);
    await store.heartbeat({ runtimeId: 'cloud', activeRunCount: 0, queuedRunCount: 0, status: 'ready', observedAt: 1000 });
    // A retained old device row must not appear in the catalog or become schedulable.
    await database.prepare("INSERT INTO mr_runtime_nodes(id,endpoint,kind,profile,capabilities_json,max_concurrent_runs,status,updated_at) VALUES(?,?,'local','general','[]',2,'ready',?)").run('old-device', 'local-runtime://old-device', 1000);
    assert.deepEqual((await store.runtimeCatalog('tenant', 'owner')).map(runtime => runtime.id), ['cloud']);
    assert.deepEqual((await store.runtimeEndpoints('tenant', 'owner')).map(runtime => runtime.id), ['cloud']);
    let dispatches = 0;
    const router = new RouterService({ store, now: () => 1000, endpointFactory: () => ({ dispatch: async () => { dispatches++; return { remoteRunId: 'run' }; } }) });
    for (const input of cases) await assert.rejects(router.submit({ ...task, ...input } as never), /Desktop|desktop_execution_required|not accepted/);
    assert.equal((await database.prepare('SELECT COUNT(*) AS count FROM mr_tasks').get() as { count: number }).count, 0);
    const accepted = await router.submit(task); assert.equal(accepted.remoteRunId, 'run');
    assert.equal((await router.submit(task)).id, accepted.id); assert.equal(dispatches, 1);
    await database.prepare("UPDATE mr_tasks SET execution_target_json = ?, data_policy_json = ? WHERE client_message_id = ?").run(JSON.stringify({ kind: 'local_device', deviceId: 'device', runtimeId: 'old-device' }), JSON.stringify({ mode: 'local' }), 'message');
    await assert.rejects(router.submit(task), /desktop_execution_required/);
    await assert.rejects(router.submit({ ...task, clientMessageId: 'next' }), /请新建会话/);
    assert.equal(dispatches, 1, 'old local conversation must never spill into cloud execution');
  } finally { await database.close(); }
});

test('retired registration, control and release routes cannot reach a device service', async () => {
  const server = createRouterHttpServer({ submit: async () => { throw Error('unexpected submit'); }, assignment: async () => undefined }, {
    identity: { authenticate: async () => principal, register: async () => { throw Error('unused'); }, login: async () => { throw Error('unused'); }, revoke: async () => {} },
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const port = (server.address() as { port: number }).port;
    for (const path of ['/v1/devices', '/v1/devices/registration-tokens', '/v1/device-agent/register', '/v1/device-agent/authorize-session', '/v1/local-agent/releases', '/v1/devices/device/local-agent/status']) {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: path.includes('register') || path.includes('tokens') || path.includes('authorize') ? 'POST' : 'GET', headers: { authorization: 'Bearer session', 'content-type': 'application/json' }, body: path.includes('register') || path.includes('tokens') || path.includes('authorize') ? '{}' : undefined });
      assert.equal(response.status, 404, path);
    }
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('cloud Host rejects bypass attempts carrying a retired execution target or directory capability', () => {
  const envelope = { schema: 'agentloop.runtimeDispatch/v1', assignmentId: 'a', dispatchKey: 'd', subject: { tenantId: 'tenant', userId: 'owner' }, conversationId: 'c', input: 'task', allowDangerousTools: true, resourceRefs: [] };
  assert.doesNotThrow(() => assertRuntimeDispatchEnvelope(envelope));
  for (const input of cases) assert.throws(() => assertRuntimeDispatchEnvelope({ ...envelope, ...input }), /Desktop|cloud|Local|messageAttachments/);
});

test('Web exposes cloud controls only and does not inject a loopback Agent endpoint', async () => {
  const html = await readFile(new URL('../web/pages/app.html', import.meta.url), 'utf8');
  const source = await readFile(new URL('../web/client/app.js', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /enable-local-runtime|agent-settings-modal|use-local-runtime|\/downloads\/local-agent/);
  assert.doesNotMatch(source, /localAgentFetch|strict-local-runs|createLocalAgentClient|localSessionToken/);
  assert.doesNotMatch(runtimeConfigScript('http://router'), /LOCAL_AGENT/);
  const start = source.indexOf('function retiredDeviceConversation('), end = source.indexOf('function updateComposerControls()', start);
  const retired = vm.runInNewContext(source.slice(start, end) + '; retiredDeviceConversation');
  assert.equal(retired({ executionLocation: 'local', messages: [] }), true);
  assert.equal(retired({ messages: [{ executionLocation: 'strict_local' }] }), true);
  assert.equal(retired({ executionLocation: 'cloud', messages: [] }), false);
  await assert.rejects(access(new URL('../local-agent-runtime', import.meta.url)));
  const server = createWebServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const port = (server.address() as { port: number }).port;
    for (const path of ['/downloads', '/downloads/local-agent/old.pkg', '/client/local-runtime/local-agent-client.js']) assert.equal((await fetch(`http://127.0.0.1:${port}${path}`)).status, 404);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});
