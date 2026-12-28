import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntimeClock, resolveTemporalScope, TemporalScopeFieldError } from '../src/runtime/runtime-clock.ts';
import { applyPlanFieldEdits } from '../src/planning/plan-diagnostics.ts';
import { RunService } from '../src/runtime/run-service.ts';
import { AppDatabase } from '../src/storage/database.ts';
import { SkillService } from '../src/skills/skill-service.ts';
import { approvingTestAssessor, singleStepTestPlanner, TEST_MODEL_LIMITS } from './runtime-test-helpers.ts';

const goal = 'Summarize instrument observations for the trailing local year.';
const scope = { expression: 'trailing local year', basis: 'runtime_clock', alignment: 'rolling_year' };
const now = Date.parse('2026-12-13T14:43:20.723Z');

test('rolling interpretation diagnoses all conflicting controls and preserves exact bounds after one edit', () => {
  const clock = createRuntimeClock(now, 'Asia/Shanghai');
  const expected = resolveTemporalScope(scope, clock, [goal]);
  const candidate = { goal, temporalScope: { ...scope, periodShape: 'single', startPeriodOffset: -1, endAtReferenceInstant: true,
    startInclusive: '2025-01-01T00:00:00Z', endExclusive: '2026-01-01T00:00:00Z' } };
  assert.throws(() => resolveTemporalScope(candidate.temporalScope, clock, [goal]), (error: unknown) => {
    assert.ok(error instanceof TemporalScopeFieldError);
    assert.deepEqual(error.diagnostics.map(d => d.pointer), ['/temporalScope/periodShape', '/temporalScope/startPeriodOffset', '/temporalScope/endAtReferenceInstant', '/temporalScope/startInclusive', '/temporalScope/endExclusive']);
    const corrected = applyPlanFieldEdits(candidate, 1, error.diagnostics, { expectedRevision: 1,
      edits: error.diagnostics.map(d => ({ pointer: d.pointer, remove: true })) }) as typeof candidate;
    assert.deepEqual(resolveTemporalScope(corrected.temporalScope, clock, [goal]), expected);
    assert.equal(corrected.goal, goal);
    assert.equal(candidate.temporalScope.startPeriodOffset, -1, 'original rejected evidence stays intact');
    return true;
  });
  assert.equal(expected.startInclusive, '2025-12-13T14:43:20.723Z');
  assert.equal(expected.endExclusive, clock.anchorDateTimeIso);
  const legacy = resolveTemporalScope({ ...scope, periodShape: 'range' }, clock, [goal]);
  assert.equal(legacy.startInclusive, expected.startInclusive, 'old valid proposals still read');
  assert.equal(legacy.endExclusive, expected.endExclusive);
});

for (const invalidFirst of [false, true]) test(`resolver reaches one admitted plan with immutable rolling scope (correction=${invalidFirst})`, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'rolling-contract-'));
  const database = new AppDatabase(':memory:');
  let resolverCalls = 0, plannerCalls = 0;
  try {
    const service = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, deferLocalDecisions: true, database, workspaceRoot: directory, skills: new SkillService(database),
      timeZone: 'Asia/Shanghai', clock: () => now, promptLayout: 'history-prefix-v1',
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (!request.runId.startsWith('conversation-turn:')) return { content: 'Observations summarized.', finishReason: 'stop', toolCalls: [] };
        resolverCalls++;
        if (resolverCalls === 1) return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'intent', name: 'resolve_conversation_turn', arguments: {
          mode: 'execute', relation: 'new_goal', inputs: [], effectiveGoal: goal,
          taskIntent: { fileRequests: [], operation: 'lookup' },
          evidenceStrategy: 'none', userConstraints: [],
          memoryAction: 'none', memoryIntents: [], requiredCapabilityReferences: [],
          timeRequirements: [{ kind: invalidFirst ? 'invalid' : 'interval', expression: scope.expression, window: { kind: 'duration', direction: 'past', unit: 'year', count: 1, anchor: 'now' } }],
        } }] };
        assert.equal(request.tools[0].name, 'submit_conversation_turn_correction');
        const draft = JSON.parse(request.runtimeContext!.promptSections!.sections.find(s => s.key === 'resolver.correction')!.content);
        assert.deepEqual(draft.diagnostics.map((d: any) => d.pointer), ['/timeRequirements/0']);
        return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'correction', name: 'submit_conversation_turn_correction', arguments: {
          edits: [{ pointer: '/timeRequirements/0', value: { kind: 'interval', expression: scope.expression, window: { kind: 'duration', direction: 'past', unit: 'year', count: 1, anchor: 'now' } } }],
        } }] };
      } }), compiledPlan: () => ({ plan: async task => {
        plannerCalls++;
        assert.equal(task.canonicalState.intent.turnResolution!.temporalScope?.startInclusive, '2025-12-13T14:43:20.723Z');
        assert.equal(task.canonicalState.intent.turnResolution!.temporalScope?.endExclusive, clock.anchorDateTimeIso);
        throw new Error('Initial resolution checked; execution-time interpretation is verified separately');
      } }), assessorFactory: () => approvingTestAssessor(),
    });
    await assert.rejects(service.executeConversation('owner', goal), /Initial resolution checked|Run failed|substantive gap/);
    assert.equal(resolverCalls, invalidFirst ? 2 : 1);
    assert.equal(plannerCalls, 1);
  } finally { await database.close(); await rm(directory, { recursive: true, force: true }); }
});
