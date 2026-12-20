import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { AppDatabase, runtimePersistence } from '@zhujun/agentloop';
import { IdentityService } from '@zhujun/agentloop-identity';
import { ControlPlaneStore } from '../src/router/persistence/control-plane-store.ts';
import { RouterService } from '../src/router/service/router-service.ts';
import { RunTrackingService, parseAdminRunQuery } from '../src/router/admin/service/run-tracking-service.ts';
import { platformAdminRequest } from '../src/router/admin/service/platform-admin-service.ts';
import { createRouterHttpServer } from '../src/router/api/router-api.ts';
import { createRuntimeHostHttpServer } from '../src/runtime-host/api/runtime-host-api.ts';
import { HttpRuntimeControl } from '../src/router/runtime-control/http-runtime-control.ts';
import { createAgentRuntime } from '../src/platform/runtime-factory.ts';
import { summarizeRunUsage } from '../src/runtime-host/infrastructure/agentloop-runtime-run-port.ts';
import type { RuntimeRunEvent } from '../src/shared/contracts.ts';
import { model } from './fixtures/platform-synthetic-model.ts';
import { runRows, usageCoverage } from '../web/admin/console-runs.js';

const event = (seq: number, type: string, data: Record<string, unknown> = {}): RuntimeRunEvent => ({ seq, type, data, createdAt: seq });
test('usage counts each model request once, preserves unknown and explicit cache zero, includes failed request coverage', () => {
  const completed = event(2, 'model.request.completed', { usage: { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0 }, cacheUsageReporting: 'reported' });
  const result = summarizeRunUsage([
    event(1, 'model.request.started'), completed, completed,
    event(3, 'assistant.message', { usage: { inputTokens: 10, outputTokens: 5 } }),
    event(4, 'model.request.started'), event(5, 'model.request.completed', { usage: { inputTokens: 20, outputTokens: 3, cacheReadInputTokens: 0 } }),
    event(6, 'model.request.started'), event(7, 'model.request.failed'),
    event(8, 'model.request.completed'), event(9, 'model.request.completed', { usage: { inputTokens: 4 } }),
    event(10, 'context.compaction.model.completed', { usage: { inputTokens: 1000, outputTokens: 200 } }),
  ]);
  assert.deepEqual(result, { requestCount: 5, completedRequests: 4, failedRequests: 1, reportedRequests: 2, cacheReportedRequests: 1,
    cacheReadCoveredRequests: 1, cacheReadCoveredInputTokens: 10, cacheReadCoveredTokens: 0,
    inputTokens: 34, outputTokens: 8, totalTokens: 38, cacheReadInputTokens: 0 });
  const unknown = summarizeRunUsage([event(1, 'model.request.completed', { usage: { cacheReadInputTokens: 0 } })]);
  assert.equal(unknown.cacheReadInputTokens, undefined);
  assert.equal(unknown.totalTokens, undefined);
  assert.equal(usageCoverage(undefined), '用量未上报');
  assert.match(usageCoverage(result), /仅已知合计/);
});

test('cache hit denominator uses only requests with an explicit valid read and input total', () => {
  const result = summarizeRunUsage([
    event(1, 'model.request.completed', { usage: { inputTokens: 100, outputTokens: 2, cacheReadInputTokens: 25 }, cacheUsageReporting: 'reported' }),
    event(2, 'model.request.completed', { usage: { inputTokens: 200, outputTokens: 3 }, cacheUsageReporting: 'unreported' }),
    event(3, 'model.request.completed', { usage: { inputTokens: 50, outputTokens: 1, cacheReadInputTokens: 0 }, cacheUsageReporting: 'reported' }),
    event(4, 'model.request.completed', { usage: { inputTokens: 20, cacheWriteInputTokens: 10 }, cacheUsageReporting: 'reported' }),
    event(5, 'model.request.completed', { usage: { inputTokens: 10, cacheReadInputTokens: 11 }, cacheUsageReporting: 'reported' }),
  ]);
  assert.equal(result.inputTokens, 380);
  assert.equal(result.cacheReadCoveredRequests, 2);
  assert.equal(result.cacheReadCoveredInputTokens, 150);
  assert.equal(result.cacheReadCoveredTokens, 25);
});

test('admin index retains every assignment, old usage stays unknown, terminal enrichment cannot be regressed, and strict-local text stays private', async () => {
  const db = new AppDatabase(':memory:'), store = new ControlPlaneStore(db); await store.ready();
  try {
    await store.seedRuntimes([{ id: 'host', endpoint: 'http://fixture', profile: 'general', capabilities: [], maxConcurrentRuns: 100, activeRunCount: 0, status: 'ready' }]);
    await store.heartbeat({ runtimeId: 'host', status: 'ready', activeRunCount: 0, queuedRunCount: 0, observedAt: Date.now() });
    const reserve = (message: string) => store.reserve({ tenantId: 't', ownerUserId: 'u', conversationId: 'c', clientMessageId: message, input: 'question 100% <script>' }, { heartbeatTtlMs: 15000, reservationTtlMs: 30000 });
    const a = await reserve('a'); await store.markAccepted(a.id, 'run-a');
    await store.observeRun(a.id, { remoteRunId: 'run-a', status: 'completed', output: 'answer', modelKey: 'actual', finishedAt: 12345 });
    // Recreate the pre-feature schema with existing terminal history, then upgrade.
    await db.exec('DROP TABLE mr_run_observations');
    await db.prepare('DELETE FROM mr_schema_migrations WHERE id = ?').run('router/0009_admin_run_observations');
    await store.ready();
    const continuation = await store.createContinuationAssignment(a.id, 'run-child');
    await store.observeRun(continuation.id, { remoteRunId: 'run-child', status: 'cancelled' });
    const failure = await reserve('b'); await store.markDispatchFailure(failure.id, { code: 'runtime_dispatch_failed', message: 'safe message' });
    const page = await store.adminRuns({ limit: 1, offset: 0 }); assert.equal(page.hasMore, true); assert.equal(page.nextOffset, 1);
    const all = (await store.adminRuns({ limit: 25, offset: 0 })).runs;
    assert.equal(all.length, 3); assert.equal(all.find(r => r.assignmentId === a.id)?.usage, undefined);
    assert.equal(all.find(r => r.assignmentId === failure.id)?.remoteRunId, undefined);
    assert.equal((await store.adminRuns({ limit: 25, offset: 0, query: '100%' })).runs.length, 3);
    assert.equal((await store.adminRuns({ limit: 25, offset: 0, query: '100_' })).runs.length, 0);
    const usage = summarizeRunUsage([event(1, 'model.request.completed', { usage: { inputTokens: 10, outputTokens: 2 } })]);
    await store.observeRun(a.id, { remoteRunId: 'run-a', status: 'completed', usage });
    await store.observeRun(a.id, { remoteRunId: 'run-a', status: 'running', modelKey: 'wrong', usage: { ...usage, totalTokens: 0 } });
    await assert.rejects(store.observeRun(a.id, { remoteRunId: 'wrong-id', status: 'completed' }), /identity mismatch/);
    const terminal = (await store.adminRuns({ limit: 25, offset: 0, modelKey: 'actual', status: 'completed', runtimeId: 'host' })).runs[0];
    assert.equal(terminal.output, 'answer'); assert.equal(terminal.usage?.totalTokens, 12); assert.equal(terminal.finishedAt, 12345);
    const markup = runRows([terminal]); assert.match(markup, /&lt;script&gt;/); assert.doesNotMatch(markup, /<script>/);
    await db.prepare('UPDATE mr_tasks SET data_policy_json = ?').run('{"mode":"strict_local"}');
    const strict = (await store.adminRuns({ limit: 25, offset: 0 }, a.id)).runs[0];
    assert.equal(strict.output, undefined); assert.equal(strict.usage, undefined); assert.doesNotMatch(strict.input, /question/);
    assert.equal((await store.adminRuns({ limit: 25, offset: 0, query: 'question' })).runs.length, 0);
    await store.deleteConversation('t', 'u', 'c');
    assert.equal((await store.adminRuns({ limit: 25, offset: 0 })).runs.length, 0);
    assert.equal((await db.prepare('SELECT * FROM mr_run_observations').all()).length, 0);
  } finally { await db.close(); }
});

test('Run -> Host HTTP -> Router reconciliation -> authenticated admin HTTP persists actual model, reply and tokens through Router restart and Host loss', async () => {
  const root = await mkdtemp(join(tmpdir(), 'admin-run-tracking-'));
  const hostDb = new AppDatabase(join(root, 'host.db')), accounts = new AppDatabase(':memory:');
  let db = new AppDatabase(join(root, 'router.db')), store = new ControlPlaneStore(db); await store.ready();
  const runtime = await createAgentRuntime({ runtimeId: 'host', state: runtimePersistence(hostDb), catalogue: hostDb, namespace: 'test', workspaceRoot: join(root, 'work'), archiveRoot: join(root, 'archive'),
    skillOptions: { skillDirectories: [] }, runOptions: { assessmentMode: 'auto_approve', modelFactory: () => ({ ...model, complete: async input => ({ ...await model.complete(input), usage: { inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 0 }, cacheUsageReporting: 'reported' }) }) }, maxConcurrentRuns: 2, attachmentToken: 'test-token' });
  const host = createRuntimeHostHttpServer(runtime.host, { dispatchToken: 'test-token' });
  host.listen(0, '127.0.0.1'); await once(host, 'listening'); const hostUrl = `http://127.0.0.1:${(host.address() as any).port}`;
  await store.seedRuntimes([{ id: 'host', endpoint: hostUrl, profile: 'general', capabilities: [], maxConcurrentRuns: 2, activeRunCount: 0, status: 'ready' }]);
  await store.heartbeat({ runtimeId: 'host', status: 'ready', activeRunCount: 0, queuedRunCount: 0, observedAt: Date.now() });
  const endpointFactory = (endpoint: string) => new HttpRuntimeControl(endpoint, 'Bearer test-token');
  let router = new RouterService({ store, endpointFactory });
  const identity = new IdentityService(accounts), admin = await identity.register('tracking-admin@example.test', 'synthetic-long-password'), user = await identity.register('tracking-user@example.test', 'synthetic-long-password');
  const server = createRouterHttpServer(router, { identity,
    platformAdmin: (principal, method, path, body) => platformAdminRequest(store.registry, principal, [admin.principal], method, path, body, undefined, undefined, undefined, undefined, undefined, undefined, undefined, new RunTrackingService(store, router)),
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); const url = `http://127.0.0.1:${(server.address() as any).port}`;
  const request = (path: string, token = admin.token, method = 'GET') => fetch(url + '/v1/platform/admin/runs' + path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: '{}' } : {}) });
  try {
    const assignment = await router.submit({ tenantId: user.principal.tenantId, ownerUserId: user.principal.userId, conversationId: 'c', clientMessageId: 'm', input: 'hello', requestedModelKey: 'actual-model' });
    for (let i = 0; i < 100; i++) {
      await router.reconcileAssignments();
      if ((await store.assignment(assignment.id))?.status === 'completed') break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal((await request('', user.token)).status, 403);
    assert.equal((await request('/' + assignment.id, user.token)).status, 403);
    assert.equal((await request('', 'bad-token')).status, 401);
    assert.equal((await request('', admin.token, 'POST')).status, 405);
    assert.equal((await request('?limit=101')).status, 400);
    assert.equal((await request('?status=typo')).status, 400);
    assert.equal((await request('/missing')).status, 404);
    let record = (await (await request('')).json() as any).runs[0];
    assert.equal(record.status, 'completed'); assert.equal(record.modelKey, 'actual-model');
    assert.equal(record.runtimeId, 'host'); assert.equal(record.input, 'hello'); assert.equal(record.output, 'Synthetic greeting.');
    assert.ok(record.usage.totalTokens >= 110); assert.equal(record.usage.totalTokens % 110, 0);
    assert.equal(record.usage.reportedRequests, record.usage.requestCount); assert.equal(record.usage.cacheReadInputTokens, 0);
    const usage = record.usage;
    assert.equal((await (await request('/' + assignment.id)).json() as any).runtimeReachable, true);
    await new Promise<void>(resolve => { host.close(() => resolve()); host.closeAllConnections(); });
    await db.close(); db = new AppDatabase(join(root, 'router.db')); store = new ControlPlaneStore(db); await store.ready(); router = new RouterService({ store, endpointFactory });
    const stale = await (await request('/' + assignment.id)).json() as any;
    assert.equal(stale.runtimeReachable, false); assert.equal(stale.run.status, 'completed'); assert.equal(stale.run.output, 'Synthetic greeting.'); assert.deepEqual(stale.run.usage, usage);
    record = (await (await request('?status=completed&modelKey=actual-model&runtimeId=host')).json() as any).runs[0];
    assert.deepEqual(record.usage, usage);
  } finally {
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    if (host.listening) { host.closeAllConnections(); await new Promise<void>(resolve => host.close(() => resolve())); }
    await runtime.close(); await hostDb.close(); await accounts.close(); await db.close(); await rm(root, { recursive: true, force: true });
  }
});

test('admin run query rejects unbounded, negative and malformed paging', () => {
  for (const query of ['limit=0', 'offset=-1', 'limit=2.5', 'limit=', 'offset=1000001']) assert.throws(() => parseAdminRunQuery(new URL('http://fixture/?' + query)), /invalid_run_query/);
});
