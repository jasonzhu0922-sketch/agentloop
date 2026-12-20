import assert from 'node:assert/strict';
import test from 'node:test';
import { AppDatabase, runtimePersistence } from '@zhujun/agentloop';
import { migrateRuntimeState } from '../src/runtime-host/persistence/state-migrations.ts';

test('versioned history-search migration adds derived tables to an old Host without changing existing Runs or prior checksums', async () => {
  const database = new AppDatabase(':memory:'); await database.ready();
  try {
    await migrateRuntimeState(database);
    const before = await database.prepare('SELECT id, checksum FROM mr_schema_migrations WHERE id != ? ORDER BY id').all('runtime/0018_history_search');
    const records = runtimePersistence(database).records;
    await records.insert('conversations', { id: 'old-chat', owner_user_id: 'owner', title: 'Old conversation', created_at: 1, updated_at: 1 });
    await records.insert('runs', { id: 'old-run', owner_user_id: 'owner', conversation_id: 'old-chat', input: 'old task', output: 'old answer', status: 'completed', depth: 0, allow_dangerous_tools: 0, created_at: 1, finished_at: 2 });
    await database.exec('DROP TABLE history_search_postings; DROP TABLE history_search_documents;');
    await database.prepare('DELETE FROM mr_schema_migrations WHERE id = ?').run('runtime/0018_history_search');
    await migrateRuntimeState(database);
    assert.equal((await records.find('runs', { id: 'old-run' }))[0].output, 'old answer');
    assert.deepEqual(await records.find('history_search_documents'), []);
    assert.deepEqual(await records.find('history_search_postings'), []);
    assert.deepEqual(await database.prepare('SELECT id, checksum FROM mr_schema_migrations WHERE id != ? ORDER BY id').all('runtime/0018_history_search'), before);
    assert.ok(await database.prepare('SELECT checksum FROM mr_schema_migrations WHERE id = ?').get('runtime/0018_history_search'));
    await migrateRuntimeState(database);
    assert.equal((await records.find('runs', { id: 'old-run' }))[0].output, 'old answer');
  } finally { database.close(); }
});
