import { DatabaseSync, backup } from 'node:sqlite';
import { readFile, mkdtemp, chmod, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { migrateOperationCapabilities, parseMcpServersConfig } from '@zhujun/agentloop';

/** Explicit one-time policy migration. No Run facts, secrets or execution
 * effects are rewritten. Unknown capability bindings abort before any write. */
export async function migrateLocalMcpOperationCapabilities(databasePath, bindings) {
  if (!(await stat(databasePath)).isFile()) throw new Error('Expected an existing SQLite configuration file');
  const database = new DatabaseSync(databasePath, { timeout: 5000 });
  try {
    const changes = [];
    for (const table of ['local_device_mcp_servers', 'local_runtime_mcp_servers']) {
      if (!database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table)) continue;
      for (const row of database.prepare(`SELECT rowid AS migration_rowid, source_key, transport, url, tool_policy_json FROM ${table}`).all()) {
        const policy = JSON.parse(row.tool_policy_json);
        if (!Object.hasOwn(policy, 'capabilities')) continue;
        const current = migrateOperationCapabilities(policy, bindings[row.source_key]);
        parseMcpServersConfig({ servers: [{ key: row.source_key, transport: row.transport, url: row.url,
          operationCapabilities: current.operationCapabilities }] });
        changes.push({ table, rowid: row.migration_rowid, previous: row.tool_policy_json, current: JSON.stringify(current) });
      }
    }
    if (!changes.length) return { changed: 0 };
    const privateBackup = await mkdtemp(join(tmpdir(), 'agentloop-local-operation-migration-'));
    const backupPath = join(privateBackup, 'configuration.sqlite');
    await backup(database, backupPath); await chmod(backupPath, 0o600);
    database.exec('BEGIN IMMEDIATE');
    try {
      for (const change of changes) {
        const result = database.prepare(`UPDATE ${change.table} SET tool_policy_json=?, updated_at=? WHERE rowid=? AND tool_policy_json=?`)
          .run(change.current, Date.now(), change.rowid, change.previous);
        if (Number(result.changes) !== 1) throw new Error('MCP configuration changed during migration');
      }
      database.exec('COMMIT');
    } catch (error) { database.exec('ROLLBACK'); throw error; }
    return { changed: changes.length, privateBackup };
  } finally { database.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [databasePath, bindingsPath] = process.argv.slice(2);
  if (!databasePath || !bindingsPath) throw new Error('Usage: node migrate-mcp-operation-capabilities.mjs DATABASE_PATH EXPLICIT_BINDINGS_JSON');
  console.log(JSON.stringify(await migrateLocalMcpOperationCapabilities(databasePath, JSON.parse(await readFile(bindingsPath, 'utf8')))));
}
