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
import { ModelRecoveryPlanner } from '../src/runtime/recovery-planning.ts';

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

for (const mode of ['approve', 'result-reject', 'cancel', 'stale', 'commit-failure', 'forged', 'stringified', 'revoked'] as const)
  test(`v2 temporal replan preserves authority and commits atomically: ${mode}`, async t => {
    const database = new AppDatabase(':memory:');
    const root = await mkdtemp(join(tmpdir(), 'literal-replan-v2-'));
    t.after(async () => { await database.close(); await rm(root, { recursive: true, force: true }); });
    const skills = new SkillService(database);
    const skill = mode === 'revoked' ? await skills.create('owner', { name: 'review-calendar',
      description: 'Explain the authorized calendar', instructions: 'Use the authorized calendar definition.' }) : undefined;
    const goal = 'Explain the current review period (2026年12月) using the authorized calendar definition.';
    const revision = { expectedVersion: mode === 'stale' ? 99 : 1,
      scope: { expression: mode === 'forged' ? 'invented authorized date' : 'current review period',
        basis: 'runtime_clock', alignment: 'calendar_year', startPeriodOffset: 0, endAtReferenceInstant: true },
      reason: 'Correct the derived calendar interpretation', evidenceRefs: [] };
    let assessments = 0, executed = 0, proposals = 0, injected = false;
    const persistence = runtimePersistence(database);
    const update = persistence.records.update.bind(persistence.records);
    persistence.records.update = async (table, where, change) => {
      if (mode === 'commit-failure' && table === 'recovery_decisions' && !injected) {
        injected = true; throw new Error('Injected transaction failure');
      }
      return update(table, where, change);
    };
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills, workspaceRoot: root, assessmentMode: 'advisory', maxSteps: 4,
      timeZone: clock.timeZone, clock: () => Date.parse(clock.anchorDateTimeIso), compiledPlan: singleStepTestPlanner,
      assessorFactory: () => ({ assess: async input => {
        assessments++;
        const result = await approvingTestAssessor().assess(input);
        const adopted = input.canonicalState.intent.turnResolution?.temporalScope?.interpretationVersion === 2;
        if (adopted && mode !== 'result-reject') return result;
        return { ...result, approved: false, criteria: result.criteria.map(c => ({ ...c, satisfied: false })),
          feedback: adopted ? 'The delivered result does not answer the corrected period.' : 'Correct the derived review calendar.',
          failedBoundary: { stepId: input.step.id, suggestedRepairShape: 'revise_plan', repairPrerequisite: 'existing_evidence',
            missingEvidenceKinds: [], violatedSkillRequirements: [], reusableEvidenceRefs: [] } };
      } }),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (request.tools[0]?.name === 'resolve_conversation_turn') return { content: '', finishReason: 'tool_calls', toolCalls: [{
          id: 'intent', name: 'resolve_conversation_turn', arguments: {
            mode: 'execute', relation: 'new_goal', inputs: [], effectiveGoal: goal, evidenceStrategy: 'none',
            taskIntent: { fileRequests: [], operation: 'answer' },
            userConstraints: [], memoryAction: 'none', memoryIntents: [],
            requiredCapabilityReferences: [], timeRequirements: [{ kind: 'interval', expression: '2026年12月', period: '2026-12' }],
          },
        }] };
        const tool = request.tools.find(t => t.name === 'submit_recovery_replan');
        if (tool) {
          proposals++;
          const schema: any = tool.inputSchema;
          assert.equal(schema.properties.plan.properties.temporalScopeRevision, undefined);
          assert.ok(schema.properties.temporalScopeRevision.properties.scope.properties.expression);
          const context = JSON.parse(request.runtimeContext!.content);
          const persisted = await new CanonicalRunStateRepository(database).get(request.runId);
          if (proposals === 1) {
            assert.equal(persisted.intent.turnResolution?.temporalScope?.interpretationVersion, 1);
            assert.equal(persisted.plan?.version, 1);
          }
          const plan = { schema: 'agentloop.planDraft/v2',
            roundScope: { kind: 'delivery', targetIds: ['answer'], purpose: goal, completionBoundary: 'Answer the corrected period', continuation: 'Finish' },
            leaves: [{ key: 'correct-period', objective: goal, targetIds: ['answer'],
              execution: skill ? { kind: 'skills', bindings: [{ skillId: skill.id, role: 'support', reason: 'Use the calendar workflow' }] }
                : { kind: 'conversation' } }] };
          assert.equal(schema.properties.temporalScopeRevision.properties.expectedVersion, undefined);
          const { expectedVersion, ...correction } = revision;
          const args = {
            rationale: 'Reconstruct the work using the corrected interval', evidenceRefs: [], plan, temporalScopeRevision: correction };
          const validator = z.fromJSONSchema(schema);
          assert.equal(validator.safeParse(args).success, true);
          assert.equal(validator.safeParse({ ...args, plan: JSON.stringify(plan) }).success, false);
          assert.equal(validator.safeParse({ ...args, plan: { ...plan, retainedStepIds: [] } }).success, false);
          if (mode === 'cancel') await runs.cancel('owner', request.runId);
          if (mode === 'revoked') skills.resolveForConversation = async () => [];
          return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'replan', name: tool.name,
            arguments: mode === 'stringified' ? { ...args, plan: JSON.stringify(plan) } : mode === 'stale' ? { ...args, temporalScopeRevision: revision } : args }] };
        }
        const current = await new CanonicalRunStateRepository(database).get(request.runId);
        if (current.intent.turnResolution?.temporalScope?.interpretationVersion === 2) {
          executed++;
          assert.equal(current.intent.turnResolution.temporalScope.startInclusive, '2025-12-31T16:00:00.000Z');
          assert.match(request.systemPrompt + request.runtimeContext?.content, /2025-12-31T16:00:00.000Z/);
        }
        return { content: 'The review period is explained.', finishReason: 'stop', toolCalls: [] };
      } }),
    });
    let run;
    try { run = await runs.executeConversation('owner', goal); }
    catch (error) {
      const id = (error as { details?: { runId?: string } }).details?.runId;
      assert.ok(id, String(error)); run = await runs.get('owner', id);
    }
    const state = await new CanonicalRunStateRepository(database).get(run.id);
    const plan = (await runs.plan('owner', run.id)).plan;
    const events = await runs.events('owner', run.id);
    const decisions = (await runs.recoveryForRun('owner', run.id)).decisions;
    assert.equal(state.intent.runtimeClock?.anchorDateTimeIso, clock.anchorDateTimeIso);
    assert.ok(proposals >= 1);
    if (mode === 'approve' || mode === 'result-reject') {
      assert.equal(run.status, mode === 'approve' ? 'completed' : 'failed',
        JSON.stringify(events.filter(e => /failed|rejected/.test(e.type))));
      assert.ok(assessments >= 2); assert.ok(executed > 0);
      assert.equal(plan.version, 2); assert.equal(state.plan?.version, 2);
      assert.equal(state.intent.turnResolution?.temporalScope?.interpretationVersion, 2);
      assert.deepEqual(decisions.find(d => d.state === 'admitted')?.planRevision?.temporalScopeRevision, revision);
      assert.equal(events.some(e => e.type === 'run.completed'), mode === 'approve');
    } else {
      assert.equal(run.status, mode === 'cancel' ? 'cancelled' : 'failed');
      assert.equal(plan.version, 1); assert.equal(state.plan?.version, 1);
      assert.equal(state.intent.turnResolution?.temporalScope?.interpretationVersion, 1);
      assert.equal(executed, 0); assert.equal(decisions.some(d => d.state === 'admitted'), false);
      assert.equal(events.some(e => e.type === 'recovery.plan_revision_applied'), false);
      if (mode === 'commit-failure') assert.equal(injected, true);
    }
  });

for (const Model of [OpenAICompatibleModel, ResponsesModel]) test(`${Model.name}: actual HTTP tools preserve temporal replan and round scope`, async t => {
  // Capture the tool built by the real planner, then send it through both provider encoders.
  const { createCanonicalRunState } = await import('../src/runtime/canonical-run-state.ts');
  const { understandTask } = await import('../src/runtime/task-intent.ts');
  const goal = 'Explain the period';
  const state = createCanonicalRunState({ runId: 'wire', userInput: goal,
    planningState: createRunPlanningState(executionPlanningOptions({ maxRounds: 4, maxPlanningCalls: 8, maxStepExecutions: 8 })),
    understanding: understandTask({ objective: goal,
    resolvedTaskIntent: { schema: 'agentloop.conversationTaskIntent/v1', operation: 'answer', requiresExecution: true,
      deliverables: [{ targetId: 'answer', purpose: goal, expectedArtifactCount: 1, action: 'none', kind: 'none', surface: 'conversation' }] } }) });
  let captured: any;
  const action: any = { id: 'recovery', revision: 1, kind: 'recovery_review', state: 'recovery_required',  metadata: {} };
  const current: any = { id: 'plan', version: 1, goal: state.intent.userInput, selectedSkillIds: [], steps: [] };
  const roundScope = { schema: 'agentloop.roundScope/v2', kind: 'exploration', supportsTargetIds: ['answer'], purpose: 'Read the definition', completionBoundary: 'Definition found', continuation: 'Deliver an answer', stopCondition: 'Stop on missing authorization' };
  const planner = new ModelRecoveryPlanner({ limits: TEST_MODEL_LIMITS, complete: async invocation => {
    captured = invocation;
    const tool = invocation.tools.find(t => t.name === 'submit_recovery_replan')!;
    const args = { rationale: 'Explore the missing definition', evidenceRefs: [], plan: { schema: 'agentloop.planDraft/v2', roundScope, leaves: [{ key: 'inspect', objective: 'Read definition', role: 'produce', targetIds: [], execution: { kind: 'conversation' } }] } };
    assert.equal(z.fromJSONSchema(tool.inputSchema as any).safeParse(args).success, true);
    return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'replan', name: tool.name, arguments: args }] };
  } });
  const decision = await planner.decide({ runId: state.runId, userInput: state.intent.userInput, canonicalState: state, action, plan: current, events: [], userResponses: [], compilePlan: draft => compilePlanDraft(draft, { runId: state.runId, canonicalState: state, availableSkills: [], availableToolNames: [], availableTools: registeredTestTools([]), planAdmissionPolicy: 'progressive-v1' }) });
  assert.deepEqual(decision.planRevision?.roundScope, roundScope);
  let sent: any;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    sent = JSON.parse(String(init.body));
    return new Response(JSON.stringify(Model === ResponsesModel ? { status: 'completed', output_text: 'observed' } : { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'observed' } }] }), { headers: { 'content-type': 'application/json' } });
  });
  const model = new Model({ baseUrl: 'https://temporal.example.test/v1', apiKey: 'test', model: 'test', ...TEST_MODEL_LIMITS, maxAttempts: 1 });
  await model.complete(captured);
  const tool = sent.tools.find((t: any) => (t.function?.name ?? t.name) === 'submit_recovery_replan');
  const schema = tool.function?.parameters ?? tool.parameters;
  assert.deepEqual(schema.properties.temporalScopeRevision, captured.tools.find((t: any) => t.name === 'submit_recovery_replan').inputSchema.properties.temporalScopeRevision);
  assert.ok(schema.properties.plan.properties.roundScope.anyOf);
  assert.equal(sent.promptLayout, undefined);
});
