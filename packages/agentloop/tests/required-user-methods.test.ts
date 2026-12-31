import { conversationDecisionArguments } from "./runtime-test-helpers.ts";
import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import { conversationDecisionToolName } from "./runtime-test-helpers.ts";
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppDatabase } from '../src/storage/database.ts';
import { RunService } from '../src/runtime/run-service.ts';
import { RuntimeResultRepository } from '../src/runtime/runtime-result-repository.ts';
import { SkillService } from '../src/skills/skill-service.ts';
import { missingRequiredToolInvocations } from '../src/planning/goal-execution.ts';
import { resolveCapabilityRequirements } from '../src/planning/capability-requirements.ts';
import { approvingTestAssessor, TEST_MODEL_LIMITS } from './runtime-test-helpers.ts';

const call = (name:string,args:unknown) => ({content:'',finishReason:'tool_calls' as const,toolCalls:[{id:name+Math.random(),name,arguments:args}]});
for(const method of ['open','fixed'] as const)test(`explicit user methods are Runtime obligations before result assessment (${method})`,async()=>{
  const root=await mkdtemp(join(tmpdir(),'required-method-')),database=new AppDatabase(':memory:');
  const goal='Use lookup_value and then total_numbers to report the value plus one.';
  let reads=0,sums=0,earlyCandidate=false,assessments=0;
  let priorResult:any,priorRunId:string|undefined,priorGoalInput=goal,followupInput='Explain the same result again.';
  try{
    const runs=withPlanFixture({ decisions: { ...testDecisions, workPolicy: method === "fixed" ? RESOLVER_ONLY_TEST_POLICY : testDecisions.workPolicy },database,workspaceRoot:root,skills:new SkillService(database),assessmentMode:'advisory',maxSteps:8,
      ...(method==='fixed'?{compiledPlan:()=>({plan:async()=>({goal,selectedSkillIds:[],steps:[{id:'answer',objective:goal,role:'deliver' as const,
        dependencies:[],skillIds:[],requiredCapabilities:['conversation_delivery'],targetIds:['answer'],successCriteria:[{id:'answer',source:'task' as const,description:goal}]}]})})}:{}),
      tools:[{name:'lookup_value',description:'Read an observed value',effect:'read',replaySafe:true,inputSchema:{type:'object',properties:{}},parse:value=>value,
        execute:async()=>({value:42,reads:++reads})},
        {name:'total_numbers',description:'Add two values',effect:'pure',replaySafe:true,inputSchema:{type:'object',properties:{a:{type:'number'},b:{type:'number'}},required:['a','b']},
          parse:value=>value as {a:number;b:number},execute:async(_context,value)=>{sums++;return {sum:value.a+value.b};}}],
      assessorFactory:()=>({assess:async input=>{
        assessments++;assert.equal(sums,1,'a correct number cannot waive an explicitly selected method');
        assert.ok(input.resultSet);return approvingTestAssessor().assess(input);
      }}),
      modelFactory:()=>({limits:TEST_MODEL_LIMITS,complete:async request=>{
        if(request.runId.startsWith('conversation-turn:')){
          let resultCandidateId:string|undefined;
          if(priorResult){
            const context=JSON.parse(request.runtimeContext!.content.split('\n')[1]);
            const prior=context.priorGoalCandidates.find((item:any)=>item.input===priorGoalInput);
            if(!prior)return call('read_conversation_history',{view:'runs'});
            const selected=context.inputCandidates.find((item:any)=>item.goal===prior.candidateId && item.kind==="run_reply");
            if(!selected)return call('read_conversation_history',{view:'results',goalCandidateId:prior.candidateId});
            const inspected=request.messages.some(message=>message.role==='tool'&&message.name==='read_conversation_history'
              && JSON.parse(message.content).view==='result'&&JSON.parse(message.content).resultCandidateId===selected.id);
            if(!inspected)return call('read_conversation_history',{view:'result',resultCandidateId:selected.id});
            resultCandidateId=selected.id;
          }
          return call(conversationDecisionToolName(request),conversationDecisionArguments(request, {
          mode:'execute',relation:priorResult?'continue_prior':'new_goal',inputs:resultCandidateId?[{id:resultCandidateId}]:[],effectiveGoal:priorResult?followupInput:goal,
          evidenceStrategy:'none',userConstraints:[],memoryAction:'none',memoryIntents:[],
          requiredCapabilityReferences:priorResult?[]:[{kind:'tool',reference:'lookup_value',instructionQuote:'Use lookup_value'},
            {kind:'tool',reference:'total_numbers',instructionQuote:'then total_numbers'}],
          taskIntent:{ fileRequests: [], operation:'analysis' },
        }));
        }
        if (request.tools[0]?.name === 'select_methods') return call('select_methods', { skillIds: ['unavailable'] });
        if (priorResult) {
          assert.ok(!request.tools.some(tool => tool.name === 'lookup_value' || tool.name === 'total_numbers'),
            'consuming a published result does not renew the producer’s operations');
          assert.ok(request.runtimeContext?.boundResults?.entries.some(entry => entry.integrity === 'verified' && entry.complete),
            'the selected published result remains available in full');
        } else {
          assert.ok(request.tools.some(tool=>tool.name==='total_numbers'),'user-selected method remains available under a fixed graph');
        }
        if(!reads)return call('lookup_value',{});
        if(!earlyCandidate){earlyCandidate=true;return {content:'The result is 43.',finishReason:'stop',toolCalls:[]};}
        if(!sums)return call('total_numbers',{a:42,b:1});
        return {content:'The result is 43.',finishReason:'stop',toolCalls:[]};
      }}),
    });
    const run=await runs.executeConversation('owner',goal);
    const events=await runs.events('owner',run.id);
    assert.equal(run.status,'completed',JSON.stringify(events.filter(e=>/failed|rejected/.test(e.type))));
    assert.equal(reads,1);assert.equal(sums,1);assert.equal(assessments,1);
    assert.match(String(events.find(e=>e.type==='candidate.rejected')?.data.noProgressBasis), /^[0-9a-f]{64}$/);
    if(method==='open'){
      let previous=run;
      for(const question of ['Explain the same result again.','Explain that result once more.']){
        if (previous !== run) await new SkillService(database).create('owner', {
          name: 'analysis', description: 'Explain a result', instructions: 'Additional analysis guidance',
        });
        const {plan}=await runs.plan('owner',previous.id);
        priorResult=plan.steps.find(step=>step.status==='completed')!.evidence!.publishedResult!.ref;priorRunId=previous.id;followupInput=question;
        const followup=await runs.executeConversation('owner',question,{conversationId:run.conversationId});
        if (previous !== run) {
          const trace = await runs.events('owner', followup.id);
          assert.equal(trace.filter(e => e.type === 'planning.draft.rejected').length, 2);
          assert.ok(trace.some(e => e.type === 'planning.methods.deferred' && e.data.next === 'prepare_bound_results'));
          assert.ok(!trace.some(e => e.type === 'run.waiting_user'));
        }
        assert.equal(followup.status,'completed',JSON.stringify((await runs.events('owner',followup.id)).filter(e=>/failed|rejected/.test(e.type))));
        assert.equal(reads,1,'verified bound Results carry method receipts through multiple Run generations');assert.equal(sums,1);
        const {plan:consumerPlan}=await runs.plan('owner',followup.id), consumer=consumerPlan.steps.find(step=>step.status==='completed')!;
        const ref=consumer.executionBinding.inputResultRefs![0], repository=new RuntimeResultRepository(database);
        const scope={runId:followup.id,planId:consumerPlan.id,stepId:consumer.id,actorUserId:'owner',conversationId:run.conversationId};
        const bound=await repository.readAuthorized({...scope,resultId:ref.resultId});assert.ok(bound);
        const query={...scope,resultId:ref.resultId,expectedSha256:bound.payload.sha256,toolNames:['lookup_value','total_numbers']};
        const provenance=await repository.readInvocationProvenanceAuthorized(query);
        assert.deepEqual(provenance.map(item=>item.producer.toolName).sort(),['lookup_value','total_numbers']);
        assert.ok(provenance.every(item=>!('payload' in item)),'provenance does not expose input bodies');
        assert.deepEqual(await repository.readInvocationProvenanceAuthorized({...query,expectedSha256:'different'}),[]);
        assert.deepEqual(await repository.readInvocationProvenanceAuthorized({...query,actorUserId:'other-owner'}),[]);
        assert.equal(await repository.readAuthorized({...scope,resultId:provenance[0].ref.resultId}),undefined,
          'lineage proof never authorizes an unbound child body');

        previous=followup;priorGoalInput=question;
      }
      assert.equal(assessments,3);
    }
    await runs.closeRunEvents();
  }finally{await database.close();await rm(root,{recursive:true,force:true});}
});

test('tool requirements resolve native names once and only committed matching receipts prove completion',()=>{
  const resolved=resolveCapabilityRequirements([{kind:'tool_source',reference:'maps'},{kind:'tool',reference:'geo'}],[],[
    {name:'mcp_maps_geo',description:'geo',capabilities:[], source:{id:'maps',toolName:'geo',}},
    {name:'mcp_other_geo',description:'geo',capabilities:[], source:{id:'other',toolName:'geo',}},
  ]);
  assert.deepEqual(resolved.toolNames,['mcp_maps_geo']);
  const action:any={id:'action',kind:'tool_call',state:'succeeded',resultRef:'rr_result',metadata:{toolName:'mcp_maps_geo',toolCallId:'call',
    toolOperationOutcome:{status:'succeeded'},runtimeResult:{schema:'agentloop.runtimeResult/v1',ref:{resultId:'rr_result'},
      producer:{actionId:'action',toolName:'mcp_maps_geo',toolCallId:'call'}}}};
  assert.deepEqual(missingRequiredToolInvocations(resolved.toolNames,[action]),[]);
  for(const actions of [[],[{...action,state:'failed'}],[{...action,resultRef:'rr_other'}],
    [{...action,metadata:{...action.metadata,toolOperationOutcome:{status:'unknown'}}}],
    [{...action,metadata:{...action.metadata,runtimeResult:undefined}}]])
    assert.deepEqual(missingRequiredToolInvocations(resolved.toolNames,actions),['mcp_maps_geo']);
});
