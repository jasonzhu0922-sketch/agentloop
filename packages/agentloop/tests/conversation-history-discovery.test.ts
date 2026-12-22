import { resultCatalogVersion } from "../src/runtime/conversation-goals.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import assert from 'node:assert/strict';
import test from 'node:test';
import { ConversationHistoryDiscovery, conversationGoalRunIds } from '../src/runtime/conversation-history-discovery.ts';
import { createRuntimeResult, createRuntimeResultCard, parseRuntimeResultCard } from '../src/runtime/runtime-result.ts';
import type { ConversationWorkingSet } from '../src/planning/contracts.ts';

const workset = (ids: readonly string[], cards: ConversationWorkingSet['resultCards'] = []): ConversationWorkingSet => ({
  schema: 'conversation.workset/v1', conversationId: 'chat', runCount: ids.length,
  priorRuns: ids.map(runId => ({ runId, input: `objective ${runId}`, status: 'completed' })),
  planCursors: [], failedBoundaries: [], reusableArtifacts: [], resultCards: cards,
  recommendedCapabilities: { skillIds: [], capabilityIds: [] },
});
const result = (runId: string, content = 'exact value') => createRuntimeResult({ kind: 'run', producer: { runId }, value: content, publication: { status: 'published' } });
const card = (r: ReturnType<typeof result>) => createRuntimeResultCard({ result: r, goal: 'prior objective', summary: r.payload.content.slice(0, 1200), summaryTruncated: r.payload.content.length > 1200 });

function fixture(ids: string[], records: ReturnType<typeof result>[], initial = workset(ids.slice(0, 8))) {
  let allowed = true, unavailable: string[] = [];
  const store = new Map(records.map(r => [r.ref.resultId, r]));
  let persisted = initial;
  const discovery = new ConversationHistoryDiscovery({ runId: 'consumer', conversationId: 'chat', runIds: ids, workset: initial,
    assertScope: async () => { if (!allowed) throw new Error('revoked'); },
    load: async selected => {
      const page = workset(selected.filter(id => !unavailable.includes(id)),
        records.filter(r => selected.includes(r.producer.runId) && !unavailable.includes(r.producer.runId)).map(card));
      return { ...page, priorRuns: page.priorRuns!.map(run => ({ ...run,
        resultCatalogVersion: resultCatalogVersion(page.resultCards!.filter(c => c.producer.runId === run.runId)) })) };
    },
    read: async id => allowed ? store.get(id) : undefined, updated: async value => { persisted = value; },
  });
  return { discovery, store, revoke: () => { allowed = false; }, unavailable: (ids: string[]) => { unavailable = ids; }, persisted: () => persisted };
}

test('older goals append stable aliases, do not become adopted goals, and metadata reads contain no bodies', async () => {
  const ids = Array.from({ length: 19 }, (_, i) => `run-${i}`);
  const initial = workset(ids.slice(0, 8));
  const f = fixture(ids, [result('run-17', 'private exact body')], initial);
  const first = await f.discovery.read({ view: 'runs' });
  assert.equal(first.data.returned, 8);
  assert.deepEqual((first.data.nextRead), { view: 'runs', runOffset: 16 });
  await f.discovery.read(first.data.nextRead);
  assert.deepEqual(conversationGoalRunIds(f.discovery.workset).slice(0, 8), ids.slice(0, 8));
  assert.equal(conversationGoalRunIds(f.discovery.workset).length, 19);
  assert.equal(f.discovery.workset.activeGoal, initial.activeGoal);
  assert.deepEqual(f.discovery.workset.recommendedCapabilities, initial.recommendedCapabilities);
  assert.equal(f.discovery.workset.resultCards!.length, 0);
  assert.doesNotMatch(JSON.stringify(first.data), /private exact body|objective run/);
  assert.equal(f.persisted(), f.discovery.workset);
  assert.equal(f.discovery.status().nextRunsRead, null);
  assert.equal(f.discovery.status().resultCatalogCoverage, 'partial_or_unknown');
});

test('a selected goal lists every published Result over multiple pages', async () => {
  const records = Array.from({ length: 19 }, (_, i) => result('run', `value-${i}`));
  const f = fixture(['run'], records);
  let args: any = { view: 'results', goalCandidateId: 'goal_candidate_1' };
  do { const page = await f.discovery.read(args); args = page.data.nextRead; } while (args);
  assert.equal(f.discovery.workset.resultCards!.length, 19);
  assert.equal(f.discovery.status().resultCatalogCoverage, 'complete');
  assert.deepEqual(f.discovery.workset.resultCards!.map(c => c.result), records.map(r => r.ref));
});

test('exact UTF-16 windows preserve whitespace, JSON representation and falsy values with source scope', async () => {
  const content = '  { "zero":0,"flag":false,"empty":null }\n' + '目录 '.repeat(500) + '\ud83d\ude00 marker-after-summary\n  ';
  const r = result('run', content), f = fixture(['run'], [r], workset(['run'], [card(r)]));
  let args: any = { view: 'result', resultCandidateId: 'result_candidate_1', characterLimit: 101 };
  let all = '', count = 0;
  do {
    const page = await f.discovery.read(args); const coverage = page.data.coverage as any;
    assert.equal(coverage.sourceComplete, false);
    assert.equal(page.data.version, r.payload.sha256);
    assert.equal(page.sources[0].sourceId, r.ref.resultId);
    assert.equal(page.sources[0].version, r.payload.sha256);
    assert.deepEqual(JSON.parse(page.sources[0].scope!), { runId: 'consumer', conversationId: 'chat', phase: 'intent' });
    assert.deepEqual(JSON.parse(page.sources[0].selection!), { unit: 'utf16_code_units', offset: coverage.offset, end: coverage.end });
    all += page.data.content; count++; args = page.data.nextRead;
  } while (args);
  assert.equal(all, content); assert.ok(count > 8);
  assert.equal(f.discovery.workset.resultCards![0].result.resultId, r.ref.resultId);
  assert.equal(f.discovery.status().inspectedResultCount, 1);
  await f.discovery.revalidateReads();
  f.store.set(r.ref.resultId, { ...r, payload: { ...r.payload, sha256: 'a'.repeat(64) } });
  await assert.rejects(() => f.discovery.revalidateReads(), /no longer readable/);
  f.revoke(); await assert.rejects(() => f.discovery.revalidateReads(), /revoked/);
});

test('legacy cards require a pinned catalog refresh; invalid and arbitrary selectors cannot read', async () => {
  const r = result('run'), legacy = { ...card(r), payloadSha256: undefined };
  assert.equal(parseRuntimeResultCard(legacy)?.payloadSha256, undefined);
  assert.equal(parseRuntimeResultCard(card(r))?.payloadSha256, r.payload.sha256);
  assert.equal(parseRuntimeResultCard({ ...card(r), payloadSha256: 'bad' }), undefined);
  const f = fixture(['run'], [r], workset(['run'], [legacy]));
  await assert.rejects(() => f.discovery.read({ view: 'result', resultCandidateId: 'result_candidate_1' }), /pinned version/);
  for (const args of [null, [], 'scalar', { view: 'result', resultCandidateId: r.ref.resultId }, { view: 'results', goalCandidateId: 'foreign' }, { view: 'runs', runOffset: -1 }, { view: 'runs', extra: 'no' }])
    await assert.rejects(() => f.discovery.read(args));
  await f.discovery.read({ view: 'results', goalCandidateId: 'goal_candidate_1' });
  assert.equal((await f.discovery.read({ view: 'result', resultCandidateId: 'result_candidate_1' })).data.content, r.payload.content);
});

test('unavailable Run coverage stays unknown rather than proving an empty Result catalog', async () => {
  const f = fixture(['known', 'unavailable'], [], workset(['known']));
  f.unavailable(['unavailable']);
  const page = await f.discovery.read({ view: 'runs' });
  assert.equal(page.data.unavailableRuns, 1);
  assert.equal(f.discovery.status().resultCatalogCoverage, 'partial_or_unknown');
  assert.notEqual(f.discovery.status().nextRunsRead, null);
});

test('persisted alias ordering survives older Plan discovery and reopen, while reads reauthorize', async () => {
  const r = result('old'), initial = workset(['recent']);
  const page: ConversationWorkingSet = { ...workset(['old'], [card(r)]), activeGoal: { runId: 'old', goal: 'unfinished old goal', status: 'failed', unfinished: true },
    planCursors: [{ runId: 'old', planId: 'old-plan', input: 'old', goal: 'old', status: 'failed', selectedSkillIds: [], steps: [] }] };
  let persisted = initial, allowed = true;
  const backend = { runId: 'consumer', conversationId: 'chat', runIds: ['recent', 'old'], workset: initial,
    load: async () => page, read: async () => allowed ? r : undefined,
    assertScope: async () => {}, updated: async (next: ConversationWorkingSet) => { persisted = next; } };
  const first = new ConversationHistoryDiscovery(backend);
  await first.read({ view: 'runs' });
  assert.deepEqual(conversationGoalRunIds(first.workset), ['recent', 'old']);
  assert.equal(first.workset.activeGoal, undefined);
  await first.read({ view: 'results', goalCandidateId: 'goal_candidate_2' });
  const reopened = new ConversationHistoryDiscovery({ ...backend, workset: JSON.parse(JSON.stringify(persisted)) });
  assert.deepEqual(conversationGoalRunIds(reopened.workset), ['recent', 'old']);
  assert.equal((await reopened.read({ view: 'result', resultCandidateId: 'result_candidate_1' })).data.content, r.payload.content);
  allowed = false;
  await assert.rejects(() => reopened.revalidateReads(), /no longer readable/);
});

test('an exhausted goal catalog drops only the runs selector', async () => {
  const f = fixture(['old'], [result('old')], workset([]));
  const views = () => (f.discovery.tool()!.inputSchema.oneOf as any[]).map(branch => branch.properties.view.const);
  assert.deepEqual(views(), ['runs']);
  await f.discovery.read({ view: 'runs' });
  assert.equal(f.discovery.status().nextRunsRead, null);
  assert.ok(!views().includes('runs'));
  assert.ok(views().includes('results'));
  await f.discovery.read({ view: 'results', goalCandidateId: 'goal_candidate_1' });
  assert.ok(views().includes('result'));
  assert.ok(!views().includes('results'));
  const selector = { view: 'result', resultCandidateId: 'result_candidate_1' };
  await f.discovery.read({ ...selector, characterLimit: 1 });
  assert.ok(views().includes('result'));
  await f.discovery.read(selector);
  assert.equal(f.discovery.tool(), undefined);
  f.revoke();
  await assert.rejects(f.discovery.revalidateReads(), /revoked/);
});

for (const change of ["scope", "version"]) test("history changes during resolution invalidate the pending response: " + change, async () => {
  const { decideConversationWork } = await import("../src/runtime/conversation-resolution.ts");
  const source = result("prior");
  const initial = workset(["prior"], [card(source)]);
  const f = fixture(["prior"], [source], initial);
  let requests = 0;
  const events: string[] = [];
  const decide = () => decideConversationWork(testDecisions, { completeWithRequestTelemetry: async request => {
    requests++;
    if (requests === 1) return { content: "", finishReason: "tool_calls", toolCalls: [{
      id: "read", name: "read_conversation_history", arguments: { view: "result", resultCandidateId: "result_candidate_1" },
    }] };
    assert.ok(request.messages.some(m => m.role === "tool" && m.content.includes("exact value")));
    if (change === "scope") f.revoke();
    else f.store.set(source.ref.resultId, result("prior", "replacement"));
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "submit", name: "resolve_conversation_turn",
      arguments: { mode: "reply", relation: "refine_prior", inputs: [{ id: "result_candidate_1" }],
        effectiveGoal: "Explain the earlier reply", taskIntent: { deliverables: [] }, evidenceStrategy: "none",
        requiredCapabilityReferences: [], userConstraints: [],
        memoryAction: "none", memoryIntents: [] } }] };
  } }, async e => { events.push(e.type); }, "Explain the earlier reply", [], {
    historyDiscovery: f.discovery, conversationWorkingSet: initial, submissionRunIds: {}, sources: [], visibleDirectories: [],
  });
  await assert.rejects(decide(), change === "scope" ? /revoked/ : (error: any) => {
    assert.equal(error.details?.reason, "historical_source_unavailable");
    assert.equal(error.details?.initialPlanningTechnicalFailure, true);
    return true;
  });
  assert.equal(requests, 2);
  assert.ok(!events.includes("conversation.turn.resolution_rejected"));
});

test("a complete initial or reopened catalog omits listing but keeps separately authorized exact reads", async () => {
  const r = result("prior"), c = card(r);
  const initial = workset(["prior"], [c]);
  const known = { ...initial, priorRuns: initial.priorRuns!.map(row => ({ ...row, resultCatalogVersion: resultCatalogVersion([c]) })) };
  for (const view of [known, JSON.parse(JSON.stringify(known))]) {
    const f = fixture(["prior"], [r], view);
    assert.equal(f.discovery.status().resultCatalogCoverage, "complete");
    assert.deepEqual((f.discovery.tool()!.inputSchema.oneOf as any[]).map(item => item.properties.view.const), ["result"]);
    assert.equal((await f.discovery.read({ view: "results", goalCandidateId: "goal_candidate_1" })).data.alreadyCovered, true);
    f.revoke();
    await assert.rejects(f.discovery.read({ view: "result", resultCandidateId: "result_candidate_1" }), /revoked/);
  }
});
