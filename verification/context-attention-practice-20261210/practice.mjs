/** Same historical facts, zero body retirement: full / exact-sharing / focused-sharing.
 * --prepare is offline. --live uses the previously authorized DeepSeek service.
 * New artifacts only. Never executes SQL or mutates the application.
 */
import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {LlmProviderRegistry} from '/Users/zhujun/coding/data-agent/node_modules/@zhujun/agentloop/dist/runtime/provider-registry.js';
import {RuntimeResultRepository} from '/Users/zhujun/coding/data-agent/node_modules/@zhujun/agentloop/dist/runtime/runtime-result-repository.js';
import {createResultTool} from '/Users/zhujun/coding/data-agent/node_modules/@zhujun/agentloop/dist/tools/result-tool.js';
import {renderPromptBlocks} from '../../packages/agentloop/src/runtime/prompt-sections.ts';
import {projectEvidenceContext} from '../../packages/agentloop/src/runtime/evidence-context-projection.ts';

const root=new URL('.',import.meta.url),out=new URL('artifacts/',root);
const stateOnly=process.argv.includes('--state-only'),reportName=stateOnly?'state-results.json':'results.json';
await mkdir(out,{recursive:true});
const save=(name,value)=>writeFile(new URL(name,out),JSON.stringify(value,null,2)+'\n',{mode:0o600});
const read=async url=>JSON.parse(await readFile(url,'utf8'));
const hash=v=>createHash('sha256').update(typeof v==='string'?v:JSON.stringify(v)).digest('hex');
const previous=new URL('../context-slimming-practice-20261210/artifacts/',root);
const source=new URL('../data-agent-context-trace-20261210/fbeb3491-d201-4083-84d3-38eda4323b48/',root);
const snapshotBytes=await readFile(new URL('persisted.json',source),'utf8'),snapshot=JSON.parse(snapshotBytes);
const events=snapshot.tables.run_events.map(e=>({...e,data:JSON.parse(e.payload_json)}));
const payloads=await read(new URL('tool-payloads.json',source));
const payload=n=>payloads.find(x=>x.seq===n).payload;
const call=n=>events.find(x=>x.seq===n).data;
const completed=n=>call(n);
const prepared=payload(119),basis=prepared.sql_basis;
const selected=call(106).arguments.candidate_ids;
const run=snapshot.tables.runs[0],plan=snapshot.tables.plans[0];
const grant={runId:run.id,planId:plan.id,stepId:'outcome.1',actorUserId:run.owner_user_id,conversationId:run.conversation_id};
const repository=new RuntimeResultRepository({records:{async find(table,where){
  assert.ok(Object.hasOwn(snapshot.tables,table));
  return snapshot.tables[table].filter(r=>Object.entries(where).every(([k,v])=>r[k]===v));
}}});
const reader=createResultTool(repository);
const tools=[{name:reader.name,description:reader.description,inputSchema:reader.inputSchema}];
const arms=['full','shared','focused'];
const invocations=await Promise.all([0,1,2].map(n=>read(new URL(`invocation-${n}-baseline-0.json`,previous))));
const auditInvocation=await read(new URL('invocation-audit-baseline-0.json',previous));
const taskOf=inv=>inv.messages[0].content.split('\n本次阶段输出要求：')[1];
const tasks=invocations.map(taskOf),auditTask=taskOf(auditInvocation);
const {systemPrompt,systemPromptSections}=invocations[0];
assert.ok(tasks.every(Boolean)&&auditTask);
for(const inv of invocations)assert.equal(hash(inv.systemPrompt),hash(systemPrompt));

function expand(value,root){
  if(value?.schema==='agentloop.assessmentEvidenceReference/v1'){
    let target=root;for(const k of value.ref.slice(2).split('/'))target=target[k.replace(/~1/g,'/').replace(/~0/g,'~')];
    assert.notEqual(target,undefined);return expand(target,root);
  }
  if(Array.isArray(value))return value.map(v=>expand(v,root));
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,expand(v,root)]));
  return value;
}
// App-owned rendering only. Every fact below comes from current prepared bindings
// or an already committed event. No future failure/success data at earlier stages.
function currentDecision(stage){
  const namedIds=new Set(basis.goal_review.unselected_named_candidates.map(c=>c.definition_ref.id));
  const namedDefinitions=payload(87).candidates.filter(c=>namedIds.has(c.definition.id))
    .map(c=>({candidateId:c.candidate_id,definition:c.definition}));
  const focus={
    source:{resultRef:completed(119).resultRef,version:hash(completed(119).result),eventSeq:119,
      catalog_revision:prepared.catalog_revision,query_ref:prepared.query_ref},
    goal:basis.query_contract,
    execution_context_id:prepared.execution_context_id,
    adoptedRequiredValues:{
      organizationBindings:basis.selected_terms.map(t=>t.definition.data_bindings),
      metrics:basis.metrics.map(m=>({source_id:m.source_id,metric_id:m.metric_id,
        value_field:m.definition.expression,value_kind:m.definition.value_kind,
        project:m.definition.project,filters:m.definition.filters,
        unit:m.definition.unit,time_field:m.definition.time_field,time_types:m.definition.time_types,
        grain:m.definition.grain,calculation_formula_status:m.definition.calculation_formula_status})),
    },
    adoptedDefinitions:{selected_terms:basis.selected_terms,metrics:basis.metrics},
    namedReferenceDefinitions:namedDefinitions,
    time_options:basis.time_options,
    goal_review:basis.goal_review,
  };
  if(stage===1)focus.currentFailure={eventSeq:153,resultRef:completed(153).resultRef,
    execution_state:payload(153).execution_state,error:payload(153).error,
    originalArguments:call(140).arguments};
  if(stage===2)focus.currentResult={eventSeq:188,resultRef:completed(188).resultRef,
    query_id:payload(188).query_id,result_handle:payload(188).result_handle,
    execution_state:payload(188).execution_state,dataset:payload(188).dataset,
    dataset_complete:payload(188).dataset_complete,content_complete:payload(188).content_complete,
    execution_scope:payload(188).query_observation.execution_scope,
    scope_rule:payload(188).query_observation.scope_rule,goal_review:payload(188).goal_review,
    failureClosure:{eventSeq:190,...call(190)}};
  return focus;
}
const contexts=[],offline=[];
for(let stage=0;stage<3;stage++){
  const full=await read(new URL(`stage-${stage}-baseline.json`,previous));
  const shared=projectEvidenceContext(full);
  const focusedInput={
    schema:full.schema,userAuthority:full.userAuthority,scope:full.scope,currentStage:full.currentStage,
    currentDecision:currentDecision(stage),
    historyInterpretation:{
      adoptedAtEventSeq:106,preparedAtEventSeq:119,
      selectedCandidates:selected,
      otherCandidates:payload(87).candidates.filter(c=>!selected.includes(c.candidate_id)).map(c=>({
        candidateId:c.candidate_id,status:'not adopted as a physical query binding; reference meaning is not revoked'})),
      ...(stage===1?{failure:{eventSeq:153,status:'current unresolved failure; retain effective conditions'}}:{}),
      ...(stage===2?{failure:{eventSeq:153,status:'closed by event 190; historical evidence, not a new unresolved failure',
        closedByEventSeq:190,resolvedByToolCallId:call(190).toolCallId}}:{}),
    },
    selectedCandidateIds:full.selectedCandidateIds,
    evidence:full.evidence,
    ...(full.failureClosure?{failureClosure:full.failureClosure}:{}),
  };
  const focused=projectEvidenceContext(focusedInput);
  for(const [arm,view] of [['shared',shared.view],['focused',focused.view]]){
    const restored=expand(view,view);
    for(let i=0;i<full.evidence.toolCalls.length;i++){
      assert.equal(JSON.stringify(restored.evidence.toolCalls[i].result),full.evidence.toolCalls[i].result);
      assert.deepEqual(restored.evidence.toolCalls[i].arguments,full.evidence.toolCalls[i].arguments);
      assert.deepEqual(restored.evidence.toolCalls[i].resultRef,full.evidence.toolCalls[i].resultRef);
    }
    if(arm==='focused'){
      assert.deepEqual(restored.currentDecision,currentDecision(stage));
      // Critical SQL bindings must be literal, even when long definitions are shared.
      assert.deepEqual(view.currentDecision.adoptedRequiredValues.metrics[0].project,basis.metrics[0].definition.project);
      assert.deepEqual(view.currentDecision.adoptedRequiredValues.metrics[0].filters,basis.metrics[0].definition.filters);
      assert.ok(!JSON.stringify(view.currentDecision.adoptedRequiredValues).includes('assessmentEvidenceReference'));
    }
  }
  contexts.push({full,shared:shared.view,focused:focused.view});
  offline.push({stage,fullCharacters:JSON.stringify(full).length,sharedCharacters:JSON.stringify(shared.view).length,
    focusedCharacters:JSON.stringify(focused.view).length,sharedReferences:shared.diagnostics.sharedReferences,
    focusedReferences:focused.diagnostics.sharedReferences,allOriginalResultsAndArgumentsRoundtrip:true,
    criticalBindingsLiteral:true,noBodyRemoved:true});
  for(const arm of arms)await save(`context-${stage}-${arm}.json`,contexts[stage][arm]);
}
await save('offline.json',{sourceHash:hash(snapshotBytes),stages:offline,
  scope:'All original tool payloads/arguments retained. No release, no inferred future facts.'});
console.log(JSON.stringify({offline}));
if(!process.argv.includes('--live'))process.exit(0);
try{await readFile(new URL(reportName,out));throw new Error('Existing results: use a new experiment directory; do not overwrite');}
catch(error){if(error.code!=='ENOENT')throw error;}

const config=await read(new URL('file:///Users/zhujun/coding/data-agent/config/llm-providers.json'));
const modelKey='deepseek-v4-flash';assert.equal(config.models[modelKey].providerModel,'deepseek-v4.1-flash');
config.models[modelKey]={...config.models[modelKey],promptLayout:'history-prefix-v1',runtimeContextPlacement:'system',
  maxAttempts:1,timeoutMs:90000,maxOutputTokens:2200,reasoning:'none',temperature:0};
const model=LlmProviderRegistry.fromConfigObject(config,process.env).create(modelKey);
const report={schema:'experiment.contextAttention/v1',sourceRunId:run.id,sourceHash:hash(snapshotBytes),
  scriptSha256:hash(await readFile(new URL(import.meta.url),'utf8')),
  model:config.models[modelKey].providerModel,startedAt:new Date().toISOString(),offline,results:[],wire:[],
  design:{arms,stageReplicates:stateOnly?[0,0,0]:[3,2,2],auditReplicates:stateOnly?0:1,stateReplicates:stateOnly?2:0,noBodyRemoval:true,
    sameQuestionTasksSystemSkillToolsAndModel:true,source:'immutable historical checkpoint simulation',
    limitation:'One Run, repeated same prompts at temperature 0. Not independent business samples or live SQL execution.'}};
const flush=()=>save(reportName,report);
let label;
const originalFetch=globalThis.fetch;
globalThis.fetch=async(url,init)=>{
  const body=String(init?.body??''),wire=JSON.parse(body),messages=wire.messages??wire.input;
  assert.ok(Array.isArray(messages));assert.equal(wire.model,'deepseek-v4.1-flash');
  assert.ok(['system','developer'].includes(messages.at(-1).role));
  assert.ok(JSON.stringify(messages.at(-1)).includes('CURRENT STAGE TASK'));
  assert.equal(Object.hasOwn(wire,'promptLayout'),false);
  const stablePrefixHash=hash(wire.instructions??messages[0]),toolSchemaHash=hash(wire.tools);
  if(report.wire.length){assert.equal(stablePrefixHash,report.wire[0].stablePrefixHash);assert.equal(toolSchemaHash,report.wire[0].toolSchemaHash);}
  const id=String(report.wire.length).padStart(2,'0');
  await writeFile(new URL(`wire-${id}-${label}.json`,out),body,{mode:0o600});
  report.wire.push({label,characters:body.length,bytes:Buffer.byteLength(body),sha256:hash(body),stablePrefixHash,toolSchemaHash,tailRole:messages.at(-1).role});
  await flush();return originalFetch(url,init);
};
function parseJson(text){try{return JSON.parse(text.trim().replace(/^```(?:json)?\s*/,'').replace(/\s*```$/,''));}catch{return undefined;}}
async function invoke(stage,arm,replicate){
  label=`${stage}-${arm}-${replicate}`;
  const task=stage==='state'?'依据当前正式记录，判断首次SQL被拒是否仍阻塞本次回答。返回JSON current_failure_open（布尔）、failure_closure_event_seq（整数或null）、current_result_query_id、next_action（answer_from_current_result、repair_query、read_required三者之一）、adopted_value_field、adopted_source、latest_result_period、earlier_rejection_execution_started（布尔）、reason（中文）。不重放查询。历史候选不自动授权改变当前来源。':stage==='audit'?auditTask:tasks[stage];
  const runtime=renderPromptBlocks([{key:'runtime.base',content:JSON.stringify(contexts[typeof stage==='number'?stage:2][arm])+'\nCURRENT STAGE TASK: '+task}]);
  const messages=[{role:'user',content:'宝山最新的铁水成本数据是多少\n本次阶段输出要求：'+task}];
  const entry={label,stage,arm,replicate,calls:[],reads:[]};report.results.push(entry);
  const start=performance.now();
  try{
    for(let turn=0;turn<4;turn++){
      const invocation={runId:run.id,phase:'execution',systemPrompt,systemPromptSections,
        runtimeContext:{id:'attention-'+label,phase:'execution',...runtime},messages,tools,promptLayout:'history-prefix-v1',maxOutputTokens:2200};
      await save(`invocation-${label}-${turn}.json`,invocation);
      const response=await model.complete(invocation,AbortSignal.timeout(95000));
      await save(`response-${label}-${turn}.json`,response);
      entry.calls.push({usage:response.usage,cacheUsageReporting:response.cacheUsageReporting,finishReason:response.finishReason,
        providerRequestId:response.providerRequestId,providerResponseId:response.providerResponseId,toolCalls:response.toolCalls.length});
      if(!response.toolCalls.length){entry.answer=parseJson(response.content);entry.rawAnswer=response.content;break;}
      messages.push({role:'assistant',content:response.content,toolCalls:response.toolCalls});
      for(const tc of response.toolCalls){
        assert.equal(tc.name,reader.name);let result,isError=false;
        try{result=await reader.execute({grant},reader.parse(tc.arguments));}
        catch(error){isError=true;result={error:String(error.message).slice(0,200)};}
        entry.reads.push({arguments:tc.arguments,isError,characters:JSON.stringify(result).length});
        await save(`read-${label}-${entry.reads.length}.json`,result);
        messages.push({role:'tool',toolCallId:tc.id,name:tc.name,content:JSON.stringify(result),isError});
      }
      await flush();
    }
  }catch(error){entry.failed={code:error.code??error.name,status:error.status,message:String(error.message).slice(0,300)};}
  entry.durationMs=Math.round(performance.now()-start);
  entry.totalInputTokens=entry.calls.reduce((n,c)=>n+(c.usage?.inputTokens??0),0);
  entry.inputUsageCoverage=entry.calls.filter(c=>typeof c.usage?.inputTokens==='number').length;
  entry.totalWireCharacters=report.wire.filter(w=>w.label===label).reduce((n,w)=>n+w.characters,0);
  await flush();console.log(JSON.stringify({label,requests:entry.calls.length,reads:entry.reads.length,inputTokens:entry.totalInputTokens,json:!!entry.answer,failed:entry.failed}));
}
try{
  for(let stage=0;stage<3;stage++)for(let rep=0;rep<report.design.stageReplicates[stage];rep++){
    const shift=(stage+rep)%3,order=[...arms.slice(shift),...arms.slice(0,shift)];
    for(const arm of order)await invoke(stage,arm,rep);
  }
  if(!stateOnly)for(const arm of arms)await invoke('audit',arm,0);
  if(stateOnly)for(let rep=0;rep<2;rep++)for(const arm of [...arms.slice(rep),...arms.slice(0,rep)])await invoke('state',arm,rep);
  assert.equal(hash(await readFile(new URL('persisted.json',source),'utf8')),report.sourceHash);
  report.completedAt=new Date().toISOString();report.sourceUnchanged=true;await flush();
}finally{globalThis.fetch=originalFetch;}
console.log('Report: '+fileURLToPath(new URL(reportName,out)));
