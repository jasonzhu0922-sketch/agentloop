import { conversationDecisionArguments } from "./runtime-test-helpers.ts";
import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppDatabase } from '../src/storage/database.ts';
import { SkillService } from '../src/skills/skill-service.ts';
import { AppError } from '../src/shared/errors.ts';
import { RunService } from '../src/runtime/run-service.ts';
import { CanonicalRunStateRepository } from '../src/runtime/canonical-run-state-repository.ts';
import { acceptedCanonicalDelivery } from '../src/runtime/canonical-run-state.ts';
import { TEST_MODEL_LIMITS, approvingTestAssessor } from './runtime-test-helpers.ts';
import { WorkProductContext } from '../src/runtime/work-product-context.ts';
import { groundDeliveryFormats, resolveTaskIntent } from '../src/runtime/conversation-task-intent.ts';
import { requestedArtifactTargets } from '../src/runtime/task-intent.ts';
import { resolveCandidateDeliveries, candidateDeliveryGap } from '../src/runtime/candidate-deliveries.ts';
import { runAgentLoop } from '../src/runtime/agent-loop.ts';
import { createCapabilityGrant } from '../src/runtime/capability-grant.ts';
import { ToolRegistry } from '../src/tools/tool-registry.ts';
import { normalizeDeliveryCandidate } from '../src/runtime/delivery-candidate.ts';
import { reconstructRecoveryTranscript } from '../src/runtime/recovery-transcript.ts';

const targets = [1,2,3].map(i => ({ targetId: `part-${i}`, deliveryTargetId: `part-${i}`, purpose: `Part ${i}`, kind: 'document', format: 'txt' }));
const paths = ['red.txt', 'green.txt', 'blue.txt'];
const goal = 'Create three independent text documents, one for each requested part (Part 1, Part 2, Part 3).';
const calls = (id: string, name: string, args: any) => ({ content: '', finishReason: 'tool_calls' as const, toolCalls: [{id, name, arguments: args}] });

for (const method of ['open','fixed'] as const) for (const assessmentMode of ['auto_approve','advisory'] as const) for (const repair of ['none','missing','unknown','duplicate','text','review_unavailable','extra_context'] as const) test(`RunService closes three independent same-format targets in one round (${method}, ${assessmentMode}, ${repair})`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'candidate-delivery-'));
  let database = new AppDatabase(join(root,'state.sqlite')); let turns = 0, plans = 0, assessments = 0;
  let selectedRefs: string[] = [];
  let initialCandidate: unknown;
  try {
    const options = () => ({ database, workspaceRoot: root, skills: new SkillService(database),
      allowDirectWorkspaceCommands: true, assessmentMode, stepCandidateControl: true, maxSteps: 12,

      ...(method === 'fixed' ? { compiledPlan: () => ({ plan: async () => {
        plans++;
        return { goal, selectedSkillIds: [], steps: [{ id: 'produce', objective: goal, dependencies: [], skillIds: [], targetIds: targets.map(t=>t.targetId),
          requiredCapabilities: ['workspace_artifact_write'], successCriteria: targets.map(t=>({ id: `result-${t.targetId}`, targetId: t.targetId, description: t.purpose, source: 'task' as const, verification: 'model_judged' as const })) }] };
      } }) } : {}),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (request.phase === 'assessment') {
          assessments++;
          if (repair === 'review_unavailable') throw new AppError('MODEL_ERROR','fixture review unavailable',502);
          const view = JSON.parse(request.runtimeContext!.content.split('<assessment_context source="server">\n')[1].split('\n')[0]);
          assert.equal(view.resultContext.result.deliveries.length, 3);
          return calls('review','submit_review',{ findings: [] });
        }
        if (request.runId.startsWith('conversation-turn:')) return calls('resolve', request.tools.find(tool => tool.name === 'submit_first_decision' || tool.name === 'resolve_conversation_turn')!.name, conversationDecisionArguments(request, {
          mode: 'execute', relation: 'new_goal', inputs: [], effectiveGoal: goal, evidenceStrategy: 'none',
          userConstraints:[], memoryAction:'none',memoryIntents:[],requiredCapabilityReferences:[],
          taskIntent: {fileRequests: targets.map(t=>({targetId:t.targetId,purpose:t.purpose, requestQuote: goal,kind:'document',format:null}))},
        }));
        const currentCandidate = request.tools.find(t=>t.name==='submit_step_candidate');
        if (turns === 0) assert.match(request.runtimeContext!.content, /locate_or_produce_file/);
        if (turns === 2) assert.match(request.runtimeContext!.content, /select_registered_versions/);
        assert.ok(currentCandidate, 'the candidate interface must be visible before any output exists');
        if (turns === 0) initialCandidate = currentCandidate;
        else assert.deepEqual(currentCandidate, initialCandidate, 'file creation and registration must leave the schema unchanged');
        assert.equal(new Set(request.tools.map(tool => tool.name)).size, request.tools.length);
        if (++turns === 1) return calls('write','computer_run_command',{command:'node',args:['-e',`for(const p of ${JSON.stringify(paths)})require('node:fs').writeFileSync(p,'Content '+p)`], outputBindings:[]});
        if (turns === 2) return calls('register','register_artifacts',{files:[...paths].reverse().map(path=>({path}))});
        const registration = request.messages.filter(m=>m.role==='tool'&&m.name==='register_artifacts').at(-1);
        assert.ok(registration && registration.role==='tool');
        const raw=JSON.parse(registration.content); const saved = raw.artifacts;
        assert.ok(saved,JSON.stringify(raw));
        selectedRefs = paths.map(path=>saved.find(a=>a.path===path).artifactRef);
        const control = request.tools.find(t=>t.name==='submit_step_candidate');
        assert.ok(control, 'registration with ambiguous targets must still expose the candidate control');
        assert.ok((control.inputSchema as any).properties.deliveries);
        assert.deepEqual((control.inputSchema as any).properties.deliveries.items.properties.targetId.enum, targets.map(t=>t.targetId));
        let deliveries = targets.map((t,i)=>({targetId:t.targetId,artifactRefs:[selectedRefs[i]]}));
        if (turns===3 && repair==='text') return {content:'Three files are ready.',finishReason:'stop',toolCalls:[]};
        if (turns===3 && repair==='missing') deliveries=deliveries.slice(0,2);
        if (turns===4 && repair==='missing') {
          deliveries = deliveries.slice(2); // inherit the two already selected targets
          assert.match(request.runtimeContext!.content, /Select the intended registered artifactRefs/);
          assert.doesNotMatch(request.runtimeContext!.content, /Locate or produce the missing file/);
        }
        if (turns===3 && repair==='unknown') deliveries[1]={...deliveries[1],artifactRefs:['ar_forged']};
        if (turns===3 && repair==='duplicate') deliveries[1]={...deliveries[1],artifactRefs:[selectedRefs[0]]};
        assert.ok(turns <= 4, 'only candidate correction is needed, never another write or registration');
        return calls(`submit-${turns}`,'submit_step_candidate',{output:'Three files are ready.',deliveries,
          ...(turns===3&&repair==='extra_context'?{_agentloopContext:{decision:{}}}:{})});
      } }),
    });
    let runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: method === "fixed" ? RESOLVER_ONLY_TEST_POLICY : testDecisions.workPolicy }, ...options() as any });
    let run = await runs.executeConversation('owner',goal,{allowDangerousTools:true}).catch(async error => {
      const rows = await database.prepare('SELECT id FROM runs ORDER BY created_at DESC LIMIT 1').all() as any[];
      const events = rows[0] ? await runs.events('owner', rows[0].id) : [];
      throw new Error(JSON.stringify(events.filter(e => /failed|rejected|error/.test(e.type))), { cause: error });
    });
    if(repair==='review_unavailable'&&assessmentMode==='advisory'){
      assert.equal(run.status,'completed');assert.ok(!run.assessment);
      await runs.closeRunEvents();await database.close();database=new AppDatabase(join(root,'state.sqlite'));runs=withPlanFixture({ decisions: { ...testDecisions, workPolicy: method === "fixed" ? RESOLVER_ONLY_TEST_POLICY : testDecisions.workPolicy }, ...options() as any });
      run=await runs.get('owner',run.id);
    }
    const events = await runs.events('owner',run.id);
    assert.equal(run.status,'completed', JSON.stringify(events.filter(e=>/failed|rejected/.test(e.type))));
    assert.equal(turns,repair==='none'||repair==='review_unavailable'?3:4); assert.equal(plans,method === 'fixed' ? 1 : 0); assert.equal(assessments,assessmentMode==='advisory'?1:0);
    assert.equal(events.some(e=>e.type==='round.next.started'),false);
    assert.equal(events.filter(e=>e.type==='terminal.delivery_committed').length, 1);
    assert.equal(events.filter(e=>e.type==='tool.completed'&&e.data.toolName==='computer_run_command').length,1);
    assert.equal(events.filter(e=>e.type==='tool.completed'&&e.data.toolName==='register_artifacts').length,1);
    const state = await new CanonicalRunStateRepository(database).get(run.id);
    assert.equal(state.executionProtocol!.candidateDeliveries,'artifact-ref-v1');
    for (const [i,t] of targets.entries()) assert.equal(acceptedCanonicalDelivery(state.targets[t.targetId])!.artifact!.path,paths[i]);
    assert.ok(state.gaps.every(g=>g.status==='resolved'));
    const artifacts = await runs.processArtifacts('owner',run.id);
    assert.equal(artifacts.length,3);
    if (repair === 'review_unavailable' && assessmentMode === 'advisory') {
      assert.deepEqual(artifacts.filter(item => item.role === 'final').map(item => item.path).sort(), [...paths].sort());
      for (const item of artifacts) {
        const file = await runs.readProcessArtifact('owner', run.id, item.id);
        assert.equal(file.content.toString(), 'Content ' + item.path);
      }
    }
    const assessedRevision = await database.prepare("SELECT state_json FROM canonical_run_state_revisions WHERE run_id=? AND reason='step_assessment_approved' ORDER BY revision DESC LIMIT 1").get(run.id) as any;
    assert.ok(Object.values(JSON.parse(assessedRevision.state_json).targets).every((t:any)=>t.status==='accepted'), 'assessment and target closures commit together');
  } finally {await database.close();await rm(root,{recursive:true,force:true});}
});

function productFixture() {
  const products = new WorkProductContext('run',{workspaceId:'workspace',goalId:'goal',goal:'deliver',deliveryTargets:targets,storeSnapshot:async()=>{throw Error('unused');}});
  const event = {type:'tool.completed',data:{toolName:'register_artifacts',toolCallId:'registered',invocationStatus:'completed',operationStatus:'succeeded',
    result:JSON.stringify({schema:'agentloop.artifactRegistration/v1',artifacts:paths.map((path,i)=>({path,bytes:100+i,sha256:String(i+1).repeat(64),artifactRef:`ar_${i}`,registration:{status:'registered'}}))})}};
  products.capture(event);return {products,event};
}

test('missing a distinct file is a candidate gap, unchanged by rewriting the output or reopening the Step', async () => {
  const {event} = productFixture();
  const required = [targets[0], { targetId: 'chart', purpose: 'chart', kind: 'image', format: 'svg' }];
  const events: any[] = [];
  let submissions = 0;
  const run = (initialNoProgressBases?: string[], initialCandidateRejections?: readonly { output: string; feedback: string }[]) => runAgentLoop({
    runId: 'run', input: 'Make a text document and an SVG.', systemPrompt: 'Deliver the requested files.',
    grant: createCapabilityGrant({ actorUserId:'owner', runId:'run', depth:0, allowedToolNames:[], allowedSkillIds:[] }),
    tools: new ToolRegistry([]), maxSteps: 12, deferFailureReport: true,
    model: { limits: TEST_MODEL_LIMITS, complete: async request => {
      if (submissions) assert.match(request.runtimeContext!.content, /Locate or produce the missing file/);
      return calls('submit-' + ++submissions, 'submit_step_candidate', {
        output: 'Reworded summary ' + submissions, deliveries: [{ targetId: 'part-1', artifactRefs: ['ar_0'] }],
      });
    } },
    candidateDeliveryProtocol:'artifact-ref-v1', stepCandidateControl:true,
    initialWorkProductEvents:[event], initialNoProgressBases, initialCandidateRejections,
    deliveryTargets:required.map(t=>({targetId:t.targetId,surface:'workspace_artifact'})),
    workProductContext:{workspaceId:'workspace',goalId:'goal',goal:'deliver',deliveryTargets:required,
      storeSnapshot:async content=>({kind:'content_addressed',path:'state.json',sha256:'0'.repeat(64),bytes:Buffer.byteLength(content),characters:content.length,format:'json'})},
    emit:e=>{events.push(e);}, evaluateCandidate:async candidate => {
      assert.ok(candidate.fileDeliveryGap, 'the Runtime exposes the hard gap at the application-check boundary');
      return { approved: true, feedback: 'App-specific checks passed independently' };
    },
  });
  const stalled = (error: AppError) => error.code === 'STEP_NOT_COMPLETED' && error.details?.decisionBasisUnchanged === true;
  await assert.rejects(run(), stalled);
  assert.equal(submissions, 2);
  assert.equal(events.filter(e=>e.type==='candidate.control_rejected').length, 0);
  const rejection = events.find(e=>e.type==='candidate.rejected').data;
  assert.match(rejection.feedback, /chart/);
  assert.doesNotMatch(rejection.feedback, /part-1/);
  assert.ok(rejection.noProgressBasis);
  await assert.rejects(run([rejection.noProgressBasis], [rejection]), stalled);
  assert.equal(submissions, 3);
});

test('new compatible files and registration change the repair, unrelated actions and duplicate receipts do not', () => {
  const { products, event } = productFixture();
  const required = [{ targetId: 'chart', purpose: 'chart', kind: 'image', format: 'svg' }];
  const gap = () => candidateDeliveryGap(required, normalizeDeliveryCandidate({output:'draft'}), [], products.derive().observations, true)!;
  const absent = gap();
  products.capture({...event,data:{...event.data,toolCallId:'other'}});
  assert.equal(gap().basis, absent.basis);
  const file = {path:'chart.svg',bytes:123,sha256:'d'.repeat(64)};
  products.capture({type:'tool.completed',data:{...event.data,toolName:'computer_write_file',toolCallId:'write',result:JSON.stringify(file)}});
  const produced = gap();
  assert.notEqual(produced.basis, absent.basis);
  assert.match(produced.feedback, /existing files/);
  const result = JSON.stringify({schema:'agentloop.artifactRegistration/v1',artifacts:[{...file,artifactRef:'ar_svg',registration:{status:'registered'}}]});
  products.capture({...event,data:{...event.data,toolCallId:'register',result}});
  const registered = gap();
  assert.notEqual(registered.basis, produced.basis);
  assert.match(registered.feedback, /Select the intended registered/);
  products.capture({...event,data:{...event.data,toolCallId:'again',result}});
  assert.equal(gap().basis, registered.basis);
});

test('candidate association resolves every identity from receipts, refuses unknown targets and incompatible files',()=>{
  const {products}=productFixture();const facts=products.derive().observations;
  const mapping=targets.map((t,i)=>({targetId:t.targetId,artifactRefs:[`ar_${i}`]}));
  const resolved=resolveCandidateDeliveries(facts,targets,mapping);
  assert.deepEqual(resolved.map(b=>b.path),paths);
  const accessIds = { ...facts, observations: facts.observations.map(item => item.artifactRef
    ? { ...item, artifactId: 'access-' + item.artifactRef } : item) };
  assert.throws(() => resolveCandidateDeliveries(accessIds, targets,
    [{ targetId: 'part-1', artifactRefs: ['access-ar_0'] }]), /unknown or unavailable registered artifactRef/);
  assert.deepEqual(resolveCandidateDeliveries(accessIds, targets, mapping).map(binding => binding.path), paths);

  assert.ok(resolved.every(b=>b.registrationToolCallId==='registered'&&b.versionId));
  for(const bad of [[{targetId:'other',artifactRefs:['ar_0']}],[{targetId:'part-1',artifactRefs:['ar_absent']}],
    [{targetId:'part-1',artifactRefs:['ar_0']},{targetId:'part-1',artifactRefs:['ar_1']}],
    [{targetId:'part-1',artifactRefs:['ar_0']},{targetId:'part-2',artifactRefs:['ar_0']}]]) assert.throws(()=>resolveCandidateDeliveries(facts,targets,bad));
  assert.throws(()=>resolveCandidateDeliveries(facts,[{...targets[0],format:'pdf'}],[mapping[0]]),/format/);
  assert.throws(()=>resolveCandidateDeliveries(facts,targets,[{...mapping[0],versionId:'invented'}]),/expected/);
});

test('candidate selection and registration survive interrupted transcript reconstruction without tool replay',()=>{
  const {event}=productFixture();
  const checkpoint={type:'assistant.committed',data:{step:2,content:'Ready',finishReason:'stop',toolCalls:[],candidateDeliveries:[{targetId:'part-1',artifactRefs:['ar_0']}]}};
  const transcript=reconstructRecoveryTranscript({userInput:'deliver',stepId:'produce',events:[
    {seq:1,type:'plan.step.started',data:{stepId:'produce'}},{seq:2,...event},{seq:3,...checkpoint},
  ] as any});
  assert.ok(transcript.workProductEvents!.some(e=>e.data.candidateDeliveries));
  const products=productFixture().products;
  const recovered=transcript.workProductEvents!.find(e=>e.data.candidateDeliveries)!;
  assert.equal(resolveCandidateDeliveries(products.derive().observations,targets,recovered.data.candidateDeliveries)[0].path,paths[0]);
});

test('a file collection accepts the complete handle set and rejects missing members and overlapping instance selections',()=>{
  const {products}=productFixture();const facts=products.derive().observations;
  const group=targets.map((t,i)=>({...t,targetId:`parts.${i+1}`,deliveryTargetId:'parts'}));
  const selection=[{targetId:'parts',artifactRefs:['ar_2','ar_0','ar_1']}];
  assert.equal(resolveCandidateDeliveries(facts,group,selection).length,3);
  assert.throws(()=>resolveCandidateDeliveries(facts,group,[{targetId:'parts',artifactRefs:['ar_0','ar_1']}]),/instance count/);
  assert.throws(()=>resolveCandidateDeliveries(facts,group,[...selection,{targetId:'parts.1',artifactRefs:['ar_0']}]),/repeated/);
  products.capture({type:'tool.completed',data:{toolName:'computer_write_file',toolCallId:'rewrite',isError:false,operationStatus:'succeeded',result:JSON.stringify({path:paths[0],bytes:200,sha256:'f'.repeat(64)})}});
  const snapshot=resolveCandidateDeliveries(products.derive().observations,targets,[{targetId:'part-1',artifactRefs:['ar_0']}])[0];
  assert.equal(snapshot.sha256,'1'.repeat(64),'saved snapshots remain independent of new workspace bytes');
});

test('accepted registered candidates keep their snapshot identity after workspace changes; old observation bindings retain invalidation', async()=>{
  const {createCanonicalRunState,bindCanonicalPlan,reconcileCanonicalDeliveryTargetBindings,recordCanonicalAssessment}=await import('../src/runtime/canonical-run-state.ts');
  const {understandTask}=await import('../src/runtime/task-intent.ts');
  const {products}=productFixture();const facts=products.derive().observations;
  const bindings=resolveCandidateDeliveries(facts,[targets[0]],[{targetId:'part-1',artifactRefs:['ar_0']}]);
  const {buildRuntimeDeliveryCandidate}=await import('../src/runtime/delivery-candidate.ts');
  const registration=productFixture().event.data;
  for(const enabled of [false,true]){
    const state=createCanonicalRunState({runId:'run',userInput:'Deliver first part',
      ...(enabled?{executionProtocol:{planningDraft:'v2',stepCandidateControl:true,candidateDeliveries:'artifact-ref-v1'}}:{}),
      understanding:understandTask({objective:'Deliver first part',resolvedTaskIntent:{schema:'agentloop.conversationTaskIntent/v1',operation:'create_artifact',requiresExecution:true,
        deliverables:[{targetId:'part-1',purpose:'First part',kind:'document',format:'txt',expectedArtifactCount:1,action:'create',surface:'workspace_artifact'}]}})});
    const step:any={id:'produce',targetIds:['part-1'],dependencies:[],executionBinding:{targetIds:['part-1']},status:'running'};
    const planned=bindCanonicalPlan(state,{id:'plan',runId:'run',version:1,steps:[step]} as any);
    const selected=reconcileCanonicalDeliveryTargetBindings(planned,{stepId:'produce',bindings});
    const candidate=buildRuntimeDeliveryCandidate({output:'First part',toolEvidence:[{...registration,isError:false}],artifactBindings:bindings,artifactTargets:[targets[0]],deliveryTargets:[{targetId:'part-1',surface:'workspace_artifact'}],artifactObservations:facts});
    const accepted=recordCanonicalAssessment(selected,{id:'assessment',stepId:'produce',approved:true,criteria:[{criterionId:'deliver',targetId:'part-1',satisfied:true}]} as any,
      {candidateOutput:'First part',deliveryCandidate:candidate,toolCalls:[]});
    assert.ok(acceptedCanonicalDelivery(accepted.targets['part-1']));
    const changed=productFixture().products;
    changed.capture({type:'tool.completed',data:{toolName:'computer_write_file',toolCallId:'rewrite',operationStatus:'succeeded',result:JSON.stringify({path:paths[0],bytes:999,sha256:'f'.repeat(64)})}});
    const after=reconcileCanonicalDeliveryTargetBindings(accepted,{stepId:'another',bindings:[],observations:changed.derive().observations});
    assert.equal(after.targets['part-1'].status,enabled?'accepted':'open');
  }
});

for (const responses of [false,true]) for (const promptLayout of ['stable-prefix-v1','history-prefix-v1'] as const) test(`candidate repair keeps native authority and schema on actual SDK wire (${responses?'Responses':'Chat'}, ${promptLayout})`,async t=>{
  const {OpenAICompatibleModel,ResponsesModel}=await import('../src/runtime/models.ts');
  const {runAgentLoop}=await import('../src/runtime/agent-loop.ts');
  const {ToolRegistry}=await import('../src/tools/tool-registry.ts');
  const {createCapabilityGrant}=await import('../src/runtime/capability-grant.ts');
  const {renderPromptBlocks}=await import('../src/runtime/prompt-sections.ts');
  const sent:any[]=[];const target=targets[0];
  t.mock.method(globalThis,'fetch',async(_url,init)=>{
    sent.push(JSON.parse(String(init.body)));
    const args=JSON.stringify({output:'The first part is delivered.',deliveries:[{targetId:target.targetId,artifactRefs:[sent.length===1?'ar_forged':'ar_0']}]});
    return new Response(JSON.stringify(responses?{id:'resp_'+sent.length,status:'completed',output:[{type:'function_call',id:'fc_'+sent.length,call_id:'call_'+sent.length,name:'submit_step_candidate',arguments:args,status:'completed'}]}
      :{id:'chat_'+sent.length,choices:[{index:0,finish_reason:'tool_calls',message:{role:'assistant',content:null,tool_calls:[{id:'call_'+sent.length,type:'function',function:{name:'submit_step_candidate',arguments:args}}]}}]}),{headers:{'content-type':'application/json'}});
  });
  const Model=responses?ResponsesModel:OpenAICompatibleModel;
  const model=new Model({baseUrl:'https://candidate-wire.example.test/v1',apiKey:'fixture',model:'custom-model',contextWindowTokens:128000,maxOutputTokens:4096,maxAttempts:1});
  const system=renderPromptBlocks([{key:'rules',stability:'stable',content:'FIXED CANDIDATE RULES'}]);
  const result=await runAgentLoop({runId:'run',model,promptLayout,systemPrompt:system.content,systemPromptSections:system.promptSections,
    input:'Deliver first part',runtimeContext:{phase:'execution',...renderPromptBlocks([{key:'runtime.base',content:'CURRENT AUTHORITY'}])},maxSteps:3,stepCandidateControl:true,candidateDeliveryProtocol:'artifact-ref-v1',
    tools:new ToolRegistry([]),grant:createCapabilityGrant({actorUserId:'owner',runId:'run',depth:0,allowedToolNames:[],allowedSkillIds:[]}),
    initialWorkProductEvents:[productFixture().event] as any,initialToolEvidence:[{...productFixture().event.data,isError:false}] as any,deliveryTargets:[{targetId:target.targetId,surface:'workspace_artifact'}],
    workProductContext:{workspaceId:'workspace',goalId:'goal',goal:'Deliver first part',deliveryTargets:[target],storeSnapshot:async()=>({path:'facts.json',sha256:'a'.repeat(64),bytes:10,characters:10}) as any},
    evaluateCandidate:async c=>{assert.equal(c.deliveryCandidate!.deliveryClaims.length,1);return {approved:true,feedback:''};}});
  assert.equal(result.deliveryCandidate!.deliveryClaims[0].targetId,target.targetId);assert.equal(sent.length,2);
  assert.deepEqual(sent[0].tools,sent[1].tools,'candidate repair changes dynamic state, not the tool schema');
  if(responses&&promptLayout==='history-prefix-v1')assert.equal(sent[0].instructions,sent[1].instructions);
  else {
    const prefix=(value:string)=>value.slice(0,value.indexOf('FIXED CANDIDATE RULES')+'FIXED CANDIDATE RULES'.length);
    assert.equal(prefix(responses?sent[0].instructions:sent[0].messages[0].content),prefix(responses?sent[1].instructions:sent[1].messages[0].content));
  }
  if(promptLayout==='history-prefix-v1'){
    const items=responses?sent[1].input:sent[1].messages;
    assert.ok(['system','developer'].includes(items.at(-1).role));
    assert.match(JSON.stringify(items.at(-1)),/unknown or unavailable registered artifactRef/);
  }
});

test('a registered DOCX satisfies an advisory HTML preference but not a user HTML requirement', () => {
  const raw = resolveTaskIntent({fileRequests: [{kind:'document',format:'html',purpose:'报告',expectedArtifactCount:1}]},'execute','报告').intent!;
  const bind = (user: string) => {
    const [target] = requestedArtifactTargets(groundDeliveryFormats(raw,[user],undefined,{fileRequests:[{requestQuote:user}]}).deliverables);
    const deliveryTargets = [{...target,targetId:target.id}];
    const products = new WorkProductContext('run',{workspaceId:'workspace',goalId:'goal',goal:user,deliveryTargets,storeSnapshot:async()=>{throw Error('unused');}});
    products.capture({type:'tool.completed',data:{toolName:'register_artifacts',toolCallId:'registered',invocationStatus:'completed',operationStatus:'succeeded',
      result:JSON.stringify({schema:'agentloop.artifactRegistration/v1',artifacts:[{path:'report.docx',bytes:100,sha256:'1'.repeat(64),artifactRef:'ar_doc',registration:{status:'registered'}}]})}});
    return resolveCandidateDeliveries(products.derive().observations,deliveryTargets,[{targetId:target.id,artifactRefs:['ar_doc']}]);
  };
  assert.equal(bind('生成报告')[0].path,'report.docx');
  assert.throws(()=>bind('生成 HTML 报告'),/format/);
});

test("candidate repair consumes the committed output set and names usable registration handles", () => {
  const { products } = productFixture();
  products.capture({ type: "tool.completed", data: { toolName: "computer_run_command", toolCallId: "generated",
    invocationStatus: "completed", operationStatus: "succeeded", result: JSON.stringify({ exitCode: 0,
      fileChanges: paths.map((path, i) => ({ path, changeType: "created", sha256: String(i + 1).repeat(64), bytes: 100 + i })),
      skillAction: { deliveryOutputs: [{ id: "report", paths }] },
    }),
  } });
  const facts = products.derive().observations;
  const all = resolveCandidateDeliveries(facts, [targets[0]!], [{ targetId: "part-1", artifactRefs: ["ar_0", "ar_1", "ar_2"] }]);
  const gap = (bindings: typeof all, output: string) => candidateDeliveryGap([targets[0]!], {
    ...normalizeDeliveryCandidate({ output }), deliveryClaims: [{ targetId: "part-1", evidenceRefs: [], artifacts: bindings }],
  }, bindings, facts, true);
  const partial = gap(all.slice(0, 1), "draft");
  assert.match(partial!.feedback, /same committed output slot/);
  assert.match(partial!.feedback, /ar_1/);
  assert.match(partial!.feedback, /ar_2/);
  assert.equal(gap(all.slice(0, 1), "rewritten").basis, partial!.basis);
  assert.equal(gap(all, "complete"), undefined);
  const missingReceipt = { ...facts, observations: facts.observations.filter(item => item.path !== paths[2] || item.source.toolCallId !== "generated") };
  const incomplete = candidateDeliveryGap([targets[0]!], {
    ...normalizeDeliveryCandidate({ output: "draft" }), deliveryClaims: [{ targetId: "part-1", evidenceRefs: [], artifacts: all.slice(0,2) }],
  }, all.slice(0,2), missingReceipt, true);
  assert.match(incomplete!.feedback, /blue.txt/);
});
