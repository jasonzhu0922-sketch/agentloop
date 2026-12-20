import { builtinToolCapabilities } from "../src/planning/capability-catalog.ts";
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModelStepAssessor, assessmentView } from '../src/planning/assessor.ts';
import { assessmentResultContext, resultContextAssessmentTool, RESULT_CONTEXT_ASSESSMENT_INSTRUCTION } from '../src/planning/result-context-assessment.ts';
import { createCanonicalRunState } from '../src/runtime/canonical-run-state.ts';
import { CanonicalRunStateRepository } from '../src/runtime/canonical-run-state-repository.ts';
import { understandTask } from '../src/runtime/task-intent.ts';
import { StepResultCommitter } from '../src/runtime/step-result-committer.ts';
import { stepPublicationIdentityDigest } from '../src/runtime/step-publication-identity.ts';
import { AppDatabase } from '../src/storage/database.ts';
import { SkillService } from '../src/skills/skill-service.ts';
import { RunService } from '../src/runtime/run-service.ts';
import { PlanRepository } from '../src/planning/plan-repository.ts';
import { AppError } from '../src/shared/errors.ts';
import { TEST_MODEL_LIMITS } from './runtime-test-helpers.ts';
import type { StepAssessmentInput } from '../src/planning/contracts.ts';
import { fromJSONSchema } from 'zod';
import { withPromptLayout } from '../src/runtime/prompt-configuration.ts';
import { compileGoalEvaluationContract } from '../src/planning/evaluation-contract.ts';
import { builtinArtifactVerificationCapabilities } from '../src/acceptance/verification-capabilities.ts';

let callNumber = 0;
const call = (name: string, args: unknown) => ({ content: '', finishReason: 'tool_calls' as const, toolCalls: [{ id: `call-${++callNumber}`, name, arguments: args }] });
const judgment = (satisfied = true) => ({ satisfied, rationale: satisfied ? 'The result meets the requested transformation.' : 'The explicitly requested value is missing.',
  contractCheck: { status: 'valid', rationale: 'An explicit user requirement.' } });
function input(): StepAssessmentInput {
  return { runId: 'run', planId: 'plan', attempt: 1,
    canonicalState: { ...createCanonicalRunState({ runId: 'run', userInput: 'Return the supplied JSON values unchanged.',
      executionProtocol: { planningDraft: 'v2', stepCandidateControl: true, assessment: 'result-context-v1' },
      understanding: understandTask({ objective: 'Return the supplied JSON values unchanged.' }) }),
      plan: { id: 'plan', version: 1 }, steps: { 'durable-step': { stepId: 'durable-step', status: 'running', targetIds: [], evidenceRefs: [], updatedAt: 1 } } },
    step: { id: 'durable-step', role: 'produce', objective: 'Transform supplied values',
      executionBinding: { targetIds: [] }, successCriteria: [{ id: 'internal:criterion', description: 'Preserve the supplied JSON values', source: 'task', verification: 'model_judged' }] },
    skills: [{ id: 'private:skill', name: 'transform', contentHash: 'hash' }],
    evidence: { candidateOutput: '{"zero":0,"flag":false,"empty":null}', toolCalls: [], modelSteps: 1 },
  } as unknown as StepAssessmentInput;
}

test('result context preserves exact values and binds ID-free judgments to canonical criteria and Skills', async () => {
  const f = input(); let turns = 0;
  const result = await new ModelStepAssessor({ limits: TEST_MODEL_LIMITS, async complete(request) {
    turns++;
    const encodedInstruction = JSON.stringify(RESULT_CONTEXT_ASSESSMENT_INSTRUCTION).slice(1, -1);
    // content and sections are alternate encodings; check each carrier rather than their in-memory copies.
    assert.equal(request.systemPrompt.split(RESULT_CONTEXT_ASSESSMENT_INSTRUCTION).length - 1, 1);
    assert.equal(request.runtimeContext!.content.includes(encodedInstruction), false);
    assert.equal((assessmentView(f) as any).submissionContract.instruction, RESULT_CONTEXT_ASSESSMENT_INSTRUCTION);
    const schema: any = request.tools[0]!.inputSchema;
    assert.deepEqual(schema.required, ['criteria', 'feedback', 'repairPrerequisite']);
    assert.equal(JSON.stringify(schema).includes('criterionId'), false);
    const view = assessmentView(f) as any;
    assert.equal(view.resultContext.schema, 'agentloop.assessmentResultContext/v1');
    assert.equal(view.resultContext.result.output, f.evidence.candidateOutput);
    assert.equal(Object.hasOwn(view.resultContext.observations, "toolResults"), false);
    const args = { criteria: [judgment()], feedback: '', repairPrerequisite: 'existing_evidence' };
    fromJSONSchema(schema).parse(args);
    return call('submit_assessment', args);
  } }).assess(f);
  assert.equal(turns, 1); assert.equal(result.approved, true);
  assert.equal(result.criteria[0].criterionId, 'internal:criterion');
  assert.equal(result.skills[0].skillId, 'private:skill');
  assert.equal(result.skills[0].status, 'not_assessed');
  assert.deepEqual(result.claimDependencies, []);
});

test('an explicit result mismatch still rejects with an existing-evidence repair boundary', async () => {
  const result = await new ModelStepAssessor({ limits: TEST_MODEL_LIMITS, async complete() {
    return call('submit_assessment', { criteria: [judgment(false)], feedback: 'Preserve false rather than replacing it with null.', repairPrerequisite: 'existing_evidence' });
  } }).assess(input());
  assert.equal(result.approved, false);
  assert.equal(result.failedBoundary!.stepId, 'durable-step');
  assert.equal(result.failedBoundary!.repairPrerequisite, 'existing_evidence');
});

test('result projection has no authority outside the active CanonicalRunState owner', async () => {
  const f = input();
  for (const state of [
    { ...f.canonicalState, runId: 'other-run' },
    { ...f.canonicalState, plan: { id: 'other-plan', version: 1 } },
    { ...f.canonicalState, phase: 'completed' },
    { ...f.canonicalState, steps: {} },
    { ...f.canonicalState, steps: { 'durable-step': { ...f.canonicalState.steps['durable-step'], targetIds: ['forged'] } } },
  ]) {
    let calls = 0;
    await assert.rejects(new ModelStepAssessor({ limits: TEST_MODEL_LIMITS, async complete() { calls++; throw Error('must not call'); } })
      .assess({ ...f, canonicalState: state } as StepAssessmentInput), /active CanonicalRunState/);
    assert.equal(calls, 0);
  }
  const context = assessmentResultContext(f);
  assert.equal(context.canonicalBasis.stateId, f.canonicalState.stateId);
  assert.equal(context.canonicalBasis.revision, f.canonicalState.revision);
  assert.equal(Object.hasOwn(context, 'status'), false);
});

test('malformed judgments repair only the rejected assessment field and never ask for identity', async () => {
  let turns = 0;
  const f = input();
  const result = await new ModelStepAssessor({ limits: TEST_MODEL_LIMITS, async complete(request) {
    turns++;
    if (turns === 1) return call('submit_assessment', { criteria: [{ ...judgment(), satisfied: 'true' }], feedback: '', repairPrerequisite: 'existing_evidence' });
    assert.equal(request.tools.some(tool => tool.name === 'computer_write_file'), false);
    const repair: any = request.tools.find(tool => tool.name === 'repair_assessment');
    assert.deepEqual(repair.inputSchema.properties.path.enum, ['/criteria/0/satisfied']);
    assert.equal(request.runtimeContext!.content.includes('expectedProtocol'), true);
    return call('repair_assessment', { path: '/criteria/0/satisfied', replacementJson: 'true' });
  } }).assess(f);
  assert.equal(turns, 2); assert.equal(result.approved, true);
});

test('old assessment payloads cannot select the retired exact-ID and Skill QA protocol', async () => {
  const f = input(); f.canonicalState = { ...f.canonicalState, executionProtocol: { planningDraft: 'v1', stepCandidateControl: false } } as any;
  let calls=0;
  await assert.rejects(new ModelStepAssessor({ limits: TEST_MODEL_LIMITS, async complete(request) {
    calls++;
    const schema: any = request.tools[0].inputSchema;
    assert.equal(schema.properties.criteria.items.properties.criterionId,undefined);
    assert.equal(schema.properties.skills,undefined);
    return call('submit_assessment', { criteria: [{ ...judgment(), criterionId: 'internal:criterion', evidenceRefs: [] }],
      skills: [{ skillId: 'private:skill', status: 'not_assessed', followed: false, rationale: 'Out of scope', evidenceRefs: [] }],
      claimDependencies: [], concernResolutions: [], feedback: '', failedBoundary: null });
  } }).assess(f),(error:any)=>error.code==='ASSESSMENT_ERROR');
  assert.ok(calls>0&&calls<=3);
});

test('Runtime deterministic failures cannot be approved by semantic judgments', async () => {
  const f = input();
  const target = { id: 'json', kind: 'code', format: 'json', purpose: 'Requested JSON' };
  const criteria: any[] = [...f.step.successCriteria, { id: 'artifact_non_empty', description: 'Non-empty file', source: 'runtime', verification: 'deterministic', blocking: true }];
  const contract = compileGoalEvaluationContract({ state: f.canonicalState, criteria, targets: [target], capabilities: builtinArtifactVerificationCapabilities() });
  const scoped = { ...f, canonicalState: { ...f.canonicalState, steps: { 'durable-step': { ...f.canonicalState.steps['durable-step'], evaluationContractDigest: contract.digest } } }, artifactTargets: [target], step: { ...f.step, successCriteria: criteria,
    executionBinding: { ...f.step.executionBinding, artifactTargets: [target], evaluationContract: contract } } } as StepAssessmentInput;
  const context = assessmentResultContext(scoped);
  assert.equal(context.semanticRequirements.length, 1);
  assert.equal(context.runtimeChecks[0].satisfied, false);
  const result = await new ModelStepAssessor({ limits: TEST_MODEL_LIMITS, async complete() {
    return call('submit_assessment', { criteria: [judgment()], feedback: '', repairPrerequisite: 'existing_evidence' });
  } }).assess(scoped);
  assert.equal(result.approved, false);
  assert.equal(result.criteria.find(criterion => criterion.criterionId === 'artifact_non_empty')!.satisfied, false);
});

for (const responses of [false, true]) for (const promptLayout of ['stable-prefix-v1', 'history-prefix-v1'] as const) {
  test(`result-context judgments preserve actual provider schema and stable prefix (${responses ? 'Responses' : 'Chat'}, ${promptLayout})`, async t => {
    const { OpenAICompatibleModel, ResponsesModel } = await import('../src/runtime/models.ts');
    const sent: any[] = [];
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      sent.push(JSON.parse(String(init.body)));
      const args = JSON.stringify({ criteria: [judgment()], feedback: '', repairPrerequisite: 'existing_evidence' });
      const response = responses ? { id: `resp_${sent.length}`, status: 'completed', output: [{ type: 'function_call', id: `fc_${sent.length}`, call_id: `call_${sent.length}`, name: 'submit_assessment', arguments: args, status: 'completed' }] }
        : { id: `chat_${sent.length}`, choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: `call_${sent.length}`, type: 'function', function: { name: 'submit_assessment', arguments: args } }] } }] };
      return new Response(JSON.stringify(response), { headers: { 'content-type': 'application/json' } });
    });
    const Model = responses ? ResponsesModel : OpenAICompatibleModel;
    const model = new Model({ baseUrl: 'https://result-context.example.test/v1', apiKey: 'fixture', model: 'custom-model',
      contextWindowTokens: 128000, maxOutputTokens: 4096, maxAttempts: 1 });
    for (const id of ['original', 'changed']) {
      const f = input();
      const scoped = { ...f, canonicalState: { ...f.canonicalState, steps: { [id]: { ...f.canonicalState.steps['durable-step'], stepId: id } } },
        step: { ...f.step, id, successCriteria: [{ ...f.step.successCriteria[0], id }] } };
      const assessment = await new ModelStepAssessor(withPromptLayout(model, promptLayout)).assess(scoped);
      assert.equal(assessment.criteria[0].criterionId, id);
    }
    assert.equal(sent.length, 2);
    for (const body of sent) {
      assert.equal(JSON.stringify(body).split(JSON.stringify(RESULT_CONTEXT_ASSESSMENT_INSTRUCTION).slice(1, -1)).length - 1, 1,
        'one semantic instruction at the final HTTP boundary');
    }
    assert.deepEqual(sent[0].tools, sent[1].tools, 'internal ID changes cannot change the tool schema');
    assert.equal(JSON.stringify(sent[0].tools).includes('criterionId'), false);
    const staticText = (body: any) => (responses ? body.instructions : body.messages[0].content).split('<dynamic_prompt_profile')[0];
    assert.ok(staticText(sent[0]).includes('result-context-v1'));
    assert.equal(staticText(sent[0]), staticText(sent[1]));
    if (promptLayout === 'history-prefix-v1') {
      const items = responses ? sent[1].input : sent[1].messages;
      assert.ok(['system', 'developer'].includes(items.at(-1).role));
      assert.ok(JSON.stringify(items.at(-1)).includes('resultContext'));
    }
  });
}

test('publication pins the assessed candidate identity and rejects replacement before writing', async () => {
  const f = input(); const step = { ...f.step, status: 'running', dependencies: [] }; const plan: any = { id: 'plan', runId: 'run', version: 1, steps: [step] };
  let writes = 0;
  const assessment = { id: 'assessment', stepId: f.step.id, approved: true, skills: [], criteria: [], publicationIdentityDigest: stepPublicationIdentityDigest(f.evidence) };
  const plans: any = { get: async () => plan, assessments: async () => [assessment],
    completeStep: async (_plan: string, _step: string, _output: string, evidence: any) => { writes++; return { ...plan, steps: [{ ...step, evidence }] }; } };
  const committer = new StepResultCommitter(plans);
  await assert.rejects(committer.commit({ runId: 'run', plan, step: step as any, evidence: { ...f.evidence, candidateOutput: 'replacement' } }),
    (error: any) => error.details.reason === 'assessment_publication_identity_mismatch');
  assert.equal(writes, 0);
  await committer.commit({ runId: 'run', plan, step: step as any, evidence: f.evidence });
  assert.equal(writes, 1);
});

for (const reopen of [false, true]) test(`RunService result context closes registered JSON without repeated production (reopen=${reopen})`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'result-context-run-')); let db = new AppDatabase(join(root, 'state.sqlite'));
  let executionTurns = 0, assessments = 0, retry = false;
  const goal = 'Create result.json with zero=0, flag=false, empty=null and deliver it.';
  const options = () => ({ database: db, workspaceRoot: root, skills: new SkillService(db), assessmentMode: 'model' as const,
    allowDirectWorkspaceCommands: true, stepCandidateControl: true,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, async complete(request: any) {
      if (request.runId.startsWith('conversation-turn:')) return call('resolve_conversation_turn', {
        mode: 'execute', relation: 'new_goal', inputMode: 'none', effectiveGoal: goal, evidenceStrategy: 'none', sourceBinding: { mode: 'none', visibleDirectoryIds: [] },
        userConstraints: [], memoryAction: 'none', memoryIntents: [], requiredCapabilityReferences: [],
        taskIntent: { operation: 'create_artifact', deliverables: [{ targetId: 'json', purpose: 'JSON result', kind: 'code', format: 'json' }] },
      });
      if (request.phase === 'assessment') {
        assessments++;
        if (reopen && !retry) throw new AppError('MODEL_ERROR', 'fixture interrupted assessment', 502);
        const view = JSON.parse(request.runtimeContext.content.split('<assessment_context source="server">\n')[1].split('\n</assessment_context>')[0]);
        assert.equal(view.resultContext.result.deliveries[0].association, 'selected');
        assert.equal(view.resultContext.observations.registeredSnapshots[0].integrity, 'verified');
        assert.equal(view.resultContext.observations.resultContents[0].truncated, false);
        assert.deepEqual(JSON.parse(view.resultContext.observations.resultContents[0].content), { zero: 0, flag: false, empty: null });
        return call('submit_assessment', { criteria: view.resultContext.semanticRequirements.map(() => judgment()), feedback: '', repairPrerequisite: 'existing_evidence' });
      }
      assert.equal(retry, false, 'assessment retry must not execute production');
      executionTurns++;
      if (executionTurns === 1) return call('computer_write_file', { path: 'result.json', content: '{"zero":0,"flag":false,"empty":null}', mode: 'create' });
      if (executionTurns === 2) return call('register_artifacts', { files: [{ path: 'result.json' }] });
      assert.equal(executionTurns, 3);
      assert.ok(request.tools.some((tool: any) => tool.name === 'submit_step_candidate'), request.runtimeContext.content.match(/"candidateReadiness".{0,700}/)?.[0]);
      const row: any = await db.prepare('SELECT descriptor_json FROM registered_artifacts WHERE run_id=?').get(request.runId);
      assert.ok(row, 'registration must have committed before candidate submission');
      const registered = JSON.parse(row.descriptor_json);
      // Exercise the previous identity handoff fix through the real registration receipt.
      return call('submit_step_candidate', { output: 'Delivered result.json', deliveries: [{ targetId: 'json', artifactRefs: [registered.id] }] });
    } }),
  });
  try {
    let runs = new RunService(options()); let run = await runs.executeConversation('owner', goal, { allowDangerousTools: true }).catch(async error => {
      const events = await runs.events('owner', error.details.runId);
      throw new Error(JSON.stringify(events.filter(event => /failed|rejected|error/.test(event.type))), { cause: error });
    });
    if (reopen) {
      assert.equal(run.status, 'running'); assert.ok(run.assessment);
      await runs.closeRunEvents(); await db.close(); db = new AppDatabase(join(root, 'state.sqlite')); retry = true;
      runs = new RunService(options()); run = await runs.retryAssessment('owner', run.id);
    }
    const events = await runs.events('owner', run.id);
    assert.equal(run.status, 'completed', JSON.stringify(events.filter(event => /failed|rejected/.test(event.type))));
    assert.equal(executionTurns, 3); assert.equal(assessments, reopen ? 2 : 1);
    assert.equal(events.filter(event => event.type === 'tool.completed' && event.data.toolName === 'computer_write_file').length, 1);
    assert.equal(events.filter(event => event.type === 'tool.completed' && event.data.toolName === 'register_artifacts').length, 1);
    const canonical = await new CanonicalRunStateRepository(db).get(run.id);
    assert.equal(canonical.executionProtocol!.assessment, 'result-context-v1');
    assert.equal(canonical.targets.json.status, 'accepted');
    const artifacts = await runs.processArtifacts('owner', run.id); assert.equal(artifacts.length, 1);
    const plan = await runs.plan('owner', run.id);
    assert.ok((await new PlanRepository(db).assessments((plan as any).plan.id))[0].publicationIdentityDigest);
    await runs.closeRunEvents();
  } finally { await db.close(); await rm(root, { recursive: true, force: true }); }
});


test('direct model assessment has one result protocol and never offers process or QA readers',async()=>{
  const f=input();let executed=0;
  const single={...f,canonicalState:{...f.canonicalState,executionProtocol:undefined},
    skills:f.skills.map(skill=>({...skill,instructions:'PRIVATE_WORKFLOW_QA_BODY'})),
    contextReads:{sources:[],definitions:[{ capabilities: builtinToolCapabilities("workspace_command_computation", "skill_local_script_execution", "workspace_artifact_write"), name:'computer_run_command',description:'Run QA',inputSchema:{type:'object'}},
      {name:'read_result',description:'Read old execution history',inputSchema:{type:'object'}}],execute:async()=>{executed++;return '{}';}}} as StepAssessmentInput;
  const result=await new ModelStepAssessor({limits:TEST_MODEL_LIMITS,complete:async request=>{
    assert.deepEqual(request.tools.map(tool=>tool.name),['submit_assessment']);
    assert.doesNotMatch(JSON.stringify(request),/PRIVATE_WORKFLOW_QA_BODY|Plan-first Runtime/);
    const view=assessmentView(single) as any;
    assert.ok(view.resultContext);assert.equal(view.evidenceTimeline,undefined);assert.equal(view.step,undefined);
    return call('submit_assessment',{criteria:[judgment()],feedback:'',repairPrerequisite:'existing_evidence'});
  }}).assess(single);
  assert.equal(result.approved,true);assert.equal(executed,0);
  assert.ok(result.skills.every(skill=>skill.status==='not_assessed'));
});

test("assessment preserves the original request without presenting derived task analysis as user authority", () => {
  const f = input();
  const view = assessmentView({ ...f, canonicalState: { ...f.canonicalState, intent: {
    ...f.canonicalState.intent, understanding: understandTask({ objective: "UNREQUESTED_CATALOG_TASK" }),
  } } });
  assert.ok(JSON.stringify(view).includes(f.canonicalState.intent.userInput));
  assert.ok(!JSON.stringify(view).includes("UNREQUESTED_CATALOG_TASK"));
});
