// Frozen failed-plan boundary; measures real recovery planning/assessment only, not full-Run success.
import { readFile, mkdir, writeFile, appendFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
const arg = name => process.argv[process.argv.indexOf(name) + 1];
for (const flag of ['--kernel', '--config', '--model', '--output']) if (!process.argv.includes(flag)) throw Error(`Missing ${flag}`);
const kernel = resolve(arg('--kernel')), output = resolve(arg('--output'));
const samples = process.argv.includes('--samples') ? Number(arg('--samples')) : 3;
const modules = await Promise.all(['runtime/provider-registry.ts', 'runtime/recovery-planning.ts', 'planning/recovery-revision.ts', 'planning/admission.ts', 'runtime/canonical-run-state.ts', 'runtime/task-intent.ts', 'planning/criterion-basis.ts'].map(path => import(pathToFileURL(resolve(kernel, 'src', path)))));
const [{ LlmProviderRegistry }, { ModelRecoveryPlanner, ModelPlanRevisionAssessor, recoveryRevisionCorrection }, { buildRecoveryRevision }, { admitPlan }, { createCanonicalRunState }, { understandTask }, { goalCriterionBasis }] = modules;
const config = JSON.parse(await readFile(resolve(arg('--config')), 'utf8'));
const modelKey = arg('--model');
Object.assign(config.providers[config.models[modelKey].providerKey], { maxAttempts: 1, timeoutMs: 60000 });
const input = '已提供数据 A=17、B=29、C=5。只回答一行：合计=<三个值之和>；B-A=<差值>。不查询外部来源，不创建文件。';
let state = createCanonicalRunState({ runId: 'frozen-recovery', userInput: input, now: 1796436000000, understanding: understandTask({ objective: input, evidenceDemand: "none",
  resolvedTaskIntent: { schema: 'agentloop.conversationTaskIntent/v1', operation: 'answer', requiresExecution: true,
    deliverables: [{ targetId: 'answer', purpose: input, expectedArtifactCount: 1, action: 'none', kind: 'none', surface: 'conversation' }] } }) });
const original = admitPlan({ runId: state.runId, canonicalState: state, availableSkills: [], availableToolNames: new Set(), proposal: {
  goal: input, selectedSkillIds: [], steps: [{ id: 'answer', objective: 'Return the exact requested arithmetic line from supplied values.', dependencies: [], skillIds: [], requiredCapabilities: ['conversation_delivery'], targetIds: ['answer'],
    successCriteria: [{ id: 'arithmetic', description: 'Sum every supplied value and preserve the B minus A operand direction; return exactly the single requested answer line.', source: 'task', blocking: true, verification: 'model_judged',
      basis: goalCriterionBasis(state, ['answer'], 'user_requirement', 'The requested values and single-line answer are explicit user requirements.') }] }],
} });
let plan = { ...original, id: 'frozen-plan', steps: original.steps.map(step => ({ ...step, status: 'failed' })) };
let boundary = { stepId: 'answer', suggestedRepairShape: 'revise_plan', repairPrerequisite: 'existing_evidence', missingEvidenceKinds: [], violatedSkillRequirements: [], reusableEvidenceRefs: [],
  unmetCriteria: [{ criterionId: 'arithmetic', status: 'conflict', rationale: 'The rejected answer used sum=47. Supplied values 17+29+5 establish sum=51 and B-A=12. Correct synthesis; all source values are present.', evidenceRefs: ['userInput'] }] };
let action = { id: 'frozen-review', runId: state.runId, planId: plan.id, stepId: 'answer', kind: 'recovery_review', state: 'recovery_required', replayPolicy: 'safe', effectState: 'not_started', attempt: 1, maxAttempts: 3, revision: 1, fence: 1, metadata: { origin: 'assessment_failed_boundary' }, createdAt: 1796436000000, updatedAt: 1796436000000 };
let fixture = { runId: state.runId, userInput: input, action, plan, failedBoundary: boundary, events: [], userResponses: [], canonicalState: state,
  availableSkills: [], availableTools: [], availableCapabilities: [{ id: 'conversation_delivery', category: 'delivery', sourceKinds: [], producesEvidenceKinds: [] }], availableResults: [], unresolvedActionEffects: [] };
if (process.argv.includes('--fixture')) {
  fixture = JSON.parse(await readFile(resolve(arg('--fixture')), 'utf8'));
  state = fixture.canonicalState; plan = fixture.plan; boundary = fixture.failedBoundary; action = fixture.action;
}
await mkdir(output, { recursive: true });
await writeFile(resolve(output, 'fixture.json'), JSON.stringify(fixture, null, 2));
const rows = [];
for (let sample = 0; sample < samples; sample++) {
  const responses = [], feedback = [], events = [];
  const raw = LlmProviderRegistry.fromConfigObject(config).create(modelKey);
  const model = new Proxy(raw, { get(target, key) {
    if (key === 'complete') return async (invocation, signal) => {
      await appendFile(resolve(output, 'requests.jsonl'), JSON.stringify({ sample, invocation }) + '\n');
      const started = performance.now();
      try {
        const response = await target.complete(invocation, signal ? AbortSignal.any([signal, AbortSignal.timeout(60000)]) : AbortSignal.timeout(60000));
        responses.push({ response, durationMs: performance.now() - started });
        await appendFile(resolve(output, 'responses.jsonl'), JSON.stringify({ sample, ...responses.at(-1) }) + '\n');
        return response;
      } catch (error) { await appendFile(resolve(output, 'responses.jsonl'), JSON.stringify({ sample, failed: true, code: error?.code ?? 'unknown' }) + '\n'); throw error; }
    };
    const value = Reflect.get(target, key, target); return typeof value === 'function' ? value.bind(target) : value;
  } });
  const started = performance.now();
  let passed = false, admitted, assessment, decision, attempts = 0;
  for (let attempt = 1; attempt <= 3; attempt++) {
    attempts++;
    let stage = 'parse';
    decision = undefined;
    try {
      decision = await new ModelRecoveryPlanner(model).decide({ ...fixture, revisionFeedback: feedback }, undefined, event => { events.push(event); });
      if (decision.decision !== 'revise_plan') throw Object.assign(Error(`Recovery chose ${decision.decision}`), { code: 'PLANNING_ERROR' });
      stage = 'admission';
      const revision = buildRecoveryRevision(decision.planRevision, plan);
      admitted = admitPlan({ runId: state.runId, canonicalState: state, currentPlan: plan, proposal: revision, availableSkills: [], availableToolNames: new Set() });
      stage = 'assessment';
      assessment = await new ModelPlanRevisionAssessor(model).assess({ runId: state.runId, userInput: input, currentPlan: plan, proposal: revision,
        retiredStepIds: plan.steps.filter(step => !(revision.retainedStepIds ?? []).includes(step.id)).map(step => step.id), canonicalState: state, recoveryAction: action, events: [], failedBoundary: boundary, recoveryResultHandoffs: [] }, undefined, event => { events.push(event); });
      const criterion = admitted.steps.flatMap(step => step.successCriteria).find(criterion => criterion.id === 'arithmetic');
      const expected = plan.steps[0].successCriteria.find(criterion => criterion.id === 'arithmetic');
      passed = assessment.approved && JSON.stringify(criterion) === JSON.stringify(expected);
      if (!passed) throw Object.assign(Error(assessment.feedback || 'Admitted condition metadata changed'), { code: 'PLAN_NOT_ADMITTED' });
      break;
    } catch (error) {
      const message = error?.message ?? 'unknown';
      feedback.push({ attempt, stage, code: error?.code ?? 'unknown', feedback: message, proposal: decision ?? error?.details?.rejectedProposal, evidenceRefs: [],
        correction: recoveryRevisionCorrection(plan, boundary, message, state), definitionChanges: error?.details?.criterionDifference ?? error?.details?.contractDifference });
      if (error?.code === 'MODEL_ERROR') break;
    }
  }
  const row = { sample, passed, attempts, durationMs: performance.now() - started, requests: events.filter(event => event.type === 'model.request.started').length,
    inputTokens: responses.reduce((sum, item) => sum + (item.response.usage?.inputTokens ?? 0), 0), outputTokens: responses.reduce((sum, item) => sum + (item.response.usage?.outputTokens ?? 0), 0),
    usageCoverage: responses.length ? responses.filter(item => item.response.usage !== undefined).length / responses.length : 0,
    feedback, decision, assessment, admitted };
  rows.push(row); await appendFile(resolve(output, 'samples.jsonl'), JSON.stringify(row) + '\n');
  console.log(JSON.stringify({ sample, passed, attempts, requests: row.requests, seconds: Math.round(row.durationMs / 1000) }));
}
const percentile = (values, q) => [...values].sort((a,b) => a-b)[Math.ceil(values.length * q) - 1];
const summary = { modelKey, kernel, samples: rows.length, firstPassRate: rows.filter(row => row.passed && row.attempts === 1).length / rows.length,
  recoveryContractPassRate: rows.filter(row => row.passed).length / rows.length, p50Ms: percentile(rows.map(row => row.durationMs), .5), p90Ms: percentile(rows.map(row => row.durationMs), .9),
  requests: rows.map(row => row.requests), inputTokens: rows.map(row => row.inputTokens), outputTokens: rows.map(row => row.outputTokens), usageCoverage: rows.map(row => row.usageCoverage),
  limitation: 'Frozen failed-plan planning/admission/independent-assessment only. No repaired execution or full-Run correctness is inferred.' };
await writeFile(resolve(output, 'summary.json'), JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary));
