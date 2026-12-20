import { performance } from 'node:perf_hooks';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppDatabase } from './candidate/package/dist/storage/database.js';
import { runtimePersistence } from './candidate/package/dist/storage/runtime-records.js';
import { RuntimeHistorySearch } from './candidate/package/dist/runtime/runtime-history-search.js';
import { createRuntimeResult } from './candidate/package/dist/runtime/runtime-result.js';
const count = 500, root = await mkdtemp(join(tmpdir(), 'history-search-benchmark-')), database = new AppDatabase(':memory:');
await database.ready();
const original = runtimePersistence(database), stats = { resultQueries: 0, resultRows: 0, resultBytes: 0 };
const state = { ...original, transaction: original.transaction.bind(original), close: original.close.bind(original), records: new Proxy(original.records, { get(target, key) {
  const fn = Reflect.get(target, key, target); if (typeof fn !== 'function') return fn;
  if (key !== 'find') return fn.bind(target);
  return async (...args) => { const rows = await fn.apply(target, args); if (args[0] === 'run_outcomes') { stats.resultQueries++; stats.resultRows += rows.length; stats.resultBytes += JSON.stringify(rows).length; } return rows; };
} }) };
try {
  await state.records.insert('conversations', { id: 'history', owner_user_id: 'owner', title: 'Synthetic archive', created_at: 1, updated_at: 1 });
  await state.records.insert('runs', { id: 'consumer', owner_user_id: 'owner', conversation_id: 'history', input: 'followup', depth: 0, allow_dangerous_tools: 0, status: 'running', created_at: count + 1 });
  let expected;
  for (let i = 0; i < count; i++) {
    const id = `archive-${i}`;
    const result = createRuntimeResult({ kind: 'run', producer: { runId: id }, value: '背景说明 '.repeat(300) + (i === 0 ? ' 华东 INV_38 amount=0 flag=false empty=null' : ` 华北 item_${i}`), publication: { status: 'published' }, createdAt: i + 1 });
    if (!i) expected = result.ref.resultId;
    await state.records.insert('runs', { id, owner_user_id: 'owner', conversation_id: 'history', input: 'Archive snapshot', depth: 0, allow_dangerous_tools: 0, status: 'completed', created_at: i + 1, finished_at: i + 1 });
    await state.records.insert('run_outcomes', { run_id: id, status: 'completed', result_ref: result.ref.resultId, result_json: JSON.stringify(result), reason_code: 'accepted', committed_at: i + 1 });
  }
  const search = new RuntimeHistorySearch(state, 'owner', 'history', root);
  const start = performance.now(), prepared = await search.prepare({ sourceKind: 'result', maxPasses: 100, timeBudgetMs: 30000 }), coldMs = performance.now() - start;
  const cold = { ...stats }; Object.assign(stats, { resultQueries: 0, resultRows: 0, resultBytes: 0 });
  const warmStart = performance.now(), found = await search.search('consumer', { query: '华东 INV_38', sourceKind: 'result' }), warmMs = performance.now() - warmStart;
  const summary = { boundary: 'Synthetic SQLite/in-memory storage on one machine; host indexing and one warm query, no model or production workload.', count, coldMs, warmMs, passes: prepared.passes,
    cold, warm: stats, matchCount: found.hits.length, matchingResult: found.hits[0]?.metadata.resultId === expected,
    snippetCharacters: found.hits.reduce((n, h) => n + h.snippet.content.length, 0), coverageComplete: found.coverage.complete,
    passed: !prepared.needsContinuation && found.hits.length === 1 && found.hits[0].metadata.resultId === expected && stats.resultRows === 1 };
  await writeFile(new URL('./benchmark.json', import.meta.url), JSON.stringify(summary, null, 2)); console.log(JSON.stringify(summary));
} finally { database.close(); await rm(root, { recursive: true, force: true }); }
