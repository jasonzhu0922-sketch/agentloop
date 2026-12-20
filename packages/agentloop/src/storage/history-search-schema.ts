import type { SqlConnection } from './connection.ts';

/** Derived, rebuildable lexical index. Never a Result, grant or evidence owner. */
export async function installHistorySearchSchema(database: SqlConnection): Promise<void> {
  const id = database.dialect === 'tidb' ? 'VARCHAR(191)' : 'TEXT';
  const body = database.dialect === 'tidb' ? 'LONGTEXT' : 'TEXT';
  const hash = database.dialect === 'tidb' ? 'VARCHAR(64)' : 'TEXT';
  await database.exec(`
    CREATE TABLE IF NOT EXISTS history_search_documents (
      scope ${hash} NOT NULL, source_id ${hash} NOT NULL,
      conversation_id ${id} NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      fingerprint ${hash} NOT NULL, metadata_json ${body} NOT NULL,
      PRIMARY KEY(scope, source_id)
    );
    CREATE TABLE IF NOT EXISTS history_search_postings (
      scope ${hash} NOT NULL, source_id ${hash} NOT NULL,
      conversation_id ${id} NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      document_scope ${hash} NOT NULL, character_offset BIGINT NOT NULL,
      PRIMARY KEY(scope, source_id)
    );
    CREATE INDEX IF NOT EXISTS history_search_document_scope ON history_search_documents(scope);
    CREATE INDEX IF NOT EXISTS history_search_posting_source ON history_search_postings(source_id)
  `);
}
