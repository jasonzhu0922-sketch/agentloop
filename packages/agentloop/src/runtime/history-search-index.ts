import { createHash } from 'node:crypto';
import { runtimePersistence, recordTransaction, type RuntimePersistence, type RuntimePersistenceInput } from '../storage/runtime-records.ts';
import { badRequest } from '../shared/errors.ts';

export const historySearchHash = (value: string): string => createHash('sha256').update(value).digest('hex');
export const HISTORY_SEARCH_CHARACTER_LIMIT = 200_000;
export interface HistorySearchDocument {
  readonly kind: 'result' | 'file' | 'manifest';
  readonly title: string;
  readonly runId?: string;
  readonly resultId?: string;
  readonly resultKind?: 'step' | 'run';
  readonly path?: string;
  readonly workspaceId?: string;
  readonly version?: string;
  readonly createdAt: number;
  readonly status: string;
  readonly indexedCharacters: number;
  readonly totalCharacters?: number;
  readonly indexTermsTruncated?: boolean;
  readonly contentCoverage: 'complete' | 'partial' | 'metadata_only';
}
export interface HistorySearchQuery {
  readonly query: string;
  readonly sourceKind?: 'all' | 'result' | 'file';
  readonly match?: 'all' | 'any';
  readonly pathPrefix?: string;
  readonly extension?: string;
  readonly status?: 'running' | 'completed' | 'failed' | 'cancelled';
  readonly createdAfter?: number;
  readonly createdBefore?: number;
  readonly offset?: number;
  readonly limit?: number;
}

/** Unicode code-point iteration preserves original UTF-16 positions. Han bigrams
 * support Chinese without OS tokenizers or a provider-specific FTS extension. */
export function historySearchTerms(text: string): Map<string, number> {
  const terms = new Map<string, number>();
  const add = (term: string, offset: number) => { if (term && !terms.has(term)) terms.set(term, offset); };
  for (const match of text.matchAll(/[\p{L}\p{N}_]+/gu)) {
    let word = '', start = match.index!, han: { char: string; offset: number }[] = [];
    const flushWord = () => { if (word) add(word.normalize('NFKC').toLowerCase(), start); word = ''; };
    const flushHan = () => { if (han.length === 1) add(han[0].char, han[0].offset);
      else for (let i = 0; i < han.length - 1; i++) add(han[i].char + han[i + 1].char, han[i].offset); han = []; };
    let offset = match.index!;
    for (const char of match[0]) {
      if (/\p{Script=Han}/u.test(char)) { flushWord(); han.push({ char, offset }); }
      else { flushHan(); if (!word) start = offset; word += char; }
      offset += char.length;
    }
    flushWord(); flushHan();
  }
  return terms;
}
export function parseHistorySearchQuery(value: unknown): HistorySearchQuery {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw badRequest('search_history arguments must be an object');
  const args = value as Record<string, unknown>;
  const allowed = ['query', 'sourceKind', 'match', 'pathPrefix', 'extension', 'status', 'createdAfter', 'createdBefore', 'offset', 'limit'];
  if (Object.keys(args).some(key => !allowed.includes(key))) throw badRequest('Use only declared search_history fields');
  if (typeof args.query !== 'string' || !args.query.trim() || args.query.length > 500) throw badRequest('query must contain 1 through 500 characters');
  if (!historySearchTerms(args.query).size || historySearchTerms(args.query).size > 64) throw badRequest('Use 1 through 64 lexical terms, such as names, identifiers or periods');
  for (const [key, choices] of [['sourceKind', ['all', 'result', 'file']], ['match', ['all', 'any']], ['status', ['running', 'completed', 'failed', 'cancelled']]] as const)
    if (args[key] !== undefined && !choices.includes(args[key] as never)) throw badRequest(`Invalid ${key}`);
  for (const key of ['createdAfter', 'createdBefore', 'offset', 'limit']) if (args[key] !== undefined
    && (!Number.isSafeInteger(args[key]) || Number(args[key]) < (key === 'limit' ? 1 : 0))) throw badRequest(`${key} must be a non-negative safe integer (limit starts at 1)`);
  if (Number(args.limit ?? 8) > 8 || Number(args.offset ?? 0) > 1000) throw badRequest('limit is at most 8 and offset is at most 1000');
  if (args.createdAfter !== undefined && args.createdBefore !== undefined && Number(args.createdBefore) <= Number(args.createdAfter)) throw badRequest('createdBefore must follow createdAfter');
  if (args.pathPrefix !== undefined && (typeof args.pathPrefix !== 'string' || !validHistoryPath(args.pathPrefix, true))) throw badRequest('pathPrefix must be a workspace-relative POSIX path without parent traversal');
  if (args.extension !== undefined && (typeof args.extension !== 'string' || !/^\.[a-z0-9]{1,12}$/iu.test(args.extension))) throw badRequest('extension must be a suffix such as .json');
  return args as unknown as HistorySearchQuery;
}
const excludedWorkspaceNames = new Set(["node_modules", "venv", "__pycache__"]);

export function discoverableWorkspaceName(name: string) {
  return !name.startsWith(".") && !excludedWorkspaceNames.has(name);
}

export function validHistoryPath(path: string, prefix = false): boolean {
  return !!path && path.length <= 4000 && !path.includes('\\') && !path.includes('\0') && !path.startsWith('/') && !/^[a-z]:/iu.test(path)
    && path.split('/').every((part, i, all) => !!part && discoverableWorkspaceName(part) || prefix && i === all.length - 1 && part === '');
}

/** Persistent positions/postings only. Exact bodies and authorization stay at
 * their original owners. All engines use the same RuntimeRecords contract. */
export class HistorySearchIndex {
  private readonly database: RuntimePersistence;
  readonly scope: string;
  readonly conversationId: string;
  constructor(database: RuntimePersistenceInput, actorUserId: string, conversationId: string) {
    this.database = runtimePersistence(database); this.conversationId = conversationId;
    this.scope = historySearchHash(JSON.stringify(['history-search/v1', actorUserId, conversationId]));
  }
  sourceId(key: string): string { return historySearchHash(JSON.stringify([this.scope, key])); }
  async documents() { return await this.database.records.find('history_search_documents', { scope: this.scope }); }
  async get(key: string) { return (await this.database.records.find('history_search_documents', { scope: this.scope, source_id: this.sourceId(key) }))[0]; }
  async remove(sourceId: string) {
    await recordTransaction(this.database, async () => {
      await this.database.records.remove('history_search_postings', { source_id: sourceId });
      await this.database.records.remove('history_search_documents', { scope: this.scope, source_id: sourceId });
    });
  }
  async put(key: string, fingerprint: string, metadata: HistorySearchDocument, content = '') {
    const id = this.sourceId(key), old = await this.get(key);
    if (old?.fingerprint === fingerprint) return;
    const terms = historySearchTerms(content.slice(0, HISTORY_SEARCH_CHARACTER_LIMIT));
    const termsTruncated = terms.size > 1024;
    if (termsTruncated) { let count = 0; for (const term of terms.keys()) if (++count > 1024) terms.delete(term); }
    const storedMetadata = termsTruncated ? { ...metadata, indexTermsTruncated: true, contentCoverage: 'partial' as const } : metadata;
    for (const [term] of historySearchTerms(metadata.title)) if (!terms.has(term)) terms.set(term, -1);
    const positions = [...terms].map(([term, offset]) => [historySearchHash(term), offset] as const);
    await recordTransaction(this.database, async () => {
      await this.database.records.remove('history_search_postings', { source_id: id });
      await this.database.records.insert('history_search_documents', { scope: this.scope, source_id: id, conversation_id: this.conversationId,
        fingerprint, metadata_json: JSON.stringify(storedMetadata) }, 'replace');
      for (const [term, offset] of positions) await this.database.records.insert('history_search_postings', { scope: historySearchHash(this.scope + term), source_id: id,
        conversation_id: this.conversationId, document_scope: this.scope, character_offset: offset }, 'ignore');
    });
  }
  async query(query: HistorySearchQuery, workspaceId?: string) {
    const terms = [...historySearchTerms(query.query).keys()].map(historySearchHash);
    const counts = new Map<string, number>();
    const offsets = new Map<string, number>();
    for (const term of terms) for (const p of await this.database.records.find('history_search_postings', { scope: historySearchHash(this.scope + term) }))
      if (p.document_scope === this.scope) {
        counts.set(p.source_id, (counts.get(p.source_id) ?? 0) + 1);
        if (p.character_offset >= 0 && !offsets.has(p.source_id)) offsets.set(p.source_id, p.character_offset);
      }
    const ranked: { sourceId: string; metadata: HistorySearchDocument; offset: number; matchedTerms: number }[] = [];
    // Candidate metadata is read through primary keys, never all historical bodies.
    for (const [sourceId, count] of counts) {
      if ((query.match ?? 'all') === 'all' && count !== terms.length) continue;
      const row = (await this.database.records.find('history_search_documents', { scope: this.scope, source_id: sourceId }))[0];
      if (!row) continue;
      const m = JSON.parse(row.metadata_json) as HistorySearchDocument;
      if (m.kind === 'manifest' || m.kind === 'file' && workspaceId !== undefined && m.workspaceId !== workspaceId || query.sourceKind && query.sourceKind !== 'all' && m.kind !== query.sourceKind
        || query.pathPrefix && !m.path?.startsWith(query.pathPrefix) || query.extension && !m.path?.toLowerCase().endsWith(query.extension.toLowerCase())
        || query.status && m.status !== query.status || query.createdAfter !== undefined && m.createdAt < query.createdAfter
        || query.createdBefore !== undefined && m.createdAt >= query.createdBefore) continue;
      const offset = offsets.get(sourceId) ?? 0;
      ranked.push({ sourceId, metadata: m, offset, matchedTerms: count });
    }
    ranked.sort((a, b) => b.matchedTerms - a.matchedTerms || b.metadata.createdAt - a.metadata.createdAt || a.sourceId.localeCompare(b.sourceId));
    return { ranked, queryTerms: terms.length };
  }
}
