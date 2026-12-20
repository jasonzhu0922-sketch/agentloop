import assert from 'node:assert/strict';
import test from 'node:test';
import { runAgentLoop } from '../src/runtime/agent-loop.ts';
import { ToolRegistry } from '../src/tools/tool-registry.ts';
import { AppError } from '../src/shared/errors.ts';
import { planDiagnostic } from '../src/planning/plan-diagnostics.ts';
import { toolCallWithoutDecisionContext, decisionContextArgumentUpdates } from '../src/runtime/decision-context-transport.ts';
import { TEST_MODEL_LIMITS } from './runtime-test-helpers.ts';

test('a non-temporal local argument failure exposes exact correction fields to the next model decision, without private details', async () => {
  let turns=0,executions=0;
  const result=await runAgentLoop({runId:'local-diagnostic',systemPrompt:'Calculate using the supplied values.',input:'Divide 42 by 2.',
    grant:{actorUserId:'owner',runId:'local-diagnostic',depth:0,allowedToolNames:new Set(['calculate']),allowedSkillIds:new Set(),
      visibleDirectories:[],uploadedSources:[],skillExecutionRoots:[]},
    tools:new ToolRegistry([{name:'calculate',description:'Divide two values',effect:'read',replaySafe:true,
      inputSchema:{type:'object',properties:{numerator:{type:'number'},denominator:{type:'number'}}},
      parse:value=>{const v=value as any;if(!v.denominator)throw new AppError('BAD_REQUEST','Correct the diagnosed field',422,
        {planDiagnostics:[planDiagnostic('denominator',v.denominator,'a non-zero denominator')],privateCredential:'DO_NOT_SERIALIZE'});return v;},
      execute:async(_ctx,v:any)=>{executions++;return {value:v.numerator/v.denominator};}}]),
    model:{limits:TEST_MODEL_LIMITS,complete:async request=>{turns++;
      if(turns===2){const errors=JSON.stringify(request);
        assert.match(errors, /planDiagnostics/);assert.match(errors, /\/denominator/);assert.match(errors,/non-zero denominator/);
        assert.doesNotMatch(errors,/DO_NOT_SERIALIZE|privateCredential/);}
      return turns<=2?{content:'',finishReason:'tool_calls',toolCalls:[{id:'calculate-'+turns,name:'calculate',arguments:{numerator:42,denominator:turns===1?0:2}}]}
        :{content:'21',finishReason:'stop',toolCalls:[]};}},maxSteps:4});
  assert.equal(executions,1);assert.equal(result.output,'21');
});

test('typed control transport discards redundant metadata without adopting its decisions or changing host collisions',()=>{
 const call={id:'control',name:'resolve_temporal_scope',arguments:{scope:{expression:'period'},evidenceRefs:['formal-result'],_agentloopContext:{updates:[{kind:'grant'}]}}};
 assert.deepEqual(toolCallWithoutDecisionContext(call,new Set()).arguments,{scope:{expression:'period'},evidenceRefs:['formal-result']});
 assert.deepEqual(decisionContextArgumentUpdates([call],[]),[]);
 const host={...call,name:'host_tool'};assert.equal(toolCallWithoutDecisionContext(host,new Set()),host);
});
