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
    const runs=new RunService({database,workspaceRoot:root,skills:new SkillService(database),assessmentMode:'model',maxSteps:8,
      ...(method==='fixed'?{plannerFactory:()=>({plan:async()=>({goal,selectedSkillIds:[],steps:[{id:'answer',objective:goal,role:'deliver' as const,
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
            const workset=context.conversationWorkingSet;
            const prior=context.priorGoalCandidates.find((item:any)=>item.input===priorGoalInput);
            if(!prior)return call('read_conversation_history',{view:'runs'});
            const selected=workset.reusableResultCandidates.find((item:any)=>item.goalCandidateId===prior.candidateId);
            if(!selected)return call('read_conversation_history',{view:'results',goalCandidateId:prior.candidateId});
            const inspected=request.messages.some(message=>message.role==='tool'&&message.name==='read_conversation_history'
              && JSON.parse(message.content).view==='result'&&JSON.parse(message.content).resultCandidateId===selected.inputMode.resultCandidateId);
            if(!inspected)return call('read_conversation_history',{view:'result',resultCandidateId:selected.inputMode.resultCandidateId});
            resultCandidateId=selected.inputMode.resultCandidateId;
          }
          return call('resolve_conversation_turn',{
          mode:'execute',relation:priorResult?'continue_prior':'new_goal',inputMode:resultCandidateId?{resultCandidateId}:'none',effectiveGoal:priorResult?followupInput:goal,
          evidenceStrategy:'none',sourceBinding:{mode:'none',visibleDirectoryIds:[]},
          userConstraints:['Use lookup_value and total_numbers'],memoryAction:'none',memoryIntents:[],
          requiredCapabilityReferences:priorResult?[]:[{kind:'tool',reference:'lookup_value'},{kind:'tool',reference:'total_numbers'}],
          taskIntent:{ deliverables: [], operation:'analysis' },
        });
        }
        assert.ok(request.tools.some(tool=>tool.name==='total_numbers'),'user-selected method remains available under a fixed graph');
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
    assert.ok(events.some(e=>e.type==='candidate.rejected'));
    if(method==='open'){
      let previous=run;
      for(const question of ['Explain the same result again.','Explain that result once more.']){
        const {plan}=await runs.plan('owner',previous.id);
        priorResult=plan.steps.find(step=>step.status==='completed')!.evidence!.publishedResult!.ref;priorRunId=previous.id;followupInput=question;
        const followup=await runs.executeConversation('owner',question,{conversationId:run.conversationId});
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
