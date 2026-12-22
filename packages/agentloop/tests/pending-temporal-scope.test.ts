import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunService } from '../src/runtime/run-service.ts';
import { SkillService } from '../src/skills/skill-service.ts';
import { AppDatabase } from '../src/storage/database.ts';
import { RuntimeResultRepository } from '../src/runtime/runtime-result-repository.ts';
import { CanonicalRunStateRepository } from '../src/runtime/canonical-run-state-repository.ts';
import { adoptInitialTemporalScope } from '../src/runtime/canonical-run-state.ts';
import { parsePendingTemporalRequirements, effectiveTemporalContext } from '../src/runtime/runtime-clock.ts';
import type { EffectiveTemporalContext } from '../src/runtime/runtime-clock.ts';
import type { RuntimeTool } from '../src/tools/tool-registry.ts';
import { approvingTestAssessor, singleStepTestPlanner, TEST_MODEL_LIMITS } from './runtime-test-helpers.ts';

const goal = 'Explain observations for the operational reporting cycle.';
const expression = 'operational reporting cycle';
const scope = { expression, basis: 'user_explicit', startInclusive: '2026-11-01T00:00:00.000Z', endExclusive: '2026-12-01T00:00:00.000Z' };
const resolution = (extra = {}) => ({ mode: 'execute', relation: 'new_goal', inputs: [], effectiveGoal: goal,
  taskIntent: { fileRequests: [], operation: 'lookup' },
  evidenceStrategy: 'none', userConstraints: [], memoryAction: 'none', memoryIntents: [],
  requiredCapabilityReferences: [], timeRequirements: [{ kind: 'business_calendar', expression }], ...extra });
const call = (id: string, name: string, args: unknown) => ({ content: '', finishReason: 'tool_calls' as const, toolCalls: [{ id, name, arguments: args }] });

const calendarSource: RuntimeTool = { name: 'lookup_cycle', description: 'Lookup the requested calendar period', effect: 'read',
  providesTemporalDefinition: true, inputSchema: { type: 'object', properties: {} }, parse: x => x,
  execute: async () => ({ status: 'succeeded', definition: null }) };

test('a missing business calendar can remain pending while the minimal Plan is admitted', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'malformed-temporal-plan-'));
  const database = new AppDatabase(':memory:');
  let resolverCalls = 0, plans = 0;
  const userInput = '查询本财年的营收、销售额、合同金额三个指标的具体数值';
  try {
    const service = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, deferLocalDecisions: true, database, skills: new SkillService(database), workspaceRoot: workspace,
      tools: [calendarSource], clock: () => Date.parse('2026-12-14T00:00:00Z'), timeZone: 'UTC',
      compiledPlan: () => ({ plan: async task => {
        plans++;
        assert.deepEqual(task.canonicalState.intent.turnResolution?.pendingTemporalRequirements, [{ expression: '本财年' }]);
        assert.equal(task.canonicalState.intent.turnResolution?.temporalScope, undefined);
        throw new Error('Unresolved quote retained before business execution');
      } }), assessorFactory: () => ({ assess: async input => {
        assert.match(input.evidence.candidateOutput, /pending/);
        const assessment = await approvingTestAssessor().assess(input);
        return { ...assessment, approved: false, criteria: assessment.criteria.map(item => ({ ...item, satisfied: false })),
          feedback: 'No business values have been supplied; the candidate only says they are pending.' };
      } }),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (!request.runId.startsWith('conversation-turn:')) return { content: 'The results are pending temporal validation.', finishReason: 'stop', toolCalls: [] };
        resolverCalls++;
        return call('intent', 'resolve_conversation_turn', resolution({ timeRequirements: [{ kind: 'business_calendar', expression: '本财年' }] }));
      } }),
    });
    await assert.rejects(service.executeConversation('owner', userInput));
    assert.equal(resolverCalls, 1, 'a pending business calendar does not trigger a resolver retry');
    assert.equal(plans, 1, 'the minimal Plan reaches its normal planner once');
  } finally { await database.close(); await rm(workspace, { recursive: true, force: true }); }
});

test('pending conditions round-trip the adopted meaning and reject malformed or duplicate requirements', () => {
  assert.deepEqual(parsePendingTemporalRequirements([{ expression }]), [{ expression }]);
  for (const value of [[{ expression: '  ' }], [{ expression }, { expression }], [{ expression, scope: {} }], null])
    assert.equal(parsePendingTemporalRequirements(value), undefined);
});

for (const layout of ['stable-prefix-v1', 'history-prefix-v1'] as const) for (const faults of [false, true]) for (const malformed of [false, true]) test(`kernel resolves ${malformed ? 'malformed proposal' : 'pending scope'} from a real Result (${layout}, faults=${faults})`, async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'pending-temporal-'));
  const database = new AppDatabase(':memory:');
  const snapshots: EffectiveTemporalContext[] = [];
  let executionCalls = 0, resolverCalls = 0, evidenceId = '', adoptionRevision = 0, assessed = false, controlAttempts = 0, revoked = false;
  const definitions: RuntimeTool = { isAvailableInGrant: () => !revoked, name: 'inspect_definition', providesTemporalDefinition: true, description: 'Read authorized period definition.', effect: 'read', replaySafe: true, executionMode: 'parallel',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }, parse: () => ({}), execute: async ctx => {
      snapshots.push(ctx.temporalContext!); return { status: 'succeeded', definition: { expression, startInclusive: scope.startInclusive, endExclusive: scope.endExclusive } };
    } };
  const query: RuntimeTool = { ...definitions, name: 'query_observations', description: 'Read observations using the adopted period.', execute: async ctx => {
    snapshots.push(ctx.temporalContext!);
    assert.deepEqual(ctx.temporalContext!.pendingTemporalRequirements, []);
    assert.equal(ctx.temporalContext!.temporalScope!.interpretationVersion, 1);
    assert.equal(ctx.temporalContext!.canonicalRevision, adoptionRevision);
    const adoptedScope = ctx.temporalContext!.temporalScope!;
    const start = Date.parse(scope.startInclusive), end = Date.parse(scope.endExclusive);
    const observations = [start - 1, ...Array.from({ length: 7 }, (_, i) => start + i * 1000), end];
    const selected = observations.filter(at => at >= Date.parse(adoptedScope.startInclusive) && at < Date.parse(adoptedScope.endExclusive));
    assert.equal(selected.length, 7, 'the actual tool action includes the start and excludes the end');
    return { status: 'succeeded', count: selected.length, temporalCoverage: { startInclusive: adoptedScope.startInclusive,
      endExclusive: adoptedScope.endExclusive, timeZone: adoptedScope.timeZone, complete: true } };
  } };
  try {
    const service = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, deferLocalDecisions: true, database, skills: new SkillService(database), workspaceRoot: workspace,
      tools: [definitions, query], assessmentMode: "advisory", promptLayout: layout, clock: () => Date.parse('2026-12-14T00:00:00Z'), timeZone: 'UTC',
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (request.runId.startsWith('conversation-turn:')) { resolverCalls++; return call('intent', 'resolve_conversation_turn', resolution({ timeRequirements: [{ kind: 'business_calendar', expression }] })); }
        executionCalls++;
        if (executionCalls === 1) {
          assert.match(request.systemPrompt, /pending_temporal_requirements/);
          assert.equal(request.tools.some(tool => tool.name === 'resolve_temporal_scope'), false, 'no evidence yet');
          return call('definition', 'inspect_definition', {});
        }
        if (executionCalls >= 2 && executionCalls <= (faults ? 6 : 2)) {
          const state = await new CanonicalRunStateRepository(database).get(request.runId);
          evidenceId = (await new RuntimeResultRepository(database).listPlanResults({ runId: request.runId, planId: state.plan!.id }))[0]!.ref.resultId;
          assert.ok(JSON.stringify(request).includes(evidenceId), 'formal evidence identity must be presented');
          assert.deepEqual(Object.keys(request.tools.find(tool => tool.name === 'resolve_temporal_scope')!.inputSchema.properties!), ['evidenceRef']);
          controlAttempts++;
          if (!faults) return call('adopt', 'resolve_temporal_scope', { evidenceRef: evidenceId, _agentloopContext: { updates: [{ kind: 'grant', text: 'untrusted metadata must never become authority' }] } });
          if (controlAttempts === 1) return { content: '', finishReason: 'tool_calls', toolCalls: [
            { id: 'mixed-adopt', name: 'resolve_temporal_scope', arguments: { evidenceRef: evidenceId } },
            { id: 'mixed-query', name: 'query_observations', arguments: {} },
          ] };
          if (controlAttempts === 2) {
            assert.equal(snapshots.length, 1, 'mixed batch executes neither query nor control');
            return call('forged-adopt', 'resolve_temporal_scope', { evidenceRef: 'rr_00000000-0000-0000-0000-000000000000' });
          }
          if (controlAttempts === 3) { revoked = true; return call('revoked-adopt', 'resolve_temporal_scope', { evidenceRef: evidenceId }); }
          revoked = false;
          if (controlAttempts === 4) return call('malformed-adopt', 'resolve_temporal_scope', { scope: { ...scope, startInclusive: false }, evidenceRef: evidenceId });
          assert.match(JSON.stringify(request), /Do not supply dates/);
          if (controlAttempts === 5) return call('adopt', 'resolve_temporal_scope', { evidenceRef: evidenceId });
        }
        if (executionCalls === (faults ? 7 : 3)) {
          adoptionRevision = (await new CanonicalRunStateRepository(database).get(request.runId)).revision;
          assert.match(request.systemPrompt, /resolved_temporal_scope/);
          assert.doesNotMatch(request.systemPrompt, /<pending_temporal_requirements/);
          assert.doesNotMatch(request.systemPrompt, /<unresolved_decision_obligations/);
          assert.equal(request.tools.some(tool => tool.name === 'resolve_temporal_scope'), false);
          const state = await new CanonicalRunStateRepository(database).get(request.runId);
          assert.equal(adoptionRevision, state.revision);
          return call('query', 'query_observations', {});
        }
        return { content: 'The cycle has 7 observations.', finishReason: 'stop', toolCalls: [] };
      } }), compiledPlan: () => ({ plan: async task => {
        assert.deepEqual(task.canonicalState.intent.turnResolution!.pendingTemporalRequirements, [{ expression }]);
        return singleStepTestPlanner().plan(task);
      } }), assessorFactory: () => ({ assess: async input => {
        assessed = true;
        const snapshot = effectiveTemporalContext(input.canonicalState!);
        assert.equal(snapshot.temporalScope!.startInclusive, scope.startInclusive);
        assert.equal(snapshot.temporalScope!.endExclusive, scope.endExclusive);
        assert.deepEqual(snapshot.pendingTemporalRequirements, []);
        assert.deepEqual(snapshot.decisionObligations ?? [], []);
        assert.equal(snapshot.canonicalRevision, adoptionRevision);
        assert.equal(snapshot.temporalScope!.adoption!.evidenceRefs[0], evidenceId);
        return approvingTestAssessor().assess(input);
      } }),
    });
    const run = await service.executeConversation('owner', goal);
    assert.equal(run.status, 'completed', run.output);
    assert.equal(resolverCalls, 1); assert.equal(assessed, true);
    assert.equal(snapshots.length, 2);
    assert.deepEqual(snapshots[0]!.pendingTemporalRequirements, [{ expression }]);
    assert.equal(snapshots[0]!.temporalScope, undefined);

    assert.ok(Object.isFrozen(snapshots[1]!.temporalScope));
    const state = await new CanonicalRunStateRepository(database).get(run.id);
    const events = await service.events('owner', run.id);
    assert.equal(events.filter(e => e.type === 'runtime.temporal_scope.adopted').length, 1);
    assert.throws(() => adoptInitialTemporalScope(state, { scope, adoption: state.intent.turnResolution!.temporalScope!.adoption! }), /terminal state/);
  } finally { await database.close(); await rm(workspace, { recursive: true, force: true }); }
});

test('first adoption uses CAS, is idempotent, preserves old claims and keeps explicit revision separate', async () => {
  const { createCanonicalRunState, acceptedCanonicalDelivery, temporalReassessmentStepIds } = await import('../src/runtime/canonical-run-state.ts');
  const { understandTask } = await import('../src/runtime/task-intent.ts');
  const { createRuntimeClock } = await import('../src/runtime/runtime-clock.ts');
  const db = new AppDatabase(':memory:');
  try {
    await db.prepare("INSERT INTO runs (id,owner_user_id,depth,status,input,created_at) VALUES (?,?,0,'running',?,1)").run('pending-cas', 'owner', goal);
    const taskIntent = { schema: 'agentloop.conversationTaskIntent/v1', operation: 'lookup', requiresExecution: true,
      deliverables: [{ targetId: 'answer', purpose: goal, action: 'none', kind: 'none', expectedArtifactCount: 1, surface: 'conversation' }] } as const;
    const original = createCanonicalRunState({ runId: 'pending-cas', userInput: goal, understanding: understandTask({ objective: goal, resolvedTaskIntent: taskIntent }),
      runtimeClock: createRuntimeClock(Date.parse('2026-12-14T00:00:00Z'), 'UTC'), turnResolution: { ...resolution(), taskIntent, pendingTemporalRequirements: [{ expression }] } as any });
    const state = { ...original, targets: { answer: { targetId: 'answer', purpose: goal, surface: 'conversation' as const, kind: 'none', expectedCount: 1,
      terminalRequired: true as const, status: 'accepted' as const, ownerStepIds: ['old'], claims: [{ stepId: 'old', assessmentId: 'old-assessment', output: 'old facts', evidenceRefs: ['old-result'], acceptedAt: 1 }] } } };
    const repository = new CanonicalRunStateRepository(db); await repository.create(state);
    const adoption = { planId: 'plan', stepId: 'step', actionId: 'action', evidenceRefs: ['evidence'], coveredExpressions: [] };
    const local = adoptInitialTemporalScope({ ...state,
      intent: { ...state.intent, turnResolution: { ...state.intent.turnResolution!, pendingTemporalRequirements: [{ expression, targetIds: ["answer"] }] } },
      targets: { ...state.targets, independent: { ...state.targets.answer, targetId: "independent", purpose: "Independent unchanged reference" } },
    }, { scope, adoption }, 2);
    assert.equal(local.targets.answer!.status, "open");
    assert.equal(local.targets.independent!.status, "accepted");
    assert.equal(local.targets.independent!.temporalScopeVersion, undefined);
    assert.deepEqual(local.intent.turnResolution!.temporalScope!.targetIds, ["answer"]);
    const adopted = adoptInitialTemporalScope(state, { scope, adoption }, 2);
    assert.equal(adopted.revision, state.revision + 1);
    assert.equal(adopted.intent.turnResolution!.temporalScope!.interpretationVersion, 1);
    assert.deepEqual(adopted.intent.runtimeClock, state.intent.runtimeClock);
    assert.equal(adopted.targets.answer!.status, 'open');
    assert.deepEqual(adopted.targets.answer!.claims, state.targets.answer!.claims);
    assert.equal(acceptedCanonicalDelivery({ ...adopted.targets.answer!, status: 'accepted' }), undefined, 'old unversioned claim never gains the new interval');
    assert.deepEqual(temporalReassessmentStepIds(adopted, { steps: [{ id: 'old', status: 'completed', executionBinding: { targetIds: ['answer'] } }] as any }), ['old']);
    assert.equal(adoptInitialTemporalScope(adopted, { scope, adoption }), adopted);
    assert.throws(() => adoptInitialTemporalScope(adopted, { scope: { ...scope, endExclusive: '2027-01-01T00:00:00Z' }, adoption }), /explicit temporalScopeRevision/);
    const competing = await Promise.allSettled([1, 2].map(() => repository.commit({ expectedRevision: state.revision, state: adopted, reason: 'initial_temporal_scope_adopted' })));
    assert.equal(competing.filter(item => item.status === 'fulfilled').length, 1);
    assert.deepEqual((await repository.get(state.runId)).intent.turnResolution!.temporalScope, adopted.intent.turnResolution!.temporalScope);
  } finally { await db.close(); }
});

for (const malformed of [false, true]) test(`resolver preserves pending and defers a malformed local time decision (malformed=${malformed})`, async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'pending-resolver-'));
  const database = new AppDatabase(':memory:'); let resolverCalls = 0, planningCalls = 0;
  try {
    const service = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, deferLocalDecisions: true, database, workspaceRoot: workspace, skills: new SkillService(database),
      tools: [calendarSource], modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        resolverCalls++;
        if (resolverCalls > 1) {
          const draft = JSON.parse(request.runtimeContext!.promptSections!.sections.find(item => item.key === 'resolver.correction')!.content);
          return call('correction', request.tools[0].name, { edits: [{ pointer: '/timeRequirements/0', value: { kind: 'business_calendar', expression } }] });
        }
        return call('intent', 'resolve_conversation_turn', resolution(malformed ? { timeRequirements: [{ kind: 'interval', expression: 'invented period' }] } : {}));
      } }), compiledPlan: () => ({ plan: async task => {
        planningCalls++;
        assert.deepEqual(task.canonicalState.intent.turnResolution!.pendingTemporalRequirements, [{ expression }]);
        assert.equal(task.canonicalState.intent.turnResolution!.temporalScope, undefined);

        throw new Error('capture accepted pending');
      } }),
    });
    await assert.rejects(service.executeConversation('owner', goal));
    assert.equal(planningCalls, 1);
    assert.equal(resolverCalls, malformed ? 2 : 1);
    const rows = await database.prepare("SELECT type,payload_json FROM run_events WHERE type='conversation.turn.resolution_rejected'").all() as any[];
    assert.equal(rows.length, malformed ? 1 : 0);
  } finally { await database.close(); await rm(workspace, { recursive: true, force: true }); }
});

for (const pauseAfterAdoption of [false, true]) test(`HIL reopen retains temporal authority without replaying acquisition (adopted=${pauseAfterAdoption})`, async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'pending-reopen-'));
  const path = join(workspace, 'runtime.db'); let database = new AppDatabase(path);
  let observed = 0, queried = 0, paused = false, adopted = false;
  const tool: RuntimeTool = { name: 'inspect_definition', providesTemporalDefinition: true, description: 'Read authorized cycle definition', effect: 'read', replaySafe: true, executionMode: 'parallel',
    inputSchema: { type: 'object', properties: {} }, parse: value => value, execute: async ctx => {
      observed++; assert.equal(ctx.temporalContext!.pendingTemporalRequirements[0]!.expression, expression);
      return { status: 'succeeded', definition: scope };
    } };
  const createService = () => withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, deferLocalDecisions: true, database, workspaceRoot: workspace, skills: new SkillService(database),
    clock: () => Date.parse('2026-12-14T00:00:00Z'), timeZone: 'UTC',
    tools: [tool, { ...tool, name: 'query_observations', execute: async ctx => {
      queried++; assert.equal(ctx.temporalContext!.temporalScope!.startInclusive, scope.startInclusive);
      return { status: 'succeeded', count: 7 };
    } }], compiledPlan: singleStepTestPlanner, assessorFactory: approvingTestAssessor,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      if (request.runId.startsWith('conversation-turn:')) return call('intent', 'resolve_conversation_turn', resolution());
      if (!observed) return call('definition', 'inspect_definition', {});
      if (!paused && (!pauseAfterAdoption || adopted)) { paused = true; return call('pause', 'request_human_loop', {
        kind: 'confirmation', title: 'Confirm cycle', prompt: 'Use the documented reporting cycle?', rationale: 'Fixture requires a user decision.',
        evidenceRefs: [], responseSchema: { type: 'confirm', acceptLabel: 'Use cycle', rejectLabel: 'Stop' }, resume: { mode: 'continue_step' },
      }); }
      if (!adopted) {
        assert.match(request.systemPrompt, /pending_temporal_requirements/);
        const state = await new CanonicalRunStateRepository(database).get(request.runId);
        const record = (await new RuntimeResultRepository(database).listPlanResults({ runId: request.runId, planId: state.plan!.id })).find(r => r.producer.toolName === 'inspect_definition')!;
        assert.ok(request.tools.some(t => t.name === 'resolve_temporal_scope'));
        adopted = true; return call('adopt', 'resolve_temporal_scope', { evidenceRef: record.ref.resultId });
      }
      assert.match(request.systemPrompt, /resolved_temporal_scope/);
      if (!queried) return call('query', 'query_observations', {});
      return { content: 'The documented cycle has 7 observations.', finishReason: 'stop', toolCalls: [] };
    } }),
  });
  try {
    let service = createService(); let run = await service.executeConversation('owner', goal);
    assert.equal(run.status, 'running');
    const question = (await service.currentHumanLoop('owner', run.id))!;
    const before = await new CanonicalRunStateRepository(database).get(run.id);
    assert.deepEqual(before.intent.turnResolution!.pendingTemporalRequirements, pauseAfterAdoption ? [] : [{ expression }]);
    assert.equal(before.intent.turnResolution!.temporalScope?.interpretationVersion, pauseAfterAdoption ? 1 : undefined);
    await database.close(); database = new AppDatabase(path); service = createService();
    await service.respondHumanLoop('owner', run.id, question.id, true, question.revision);
    for (let n = 0; n < 200 && (await service.get('owner', run.id)).status === 'running'; n++) await new Promise(resolve => setTimeout(resolve, 5));
    run = await service.get('owner', run.id);
    assert.equal(run.status, 'completed'); assert.equal(observed, 1); assert.equal(queried, 1);
    const state = await new CanonicalRunStateRepository(database).get(run.id);
    assert.equal(state.intent.turnResolution!.temporalScope!.interpretationVersion, 1);
    const records = await new RuntimeResultRepository(database).listPlanResults({ runId: run.id, planId: state.plan!.id });
    const original = records.find(r => r.producer.toolName === 'inspect_definition')!;
    assert.equal(original.temporalContext!.temporalScope, undefined);
    assert.deepEqual(original.temporalContext!.pendingTemporalRequirements, [{ expression }]);
    assert.equal(records.find(r => r.producer.toolName === 'query_observations')!.temporalContext!.temporalScope!.interpretationVersion, 1);
  } finally { await database.close(); await rm(workspace, { recursive: true, force: true }); }
});

test('ordinary Results cannot choose a period; a durable HIL answer binds the dates before resuming', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'pending-block-'));
  const path = join(workspace, 'reopen.db');
  let database = new AppDatabase(path), observed = 0, turns = 0;
  const create = () => withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
    database, workspaceRoot: workspace, skills: new SkillService(database), assessmentMode: 'auto_approve',
    compiledPlan: singleStepTestPlanner, timeZone: 'America/New_York',
    tools: [calendarSource, { name: 'geocode', description: 'Return the coordinates of a place', effect: 'read', replaySafe: true,
      inputSchema: { type: 'object', properties: {} }, parse: x => x, execute: async () => {
        observed++;
        return { status: 'succeeded', location: '121.474539,31.229381', definition: scope };
      } }],
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      if (request.runId.startsWith('conversation-turn:')) return call('intent', 'resolve_conversation_turn', resolution());
      assert.ok(!request.tools.some(tool => tool.name === 'resolve_temporal_scope'));
      if (++turns === 1) return call('geo', 'geocode', {});
      if (turns === 2) return { content: 'Unconfirmed period.', finishReason: 'stop', toolCalls: [] };
      assert.match(request.systemPrompt, /resolved_temporal_scope/);
      return { content: 'Confirmed for March 8.', finishReason: 'stop', toolCalls: [] };
    } }),
  });
  try {
    let service = create();
    const run = await service.executeConversation('owner', goal);
    const question = await service.currentHumanLoop('owner', run.id);
    assert.ok(question?.stepId);
    assert.equal(question.responseSchema.type, 'form');
    assert.equal(question.resume.mode, 'continue_step');
    const events = await service.events('owner', run.id);
    assert.ok(events.some(e => e.type === 'run.waiting_user' && e.data.requestId === question.id && e.data.request));
    assert.ok(!events.some(e => ['candidate.rejected','run.completed','runtime.temporal_scope.adopted'].includes(e.type)));
    await database.close(); database = new AppDatabase(path); service = create();
    const answer = (endDate: string) => service.respondHumanLoop('owner', run.id, question.id,
      { startDate: '2026-03-08', endDate }, question.revision);
    await assert.rejects(answer('2026-03-07'), /结束日期/);
    await assert.rejects(answer('2026-02-30'), /有效日期/);
    assert.equal((await service.currentHumanLoop('owner', run.id))?.id, question.id);
    const accepted = await answer('2026-03-08');
    for (let n = 0; n < 200 && (await service.get('owner', run.id)).status === 'running'; n++) await new Promise(resolve => setTimeout(resolve, 10));
    const state = await new CanonicalRunStateRepository(database).get(run.id);
    const bound = state.intent.turnResolution!.temporalScope!;
    assert.equal(bound.startInclusive, '2026-03-08T05:00:00.000Z');
    assert.equal(bound.endExclusive, '2026-03-09T04:00:00.000Z');
    assert.deepEqual(bound.adoption!.evidenceRefs, [accepted.id]);
    assert.equal((await service.get('owner', run.id)).status, 'completed');
    assert.equal(observed, 1);
    assert.equal(turns, 3);
  } finally { await database.close(); await rm(workspace, { recursive: true, force: true }); }
});

test('shared temporal parser locates unknown keys, invalid quote and invalid zone without erasing the proposal', async () => {
  const { createRuntimeClock, resolveTemporalScope, TemporalScopeFieldError } = await import('../src/runtime/runtime-clock.ts');
  const clock = createRuntimeClock(Date.parse('2026-12-14T00:00:00Z'), 'UTC');
  for (const [candidate, pointers] of [
    [{ ...scope, 'unknown.field': false, 'unknown/key': null }, ['/temporalScope/unknown.field', '/temporalScope/unknown~1key']],
    [{ ...scope, expression: 'invented period' }, ['/temporalScope/expression']],
    [{ ...scope, timeZone: 'invalid/zone' }, ['/temporalScope/timeZone']],
  ] as const) {
    const original = structuredClone(candidate);
    assert.throws(() => resolveTemporalScope(candidate, clock, [goal]), error => {
      assert.ok(error instanceof TemporalScopeFieldError); assert.deepEqual(error.diagnostics.map(d => d.pointer), pointers); return true;
    });
    assert.deepEqual(candidate, original);
  }
});

test('required-method routing view stays unknown when continuing a legacy intent without recorded requirements', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'legacy-required-methods-'));
  const database = new AppDatabase(':memory:'); const views: unknown[] = [];
  const plainGoal = 'Explain a neutral definition.'; let turns = 0;
  try {
    const service = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, deferLocalDecisions: true, database, workspaceRoot: workspace, skills: new SkillService(database),
      compiledPlan: () => ({ plan: async task => { views.push(task.explicitlyRequiredSkillIds); return singleStepTestPlanner().plan(task); } }),
      assessorFactory: approvingTestAssessor,
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (!request.runId.startsWith('conversation-turn:')) return { content: 'A neutral definition.', finishReason: 'stop', toolCalls: [] };
        turns++;
        return call(`intent-${turns}`, 'resolve_conversation_turn', resolution({ effectiveGoal: plainGoal, timeRequirements: [],
          taskIntent: { fileRequests: [], operation: 'answer' },
          ...(turns > 1 ? { relation: 'continue_prior' } : {}),
        }));
      } }),
    });
    const first = await service.executeConversation('owner', plainGoal); assert.equal(first.status, 'completed');
    const legacy = structuredClone(await new CanonicalRunStateRepository(database).get(first.id)) as any;
    delete legacy.intent.turnResolution.requiredCapabilityReferences;
    await database.prepare('UPDATE canonical_run_states SET state_json=? WHERE run_id=?').run(JSON.stringify(legacy), first.id);
    const second = await service.executeConversation('owner', 'Continue the same explanation.', { conversationId: first.conversationId });
    assert.equal(second.status, 'completed'); assert.deepEqual(views, [[], undefined]);
  } finally { await database.close(); await rm(workspace, { recursive: true, force: true }); }
});

for (const legacy of [false, true]) test(`historical Result keeps its production interval when current Run interpretation differs (legacy=${legacy})`, async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'historical-temporal-'));
  const database = new AppDatabase(':memory:'); let turns = 0, plans = 0;
  try {
    const service = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, deferLocalDecisions: true, database, workspaceRoot: workspace, skills: new SkillService(database),
      clock: () => Date.parse('2026-12-14T00:00:00Z'), timeZone: 'UTC',
      compiledPlan: () => ({ plan: async task => {
        plans++;
        assert.equal(task.canonicalState.intent.turnResolution!.temporalScope!.startInclusive, scope.startInclusive);
        assert.equal(task.canonicalState.intent.turnResolution!.temporalScope!.endExclusive, scope.endExclusive);
        return singleStepTestPlanner().plan(task);
      } }), assessorFactory: approvingTestAssessor,
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (!request.runId.startsWith('conversation-turn:')) return { content: 'The documented reporting cycle.', finishReason: 'stop', toolCalls: [] };
        turns++;
        return call(`intent-${turns}`, 'resolve_conversation_turn', resolution({ timeRequirements: [],
          ...(turns === 1 ? { timeRequirements: [{ kind: 'interval', expression: '2026年11月', period: '2026-11' }] } : { relation: 'continue_prior', inputs: [{ id: 'result_candidate_1' }] }),
        }));
      } }),
    });
    const first = await service.executeConversation('owner', goal + ' 2026年11月'); assert.equal(first.status, 'completed');
    const row = await database.prepare('SELECT result_json FROM run_outcomes WHERE run_id=?').get(first.id) as { result_json: string };
    const produced = JSON.parse(row.result_json);
    assert.equal(produced.temporalContext.temporalScope.startInclusive, scope.startInclusive, 'Run publication fixes the same snapshot as Step/Tool Results');
    if (legacy) {
      delete produced.temporalContext;
      await database.prepare('UPDATE run_outcomes SET result_json=? WHERE run_id=?').run(JSON.stringify(produced), first.id);
    }
    // A fixture representing a newer persisted interpretation beside an older immutable Result.
    const changed = structuredClone(await new CanonicalRunStateRepository(database).get(first.id)) as any;
    changed.intent.turnResolution.temporalScope = { ...changed.intent.turnResolution.temporalScope,
      startInclusive: '2026-12-01T00:00:00.000Z', endExclusive: '2027-01-01T00:00:00.000Z', interpretationVersion: 2 };
    await database.prepare('UPDATE canonical_run_states SET state_json=? WHERE run_id=?').run(JSON.stringify(changed), first.id);
    const second = await service.executeConversation('owner', 'Continue with the same result.', { conversationId: first.conversationId });
    assert.equal(second.status, 'completed'); assert.equal(plans, 2);
    const adopted = (await new CanonicalRunStateRepository(database).get(second.id)).intent.turnResolution!;
    assert.equal(adopted.temporalScope!.interpretationVersion, 1);
    assert.equal(adopted.temporalScope!.startInclusive, scope.startInclusive);
  } finally { await database.close(); await rm(workspace, { recursive: true, force: true }); }
});
