import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RedisRuntimeRecords } from '../src/storage/redis-runtime-records.ts';
import { RuntimeRedisClient } from '../src/storage/runtime-redis-client.ts';
import { RuntimeHistorySearch } from '../src/runtime/runtime-history-search.ts';
import { HistorySearchIndex, historySearchHash } from '../src/runtime/history-search-index.ts';
import { createRuntimeResult } from '../src/runtime/runtime-result.ts';
import { installHistorySearchSchema } from '../src/storage/history-search-schema.ts';
import type { SqlConnection } from '../src/storage/connection.ts';

for (const dialect of ['postgres', 'tidb', 'sqlite'] as const) test(`history-search DDL uses portable types on ${dialect}`, async () => {
  const statements: string[] = [];
  const connection = { dialect, exec: async (sql: string) => { statements.push(sql); } } as SqlConnection;
  await installHistorySearchSchema(connection);
  const sql = statements.join('\n');
  assert.match(sql, /history_search_documents/); assert.match(sql, /history_search_postings/);
  assert.doesNotMatch(sql, /\b(?:FTS|PRAGMA|jsonb|GIN|VECTOR)\b|VIRTUAL TABLE|MATCH\(/iu);
  if (dialect === 'tidb') assert.match(sql, /scope VARCHAR\(64\)/);
  assert.match(sql, /REFERENCES conversations\(id\) ON DELETE CASCADE/);
});

test('native Redis persists Unicode index across reopen, supports canonical reads and isolates runtime files without SQLite', async t => {
  const root = await mkdtemp(join(tmpdir(), 'redis-history-search-'));
  const reservation = createServer(); await new Promise<void>(resolve => reservation.listen(0, '127.0.0.1', resolve));
  const port = (reservation.address() as { port: number }).port;
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  const server = spawn('redis-server', ['--bind', '127.0.0.1', '--port', String(port), '--dir', root, '--save', '', '--appendonly', 'yes', '--appendfsync', 'always', '--maxmemory-policy', 'noeviction'], { stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Redis fixture did not start')), 10000);
    server.once('error', e => { clearTimeout(timer); reject(e); });
    server.stdout!.on('data', d => { if (String(d).includes('Ready to accept connections')) { clearTimeout(timer); resolve(); } });
  });
  t.after(async () => { server.kill('SIGTERM'); await new Promise(resolve => server.once('exit', resolve)); await rm(root, { recursive: true, force: true }); });
  const prefix = `history-search:{${randomUUID()}}`, url = `redis://127.0.0.1:${port}`;
  let db = await RedisRuntimeRecords.open(new RuntimeRedisClient(url), { prefix });
  try {
    await db.records.insert('conversations', { id: 'chat', owner_user_id: 'alice', title: 'History', created_at: 1, updated_at: 1 });
    for (const id of ['producer', 'consumer']) await db.records.insert('runs', { id, owner_user_id: 'alice', conversation_id: 'chat', depth: 0, allow_dangerous_tools: 0,
      input: 'old snapshot', status: id === 'producer' ? 'completed' : 'running', created_at: 1 });
    const result = createRuntimeResult({ kind: 'run', producer: { runId: 'producer' }, value: '华东 INV_38 amount=0 flag=false empty=null', publication: { status: 'published' } });
    await db.records.insert('run_outcomes', { run_id: 'producer', status: 'completed', result_ref: result.ref.resultId, result_json: JSON.stringify(result), reason_code: 'accepted', committed_at: 1 });
    await writeFile(join(root, 'source.json'), 'runtime_file_7 amount=0');
    const first = new RuntimeHistorySearch(db, 'alice', 'chat', root, 'runtime-a');
    const found = await first.search('consumer', { query: '华东 INV_38', sourceKind: 'result' });
    assert.equal(found.hits[0].metadata.resultId, result.ref.resultId);
    assert.equal((await first.search('consumer', { query: 'runtime_file_7', sourceKind: 'file' })).hits.length, 1);
    await db.close(); db = await RedisRuntimeRecords.open(new RuntimeRedisClient(url), { prefix });
    const reopened = new RuntimeHistorySearch(db, 'alice', 'chat', root, 'runtime-a');
    const warm = await reopened.search('consumer', { query: 'INV_38', sourceKind: 'result' });
    assert.equal(warm.coverage.refreshedRuns, 0); assert.equal(warm.hits[0].metadata.resultId, result.ref.resultId);
    const other = new RuntimeHistorySearch(db, 'alice', 'chat', root, 'runtime-b');
    assert.equal((await other.search('consumer', { query: 'runtime_file_7', sourceKind: 'file' })).hits.length, 1);
    const indexed = await new HistorySearchIndex(db, 'alice', 'chat').documents();
    assert.equal(indexed.map(r => JSON.parse(r.metadata_json)).filter(m => m.kind === 'file' && m.path === 'source.json').length, 2, 'distinct runtime file namespaces are retained');
    assert.equal((await reopened.search('consumer', { query: 'runtime_file_7', sourceKind: 'file' })).coverage.pendingFiles, 0);
    assert.equal((await reopened.search('consumer', { query: 'runtime_file_7', sourceKind: 'file' })).hits.length, 1);
    const stress = new HistorySearchIndex(db, 'alice', 'chat');
    await stress.put('large', historySearchHash('large'), { kind: 'result', title: 'large terms', createdAt: 1, status: 'completed', indexedCharacters: 100000, contentCoverage: 'complete' }, Array.from({ length: 1400 }, (_, i) => `identifier_${i}`).join(' '));
    assert.equal(JSON.parse((await stress.get('large'))!.metadata_json).contentCoverage, 'partial');
    await db.records.remove('conversations', { id: 'chat' });
    assert.equal((await db.records.find('history_search_documents')).length, 0);
    assert.equal((await db.records.find('history_search_postings')).length, 0);
    await assert.rejects(() => reopened.search('consumer', { query: 'INV_38' }), (e: any) => e.code === 'FORBIDDEN');
  } finally { await db.close(); }
});
