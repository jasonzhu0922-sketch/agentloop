import { conversationDecisionResponse } from "./runtime-test-helpers.ts";
import { testPlanner } from "./fixtures/in-memory-decisions.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { conversationDecisionToolName } from './runtime-test-helpers.ts';
import test from 'node:test';
import { AppDatabase } from '../src/storage/database.ts';
import { RunService } from '../src/runtime/run-service.ts';
import { SkillService } from '../src/skills/skill-service.ts';
import { PlanRepository } from '../src/planning/plan-repository.ts';
import { RuntimeActionRepository } from '../src/runtime/runtime-action-repository.ts';
import { RuntimeResultRepository } from '../src/runtime/runtime-result-repository.ts';
import { CanonicalRunStateRepository } from '../src/runtime/canonical-run-state-repository.ts';
import { GraphDecisionRuntime } from '../src/planning/planner.ts';
import { createCanonicalRunState } from '../src/runtime/canonical-run-state.ts';
import { createRunPlanningState } from '../src/planning/progressive-plan.ts';
import { understandTask } from '../src/runtime/task-intent.ts';
import { parseWorkTransition, methodTransitionProposal, replaceCurrentWork, WORK_TRANSITION_TOOL } from '../src/planning/work-transition.ts';
import { createCapabilityGrant } from '../src/runtime/capability-grant.ts';
import { ToolRegistry } from '../src/tools/tool-registry.ts';
import { runAgentLoop } from '../src/runtime/agent-loop.ts';
import { reconstructRecoveryTranscript } from '../src/runtime/recovery-transcript.ts';
import { TEST_MODEL_LIMITS, approvingTestAssessor } from './runtime-test-helpers.ts';
import type { RuntimeTool } from '../src/tools/tool-registry.ts';
import { ModelRecoveryPlanner } from "../src/runtime/recovery-planning.ts";
import type { ModelResponse } from '../src/runtime/contracts.ts';

const goal = 'Use finance to report the amount for the current scope.';
const options = { maxRounds: 4, maxPlanningCalls: 8, maxStepExecutions: 8 };
const call = (id: string, name: string, args: unknown): ModelResponse => ({ content: '', finishReason: 'tool_calls', toolCalls: [{ id, name, arguments: args }] });
function resolver(controlName: string) { return call('resolve', controlName, {
  mode: 'execute', relation: 'new_goal', inputs: [], effectiveGoal: goal,
  taskIntent: { fileRequests: [], operation: 'analysis' },
  evidenceStrategy: 'source_grounded', userConstraints: [],
  memoryAction: 'none', memoryIntents: [], requiredCapabilityReferences: [{ kind: 'tool_source', reference: 'finance' }],
}); }
function finance(read: () => void): RuntimeTool {
  return { name: 'finance_query', description: 'Read approved amount', inputSchema: { type: 'object' }, effect: 'read', replaySafe: true,
    capabilities: [{ id: 'finance.read', category: 'read', producesEvidenceKinds: ['source_summary'] }], source: { id: 'finance', transport: 'mcp',  },
    parse: value => value, execute: async () => { read(); return { amount: 42,
      evidenceReceipt: { schema: 'agentloop.toolEvidenceReceipt/v1', evidenceKinds: { satisfied: ['source_summary'], caveated: [], failed: [] } } }; } };
}

test('control requests contain only model decisions and reject redundant authority or selections', () => {
  assert.equal(WORK_TRANSITION_TOOL.name, 'request_work_transition');
  for (const value of [{ kind: 'select_methods', skillIds: ['a', 'a'] }, { kind: 'select_methods', skillIds: [] },
    { kind: 'select_skills', skillIds: ['a'] }, { kind: 'select_methods', capabilityIds: ['a', 'a'] },
    { kind: 'replan', reason: '' }, { kind: 'replan', reason: 'split', planVersion: 2 }]) assert.throws(() => parseWorkTransition(value));
  assert.deepEqual(parseWorkTransition({ kind: 'replan', reason: 'split a real dependency' }), { kind: 'replan', reason: 'split a real dependency' });
});

test('streaming mixed control/write batch has no effect or unfinished native checkpoints', async () => {
  let effects = 0, turns = 0, transitions = 0; const events: any[] = [];
  const grant = createCapabilityGrant({ actorUserId: 'owner', runId: 'stream-run', depth: 0, allowedToolNames: ['write'], allowedSkillIds: [] });
  const basis = { canonical: { stateId: 'state', runId: grant.runId, intentId: 'intent', revision: 1 }, planVersion: 1, stepId: 'step' };
  const result = await runAgentLoop({ runId: grant.runId, input: 'do work', maxSteps: 4, systemPrompt: 'Use controls separately', grant,
    tools: new ToolRegistry([{ name: 'write', description: 'write', inputSchema: { type: 'object' }, replaySafe: false,
      parse: x => x, execute: async () => { effects++; return {}; } }]),
    workTransition: { currentBasis: () => basis, apply: async () => { transitions++; } },
    model: { limits: TEST_MODEL_LIMITS, complete: async () => { throw new Error('stream required'); },
      streamComplete: async (_request, sink) => { turns++;
        if (turns === 1) {
          const calls = [{ id: 'write', name: 'write', arguments: {} }, { id: 'control', name: WORK_TRANSITION_TOOL.name, arguments: { kind: 'replan', reason: 'split' } }];
          for (const [index, value] of calls.entries()) await sink({ type: 'tool_call_ready', index, ...value });
          return { content: '', finishReason: 'tool_calls', toolCalls: calls };
        }
        return { content: 'done', finishReason: 'stop', toolCalls: [] };
      } }, emit: async event => { events.push(event); } });
  assert.equal(result.output, 'done'); assert.equal(effects, 0); assert.equal(transitions, 0);
  assert.equal(events.filter(e => e.type === 'assistant.tool_call.committed').length, 0);
  assert.equal(events.filter(e => e.type === 'work.transition.rejected').length, 1);
});

for (const mode of ['skill', 'skill_twice', 'skill_pair', 'graph', 'graph_sibling_result', 'no_progress', 'cross_entry', 'cross_entry_detail', 'revoked', 'skill_revoked', 'prior_failure', 'stale', 'rollback'] as const) test(`RunService work transition: ${mode}`, async () => {
  const crossEntry = mode === 'cross_entry' || mode === 'cross_entry_detail';
  let detailReads = 0;
  const directory = mode === 'skill_twice' ? await mkdtemp(join(tmpdir(), 'goal-transition-reopen-')) : undefined;
  const filename = directory ? join(directory, 'state.sqlite') : ':memory:';
  let db = new AppDatabase(filename); let reads = 0, requested = false, loads = 0, planning = 0, sawExact = false;
  try {
    const skills = new SkillService(db);
    const skill = await skills.create('owner', { name: 'explain-finance', description: 'Explain approved finance observations', instructions: 'Explain the observed amount. Never repeat the finance query.' });
    const otherSkill = await skills.create('owner', { name: 'summarize-finance', description: 'Summarize observations', instructions: 'Use the already observed finance Result.' });
    let recoveryCalls = 0, candidateRejected = false;
    const remaining = { key: 'answer', objective: goal, role: 'produce', targetIds: ['answer'],
      execution: { kind: 'capabilities', capabilityIds: ['finance.read'] } } as const;
    let priorRef: string;
    let policies = 0, repeated = false, skillRevoked = false;
    const resolveSkills = skills.resolveForConversation.bind(skills);
    skills.resolveForConversation = async owner => (await resolveSkills(owner)).filter(item => !skillRevoked || item.id !== skill.id);
    const canonical = new CanonicalRunStateRepository(db);
    let rollbackInjected = false;
    if (mode === 'rollback') {
      const original = CanonicalRunStateRepository.prototype.commit;
      CanonicalRunStateRepository.prototype.commit = async function(input) {
        if (input.reason === 'plan_revised' && !rollbackInjected) { rollbackInjected = true; throw new Error('Injected canonical commit failure'); }
        return original.call(this, input);
      };
      (db as any).__restore = () => { CanonicalRunStateRepository.prototype.commit = original; };
    }
    const runs = new RunService({ decisions: testDecisions, database: db, skills, executionLimits: options, assessmentMode: 'advisory', assessorFactory: () => ({ assess: async input => {
      const base = await approvingTestAssessor().assess(input);
      if (!crossEntry || mode === 'cross_entry_detail' && recoveryCalls > 0) return base;
      return { ...base, approved: false, feedback: "The scoped source detail is still absent.",
        criteria: base.criteria.map(item => ({ ...item, satisfied: false })),
        failedBoundary: { stepId: input.step.id, missingEvidenceKinds: ["source_summary"], violatedSkillRequirements: [],
          reusableEvidenceRefs: input.evidence.toolCalls.flatMap(item => item.resultRef ? [item.resultRef.resultId] : []),
          suggestedRepairShape: repeated ? "revise_plan" as const : "repair_leaf" as const } };
    } }),
      recoveryPlannerFactory: model => !crossEntry ? new ModelRecoveryPlanner(model) : new ModelRecoveryPlanner({
        limits: TEST_MODEL_LIMITS, complete: async request => {
          recoveryCalls++;
          const inputs = [{ kind: 'result', id: priorRef }];
          if (mode === 'cross_entry_detail') {
            const [plan] = await new PlanRepository(db).listByRun(request.runId);
            const results = await new RuntimeResultRepository(db).listPlanResults({ runId: request.runId, planId: plan!.id, actorUserId: 'owner' });
            const detail = results.find(item => item.payload.content.includes('Confirmed scope for 42'));
            assert.ok(detail && JSON.stringify(request).includes(detail.ref.resultId));
            inputs.push({ kind: 'result', id: detail.ref.resultId });
          }
          return call('recover', 'submit_recovery_replan', { rationale: 'Try the same computation under a new label.', evidenceRefs: [],
            plan: { schema: 'agentloop.planDraft/v2', leaves: [{ ...remaining, key: 'renamed', objective: 'Explain the amount for the same scope.',
              inputs }] } });
        },
      }),
      tools: [mode !== 'cross_entry_detail' ? finance(() => reads++) : {
        ...finance(() => reads++),
        inputSchema: { type: 'object', properties: { detail: { type: 'boolean' } } },
        observation: {
          capture: async (_context, args) => ({ capability: 'finance.read', recipeVersion: '1', implementationVersion: '1',
            arguments: args, dependencies: [], sourceScope: { id: 'finance' } }),
          selections: [{ role: 'value' as const, pointer: '/amount' }, { role: 'scope' as const, pointer: '/scope' }],
        },
        execute: async (context, args) => {
          const detail = !!(args as { detail?: boolean }).detail;
          const value = await finance(() => detail ? detailReads++ : reads++).execute(context, args);
          return { ...value as object, scope: detail ? 'Confirmed scope for 42' : 'summary' };
        },
      }, ...(mode === 'graph' ? [{
        ...finance(() => assert.fail('Unselected business tool executed')), name: 'inventory_query',
        source: { id: 'inventory', transport: 'mcp' as const },
        capabilities: [{ id: 'inventory.read', category: 'read' as const }],
      }] : [])],
      toolExecutionPlugins: [{ id: 'live', version: '1', evaluate: input => {
        if (input.tool.name === WORK_TRANSITION_TOOL.name && mode === 'skill_revoked' && ++policies >= 2) skillRevoked = true;
        if (input.tool.name === WORK_TRANSITION_TOOL.name && mode === 'revoked' && ++policies >= 2)
          return { decision: 'deny', code: 'REVOKED', reason: 'Current Agent authorization revoked' };
        return { decision: 'allow' };
      } }],
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (request.runId.startsWith('conversation-turn:')) return conversationDecisionResponse(request, resolver(conversationDecisionToolName(request)));
        if (request.runtimeContext?.content.includes("<runtime_failure_report>"))
          return { content: "The scoped detail is unavailable. The observed amount is 42.", finishReason: "stop", toolCalls: [] };
        if (request.tools.some(tool => tool.name === 'select_methods')) {
          // Start with the requested finance source alone. The later transition
          // deliberately adopts a workflow only after observing the Result.
          assert.ok(request.runtimeContext?.content.includes(skill.id));
          assert.ok(request.runtimeContext?.content.includes(otherSkill.id));
          return call('initial-methods', 'select_methods', { skillIds: [], capabilityIds: [] });
        }
        const currentRunId = (await db.prepare("SELECT * FROM runs WHERE status = 'running'").get())!.id;
        if (request.tools.some(tool => tool.name === 'submit_outcome_plan')) {
          planning++;
          const rows = await new PlanRepository(db).listByRun(currentRunId);
          const refs = await new RuntimeResultRepository(db).listPlanResults({ runId: currentRunId, planId: rows[0]!.id, actorUserId: 'owner' });
          if (crossEntry) {
            priorRef ??= refs[0]!.ref.resultId;
            return call('plan', 'submit_outcome_plan', { schema: 'agentloop.planDraft/v2', shape: 'single_leaf',
              leaves: [{ ...remaining, inputs: [{ kind: 'result', id: priorRef }] }] });
          }
          if (mode === 'graph_sibling_result') assert.ok((request.runtimeContext?.content ?? '').includes(refs[0]!.ref.resultId),
            'the planner can select a validated sibling Result before it has leaf read authority');
          return call('plan', 'submit_outcome_plan', { schema: 'agentloop.planDraft/v2', shape: 'pipeline', leaves: [
            { key: 'interpret', objective: 'Interpret the already observed finance amount', role: 'fact_acquisition', targetIds: [],
              execution: { kind: 'capabilities', capabilityIds: ['finance.read'] }, inputs: [{ kind: 'result', id: refs[0]!.ref.resultId }] },
            { key: 'answer', objective: goal, role: 'deliver', targetIds: ['answer'], dependsOn: ['interpret'],
              execution: { kind: 'capabilities', capabilityIds: ['finance.read'] }, inputs: [{ kind: 'result', id: refs[0]!.ref.resultId }] },
          ] });
        }
        if (mode === 'graph' && (await runs.events('owner', currentRunId)).some(e => e.type === 'work.transition.applied')) {
          assert.ok(request.tools.some(tool => tool.name === 'finance_query'));
          assert.ok(request.tools.some(tool => tool.name === 'computer_read_file'), 'authorized base operations remain available');
          assert.equal(request.tools.some(tool => tool.name === 'inventory_query'), false,
            'a fixed admitted method does not inherit unrelated business tools after a graph transition');
        }
        if (!reads) return call('read', 'finance_query', {});
        if (crossEntry && !candidateRejected) {
          candidateRejected = true;
          return { content: "An incomplete candidate.", finishReason: "stop", toolCalls: [] };
        }
        if (!requested) {
          requested = true;
          if (mode === 'prior_failure') {
            const run = (await db.prepare("SELECT * FROM runs WHERE status = 'running'").get())!;
            const plan = (await new PlanRepository(db).listByRun(run.id))[0]!;
            const action = await new RuntimeActionRepository(db).dispatch({ runId: run.id, planId: plan.id, stepId: plan.steps[0]!.id,
              kind: 'tool_call',  deadlineMs: 10000, metadata: { toolName: 'external_write' } });
            await db.prepare("UPDATE runtime_actions SET state = 'failed' WHERE id = ?").run(action.id);
          }
          if (mode === 'stale') {
            const state = await canonical.get(currentRunId);
            await canonical.commit({ expectedRevision: state.revision, state: { ...state, revision: state.revision + 1 }, reason: 'fixture_revision' });
          }
          const transition = crossEntry || ['graph', 'graph_sibling_result', 'no_progress'].includes(mode) ? { kind: 'replan', reason: 'Interpret then hand the result to delivery' }
            : { kind: 'select_methods', skillIds: mode === 'skill_pair' ? [skill.id, otherSkill.id] : [skill.id] };
          return call('transition', WORK_TRANSITION_TOOL.name, { ...transition,
            ...(mode === 'graph' ? { _agentloopContext: { decision: { target: 'Interpret and deliver the finance amount', progress: 'The source result is available',
              remaining: 'Plan the handoff', purpose: 'Replan the dependency graph', evidence: ['read'], disposition: 'retain' } } } : {}) });
        }
        const events = await runs.events('owner', currentRunId);
        const transitioned = events.some(e => e.type === 'work.transition.applied');
        if (transitioned && (mode === 'skill' || mode === 'skill_twice' && !repeated)) {
          assert.ok(request.runtimeContext?.content.includes(skill.instructions));
          assert.ok(!request.runtimeContext?.content.includes(otherSkill.instructions));
        }
        if (mode === 'skill_twice' && transitioned && !repeated) { repeated = true; return call('second-skill', WORK_TRANSITION_TOOL.name, { kind: 'select_methods', skillIds: [skill.id, otherSkill.id] }); }
        if ((mode === 'no_progress' || crossEntry) && transitioned && !repeated) { repeated = true; return call('repeat-plan', WORK_TRANSITION_TOOL.name, { kind: 'replan', reason: 'Same graph without new observations' }); }
        if (mode === 'cross_entry_detail' && repeated && !detailReads) return call('detail', 'finance_query', { detail: true });
        if (['skill_pair', 'skill_twice'].includes(mode) && transitioned && loads === 0) {
          assert.ok(!request.runtimeContext?.content.includes(skill.instructions), 'no implicit activation across a new multi-Skill scope');
          assert.ok(!request.runtimeContext?.content.includes(otherSkill.instructions));
          loads++; return call('fresh-load', 'load_skill', { name: skill.id });
        }
        if (transitioned) sawExact ||= request.messages.some(message => message.role === 'tool' && message.name === 'finance_query' && message.content.includes('42'))
          || JSON.stringify(request.runtimeContext).includes('42');
        if (mode === 'cross_entry_detail' && recoveryCalls) {
          assert.match(JSON.stringify([request.messages, request.runtimeContext]), /Confirmed scope for 42/);
          return { content: 'The amount is 42 for the confirmed scope.', finishReason: 'stop', toolCalls: [] };
        }
        return { content: 'The amount for the requested scope is 42.', finishReason: 'stop', toolCalls: [] };
      } }) });
    let start: { id: string };
    try { start = crossEntry ? await runs.startConversation('owner', goal) : await runs.executeConversation('owner', goal); } catch (error) {
      if (!['rollback', 'stale'].includes(mode)) throw error;
      start = { id: String((await db.prepare('SELECT id FROM runs').get())!.id) };
    }
    await runs.whenRunIdle(start.id);
    const events = await runs.events('owner', start.id);
    const errors = events.filter(e => /reject|fail/.test(e.type));
    const transitions = events.filter(e => e.type === 'work.transition.applied');
    const plan = (await new PlanRepository(db).listByRun(start.id))[0]!;
    assert.equal(reads, 1);
    if (mode === 'cross_entry_detail') {
      const rejected = events.find(e => e.type === 'work.transition.rejected' && typeof e.data.noProgressBasis === 'string');
      const detail = events.find(e => e.type === 'tool.result_committed' && e.data.toolCallId === 'detail');
      const recovered = events.find(e => e.type === 'recovery.plan_revision_applied');
      assert.ok(rejected && detail && recovered && rejected.seq < detail.seq && detail.seq < recovered.seq, JSON.stringify(errors));
      assert.notEqual(recovered.data.revisionBasis, transitions[0]!.data.revisionBasis);
      assert.equal(recoveryCalls, 1);
      assert.equal(detailReads, 1);
      assert.equal(plan.version, 3);
      assert.equal((await runs.get('owner', start.id)).status, 'completed', JSON.stringify(errors.slice(-7)));
      assert.equal(events.filter(e => e.type === 'terminal.delivery_committed').length, 1);
    } else if (mode === 'cross_entry') {
      const candidate = events.find(e => e.type === 'candidate.rejected');
      const rejected = events.find(e => e.type === 'work.transition.rejected' && typeof e.data.noProgressBasis === 'string');
      const recovery = events.find(e => e.type === 'recovery.proposal_rejected' && e.data.noProgressBasis === rejected?.data.noProgressBasis);
      assert.ok(candidate && rejected && recovery && candidate.seq < rejected.seq && rejected.seq < recovery.seq, JSON.stringify(errors));
      assert.equal(transitions.length, 1);
      assert.equal(plan.version, 2);
      assert.equal(recoveryCalls, 1);
      assert.equal(events.filter(e => e.type === 'recovery.proposal_rejected').length, 1);
      assert.equal((await runs.get('owner', start.id)).status, 'failed');
      assert.ok(!events.some(e => ['recovery.plan_revision_applied', 'human_loop.requested', 'terminal.delivery_committed'].includes(e.type)));
      const result = await new RuntimeResultRepository(db).listPlanResults({ runId: start.id, planId: plan.id, actorUserId: 'owner' });
      assert.ok(result.some(entry => entry.ref.resultId === priorRef && entry.payload.content.includes('42')));
    } else if (['revoked', 'skill_revoked', 'stale', 'rollback'].includes(mode)) {
      assert.equal(transitions.length, 0, JSON.stringify(errors)); assert.equal(plan.version, 1);
      if (!['rollback', 'stale'].includes(mode)) assert.ok(events.some(e => e.type === 'work.transition.rejected'));
      assert.equal((await db.prepare('SELECT * FROM recovery_result_handoffs').all()).length, 0);
      assert.equal((await new RuntimeActionRepository(db).list(start.id)).filter(action => action.metadata.toolName === WORK_TRANSITION_TOOL.name).length, 0);
    } else {
      assert.equal(transitions.length, mode === 'skill_twice' ? 2 : 1, JSON.stringify(errors)); assert.equal(plan.version, mode === 'skill_twice' ? 3 : 2);
      assert.equal((await runs.get('owner', start.id)).status, 'completed', JSON.stringify(errors));
      assert.equal(sawExact, true); assert.equal(loads, ['skill_pair', 'skill_twice'].includes(mode) ? 1 : 0); assert.equal(planning, ['graph', 'graph_sibling_result'].includes(mode) ? 1 : mode === 'no_progress' ? 2 : 0);
      if (mode === 'no_progress') assert.ok(events.some(e => e.type === 'work.transition.rejected' && String(e.data.reason).includes('Identical work graph')));
      assert.ok(plan.steps.some(step => step.retiredAt !== undefined && step.status !== 'completed'));
      for (const step of plan.steps.filter(step => step.retiredAt === undefined)) {
        const rebuilt = reconstructRecoveryTranscript({ userInput: goal, stepId: step.id, events });
        assert.ok(rebuilt.toolCallUsage?.some(item => item.toolCallId === 'read'));
        assert.equal(rebuilt.toolEvidence.filter(item => item.toolName === 'finance_query').length, 1);
      }
    }
    const autoLoads = events.filter(e => e.type === 'tool.planned' && e.data.toolName === 'load_skill' && e.data.runtimeOwned);
    assert.equal(autoLoads.length, ['skill', 'skill_twice', 'prior_failure'].includes(mode) ? 1 : 0);
    if (autoLoads.length) {
      const load = autoLoads[0]!;
      assert.equal(load.data.skillId, skill.id);
      const commit = events.find(e => e.type === 'tool.result_committed' && e.data.toolCallId === load.data.toolCallId)!;
      const activated = events.find(e => e.type === 'skill.activated' && e.data.toolCallId === load.data.toolCallId)!;
      const firstRequest = events.find(e => e.type === 'model.request.started' && e.seq > transitions[0]!.seq)!;
      assert.ok(transitions[0]!.seq < load.seq && load.seq < commit.seq && commit.seq < activated.seq && activated.seq < firstRequest.seq);
    }
    const actions = await new RuntimeActionRepository(db).list(start.id);
    assert.equal(actions.filter(action => action.metadata.toolName === 'finance_query').length, 1 + detailReads);
    if (crossEntry) {
      const gaps = (await canonical.get(start.id)).gaps.filter(gap => gap.origin === 'assessment');
      assert.equal(gaps.length, 1);
      assert.equal(gaps[0]!.repairAttempts, mode === 'cross_entry_detail' ? 2 : 1);
      assert.equal(gaps[0]!.status, mode === 'cross_entry_detail' ? 'resolved' : 'open');
      assert.ok(!events.some(event => event.type === 'round.next.started' || event.type === 'human_loop.requested'));
    }
    if (directory) {
      const originalResult = actions.find(action => action.metadata.toolName === 'finance_query')!.resultRef!;
      await runs.closeRunEvents();
      await db.close(); db = new AppDatabase(filename);
      const reloaded = await new PlanRepository(db).get(plan.id);
      const consumer = reloaded.steps.find(step => step.retiredAt === undefined)!;
      const restored = await new RuntimeResultRepository(db).readAuthorized({ runId: start.id, planId: plan.id, stepId: consumer.id, actorUserId: 'owner', resultId: originalResult });
      assert.equal(restored!.ref.resultId, originalResult); assert.ok(restored!.payload.content.includes('42'));
      assert.equal((await new CanonicalRunStateRepository(db).get(start.id)).plan!.version, 3);
      assert.equal((await new RuntimeActionRepository(db).list(start.id)).filter(action => action.metadata.toolName === 'finance_query').length, 1);
    }
  } finally { (db as any).__restore?.(); await db.close(); if (directory) await rm(directory, { recursive: true, force: true }); }
});

test('Skill scope replacement retains completed facts and rewires unfinished descendants without losing requirements', () => {
  const done: any = { id: 'done', status: 'completed', skillIds: ['old'], dependencies: [] };
  const active: any = { id: 'active', kind: 'task', status: 'running', role: 'deliver', objective: 'deliver', dependencies: ['done'], skillIds: [],
    requiredCapabilities: [], sourceConstraint: { requiredToolSourceIds: ['finance'] },
    executionBinding: { requiredToolSourceIds: ['finance'], targetIds: ['answer'], inputResultRefs: [], executionContexts: [{ namespace: 'app', key: 'rules', revision: 'r1' }] },
    successCriteria: [{ id: 'delivery_target:answer', targetId: 'answer' }, { id: 'application-requirement', targetId: 'answer', description: 'Keep the original period', blocking: true }] };
  const child: any = { ...active, id: 'child', status: 'pending', parentId: 'active', dependencies: ['active'] };
  const plan: any = { goal, version: 1, selectedSkillIds: ['old'], steps: [done, active, child] };
  const proposal = methodTransitionProposal({ plan, step: active, skillIds: ['new'], availableSkillIds: new Set(['new']), capabilityIds: [], availableCapabilityIds: new Set(), inputResults: [] });
  assert.deepEqual(proposal.retainedStepIds, ['done']);
  const replacement = proposal.steps.find(step => step.dependencies.includes('done'))!;
  const descendant = proposal.steps.find(step => step.dependencies.includes(replacement.id))!;
  assert.equal(descendant.parentId, replacement.id);
  assert.deepEqual(replacement.sourceConstraint, active.sourceConstraint);
  assert.deepEqual(replacement.executionContexts, active.executionBinding.executionContexts);
  assert.deepEqual(replacement.successCriteria.map(c => c.id), ['application-requirement']);
  assert.deepEqual(done, plan.steps[0]); assert.equal(active.status, 'running');
  assert.throws(() => methodTransitionProposal({ plan, step: active, skillIds: ['revoked'], availableSkillIds: new Set(['new']), capabilityIds: [], availableCapabilityIds: new Set(), inputResults: [] }));
  assert.throws(() => methodTransitionProposal({ plan, step: { ...active, skillIds: ['new'] }, skillIds: ['new'], availableSkillIds: new Set(['new']), capabilityIds: [], availableCapabilityIds: new Set(), inputResults: [] }));
  const methods = { plan, step: { ...active, requiredCapabilities: ['old.method', 'conversation_delivery'] },
    skillIds: [], capabilityIds: ['new.method'], availableCapabilityIds: new Set(['new.method']),
    availableSkillIds: new Set<string>(), inputResults: [] };
  const next = methodTransitionProposal(methods);
  assert.deepEqual(next.steps[0].requiredCapabilities, ['conversation_delivery', 'new.method']);
  assert.deepEqual(next.steps[0].sourceConstraint, active.sourceConstraint);
  assert.throws(() => methodTransitionProposal({ ...methods, capabilityIds: ['revoked.method'] }), /revoked.method/);
  assert.throws(() => methodTransitionProposal({ ...methods, capabilityIds: ['authorized_tool_use'] }), /authorized_tool_use/);
});


test('a committed carry is recoverable before the replacement Step starts, with quotas and no sibling leakage', () => {
  const events: any[] = [
    { seq: 1, type: 'plan.step.started', data: { stepId: 'original' } },
    { seq: 2, type: 'recovery.work_products_carried', data: { stepId: 'replacement', messages: [{ role: 'user', content: 'original goal' }],
      toolEvidence: [{ toolCallId: 'failed', toolName: 'query', result: 'source rejected query', isError: true }], events: [],
      toolCallUsage: [{ toolCallId: 'read', toolName: 'query' }, { toolCallId: 'failed', toolName: 'query' }],
      outputBudgetState: { shrinkCount: 2, consecutiveTruncations: 1 } } },
    { seq: 3, type: 'recovery.work_products_carried', data: { stepId: 'sibling', messages: [{ role: 'user', content: 'private sibling' }], toolEvidence: [], events: [] } },
  ];
  const recovered = reconstructRecoveryTranscript({ userInput: goal, stepId: 'replacement', events });
  assert.deepEqual(recovered.toolCallUsage?.map(item => item.toolCallId), ['read', 'failed']);
  assert.deepEqual(recovered.facts.outputBudgetState, { shrinkCount: 2, consecutiveTruncations: 1 });
  assert.equal(recovered.toolEvidence[0]!.isError, true);
  assert.ok(!JSON.stringify(recovered).includes('private sibling'));
});


test('on-demand planning previews the current provisional Round without asking the model to redeclare its scope', async () => {
  const state = createCanonicalRunState({ runId: 'provisional-work', userInput: goal,
    executionProtocol: { orchestration: 'goal-execution-v1', planningDraft: 'v2', stepCandidateControl: false },
    planningState: createRunPlanningState({ ...options, policy: 'progressive-v1', executionIsolation: 'exclusive-storage-v1' }),
    understanding: understandTask({ objective: goal, evidenceDemand: 'source_grounded', resolvedTaskIntent: {
      schema: 'agentloop.conversationTaskIntent/v1', operation: 'analysis', requiresExecution: true,
      deliverables: [{ targetId: 'answer', purpose: goal, expectedArtifactCount: 1, action: 'none', kind: 'none', surface: 'conversation' }],
    } }) });
  let calls = 0;
  const proposal = await new GraphDecisionRuntime(testPlanner, { limits: TEST_MODEL_LIMITS, complete: async () => {
    calls++; return call('local-graph', 'submit_outcome_plan', { schema: 'agentloop.planDraft/v2', shape: 'single_leaf', leaves: [{
      key: 'observe', objective: 'Read one bounded finance observation', role: 'fact_acquisition', targetIds: [],
      execution: { kind: 'capabilities', capabilityIds: ['finance.read'] }, receipts: ['source_summary'],
    }] });
  } }).plan({ runId: state.runId, canonicalState: state, planningPurpose: 'work_transition', planAdmissionPolicy: 'progressive-v1',
    availableSkills: [], availableToolNames: ['finance_query'], availableTools: [finance(() => {})],
    workTransitionScope: { schema: 'agentloop.roundScope/v2', kind: 'exploration', supportsTargetIds: ['answer'],
      purpose: 'Observe before selecting a final analysis', completionBoundary: 'A usable finance observation', continuation: 'Interpret and deliver', stopCondition: 'One observation is sufficient' } });
  assert.equal(calls, 1); assert.deepEqual(proposal.steps[0]!.targetIds ?? [], []);
  assert.equal(state.targets.answer!.status, 'open');
});

for (const change of [true, false]) test("an observed input conflict returns once to the original Resolver, change=" + change, async t => {
  const database = new AppDatabase(":memory:");
  const text = "Read all text of the final survey and state its total.";
  let before = "", after = "", reviews = 0, step = 0;
  const service = new RunService({ database, skills: new SkillService(database), decisions: testDecisions,
    assessmentMode: "auto_approve", maxSteps: 9,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async req => {
      const has = (name: string) => req.tools.some(t => t.name === name);
      if (has("resolve_conversation_turn")) return call("r", "resolve_conversation_turn", { mode: "execute", effectiveGoal: text,
        inputs: [{ id: before, scopes: [{ kind: "all_text", quote: "all text" }] }], taskIntent: { fileRequests: [] } });
      if (has("resolve_input_conflict")) {
        reviews++;
        assert.ok(req.runtimeContext!.content.includes("draft survey"));
        assert.equal(req.tools.length, 1);
        assert.doesNotMatch(JSON.stringify(req.tools), /taskIntent|effectiveGoal/);
        return call("review", "resolve_input_conflict", { id: change ? after : before });
      }
      if (has("select_methods")) return call("m", "select_methods", {});
      const report = (quote: string) => call("conflict-" + step, "request_work_transition", {
        kind: "report_semantic_conflict", userQuote: "final survey", evidenceQuote: quote, reason: "The observed survey is marked draft." });
      if (++step === 1) {
        assert.doesNotMatch(JSON.stringify(req.tools), /report_semantic_conflict/);
        return call("inspect", "read_source", { chunkIndex: 0 });
      }
      if (step === 2) {
        assert.match(JSON.stringify(req.tools), /report_semantic_conflict/);
        return report("fabricated");
      }
      if (step === 3) return report("draft survey");
      if (!change) assert.doesNotMatch(JSON.stringify(req.tools), /report_semantic_conflict/);
      if (step === 4 && !change) return report("draft survey");
      if (step === 4) return call("new-read", "read_source", { chunkIndex: 0 });
      return { content: change ? "The final survey total is 42." : "The selected draft survey has a total of 11. The final value is unconfirmed.",
        finishReason: "stop", toolCalls: [] };
    } }) });
  t.after(async () => { await service.closeRunEvents(); await database.close(); });
  before = (await service.uploadSource("owner", { originalName: "first.txt", content: Buffer.from("draft survey total 11") })).id;
  after = (await service.uploadSource("owner", { originalName: "second.txt", content: Buffer.from("final survey total 42") })).id;
  const run = await service.executeConversation("owner", text, { sourceIds: [before, after] });
  const events = await service.events("owner", run.id);
  const failures = events.filter(e => e.type.endsWith(".rejected")).map(e => e.data.reason);
  assert.equal(reviews, 1, JSON.stringify(failures));
  assert.equal(events.filter(e => e.type === "work.transition.applied").length, Number(change), JSON.stringify(failures));
  const state = await new CanonicalRunStateRepository(database).get(run.id);
  assert.deepEqual(state.intent.turnResolution.inputs.flatMap(i => i.kind === "upload" ? [i.id] : []), [change ? after : before]);
  assert.equal(state.intent.turnResolution?.inputs.find(i => i.kind === "upload" && i.scopes?.length)?.id, change ? after : before);
  assert.equal(state.intent.userInput, text);
  assert.equal(state.intent.amendments?.length ?? 0, 0);
  assert.equal(events.filter(e => e.type === "conversation.turn.attempt_started").length, 2);
  if (change) {
    assert.equal(run.status, "completed");
    const carry = events.find(e => e.type === "recovery.work_products_carried");
    assert.deepEqual(carry?.data.events, []);
    assert.deepEqual(carry?.data.toolEvidence, []);
  }
});

test("one input correction rebinds pending peers and their dependants, never started peers", () => {
  const leaf = (id: string, sources: string[], dependencies: string[] = []) => ({
    id, objective: id, status: "pending", dependencies, skillIds: [], requiredCapabilities: [],
    executionBinding: { requiredUploadedSourceIds: sources, targetIds: [id] }, successCriteria: [],
  });
  const current = { ...leaf("current", ["old"]), status: "running" };
  const peer = leaf("peer", ["other", "old"]);
  const done = { ...leaf("done", ["other"]), status: "completed" };
  const consumer = leaf("consumer", [], ["peer", "done"]);
  const pending = leaf("independent", ["other"]);
  const propose = (sibling: any) => replaceCurrentWork({
    plan: { goal, version: 1, steps: [done, current, sibling, consumer, pending] } as any,
    step: current as any, skills: [], capabilities: [], inputResults: [], upload: { from: "old", to: "new" },
  });
  const revised = propose(peer);
  assert.deepEqual(revised.retainedStepIds, ["done", "independent"]);
  const [a, b, c] = revised.steps;
  assert.deepEqual(a.sourceConstraint?.requiredUploadedSourceIds, ["new"]);
  assert.deepEqual(b.sourceConstraint?.requiredUploadedSourceIds, ["other", "new"]);
  assert.deepEqual(c.dependencies, [b.id, "done"]);
  assert.deepEqual(peer.executionBinding.requiredUploadedSourceIds, ["other", "old"]);
  for (const status of ["completed", "running", "failed"]) assert.throws(() => propose({ ...peer, status }), /already started/);
  assert.throws(() => propose({ ...peer, startedAt: 1 }), /already started/);
});
