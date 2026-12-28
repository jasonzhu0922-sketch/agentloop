import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import { parseResolverTimeRequirements } from "../src/runtime/resolver-time-requirements.ts";
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { createRuntimeClock, resolveTemporalScope, withRuntimeClock, TEMPORAL_SCOPE_SPEC_SCHEMA, TemporalScopeFieldError } from '../src/runtime/runtime-clock.ts';
import { resolverCorrectionTool, applyResolverFieldEdits, resolverCheckpointFromEvents } from '../src/runtime/resolver-repair.ts';
import { RunService } from '../src/runtime/run-service.ts';
import { AppDatabase } from '../src/storage/database.ts';
import { SkillService } from '../src/skills/skill-service.ts';
import { approvingTestAssessor, singleStepTestPlanner, TEST_MODEL_LIMITS } from './runtime-test-helpers.ts';

const clock = createRuntimeClock(Date.parse('2026-12-15T14:13:37.885Z'), 'Asia/Shanghai');
const input = 'Show the amounts by category for the last year.';
const scope = { expression: 'the last year', window: { kind: 'duration', direction: 'past', unit: 'year', count: 1, anchor: 'today_start' } };
const rejected = { effectiveGoal: input, userConstraints: [{ op: 'add', id: 'u1' }], temporalScope: { expression: '2025-12-15', basis: 'user_explicit', periodShape: 'range', timeZone: clock.timeZone } };
test('a malformed time decision is repaired atomically and survives reopening', () => {
  const candidate = { effectiveGoal: input, userConstraints: [{ op: 'add', id: 'u1' }],
    timeRequirements: [{ kind: 'invalid', expression: '2025-12-15' }] };
  const parsed = parseResolverTimeRequirements(candidate.timeRequirements, clock);
  const draft = { revision: 7, basis: 'same-authority', candidate, diagnostics: parsed.diagnostics };
  const args = { edits: [{ pointer: '/timeRequirements/0', value: { kind: 'interval', ...scope } }] };
  const reopened = resolverCheckpointFromEvents([{ type: 'conversation.turn.resolution_rejected',
    data: { privateResolverDraft: candidate, candidateRevision: 7, resolverBasis: draft.basis, fieldDiagnostics: draft.diagnostics } }], draft.basis)!;
  const next: any = applyResolverFieldEdits(reopened, args);
  assert.deepEqual(next.userConstraints, candidate.userConstraints);
  assert.deepEqual(parseResolverTimeRequirements(next.timeRequirements, clock).diagnostics, []);
  assert.throws(() => applyResolverFieldEdits(draft, { ...args, expectedRevision: 6 }), /only edits/);
  assert.throws(() => applyResolverFieldEdits(draft, { edits: [...args.edits, { pointer: '/effectiveGoal', value: 'changed' }] }), /undeclared/);
});

test('relative interval representations remain explicit at the interpretation boundary', () => {
  for (const spec of [
    scope,
    { expression: 'this year', window: { kind: 'calendar', unit: 'year', relation: 'current', through: 'period_end' } },
    { expression: 'last month', window: { kind: 'calendar', unit: 'month', relation: 'past' } },
    { expression: 'two hours', window: { kind: 'duration', direction: 'past', unit: 'hour', count: 2, anchor: 'now' } },
  ]) {
    assert.equal(z.fromJSONSchema(TEMPORAL_SCOPE_SPEC_SCHEMA as any).safeParse(spec).success, true);
    assert.equal(resolveTemporalScope(spec, clock, [spec.expression]).basis, 'runtime_clock');
  }
});

test('rolling day_end includes the entire local date and preserves instant precision as a distinct choice', () => {
  const local = createRuntimeClock(Date.parse('2026-03-08T15:01:00Z'), 'America/New_York');
  const spec = { expression: 'through today', window: { kind: 'duration', direction: 'past', unit: 'day', count: 1, anchor: 'today_end' } };
  const schema = z.fromJSONSchema(TEMPORAL_SCOPE_SPEC_SCHEMA as any);
  assert.ok(schema.safeParse(spec).success);
  const day = resolveTemporalScope(spec, local, [spec.expression]);
  assert.equal(day.startInclusive, '2026-03-08T05:00:00.000Z');
  assert.equal(day.endExclusive, '2026-03-09T04:00:00.000Z');
  const year = resolveTemporalScope({ ...scope, window: { ...scope.window, anchor: 'today_end' } }, clock, [input]);
  assert.equal(year.startInclusive, '2025-12-15T16:00:00.000Z');
  assert.equal(year.endExclusive, '2026-12-15T16:00:00.000Z');
  for (const change of [{ unit: 'hour' }, { kind: 'calendar', offset: 0 }]) {
    const bad = { ...spec, window: { ...spec.window, ...change } };
    assert.equal(schema.safeParse(bad).success, false);
    assert.throws(() => resolveTemporalScope(bad, local, [spec.expression]), TemporalScopeFieldError);
  }
});

test('whole-day and through-now rolling interpretations remain distinct across leap dates and DST', () => {
  const now = resolveTemporalScope({ expression: 'the last year', basis: 'runtime_clock', alignment: 'rolling_year' }, clock, [input]);
  assert.equal(now.endExclusive, clock.anchorDateTimeIso);
  assert.equal(now.startInclusive, '2025-12-15T14:13:37.885Z');
  for (const [instant, zone, start, end] of [
    ['2024-02-29T10:05:00Z', 'Asia/Shanghai', '2023-02-27T16:00:00.000Z', '2024-02-28T16:00:00.000Z'],
    ['2026-03-09T16:00:00Z', 'America/New_York', '2025-03-09T05:00:00.000Z', '2026-03-09T04:00:00.000Z'],
  ]) {
    const selected = resolveTemporalScope(scope, createRuntimeClock(Date.parse(instant), zone), [input]);
    assert.equal(selected.startInclusive, start);
    assert.equal(selected.endExclusive, end);
  }
  assert.throws(() => resolveTemporalScope({ ...scope, window: { ...scope.window, count: '1' } }, clock, [input]), TemporalScopeFieldError);
  assert.throws(() => resolveTemporalScope({ ...scope, startDayOffset: -365 }, clock, [input]), TemporalScopeFieldError);
});

test('all model phases receive the same exact local dates, without rounding a partial-day range', () => {
  const selected = resolveTemporalScope(scope, clock, [input]);
  for (const phase of ['planning', 'execution', 'assessment'] as const) {
    const request: any = withRuntimeClock({ runId: 'test', phase, systemPrompt: '', messages: [], tools: [] }, clock, selected);
    assert.ok(request.systemPrompt.includes('"localCalendarRange":{"startDateInclusive":"2025-12-15","endDateInclusive":"2026-12-14"}'));
  }
  const selectedNow = resolveTemporalScope({ expression: scope.expression, basis: 'runtime_clock', alignment: 'rolling_year' }, clock, [input]);
  const partial: any = withRuntimeClock({ runId: 'test', phase: 'planning', systemPrompt: '', messages: [], tools: [] }, clock, selectedNow);
  assert.ok(!partial.systemPrompt.includes('localCalendarRange'));
});

for (const inject of [false, true]) test('RunService reaches Planner with one first decision or one atomic shape correction; injected=' + inject, async t => {
  const db = new AppDatabase(':memory:'), root = await mkdtemp(join(tmpdir(), 'time-quote-'));
  t.after(async () => { await db.close(); await rm(root, { recursive: true, force: true }); });
  let calls = 0, planned = 0;
  const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
    database: db, skills: new SkillService(db), workspaceRoot: root, timeZone: clock.timeZone, clock: () => Date.parse(clock.anchorDateTimeIso),
    compiledPlan: () => ({ plan: async task => {
      planned++;
      assert.equal(task.canonicalState.intent.userInput, input);
      assert.equal(task.canonicalState.intent.turnResolution?.temporalScope?.endExclusive, '2026-12-14T16:00:00.000Z');
      throw new Error('Initial resolution checked; execution-time interpretation is verified separately');
    } }), assessorFactory: approvingTestAssessor,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      if (!request.runId.startsWith('conversation-turn:')) return { content: 'Synthetic fixture result.', finishReason: 'stop', toolCalls: [] };
      calls++;
      if (calls === 1) return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'intent', name: 'resolve_conversation_turn', arguments: {
        mode: 'execute', relation: 'new_goal', inputs: [], effectiveGoal: input,
        taskIntent: { fileRequests: [], operation: 'analysis' },
        evidenceStrategy: 'none', userConstraints: [], memoryAction: 'none', memoryIntents: [], requiredCapabilityReferences: [],
        timeRequirements: [{ kind: inject ? 'invalid' : 'interval', ...scope }],
      } }] };
      assert.equal(calls, 2);
      const draft = JSON.parse(request.runtimeContext!.promptSections!.sections.find(s => s.key === 'resolver.correction')!.content);
      assert.deepEqual(draft.diagnostics.map((d: any) => d.pointer), ['/timeRequirements/0']);
      assert.doesNotMatch(request.tools[0].description, /Omit expression/);
      const args = { edits: [{ pointer: '/timeRequirements/0', value: { kind: 'interval', ...scope } }] };
      assert.equal(z.fromJSONSchema(request.tools[0].inputSchema as any).safeParse(args).success, true);
      return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'repair', name: request.tools[0].name, arguments: args }] };
    } }),
  });
  await assert.rejects(runs.executeConversation('owner', input));
  assert.equal(planned, 1);
  assert.equal(calls, inject ? 2 : 1);

});
