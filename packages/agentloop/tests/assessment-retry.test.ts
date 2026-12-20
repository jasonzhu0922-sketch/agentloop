import { builtinToolCapabilities } from "../src/planning/capability-catalog.ts";
import { registeredTestTools } from "./registered-runtime-tools.ts";
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppDatabase } from '../src/storage/database.ts';
import { RunService } from '../src/runtime/run-service.ts';
import { SkillService } from '../src/skills/skill-service.ts';
import { ModelStepAssessor } from '../src/planning/assessor.ts';
import { AssessmentCheckpoints } from '../src/runtime/assessment-checkpoint.ts';
import { runtimePersistence } from '../src/storage/runtime-records.ts';
import { PlanRepository } from '../src/planning/plan-repository.ts';
import { bindCanonicalPlan, createCanonicalRunState, startCanonicalStep } from '../src/runtime/canonical-run-state.ts';
import { admitPlan } from '../src/planning/admission.ts';
import { understandTask } from '../src/runtime/task-intent.ts';
import type { ModelInvocation, ModelResponse } from '../src/runtime/contracts.ts';
import type { StepAssessmentInput } from '../src/planning/contracts.ts';
import { TEST_MODEL_LIMITS } from './runtime-test-helpers.ts';

const output = 'The observed value is 42.';
function submission(count = 1, valid = true): any {
  return { criteria: Array.from({ length: count }, () => ({ satisfied: true,
    rationale: 'The candidate states the observed value.',
    contractCheck: { status: 'valid', rationale: valid ? 'Matches the user request.' : null } })),
    feedback: '', repairPrerequisite: 'existing_evidence' };
}
const call = (name: string, args: unknown): ModelResponse => ({ content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'call', name, arguments: args }] });

test('local field repair rejects an unrelated edit and preserves the original result judgments', async () => {
  const state = createCanonicalRunState({ runId: 'repair', userInput: output, understanding: understandTask({ objective: output }), now: 1 });
  const plan = admitPlan({ runId: state.runId, canonicalState: state, availableSkills: [], availableToolNames: new Set(), availableTools: registeredTestTools(new Set()),
    proposal: { goal: output, selectedSkillIds: [], steps: [{ id: 'answer', objective: output,
      targetIds: [], dependencies: [], skillIds: [], requiredCapabilities: [],
      successCriteria: [{ id: 'answer', description: output, source: 'task', verification: 'model_judged' }] }] } });
  const step = plan.steps[0]!;
  const input = { runId: state.runId, planId: plan.id, step,
    canonicalState: startCanonicalStep(bindCanonicalPlan(state, plan, 2), step.id, 3), skills: [], attempt: 1,
    evidence: { candidateOutput: output, toolCalls: [], modelSteps: 1 } } as StepAssessmentInput;
  const draft = submission(1, false); let turns = 0;
  const result = await new ModelStepAssessor({ limits: TEST_MODEL_LIMITS, async complete(request) {
    turns++;
    if (turns === 1) return call('submit_assessment', draft);
    const repair = JSON.parse(request.runtimeContext!.content.match(/<runtime_directive>\n([^\n]+)\n/)![1]!).assessmentRepair;
    assert.deepEqual(repair.draft, draft);
    assert.deepEqual(request.toolChoice, { name: 'repair_assessment' });
    assert.deepEqual(request.tools.find(t => t.name === 'repair_assessment')!.inputSchema.properties.path.enum, ['/criteria/0/contractCheck/rationale']);
    assert.match(request.tools.find(t => t.name === 'repair_assessment')!.description, /minLength/);
    return call('repair_assessment', { path: turns === 2 ? '/criteria/0/satisfied' : '/criteria/0/contractCheck/rationale', replacementJson: JSON.stringify('Matches the user request.') });
  } }).assess(input);
  assert.equal(turns, 3); assert.equal(result.approved, true);
  assert.equal(result.criteria[0]!.rationale, draft.criteria[0].rationale);
  assert.equal(result.criteria[0]!.satisfied, true);
  assert.equal(draft.criteria[0].contractCheck.rationale, null);
});

for (const outcome of ['approved', 'malformed', 'rejected', 'cancelled', 'stale_scope', 'transport_error'] as const) test(`durable assessment-only retry: ${outcome}`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'assessment-retry-'));
  let db = new AppDatabase(join(root, 'state.sqlite'));
  let queries = 0, executionTurns = 0, assessmentTurns = 0, retry = false;
  let entered!: () => void, unblock!: () => void;
  const retryEntered = new Promise<void>(resolve => { entered = resolve; });
  const retryUnblocked = new Promise<void>(resolve => { unblock = resolve; });
  const options = () => ({ database: db, workspaceRoot: root, skills: new SkillService(db), assessmentMode: 'model' as const,
    tools: [{ name: 'fixture_query', capabilities: builtinToolCapabilities("external_api_call"), effect: 'read' as const, description: 'Read the observed value', inputSchema: { type: 'object' }, executionMode: 'parallel' as const,
      replaySafe: true, parse: (v: unknown) => v, execute: async () => { queries++; return { observedValue: 42 }; } }],
    plannerFactory: () => ({ plan: async () => ({ goal: 'Read and state the observed value', selectedSkillIds: [], steps: [{
      id: 'answer', objective: 'Read and state the observed value', dependencies: [], skillIds: [], requiredCapabilities: ['external_api_call'],
      successCriteria: [{ id: 'answer', description: 'State the observed value', source: 'task' as const, verification: 'model_judged' as const }],
    }] }) }),
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, async complete(request: ModelInvocation): Promise<ModelResponse> {
      if (request.phase !== 'assessment') {
        if (retry) throw new Error('Assessment-only retry executed a business/model turn');
        if (++executionTurns === 1) return call('fixture_query', {});
        return { content: output, finishReason: 'stop', toolCalls: [] };
      }
      assessmentTurns++;
      if (retry && outcome === 'transport_error') throw new Error('fixture provider unavailable');
      if (retry && outcome === 'approved') { entered(); await retryUnblocked; }
      if (retry && outcome !== 'malformed') {
        assert.deepEqual(request.toolChoice, { name: 'repair_assessment' });
        return call('repair_assessment', { path: '/criteria/0/contractCheck/rationale', replacementJson: JSON.stringify('Matches the user request.') });
      }
      if (request.tools.some(t => t.name === 'repair_assessment')) return call('repair_assessment', { path: '/criteria/0/contractCheck/rationale', replacementJson: 'null' });
      const count = (request.tools.find(t => t.name === 'submit_assessment')!.inputSchema as any).properties.criteria.minItems;
      const args = submission(count, false);
      if (outcome === 'rejected') { args.criteria[0].satisfied = false; args.feedback = 'The requested value is not established.'; }
      return call('submit_assessment', args);
    } }),
  });
  try {
    let runs = new RunService(options());
    const run = await runs.execute('owner', 'Read and state the observed value');
    assert.equal(run.status, 'running'); assert.equal(run.assessment?.label, '评估未完成');
    assert.equal(run.assessment?.candidateOutput, output); assert.equal(run.output, undefined);
    assert.equal(queries, 1, JSON.stringify((await runs.events('owner', run.id)).filter(e => /tool\.(rejected|failed)|capability_grant/.test(e.type)))); assert.equal(executionTurns, 2); assert.equal(assessmentTurns, 2);
    const saved = await new AssessmentCheckpoints(db).pending(run.id);
    assert.equal(saved!.checkpoint.candidate.toolEvidence[0]!.toolName, 'fixture_query');
    assert.match(saved!.checkpoint.candidate.toolEvidence[0]!.result, /42/);
    assert.equal(saved!.checkpoint.repair!.draft.criteria[0].contractCheck.rationale, null);
    assert.equal((await new PlanRepository(db).assessments(saved!.checkpoint.planId)).length, 0);
    assert.equal((await runtimePersistence(db).records.find('run_outcomes', { run_id: run.id })).length, 0);
    await runs.flushRunEvents(run.id); await runs.closeRunEvents(); await db.close();
    db = new AppDatabase(join(root, 'state.sqlite')); runs = new RunService(options());
    assert.equal((await runs.get('owner', run.id)).assessment?.candidateOutput, output);
    if (outcome === 'transport_error') {
      await runtimePersistence(db).records.insert('runtime_actions', {
        id: 'interrupted-assessment', run_id: run.id, plan_id: saved!.checkpoint.planId, step_id: saved!.checkpoint.stepId,
        kind: 'assessment', state: 'dispatched', attempt: 1, max_attempts: 1, 
        deadline_at: Date.now() - 1, lease_until: Date.now() - 1, fence: 1, revision: 1,
        metadata_json: JSON.stringify({ phase: 'assessment' }),  created_at: Date.now() - 1000, updated_at: Date.now() - 1000,
      });
    }
    await runs.reconcileInterruptedRuns([run.id]);
    assert.equal((await runs.get('owner', run.id)).status, 'running');
    assert.equal((await runs.get('owner', run.id)).assessment?.checkpointId, saved!.id);
    await assert.rejects(runs.retryAssessment('intruder', run.id));
    if (outcome === 'cancelled') {
      await runs.cancel('owner', run.id);
      await assert.rejects(runs.retryAssessment('owner', run.id), /terminal/);
      assert.equal(queries, 1); assert.equal(executionTurns, 2); await runs.closeRunEvents(); return;
    }
    if (outcome === 'stale_scope') {
      const records = runtimePersistence(db).records;
      const canonical = (await records.find('canonical_run_states', { run_id: run.id }))[0]!;
      const state = JSON.parse(canonical.state_json); state.intent.revision++;
      await records.update('canonical_run_states', { run_id: run.id }, () => ({ state_json: JSON.stringify(state) }));
      await assert.rejects(runs.retryAssessment('owner', run.id), /scope changed/);
      assert.equal((await runs.get('owner', run.id)).assessment?.retrying, false);
      assert.equal(queries, 1); assert.equal(executionTurns, 2); await runs.closeRunEvents(); return;
    }
    retry = true;
    if (outcome === 'transport_error') {
      await assert.rejects(runs.retryAssessment('owner', run.id), /provider unavailable/);
      assert.equal((await runs.get('owner', run.id)).assessment?.candidateOutput, output);
      assert.equal((await runs.get('owner', run.id)).assessment?.retrying, false);
      assert.equal(queries, 1); assert.equal(executionTurns, 2); await runs.closeRunEvents(); return;
    }
    const task = runs.retryAssessment('owner', run.id);
    if (outcome === 'approved') {
      await retryEntered;
      await assert.rejects(runs.retryAssessment('owner', run.id), /executing/);
      const otherWorker = new RunService(options());
      await assert.rejects(otherWorker.retryAssessment('owner', run.id), /already running/);
      await otherWorker.closeRunEvents(); unblock();
    }
    const retried = await task;
    assert.equal(queries, 1); assert.equal(executionTurns, 2);
    assert.equal(retried.status, outcome === 'approved' ? 'completed' : outcome === 'malformed' ? 'running' : 'failed');
    if (outcome === 'approved') {
      assert.equal(retried.output, output); assert.equal(retried.assessment, undefined);
      assert.equal(assessmentTurns, 3);
      assert.equal((await runtimePersistence(db).records.find('run_outcomes', { run_id: run.id })).length, 1);
    } else if (outcome === 'malformed') {
      assert.equal(retried.assessment?.candidateOutput, output); assert.equal(retried.assessment?.retrying, false); assert.equal(assessmentTurns, 4);
      assert.equal((await runtimePersistence(db).records.find('run_outcomes', { run_id: run.id })).length, 0);
    } else { assert.equal(retried.errorCode, 'STEP_NOT_COMPLETED'); assert.match(retried.output!, /评估未通过/); }
    const events = await runs.events('owner', run.id);
    assert.equal(events.some(e => e.type === 'failure_report.started'), false);
    assert.equal(events.some(e => e.type === 'run.completed'), outcome === 'approved');
    await runs.closeRunEvents();
  } finally { await db.close(); await rm(root, { recursive: true, force: true }); }
});
