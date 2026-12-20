import { registeredTestTools } from "./registered-runtime-tools.ts";
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRecoveryRevision } from '../src/planning/recovery-revision.ts';
import { compilePlanDraft } from '../src/planning/planner.ts';
import { instantiateWorkGraph } from '../src/planning/goal-execution.ts';
import { admitPlan } from '../src/planning/admission.ts';
import { ModelRecoveryPlanner, recoveryRejectionProgressKey, sameRecoveryRoute, blockedRecoveryOperation } from '../src/runtime/recovery-planning.ts';
import { planDiagnostic } from '../src/planning/plan-diagnostics.ts';
import { PLAN_DRAFT_V2_TOOL, planDraftToolForCurrentMethods } from '../src/planning/plan-draft.ts';
import { createCanonicalRunState } from '../src/runtime/canonical-run-state.ts';
import { understandTask } from '../src/runtime/task-intent.ts';
import { OpenAICompatibleModel, ResponsesModel } from '../src/runtime/models.ts';
import { withPromptLayout } from '../src/runtime/prompt-configuration.ts';
import { TEST_MODEL_LIMITS } from './runtime-test-helpers.ts';

const oldRef = { schema: 'agentloop.resultRef/v1', resultId: 'rr_00000000-0000-4000-8000-000000000001' } as const;
const selectedRef = { schema: 'agentloop.resultRef/v1', resultId: 'rr_00000000-0000-4000-8000-000000000002' } as const;

test('current draft choices keep Skill/capability namespaces exact and file ownership cannot select conversation', () => {
  const before=JSON.stringify(PLAN_DRAFT_V2_TOOL);
  const projected:any=planDraftToolForCurrentMethods(PLAN_DRAFT_V2_TOOL,{skillIds:[],capabilityIds:['workspace_artifact_write'],artifactTargetIds:['report']});
  const leaf=projected.inputSchema.properties.leaves.items;
  for (const kind of ['format_matches_request','artifact_openable','delivery_receipt'])
    assert.equal(leaf.properties.receipts.items.enum.includes(kind),false);
  const constrained:any=planDraftToolForCurrentMethods(PLAN_DRAFT_V2_TOOL,{receiptKinds:['source_summary','artifact_openable']});
  assert.deepEqual(constrained.inputSchema.properties.leaves.items.properties.receipts.items.enum,['source_summary']);
  assert.deepEqual(leaf.properties.execution.oneOf.map((branch:any)=>branch.properties.kind.const),['capabilities','conversation']);
  assert.deepEqual(leaf.properties.execution.oneOf[0].properties.capabilityIds.items.enum,['workspace_artifact_write']);
  assert.deepEqual(leaf.allOf[0].if.properties.targetIds.contains.enum,['report']);
  assert.deepEqual(leaf.allOf[0].then.properties.execution.properties.kind.enum,['capabilities']);
  const next:any=planDraftToolForCurrentMethods(PLAN_DRAFT_V2_TOOL,{skillIds:['installed-skill'],capabilityIds:[]});
  const branch=next.inputSchema.properties.leaves.items.properties.execution.oneOf[0];
  assert.equal(branch.properties.kind.const,'skills');
  assert.deepEqual(branch.properties.bindings.items.properties.skillId.enum,['installed-skill']);
  assert.equal(branch.properties.additionalCapabilityIds.maxItems,0);
  assert.equal(JSON.stringify(PLAN_DRAFT_V2_TOOL),before,'projection never mutates the shared operation contract');
});

test('recovery correction must change its rejected execution choice; removing selected Results is not progress', () => {
  const feedback = (execution: unknown, inputs: unknown[], rationale: string) => ({
    attempt: 1, stage: 'parse', code: 'PLANNING_ERROR', feedback: 'Conversation-only execution cannot produce a workspace artifact',
    evidenceRefs: [selectedRef.resultId],
    proposal: { rationale, plan: { schema: 'agentloop.planDraft/v2', leaves: [{ key: 'deliver', targetIds: ['report'], execution, inputs }] } },
    correction: { diagnostics: [planDiagnostic('leaves[0].execution', execution, 'a file-producing method')] } as any,
  });
  const first = feedback({kind:'conversation'}, [{kind:'result', id:selectedRef.resultId}], 'Use the existing calculation');
  const unchanged = feedback({kind:'conversation'}, [], 'I will produce a file with the spreadsheet capability');
  assert.equal(recoveryRejectionProgressKey(first), recoveryRejectionProgressKey(unchanged));
  const corrected = feedback({kind:'capabilities', capabilityIds:['workspace_artifact_write']},
    [{kind:'result', id:selectedRef.resultId}], 'Use the selected calculation to produce the file');
  assert.notEqual(recoveryRejectionProgressKey(first), recoveryRejectionProgressKey(corrected));
});
const history: any = { id: 'plan', version: 3, goal: 'Explain the requested conclusion', selectedSkillIds: [], steps: [
  { id: 'earlier-source', status: 'completed', dependencies: [], successCriteria: [], executionBinding: { targetIds: [] } },
  { id: 'useful-source', status: 'completed', dependencies: [], successCriteria: [], executionBinding: { targetIds: [] } },
  { id: 'failed-leaf', status: 'failed', dependencies: ['earlier-source'], successCriteria: [{id:'old',description:'Old strategy',source:'planner'}],
    executionBinding: { targetIds: ['answer'], inputResultRefs: [oldRef] } },
] };
const proposed: any = { goal: history.goal, shape: 'recovery_patch', replan: true, selectedSkillIds: [], steps: [
  { id: 'new-conclusion', objective: history.goal, dependencies: [], skillIds: [], requiredCapabilities: [],
    targetIds: ['answer'], inputResultRefs: [selectedRef], successCriteria: [{id:'answer',description:'Explain the selected facts',source:'task'}] },
] };

test('goal replan preserves completed facts and derives only selected same-Plan producer dependencies', () => {
  const before = structuredClone(history);
  const results: any = [{ ref: oldRef, producer: {planId:'plan',stepId:'earlier-source'} }, { ref: selectedRef, producer: {planId:'plan',stepId:'useful-source'} }];
  const revision = buildRecoveryRevision(proposed, history, results);
  assert.deepEqual(revision.retainedStepIds, ['earlier-source','useful-source']);
  assert.deepEqual(revision.steps[0].dependencies, ['useful-source']);
  assert.deepEqual(revision.steps[0].successCriteria, proposed.steps[0].successCriteria);
  assert.deepEqual(revision.steps[0].inputResultRefs, [selectedRef]);
  assert.deepEqual(history, before);
  assert.throws(() => buildRecoveryRevision({...proposed,replan:false},history), /Local Plan revision is retired/);
  assert.throws(() => buildRecoveryRevision({...proposed,basePlanVersion:2},history), /stale/);
  assert.deepEqual(buildRecoveryRevision(proposed,history,[{ref:selectedRef,producer:{planId:'foreign',stepId:'useful-source'}}] as any).steps[0].dependencies, [],
    'matching Step text in another Plan does not create a scheduling dependency');
});

test('Runtime replan rejects repeated persistent identities and cycles without rewriting history', () => {
  const before = structuredClone(history);
  for (const steps of [[{...proposed.steps[0],id:'failed-leaf'}], [proposed.steps[0],proposed.steps[0]],
    [{...proposed.steps[0],id:'a',dependencies:['b']},{...proposed.steps[0],id:'b',dependencies:['a']}]]) {
    assert.throws(() => buildRecoveryRevision({...proposed,steps},history), /unique new Step|cycle/);
  }
  assert.deepEqual(history,before);
  const instances = [instantiateWorkGraph(proposed),instantiateWorkGraph(proposed)];
  assert.notEqual(instances[0].steps[0].id,instances[1].steps[0].id);
});

function fixture() {
  const userInput='Compare 80 and 60 and state their difference.';
  const canonicalState=createCanonicalRunState({runId:'replan-run',userInput,understanding:understandTask({objective:userInput,
    resolvedTaskIntent:{schema:'agentloop.conversationTaskIntent/v1',operation:'analysis',requiresExecution:true,
      deliverables:[{targetId:'answer',purpose:userInput,surface:'conversation',kind:'none',action:'none',expectedArtifactCount:1}]}})});
  const task={runId:canonicalState.runId,canonicalState,availableSkills:[],availableToolNames:[], availableTools: registeredTestTools([])};
  const draft={schema:'agentloop.planDraft/v2',leaves:[{key:'answer',objective:userInput,targetIds:['answer'],execution:{kind:'conversation'}}]} as const;
  const plan=admitPlan({...task,availableToolNames:new Set<string>(),proposal:compilePlanDraft(draft as any,task)});
  const action:any={id:'recover',runId:task.runId,kind:'recovery_review',state:'recovery_required',attempt:1,maxAttempts:3,
    fence:1,revision:1,metadata:{},createdAt:1,updatedAt:1};
  const base={rationale:'Answer from the current evidence',evidenceRefs:[]};
  return {task,draft,plan,base,input:{...task,userInput,action,plan,events:[],userResponses:[],
    compilePlan:(value:any)=>instantiateWorkGraph(compilePlanDraft(value,task))}};
}
const response=(name:string,args:any)=>({content:'',finishReason:'tool_calls' as const,toolCalls:[{id:'decision',name,arguments:args}]});

test('Recovery uses the ordinary v2 compiler and does not expose a second plan assessment stage', async () => {
  const f=fixture(),before=JSON.stringify(f.plan);
  const decision=await new ModelRecoveryPlanner({limits:TEST_MODEL_LIMITS,complete:async request=>{
    assert.deepEqual(request.tools.map(t=>t.name),['submit_recovery_decision','submit_recovery_replan','replace_recovery_method']);
    const schema:any=request.tools[1].inputSchema;
    const change:any=request.tools[2].inputSchema;
    assert.equal(schema.properties.execution,undefined);
    assert.equal(change.properties.plan,undefined);
    assert.deepEqual(change.required,["execution"]);
    assert.deepEqual(change.properties.execution,schema.properties.plan.properties.leaves.items.properties.execution);
    assert.equal(schema.properties.plan.properties.schema.const,'agentloop.planDraft/v2');
    assert.equal(schema.properties.plan.properties.leaves.items.properties.retainedStepIds,undefined);
    assert.doesNotMatch(request.systemPrompt ?? '',/independent plan review|plan-first/);
    return response('submit_recovery_replan',{...f.base,plan:f.draft});
  }}).decide(f.input);
  assert.equal(decision.decision,'revise_plan');assert.equal(decision.planRevision?.replan,true);
  assert.match(decision.planRevision!.steps[0].id,/^work-/);
  const admitted=admitPlan({...f.task,currentPlan:f.plan,proposal:decision.planRevision!,availableToolNames:new Set<string>()});
  assert.equal(admitted.steps[0].successCriteria.filter(c=>c.id==='delivery_target:answer').length,1);
  assert.equal(JSON.stringify(f.plan),before);
});

for (const kind of ['local_revision','raw_plan','extra_fields','assessed_resume','missing_compiler'] as const) test(`Recovery refuses retired or invalid authority: ${kind}`,async()=>{
  const f=fixture();let name='submit_recovery_decision',args:any={...f.base,decision:'revise_plan',planRevision:{steps:[]}},input:any=f.input;
  if(kind==='raw_plan'){name='submit_recovery_replan';args={...f.base,plan:{schema:'agentloop.outcomePlan/v3',steps:[]}};}
  if(kind==='extra_fields'){name='submit_recovery_replan';args={...f.base,plan:f.draft,retainedStepIds:[]};}
  if(kind==='assessed_resume'){args={...f.base,decision:'resume_step'};input={...input,failedBoundary:{stepId:'failed',missingEvidenceKinds:[],violatedSkillRequirements:[],reusableEvidenceRefs:[]}};}
  if(kind==='missing_compiler'){name='submit_recovery_replan';args={...f.base,plan:f.draft};input={...input,compilePlan:undefined};}
  await assert.rejects(new ModelRecoveryPlanner({limits:TEST_MODEL_LIMITS,complete:async()=>response(name,args)}).decide(input),
    (e:any)=>e.code==='PLANNING_ERROR');
});

for(const Model of [OpenAICompatibleModel,ResponsesModel])for(const layout of ['stable-prefix-v1','history-prefix-v1'] as const)
test(`Recovery v2 reaches actual SDK wire with Runtime prefix layout: ${Model.name}/${layout}`,async t=>{
  const f=fixture();let body:any,stable='';
  t.mock.method(globalThis,'fetch',async(_url:any,init:any)=>{
    body=JSON.parse(init.body);const args=JSON.stringify({...f.base,plan:f.draft});
    return Response.json(Model===ResponsesModel?{status:'completed',output:[{type:'function_call',id:'fc',call_id:'decision',name:'submit_recovery_replan',arguments:args}]}:
      {choices:[{finish_reason:'tool_calls',message:{role:'assistant',content:'',tool_calls:[{id:'decision',type:'function',function:{name:'submit_recovery_replan',arguments:args}}]}}]});
  });
  const underlying=new Model({baseUrl:'https://recovery.example.test/v1',apiKey:'fixture',model:'fixture',...TEST_MODEL_LIMITS,maxAttempts:1});
  const complete=underlying.complete.bind(underlying);
  t.mock.method(underlying,'complete',async request=>{
    stable=request.systemPromptSections!.sections.find(section=>section.stability==='stable')!.content;
    return complete(request);
  });
  const adapter=withPromptLayout(underlying,layout);
  const planner=new ModelRecoveryPlanner(adapter);
  const decision=await planner.decide({...f.input,action:{...f.input.action,metadata:{feedback:'Route unavailable'}},
    plan:{...f.plan,steps:f.plan.steps.map(step=>({...step,objective:'Abandoned intermediate workflow'}))},
    failedBoundary:{stepId:'failed',missingEvidenceKinds:[],violatedSkillRequirements:[],reusableEvidenceRefs:[],suggestedRepairShape:'repair_leaf'},
    availableTools:[{name:'inspect',description:'Inspect'},
      {name:'base_write',description:'RECOVERY_WRITE_UNIQUE.',scopeRole:'base',effect:'write',
        capabilities:[{id:'workspace_artifact_write',category:'artifact_build',description:'RECOVERY_WRITE_UNIQUE.'}]}],
    events:[{seq:1,type:'tool.planned',data:{toolCallId:'batch',toolName:'inspect',arguments:{page:17}}},
      {seq:2,type:'tool.completed',data:{toolCallId:'batch',toolName:'inspect',operationStatus:'failed',result:'EXACT_REMOTE_REJECTION'}},
      {seq:3,type:'tool.completed',data:{toolCallId:'other',toolName:'withdrawn',operationStatus:'failed',result:'REVOKED_CONTENT'}}] as any,
    sources:[{id:'uploaded-observations',originalName:'observations.csv'}] as any,
    availableResults:[{result:selectedRef,producer:{stepId:'failed'},summary:'Earlier observation',publication:{status:'committed'}}] as any,
    revisionFeedback:[{attempt:1,stage:'parse',feedback:'Choose a feasible method',code:'PLANNING_ERROR',evidenceRefs:[],
      proposal:{objective:'Abandoned proposal'},correction:{invalidField:'execution',retainableStepIds:['retired-maintenance']} as any}],
    availableCapabilities:[{id:'workspace_artifact_write',category:'artifact_build',produces:['artifact_path']}] as any});
  assert.equal(decision.planRevision?.replan,true);assert.equal(body.promptLayout,undefined);
  const tools=Model===ResponsesModel?body.tools:body.tools.map((t:any)=>t.function);
  const schema=tools.find((t:any)=>t.name==='submit_recovery_replan').parameters;
  assert.equal(schema.properties.plan.properties.schema.const,'agentloop.planDraft/v2');
  assert.equal(schema.properties.plan.properties.shape,undefined);
  assert.deepEqual(tools.find((t:any)=>t.name==='submit_recovery_decision').parameters.properties.decision.enum,['ask_user','fail']);
  const wireContext=()=>JSON.stringify(Model===ResponsesModel?[body.instructions, body.input]:body.messages);
  const sent=wireContext();
  assert.equal(sent.split('RECOVERY_WRITE_UNIQUE').length - 1,1);
  assert.match(sent,/availableWithoutSelection/);
  assert.doesNotMatch(sent,/baseOperations|availableTools/);
  assert.ok(!JSON.stringify(body).includes('REVOKED_CONTENT'));
  for(const fact of ['EXACT_REMOTE_REJECTION','currentGoal','deliveryScope','completedWork','openGaps','Route unavailable',
    'uploaded-observations','Earlier observation',selectedRef.resultId,'availableCapabilities','Choose a feasible method']) assert.ok(sent.includes(fact),fact);
  assert.doesNotMatch(sent,/Abandoned intermediate workflow|Abandoned proposal|retired-maintenance|suggestedRepairShape|currentPlan/);
  assert.equal(schema.properties.temporalScopeRevision,undefined,'no adopted temporal scope offers no revision operation');
  const choices=schema.properties.plan.properties.leaves.items.properties.execution.oneOf;
  assert.deepEqual(choices.map((choice:any)=>choice.properties.kind.const),['capabilities','conversation']);
  assert.deepEqual(choices[0].properties.capabilityIds.items.enum,['workspace_artifact_write']);
  assert.ok(!tools.some((t:any)=>t.name==='submit_plan_revision_assessment'));
  const head=Model===ResponsesModel?body.instructions:body.messages[0].content;
  assert.ok(stable.length > 0 && head.startsWith(stable));assert.doesNotMatch(stable,/replan-run|"actionId":"recover"/);
  if(layout==='history-prefix-v1'){
    const tail=Model===ResponsesModel?body.input.at(-1):body.messages.at(-1);
    assert.ok(['system','developer'].includes(tail.role));
  }
  await planner.decide({...f.input,availableCapabilities:[]});
  assert.ok((Model===ResponsesModel?body.instructions:body.messages[0].content).startsWith(stable));
  assert.doesNotMatch(wireContext(), /uploaded-observations|Earlier observation|RECOVERY_WRITE_UNIQUE/);
  const revoked=Model===ResponsesModel?body.tools:body.tools.map((t:any)=>t.function);
  assert.deepEqual(revoked.find((t:any)=>t.name==='submit_recovery_replan').parameters.properties.plan.properties.leaves.items.properties.execution.oneOf
    .map((choice:any)=>choice.properties.kind.const),['conversation'],'the next wire request excludes revoked methods');

});

test('changing only the obsolete graph cannot change remaining work or force its sources onto the new consumer', async () => {
  const f=fixture(), views:string[]=[];
  const model=new ModelRecoveryPlanner({limits:TEST_MODEL_LIMITS,complete:async request=>{
    views.push(request.runtimeContext!.content);
    const plan={...f.draft,leaves:[{...f.draft.leaves[0],inputs:[{kind:'result',id:selectedRef.resultId}]}]};
    return response('submit_recovery_replan',{...f.base,plan});
  }});
  for(const oldSteps of [history.steps,[...history.steps.slice(0,2),{id:'unused',status:'pending',executionBinding:{targetIds:[]}},
    {...history.steps[2],objective:'Attempt an optional presentation',dependencies:['unused'],executionBinding:{targetIds:['answer']}}]]){
    const previous={...f.plan,steps:oldSteps} as any;
    const decision=await model.decide({...f.input,plan:previous,
      availableResults:[{result:selectedRef,producer:{stepId:'useful-source'},summary:'80 and 60'}] as any});
    const revision=buildRecoveryRevision(decision.planRevision!,previous,
      [{ref:selectedRef,producer:{planId:previous.id,stepId:'useful-source'}}] as any);
    assert.deepEqual(revision.steps[0].inputResultRefs,[selectedRef]);
    assert.deepEqual(revision.steps[0].dependencies,['useful-source']);
    assert.equal(revision.steps.length,1);
  }
  assert.equal(views[0],views[1]);
});

test('repeated unproducible receipt is not progress when Runtime allocates fresh work IDs',()=>{
  const feedback=(capability:string)=>({attempt:1,stage:'admission',code:'PLAN_NOT_ADMITTED',feedback:'Receipt unsupported',evidenceRefs:[],
    proposal:{planRevision:instantiateWorkGraph({...proposed,steps:[{...proposed.steps[0],requiredCapabilities:[capability]}]})},
    correction:{invalidField:'leaves[0].receipts',diagnostics:[planDiagnostic('leaves[0].receipts',[],'Select a receipt producer')]}});
  assert.equal(recoveryRejectionProgressKey(feedback('lookup')),recoveryRejectionProgressKey(feedback('lookup')));
  assert.notEqual(recoveryRejectionProgressKey(feedback('lookup')),recoveryRejectionProgressKey(feedback('compute')));
});

test("an exhausted route changes only with new work choices", () => {
  const previous = fixture().plan.steps[0]!;
  const next = { ...previous, id: "random", objective: "different wording", successCriteria: [] };
  assert.equal(sameRecoveryRoute(previous, next), true);
  assert.equal(sameRecoveryRoute(previous, { ...next, executionBinding: { ...next.executionBinding, resolvedToolNames: ["another"] } }), false);
  assert.equal(sameRecoveryRoute(previous, { ...next, dependencies: ["new-dependency"] }), false);
});

test("a failed assessment does not quarantine a route, and an operation block is scoped to the failed gap", () => {
  const action = { ...fixture().input.action, stepId: "work", metadata: { localRepairExhausted: true } };
  const failure = { operationFingerprint: "op", gapId: "gap", stepId: "work" };
  const events = [{ type: "execution.failure_observed", seq: 1, data: failure }];
  const blocked = () => blockedRecoveryOperation({ action, events } as any);
  assert.equal(blocked(), false);
  const reject = (gapId: string) => events.push({ type: "tool.rejected", seq: events.length + 1,
    data: { executionFailure: { ...failure, gapId, decision: "block_repeated_operation" } } as any });
  reject("other");
  assert.equal(blocked(), false);
  reject("gap");
  assert.equal(blocked(), true);
  events.push({ type: "execution.failure_circuit_recovered", seq: 4, data: failure });
  assert.equal(blocked(), false);
});
