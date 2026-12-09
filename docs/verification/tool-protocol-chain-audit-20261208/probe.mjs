// Offline audit only. Uses an in-memory ledger and injected models/tools;
// never connects to business databases, MCP servers or model providers.
import { AppDatabase } from '../../../packages/agentloop/src/storage/database.ts';
import { RuntimeActionRepository } from '../../../packages/agentloop/src/runtime/runtime-action-repository.ts';
import { RuntimeResultRepository } from '../../../packages/agentloop/src/runtime/runtime-result-repository.ts';
import { createRuntimeResult } from '../../../packages/agentloop/src/runtime/runtime-result.ts';
import { classifyToolOperationOutcome, toolOperationFailureCode } from '../../../packages/agentloop/src/runtime/tool-operation-outcome.ts';
import { reconstructRecoveryTranscript } from '../../../packages/agentloop/src/runtime/recovery-transcript.ts';
import { committedDecisionRecords } from '../../../packages/agentloop/src/runtime/committed-decision-records.ts';
import { runAgentLoop } from '../../../packages/agentloop/src/runtime/agent-loop.ts';
import { createCapabilityGrant } from '../../../packages/agentloop/src/runtime/capability-grant.ts';
import { ToolRegistry } from '../../../packages/agentloop/src/tools/tool-registry.ts';

const result = {};
const legacyEvents = [
  {seq:1,type:'plan.step.started',data:{stepId:'step'}},
  {seq:2,type:'assistant.committed',data:{content:'',toolCalls:[{id:'call',name:'query',arguments:{}}]}},
  {seq:3,type:'tool.completed',data:{toolCallId:'call',toolName:'query',result:'{"rows":[0]}'}}
];
const restored = reconstructRecoveryTranscript({userInput:'read',stepId:'step',events:legacyEvents});
result.legacyStatus = {
  live:classifyToolOperationOutcome({rows:[0]}).status,
  recoveredReceipt:restored.toolEvidence[0]?.toolReceipt?.operation.status,
  recoveredEvidence:restored.toolEvidence[0]?.operationStatus ?? '(absent)',
  currentEvidence:committedDecisionRecords(legacyEvents).observations[0]?.executionOutcome?.operationStatus
};

const db = new AppDatabase(':memory:');
try {
  await db.prepare("INSERT INTO runs(id,owner_user_id,parent_run_id,depth,allow_dangerous_tools,status,input,created_at) VALUES('audit','owner',NULL,0,0,'running','audit',?)").run(Date.now());
  await db.prepare("INSERT INTO plans(id,run_id,version,goal,selected_skill_ids_json,input_bindings_json,status,created_at,updated_at) VALUES('plan','audit',1,'audit','[]','[]','running',?,?)").run(Date.now(),Date.now());
  const actions = new RuntimeActionRepository(db);
  const results = new RuntimeResultRepository(db);
  const execute = async (id, value) => {
    let actionId, ref;
    await actions.execute({runId:'audit',planId:'plan',stepId:'step',kind:'tool_call',replayPolicy:'unsafe',deadlineMs:5000,
      metadata:{toolCallId:id,toolName:'query'},resultFailureCode:toolOperationFailureCode,
      onDispatched:action=>{actionId=action.id;},
      prepareResult:async(value,action)=>{
        const saved=createRuntimeResult({kind:'tool',producer:{runId:'audit',planId:'plan',stepId:'step',actionId:action.id,toolCallId:id,toolName:'query'},
          value,publication:{status:'committed'}});
        ref=saved.ref; return saved;
      }},async()=>value);
    const row = await db.prepare('SELECT state,effect_state FROM runtime_actions WHERE id=?').get(actionId);
    return {operation:classifyToolOperationOutcome(value),actionState:row.state,effectState:row.effect_state,resultRef:ref};
  };
  result.unknownAction=await execute('unknown',{toolOutput:{schema:'agentloop.toolOutput/v1',operation:{status:'unknown'}}});
  result.invalidDeclaration=await execute('invalid',{exported:true,toolOutput:{schema:'agentloop.toolOutput/v99'}});

  let turn=0, executed=0, failedOnce=false;
  const events=[];
  const grant=createCapabilityGrant({actorUserId:'owner',runId:'audit',planId:'plan',stepId:'step',depth:0,allowedToolNames:['query'],allowedSkillIds:[]});
  const registry=new ToolRegistry([{name:'query',description:'neutral audit tool',inputSchema:{type:'object'},executionMode:'exclusive',replaySafe:false,
    parse:x=>x,execute:async()=>({performed:++executed})}]);
  const tracker={executeToolCall:async(input,operation)=>{
    let resultRef;
    const value=await actions.execute({runId:'audit',planId:'plan',stepId:'step',kind:'tool_call',replayPolicy:'unsafe',deadlineMs:5000,
      metadata:{toolCallId:input.toolCallId,toolName:input.toolName},resultFailureCode:toolOperationFailureCode,
      prepareResult:async(value,action)=>{
        const saved=createRuntimeResult({kind:'tool',producer:{runId:'audit',planId:'plan',stepId:'step',actionId:action.id,toolCallId:input.toolCallId,toolName:input.toolName},
          value,publication:{status:'committed'}});resultRef=saved.ref;return saved;
      }},operation);
    return {value,resultRef};
  }};
  try {
    await runAgentLoop({runId:'audit',systemPrompt:'audit',input:'audit',grant,tools:registry,maxSteps:3,actionTracker:tracker,
      emit:event=>{
        if(event.type==='tool.completed'&&!failedOnce){failedOnce=true;throw new Error('AUDIT_INJECTED_HISTORY_COMMIT_FAILURE');}
        events.push(event);
      },model:{limits:{contextWindowTokens:1000000,maxOutputTokens:4096},complete:async()=>++turn===1
        ?{content:'',finishReason:'tool_calls',toolCalls:[{id:'commit-gap',name:'query',arguments:{}}]}
        :{content:'audit finished',finishReason:'stop',toolCalls:[]}}});
    result.commitGap={loopReturned:true};
  } catch(e){result.commitGap={loopReturned:false,error:e.code??e.message};}
  const stored=(await results.listPlanResults({runId:'audit',planId:'plan',actorUserId:'owner'})).filter(x=>x.producer.toolCallId==='commit-gap');
  result.commitGap={...result.commitGap,modelTurns:turn,toolExecutions:executed,savedResults:stored.length,
    toolEvents:events.filter(e=>['tool.result_committed','tool.completed','tool.failed'].includes(e.type)).map(e=>({type:e.type,
      operationStatus:e.data.operationStatus,invocationStatus:e.data.invocationStatus,resultRef:e.data.resultRef??null}))};
} finally {await db.close();}

let duplicateTurn=0, duplicateEffects=0;
const duplicateEvents=[];
try {
  await runAgentLoop({runId:'duplicate',systemPrompt:'audit',input:'audit',maxSteps:3,
    grant:createCapabilityGrant({actorUserId:'owner',runId:'duplicate',depth:0,allowedToolNames:['query'],allowedSkillIds:[]}),
    tools:new ToolRegistry([{name:'query',description:'audit',inputSchema:{type:'object'},executionMode:'exclusive',replaySafe:false,
      parse:x=>x,execute:async()=>({performed:++duplicateEffects})}]),
    emit:event=>{duplicateEvents.push(event);},model:{limits:{contextWindowTokens:1000000,maxOutputTokens:4096},complete:async()=>++duplicateTurn===1
      ?{content:'',finishReason:'tool_calls',toolCalls:[{id:'same-id',name:'query',arguments:{n:1}},{id:'same-id',name:'query',arguments:{n:2}}]}
      :{content:'audit finished',finishReason:'stop',toolCalls:[]}}});
  result.duplicateCalls={returned:true};
} catch(e){result.duplicateCalls={returned:false,error:e.code??e.message};}
result.duplicateCalls={...result.duplicateCalls,toolExecutions:duplicateEffects,modelTurns:duplicateTurn,
  completedEvents:duplicateEvents.filter(e=>e.type==='tool.completed').length};
process.stdout.write(JSON.stringify(result,null,2)+'\n');
