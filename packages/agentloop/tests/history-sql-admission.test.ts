import assert from 'node:assert/strict';
import test from 'node:test';
import type { SqlConnection, SqlStatement } from '../src/storage/connection.ts';
import { boundedHistoryConnection } from '../src/storage/runtime-history-factory.ts';

test('history detail-read bursts queue at the SQL pool limit instead of failing driver acquisition', async () => {
  let active = 0, peak = 0;
  const query = async () => {
    active++; peak = Math.max(peak, active);
    try { await new Promise(resolve => setTimeout(resolve, 5)); return { ok: 1 }; }
    finally { active--; }
  };
  const source: SqlConnection = {
    dialect: 'tidb', exec: async () => { await query(); },
    prepare: () => ({ get: query, all: async () => [await query()], run: async () => { await query(); return { changes: 1 }; } }) as SqlStatement,
    transaction: async operation => await operation(), close: async () => {},
  };
  const database = boundedHistoryConnection(source, { limit: 2, timeoutMs: 1000 });
  try {
    const rows = await Promise.all(Array.from({ length: 40 }, () => database.prepare('SELECT 1').get<{ ok: number }>()));
    assert.ok(rows.every(row => row?.ok === 1));
    assert.equal(peak, 2);
  } finally { await database.close(); }
});
