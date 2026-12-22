import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testPlanner } from "./fixtures/in-memory-decisions.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import { registeredTestTools } from "./registered-runtime-tools.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { AppDatabase } from "../src/storage/database.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { compilePlanDraft, GraphDecisionRuntime } from "../src/planning/planner.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import { applyPlanFieldEdits } from "../src/planning/plan-diagnostics.ts";
import { InitialPlanning } from "../src/planning/initial-planning.ts";
import { ModelRecoveryPlanner } from "../src/runtime/recovery-planning.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { approvingTestAssessor, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

const worker = new URL('./fixtures/initial-planning-worker.mjs', import.meta.url);
const runWorker = (root: string, phase: string, extra: Record<string, string> = {}) => {
  const child = spawn(process.execPath, [worker.pathname, phase], { env: { ...process.env, INITIAL_PLANNING_ROOT: root, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', value => { stdout += value; }); child.stderr.on('data', value => { stderr += value; });
  const done = new Promise<any>((resolve, reject) => { child.once('error', reject); child.once('exit', code => code === 0
    ? resolve(JSON.parse(stdout.trim().split('\n').at(-1)!)) : reject(new Error(`${code}: ${stderr}\n${stdout}`))); });
  return { child, done, output: () => stdout };
};

test('fixed compilation failure without a corrector stops once with technical cause, never user authorization', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'initial-fixed-')); const db = new AppDatabase(':memory:'); let planned = 0, models = 0;
  try {
    const runs = new RunService({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY,
      planner: { descriptor: { ...testPlanner.descriptor, id: 'fixed', kind: 'deterministic', purposes: ['work_graph'] },
        prepare(view) {
          planned++;
          return { kind: 'proposal', proposal: { schema: 'agentloop.planDraft/v2', leaves: [{
            key: 'answer', objective: view.goal, targetIds: [...view.targetIds], dependsOn: ['missing'], execution: { kind: 'conversation' },
          }] } };
        } },
    }, database: db, workspaceRoot: root, skills: new SkillService(db),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async () => { models++; throw new Error('unexpected model'); } }) });
    let failure: any;
    try { await runs.execute('owner', 'Explain the supplied value.'); } catch (error) { failure = error; }
    assert.equal(failure.code, 'PLANNING_ERROR'); assert.equal(failure.details.initialPlanningTechnicalFailure, true);
    const run = await runs.get('owner', failure.details.runId); assert.equal(run.status, 'failed');
    const events = await runs.events('owner', run.id);
    assert.equal(events.filter(event => event.type === 'planning.initial.rejected').length, 1);
    assert.equal(events.some(event => event.type === 'planning.turn.started' || event.type === 'planning.initial.correction_started'), false);
    assert.equal(planned, 1); assert.equal(models, 0); assert.equal(await runs.currentHumanLoop('owner', run.id), undefined);
    assert.equal((await db.prepare('SELECT id FROM plans WHERE run_id=?').all(run.id)).length, 0);
  } finally { await db.close(); await fs.rm(root, { recursive: true, force: true }); }
});

for (const reopen of [false, true]) test(`initial compiler correction reaches one admitted Plan and execution (reopen=${reopen})`, { timeout: 20000 }, async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'initial-reopen-')); await fs.mkdir(join(root, 'workspace'));
  try {
    if (reopen) {
      const first = runWorker(root, 'interrupt'); void first.done.catch(() => {});
      try {
        for (let n = 0; n < 500 && !first.output().includes('"ready":true'); n++) await new Promise(r => setTimeout(r, 10));
        assert.match(first.output(), /"ready":true/);
        const db = new AppDatabase(join(root, 'state.sqlite'));
        assert.equal((await db.prepare('SELECT id FROM plans').all()).length, 0); await db.close();
      } finally { first.child.kill('SIGKILL'); await new Promise<void>(r => first.child.once('exit', () => r())); }
      const result = await runWorker(root, 'route').done;
      assert.equal(result.status, 'completed'); assert.equal(result.plans, 1);
      assert.equal(result.planned, 0, 'same model strategy version resumes its corrector, not the unchanged generator');
      assert.equal(result.corrected, 1); assert.equal(result.executed, 1); assert.match(result.output, /42/);
      assert.ok(result.events.includes('planning.initial.recovery_routed'));
      t.diagnostic(JSON.stringify({ reopen, runId: result.runId, loadedKernel: result.loadedKernel, plans: result.plans }));
    } else {
      const result = await runWorker(root, 'direct').done;
      assert.equal(result.status, 'completed'); assert.equal(result.planned, 1); assert.equal(result.corrected, 1); assert.equal(result.executed, 1);
      t.diagnostic(JSON.stringify({ reopen, runId: result.runId, loadedKernel: result.loadedKernel }));
    }
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('fixed compiler failure stops without delegating the workflow to a corrector', async () => {
  const db = new AppDatabase(':memory:'); let generated = 0, corrected = 0;
  try {
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database: db, skills: new SkillService(db), assessorFactory: approvingTestAssessor, compiledPlan: () => ({
      identity: { id: 'fixed', version: '1', kind: 'deterministic' }, plan: async task => { generated++; return compilePlanDraft({ schema: 'agentloop.planDraft/v2', leaves: [{ key: 'answer', objective: 'Answer', targetIds: [], dependsOn: ['missing'] }] }, task); },
      repair: async (task, failure) => { corrected++; return compilePlanDraft(failure.draft as any, task); },
    }), modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async () => { throw new Error('unexpected model'); } }) });
    await assert.rejects(runs.execute('owner', 'Answer the supplied question.'), (error: any) => error.details.initialPlanningReason === 'fixed_proposal_rejected');
    assert.equal(generated, 1); assert.equal(corrected, 0);
  } finally { await db.close(); }
});

test('a returned unadmitted proposal is corrected through initial admission, without a versioned revision', async () => {
  const db = new AppDatabase(':memory:'); let planned = 0, corrected = 0, executed = 0;
  try {
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database: db, skills: new SkillService(db), assessorFactory: approvingTestAssessor, compiledPlan: () => ({
      identity: { id: 'model.proposal', version: '1', kind: 'model' },
      plan: async task => { planned++; return { goal: task.canonicalState.intent.userInput, selectedSkillIds: [], steps: [] }; },
      repair: async (task, failure) => {
        corrected++; assert.deepEqual(failure.proposal!.steps, []); assert.equal(failure.code, 'PLAN_NOT_ADMITTED');
        assert.equal((await db.prepare('SELECT id FROM plans').all()).length, 0);
        return compilePlanDraft({ schema: 'agentloop.planDraft/v2', leaves: [{ key: 'answer', objective: task.canonicalState.intent.userInput, execution: { kind: 'conversation' },
          targetIds: Object.keys(task.canonicalState.targets) }] }, task);
      },
    }), modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async () => { executed++;
      return { content: 'The supplied value is 42.', finishReason: 'stop', toolCalls: [] }; } }) });
    const run = await runs.execute('owner', 'Explain the supplied value 42.');
    assert.equal(run.status, 'completed'); assert.equal(planned, 1); assert.equal(corrected, 1); assert.equal(executed, 1);
    const { plan } = await runs.plan('owner', run.id); assert.equal(plan.version, 1);
    const events = await runs.events('owner', run.id);
    assert.equal(events.filter(e => e.type === 'recovery.plan_revision_applied' || e.type === 'human_loop.requested').length, 0);
  } finally { await db.close(); }
});

test('an explicit application GraphDecisionRuntime stops an unchanged rejected draft without asking the user to retry', async () => {
  const db = new AppDatabase(':memory:');
  let resolverCalls = 0, planningCalls = 0;
  try {
    const goal = 'Explain the supplied value 42.';
    const runs = new RunService({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY, planner: { ...testPlanner, descriptor: { ...testPlanner.descriptor, purposes: ["work_graph"] } } }, database: db, skills: new SkillService(db), maxPlanningTurns: 3,
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (!request.plannerRequest && request.runId.startsWith('conversation-turn:')) {
          resolverCalls++;
          return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'intent', name: 'resolve_conversation_turn', arguments: {
            mode: 'execute', relation: 'new_goal', inputs: [], effectiveGoal: goal,
            taskIntent: { fileRequests: [], operation: 'analysis' },
            evidenceStrategy: 'none', userConstraints: [],
            memoryAction: 'none', memoryIntents: [], requiredCapabilityReferences: [],
          } }] };
        }
        if (request.plannerRequest) {
          planningCalls++;
          return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: `plan-${planningCalls}`, name: 'submit_outcome_plan', arguments: {
            schema: 'agentloop.planDraft/v2', shape: 'single_leaf',
            leaves: [{ key: 'answer', objective: 'Explain the supplied value.', role: 'deliver', targetIds: ['answer'],
              execution: { kind: 'capabilities', capabilityIds: ['conversation_delivery', 'invented-capability'] } }],
          } }] };
        }
        throw new Error('No Step should execute for a repeated invalid Plan');
      } }) });
    let runId: string | undefined;
    try { runId = (await runs.executeConversation('owner', goal)).id; }
    catch (error) { runId = (error as { details?: { runId?: string } }).details?.runId; }
    assert.ok(runId);
    const run = await runs.get('owner', runId);
    assert.equal(run.status, 'failed');
    assert.equal(planningCalls, 2, 'the identical rejected proposal is stopped at the no-progress boundary');
    assert.equal(resolverCalls, 1);
    assert.equal(await runs.currentHumanLoop('owner', run.id), undefined, 'an unchanged technical failure is not turned into a user retry prompt');
    const events = await runs.events('owner', run.id);
    assert.ok(events.some(event => event.type === 'planning.repair.decided' && event.data.decision === 'repeated_failure'));
    assert.ok(events.some(event => event.type === 'run.failed' && event.data.code === 'PLANNING_ERROR'));
    assert.equal((await db.prepare('SELECT id FROM plans WHERE run_id=?').all(run.id)).length, 0);
  } finally { await db.close(); }
});

test('an application v2 Planner retry after host reopen preserves protocol and user authority', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'draft-protocol-upgrade-'));
  const dbPath = join(root, 'runtime.db');
  let db = new AppDatabase(dbPath);
  let resolverCalls = 0, planningCalls = 0;
  try {
    const goal = 'Explain the supplied value 42.';
    const openRunService = () => new RunService({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY, planner: { ...testPlanner, descriptor: { ...testPlanner.descriptor, purposes: ["work_graph"] } } },
      database: db, skills: new SkillService(db), workspaceRoot: root, assessorFactory: approvingTestAssessor, maxPlanningTurns: 2,
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (!request.plannerRequest && request.runId.startsWith('conversation-turn:')) {
          resolverCalls++;
          return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'intent', name: 'resolve_conversation_turn', arguments: {
            mode: 'execute', relation: 'new_goal', inputs: [], effectiveGoal: goal,
            taskIntent: { fileRequests: [], operation: 'analysis' },
            evidenceStrategy: 'none', userConstraints: [],
            memoryAction: 'none', memoryIntents: [], requiredCapabilityReferences: [],
          } }] };
        }
        if (request.plannerRequest) {
          planningCalls++;
          assert.match(request.systemPrompt, /Test planner for work_graph/);
          assert.ok(request.runtimeContext?.content.includes('Explain the supplied value 42.'));
          if (planningCalls === 1) throw new (await import('../src/shared/errors.ts')).AppError('PLANNING_ERROR', 'Temporary planning service failure', 422);
          assert.match(request.runtimeContext?.content ?? '', /humanLoopAnswers|Use one more attempt|再.*尝试/u,
            'the authorized retry receives the scoped permission in current user authority');
          return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'plan', name: 'submit_outcome_plan', arguments: {
            schema: 'agentloop.planDraft/v2', shape: 'single_leaf',
            leaves: [{ key: 'answer', objective: 'Explain the supplied value 42.', role: 'deliver', targetIds: ['answer'], execution: { kind: 'conversation' } }],
          } }] };
        }
        return { content: 'The supplied value is 42.', finishReason: 'stop', toolCalls: [] };
      } }) });
    const before = openRunService();
    const run = await before.executeConversation('owner', goal);
    await before.whenRunIdle(run.id);
    const request = await before.currentHumanLoop('owner', run.id);
    assert.ok(request);
    await db.close();
    db = new AppDatabase(dbPath);
    const runs = openRunService();
    const answer = await runs.respondHumanLoop('owner', run.id, request.id, true, request.revision);
    assert.equal(answer.value, true);
    await runs.whenRunIdle(run.id);
    assert.equal((await runs.get('owner', run.id)).status, 'completed');
    assert.equal(resolverCalls, 1, 'the already resolved conversation intent is recovered from the event ledger');
    assert.equal(planningCalls, 2);
    const events = await runs.events('owner', run.id);
    assert.equal(events.filter(event => event.type === 'conversation.turn.resolved').length, 1);
    assert.equal(events.filter(event => event.type === 'conversation.turn.resolution.reused').length, 0,
      'the canonical state already owns the original resolved intent after the first planning attempt');
  } finally { await db.close(); await fs.rm(root, { recursive: true, force: true }); }
});

test('no-Plan recovery schema offers no Plan revision or Step resume', async () => {
  const input = 'Explain the supplied value'; const state = createCanonicalRunState({ runId: 'schema-run', userInput: input, understanding: understandTask({ objective: input }) });
  const action: any = { id: 'recovery', revision: 1, kind: 'recovery_review',  state: 'recovery_required', metadata: {} };
  const result = await new ModelRecoveryPlanner({ limits: TEST_MODEL_LIMITS, complete: async request => {
    const tool = request.tools[0]; const serialized = JSON.stringify(tool.inputSchema);
    assert.doesNotMatch(serialized, /revise_plan|resume_step|basePlanVersion|planRevision/);
    return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'fail', name: 'submit_recovery_decision', arguments: {
      decision: 'fail', rationale: 'Use the initial compiler path.', evidenceRefs: [],
    } }] };
  } }).decide({ runId: state.runId, userInput: input, action, canonicalState: state, events: [], userResponses: [] });
  assert.equal(result.decision, 'fail');
  await assert.rejects(new ModelRecoveryPlanner({ limits: TEST_MODEL_LIMITS, complete: async () => ({
    content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'invalid', name: 'submit_recovery_replan', arguments: {
      rationale: 'No admitted Plan', evidenceRefs: [],
      plan: { schema: 'agentloop.planDraft/v2', leaves: [] },
    } }],
  }) }).decide({ runId: state.runId, userInput: input, action, canonicalState: state, events: [], userResponses: [] }),
    (error: any) => error.code === 'PLANNING_ERROR' && /admitted Plan/.test(error.message));
});

test('application compiler diagnostics preserve the v2 target and regenerate only after a Host version change', async () => {
  const goal = 'Explain the supplied observations.';
  const state = createCanonicalRunState({ runId: 'compiler-run', userInput: goal, understanding: understandTask({ objective: goal,
    resolvedTaskIntent: { schema: 'agentloop.conversationTaskIntent/v1', operation: 'analysis', requiresExecution: true,
      deliverables: [{ targetId: 'answer', purpose: goal, expectedArtifactCount: 1, action: 'none', kind: 'none', surface: 'conversation' }] } }) });
  const task: any = { runId: state.runId, canonicalState: state, availableSkills: [], availableToolNames: [], availableTools: registeredTestTools([]) };
  let repairs = 0;
  const events: any[] = [];
  const coordinator = new InitialPlanning({ identity: { id: 'application.compiler', version: '1', kind: 'model' },
    plan: async input => compilePlanDraft({ schema: 'agentloop.planDraft/v2', leaves: [{ key: 'answer', objective: goal,
      targetIds: ['answer'], dependsOn: ['missing'], execution: { kind: 'conversation' } }] }, input),
    repair: async (input, failure) => {
      repairs++; assert.equal(input.canonicalState, state);
      assert.match(failure.feedback, /unknown dependency/);
      assert.deepEqual((failure.draft as any).leaves[0].dependsOn, ['missing']);
      const draft = applyPlanFieldEdits(failure.draft, failure.attempt, failure.diagnostics, {
        expectedRevision: failure.attempt, edits: [{ pointer: "/leaves/0/dependsOn/0", remove: true }],
      });
      return compilePlanDraft(draft, input);
    },
  }, []);
  const proposal = await coordinator.propose(task, undefined, async event => { events.push(event); });
  assert.equal(repairs, 1); assert.deepEqual(proposal.steps[0].targetIds, ['answer']);
  assert.deepEqual(proposal.steps[0].dependencies, []);
  assert.equal(events.filter(e => e.type === 'planning.initial.rejected').length, 1);
  let generated = 0;
  const newer = new InitialPlanning({ identity: { id: 'application.compiler', version: '2', kind: 'model' },
    plan: async () => { generated++; return proposal; } }, events);
  await newer.propose(task); assert.equal(generated, 1);
});

for (const Model of [OpenAICompatibleModel, ResponsesModel]) test(`${Model.name}: no-Plan recovery exposes only legal actions on the actual wire`, async t => {
  const sent: any[] = [];
  let actionId = 'action-one';
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body)); sent.push(body);
    assert.doesNotMatch(JSON.stringify(body.tools), /revise_plan|resume_step|planRevision|basePlanVersion/);
    const args = JSON.stringify({ decision: 'fail', rationale: 'Initial planning belongs to its original compiler.', evidenceRefs: [] });
    return Response.json(Model === ResponsesModel ? { status: 'completed', output: [{ type: 'function_call', id: 'tool', call_id: 'tool', name: 'submit_recovery_decision', arguments: args }] }
      : { choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: '', tool_calls: [{ id: 'tool', type: 'function', function: { name: 'submit_recovery_decision', arguments: args } }] } }] });
  });
  const model = new Model({ baseUrl: 'https://initial-boundary.example.test/v1', apiKey: 'fixture', model: 'fixture', contextWindowTokens: 128000,
    maxOutputTokens: 4096, maxAttempts: 1, promptLayout: 'history-prefix-v1' });
  const state = createCanonicalRunState({ runId: 'no-plan-wire', userInput: 'Explain the value', understanding: understandTask({ objective: 'Explain the value' }) });
  for (actionId of ['action-one', 'action-two']) await new ModelRecoveryPlanner(model).decide({ runId: state.runId, userInput: state.intent.userInput,
    canonicalState: state, events: [], userResponses: [], action: { id: actionId, revision: 1, state: 'recovery_required', kind: 'recovery_review',  metadata: {} } as any });
  const head = (body: any) => Model === ResponsesModel ? body.instructions : body.messages[0].content;
  assert.equal(head(sent[0]), head(sent[1])); assert.doesNotMatch(head(sent[0]), /action-one|action-two/);
  const items = sent[1].input ?? sent[1].messages;
  assert.ok(['system', 'developer'].includes(items.at(-1).role)); assert.match(JSON.stringify(items.at(-1)), /action-two/);
});
