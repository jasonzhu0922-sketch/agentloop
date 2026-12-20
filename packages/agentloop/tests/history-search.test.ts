import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppDatabase } from '../src/storage/database.ts';
import { runtimePersistence } from '../src/storage/runtime-records.ts';
import { HistorySearchIndex, historySearchTerms, parseHistorySearchQuery, validHistoryPath, historySearchHash } from '../src/runtime/history-search-index.ts';
import { RuntimeHistorySearch } from '../src/runtime/runtime-history-search.ts';
import { createRuntimeResult } from '../src/runtime/runtime-result.ts';

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'history-search-')), database = new AppDatabase(':memory:'); await database.ready();
  t.after(async () => { database.close(); await rm(root, { recursive: true, force: true }); });
  const records = runtimePersistence(database).records;
  await records.insert('conversations', { id: 'chat', owner_user_id: 'alice', title: 'History', created_at: 1, updated_at: 1 });
  await records.insert('runs', { id: 'consumer', owner_user_id: 'alice', conversation_id: 'chat', input: 'followup', status: 'running', depth: 0, allow_dangerous_tools: 0, created_at: 100 });
  return { root, database, records, search: new RuntimeHistorySearch(database, 'alice', 'chat', root) };
}
async function seed(f: Awaited<ReturnType<typeof fixture>>, id: string, text: string, time = 1) {
  const result = createRuntimeResult({ kind: 'run', producer: { runId: id }, value: text, publication: { status: 'published' }, createdAt: time });
  await f.records.insert('runs', { id, owner_user_id: 'alice', conversation_id: 'chat', input: `snapshot ${id}`, status: 'completed', depth: 0, allow_dangerous_tools: 0, created_at: time, finished_at: time });
  await f.records.insert('run_outcomes', { run_id: id, status: 'completed', result_ref: result.ref.resultId, result_json: JSON.stringify(result), reason_code: 'accepted', committed_at: time });
  return result;
}

test('Unicode lexical terms preserve original UTF-16 locations and reject non-portable paths and ambiguous query fields', () => {
  const text = '前缀😀 华东 ＡＢＣ INV_38 2026-11';
  assert.equal(historySearchTerms(text).get('华东'), text.indexOf('华东'));
  assert.equal(historySearchTerms(text).get('abc'), text.indexOf('ＡＢＣ'));
  for (const path of ['../x', '/etc/passwd', 'C:/secret', 'C:\\secret', './a', 'a/../b', 'a\0b']) assert.equal(validHistoryPath(path), false, path);
  assert.equal(validHistoryPath('报告/十一月.json'), true);
  for (const args of [null, [], 'query', { query: '' }, { query: 'foo', limit: 9 }, { query: 'foo', pathPrefix: '../' }, { query: 'foo', extension: 'json' }, { query: 'foo', tool: 'shell' }, { query: 'foo', createdAfter: 10, createdBefore: 1 }]) assert.throws(() => parseHistorySearchQuery(args));
});

test('persistent postings locate old body-only facts and warm queries do not reload unrelated Result payloads', async t => {
  const f = await fixture(t), expected = await seed(f, 'old', 'common '.repeat(300) + ' 华东 INV_38 2026-11 amount=0 flag=false empty=null');
  for (let i = 0; i < 12; i++) await seed(f, `distractor-${i}`, `华北 unrelated-${i}`, i + 2);
  const first = await f.search.search('consumer', { query: '华东 INV_38', sourceKind: 'result' });
  assert.equal(first.hits.length, 1);
  assert.equal(first.hits[0].metadata.resultId, expected.ref.resultId);
  assert.match(first.hits[0].snippet.content, /amount=0 flag=false empty=null/);
  assert.ok(first.hits[0].snippet.offset > 1200);
  assert.equal(first.coverage.complete, true);
  assert.equal(first.coverage.refreshedRuns, 13);
  const reopened = new RuntimeHistorySearch(f.database, 'alice', 'chat', f.root);
  const warm = await reopened.search('consumer', { query: '华东 INV_38' });
  assert.equal(warm.coverage.refreshedRuns, 0);
  assert.equal(warm.coverage.indexedResults, 0);
  assert.equal(warm.hits[0].metadata.resultId, expected.ref.resultId);
  const docs = await f.records.find('history_search_documents');
  const persisted = JSON.stringify(docs);
  assert.doesNotMatch(persisted, /amount=0|flag=false|common common/);
  assert.ok((await f.records.find('history_search_postings')).length > 0);
  await f.records.update('runs', { id: 'old' }, () => ({ owner_user_id: 'bob' }));
  const denied = await reopened.search('consumer', { query: 'INV_38' });
  assert.equal(denied.hits.length, 0, 'stale index is not read authority');
  await f.records.update('conversations', { id: 'chat' }, () => ({ owner_user_id: 'bob' }));
  await assert.rejects(() => reopened.search('consumer', { query: 'INV_38' }), (e: any) => e.code === 'FORBIDDEN');
});

test('file search handles Chinese names and deep offsets, refreshes changes/deletes, excludes symlinks and binary bodies', async t => {
  const f = await fixture(t); await mkdir(join(f.root, 'reports')); await mkdir(join(f.root, '.private'));
  const path = 'reports/华东.json', content = 'padding '.repeat(1400) + ' 华东 INV_38 amount=0 flag=false empty=null';
  await writeFile(join(f.root, path), content);
  await writeFile(join(f.root, '.private/secret.txt'), 'SECRET_MARKER');
  await writeFile(join(f.root, 'binary.pdf'), Buffer.from([0, 255, 1, 42]));
  await symlink(join(f.root, '.private'), join(f.root, 'linked'));
  const first = await f.search.search('consumer', { query: 'INV_38', sourceKind: 'file', extension: '.json', pathPrefix: 'reports/' });
  assert.equal(first.hits.length, 1); assert.equal(first.hits[0].metadata.path, path);
  assert.ok(first.hits[0].snippet.offset > 8000); assert.match(first.hits[0].snippet.content, /flag=false/);
  assert.equal(first.coverage.complete, false, 'binary name-only index is not body-complete');
  assert.equal((await f.search.search('consumer', { query: 'SECRET_MARKER' })).hits.length, 0);
  const version = first.hits[0].metadata.version!;
  const exact = await f.search.readFile(path, version, first.hits[0].snippet.offset, 1000);
  assert.match(exact.content, /empty=null/);
  await writeFile(join(f.root, path), 'current changed value');
  await assert.rejects(() => f.search.readFile(path, version), /changed/);
  assert.equal((await f.search.search('consumer', { query: 'INV_38' })).hits.length, 0);
  assert.equal((await f.search.search('consumer', { query: 'changed' })).hits.length, 1);
  await rm(join(f.root, path));
  assert.equal((await f.search.search('consumer', { query: 'changed' })).hits.length, 0);
});

test('cold backfill is bounded, honest and continues to a result beyond one batch without model file enumeration', async t => {
  const f = await fixture(t);
  await seed(f, 'oldest', 'onlymatch deep_identifier', 1);
  for (let i = 0; i < 49; i++) await seed(f, `run-${i}`, 'distractor', i + 2);
  const first = await f.search.search('consumer', { query: 'deep_identifier' });
  assert.equal(first.hits.length, 0); assert.equal(first.coverage.pendingRuns, 2);
  assert.equal(first.coverage.complete, false); assert.ok(first.nextSearch);
  const second = await f.search.search('consumer', first.nextSearch);
  assert.equal(second.hits.length, 1); assert.equal(second.coverage.pendingRuns, 0);
  assert.equal(second.coverage.complete, true);
});

test('index replacement, ranking, filters and pagination do not merge source identities or use engine-specific SQL', async t => {
  const f = await fixture(t), index = new HistorySearchIndex(f.database, 'alice', 'chat');
  for (let i = 0; i < 11; i++) await index.put(`fixture-${i}`, historySearchHash(String(i)), { kind: 'result', title: 'invoice', runId: `r-${i}`, resultId: `rr-${i}`, version: 'a'.repeat(64), createdAt: i, status: i === 0 ? 'failed' : 'completed', indexedCharacters: 13, totalCharacters: 13, contentCoverage: 'complete' }, '华东 invoice');
  const all = await index.query(parseHistorySearchQuery({ query: '华东 invoice', createdAfter: 2, createdBefore: 5 }));
  assert.deepEqual(all.ranked.map(h => h.metadata.createdAt), [4, 3, 2]);
  assert.equal((await index.query({ query: 'invoice', status: 'failed' })).ranked.length, 1);
  await index.put('fixture-0', historySearchHash('replacement'), { kind: 'result', title: 'new', createdAt: 0, status: 'completed', indexedCharacters: 3, contentCoverage: 'complete' }, 'new');
  assert.equal((await index.query({ query: 'invoice' })).ranked.length, 10);
  assert.equal((await index.query({ query: 'new' })).ranked.length, 1);
  await index.remove(index.sourceId('fixture-0'));
  assert.equal((await index.query({ query: 'new' })).ranked.length, 0);
});

test('concurrent Runtime readers cannot return another workspace path or delete its index', async t => {
  const f = await fixture(t), otherRoot = await mkdtemp(join(tmpdir(), 'search-second-runtime-')); t.after(async () => { await rm(otherRoot, { recursive: true, force: true }); });
  await writeFile(join(f.root, 'only-first.txt'), 'workspace_marker');
  await writeFile(join(otherRoot, 'only-second.txt'), 'workspace_marker');
  const first = new RuntimeHistorySearch(f.database, 'alice', 'chat', f.root, 'runtime-a');
  const second = new RuntimeHistorySearch(f.database, 'alice', 'chat', otherRoot, 'runtime-b');
  await first.search('consumer', { query: 'workspace_marker', sourceKind: 'file' });
  const b = await second.search('consumer', { query: 'workspace_marker', sourceKind: 'file' });
  assert.deepEqual(b.hits.map(h => h.metadata.path), ['only-second.txt']);
  const a = await first.search('consumer', { query: 'workspace_marker', sourceKind: 'file' });
  assert.deepEqual(a.hits.map(h => h.metadata.path), ['only-first.txt']);
  assert.equal(a.coverage.refreshedFiles, 0);
});

test('published Step-only evidence is searchable and revoked publication is not returned from a stale index', async t => {
  const f = await fixture(t);
  await seed(f, 'partial-run', 'final summary');
  await f.records.insert('plans', { id: 'partial-plan', run_id: 'partial-run', version: 1, goal: 'failed export', selected_skill_ids_json: '[]', input_bindings_json: '[]', status: 'failed', created_at: 1, updated_at: 1 });
  const step = createRuntimeResult({ kind: 'step', producer: { runId: 'partial-run', planId: 'partial-plan', stepId: 'source' }, value: 'precise_step_only amount=0', publication: { status: 'published', assessmentRef: 'assessment', decision: 'approved' } });
  await f.records.insert('plan_steps', { plan_id: 'partial-plan', step_id: 'source', kind: 'leaf', position: 0, objective: 'precise source', dependencies_json: '[]', refinement_state: 'not_refinable', required_facts_json: '[]', skill_ids_json: '[]', required_capabilities_json: '[]', recommended_tool_names_json: '[]', execution_binding_json: '{}', success_criteria_json: '[]', status: 'completed', evidence_json: JSON.stringify({ publishedResult: step }) });
  const first = await f.search.search('consumer', { query: 'precise_step_only', sourceKind: 'result' });
  assert.equal(first.hits[0].metadata.resultId, step.ref.resultId); assert.equal(first.hits[0].metadata.resultKind, 'step');
  await f.records.update('plan_steps', { plan_id: 'partial-plan', step_id: 'source' }, () => ({ evidence_json: JSON.stringify({ publishedResult: { ...step, publication: { status: 'committed' } } }) }));
  const stale = await f.search.search('consumer', { query: 'precise_step_only', sourceKind: 'result' });
  assert.equal(stale.hits.length, 0); assert.equal(stale.unavailable, 1);
});

test('a legacy host without index tables exposes an explicit indexing capability gap', async t => {
  const f = await fixture(t);
  await f.database.exec('DROP TABLE history_search_postings; DROP TABLE history_search_documents;');
  await assert.rejects(() => f.search.search('consumer', { query: 'old' }), (e: any) => e.details?.reason === 'history_search_migration_required');
});

test('host preparation backfills a large archive without consuming model read turns or creating a consumer Run', async t => {
  const f = await fixture(t);
  await seed(f, 'oldest', 'archive_only_marker', 1);
  for (let i = 0; i < 99; i++) await seed(f, `history-${i}`, `other ${i}`, i + 2);
  const prepared = await f.search.prepare({ sourceKind: 'result', maxPasses: 10 });
  assert.equal(prepared.needsContinuation, false); assert.equal(prepared.passes, 3);
  const found = await f.search.search('consumer', { query: 'archive_only_marker', sourceKind: 'result' });
  assert.equal(found.coverage.refreshedRuns, 0); assert.equal(found.hits.length, 1);
  assert.equal((await f.records.find('runs')).length, 101);
});

test('search snippets are reauthorized before reuse even when no exact Result window was requested', async t => {
  const { ConversationHistoryDiscovery } = await import('../src/runtime/conversation-history-discovery.ts');
  const { createRuntimeResultCard } = await import('../src/runtime/runtime-result.ts');
  const { RuntimeResultRepository } = await import('../src/runtime/runtime-result-repository.ts');
  const f = await fixture(t), result = await seed(f, 'old', 'snippet_marker exact value');
  const workset: any = { schema: 'conversation.workset/v1', conversationId: 'chat', runCount: 1,
    priorRuns: [{ runId: 'old', input: 'old', status: 'completed' }], planCursors: [], failedBoundaries: [], reusableArtifacts: [], resultCards: [], recommendedCapabilities: { skillIds: [], capabilityIds: [] } };
  const repository = new RuntimeResultRepository(f.database);
  const discovery = new ConversationHistoryDiscovery({ runId: 'consumer', conversationId: 'chat', runIds: ['old'], workset, search: f.search,
    assertScope: async () => {}, updated: async () => {},
    load: async () => ({ ...workset, resultCards: [createRuntimeResultCard({ result, goal: 'old', summary: 'summary', summaryTruncated: true })] }),
    read: async resultId => repository.readConversationPublishedResult({ actorUserId: 'alice', conversationId: 'chat', runId: 'consumer', resultId }),
  });
  const found = await discovery.search({ query: 'snippet_marker', sourceKind: 'result' });
  assert.equal((found.data.matches as any[]).length, 1);
  assert.equal(discovery.status().inspectedResultCount, 0);
  await discovery.revalidateReads();
  await f.records.update('runs', { id: 'old' }, () => ({ owner_user_id: 'bob' }));
  await assert.rejects(() => discovery.revalidateReads(), /no longer readable/);
});

test('refreshing a changed file cannot replace the version guard for an already-presented snippet', async t => {
  const { ConversationHistoryDiscovery } = await import('../src/runtime/conversation-history-discovery.ts');
  const f = await fixture(t); await writeFile(join(f.root, 'source.txt'), 'snippet_marker version one');
  const workset: any = { schema: 'conversation.workset/v1', conversationId: 'chat', runCount: 0, priorRuns: [], planCursors: [], failedBoundaries: [], reusableArtifacts: [], resultCards: [], recommendedCapabilities: { skillIds: [], capabilityIds: [] } };
  const discovery = new ConversationHistoryDiscovery({ runId: 'consumer', conversationId: 'chat', runIds: [], workset, search: f.search,
    assertScope: async () => {}, updated: async () => {}, load: async () => undefined, read: async () => undefined });
  await discovery.search({ query: 'snippet_marker', sourceKind: 'file' });
  await writeFile(join(f.root, 'source.txt'), 'snippet_marker version two');
  await assert.rejects(() => discovery.search({ query: 'snippet_marker', sourceKind: 'file' }), /already-presented/);
  await assert.rejects(() => discovery.revalidateReads(), /changed/);
});

test('producer hints narrow a canonical lookup without granting a foreign or wrong Run access', async t => {
  const { RuntimeResultRepository } = await import('../src/runtime/runtime-result-repository.ts');
  const f = await fixture(t), r = await seed(f, 'old', 'hinted source');
  await seed(f, 'unrelated', 'other source');
  const repository = new RuntimeResultRepository(f.database);
  const args = { actorUserId: 'alice', conversationId: 'chat', runId: 'consumer', resultId: r.ref.resultId };
  assert.equal((await repository.readConversationPublishedResult({ ...args, producerRunId: 'old' }))?.payload.content, 'hinted source');
  assert.equal(await repository.readConversationPublishedResult({ ...args, producerRunId: 'unrelated' }), undefined);
  assert.equal(await repository.readConversationPublishedResult({ ...args, actorUserId: 'bob', producerRunId: 'old' }), undefined);
  assert.equal((await repository.readConversationPublishedResult(args))?.payload.content, 'hinted source', 'legacy caller remains compatible');
});

test('search admits a published earlier-Plan Step even when the normal workset only exposes the latest Plan', async t => {
  const { ConversationHistoryDiscovery } = await import('../src/runtime/conversation-history-discovery.ts');
  const { RuntimeResultRepository } = await import('../src/runtime/runtime-result-repository.ts');
  const f = await fixture(t); await seed(f, 'old', 'final answer');
  for (const version of [1, 2]) await f.records.insert('plans', { id: `plan-${version}`, run_id: 'old', version, goal: 'archive', selected_skill_ids_json: '[]', input_bindings_json: '[]', status: 'completed', created_at: version, updated_at: version });
  const result = createRuntimeResult({ kind: 'step', producer: { runId: 'old', planId: 'plan-1', stepId: 'source' }, value: 'earlier_round_identifier amount=0', publication: { status: 'published', assessmentRef: 'accepted', decision: 'approved' } });
  await f.records.insert('plan_steps', { plan_id: 'plan-1', step_id: 'source', kind: 'leaf', position: 0, objective: 'source', dependencies_json: '[]', refinement_state: 'not_refinable', required_facts_json: '[]', skill_ids_json: '[]', required_capabilities_json: '[]', recommended_tool_names_json: '[]', execution_binding_json: '{}', success_criteria_json: '[]', status: 'completed', evidence_json: JSON.stringify({ publishedResult: result }) });
  const workset: any = { schema: 'conversation.workset/v1', conversationId: 'chat', runCount: 1,
    priorRuns: [{ runId: 'old', input: 'archive', status: 'completed' }], planCursors: [], failedBoundaries: [], reusableArtifacts: [], resultCards: [], recommendedCapabilities: { skillIds: [], capabilityIds: [] } };
  const repository = new RuntimeResultRepository(f.database);
  const discovery = new ConversationHistoryDiscovery({ runId: 'consumer', conversationId: 'chat', runIds: ['old'], workset, search: f.search,
    assertScope: async () => {}, updated: async () => {}, load: async () => workset,
    read: async (resultId, producerRunId) => repository.readConversationPublishedResult({ actorUserId: 'alice', conversationId: 'chat', runId: 'consumer', resultId, producerRunId }),
  });
  const found = await discovery.search({ query: 'earlier_round_identifier', sourceKind: 'result' });
  assert.equal((found.data.matches as any[]).length, 1);
  assert.equal(discovery.workset.resultCards![0].producer.planId, 'plan-1');
  assert.equal(discovery.workset.resultCards![0].result.resultId, result.ref.resultId);
});
