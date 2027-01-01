import { understandTask } from "../src/runtime/task-intent.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import { registeredTestTools } from "./registered-runtime-tools.ts";
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { createRuntimeClock, resolveTemporalScope, TemporalScopeFieldError } from '../src/runtime/runtime-clock.ts';
import { applyPlanFieldEdits } from '../src/planning/plan-diagnostics.ts';
import { RunService } from '../src/runtime/run-service.ts';
import { CanonicalRunStateRepository } from '../src/runtime/canonical-run-state-repository.ts';
import { AppDatabase } from '../src/storage/database.ts';
import { runtimePersistence } from '../src/storage/runtime-records.ts';
import { SkillService } from '../src/skills/skill-service.ts';
import { approvingTestAssessor, singleStepTestPlanner, TEST_MODEL_LIMITS } from './runtime-test-helpers.ts';
import { OpenAICompatibleModel, ResponsesModel } from '../src/runtime/models.ts';
import { compilePlanDraft } from '../src/planning/planner.ts';
import { createRunPlanningState } from '../src/planning/progressive-plan.ts';
import { executionPlanningOptions } from '../src/planning/goal-execution.ts';

const clock = createRuntimeClock(Date.parse('2026-12-15T00:21:43.229Z'), 'Asia/Shanghai');
for (const [expression, start, end] of [
  ['2025年1月2日', '2025-01-01T16:00:00.000Z', '2025-01-02T16:00:00.000Z'],
  ['2024-02-29', '2024-02-28T16:00:00.000Z', '2024-02-29T16:00:00.000Z'],
  ['2026 年9月份', '2026-08-31T16:00:00.000Z', '2026-09-30T16:00:00.000Z'],
  ['2024年02月份', '2024-01-31T16:00:00.000Z', '2024-02-29T16:00:00.000Z'],
  ['2026 年 12 月份', '2026-11-30T16:00:00.000Z', '2026-12-31T16:00:00.000Z'],
  ['2024年2月', '2024-01-31T16:00:00.000Z', '2024-02-29T16:00:00.000Z'],
  ['2025', '2024-12-31T16:00:00.000Z', '2025-12-31T16:00:00.000Z'],
  ['2025-12-31', '2025-12-30T16:00:00.000Z', '2025-12-31T16:00:00.000Z'],
]) test(`complete civil literal derives bounds without shape: ${expression}`, () => {
  for (const anchor of [clock, createRuntimeClock(Date.parse('2030-01-01T00:00:00Z'), clock.timeZone)]) {
    for (const periodShape of [undefined, 'single', 'range']) for (const basis of [undefined, 'user_explicit']) {
      const spec = { expression, ...(basis ? { basis } : {}), ...(periodShape ? { periodShape } : {}) };
      const result = resolveTemporalScope(spec, anchor, [`Observe ${expression}.`]);
      assert.equal(result.startInclusive, start); assert.equal(result.endExclusive, end);
      assert.deepEqual(result.provenance?.specification, spec);
      assert.throws(() => resolveTemporalScope({ ...spec, endExclusive: start, startInclusive: end }, anchor, [expression]), TemporalScopeFieldError);
    }
    assert.throws(() => resolveTemporalScope({ expression, basis: 'runtime_clock', alignment: 'rolling_year' }, anchor, [expression]), (error: unknown) => {
      assert.ok(error instanceof TemporalScopeFieldError && error.repairBeforePlanning);
      assert.deepEqual(error.diagnostics.map(d => d.pointer), ['/temporalScope/basis', '/temporalScope/alignment']);
      return true;
    });
  }
});

test('fixed civil periods support Chinese numerals, whole periods and year-first numeric dates', () => {
  const cases = [
    [['2026年九月份', '二〇二六年九月', '二零二六 年 9 月份', '２０２６年０９月份', '2026年9月全月', '2026 年 9 月份 整月', '2026-9', '2026/09', '2026.9'], '2026-09-01', '2026-10-01'],
    [['2024年二月二十九日', '二〇二四年2月29号', '2024-2-29', '2024/2/29', '2024.02.29'], '2024-02-29', '2024-03-01'],
    [['2026年十二月三十一日', '２０２６年１２月３１号'], '2026-12-31', '2027-01-01'],
    [['2026年第三季度', '2026 年 第 3 季度', '二〇二六年三季度', '2026年三季', '2026Q3', '2026-q3', '2026 年 Q３'], '2026-07-01', '2026-10-01'],
    [['2026年第四季度', '2026 Q4'], '2026-10-01', '2027-01-01'],
    [['2024年上半年', '2024H1'], '2024-01-01', '2024-07-01'],
    [['2026 下半年', '2026年下半年', '2026-h2'], '2026-07-01', '2027-01-01'],
    [['二〇二六年', '2026年全年'], '2026-01-01', '2027-01-01'],
  ] as const;
  const anchor = createRuntimeClock(Date.parse('2030-08-01T00:00:00Z'), 'UTC');
  for (const [forms, start, end] of cases) for (const expression of forms) {
    const scope = resolveTemporalScope({ expression }, anchor, ['统计' + expression + '的数据']);
    assert.equal(scope.expression, expression);
    assert.equal(scope.basis, 'user_explicit');
    assert.equal(scope.startInclusive, start + 'T00:00:00.000Z', expression);
    assert.equal(scope.endExclusive, end + 'T00:00:00.000Z', expression);
    assert.deepEqual(scope.provenance?.specification, { expression });
  }
});

test('fixed calendar quotes cannot take partial digit strings from the authorized input', () => {
  for (const [expression, input] of [['2026-1', '2026-10'], ['2026/9/2', '2026/9/29'],
    ['2026Q1', '2026Q12'], ['2026年九月', '12026年九月'], ['２０２６-１', '２０２６-１１']] as const) {
    assert.throws(() => resolveTemporalScope({ expression }, clock, [input]), /contiguous/);
  }
  const scope = resolveTemporalScope({ expression: '2026-1' }, clock, ['比较2026-10和2026-1']);
  assert.equal(scope.startInclusive, '2025-12-31T16:00:00.000Z');
});

test('fixed quarter validates supplied controls, quoted source and local boundaries', () => {
  const anchor = createRuntimeClock(Date.parse('2030-08-01T00:00:00Z'), 'America/New_York');
  const expression = '2026年第一季度';
  const scope = resolveTemporalScope({ expression, alignment: 'calendar_quarter' }, anchor, [expression]);
  assert.equal(scope.startInclusive, '2026-01-01T05:00:00.000Z');
  assert.equal(scope.endExclusive, '2026-04-01T04:00:00.000Z');
  assert.throws(() => resolveTemporalScope({ expression }, anchor, ['2026年第二季度']), /contiguous/);
  assert.throws(() => resolveTemporalScope({ expression, alignment: 'calendar_month' }, anchor, [expression]), TemporalScopeFieldError);
  assert.throws(() => resolveTemporalScope({ expression, startInclusive: scope.startInclusive,
    endExclusive: '2026-04-01T05:00:00Z' }, anchor, [expression]), TemporalScopeFieldError);
});

test('incomplete, recurring, fiscal or compound expressions cannot become a fixed period', () => {
  for (const expression of ['九月份', '第三季度', '上半年', '今年九月', '每年9月份', '2026财年第三季度', '2026年度',
    '2026年9月底', '截至2026年第三季度', '2026年9月到12月', '2026年9月份1日', '2026Q5', '2026H3', '2026/02-28']) {
    assert.throws(() => resolveTemporalScope({ expression }, clock, [expression]), TemporalScopeFieldError, expression);
  }
  for (const expression of ['2025年二月二十九日', '2026年十三月份', '2026年四月三十一号', '2026/00', '2026-9-0']) {
    assert.throws(() => resolveTemporalScope({ expression }, clock, [expression]), /Invalid fixed civil date/, expression);
  }
});

test('literal conflict is corrected in one field batch, preserving the quote and unrelated intent', () => {
  const candidate = { goal: 'retain entities and measure', temporalScope: { expression: '2025年1月2日', basis: 'runtime_clock', alignment: 'rolling_year',
    startDayOffset: -1, endDayOffset: 0, endAtReferenceInstant: true, startInclusive: 'bad', endExclusive: 'bad' } };
  assert.throws(() => resolveTemporalScope(candidate.temporalScope, clock, [candidate.temporalScope.expression]), (error: unknown) => {
    assert.ok(error instanceof TemporalScopeFieldError);
    assert.deepEqual(error.diagnostics.map(d => d.pointer).sort(), ['basis', 'alignment', 'startDayOffset', 'endDayOffset', 'endAtReferenceInstant', 'startInclusive', 'endExclusive'].map(k => '/temporalScope/' + k).sort());
    const edits = error.diagnostics.map(d => d.pointer.endsWith('/basis') ? { pointer: d.pointer, value: 'user_explicit' } : { pointer: d.pointer, remove: true });
    assert.throws(() => applyPlanFieldEdits(candidate, 1, error.diagnostics, { expectedRevision: 2, edits }));
    const repaired: any = applyPlanFieldEdits(candidate, 1, error.diagnostics, { expectedRevision: 1, edits });
    assert.equal(repaired.goal, candidate.goal);
    assert.equal(repaired.temporalScope.expression, candidate.temporalScope.expression);
    assert.equal(resolveTemporalScope(repaired.temporalScope, clock, [repaired.temporalScope.expression]).startInclusive, '2025-01-01T16:00:00.000Z');
    return true;
  });
});

test('range-consistent legacy relative literals remain readable, conflicts never drift with the clock', () => {
  const spec = { expression: '2026年', basis: 'runtime_clock', alignment: 'calendar_year', startPeriodOffset: 0, endPeriodOffset: 1 };
  assert.equal(resolveTemporalScope(spec, clock, [spec.expression]).startInclusive, '2025-12-31T16:00:00.000Z');
  assert.throws(() => resolveTemporalScope(spec, createRuntimeClock(Date.parse('2027-01-01'), clock.timeZone), [spec.expression]), TemporalScopeFieldError);
  for (const expression of ['2025-02-29', '2024-02-30', '2025-13', '2025年0月', '2026年13月份', '2026年0月份']) assert.throws(() => resolveTemporalScope({ expression, basis: 'user_explicit' }, clock, [expression]), /Invalid fixed civil date/);
  assert.throws(() => resolveTemporalScope({ expression: '2025-01-02', basis: 'user_explicit' }, clock, ['No authorized date']), /contiguous/);
});

test('complete literals honor DST and compound/relative/business expressions remain model-owned', () => {
  const ny = createRuntimeClock(Date.parse('2026-12-15'), 'America/New_York');
  for (const [expression, hours] of [['2026-03-08', 23], ['2026-11-01', 25]] as const) {
    const r = resolveTemporalScope({ expression, basis: 'user_explicit' }, ny, [expression]);
    assert.equal(Date.parse(r.endExclusive) - Date.parse(r.startInclusive), hours * 3600000);
  }
  for (const expression of ['9月份', '2026年9月份1日', '截至2026年9月份', '2026年9月份至10月份', '截至2025年1月2日', '每月2日', '2025年1月2日起近一年', '2025年财年', '观测日2025年1月2日、签订日2024年12月', '截至现在']) {
    const spec = { expression, basis: 'user_explicit', startInclusive: '2024-01-01T00:00:00Z', endExclusive: '2025-01-03T00:00:00Z' };
    assert.equal(resolveTemporalScope(spec, clock, [expression]).startInclusive, '2024-01-01T00:00:00.000Z');
    assert.throws(() => resolveTemporalScope({ expression, basis: 'user_explicit' }, clock, [expression]), TemporalScopeFieldError);
  }
  for (const spec of [
    { expression: '昨天', alignment: 'calendar_day', periodShape: 'single', startDayOffset: -1 },
    { expression: '上月', alignment: 'calendar_month', periodShape: 'single', startMonthOffset: -1 },
    { expression: '今年', alignment: 'calendar_year', periodShape: 'single', startPeriodOffset: 0 },
    { expression: '近一年', alignment: 'rolling_year' },
  ]) assert.equal(resolveTemporalScope({ ...spec, basis: 'runtime_clock' }, clock, [spec.expression]).basis, 'runtime_clock');
});

for (const invalid of [false, true]) test(`resolver literal reaches planning only after exact field correction (invalid=${invalid})`, async t => {
  const database = new AppDatabase(':memory:');
  const root = await mkdtemp(join(tmpdir(), 'literal-resolver-'));
  t.after(async () => { await database.close(); await rm(root, { recursive: true, force: true }); });
  const goal = 'Explain observations on 2025年1月2日.';
  let calls = 0, plans = 0;
  const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database), workspaceRoot: root, timeZone: clock.timeZone, clock: () => Date.parse(clock.anchorDateTimeIso),
    compiledPlan: () => ({ plan: async input => {
      plans++;
      assert.equal(calls, invalid ? 2 : 1);
      assert.equal(input.canonicalState.intent.turnResolution?.temporalScope?.startInclusive, '2025-01-01T16:00:00.000Z');
      assert.equal(input.canonicalState.intent.userInput, goal);
      assert.equal(input.canonicalState.intent.turnResolution?.decisionObligations, undefined);
      return singleStepTestPlanner().plan(input);
    } }), assessorFactory: () => approvingTestAssessor(),
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      if (!request.runId.startsWith('conversation-turn:')) return { content: 'Observations explained.', finishReason: 'stop', toolCalls: [] };
      calls++;
      if (calls === 1) return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'intent', name: 'resolve_conversation_turn', arguments: {
        mode: 'execute', relation: 'new_goal', inputs: [], effectiveGoal: goal,
        taskIntent: { fileRequests: [], operation: 'lookup' },
        evidenceStrategy: 'none', userConstraints: [], memoryAction: 'none', memoryIntents: [], requiredCapabilityReferences: [],
        timeRequirements: [{ kind: 'interval', expression: '2025年1月2日', period: invalid ? '2025-02-30' : '2025-01-02' }],
      } }] };
      assert.equal(request.tools[0].name, 'submit_conversation_turn_correction');
      const draft = JSON.parse(request.runtimeContext!.promptSections!.sections.find(s => s.key === 'resolver.correction')!.content);
      assert.deepEqual(draft.diagnostics.map((d: any) => d.pointer), ['/timeRequirements/0']);
      return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'correction', name: request.tools[0].name, arguments: { edits: [
        { pointer: '/timeRequirements/0', value: { kind: 'interval', expression: '2025年1月2日', period: '2025-01-02' } },
      ] } }] };
    } }),
  });
  const run = await runs.executeConversation('owner', goal);
  assert.equal(run.status, 'completed'); assert.equal(plans, 1); assert.equal(calls, invalid ? 2 : 1);
  assert.equal((await runs.events('owner', run.id)).filter(e => e.type === 'conversation.turn.resolution_rejected').length, invalid ? 1 : 0);
});

test('ordinary work planning cannot silently replace an adopted temporal interpretation', () => {
  const state = createCanonicalRunState({ runId: 'time-authority', userInput: 'Explain 2026年12月.',
    understanding: understandTask({ objective: 'Explain 2026年12月.' }) });
  const task = { runId: state.runId, canonicalState: state, availableSkills: [], availableTools: [], availableToolNames: [] };
  const draft = { schema: 'agentloop.planDraft/v2', leaves: [{ key: 'answer', objective: state.intent.userInput,
    targetIds: Object.keys(state.targets), execution: { kind: 'conversation' } }] };
  assert.throws(() => compilePlanDraft({ ...draft, temporalScopeRevision: { scope: { expression: 'a different interval' },
    reason: 'Retired recovery proposal cannot change user time authority', evidenceRefs: [] } } as any, task), /undeclared|unsupported|temporalScopeRevision|Unknown|Invalid/);
});

for (const mode of ['correct', 'retain', 'forged', 'stale', 'cancel', 'revoked', 'commit-failure', 'identity'] as const)
test(`Execution returns an adopted temporal conflict to its original Resolver: ${mode}`, async t => {
  const database = new AppDatabase(':memory:');
  const root = await mkdtemp(join(tmpdir(), 'execution-time-conflict-'));
  t.after(async () => { await database.close(); await rm(root, { recursive: true, force: true }); });
  const goal = 'Explain the current review period using the authorized calendar definition.';
  const canonical = new CanonicalRunStateRepository(database);
  let reviews = 0, plans = 0, requested = false, revoked = false, injected = false, facts = 0;
  const records = runtimePersistence(database).records;
  const update = records.update.bind(records);
  records.update = async (table, where, change) => {
    if (mode === 'commit-failure' && table === 'plans' && requested && !injected) {
      injected = true; throw new Error('Injected plan transaction failure');
    }
    return update(table, where, change);
  };
  const requests: import('../src/runtime/contracts.ts').ModelInvocation[] = [];
  const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
    database, skills: new SkillService(database), workspaceRoot: root, assessmentMode: 'auto_approve', maxSteps: 6,
    timeZone: clock.timeZone, clock: () => Date.parse(clock.anchorDateTimeIso),
    toolExecutionPlugins: [{ id: 'live-time-grant', version: '1', evaluate: input =>
      input.tool.name === 'request_work_transition' && revoked ? { decision: 'deny', code: 'REVOKED', reason: 'Grant withdrawn' } : { decision: 'allow' } }],
    compiledPlan: () => ({ plan: async input => {
      plans++;
      assert.equal(input.canonicalState.intent.turnResolution?.temporalScope?.interpretationVersion ?? 1, plans);
      if (plans === 2) assert.equal(input.canonicalState.intent.turnResolution?.temporalScope?.startInclusive, '2025-12-31T16:00:00.000Z');
      const proposal = await singleStepTestPlanner().plan(input);
      if (plans === 1 && mode === 'correct') return { ...proposal, steps: [
        { ...proposal.steps[0], id: 'calendar-fact', objective: 'Read an independent retained calendar fact', role: 'fact_acquisition', targetIds: [], successCriteria: [{ id: 'calendar-fact', description: 'Record the independent calendar fact', source: 'task' as const }], dependencies: [] },
        ...proposal.steps.map(step => ({ ...step, dependencies: ['calendar-fact'] })),
      ] };
      return proposal;
    } }),
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      const call = (name: string, args: unknown) => ({ content: '', finishReason: 'tool_calls' as const,
        toolCalls: [{ id: crypto.randomUUID(), name, arguments: args }] });
      if (request.tools[0]?.name === 'resolve_conversation_turn') return call('resolve_conversation_turn', {
        mode: 'execute', relation: 'new_goal', inputs: [], effectiveGoal: goal, evidenceStrategy: 'none',
        taskIntent: { fileRequests: [], operation: 'answer' }, userConstraints: [], memoryAction: 'none', memoryIntents: [], requiredCapabilityReferences: [],
        timeRequirements: [{ kind: 'interval', expression: 'current review period', window: { kind: 'calendar', unit: 'month', relation: 'current', through: 'now' } }],
      });
      if (request.tools[0]?.name === 'resolve_input_conflict') {
        reviews++; requests.push(request);
        const active = await database.prepare("SELECT id FROM runs WHERE status = 'running'").get();
        assert.ok(active);
        const state = await canonical.get(String(active.id));
        assert.equal(state.intent.turnResolution?.temporalScope?.interpretationVersion ?? 1, 1);
        assert.match(request.systemPrompt, /input_conflict/);
        assert.match(request.runtimeContext!.content, /agentloop.userAuthority|userAuthority/);
        assert.equal(request.tools.length, 1);
        assert.doesNotMatch(JSON.stringify(request.tools), /expectedVersion|retainedStepIds|taskIntent/);
        if (mode === 'stale') await canonical.commit({ expectedRevision: state.revision,
          state: { ...state, revision: state.revision + 1 }, reason: 'test_concurrent_time_update' });
        if (mode === 'cancel') await runs.cancel('owner', String(active.id));
        revoked = mode === 'revoked';
        return call('resolve_input_conflict', { scope: mode === 'retain' ? null : {
          expression: mode === 'forged' ? 'invented time authority' : 'current review period',
          window: { kind: 'calendar', unit: 'year', relation: 'current', through: 'now' },
        }, explanation: 'The original review-period interpretation must follow the authoritative calendar.',
          ...(mode === 'identity' ? { expectedVersion: 99 } : {}) });
      }
      if (request.runtimeContext?.content.includes('<runtime_failure_report>')) return { content: 'The calendar interpretation remains unresolved.', finishReason: 'stop', toolCalls: [] };
      const state = await canonical.get(request.runId);
      if (state.steps['calendar-fact']?.status === 'running') {
        facts++;
        return { content: 'Independent fact retained.', finishReason: 'stop', toolCalls: [] };
      }
      if (!requested) {
        requested = true;
        requests.push(request);
        assert.match(JSON.stringify(request.tools), /\/temporalScope/);
        return call('request_work_transition', { kind: 'report_semantic_conflict', pointers: ['/temporalScope'],
          reason: 'The adopted month interval contradicts the calendar definition for the review period; ask its original decision owner.' });
      }
      if (mode === 'retain') assert.doesNotMatch(JSON.stringify(request.tools), /\/temporalScope/);
      if (mode === 'correct') {
        assert.equal(state.intent.turnResolution?.temporalScope?.interpretationVersion, 2);
        assert.match(request.systemPrompt + request.runtimeContext?.content, /2025-12-31T16:00:00.000Z/);
      }
      return { content: 'The review period is explained.', finishReason: 'stop', toolCalls: [] };
    } }),
  });
  const started = await runs.startConversation('owner', goal);
  await runs.whenRunIdle(started.id);
  const run = await runs.get('owner', started.id);
  const events = await runs.events('owner', started.id);
  const diagnostics = JSON.stringify(events.filter(e => /failed|rejected/.test(e.type)));
  assert.equal(reviews, 1, diagnostics);
  const state = await canonical.get(started.id);
  const plan = (await runs.plan('owner', started.id)).plan;
  assert.equal(state.intent.userInput, goal);
  assert.equal(state.intent.runtimeClock?.anchorDateTimeIso, clock.anchorDateTimeIso);
  assert.equal(plan.version, mode === 'correct' ? 2 : 1, diagnostics);
  assert.equal(state.plan?.version, plan.version);
  assert.equal(state.intent.turnResolution?.temporalScope?.interpretationVersion ?? 1, mode === 'correct' ? 2 : 1);
  assert.equal(plans, mode === 'correct' ? 2 : mode === 'forged' || mode === 'identity' ? 1 : mode === 'retain' || mode === 'cancel' || mode === 'stale' ? 1 : 2);
  assert.equal(events.some(e => e.type.startsWith('recovery.') && /decision|plan_revision/.test(e.type)), false);
  assert.equal(events.filter(e => e.type === 'work.transition.applied').length, mode === 'correct' ? 1 : 0);
  assert.equal(run.status, mode === 'correct' || mode === 'retain' ? 'completed' : mode === 'cancel' ? 'cancelled' : 'failed', diagnostics);
  if (mode === 'commit-failure') assert.ok(injected);
  if (mode === 'correct') {
    assert.equal(facts, 1, 'unchanged completed facts are not acquired again');
    assert.equal(plan.steps.find(step => step.id === 'calendar-fact')?.status, 'completed');
    const bodies: any[] = [];
    t.mock.method(globalThis, 'fetch', async (url: unknown, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return Response.json(String(url).includes('responses') ? { status: 'completed', output_text: 'ok' }
        : { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }] });
    });
    for (const Model of [OpenAICompatibleModel, ResponsesModel]) for (const promptLayout of ['stable-prefix-v1', 'history-prefix-v1'] as const) {
      const adapter = new Model({ baseUrl: 'https://temporal-fixture.example.test/v1', apiKey: 'fixture', model: 'fixture', ...TEST_MODEL_LIMITS, maxAttempts: 1 });
      for (const invocation of requests) {
        await adapter.complete({ ...invocation, promptLayout });
        const body = bodies.at(-1);
        const tool = body.tools.find((entry: any) => (entry.function?.name ?? entry.name) === invocation.tools.find(t => t.name === 'resolve_input_conflict' || t.name === 'request_work_transition')!.name);
        const schema = (tool.function ?? tool).parameters;
        if ((tool.function?.name ?? tool.name) === 'resolve_input_conflict') {
          assert.ok(schema.properties.scope.anyOf[0].properties.window);
          assert.equal(schema.properties.expectedVersion, undefined);
        } else {
          const branch = schema.anyOf.find((item: any) => item.properties?.pointers?.items?.const === '/temporalScope');
          assert.ok(branch, 'the execution selector uses a homogeneous array understood by provider JSON Schema');
          assert.equal(branch.properties.pointers.minItems, 1);
          assert.equal(branch.properties.pointers.maxItems, 1);
        }
        assert.match(JSON.stringify(body), /current review period/);
        assert.equal(body.privateDecisionScope, undefined);
        if (promptLayout === 'history-prefix-v1') assert.ok(['system', 'developer'].includes((Model === ResponsesModel ? body.input : body.messages).at(-1).role));
      }
    }
  }
});


test('Resolver temporal correction reopens only invalidated accepted producers and retains their historical claims', async () => {
  const { proposeTemporalScopeRevision, temporalReassessmentStepIds, acceptedCanonicalDelivery } = await import('../src/runtime/canonical-run-state.ts');
  const goal = 'Explain the current review period.';
  const original = createCanonicalRunState({ runId: 'time-correction-claims', userInput: goal,
    runtimeClock: clock, understanding: understandTask({ objective: goal }) });
  const oldScope = resolveTemporalScope({ expression: 'current review period', window: { kind: 'calendar', unit: 'month', relation: 'current', through: 'now' } }, clock, [goal]);
  const accepted = { targetId: 'answer', purpose: goal, surface: 'conversation' as const, kind: 'none', expectedCount: 1,
    terminalRequired: true as const, status: 'accepted' as const, ownerStepIds: ['old'], temporalScopeVersion: 1,
    claims: [{ stepId: 'old', assessmentId: 'old-assessment', output: 'Old interval facts', evidenceRefs: [], temporalScopeVersion: 1, acceptedAt: 1 }] };
  const independent = { ...accepted, targetId: 'independent', ownerStepIds: ['independent'], temporalScopeVersion: undefined,
    claims: [{ ...accepted.claims[0], stepId: 'independent', temporalScopeVersion: undefined }] };
  const state: any = { ...original, intent: { ...original.intent, turnResolution: { temporalScope: { ...oldScope, targetIds: ['answer'] } } },
    targets: { answer: accepted, independent } };
  const revision = { expectedVersion: 1, scope: { expression: 'current review period',
    window: { kind: 'calendar', unit: 'year', relation: 'current', through: 'now' } }, reason: 'Authorized calendar definition', evidenceRefs: [] };
  const corrected = proposeTemporalScopeRevision(state, revision);
  assert.equal(corrected.targets.answer.status, 'open');
  assert.equal(acceptedCanonicalDelivery(corrected.targets.answer), undefined);
  assert.deepEqual(corrected.targets.answer.claims, accepted.claims);
  assert.equal(corrected.targets.independent, independent);
  assert.equal(corrected.intent.runtimeClock, state.intent.runtimeClock);
  assert.deepEqual(temporalReassessmentStepIds(corrected, { steps: [
    { id: 'old', status: 'completed', executionBinding: { targetIds: ['answer'] } },
    { id: 'independent', status: 'completed', executionBinding: { targetIds: ['independent'] } },
  ] as any }), ['old']);
  assert.throws(() => proposeTemporalScopeRevision(corrected, revision), /stale/);
});
