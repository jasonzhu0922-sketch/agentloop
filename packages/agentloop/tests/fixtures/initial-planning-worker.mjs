import { RESOLVER_ONLY_TEST_POLICY } from "./resolver-only-policy.ts";
import { mock } from "node:test";
import { testDecisions } from "./in-memory-decisions.ts";
import { approvingTestAssessor } from "../runtime-test-helpers.ts";
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
const kernelEntry = process.env.INITIAL_PLANNING_KERNEL_ENTRY ?? new URL('../../src/index.ts', import.meta.url).href;
const api = await import(kernelEntry);
const loadedKernel = { entry: kernelEntry, sha256: createHash('sha256').update(fs.readFileSync(new URL(kernelEntry))).digest('hex'), pid: process.pid };
const root = process.env.INITIAL_PLANNING_ROOT;
const phase = process.argv[2];
const db = new api.AppDatabase(path.join(root, 'state.sqlite'));
const goal = 'Explain the supplied observation 42 for 2026年11月; preserve instrument A and source S.';
const skills = new api.SkillService(db);
let planned = 0, corrected = 0, executed = 0;
const service = new api.RunService({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database: db, skills, assessmentMode: "advisory", assessorFactory: approvingTestAssessor, workspaceRoot: path.join(root, 'workspace'),
  clock: () => Date.parse('2026-12-06T12:00:00Z'), timeZone: 'Asia/Shanghai', promptLayout: 'history-prefix-v1',
  modelFactory: () => ({ limits: { contextWindowTokens: 1000000, maxOutputTokens: 8192 }, complete: async request => {
    if (request.tools[0]?.name === 'resolve_conversation_turn') return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'resolve', name: 'resolve_conversation_turn', arguments: {
      mode: 'execute', relation: 'new_goal', inputs: [], effectiveGoal: goal, evidenceStrategy: 'none',
      userConstraints: [{ op: "add", id: "u2" }], memoryAction: 'none', memoryIntents: [], requiredCapabilityReferences: [],
      timeRequirements: [{ kind: 'interval', expression: '2026年11月', period: '2026-11' }],
      taskIntent: { fileRequests: [] },
    } }] };
    assert.ok(!request.tools.some(t => t.name.startsWith('submit_recovery')), 'pre-admission failures never enter Plan revision');
    executed++;
    assert.match(request.runtimeContext.content, /instrument-A/);
    return { content: 'Instrument A, source S: supplied observation 42 for 2026年11月.', finishReason: 'stop', toolCalls: [] };
  } }),
});
mock.method(service, "planningRuntime", () => ({ identity: { id: 'fixture.model-planner', version: process.env.INITIAL_PLANNER_VERSION ?? '1', kind: 'model' },
    plan: async task => {
      planned++;
      const contexts = [{ schema: 'agentloop.hostExecutionContext/v1', namespace: 'fixture', key: 'scope', revision: '1',
        kind: 'execution_constraint', targetIds: Object.keys(task.canonicalState.targets), content: { owner: 'owner', scope: 'instrument-A' } }];
      return api.compilePlanDraft({ schema: 'agentloop.planDraft/v2', leaves: [{ key: 'answer', objective: goal,
        targetIds: Object.keys(task.canonicalState.targets), execution: { kind: 'conversation' }, inputs: [{ kind: 'result', id: 'future-result' }] }] }, { ...task, executionContexts: contexts });
    },
    repair: async (task, failure) => {
      corrected++;
      assert.equal(task.canonicalState.intent.userInput, goal);
      assert.equal(task.canonicalState.intent.turnResolution.temporalScope.expression, '2026年11月');
      assert.equal(task.executionContexts[0].content.scope, 'instrument-A');
      assert.deepEqual(task.canonicalState.intent.turnResolution.userConstraints, ['preserve instrument A and source S']);
      assert.deepEqual(failure.diagnostics.map(d => d.pointer), ['/leaves/0/inputs/0']);
      assert.ok(task.availableToolNames.includes('computer_read_file'));
      if (phase === 'interrupt') {
        const rows = await db.prepare('SELECT id FROM runs ORDER BY created_at DESC LIMIT 1').all();
        console.log(JSON.stringify({ ready: true, runId: rows[0].id }));
        setInterval(() => {}, 1000);
        await new Promise(() => {});
      }
      const draft = structuredClone(failure.draft);
      delete draft.leaves[0].inputs;
      return api.compilePlanDraft(draft, task);
    },
  }));
try {
  if (phase === 'interrupt' || phase === 'direct') {
    const run = await service.executeConversation('owner', goal);
    const { plan } = await service.plan('owner', run.id);
    assert.equal(plan.version, 1);
    assert.deepEqual(plan.steps[0].executionBinding.targetIds, ['answer']);
    assert.equal(plan.steps[0].executionBinding.executionContexts[0].content.scope, 'instrument-A');
    console.log(JSON.stringify({ status: run.status, runId: run.id, planned, corrected, executed, output: run.output, loadedKernel }));
  } else {
    const rows = await db.prepare('SELECT id FROM runs ORDER BY created_at DESC LIMIT 1').all();
    const runId = rows[0].id;
    if (phase === 'route') {
      const actions = new api.RuntimeActionRepository(db);
      await actions.requireRecoveryReview({ runId, reason: 'worker_lease_expired', replayPolicy: 'safe' });
      await service.advanceRecovery('owner', runId);
    } else await service.reconcilePlanningRecoveries([runId]);
    await service.whenRunIdle(runId);
    const run = await service.get('owner', runId);
    const { plan } = await service.plan('owner', runId);
    assert.equal(plan.version, 1);
    assert.deepEqual(plan.steps[0].executionBinding.targetIds, ['answer']);
    assert.equal(plan.steps[0].executionBinding.executionContexts[0].content.scope, 'instrument-A');
    const events = await service.events('owner', runId);
    const plans = await db.prepare('SELECT id FROM plans WHERE run_id=?').all(runId);
    assert.ok(events.every(e => !Object.hasOwn(e.data, 'privateInitialPlanningFailure')));
    assert.equal(events.filter(e => e.type === 'human_loop.requested').length, 0);
    assert.equal(events.filter(e => e.type === 'recovery.proposal_attempt_started').length, 0);
    console.log(JSON.stringify({ runId, status: run.status, output: run.output, planned, corrected, executed, plans: plans.length,
      events: events.map(e => e.type), loadedKernel }));
    fs.writeFileSync(path.join(root, 'public-events.json'), JSON.stringify(events));
  }
} finally { await service.closeRunEvents(); await db.close(); }
