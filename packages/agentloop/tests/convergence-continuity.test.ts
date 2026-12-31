import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testPlanner } from "./fixtures/in-memory-decisions.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import { registeredTestTools } from "./registered-runtime-tools.ts";
import { ModelRecoveryPlanner } from "../src/runtime/recovery-planning.ts";
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { GraphDecisionRuntime } from '../src/planning/planner.ts';
import { expandPlanDraft } from '../src/planning/plan-draft.ts';
import { readPlanDiagnostics } from '../src/planning/plan-diagnostics.ts';
import { createCanonicalRunState } from '../src/runtime/canonical-run-state.ts';
import { understandTask } from '../src/runtime/task-intent.ts';
import { ArtifactRepairProgress } from '../src/runtime/artifact-repair-progress.ts';
import { selectRecoveryWorkProducts } from '../src/runtime/recovery-work-products.ts';
import { deriveSkillLifecycle } from '../src/runtime/skill-activation.ts';
import { createCapabilityGrant } from '../src/runtime/capability-grant.ts';
import { ContextAssembler } from '../src/runtime/context-assembler.ts';
import { ComputerExecutor } from '../src/computer/computer-executor.ts';
import { runAgentLoop } from '../src/runtime/agent-loop.ts';
import { ToolRegistry } from '../src/tools/tool-registry.ts';
const limits = { contextWindowTokens: 128000, maxOutputTokens: 8192 };
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const scope = { actorUserId: 'owner', runId: 'run', planId: 'plan', stepId: 'produce' };

test('current model drafts require v2 and an explicit method; retired draft input is rejected', () => {
  const leaf = { key: 'deck', objective: 'Produce the requested presentation', targetIds: ['deck'] };
  assert.throws(() => expandPlanDraft({ schema: 'agentloop.planDraft/v2', leaves: [leaf] }, 'goal'), (e: any) => {
    assert.equal(readPlanDiagnostics(e.details)?.[0]?.pointer, '/leaves/0/execution'); return true;
  });
  const compiled: any = expandPlanDraft({ schema: 'agentloop.planDraft/v2', leaves: [{ ...leaf,
    execution: { kind: 'skills', bindings: [{ skillId: 'builder', role: 'primary_builder', reason: 'Build the requested file' }] } }] }, 'goal');
  assert.equal(compiled.leaves[0].skillBindings[0].skillId, 'builder');
  assert.throws(() => expandPlanDraft({ schema: 'agentloop.planDraft/v1', leaves: [leaf] }, 'goal'));
});

test('invalid replacement input retains latest candidate, revision and exact allowed member for the next turn', async () => {
  const userInput = 'Explain the supplied observation.';
  const state = createCanonicalRunState({ runId: 'run', userInput, understanding: understandTask({ objective: userInput,
    resolvedTaskIntent: { schema: 'agentloop.conversationTaskIntent/v1', operation: 'analysis', requiresExecution: true,
      deliverables: [{ targetId: 'answer', purpose: userInput, expectedArtifactCount: 1, action: 'none', kind: 'none', surface: 'conversation' }] } }) });
  const draft = { schema: 'agentloop.planDraft/v2', leaves: [{ key: 'answer', objective: userInput, targetIds: ['answer'], execution: { kind: 'conversation' }, inputs: [{ kind: 'result', id: 'future' }] }] };
  let turns = 0;
  const plan = await new GraphDecisionRuntime(testPlanner, { limits, complete: async request => {
    turns++;
    if (turns === 1) return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'draft', name: 'submit_outcome_plan', arguments: draft }] };
    const correction = JSON.parse(request.runtimeContext!.promptSections!.sections.find(s => s.key === 'runtime.correction')!.content);
    assert.deepEqual(correction.candidate, turns === 2 ? draft : { ...draft, leaves: [{ ...draft.leaves[0], inputs: [{ kind: "result", id: "different-future" }] }] });
    assert.equal(correction.diagnostics[0].pointer, '/leaves/0/inputs/0');
    assert.equal(correction.revision, turns - 1);
    return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: `edit-${turns}`, name: 'submit_plan_field_correction', arguments: {
      expectedRevision: correction.revision, edits: turns === 2 ? [{ pointer: '/leaves/0/inputs', value: [{ kind: 'result', id: 'different-future' }] }] : [{ pointer: '/leaves/0/inputs/0', remove: true }],
    } }] };
  } }, { maxPlanningTurns: 4 }).plan({ runId: 'run', canonicalState: state, availableSkills: [], availableToolNames: [], availableTools: registeredTestTools([]) });
  assert.equal(turns, 3); assert.equal(plan.steps[0]!.objective, userInput);
});

test('same-composition ensure keeps activation identity; legacy switches and unavailable bodies still require fresh instances', async () => {
  const skills = [{ id: 'builder', name: 'Builder', contentHash: 'content' }];
  const grant = createCapabilityGrant({ ...scope, depth: 0, allowedToolNames: [], allowedSkillIds: ['builder'] });
  const body = 'Exact builder instructions';
  const load = (id: string, ensure = true): any[] => [
    { type: 'tool.result_committed', data: { toolCallId: id, toolName: 'load_skill', invocationStatus: 'completed', operationStatus: 'succeeded', resultSha256: hash(body), resultCharacters: body.length } },
    { type: 'tool.completed', data: { toolCallId: id, toolName: 'load_skill', invocationStatus: 'completed', operationStatus: 'succeeded', result: body,
      skillActivation: { schema: 'agentloop.skillActivation/v1', ...scope, skillId: 'builder', contentHash: 'content', retainedSkills: [], ...(ensure ? { transitionMode: 'ensure' } : {}) } } },
  ];
  const events = [...load('one'), ...load('two')];
  assert.equal(deriveSkillLifecycle(events, skills, grant).active[0]!.activationId, 'one');
  const assembler = new ContextAssembler({ runId: scope.runId, systemPrompt: 'rules', runtimeContext: { phase: 'execution', content: 'current' },
    model: { limits, complete: async () => { throw Error('unused'); } }, currentSkillInstructions: () => deriveSkillLifecycle(events, skills, grant).instructions });
  const projected = await assembler.assemble([{ role: 'assistant', content: '', toolCalls: [{ id: 'two', name: 'load_skill', arguments: { name: 'builder' } }] },
    { role: 'tool', name: 'load_skill', toolCallId: 'two', content: body, isError: false }], []);
  assert.doesNotMatch(JSON.stringify(projected.messages), /reload to select/);
  assert.equal(deriveSkillLifecycle([...events, ...load('legacy', false)], skills, grant).active[0]!.activationId, 'legacy');
  const unavailable = load('missing'); delete unavailable[1].data.result;
  assert.equal(deriveSkillLifecycle([...unavailable, ...load('restored')], skills, grant).active[0]!.activationId, 'restored');
});

test('repair checkpoint gives current committed version one validation turn without resetting progress or accepting the file', () => {
  const monitor = new ArtifactRepairProgress();
  const view: any = { evidence: { workProduct: { status: 'process_artifact_available' }, requiredEvidenceKinds: [], satisfiedEvidenceKinds: [] },
    workProducts: { objects: [], deliveryTargets: [] } };
  const observe = (id: string, changed = false) => {
    view.workProducts.objects = changed ? [{ path: 'part.json', presence: 'present', currentVersionId: id, observedBy: id, checks: [] }] : [];
    return monitor.observe({ productionTargets: () => ["report"], policy: { artifactTargets: [{ id: "report", terminalRequired: true }] } as any, view, toolEffect: () => 'write', latestEvidence: [{
      toolCallId: id, toolName: changed ? 'computer_patch_file' : 'computer_run_command', isError: !changed, result: changed ? '{}' : 'failed', operationStatus: changed ? 'succeeded' : 'failed',
    }] });
  };
  for (let n = 1; n <= 9; n++) assert.equal(observe(String(n))?.assessmentRequired, false);
  const pending = observe('repaired', true)!;
  assert.equal(pending.turnsWithoutDeliveryProgress, 10); assert.equal(pending.verificationPending, true); assert.equal(pending.assessmentRequired, false);
  assert.equal(observe('another-name', true)?.assessmentRequired, true, 'rewrites cannot repeatedly renew the opportunity');
});

test('preflight no-effect receipt does not claim an artifact execution failed', () => {
  const monitor = new ArtifactRepairProgress();
  const view: any = { evidence: { workProduct: { status: 'none' }, requiredEvidenceKinds: [], satisfiedEvidenceKinds: [] }, workProducts: { objects: [], deliveryTargets: [] } };
  assert.equal(monitor.observe({ policy: { artifactDeliveryRequired: true } as any, view, toolEffect: () => 'write', latestEvidence: [{
    toolCallId: 'preflight', toolName: 'computer_run_command', isError: true, failurePhase: 'execute', operationStatus: 'unknown',
    result: JSON.stringify({ executionReceipt: { startState: 'not_started' } }),
  }] }), undefined);
});

test('replacement responsibility carries unbound intermediate mutations and checks, excluding sibling steps', () => {
  const event = (seq: number, id: string, path: string, sha: string, toolName = 'computer_write_file'): any => ({ seq, type: 'tool.completed', data: { toolCallId: id, toolName,
    result: JSON.stringify({ path, bytes: 30, sha256: sha.repeat(64) }) } });
  const events: any[] = [{ seq: 1, type: 'plan.step.started', data: { stepId: 'produce' } }, event(2, 'write', 'source.cjs', 'a'),
    event(3, 'read', 'source.cjs', 'a', 'computer_read_file'), event(4, 'new', 'part.json', 'b'),
    { seq: 5, type: 'plan.step.started', data: { stepId: 'sibling' } }, event(6, 'foreign', 'private.cjs', 'c')];
  const selected = selectRecoveryWorkProducts({ runId: 'run', workspaceId: '/workspace', events, sourceStepIds: ['produce'], intermediateStepIds: ['produce'], targetIds: [], selectedCallIds: new Set() });
  assert.deepEqual(selected.paths.sort(), ['part.json', 'source.cjs']); assert.deepEqual(selected.toolCallIds, ['write', 'read', 'new']);
  assert.deepEqual(selectRecoveryWorkProducts({ runId: 'run', workspaceId: '/workspace', events, sourceStepIds: ['produce'], targetIds: [], selectedCallIds: new Set() }).paths, []);
});

test('candidate control and effects cannot execute in the same batch; candidate uses ordinary assessment', async () => {
  let effects = 0, turns = 0, assessments = 0;
  const registry = new ToolRegistry([{ name: 'effect', description: 'write', inputSchema: { type: 'object' }, effect: 'write', executionMode: 'exclusive', replaySafe: false,
    parse: value => value, execute: async () => { effects++; return 'ok'; } }]);
  const result = await runAgentLoop({ runId: 'run', systemPrompt: 'rules', input: 'Explain current result', maxSteps: 3, stepCandidateControl: true, tools: registry,
    grant: createCapabilityGrant({ actorUserId: 'owner', runId: 'run', depth: 0, allowedToolNames: ['effect'], allowedSkillIds: [] }),
    model: { limits, complete: async request => {
      assert.ok(request.tools.some(t => t.name === 'submit_step_candidate'));
      return { content: '', finishReason: 'tool_calls', toolCalls: [
        ...(turns++ === 0 ? [{ id: 'effect', name: 'effect', arguments: {} }] : []),
        { id: 'candidate', name: 'submit_step_candidate', arguments: { output: 'The current result is 42.' } },
      ] };
    } }, evaluateCandidate: async candidate => { assessments++; assert.equal(candidate.output, 'The current result is 42.'); return { approved: true, feedback: '' }; } });
  assert.equal(effects, 0); assert.equal(assessments, 1); assert.equal(result.output, 'The current result is 42.');
});

test('HTML close tags are data while quoted absolute filesystem references remain denied', async () => {
  const executor: any = new ComputerExecutor('/private/tmp');
  const cwd = { path: '/private/tmp' };
  await executor.assertCommandArgumentsDoNotEscape(["-c", "page.set_content('<h1>ok</h1>')"], cwd);
  await assert.rejects(() => executor.assertCommandArgumentsDoNotEscape(["-c", "open('/etc/passwd')"], cwd), /absolute filesystem paths/);
});

test('a failed check becomes historical after its observed input changes; new bytes remain unvalidated', async () => {
  const { WorkProductContext } = await import('../src/runtime/work-product-context.ts');
  const { deriveCurrentDecisionView } = await import('../src/runtime/current-decision-view.ts');
  const context = new WorkProductContext('run', { workspaceId: '/workspace', goalId: 'goal', goal: 'produce', storeSnapshot: async () => { throw Error('unused'); } });
  const write = (id: string, sha: string): any => ({ type: 'tool.completed', data: { toolName: 'computer_write_file', toolCallId: id,
    invocationStatus: 'completed', operationStatus: 'succeeded', result: JSON.stringify({ path: 'part.json', bytes: 30, sha256: sha.repeat(64) }) } });
  context.capture(write('old', 'a'));
  context.capture({ type: 'tool.completed', data: { toolName: 'computer_run_command', toolCallId: 'check', operationStatus: 'failed', isError: true,
    result: JSON.stringify({ exitCode: 1, stderr: 'geometry invalid', repairProgress: { schema: 'agentloop.skillRepairProgress/v1',
      sourceRefs: [{ path: 'part.json', sha256: 'a'.repeat(64) }] } }) } });
  assert.equal(deriveCurrentDecisionView({ runId: 'run', workProducts: context.derive() }).workProducts.diagnostics[0]!.applicability, 'current');
  context.capture(write('new', 'b'));
  const view=deriveCurrentDecisionView({ runId: 'run', workProducts: context.derive() });
  assert.equal(view.workProducts.diagnostics[0]!.applicability, 'historical');
  assert.deepEqual(view.workProducts.objects[0]!.checks, [], 'a changed input is not a passing check');
});

test('new duplicate Skill load exchanges release only with exact current instructions and provider reasoning permission', async () => {
  const body = 'Current exact body';
  const activation = { ...scope, activationId: 'active', skillId: 'builder', contentHash: 'content' };
  const events: any[] = [{ type: 'tool.completed', data: { toolName: 'load_skill', toolCallId: 'old', isError: false,
    resultRef: { schema: 'agentloop.resultRef/v1', resultId: 'rr_00000000-0000-0000-0000-000000000001' }, invocationStatus: 'completed', operationStatus: 'succeeded',
    skillActivation: { schema: 'agentloop.skillActivation/v1', ...scope, skillId: 'builder', contentHash: 'content' }, result: body } }];
  const messages: any[] = [{ role: 'assistant', content: '', toolCalls: [{ id: 'old', name: 'load_skill', arguments: { name: 'builder' } }] },
    { role: 'tool', name: 'load_skill', toolCallId: 'old', isError: false, content: body }];
  const tools: any[]=[{name:'read_result',description:'Read',inputSchema:{type:'object',properties:{view:{enum:['producer_exchange','step_history']}}}}];
  events.unshift({ type: 'assistant.committed', data: { ...messages[0], executionHistoryBasis: { identity: { ...scope }, toolEffects: { load_skill: 'read' } } } });
  events.unshift({ type: 'tool.result_committed', data: { toolCallId: 'old', resultSha256: hash(body), resultCharacters: body.length } });
  for (const reasoning of [false,true]) {
    const assembler = new ContextAssembler({ runId: 'run', systemPrompt: 'rules', runtimeContext: { phase: 'execution', content: 'current' },
      policy: { executionHistoryProjection: 'current' }, decisionEvents: () => events,
      currentSkillInstructions: () => [{ activation, name: 'builder', sourceToolCallId: 'active', body, bodySha256: hash(body) }],
      model: { limits, completedExchangePolicy: 'releasable', reasoningHistoryPolicy: 'retain', complete: async () => { throw Error('unused'); } } });
    const projected=await assembler.assemble(reasoning ? [{...messages[0],reasoningContent:'provider continuation'},messages[1]] : messages,tools);
    assert.equal(projected.messages.some(m=>m.role==='tool'&&m.toolCallId==='old'),reasoning);
  }
});

test('a replacement continuation stream failure preserves the new Plan and pauses at the same safe boundary as ordinary execution', async () => {
  const { AppDatabase } = await import('../src/storage/database.ts');
  const { SkillService } = await import('../src/skills/skill-service.ts');
  const { RunService } = await import('../src/runtime/run-service.ts');
  const { AppError } = await import('../src/shared/errors.ts');
  const { singleStepTestPlanner, approvingTestAssessor } = await import('./runtime-test-helpers.ts');
  const database = new AppDatabase(':memory:'); let streams=0;
  try {
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database), maxSteps: 3, assessmentMode: 'advisory', compiledPlan: singleStepTestPlanner,
      assessorFactory: () => ({ assess: async input => {
        const result=await approvingTestAssessor().assess(input);
        return {...result,approved:false,criteria:result.criteria.map(c=>({...c,satisfied:false})),feedback:'Explain the missing distinction.',
          failedBoundary:{stepId:input.step.id,suggestedRepairShape:'revise_plan',missingEvidenceKinds:[],violatedSkillRequirements:[],reusableEvidenceRefs:[]}};
      } }),
      recoveryPlannerFactory: () => ({ decide: async input => new ModelRecoveryPlanner({ limits, complete: async () => ({ content: '', finishReason: 'tool_calls', toolCalls: [{
        id: 'replan', name: 'submit_recovery_replan', arguments: { rationale: 'Reconstruct the remaining explanation.', evidenceRefs: [], plan: { schema: 'agentloop.planDraft/v2', leaves: [{ key: 'explain', objective: 'Explain the distinction.',
            targetIds: Object.values(input.canonicalState.targets).filter(target => target.status !== 'accepted').map(target => target.targetId), execution: { kind: 'conversation' } }] } },
      }] }) }).decide(input) }),
      modelFactory:()=>({limits,complete:async()=>({content:'Incomplete.',finishReason:'stop',toolCalls:[]}),streamComplete:async(_request,sink)=>{
        if(++streams===1)return {content:'Incomplete.',finishReason:'stop',toolCalls:[]};
        await sink({type:'text_delta',text:'Partial corrected output'});
        throw new AppError('MODEL_ERROR','Stream interrupted',502,{streamFailureStage:'read',streamReceipt:{sinkEmissionObserved:true,anomalyReasons:['stream_consumption_failed']}});
      }}),
    });
    const run=await runs.execute('owner','Explain the supplied distinction.');
    const events=await runs.events('owner',run.id);
    assert.equal(run.status,'running');
    assert.ok(events.some(e=>e.type==='run.recovery_required'&&e.data.reason==='model_stream_interrupted'));
    assert.ok(!events.some(e=>e.type==='run.failed'));
    assert.equal((await runs.plan('owner',run.id)).plan.version,2);
  }finally{await database.close();}
});

test('replan feedback remains historical while the current graph explicitly retains an authorized input', async () => {
  const { admitPlan } = await import('../src/planning/admission.ts');
  const { compilePlanDraft } = await import('../src/planning/planner.ts');
  const goal = 'Explain supplied value 42.';
  const state = createCanonicalRunState({ runId: 'run', userInput: goal, understanding: understandTask({ objective: goal,
    resolvedTaskIntent: { schema: 'agentloop.conversationTaskIntent/v1', operation: 'analysis', requiresExecution: true,
      deliverables: [{ targetId: 'answer', purpose: goal, expectedArtifactCount: 1, action: 'none', kind: 'none', surface: 'conversation' }] } }) });
  const task = { runId: 'run', canonicalState: state, availableSkills: [], availableToolNames: [], availableTools: registeredTestTools([]) };
  const proposal = compilePlanDraft({ schema: 'agentloop.planDraft/v2', leaves: [{ key: 'answer', objective: goal, targetIds: ['answer'], execution: { kind: 'conversation' } }] }, task);
  const plan = admitPlan({ ...task, proposal, availableToolNames: new Set<string>() });
  const before = JSON.stringify(plan);
  const ref = { schema: 'agentloop.resultRef/v1' as const, resultId: 'rr_00000000-0000-0000-0000-000000000001' };
  const feedback = { attempt: 2, stage: 'result_handoff_admission', code: 'PLAN_NOT_ADMITTED', feedback: 'Read the supplied value before explaining the distinction.', evidenceRefs: [] };
  const corrected = await new ModelRecoveryPlanner({ limits, complete: async request => {
    assert.deepEqual(request.tools.map(tool => tool.name), ['submit_recovery_decision', 'submit_recovery_replan', 'replace_recovery_method']);
    const context = JSON.parse(request.runtimeContext!.content);
    assert.equal(context.revisionFeedback[0].feedback, feedback.feedback);
    return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'replan', name: 'submit_recovery_replan', arguments: {
      rationale: 'Select the existing value and rebuild the explanation.', evidenceRefs: [ref.resultId],
      plan: { schema: 'agentloop.planDraft/v2', leaves: [{ key: 'explain', objective: 'Read the retained value and explain the distinction.', targetIds: ['answer'],
        execution: { kind: 'conversation' }, inputs: [{ kind: 'result', id: ref.resultId }] }] },
    } }] };
  } }).decide({ runId: 'run', userInput: goal, canonicalState: state, plan, events: [], userResponses: [],
    action: { id: 'review', revision: 1,  metadata: {} } as any, revisionFeedback: [feedback] as any,
    compilePlan: draft => compilePlanDraft(draft, { ...task, roundResultBindings: [{ schema: 'agentloop.resultBinding/v1', result: ref, relation: 'continue_prior' }] }) });
  assert.equal(JSON.stringify(plan), before);
  assert.equal(corrected.planRevision!.replan, true);
  assert.deepEqual(corrected.planRevision!.steps[0]!.inputResultRefs, [ref]);
  assert.equal(corrected.planRevision!.steps[0]!.objective, 'Read the retained value and explain the distinction.');
});

test('Run-pinned draft protocol survives a new GraphDecisionRuntime configuration and persistence projection', async () => {
  const goal='Explain supplied value 42.';
  const state=createCanonicalRunState({runId:'run',userInput:goal,executionProtocol:{planningDraft:'v2',stepCandidateControl:true},understanding:understandTask({objective:goal,resolvedTaskIntent:{schema:'agentloop.conversationTaskIntent/v1',operation:'analysis',requiresExecution:true,
    deliverables:[{targetId:'answer',purpose:goal,expectedArtifactCount:1,action:'none',kind:'none',surface:'conversation'}]}})});
  const reopened=JSON.parse(JSON.stringify(state));
  const planner=new GraphDecisionRuntime(testPlanner, {limits,complete:async request=>{
    assert.match(JSON.stringify(request.tools[0]!.inputSchema),/agentloop.planDraft\/v2/);
    return {content:'',finishReason:'tool_calls',toolCalls:[{id:'draft',name:'submit_outcome_plan',arguments:{schema:'agentloop.planDraft/v2',leaves:[{key:'answer',objective:goal,targetIds:['answer'],execution:{kind:'conversation'}}]}}]};
  }},{draftProtocol:'v1'});
  const result=await planner.plan({runId:'run',canonicalState:reopened,availableSkills:[],availableToolNames:[], availableTools: registeredTestTools([])});
  assert.equal(result.steps[0]!.objective,goal);
  assert.deepEqual(reopened.executionProtocol,{planningDraft:'v2',stepCandidateControl:true,assessment:'execution-led-v1'});
});

test('persisted canonical protocol cannot be changed or silently adopted by an existing Run', async () => {
  const {AppDatabase}=await import('../src/storage/database.ts');
  const {CanonicalRunStateRepository}=await import('../src/runtime/canonical-run-state-repository.ts');
  const database=new AppDatabase(':memory:');
  try {
    await database.prepare("INSERT INTO runs(id, owner_user_id, depth, allow_dangerous_tools, status, input, created_at) VALUES ('run','owner',0,0,'running','Explain',1)").run();
    const state=createCanonicalRunState({runId:'run',userInput:'Explain',executionProtocol:{planningDraft:'v2',stepCandidateControl:true},understanding:understandTask({objective:'Explain'})});
    const repository=new CanonicalRunStateRepository(database);await repository.create(state);
    assert.deepEqual((await repository.get('run')).executionProtocol,state.executionProtocol);
    await assert.rejects(()=>repository.commit({expectedRevision:state.revision,state:{...state,revision:state.revision+1,executionProtocol:{planningDraft:'v1',stepCandidateControl:false}},reason:'forged migration'}),/cannot change/);
    assert.deepEqual((await repository.get('run')).executionProtocol,state.executionProtocol);
  }finally{await database.close();}
});

 test('conversation method cannot stand in for an owned file-production method', async () => {
  const {compilePlanDraft}=await import('../src/planning/planner.ts');
  const goal='Produce a PPTX';
  const state=createCanonicalRunState({runId:'run',userInput:goal,understanding:understandTask({objective:goal,resolvedTaskIntent:{schema:'agentloop.conversationTaskIntent/v1',operation:'create_artifact',requiresExecution:true,deliverables:[{targetId:'deck',purpose:goal,expectedArtifactCount:1,action:'create',kind:'presentation',format:'pptx',surface:'workspace_artifact'}]}})});
  assert.throws(()=>compilePlanDraft({schema:'agentloop.planDraft/v2',leaves:[{key:'deck',objective:goal,targetIds:['deck'],execution:{kind:'conversation'}}]},{runId:'run',canonicalState:state,availableSkills:[],availableToolNames:['computer_write_file'], availableTools: registeredTestTools(['computer_write_file'])}),/Conversation-only execution/);
});
