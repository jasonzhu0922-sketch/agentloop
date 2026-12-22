import assert from 'node:assert/strict';
import test from 'node:test';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createRouterHttpServer } from '../src/router/api/server.ts';
import { RouterClient, runReplay, artifactCatalogChecks, replayMetrics } from '../scripts/conversation-replay/runner.mjs';
import { sha256 } from '../scripts/conversation-replay/fixture.mjs';
import { inspectArtifact, routeArithmeticChecks, verifiedPriorAnswer } from '../scripts/conversation-replay/checks.mjs';

test('HTML inspection distinguishes embedded CSS from separate requests', async t => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'replay-css-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'example.html');
  const inspect = async css => {
    await fs.writeFile(path, '<style>' + css + '</style><p style="filter:url(#local)">ok</p>');
    return (await inspectArtifact({ path, kind: 'html' })).externalResources;
  };
  const embedded = [
    'a { background: url("data:image/svg+xml,<svg filter=\'url(%23mask)\'/>"); }',
    "b { background: url('data:text/plain,url(inside)'); }",
    'c { content: "url(fake.png)"; background: url(data:text/plain,a\\)b); }',
    '/* url(comment.png) @import "comment.css"; */',
  ].join('\n');
  assert.deepEqual(await inspect(embedded), []);
  assert.deepEqual(await inspect('@import "theme.css";' + embedded +
    'd{background: url("https://example.test/a(1).png"),URL( ../local.png )}'),
    ['@import', 'https://example.test/a(1).png', '../local.png']);
});

// Exercise the real public Router HTTP handlers. The port models the documented
// asynchronous Assignment -> Host Run hand-off; no model or business service runs.
async function harness(t, { pendingPolls = 2, waiting = false, hil404 = false, dispatchFailure, turns = 1 } = {}) {
  const root = await fs.mkdtemp(join(tmpdir(), 'agentloop-conversation-replay-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const subject = { tenantId: 'fixture-tenant', userId: 'fixture-user', email: 'fixture@example.test' };
  const assignments = new Map(), requests = [], uploads = [];
  const stats = { submissions: 0, snapshots: 0, prematureHil: 0, hilReads: 0, evaluations: 0 };
  const router = {
    async models() { return [{ key: 'fixture-model', displayName: 'Current fixture model' }]; },
    async authorizeAssignment(id, tenantId, userId) {
      return assignments.has(id) && tenantId === subject.tenantId && userId === subject.userId;
    },
    async submit(task) {
      const previous = [...assignments.values()].at(-1);
      assert.ok(!previous || previous.terminalObserved, 'Do not submit the next turn before observing the current terminal Run');
      stats.submissions++;
      const assignment = { id: `assignment-${stats.submissions}`, tenantId: task.tenantId, ownerUserId: task.ownerUserId,
        conversationId: task.conversationId, runtimeId: 'fixture-host', status: 'accepted', remoteRunId: '' };
      assignments.set(assignment.id, { assignment, task, polls: 0 });
      return assignment;
    },
    async assignment(id) {
      const state = assignments.get(id);
      if (!state) return undefined;
      stats.snapshots++; state.polls++;
      if (state.polls <= pendingPolls) return { assignment: state.assignment };
      if (dispatchFailure) return { assignment: { ...state.assignment, status: dispatchFailure, errorCode: 'fixture-dispatch-failed' } };
      state.assignment.remoteRunId = `run-${id}`;
      const completed = !waiting && state.polls > pendingPolls + 1;
      state.terminalObserved ||= completed;
      return { assignment: state.assignment, run: { remoteRunId: state.assignment.remoteRunId,
        status: completed ? 'completed' : 'running', modelKey: 'fixture-model', ...(completed ? { output: `answer:${state.task.input}` } : {}) } };
    },
    async currentHumanLoop(id) {
      const state = assignments.get(id);
      if (!state || !state.assignment.remoteRunId) { stats.prematureHil++; return undefined; }
      stats.hilReads++;
      if (hil404) return undefined;
      return { assignment: state.assignment, request: waiting ? { id: 'fixture-question', revision: 1, prompt: 'Choose a source' } : undefined };
    },
    async conversation(_tenantId, _userId, conversationId) {
      return { turns: [...assignments.values()].filter(x => x.task.conversationId === conversationId)
        .map(x => ({ clientMessageId: x.task.clientMessageId, input: x.task.input, assignment: x.assignment, attachments: [] })) };
    },
    async events(id, afterSeq) {
      return { assignment: assignments.get(id).assignment,
        events: afterSeq < 1 ? [{ seq: 1, type: 'run.completed', data: {}, createdAt: 1 }] : [] };
    },
    async artifacts(id) { return { assignment: assignments.get(id).assignment, artifacts: [] }; },
  };
  const server = createRouterHttpServer(router, { identity: {
    async authenticate(authorization) {
      if (authorization !== 'Bearer fixture-token') throw Object.assign(new Error('unauthorized'), { statusCode: 401 });
      return subject;
    },
  } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const client = new RouterClient({ baseUrl, token: 'fixture-token', fetchImpl: async (url, options) => {
    requests.push({ method: options.method, path: new URL(url).pathname });
    return fetch(url, options);
  } });
  const fixture = { scenario: 'fixture', originalConversationId: 'original-conversation',
    turns: Array.from({ length: turns }, (_, i) => ({ turn: i + 1, originalRunId: `original-${i + 1}`, input: `turn ${i + 1}`, attachments: [] })) };
  const output = join(root, 'results');
  const options = { client, fixture, fixturePath: join(root, 'fixture.json'), fingerprint: sha256(JSON.stringify(fixture)), output,
    modelKey: 'fixture-model', pollMs: 1, timeoutMs: 10000, log() {},
    evaluate: async ({ turn, run }) => { stats.evaluations++; return [{ name: 'source-input-preserved', passed: run.output === `answer:${turn.input}` }]; } };
  return { ...options, options, router, client, root, output, fixture, stats, requests, assignments, uploads,
    report: async () => JSON.parse(await fs.readFile(join(output, 'report.json'), 'utf8')) };
}

test('all 19 turns wait for actual Runs before reading HIL and remain sequential', async t => {
  const h = await harness(t, { turns: 19, pendingPolls: 3 });
  const report = await runReplay(h.options);
  assert.equal(report.complete, true); assert.equal(report.passed, true); assert.equal(report.smooth, true);
  assert.equal(report.turns.length, 19); assert.equal(h.stats.submissions, 19); assert.equal(h.stats.evaluations, 19);
  assert.equal(h.stats.prematureHil, 0); assert.equal(h.stats.hilReads, 19);
  const posts = h.requests.filter(r => r.method === 'POST');
  assert.ok(posts.every(r => r.path === '/v3/tasks'), 'Observation never answers HIL, cancels, or invokes recovery');
});

test('a real HIL request blocks at its owning Run without submitting dependent turns', async t => {
  const h = await harness(t, { waiting: true, turns: 2 });
  await assert.rejects(runReplay(h.options), { code: 'unexpected_human_loop' });
  assert.equal(h.stats.prematureHil, 0); assert.equal(h.stats.submissions, 1); assert.equal(h.stats.evaluations, 0);
  const report = await h.report();
  assert.equal(report.blocked.code, 'unexpected_human_loop'); assert.equal(report.turns[0].humanLoop.id, 'fixture-question');
  assert.equal(report.complete, false);
  const evidence = JSON.parse(await fs.readFile(join(h.output, '01/waiting-evidence.json'), 'utf8'));
  assert.equal(evidence.request.id, 'fixture-question'); assert.equal(evidence.projection.run.status, 'running');
});

test('a 404 for a started Run remains an error rather than being treated as no HIL', async t => {
  const h = await harness(t, { hil404: true });
  await assert.rejects(runReplay(h.options), /human-loop\/current: HTTP 404/);
  assert.equal(h.stats.prematureHil, 0); assert.equal(h.stats.hilReads, 1); assert.equal(h.stats.evaluations, 0);
  assert.equal((await h.report()).complete, false);
});

for (const status of ['failed', 'cancelled', 'completed']) test(`terminal Assignment ${status} without a Run preserves the dispatch boundary`, async t => {
  const h = await harness(t, { dispatchFailure: status });
  await assert.rejects(runReplay(h.options), { code: 'assignment_without_run' });
  assert.equal(h.stats.prematureHil, 0); assert.equal(h.stats.hilReads, 0); assert.equal(h.stats.submissions, 1);
  const report = await h.report();
  assert.equal(report.turns[0].status, status); assert.equal(report.blocked.code, 'assignment_without_run');
});

test('unstarted dispatch times out without HIL access, cancellation, or repeat submission', async t => {
  const h = await harness(t, { pendingPolls: 100000 });
  await assert.rejects(runReplay({ ...h.options, timeoutMs: 1 }), { code: 'turn_timeout' });
  assert.equal(h.stats.prematureHil, 0); assert.equal(h.stats.hilReads, 0); assert.equal(h.stats.submissions, 1);
  assert.equal((await h.report()).turns[0].assignmentId, 'assignment-1');
  assert.equal(h.requests.filter(r => r.method === 'POST').length, 1);
});

test('resume observes the previously accepted Assignment without a duplicate POST', async t => {
  const h = await harness(t, { pendingPolls: 100000 });
  await assert.rejects(runReplay({ ...h.options, timeoutMs: 1 }), { code: 'turn_timeout' });
  const before = await h.report();
  h.router.assignment = async id => {
    const state = h.assignments.get(id); state.terminalObserved = true;
    return { assignment: state.assignment, run: { remoteRunId: 'existing-run', status: 'completed', modelKey: 'fixture-model', output: `answer:${state.task.input}` } };
  };
  const report = await runReplay({ ...h.options, resume: true });
  assert.equal(report.passed, true); assert.equal(h.stats.submissions, 1);
  assert.equal(report.conversationId, before.conversationId); assert.equal(report.turns[0].clientMessageId, before.turns[0].clientMessageId);
  assert.equal(report.turns[0].runId, 'existing-run'); assert.equal(report.blocked, undefined);
});

test('lost task acknowledgement reconciles the original clientMessageId instead of resubmitting', async t => {
  const h = await harness(t, { pendingPolls: 0 });
  const fetchImpl = h.client.fetchImpl; let lose = true;
  h.client.fetchImpl = async (url, options) => {
    const response = await fetchImpl(url, options);
    if (new URL(url).pathname === '/v3/tasks' && lose) { lose = false; await response.arrayBuffer(); throw new Error('fixture: acknowledgement lost'); }
    return response;
  };
  await assert.rejects(runReplay(h.options), /acknowledgement lost/);
  assert.equal((await h.report()).turns[0].submission, 'attempting');
  const report = await runReplay({ ...h.options, resume: true });
  assert.equal(report.passed, true); assert.equal(h.stats.submissions, 1);
  assert.equal(report.turns[0].assignmentId, 'assignment-1');
});

test('authentication failure stops before any task submission', async t => {
  const h = await harness(t); h.client.token = 'invalid';
  await assert.rejects(runReplay(h.options), /auth\/me: HTTP 401/);
  assert.equal(h.stats.submissions, 0); assert.ok(h.requests.every(r => r.method === 'GET'));
});

test('retired fixture model is rejected before preflight, uploads or task submission', async t => {
  const h = await harness(t); let preflight = 0;
  await assert.rejects(runReplay({ ...h.options, modelKey: 'retired-model', preflight: async () => { preflight++; } }),
    error => error.code === 'model_unavailable' && /fixture-model/.test(error.message) && /--model KEY/.test(error.message));
  assert.equal(preflight, 0); assert.equal(h.stats.submissions, 0); assert.ok(h.requests.every(r => r.method === 'GET'));
  await assert.rejects(fs.access(join(h.output, 'report.json')), { code: 'ENOENT' });
});

test('resume can inspect an existing Run after its model is removed without submitting another task', async t => {
  const h = await harness(t, { pendingPolls: 100000 });
  await assert.rejects(runReplay({ ...h.options, timeoutMs: 1 }), { code: 'turn_timeout' });
  h.router.models = async () => [];
  h.router.assignment = async id => {
    const state = h.assignments.get(id);
    return { assignment: state.assignment, run: { remoteRunId: 'existing-run', status: 'completed', modelKey: 'fixture-model', output: `answer:${state.task.input}` } };
  };
  const report = await runReplay({ ...h.options, resume: true });
  assert.equal(report.passed, true); assert.equal(h.stats.submissions, 1);
});

test('route alternatives are reconciled independently, including Markdown totals', () => {
  const route = `## Route options
| Destination | Distance |
| --- | --- |
| A | 100 公里 |
| B | 150 公里 |
### Option A (约 100 公里)
| # | 路段 | 里程 |
| --- | --- | --- |
| 1 | A1 | **40 公里** |
| 2 | A2 | 60 公里 |
| | 合计 | **100 公里** |
### Option B (约 150 公里)
| # | 路段 | 里程 |
| --- | --- | --- |
| 1 | B1 | 50 公里 |
| 2 | B2 | 100 公里 |
| | 合计 | 150 公里 |`;
  const correct = routeArithmeticChecks(route)[0];
  assert.equal(correct.passed, true); assert.match(correct.detail, /sum 100, declared total 100/); assert.match(correct.detail, /sum 150, declared total 150/);
  const wrong = routeArithmeticChecks(route.replace('B2 | 100 公里', 'B2 | 90 公里'))[0];
  assert.equal(wrong.passed, false); assert.match(wrong.detail, /sum 140, declared total 150/);
  assert.doesNotMatch(wrong.detail, /NaN/);
});

test('plain single-route totals remain checked and missing arithmetic is explicit', () => {
  const route = `全程约 100 公里\n### 分段\n| 段落 | 约里程 |\n| --- | --- |\n| A | 约 40 公里 |\n| B | 约 60 公里 |`;
  assert.equal(routeArithmeticChecks(route)[0].passed, true);
  const unavailable = routeArithmeticChecks('The route is ready.')[0];
  assert.equal(unavailable.passed, false); assert.match(unavailable.detail, /unverified/);
});

test('artifact catalog demotion is an integration failure, while later promotion is allowed', () => {
  const process = { id: 'file', runId: 'run', path: 'report.docx', sha256: 'a'.repeat(64), bytes: 10,
    role: 'process', registration: { versionId: 'version' }, verification: { delivery: 'uncommitted' } };
  const final = { ...process, role: 'final', verification: { delivery: 'committed' } };
  assert.equal(artifactCatalogChecks([final], [process])[0].passed, false);
  assert.equal(artifactCatalogChecks([final], [])[0].passed, false);
  assert.equal(artifactCatalogChecks([process], [final])[0].passed, true);
  assert.equal(artifactCatalogChecks([final], [{ ...final, sha256: 'b'.repeat(64) }])[0].passed, false);
});

test('replay requires complete prepared content of the requested prior answer', () => {
  const prior = { runId: 'producer', output: '0 false null', status: 'completed' };
  const ref = { resultId: 'result' };
  const entry = { result: ref, producer: { runId: prior.runId }, characters: prior.output.length,
    integrity: 'verified', complete: true, truncated: false, version: sha256(prior.output),
    windows: [{ offset: 3, end: prior.output.length }, { offset: 0, end: 3 }] };
  const verify = change => verifiedPriorAnswer(prior, ref,
    [{ type: 'runtime.bound_results.prepared', data: { entries: [{ ...entry, ...change }] } }]);
  assert.ok(verify({}));
  for (const change of [{ complete: false }, { truncated: true }, { integrity: 'unknown' },
    { version: sha256('different') }, { producer: { runId: 'other' } }, { result: { resultId: 'other' } },
    { windows: [{ offset: 1, end: prior.output.length }] }, { windows: [{ offset: 0, end: 2 }] }]) assert.equal(verify(change), false);
});

test('replay counts committed corrections separately from retries and preserves unknown usage', () => {
  const events = [
    { type: 'model.request.started' },
    { type: 'model.request.completed', data: { purpose: 'conversation_turn_resolver', durationMs: 17, usage: { inputTokens: 5, cacheReadInputTokens: 0 } } },
    { type: 'conversation.turn.resolution_rejected' },
  ];
  assert.equal(replayMetrics(events).resolvedAfterRejection, false);
  assert.equal(replayMetrics(events).requestsBeforeFirstDispatch, null);
  const stats = replayMetrics([...events, { type: 'model.request.started' },
    { type: 'model.request.completed', data: { purpose: 'conversation_turn_resolver', durationMs: 7, usage: { inputTokens: 4, cacheReadInputTokens: 0 } } },
    { type: 'conversation.turn.resolved' }, { type: 'tool.dispatched' },
    { type: 'tool.completed', data: { isError: true, operationStatus: 'failed' } }, { type: 'tool.rejected' },
    { type: 'model.request.completed', data: { phase: 'execution', usage: { inputTokens: 8 } } },
  ]);
  assert.equal(stats.requestsBeforeFirstDispatch, 2);
  assert.equal(stats.resolvedAfterRejection, true);
  assert.equal(stats.resolverRepairs, 1);
  assert.equal(stats.toolFailures, 1);
  assert.equal(stats.operationFailures, 1);
  assert.equal(stats.byPurpose.conversation_turn_resolver.modelDurationMs, 24);
  assert.equal(stats.byPurpose.conversation_turn_resolver.cacheReadInputTokens, 0);
  assert.equal(stats.cacheReadInputTokens, null);
  assert.equal(stats.modelDurationMs, null);
  assert.equal(stats.inputTokens, 17);
});
