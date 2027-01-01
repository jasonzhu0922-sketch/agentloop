import { objectJsonSchema as object } from "../shared/json-schema.ts";
import { validHistoryPath } from "./history-search-index.ts";
import type { ComputerExecutor } from "../computer/computer-executor.ts";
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

import { conversationGoalRunIds, hasCompleteResultCatalog } from "./conversation-goals.ts";
export { conversationGoalRunIds } from "./conversation-goals.ts";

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
  workspace?: ComputerExecutor;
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
  // Only ranges still represented in this discovery transcript. Never a grant or a durable read receipt.
  private readonly windows = new Map<string, { start: number; end: number }[]>();
  private readonly folders = new Map<string, string | undefined>([["", undefined]]);
  private readonly directoryVersions = new Map<string, string>();
  private readonly searchFacts = new Set<string>();
  private readonly backend: Backend;

  private cover(key: string, start: number, end: number, total: number) {
    const previous = this.windows.get(key);
    const ranges = [...previous ?? [], { start, end }].sort((a, b) => a.start - b.start);
    const merged: typeof ranges = [];
    for (const range of ranges) {
      const last = merged.at(-1);
      if (last && last.end >= range.start) last.end = Math.max(last.end, range.end);
      else merged.push({ ...range });
    }
    const size = (items: typeof ranges) => items.reduce((sum, item) => sum + item.end - item.start, 0);
    const delta = size(merged) - size(previous ?? []);
    this.windows.set(key, merged);
    return { added: delta, advanced: delta > 0 || (!previous && total === 0),
      complete: merged.length === 1 && merged[0].start === 0 && merged[0].end === total };
  }

  private completeFile(id: string, version: string) {
    return this.inspectedFiles.has(this.files.get(id)!.path) && this.windows.has(JSON.stringify(["complete", id, version]));
  }
  constructor(backend: Backend) {
    this.backend = backend;
    this.current = backend.workset;
    if (backend.workspace) for (const file of this.current.workspaceSourceCandidates ?? []) {
      if (file.fileCandidateId) this.files.set(file.fileCandidateId, { path: file.path, version: file.sha256 });
    }
  }

  private issueFile(path: string, version?: string) {
    const old = [...this.files].find(([, item]) => item.path === path);
    if (old && version && old[1].version && old[1].version !== version) throw new AppError("CONFLICT", "Workspace file version changed", 409);
    let index = this.files.size + 1;
    while (this.files.has("file_candidate_" + index)) index++;
    const id = old?.[0] ?? "file_candidate_" + index;
    this.files.set(id, { path, version: version ?? old?.[1].version });
    return id;
  }

  async bindFile(fileCandidateId: string) {
    await this.backend.assertScope();
    const selected = this.files.get(fileCandidateId);
    if (!selected || !this.backend.workspace || !validHistoryPath(selected.path)) throw badRequest("Select an authorized workspace file");
    const current = await this.backend.workspace.inspectFile(selected.path);
    if (current.path !== selected.path || selected.version && selected.version !== current.sha256)
      throw new AppError("CONFLICT", "Selected workspace file changed before binding", 409);
    return { path: selected.path, sha256: current.sha256, bytes: current.bytes };
  }
  async bindFiles(items: readonly { id: string; quote?: string; editTargets?: readonly string[] }[]) {
    return Promise.all(items.map(async item => ({ kind: "workspace_file" as const,
      ...await this.bindFile(item.id), ...(item.quote && { quote: item.quote }), ...(item.editTargets && { editTargets: item.editTargets }) })));
  }

  get workset(): ConversationWorkingSet { return this.current; }
  status() {
    const known = new Set(conversationGoalRunIds(this.current));
    const next = this.backend.runIds.findIndex(id => !known.has(id));
    return { schema: 'agentloop.conversationHistoryDiscovery/v1', scope: 'current_authorized_conversation',
      runCount: this.backend.runIds.length, knownRunCount: this.backend.runIds.filter(id => known.has(id)).length,
      resultCardCount: this.current.resultCards?.length ?? 0,
      nextRunsRead: next < 0 ? null : { view: 'runs', runOffset: next },
      resultCatalogCoverage: this.backend.runIds.every(id => hasCompleteResultCatalog(this.current, id)) ? 'complete' : 'partial_or_unknown',
      inspectedResultCount: this.inspected.size, incompleteArtifactGoals: this.pendingArtifacts(),
      ...(this.backend.search ? { searchTool: HISTORY_SEARCH_TOOL_NAME } : {}),
      note: 'Cards are discovery metadata, not exact evidence or durable read permission. Query a selected goal for all of its published Results; inspect exact windows only as needed. Unseen history is not absence.' };
  }
  private pendingArtifacts() {
    return conversationGoalRunIds(this.current).flatMap((id, index) => {
      const count = this.current.artifactCounts?.[id];
      const directoryCount = this.current.directoryCounts?.[id] ?? 0;
      const knownDirectories = this.current.artifactDirectories?.filter(dir => dir.runId === id).length ?? 0;
      const available = this.current.reusableArtifacts.filter(file => file.runId === id && file.deliveryRole === "final").length;
      return directoryCount > knownDirectories || count !== undefined && count > available ? ["goal_candidate_" + (index + 1)] : [];
    });
  }
  tool(): ModelToolDefinition | undefined {
    const goals = conversationGoalRunIds(this.current).flatMap((id, index) => {
      return hasCompleteResultCatalog(this.current, id) ? [] : [`goal_candidate_${index + 1}`];
    });
    // The exact native response remains in this resolution's transcript.
    // Remove only a complete same-version read, never a partial window.
    const results = (this.current.resultCards ?? []).flatMap((card, index) => {
      if (card.kind === "tool") return []; // A committed read requires a selected and admitted consumer.
      const read = this.inspected.get(card.result.resultId);
      return read?.complete && read.version === card.payloadSha256 ? [] : [`result_candidate_${index + 1}`];
    });
    const files = [...this.files].flatMap(([id, file]) => file.version && this.backend.search && !this.completeFile(id, file.version) ? [id] : []);
    const next = this.status().nextRunsRead;
    const artifacts = this.pendingArtifacts();
    if (!(this.backend.workspace && this.folders.size) && !next && !goals.length && !results.length && !files.length && !artifacts.length) return undefined;
    return { name: CONVERSATION_HISTORY_TOOL_NAME,
      description: 'Read prior goals, published Result catalogs or exact issued source windows in this conversation. Prefer search_history for discovery. Never replays the source tool.',
      inputSchema: { oneOf: [
        ...(this.backend.workspace ? [...this.folders].map(([directory, cursor]) =>
          object(["view", ...(directory ? ["directory"] : []), ...(cursor ? ["cursor"] : [])], {
            view: { const: "workspace" }, directory: { const: directory },
            ...(cursor ? { cursor: { const: cursor } } : {}),
          })) : []),
        ...(artifacts.length ? [object(['view', 'goalCandidateId'], { view: { const: 'artifacts' },
          goalCandidateId: { type: 'string', enum: artifacts }, artifactOffset: { type: 'integer', minimum: 0 } })] : []),
        ...(files.length ? [object(['view', 'fileCandidateId'], { view: { const: 'file' }, fileCandidateId: { type: 'string', enum: files }, characterOffset: { type: 'integer', minimum: 0 }, characterLimit: { type: 'integer', minimum: 1, maximum: MAX_CHARACTERS } })] : []),
        // The current context already carries every issued goal. Do not
        // advertise a next page when only Result discovery remains.
        ...(next ? [object(['view'], { view: { const: 'runs' }, runOffset: { type: 'integer', minimum: 0, description: '0-based offset in the newest-first Run catalog. Omit to continue at nextRunsRead.' } })] : []),
        ...(goals.length ? [object(['view', 'goalCandidateId'], { view: { const: 'results' }, goalCandidateId: { type: 'string', enum: goals }, resultOffset: { type: 'integer', minimum: 0, description: '0-based offset in this goal\'s published Result catalog. Omit to start at the first uncovered member.' } })] : []),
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
      // A partial page may lack the indexed publication. Reauthorize its exact identity.
      for (const hit of resultHits) {
        if (!runIds.includes(hit.metadata.runId!) || cards.some(card => card.result.resultId === hit.metadata.resultId)) continue;
        const result = await this.backend.read(hit.metadata.resultId!, hit.metadata.runId);
        if (!result || result.payload.sha256 !== hit.metadata.version) continue;
        cards.push(createRuntimeResultCard({ result, goal: hit.metadata.title, summary: result.payload.content.slice(0, 1200), summaryTruncated: result.payload.content.length > 1200 }));
      }
      await this.merge({ ...page, reusableArtifacts: [], artifactDirectories: [] }, cards);
    }
    const matches = response.hits.flatMap<Record<string, unknown>>(hit => {
      const m = hit.metadata;
      if (m.kind === 'result') {
        const index = this.current.resultCards?.findIndex(card => card.result.resultId === m.resultId && card.payloadSha256 === m.version) ?? -1;
        if (index < 0) return [];
        return [{ sourceKind: 'result', resultCandidateId: `result_candidate_${index + 1}`, goalCandidateId: `goal_candidate_${conversationGoalRunIds(this.current).indexOf(m.runId!) + 1}`,
          id: "result_candidate_" + (index + 1),
          producer: { runId: m.runId, kind: m.resultKind }, title: m.title, createdAt: m.createdAt, status: m.status, version: m.version,
          indexedContentCoverage: m.contentCoverage, snippet: hit.snippet, suggestedRead: { name: CONVERSATION_HISTORY_TOOL_NAME, arguments: { view: 'result', resultCandidateId: `result_candidate_${index + 1}`, characterOffset: hit.snippet.offset } } }];
      }
      const alias = this.issueFile(m.path!, m.version);
      return [{ sourceKind: 'file', fileCandidateId: alias, path: m.path, version: m.version, createdAt: m.createdAt,
        indexedContentCoverage: m.contentCoverage, snippet: hit.snippet, provenance: 'current_workspace_file_not_a_published_result',
        suggestedRead: m.version ? { name: CONVERSATION_HISTORY_TOOL_NAME, arguments: { view: 'file', fileCandidateId: alias, characterOffset: hit.snippet.offset } }
          : { name: 'computer_read_file', arguments: { path: m.path, select: { kind: 'metadata' } } } }];
    });
    const fileCandidates = response.hits.filter(hit => hit.metadata.kind === 'file').map(hit => ({ fileCandidateId: this.issueFile(hit.metadata.path!, hit.metadata.version), path: hit.metadata.path!, sha256: hit.metadata.version, contentCoverage: hit.metadata.contentCoverage }));
    if (fileCandidates.length) {
      const next = { ...this.current, workspaceSourceCandidates: distinct(this.current.workspaceSourceCandidates, fileCandidates, item => item.path) };
      await this.backend.updated(next); this.current = next;
    }
    const before = this.searchFacts.size;
    for (const hit of response.hits) {
      const { kind, resultId, path, version } = hit.metadata;
      this.searchFacts.add(JSON.stringify([kind, resultId, path, version, hit.snippet.offset, hit.snippet.end]));
    }
    if (!response.hits.length) this.searchFacts.add(JSON.stringify(["empty", response.coverage, response.unavailable]));
    const added = this.searchFacts.size - before;
    return { sources: [] as readonly ContextProjectionNeed[], data: { schema: 'agentloop.historySearch/v1', added,
      alreadyCovered: !added, matches: added ? matches : [], totalIndexedMatches: response.totalIndexedMatches,
      coverage: response.coverage, unavailable: response.unavailable, nextSearch: response.nextSearch, untrustedData: true } };
  }
  /** Recheck before resending exact content and before accepting the resulting decision. */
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
      artifactCounts: { ...base.artifactCounts, ...page.artifactCounts },
      directoryCounts: { ...base.directoryCounts, ...page.directoryCounts },
      reusableArtifacts: distinct(base.reusableArtifacts, page.reusableArtifacts, item => JSON.stringify([item.runId, item.path, item.sha256])),
      artifactDirectories: distinct(base.artifactDirectories, page.artifactDirectories, item => JSON.stringify([item.runId, item.path, item.directoryVersion])),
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
    if (args.view === "workspace") {
      const directory = args.directory === "." || args.directory === undefined ? "" : args.directory;
      if (!this.backend.workspace || Object.keys(args).some(key => !["view", "directory", "cursor"].includes(key))
        || typeof directory !== "string" || directory && !validHistoryPath(directory)
        || args.cursor !== undefined && typeof args.cursor !== "string") throw badRequest("Select an authorized conversation folder");
      const page = await this.backend.workspace.directoryPage(directory || ".", args.cursor, 200, validHistoryPath);
      const last = this.directoryVersions.get(directory);
      const range = this.cover(JSON.stringify(["directory", directory, page.version]), page.offset,
        page.offset + page.entries.length, page.total);
      if (!range.advanced) return { sources: [], data: { view: "workspace", version: page.version,
        alreadyCovered: true, added: 0, complete: range.complete } };
      if (last && last !== page.version) {
        // A directory revision invalidates its listing, never a pinned file's byte version.
        for (const path of this.folders.keys()) if (!directory || path.startsWith(directory + "/")) this.folders.delete(path);
      }
      this.directoryVersions.set(directory, page.version);
      if (page.nextCursor) this.folders.set(directory, page.nextCursor);
      else this.folders.delete(directory);
      const added: NonNullable<ConversationWorkingSet["workspaceSourceCandidates"]>[number][] = [];
      const entries = page.entries.map(item => {
        const path = directory ? directory + "/" + item.name : item.name;
        if (item.type === "directory" && validHistoryPath(path) && !this.directoryVersions.has(path)) this.folders.set(path, undefined);
        if (item.type !== "file" || !validHistoryPath(path)) return item;
        const fileCandidateId = this.issueFile(path);
        const prior = this.current.workspaceSourceCandidates?.find(candidate => candidate.path === path);
        added.push(prior ?? { fileCandidateId, path, contentCoverage: "metadata_only" });
        return { ...item, id: fileCandidateId };
      });
      // Keep the active page selectable. Issued IDs are never reassigned.
      const next = { ...this.current, workspaceSourceCandidates: distinct(this.current.workspaceSourceCandidates, added, item => item.path) };
      await this.backend.updated(next);
      this.current = next;
      return { sources: [], data: { schema: "agentloop.conversationHistoryRead/v1", view: "workspace", directory, entries,
        total: page.total, offset: page.offset, added: range.added, complete: range.complete, version: page.version,
        nextRead: page.nextCursor ? { view: "workspace", directory, cursor: page.nextCursor } : null } };
    }
    const allowed = args.view === 'artifacts' ? ['view', 'goalCandidateId', 'artifactOffset'] : args.view === 'file' ? ['view', 'fileCandidateId', 'characterOffset', 'characterLimit'] : args.view === 'runs' ? ['view', 'runOffset'] : args.view === 'results'
      ? ['view', 'goalCandidateId', 'resultOffset'] : args.view === 'result' ? ['view', 'resultCandidateId', 'characterOffset', 'characterLimit'] : [];
    if (!allowed.length || Object.keys(args).some(key => !allowed.includes(key))) throw badRequest('Use one supported history view with only its declared fields');
    const sources: ContextProjectionNeed[] = [];
    if (args.view === 'file') {
      const file = typeof args.fileCandidateId === 'string' ? this.files.get(args.fileCandidateId) : undefined;
      if (!file?.version || !this.backend.search) throw badRequest('Select an issued text fileCandidateId with a pinned version; metadata-only files need the workspace reader');
      const offset = integer(args.characterOffset, 'characterOffset', 0), limit = integer(args.characterLimit, 'characterLimit', 8000, MAX_CHARACTERS);
      if (!limit) throw badRequest('characterLimit starts at 1');
      const read = await this.backend.search.readFile(file.path, file.version, offset, limit), end = offset + read.content.length;
      const range = this.cover(JSON.stringify(["file", args.fileCandidateId, file.version]), offset, end, read.total);
      if (!range.advanced) return { sources, data: { view: "file", alreadyCovered: true, added: 0 } };
      if (range.complete) this.windows.set(JSON.stringify(["complete", args.fileCandidateId, file.version]), []);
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
      const known = new Set(conversationGoalRunIds(this.current));
      const page = await this.backend.load(ids);
      if (page) {
        await this.merge({ ...page, reusableArtifacts: [], artifactDirectories: [] }, []);
      }
      return { sources, data: { schema: 'agentloop.conversationHistoryRead/v1', view: 'runs',
        provided: 'goal_metadata_in_current_runtime_context', runOffset: offset, alreadyCovered: !ids.some(id => !known.has(id) && page?.priorRuns?.some(run => run.runId === id)), returned: page?.priorRuns?.length ?? 0, unavailableRuns: ids.length - (page?.priorRuns?.length ?? 0),
        nextRead: offset + ids.length < this.backend.runIds.length ? { view: 'runs', runOffset: offset + ids.length } : null,
        coverage: this.status() } };
    }
    if (args.view === 'results' || args.view === 'artifacts') {
      const match = typeof args.goalCandidateId === 'string' ? /^goal_candidate_([1-9][0-9]*)$/.exec(args.goalCandidateId) : null;
      const runId = match ? conversationGoalRunIds(this.current)[Number(match[1]) - 1] : undefined;
      if (!runId || !this.backend.runIds.includes(runId)) throw badRequest('Select an issued goalCandidateId in this conversation');
      const page = await this.backend.load([runId]);
      if (!page) throw badRequest('The selected historical goal is no longer available');
      if (args.view === 'artifacts') {
        if (!this.pendingArtifacts().includes(String(args.goalCandidateId))) throw badRequest("Select an incomplete artifact catalog");
        const all = [
          ...page.reusableArtifacts.filter(a => a.runId === runId && a.deliveryRole === "final"),
          ...(page.artifactDirectories ?? []).filter(a => a.runId === runId),
        ].sort((a, b) => a.path.localeCompare(b.path, "en") || (a.sha256 ?? "").localeCompare(b.sha256 ?? ""));
        const unseen = () => all.findIndex(item => "fileCount" in item
          ? !this.current.artifactDirectories?.some(d => d.runId === runId && d.path === item.path && d.directoryVersion === item.directoryVersion)
          : !this.current.reusableArtifacts.some(f => f.runId === runId && f.path === item.path && f.sha256 === item.sha256));
        const before = this.current;
        const offset = integer(args.artifactOffset, "artifactOffset", Math.max(0, unseen()));
        if (offset > all.length) throw badRequest("artifactOffset outside this goal");
        const files = all.slice(offset, offset + PAGE_SIZE);
        await this.merge({ ...page, reusableArtifacts: files.filter(item => "reusable" in item),
          artifactDirectories: files.filter(item => "fileCount" in item) }, []);
        const missing = unseen();
        return { sources, data: { schema: 'agentloop.conversationHistoryRead/v1', view: 'artifacts',
          goalCandidateId: args.goalCandidateId, offset, alreadyCovered: before.reusableArtifacts.length === this.current.reusableArtifacts.length &&
            (before.artifactDirectories?.length ?? 0) === (this.current.artifactDirectories?.length ?? 0), returned: files.length, total: all.length,
          complete: missing < 0,
          nextRead: missing >= 0 ? { view: 'artifacts', goalCandidateId: args.goalCandidateId, artifactOffset: missing } : null,
          provided: 'file_metadata_in_current_runtime_context', coverage: this.status() } };
      }
      const all = (page.resultCards ?? []).filter(card => card.producer.runId === runId);
      const known = () => new Map((this.current.resultCards ?? []).map(card => [card.result.resultId, card.payloadSha256]));
      const missing = () => {
        const visible = known();
        return all.findIndex(card => !visible.has(card.result.resultId) || visible.get(card.result.resultId) !== card.payloadSha256);
      };
      const offset = integer(args.resultOffset, 'resultOffset', Math.max(0, missing()));
      if (offset > all.length) throw badRequest("resultOffset is outside this goal's catalog");
      const cards = all.slice(offset, offset + PAGE_SIZE);
      const before = known();
      const complete = hasCompleteResultCatalog(this.current, runId);
      await this.merge({ ...page, reusableArtifacts: [], artifactDirectories: [] }, cards);
      const advanced = cards.some(c => !before.has(c.result.resultId) || before.get(c.result.resultId) !== c.payloadSha256)
        || !complete && hasCompleteResultCatalog(this.current, runId);
      const next = missing();
      return { sources, data: { schema: 'agentloop.conversationHistoryRead/v1', view: 'results',
        provided: 'result_metadata_in_current_runtime_context', goalCandidateId: args.goalCandidateId,
        resultOffset: offset, alreadyCovered: !advanced, returned: cards.length, totalResults: all.length,
        nextRead: next >= 0 ? { view: 'results', goalCandidateId: args.goalCandidateId, resultOffset: next } : null,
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
    const range = this.cover(JSON.stringify(["result", result.ref.resultId, result.payload.sha256]), offset, end, result.payload.content.length);
    if (!range.advanced) return { sources, data: { view: "result", alreadyCovered: true, added: 0 } };
    this.inspected.set(result.ref.resultId, { version: result.payload.sha256, complete: range.complete });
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

