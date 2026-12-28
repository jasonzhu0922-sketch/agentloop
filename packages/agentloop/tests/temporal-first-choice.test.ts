import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { createRuntimeClock, resolveTemporalScope, TEMPORAL_SCOPE_SPEC_SCHEMA, TemporalScopeFieldError } from '../src/runtime/runtime-clock.ts';
import { resolverCorrectionTool, applyResolverFieldEdits, resolverCheckpointFromEvents } from '../src/runtime/resolver-repair.ts';
import { RunService } from '../src/runtime/run-service.ts';
import { AppDatabase } from '../src/storage/database.ts';
import { SkillService } from '../src/skills/skill-service.ts';
import { approvingTestAssessor, singleStepTestPlanner, TEST_MODEL_LIMITS } from './runtime-test-helpers.ts';
import { OpenAICompatibleModel, ResponsesModel } from '../src/runtime/models.ts';

const clock = createRuntimeClock(Date.parse('2026-12-15T02:32:03.075Z'), 'Asia/Shanghai');
// Validate branch membership separately as well: some converter versions merge
// the root and union object parsers too permissively. Independent Draft202012
// validation of the same wire schemas is part of the acceptance harness.
const baseSchema = z.fromJSONSchema(TEMPORAL_SCOPE_SPEC_SCHEMA as any);
const branches = TEMPORAL_SCOPE_SPEC_SCHEMA.anyOf.map(s => z.fromJSONSchema(s as any));
const schema = { safeParse: (value: unknown) => ({ success: baseSchema.safeParse(value).success && branches.some(s => s.safeParse(value).success) }) };
const shared = { expression: '今年', basis: 'runtime_clock', alignment: 'calendar_year' };
const single = { ...shared, periodShape: 'single', startPeriodOffset: 0 };
const throughNow = { ...shared, startPeriodOffset: 0, endAtReferenceInstant: true };
const valid = [
  { expression: '2024-02-29' }, { expression: '2026 年9月份' },
  { expression: '昨天' }, { expression: 'the day before yesterday' },
  { expression: '2024年2月', basis: 'user_explicit', periodShape: 'single' },
  { expression: '2024年', basis: 'user_explicit', periodShape: 'range', startInclusive: '2024-01-01T00:00:00+08:00', endExclusive: '2025-01-01T00:00:00+08:00' },
  single, throughNow, { ...shared, startPeriodOffset: -1, endPeriodOffset: 0 },
  { expression: '昨天', basis: 'runtime_clock', alignment: 'calendar_day', periodShape: 'single', startDayOffset: -1 },
  { expression: '本月', basis: 'runtime_clock', alignment: 'calendar_month', periodShape: 'single', startMonthOffset: 0 },
  { expression: '本季度', basis: 'runtime_clock', alignment: 'calendar_quarter', periodShape: 'single', startPeriodOffset: 0 },
  { expression: '最近一年', basis: 'runtime_clock', alignment: 'rolling_year' },
  { expression: '最近一年', basis: 'runtime_clock', alignment: 'rolling_year', periodShape: 'range' },
  { expression: '最近两小时', basis: 'runtime_clock', alignment: 'elapsed_seconds', startSecondOffset: -7200, endSecondOffset: 0 },
  { expression: '选定期间', basis: 'user_explicit', startInclusive: '2024-01-01T00:00:00Z', endExclusive: '2024-07-01T00:00:00Z' },
];
const invalid = [
  { expression: '今年' }, { expression: '今年', basis: 'runtime_clock' }, shared,
  { ...single, endPeriodOffset: 1 }, { ...single, endAtReferenceInstant: true },
  { ...throughNow, endPeriodOffset: 1 }, { ...single, startDayOffset: 0 },
  { expression: '最近一年', basis: 'runtime_clock', alignment: 'rolling_year', startPeriodOffset: -1 },
  { expression: '范围', basis: 'user_explicit', startInclusive: '2024-01-01T00:00:00Z' },
];

test('model schema presents complete interval forms and preserves compatible calendar/legacy calculations', () => {
  for (const spec of valid) {
    assert.equal(schema.safeParse(spec).success, true, JSON.stringify(spec));
    assert.ok(resolveTemporalScope(spec, clock, [spec.expression]).endExclusive);
  }
  for (const spec of invalid) assert.equal(schema.safeParse(spec).success, false, JSON.stringify(spec));
  assert.equal(resolveTemporalScope(single, clock, ['今年']).endExclusive, '2026-12-31T16:00:00.000Z');
  assert.equal(resolveTemporalScope(throughNow, clock, ['今年']).endExclusive, clock.anchorDateTimeIso);
  assert.equal(resolveTemporalScope({ expression: '昨天' }, clock, ['宝山昨天的铁水成本']).startInclusive, '2026-12-13T16:00:00.000Z');
  assert.throws(() => resolveTemporalScope({ expression: '昨天' }, clock, ['今天的铁水成本']), /contiguous/);
  assert.throws(() => resolveTemporalScope({ expression: '昨天生产班次' }, clock, ['昨天生产班次']), TemporalScopeFieldError);
  // Legacy callers may omit the day alignment; new model schemas require an explicit unit.
  assert.equal(resolveTemporalScope({ expression: '昨天', basis: 'runtime_clock', startDayOffset: -1, endDayOffset: 0 }, clock, ['昨天']).startInclusive, '2026-12-13T16:00:00.000Z');
});


test('invalid interval controls remain typed at the execution-time interpretation boundary', () => {
  for (const temporalScope of [
    { expression: '今年', basis: 'runtime_clock', alignment: 'calendar_year', periodShape: 'single', startPeriodOffset: 0, endAtReferenceInstant: true },
    { expression: '今年', basis: 'runtime_clock', alignment: 'calendar_year', periodShape: 'range', startPeriodOffset: 0 },
  ]) assert.throws(() => resolveTemporalScope(temporalScope, clock, ['今年']), error => {
    assert.ok(error instanceof TemporalScopeFieldError);
    assert.ok(error.diagnostics.length > 0); return true;
  });
});

const captured: any[] = [];
for (const corrected of [false, true]) for (const partial of [false, true]) test(`resolver compiles the selected year for the authorized workflow (correction=${corrected}, partial=${partial})`, async t => {
  const database = new AppDatabase(':memory:'), workspaceRoot = await mkdtemp(join(tmpdir(), 'time-first-choice-'));
  t.after(async () => { await database.close(); await rm(workspaceRoot, { recursive: true, force: true }); });
  const expression = partial ? '今年截至当前' : '今年全年', goal = '给出' + expression + '三个已选指标的具体数值';
  const decision = { kind: 'interval', expression, window: { kind: 'calendar', unit: 'year', relation: 'current',
    through: partial ? 'now' : 'period_end' } };
  let calls = 0, plans = 0;
  const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database), workspaceRoot,
    timeZone: clock.timeZone, clock: () => Date.parse(clock.anchorDateTimeIso), promptLayout: 'history-prefix-v1',
    compiledPlan: () => ({ plan: async task => {
      plans++;
      assert.equal(task.canonicalState.intent.turnResolution?.temporalScope?.startInclusive, '2025-12-31T16:00:00.000Z');
      assert.equal(task.canonicalState.intent.turnResolution?.temporalScope?.endExclusive, partial ? clock.anchorDateTimeIso : '2026-12-31T16:00:00.000Z');
      throw new Error('Initial resolution checked; execution-time interpretation is verified separately');
    } }), assessorFactory: approvingTestAssessor,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      if (!request.runId.startsWith('conversation-turn:')) return { content: 'Still awaiting the authorized time interpretation.', finishReason: 'stop', toolCalls: [] };
      captured.push(request); calls++;
      if (calls === 1) return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'candidate', name: request.tools[0].name, arguments: {
        mode: 'execute', relation: 'new_goal', inputs: [], effectiveGoal: goal,
        taskIntent: { fileRequests: [], operation: 'lookup' },
        evidenceStrategy: 'none', userConstraints: [], memoryAction: 'none', memoryIntents: [], requiredCapabilityReferences: [],
        timeRequirements: [corrected ? { ...decision, window: {} } : decision],
      } }] };
      const draft = JSON.parse(request.runtimeContext!.promptSections!.sections.find(s => s.key === 'resolver.correction')!.content);
      assert.deepEqual(draft.diagnostics.map((d: any) => d.pointer), ['/timeRequirements/0']);
      const arguments_ = { edits: [{ pointer: '/timeRequirements/0', value: decision }] };
      assert.equal(z.fromJSONSchema(request.tools[0].inputSchema as any).safeParse(arguments_).success, true);
      return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'correction', name: request.tools[0].name, arguments: arguments_ }] };
    } }),
  });
  await assert.rejects(runs.executeConversation('owner', goal));
  assert.equal(calls, corrected ? 2 : 1); assert.equal(plans, 1);
});

for (const Model of [OpenAICompatibleModel, ResponsesModel]) test(Model.name + ': structured time decisions and corrections survive final HTTP encoding', async t => {
  const bodies: any[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return Response.json(Model === ResponsesModel ? { status: 'completed', output_text: 'ok' } : { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }] });
  });
  const model = new Model({ baseUrl: 'https://calendar.example.test/v1', apiKey: 'test', model: 'test', ...TEST_MODEL_LIMITS, maxAttempts: 1, promptLayout: 'history-prefix-v1' });
  for (const request of [captured[0], captured.find(r => r.tools[0].name === 'submit_conversation_turn_correction')]) {
    assert.ok(request); await model.complete(request);
    const body = bodies.at(-1), wire = body.tools.find((tool: any) => (tool.function?.name ?? tool.name) === request.tools[0].name);
    const parameters = wire.function?.parameters ?? wire.parameters;
    assert.deepEqual(parameters, request.tools[0].inputSchema);
    if (request.tools[0].name === 'resolve_conversation_turn') {
      const time = parameters.properties.timeRequirements.items.properties;
      assert.equal(time.targetIds, undefined);
      assert.ok(time.outputIndexes);
      assert.equal(time.window.properties.offset, undefined);
      assert.equal(time.window.properties.end, undefined);
      assert.equal(parameters.properties.temporalScope, undefined);
      assert.equal(parameters.properties.recurringTime, undefined);
      assert.equal(parameters.properties.pendingTemporalRequirements, undefined);
      const schema = z.fromJSONSchema(parameters.properties.timeRequirements);
      assert.equal(schema.safeParse([{ kind: 'interval', expression: '今年全年', window: { kind: 'calendar', unit: 'year', relation: 'current', through: 'period_end' } }]).success, true);
      assert.equal(schema.safeParse([{ kind: 'interval', expression: '今年', startInclusive: '2026-01-01' }]).success, false);
    }
    const tail = (body.messages ?? body.input).at(-1);
    assert.ok(['system', 'developer'].includes(tail.role)); assert.equal(body.promptLayout, undefined);
  }
});
