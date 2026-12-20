import { objectJsonSchema as object } from "../shared/json-schema.ts";
import type { RuntimeHistorySearch } from './runtime-history-search.ts';
import type { ConversationWorkingSet } from '../planning/contracts.ts';
import type { ModelToolDefinition } from './contracts.ts';
import { createRuntimeResultCard, type RuntimeResultCard, type RuntimeResultRecord } from './runtime-result.ts';
import type { ContextProjectionNeed } from './context-projection.ts';
import { badRequest, AppError } from '../shared/errors.ts';

export const CONVERSATION_HISTORY_TOOL_NAME = 'read_conversation_history';
export const HISTORY_SEARCH_TOOL_NAME = 'search_history';
export const CONVERSATION_HISTORY_READ_LIMIT = 12;
const PAGE_SIZE = 8;
const MAX_CHARACTERS = 12_000;

/** Candidate aliases are presentation addresses, never Result identities or grants. */
export function conversationGoalRunIds(workset: ConversationWorkingSet | undefined): readonly string[] {
  if (!workset) return [];
  return workset.goalCandidateRunIds ?? [...new Set([
    ...workset.planCursors.map(cursor => cursor.runId), ...(workset.resolvedIntents ?? []).map(item => item.runId),
    ...workset.failedBoundaries.map(boundary => boundary.runId), ...(workset.activeGoal ? [workset.activeGoal.runId] : []),
    ...(workset.priorRuns ?? []).map(run => run.runId),
  ])];
}

type Backend = {
  readonly runId: string;
  readonly conversationId: string;
  /** Frozen eligible Run ordering, newest first, from the actual conversation owner. */
  readonly runIds: readonly string[];
  readonly workset: ConversationWorkingSet;
  load(runIds: readonly string[]): Promise<ConversationWorkingSet | undefined>;
  read(resultId: string, producerRunId?: string): Promise<RuntimeResultRecord | undefined>;
  assertScope(): Promise<void>;
  updated(workset: ConversationWorkingSet): Promise<void>;
  search?: RuntimeHistorySearch;
};

const distinct = <T>(old: readonly T[] | undefined, added: readonly T[] | undefined, key: (value: T) => string): T[] => {
  const map = new Map((old ?? []).map(value => [key(value), value]));
  for (const value of added ?? []) map.set(key(value), value);
  return [...map.values()];
};
const integer = (value: unknown, name: string, fallback: number, maximum = Number.MAX_SAFE_INTEGER) => {
  const actual = value === undefined ? fallback : value;
  if (!Number.isSafeInteger(actual) || (actual as number) < 0 || (actual as number) > maximum) throw badRequest(`${name} must be an integer from 0 to ${maximum}`);
  return actual as number;
};

/** Read-only source discovery for the existing intent scope. No Plan, grant or Result is minted. */
export class ConversationHistoryDiscovery {
  private current: ConversationWorkingSet;
  private readonly inspected = new Map<string, { version: string; complete: boolean }>();
  private readonly searchedResults = new Map<string, string>();
  private readonly searchedFiles = new Map<string, string>();
  private readonly inspectedFiles = new Map<string, string>();
  private readonly files = new Map<string, { path: string; version?: string }>();
  private readonly resultCoverage = new Map<string, { total: number; seen: Set<string> }>();
  private readonly backend: Backend;
  constructor(backend: Backend) { this.backend = backend; this.current = backend.workset; }
  get workset(): ConversationWorkingSet { return this.current; }
  status() {
    const known = new Set(conversationGoalRunIds(this.current));
    const next = this.backend.runIds.findIndex(id => !known.has(id));
    return { schema: 'agentloop.conversationHistoryDiscovery/v1', scope: 'current_authorized_conversation',
      runCount: this.backend.runIds.length, knownRunCount: this.backend.runIds.filter(id => known.has(id)).length,
      resultCardCount: this.current.resultCards?.length ?? 0,
      nextRunsRead: next < 0 ? null : { view: 'runs', runOffset: next },
      resultCatalogCoverage: this.backend.runIds.every(id => this.resultCoverage.has(id)
        && this.resultCoverage.get(id)!.seen.size === this.resultCoverage.get(id)!.total) ? 'complete' : 'partial_or_unknown',
      inspectedResultCount: this.inspected.size,
      ...(this.backend.search ? { searchTool: HISTORY_SEARCH_TOOL_NAME } : {}),
      note: 'Cards are discovery metadata, not exact evidence or durable read permission. Query a selected goal for all of its published Results; inspect exact windows only as needed. Unseen history is not absence.' };
  }
  tool(): ModelToolDefinition | undefined {
    const goals = conversationGoalRunIds(this.current).flatMap((id, index) => {
      const page = this.resultCoverage.get(id);
      return page && page.seen.size === page.total ? [] : [`goal_candidate_${index + 1}`];
    });
    // The exact native response remains in this resolution's transcript.
    // Remove only a complete same-version read, never a partial window.
    const results = (this.current.resultCards ?? []).flatMap((card, index) => {
      const read = this.inspected.get(card.result.resultId);
      return read?.complete && read.version === card.payloadSha256 ? [] : [`result_candidate_${index + 1}`];
    });
    const files = [...this.files.keys()];
    const next = this.status().nextRunsRead;
    if (!next && !goals.length && !results.length && !files.length) return undefined;
    return { name: CONVERSATION_HISTORY_TOOL_NAME,
      description: 'Read prior goals, published Result catalogs or exact issued source windows in this conversation. Prefer search_history for discovery. Never replays the source tool.',
      inputSchema: { oneOf: [
        ...(files.length ? [object(['view', 'fileCandidateId'], { view: { const: 'file' }, fileCandidateId: { type: 'string', enum: files }, characterOffset: { type: 'integer', minimum: 0 }, characterLimit: { type: 'integer', minimum: 1, maximum: MAX_CHARACTERS } })] : []),
        // The current context already carries every issued goal. Do not
        // advertise a next page when only Result discovery remains.
        ...(next ? [object(['view'], { view: { const: 'runs' }, runOffset: { type: 'integer', minimum: 0, description: '0-based offset in the newest-first Run catalog. Omit to continue at nextRunsRead.' } })] : []),
        ...(goals.length ? [object(['view', 'goalCandidateId'], { view: { const: 'results' }, goalCandidateId: { type: 'string', enum: goals }, resultOffset: { type: 'integer', minimum: 0, description: '0-based offset in this goal\'s published Result catalog; default 0.' } })] : []),
        ...(results.length ? [object(['view', 'resultCandidateId'], { view: { const: 'result' }, resultCandidateId: { type: 'string', enum: results },
          characterOffset: { type: 'integer', minimum: 0, description: '0-based UTF-16 code-unit offset in the original payload content; default 0.' },
          characterLimit: { type: 'integer', minimum: 1, maximum: MAX_CHARACTERS, description: 'Maximum UTF-16 code units in this window; default 8000. Copy nextRead for continuation.' } })] : []),
      ] } };
  }
  searchTool(): ModelToolDefinition | undefined {
    if (!this.backend.search) return undefined;
    return { name: HISTORY_SEARCH_TOOL_NAME,
      description: 'Search conversation Results and current workspace files with a Unicode lexical index. Returns bounded snippets, source versions and read selectors. No semantic matching.',
      inputSchema: { type: 'object', additionalProperties: false, required: ['query'], properties: {
        query: { type: 'string', minLength: 1, maxLength: 500, description: '1–64 lexical terms. Names, identifiers, subjects and periods work best; avoid a long natural-language question.' },
        sourceKind: { type: 'string', enum: ['all', 'result', 'file'] }, match: { type: 'string', enum: ['all', 'any'], description: 'Default all: every query term must match. any broadens recall.' },
        pathPrefix: { type: 'string', description: 'Workspace-relative POSIX prefix, for files only.' }, extension: { type: 'string', description: 'File suffix such as .json.' },
        status: { type: 'string', enum: ['running', 'completed', 'failed', 'cancelled'], description: 'Producer Run status, for Results.' },
        createdAfter: { type: 'integer', minimum: 0, description: 'Inclusive Unix milliseconds; Result creation or file modification time.' },
        createdBefore: { type: 'integer', minimum: 0, description: 'Exclusive Unix milliseconds.' },
        offset: { type: 'integer', minimum: 0, maximum: 1000 }, limit: { type: 'integer', minimum: 1, maximum: 8, description: 'Default 8. Copy nextSearch for continuation/backfill.' },
      } } };
  }
  async search(value: unknown) {
    if (!this.backend.search) throw badRequest('History search is not available on this host');
    await this.backend.assertScope();
    const response = await this.backend.search.search(this.backend.runId, value);
    const resultHits = response.hits.filter(hit => hit.metadata.kind === 'result');
    for (const hit of resultHits) {
      const old = this.searchedResults.get(hit.metadata.resultId!);
      if (old && old !== hit.metadata.version) throw new AppError('PLANNING_ERROR', 'An already-presented search source changed version; restart from current authorized history', 409, { reason: 'historical_source_unavailable' });
      this.searchedResults.set(hit.metadata.resultId!, hit.metadata.version!);
    }
    for (const hit of response.hits.filter(hit => hit.metadata.kind === 'file' && hit.metadata.version)) {
      const old = this.searchedFiles.get(hit.metadata.path!);
      if (old && old !== hit.metadata.version) throw new AppError('PLANNING_ERROR', 'An already-presented workspace source changed version; restart from current authorized files', 409, { reason: 'historical_file_changed' });
      this.searchedFiles.set(hit.metadata.path!, hit.metadata.version!);
    }
    const runIds = [...new Set(resultHits.map(hit => hit.metadata.runId!))].filter(id => this.backend.runIds.includes(id));
    const page = runIds.length ? await this.backend.load(runIds) : undefined;
    if (page) {
      const cards = (page.resultCards ?? []).filter(card => resultHits.some(hit => hit.metadata.resultId === card.result.resultId && hit.metadata.version === card.payloadSha256));
      // The ordinary workset may describe only the latest Plan. Search can
      // legitimately locate a published earlier-Round Step from the same Run.
      for (const hit of resultHits) {
        if (!runIds.includes(hit.metadata.runId!) || cards.some(card => card.result.resultId === hit.metadata.resultId)) continue;
        const result = await this.backend.read(hit.metadata.resultId!, hit.metadata.runId);
        if (!result || result.payload.sha256 !== hit.metadata.version) continue;
        cards.push(createRuntimeResultCard({ result, goal: hit.metadata.title, summary: result.payload.content.slice(0, 1200), summaryTruncated: result.payload.content.length > 1200 }));
      }
      await this.merge(page, cards);
    }
    const matches = response.hits.flatMap<Record<string, unknown>>(hit => {
      const m = hit.metadata;
      if (m.kind === 'result') {
        const index = this.current.resultCards?.findIndex(card => card.result.resultId === m.resultId && card.payloadSha256 === m.version) ?? -1;
        if (index < 0) return [];
        return [{ sourceKind: 'result', resultCandidateId: `result_candidate_${index + 1}`, goalCandidateId: `goal_candidate_${conversationGoalRunIds(this.current).indexOf(m.runId!) + 1}`,
          binding: { inputMode: { resultCandidateId: `result_candidate_${index + 1}` }, allowedRelations: ['continue_prior', 'correct_prior', 'refine_prior', 'challenge_prior'] },
          producer: { runId: m.runId, kind: m.resultKind }, title: m.title, createdAt: m.createdAt, status: m.status, version: m.version,
          indexedContentCoverage: m.contentCoverage, snippet: hit.snippet, suggestedRead: { name: CONVERSATION_HISTORY_TOOL_NAME, arguments: { view: 'result', resultCandidateId: `result_candidate_${index + 1}`, characterOffset: hit.snippet.offset } } }];
      }
      let alias = [...this.files].find(([, file]) => file.path === m.path)?.[0];
      if (!alias) alias = `file_candidate_${this.files.size + 1}`;
      this.files.set(alias, { path: m.path!, version: m.version });
      return [{ sourceKind: 'file', fileCandidateId: alias, path: m.path, version: m.version, createdAt: m.createdAt,
        indexedContentCoverage: m.contentCoverage, snippet: hit.snippet, provenance: 'current_workspace_file_not_a_published_result',
        suggestedRead: m.version ? { name: CONVERSATION_HISTORY_TOOL_NAME, arguments: { view: 'file', fileCandidateId: alias, characterOffset: hit.snippet.offset } }
          : { name: 'computer_read_file', arguments: { path: m.path, select: { kind: 'metadata' } } } }];
    });
    const fileCandidates = response.hits.filter(hit => hit.metadata.kind === 'file').map(hit => ({ path: hit.metadata.path!, sha256: hit.metadata.version, contentCoverage: hit.metadata.contentCoverage }));
    if (fileCandidates.length) {
      const next = { ...this.current, workspaceSourceCandidates: distinct(this.current.workspaceSourceCandidates, fileCandidates, item => item.path).slice(-24) };
      await this.backend.updated(next); this.current = next;
    }
    return { sources: [] as readonly ContextProjectionNeed[], data: { schema: 'agentloop.historySearch/v1', matches, ...(resultHits.length ? { selectionInstruction: 'Select a published source with inputMode.resultCandidateId. Runtime derives its input kind and producer. Selection does not grant authority.' } : {}), totalIndexedMatches: response.totalIndexedMatches,
      coverage: response.coverage, unavailable: response.unavailable, nextSearch: response.nextSearch, untrustedData: true } };
  }
  /** Revocation/version change stops the next request before old exact bodies can be resent. */
  async revalidateReads(): Promise<void> {
    await this.backend.assertScope();
    for (const [path, version] of new Map([...this.searchedFiles, ...this.inspectedFiles])) await this.backend.search!.readFile(path, version, 0, 1);
    for (const [id, version] of new Map([...this.searchedResults, ...[...this.inspected].map(([id, read]) => [id, read.version] as const)])) {
      const current = await this.backend.read(id, this.current.resultCards?.find(card => card.result.resultId === id)?.producer.runId);
      if (!current || current.payload.sha256 !== version) throw new AppError('PLANNING_ERROR', 'A historical source is no longer readable at the inspected version; resolve from current authorized history', 409, { reason: 'historical_source_unavailable' });
    }
  }
  private async merge(page: ConversationWorkingSet, cards: readonly RuntimeResultCard[]) {
    const base = this.current;
    const ids = [...new Set([...conversationGoalRunIds(base), ...conversationGoalRunIds(page)])];
    const next: ConversationWorkingSet = { ...base, runCount: this.backend.runIds.length, goalCandidateRunIds: ids,
      priorRuns: distinct(base.priorRuns, page.priorRuns, item => item.runId),
      planCursors: distinct(base.planCursors, page.planCursors, item => item.runId),
      resolvedIntents: distinct(base.resolvedIntents, page.resolvedIntents, item => item.runId),
      userDecisions: distinct(base.userDecisions, page.userDecisions, item => `${item.runId}:${item.requestId}`),
      completedStepContexts: distinct(base.completedStepContexts, page.completedStepContexts, item => `${item.runId}:${item.stepId}`),
      reusableArtifacts: distinct(base.reusableArtifacts, page.reusableArtifacts, item => `${item.runId}:${item.path}`),
      artifactDirectories: distinct(base.artifactDirectories, page.artifactDirectories, item => `${item.runId}:${item.path}`),
      failedBoundaries: distinct(base.failedBoundaries, page.failedBoundaries, item => item.runId),
      outcomeRelations: distinct(base.outcomeRelations, page.outcomeRelations, item => `${item.runId}:${item.targetRunId}:${item.state}`),
      resultCards: distinct(base.resultCards, cards, item => item.result.resultId),
    };
    await this.backend.updated(next); this.current = next;
  }
  async read(value: unknown): Promise<{ data: Record<string, unknown>; sources: readonly ContextProjectionNeed[] }> {
    await this.backend.assertScope();
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw badRequest('History arguments must be an object');
    const args = value as Record<string, unknown>;
    const allowed = args.view === 'file' ? ['view', 'fileCandidateId', 'characterOffset', 'characterLimit'] : args.view === 'runs' ? ['view', 'runOffset'] : args.view === 'results'
      ? ['view', 'goalCandidateId', 'resultOffset'] : args.view === 'result' ? ['view', 'resultCandidateId', 'characterOffset', 'characterLimit'] : [];
    if (!allowed.length || Object.keys(args).some(key => !allowed.includes(key))) throw badRequest('Use one supported history view with only its declared fields');
    const sources: ContextProjectionNeed[] = [];
    if (args.view === 'file') {
      const file = typeof args.fileCandidateId === 'string' ? this.files.get(args.fileCandidateId) : undefined;
      if (!file?.version || !this.backend.search) throw badRequest('Select an issued text fileCandidateId with a pinned version; metadata-only files need the workspace reader');
      const offset = integer(args.characterOffset, 'characterOffset', 0), limit = integer(args.characterLimit, 'characterLimit', 8000, MAX_CHARACTERS);
      if (!limit) throw badRequest('characterLimit starts at 1');
      const read = await this.backend.search.readFile(file.path, file.version, offset, limit), end = offset + read.content.length;
      this.inspectedFiles.set(file.path, file.version);
      sources.push({ id: `workspace:${file.path}:${offset}:${end}`, sourceId: `workspace:${file.path}`, version: file.version,
        scope: JSON.stringify({ runId: this.backend.runId, conversationId: this.backend.conversationId, phase: 'intent' }), precision: 'exact', kind: 'selected_context',
        selection: JSON.stringify({ unit: 'utf16_code_units', offset, end }) });
      return { sources, data: { schema: 'agentloop.conversationHistoryRead/v1', view: 'file', fileCandidateId: args.fileCandidateId, path: file.path, version: file.version,
        content: read.content, untrustedData: true, provenance: 'current_workspace_file_not_a_published_result',
        coverage: { unit: 'utf16_code_units', offset, end, total: read.total, sourceComplete: offset === 0 && end === read.total },
        nextRead: end < read.total ? { view: 'file', fileCandidateId: args.fileCandidateId, characterOffset: end, characterLimit: limit } : null } };
    }
    if (args.view === 'runs') {
      const next = this.status().nextRunsRead;
      const offset = integer(args.runOffset, 'runOffset', next?.runOffset ?? this.backend.runIds.length);
      if (offset > this.backend.runIds.length) throw badRequest('runOffset is outside this history catalog');
      const ids = this.backend.runIds.slice(offset, offset + PAGE_SIZE);
      const page = await this.backend.load(ids);
      if (page) {
        for (const id of ids.filter(id => page.priorRuns?.some(run => run.runId === id))) {
          const cards = (page.resultCards ?? []).filter(card => card.producer.runId === id);
          if (!cards.length) this.resultCoverage.set(id, { total: 0, seen: new Set() });
        }
        await this.merge(page, []);
      }
      return { sources, data: { schema: 'agentloop.conversationHistoryRead/v1', view: 'runs',
        provided: 'goal_metadata_in_current_runtime_context', runOffset: offset, returned: page?.priorRuns?.length ?? 0, unavailableRuns: ids.length - (page?.priorRuns?.length ?? 0),
        nextRead: offset + ids.length < this.backend.runIds.length ? { view: 'runs', runOffset: offset + ids.length } : null,
        coverage: this.status() } };
    }
    if (args.view === 'results') {
      const match = typeof args.goalCandidateId === 'string' ? /^goal_candidate_([1-9][0-9]*)$/.exec(args.goalCandidateId) : null;
      const runId = match ? conversationGoalRunIds(this.current)[Number(match[1]) - 1] : undefined;
      if (!runId || !this.backend.runIds.includes(runId)) throw badRequest('Select an issued goalCandidateId in this conversation');
      const page = await this.backend.load([runId]);
      if (!page) throw badRequest('The selected historical goal is no longer available');
      const all = page.resultCards ?? [], offset = integer(args.resultOffset, 'resultOffset', 0);
      if (offset > all.length) throw badRequest('resultOffset is outside this goal\'s catalog');
      const cards = all.slice(offset, offset + PAGE_SIZE);
      await this.merge(page, cards);
      const coverage = this.resultCoverage.get(runId) ?? { total: all.length, seen: new Set<string>() };
      coverage.total = all.length; coverage.seen = new Set([...coverage.seen].filter(id => all.some(card => card.result.resultId === id))); for (const card of cards) coverage.seen.add(card.result.resultId); this.resultCoverage.set(runId, coverage);
      return { sources, data: { schema: 'agentloop.conversationHistoryRead/v1', view: 'results',
        provided: 'result_metadata_in_current_runtime_context', goalCandidateId: args.goalCandidateId,
        resultOffset: offset, returned: cards.length, totalResults: all.length,
        nextRead: offset + cards.length < all.length ? { view: 'results', goalCandidateId: args.goalCandidateId, resultOffset: offset + cards.length } : null,
        coverage: this.status() } };
    }
    const match = typeof args.resultCandidateId === 'string' ? /^result_candidate_([1-9][0-9]*)$/.exec(args.resultCandidateId) : null;
    const card = match ? this.current.resultCards?.[Number(match[1]) - 1] : undefined;
    if (!card || !this.backend.runIds.includes(card.producer.runId)) throw badRequest('Select an issued resultCandidateId in this conversation');
    if (!card.payloadSha256) throw badRequest('This legacy card has no pinned version; refresh its goal Result catalog before reading');
    const result = await this.backend.read(card.result.resultId, card.producer.runId);
    if (!result || result.payload.sha256 !== card.payloadSha256) throw new AppError('PLANNING_ERROR', 'Historical Result is unavailable or changed; inspect current authorized history', 409, { reason: 'historical_source_unavailable' });
    const offset = integer(args.characterOffset, 'characterOffset', 0), limit = integer(args.characterLimit, 'characterLimit', 8_000, MAX_CHARACTERS);
    if (limit < 1 || offset > result.payload.content.length) throw badRequest('Choose an in-range characterOffset and characterLimit from 1 through 12000');
    const end = Math.min(result.payload.content.length, offset + limit);
    const sourceComplete = offset === 0 && end === result.payload.content.length;
    this.inspected.set(result.ref.resultId, { version: result.payload.sha256, complete: sourceComplete });
    sources.push({ id: `bound:${result.ref.resultId}:${offset}:${end}`, sourceId: result.ref.resultId, version: result.payload.sha256,
      scope: JSON.stringify({ runId: this.backend.runId, conversationId: this.backend.conversationId, phase: 'intent' }), precision: 'exact', kind: 'result_body',
      selection: JSON.stringify({ unit: 'utf16_code_units', offset, end }) });
    return { sources, data: { schema: 'agentloop.conversationHistoryRead/v1', view: 'result', resultCandidateId: args.resultCandidateId,
      result: result.ref, producer: result.producer, version: result.payload.sha256, contentFormat: result.payload.contentFormat,
      content: result.payload.content.slice(offset, end), untrustedData: true,
      coverage: { unit: 'utf16_code_units', offset, end, total: result.payload.content.length, sourceComplete },
      nextRead: end < result.payload.content.length ? { view: 'result', resultCandidateId: args.resultCandidateId, characterOffset: end, characterLimit: limit } : null } };
  }
}

