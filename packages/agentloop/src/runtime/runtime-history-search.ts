import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { hostname } from 'node:os';
import { ComputerExecutor } from '../computer/computer-executor.ts';
import { runtimePersistence, type RuntimePersistence, type RuntimePersistenceInput } from '../storage/runtime-records.ts';
import { RuntimeResultRepository } from './runtime-result-repository.ts';
import { parseRuntimeResult, type RuntimeResultRecord } from './runtime-result.ts';
import { AppError } from '../shared/errors.ts';
import { HistorySearchIndex, HISTORY_SEARCH_CHARACTER_LIMIT, historySearchHash, parseHistorySearchQuery, validHistoryPath, type HistorySearchDocument, type HistorySearchQuery } from './history-search-index.ts';

const RUN_BATCH = 48, FILE_BATCH = 48, FILE_BYTES = 1_000_000, ENTRY_LIMIT = 10_000;
const TEXT_EXTENSIONS = /\.(?:txt|md|markdown|json|jsonl|csv|tsv|html?|xml|ya?ml|toml|ini|log|sql|js|mjs|cjs|ts|tsx|jsx|py|sh|css|svg)$/iu;
const EXCLUDED = new Set(['.git', 'node_modules', '.agentloop', '.venv', 'venv', '__pycache__']);
export interface HistorySearchHit {
  readonly sourceId: string;
  readonly metadata: HistorySearchDocument;
  readonly snippet: { readonly content: string; readonly offset: number; readonly end: number; readonly unit: 'utf16_code_units'; readonly evidence: false };
  readonly matchedTerms: number;
}

/** Rebuildable indexing service; independent of SQL dialect, OS commands, model
 * providers and application-specific semantics. Only the current managed
 * conversation workspace is enumerated, never visible roots or Skill mounts. */
export class RuntimeHistorySearch {
  private readonly database: RuntimePersistence;
  private readonly index: HistorySearchIndex;
  private readonly results: RuntimeResultRepository;
  private readonly workspace: ComputerExecutor;
  private readonly actorUserId: string;
  private readonly conversationId: string;
  private readonly workspaceId: string;
  private chain: Promise<unknown> = Promise.resolve();
  constructor(database: RuntimePersistenceInput, actorUserId: string, conversationId: string, workspaceRoot: string, runtimeIdentity?: string) {
    this.database = runtimePersistence(database); this.actorUserId = actorUserId; this.conversationId = conversationId;
    this.index = new HistorySearchIndex(this.database, actorUserId, conversationId);
    this.results = new RuntimeResultRepository(this.database); this.workspace = new ComputerExecutor(workspaceRoot);
    this.workspaceId = historySearchHash(JSON.stringify([runtimeIdentity ?? `legacy-host:${hostname()}`, this.workspace.workspaceRoot]));
  }
  private async authorize(runId: string) {
    const conversation = (await this.database.records.find('conversations', { id: this.conversationId, owner_user_id: this.actorUserId }))[0];
    const run = (await this.database.records.find('runs', { id: runId, owner_user_id: this.actorUserId, conversation_id: this.conversationId }))[0];
    if (!conversation || !run) throw new AppError('FORBIDDEN', 'History search scope is no longer authorized', 403);
    if (run.status !== 'running') throw new AppError('CANCELLED', 'Run is no longer active', 409);
  }
  private async published(runId: string): Promise<{ result: RuntimeResultRecord; title: string }[]> {
    const run = (await this.database.records.find('runs', { id: runId, owner_user_id: this.actorUserId, conversation_id: this.conversationId }))[0];
    if (!run || run.parent_run_id !== null) return [];
    const entries: { result: RuntimeResultRecord; title: string }[] = [];
    const outcome = (await this.database.records.find('run_outcomes', { run_id: runId, status: 'completed' }))[0];
    const parse = (value: string | null | undefined) => { try { return value ? parseRuntimeResult(JSON.parse(value)) : undefined; } catch { return undefined; } };
    const final = parse(outcome?.result_json);
    if (final?.kind === 'run' && final.publication.status === 'published' && final.producer.runId === runId && final.ref.resultId === outcome?.result_ref)
      entries.push({ result: final, title: run.input.slice(0, 1200) });
    for (const plan of await this.database.records.find('plans', { run_id: runId }))
      for (const step of await this.database.records.find('plan_steps', { plan_id: plan.id, status: 'completed' })) {
        let result: RuntimeResultRecord | undefined;
        try { result = parseRuntimeResult(JSON.parse(step.evidence_json ?? '{}').publishedResult); } catch { /* malformed old records remain unavailable */ }
        if (result?.kind === 'step' && result.publication.status === 'published' && result.producer.runId === runId
          && result.producer.planId === plan.id && result.producer.stepId === step.step_id)
          entries.push({ result, title: `${run.input.slice(0, 600)} ${step.objective.slice(0, 600)}` });
      }
    return entries;
  }
  private async inventory() {
    const paths: { path: string; fingerprint: string; bytes: number; modifiedAt: number }[] = [];
    const queue = ['']; let entries = 0, skipped = 0, failed = 0;
    while (queue.length && entries < ENTRY_LIMIT) {
      const directory = queue.shift()!;
      try {
        // Do not descend into symlinked parents, including concurrent replacements.
        if (directory && !(await fs.lstat(join(this.workspace.workspaceRoot, directory))).isDirectory()) { skipped++; continue; }
        const canonical = await fs.realpath(join(this.workspace.workspaceRoot, directory));
        if (canonical !== join(this.workspace.workspaceRoot, directory)) { skipped++; continue; }
        const handle = await fs.opendir(canonical);
        for await (const entry of handle) {
          if (++entries > ENTRY_LIMIT) break;
          if (entry.name.startsWith('.') || EXCLUDED.has(entry.name)) { skipped++; continue; }
          const path = directory ? `${directory}/${entry.name}` : entry.name;
          if (!validHistoryPath(path) || entry.isSymbolicLink()) { skipped++; continue; }
          if (entry.isDirectory()) queue.push(path);
          else if (entry.isFile()) {
            const stat = await fs.lstat(join(this.workspace.workspaceRoot, path));
            if (!stat.isFile()) { skipped++; continue; }
            paths.push({ path, bytes: stat.size, modifiedAt: stat.mtimeMs,
              fingerprint: historySearchHash(JSON.stringify([stat.size, stat.mtimeMs, stat.ctimeMs, stat.ino, stat.dev])) });
          } else skipped++;
        }
      } catch { failed++; }
    }
    return { paths: paths.sort((a, b) => a.path.localeCompare(b.path)), complete: !queue.length && entries < ENTRY_LIMIT && !failed,
      entries, skipped, failed, entryLimit: ENTRY_LIMIT };
  }
  private async synchronize(consumerRunId: string | undefined, query: HistorySearchQuery) {
    const includeResults = query.sourceKind !== 'file', includeFiles = query.sourceKind !== 'result';
    const runs = includeResults ? (await this.database.records.find('runs', { owner_user_id: this.actorUserId, conversation_id: this.conversationId }))
      .filter(run => run.id !== consumerRunId && run.parent_run_id === null).sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id)) : [];
    const previous = await this.index.documents();
    const manifests = new Map(previous.map(row => [row.source_id, row]));
    const eligible = new Set(runs.map(run => run.id));
    let pendingRuns = 0, refreshedRuns = 0, indexedResults = 0;
    for (const run of runs) {
      const plans = await this.database.records.find('plans', { run_id: run.id });
      const stamp = historySearchHash(JSON.stringify(['v1', run.input, run.status, run.finished_at, plans.map(p => [p.id, p.version, p.updated_at]).sort()]));
      if (manifests.get(this.index.sourceId(`manifest:${run.id}`))?.fingerprint === stamp) continue;
      if (refreshedRuns >= RUN_BATCH) { pendingRuns++; continue; }
      const published = await this.published(run.id), current = new Set(published.map(e => e.result.ref.resultId));
      for (const row of previous) {
        const m = JSON.parse(row.metadata_json) as HistorySearchDocument;
        if (m.kind === 'result' && m.runId === run.id && !current.has(m.resultId!)) await this.index.remove(row.source_id);
      }
      for (const { result, title } of published) {
        const n = Math.min(result.payload.content.length, HISTORY_SEARCH_CHARACTER_LIMIT);
        const metadata: HistorySearchDocument = { kind: 'result', title, runId: run.id, resultId: result.ref.resultId, resultKind: result.kind as 'run' | 'step',
          version: result.payload.sha256, createdAt: result.createdAt, status: run.status, indexedCharacters: n,
          totalCharacters: result.payload.content.length, contentCoverage: n < result.payload.content.length ? 'partial' : 'complete' };
        await this.index.put(`result:${result.ref.resultId}`, historySearchHash(JSON.stringify([result.payload.sha256, title, run.status])), metadata, result.payload.content);
        indexedResults++;
      }
      await this.index.put(`manifest:${run.id}`, stamp, { kind: 'manifest', title: '', runId: run.id, createdAt: run.created_at,
        status: run.status, indexedCharacters: 0, contentCoverage: 'metadata_only' });
      refreshedRuns++;
    }
    const files = includeFiles ? await this.inventory() : { paths: [], complete: true, entries: 0, skipped: 0, failed: 0, entryLimit: ENTRY_LIMIT }; let pendingFiles = 0, refreshedFiles = 0, failedFiles = 0;
    for (const file of files.paths) {
      const key = `file:${this.workspaceId}:${file.path}`;
      if (manifests.get(this.index.sourceId(key))?.fingerprint === file.fingerprint) continue;
      if (refreshedFiles >= FILE_BATCH) { pendingFiles++; continue; }
      let content = '', version: string | undefined, contentCoverage: HistorySearchDocument['contentCoverage'] = 'metadata_only';
      if (file.bytes <= FILE_BYTES && TEXT_EXTENSIONS.test(file.path)) {
        try {
          const read = await this.workspace.readFile(file.path, FILE_BYTES);
          if (read.contentEncoding !== 'binary') { content = read.content; version = read.sha256; contentCoverage = read.truncated ? 'partial' : 'complete'; }
        } catch { failedFiles++; continue; }
      }
      const n = Math.min(content.length, HISTORY_SEARCH_CHARACTER_LIMIT);
      if (n < content.length) contentCoverage = 'partial';
      await this.index.put(key, file.fingerprint, { kind: 'file', workspaceId: this.workspaceId, title: file.path, path: file.path, ...(version ? { version } : {}),
        createdAt: Math.floor(file.modifiedAt), status: 'current_file', indexedCharacters: n, totalCharacters: contentCoverage === 'complete' ? content.length : undefined, contentCoverage }, content);
      refreshedFiles++;
    }
    const currentFiles = new Set(files.paths.map(f => f.path));
    for (const row of previous) {
      const m = JSON.parse(row.metadata_json) as HistorySearchDocument;
      if (includeResults && m.kind !== 'file' && m.runId && !eligible.has(m.runId) || includeFiles && m.kind === 'file' && m.workspaceId === this.workspaceId && files.complete && !currentFiles.has(m.path!)) await this.index.remove(row.source_id);
    }
    const docs = (await this.index.documents()).map(row => JSON.parse(row.metadata_json) as HistorySearchDocument).filter(m => m.kind !== 'manifest' && (m.kind === 'file' ? includeFiles && m.workspaceId === this.workspaceId : includeResults));
    return { refreshedRuns, indexedResults, pendingRuns, refreshedFiles, pendingFiles, failedFiles, fileInventory: { ...files, paths: undefined },
      indexedDocuments: docs.length, partialBodies: docs.filter(d => d.contentCoverage === 'partial').length, metadataOnly: docs.filter(d => d.contentCoverage === 'metadata_only').length,
      complete: pendingRuns === 0 && pendingFiles === 0 && failedFiles === 0 && files.complete && files.skipped === 0 && docs.every(d => d.contentCoverage === 'complete'),
      limits: { charactersPerDocument: HISTORY_SEARCH_CHARACTER_LIMIT, uniqueBodyTermsPerDocument: 1024, refreshedRunsPerPass: RUN_BATCH, refreshedFilesPerPass: FILE_BATCH, fileBodyBytes: FILE_BYTES },
      note: 'Lexical index only. Search coverage is not source completeness. Hidden directories, symlinks and system/dependency directories are excluded. Binary/oversized files have name-only coverage. File dates are modification times; Result dates are publication-record creation times.' };
  }
  /** Host maintenance entry for large legacy archives. No model, synthetic Run
   * or tool replay is involved. Continue until needsContinuation is false.
   * Each pass retains the same bounded sync and authorization checks. */
  async prepare(options: { sourceKind?: 'all' | 'result' | 'file'; maxPasses?: number; timeBudgetMs?: number } = {}) {
    const maxPasses = options.maxPasses ?? 100, timeBudgetMs = options.timeBudgetMs ?? 15_000;
    if (!Number.isSafeInteger(maxPasses) || maxPasses < 1 || maxPasses > 1000 || !Number.isSafeInteger(timeBudgetMs) || timeBudgetMs < 1 || timeBudgetMs > 30_000)
      throw new AppError('BAD_REQUEST', 'Invalid bounded history-index preparation budget', 400);
    const operation = this.chain.then(async () => {
      const start = Date.now(); let coverage: Awaited<ReturnType<RuntimeHistorySearch['synchronize']>> | undefined, passes = 0;
      do {
        const owner = (await this.database.records.find('conversations', { id: this.conversationId, owner_user_id: this.actorUserId }))[0];
        if (!owner) throw new AppError('FORBIDDEN', 'Conversation is no longer authorized', 403);
        coverage = await this.synchronize(undefined, { query: 'index', sourceKind: options.sourceKind });
        passes++;
      } while ((coverage.pendingRuns || coverage.pendingFiles) && passes < maxPasses && Date.now() - start < timeBudgetMs);
      return { coverage, passes, needsContinuation: !!(coverage.pendingRuns || coverage.pendingFiles) };
    });
    this.chain = operation.catch(() => undefined); return await operation;
  }
  async readFile(path: string, version: string, offset = 0, limit = 8000) {
    if (!validHistoryPath(path)) throw new AppError('FORBIDDEN', 'Invalid historical file path', 403);
    const read = await this.workspace.readFile(path, FILE_BYTES);
    if (read.sha256 !== version || read.contentEncoding === 'binary') throw new AppError('PLANNING_ERROR', 'Workspace source changed or cannot be decoded; search again', 409, { reason: 'historical_file_changed' });
    if (read.truncated || offset > read.content.length) throw new AppError('PLANNING_ERROR', 'Requested workspace file window is outside the indexed reader capacity; use the workspace reader with its current version', 422);
    return { content: read.content.slice(offset, offset + limit), version: read.sha256, total: read.content.length };
  }
  /** Shared per-service queue prevents overlapping local syncs; all index writes
   * use existing backend transactions and canonical reads remain authoritative. */
  async search(runId: string, value: unknown) {
    const query = parseHistorySearchQuery(value);
    const operation = this.chain.then(async () => {
      await this.authorize(runId);
      let coverage: Awaited<ReturnType<RuntimeHistorySearch['synchronize']>>;
      try { coverage = await this.synchronize(runId, query); }
      catch (error) {
        const message = error instanceof Error ? error.message : '';
        if (/history_search_(documents|postings)/iu.test(message) && /no such table|does not exist|doesn't exist|unknown table/iu.test(message))
          throw new AppError('PLANNING_ERROR', 'History search index schema is unavailable on this host; apply the additive history-search migration. Existing read_conversation_history remains available.', 409, { reason: 'history_search_migration_required' });
        throw error;
      }
      const { ranked, queryTerms } = await this.index.query(query, this.workspaceId);
      const hits: HistorySearchHit[] = []; let unavailable = 0;
      for (const candidate of ranked.slice(query.offset ?? 0, (query.offset ?? 0) + 64)) {
        if (hits.length >= (query.limit ?? 8)) break;
        const m = candidate.metadata;
        let content = '';
        if (m.kind === 'result') {
          const result = await this.results.readConversationPublishedResult({ actorUserId: this.actorUserId, conversationId: this.conversationId, runId, resultId: m.resultId!, producerRunId: m.runId });
          if (!result || result.payload.sha256 !== m.version) { unavailable++; await this.index.remove(candidate.sourceId); continue; }
          content = result.payload.content;
        } else {
          try {
            if (m.version) content = (await this.readFile(m.path!, m.version, 0, FILE_BYTES)).content;
            else await this.workspace.inspectFile(m.path!);
          } catch { unavailable++; await this.index.remove(candidate.sourceId); continue; }
        }
        const offset = content ? Math.max(0, candidate.offset - 90) : 0, end = Math.min(content.length, offset + 320);
        hits.push({ sourceId: candidate.sourceId, metadata: m, matchedTerms: candidate.matchedTerms,
          snippet: { content: content.slice(offset, end), offset, end, unit: 'utf16_code_units', evidence: false } });
      }
      await this.authorize(runId);
      const end = (query.offset ?? 0) + hits.length + unavailable;
      return { hits, queryTerms, coverage, unavailable, totalIndexedMatches: ranked.length,
        nextSearch: end < ranked.length ? { ...query, offset: end } : coverage.pendingRuns || coverage.pendingFiles ? { ...query, offset: 0 } : null };
    });
    this.chain = operation.catch(() => undefined); return await operation;
  }
}
