// Read-only Redis inventory and bounded, sequential Run aggregation.
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
const require=createRequire('/Users/zhujun/coding/data-agent/package.json');
const {createClient}=require('redis');
const appKey=process.argv[4]??'data-agent';
const baseRoot=new URL('.',import.meta.url);
const root=appKey==='data-agent'?baseRoot:new URL(`${appKey}/`,baseRoot);
await mkdir(root,{recursive:true});
const files=resolve('/Users/zhujun/coding/data-agent',process.env.DATA_AGENT_FILE_DIR??'data/files');
const profiles={
 'data-agent':{url:process.env.DATA_AGENT_REDIS_URL??'redis://127.0.0.1:6379',prefix:(process.env.DATA_AGENT_REDIS_STATE_PREFIX??`data-agent:{state-${createHash('sha256').update(files).digest('hex').slice(0,16)}}`)+':native-v2'},
 'multi-general':{url:'redis://127.0.0.1:6379/0',prefix:'agentloop-runtime-state:native-v2'},
 'multi-report-03':{url:'redis://127.0.0.1:6379/0',prefix:'agentloop-runtime-state:report-03:native-v2'},
 'multi-report-04':{url:'redis://127.0.0.1:6379/0',prefix:'agentloop-runtime-state:report-04:native-v2'},
 'report-agent':{url:'redis://127.0.0.1:6379/1',prefix:'report-agent:{runtime-8820}:native-v2'},
};
if(!profiles[appKey])throw new Error('Unknown app profile');
const ns=profiles[appKey].prefix;
const client=createClient({url:profiles[appKey].url,socket:{connectTimeout:3000,reconnectStrategy:false}});
client.on('error',()=>{});await client.connect();
async function indexed(table,column,value){
  const keys=await client.sMembers(`${ns}:i:${table}:${column}:${Buffer.from(JSON.stringify(value)).toString('base64url')}:members`);
  const rows=[];
  for(let i=0;i<keys.length;i+=32){
    const raws=await Promise.all(keys.slice(i,i+32).map(k=>client.hGet(k,'data')));
    for(const raw of raws)if(raw&&raw!=='null')rows.push(JSON.parse(raw));
  }
  return rows;
}
const mode=process.argv[2]??'inventory';
if(mode==='inventory'){
  const runs=(await indexed('runs','all',true)).sort((a,b)=>b.created_at-a.created_at);
  const inventory=runs.map(r=>({id:r.id,status:r.status,createdAt:r.created_at,finishedAt:r.finished_at,
    modelKey:r.model_key,owner:r.owner_user_id,conversationId:r.conversation_id,
    input:r.input,outputCharacters:r.output?.length??0,errorCode:r.error_code}));
  await writeFile(new URL('runs-index.json',root),JSON.stringify({appKey,prefix:ns,exportedAt:new Date().toISOString(),runs:inventory},null,2),{mode:0o600});
  const statuses={},days={};
  for(const r of inventory){statuses[r.status]=(statuses[r.status]??0)+1;if(r.status==='completed'){
    const day=new Date(r.createdAt+8*3600_000).toISOString().slice(0,10);days[day]=(days[day]??0)+1;
  }}
  console.log(JSON.stringify({appKey,total:inventory.length,statuses,completedByShanghaiDate:days}));
}else if(mode==='collect'){
  const inventory=JSON.parse(await readFile(new URL('runs-index.json',root),'utf8'));
  const limit=Number(process.argv[3]??120);
  const selected=inventory.runs.filter(r=>r.status==='completed').slice(0,limit);
  await mkdir(new URL('runs/',root),{recursive:true});
  const counts={selected:selected.length,alreadySaved:0,collected:0};
  for(const run of selected){
    const target=new URL(`runs/${run.id}.json`,root);
    if(process.argv[5]!=='--refresh')try{await readFile(target);counts.alreadySaved++;continue;}catch{}
    const rows=(await indexed('run_events','run_id',run.id)).sort((a,b)=>a.seq-b.seq);
    const summary=aggregate(run,rows);
    await writeFile(target,JSON.stringify(summary,null,2),{mode:0o600});counts.collected++;
    if(counts.collected%10===0)console.log(JSON.stringify({progress:counts.collected,total:selected.length,runId:run.id,events:rows.length}));
  }
  await writeFile(new URL('cohort.json',root),JSON.stringify({appKey,prefix:ns,exportedAt:new Date().toISOString(),selection:'latest completed Runs by created_at, no quality or cost filtering',runIds:selected.map(r=>r.id)},null,2),{mode:0o600});
  console.log(JSON.stringify(counts));
}else if(mode==='export'){
  const input=process.argv[3];
  const runs=await indexed('runs','all',true);
  const matches=runs.filter(r=>r.id.startsWith(input));
  if(matches.length!==1)throw new Error(`Run prefix matched ${matches.length}`);
  const run=matches[0],tables={runs:[run]};
  for(const name of ['run_events','runtime_actions','plans','canonical_run_states','canonical_run_state_revisions','recovery_decisions','run_outcomes','registered_artifacts'])tables[name]=await indexed(name,'run_id',run.id);
  for(const name of ['plan_steps','skill_compliance_assessments','plan_revision_assessments','plan_step_retirements','recovery_result_handoffs']){
    tables[name]=[];
    for(const plan of tables.plans)tables[name].push(...await indexed(name,'plan_id',plan.id));
  }
  tables.run_events.sort((a,b)=>a.seq-b.seq);
  await mkdir(new URL('raw/',root),{recursive:true});
  await writeFile(new URL(`raw/${run.id}.json`,root),JSON.stringify({appKey,runId:run.id,exportedAt:new Date().toISOString(),tables},null,2),{mode:0o600});
  console.log(JSON.stringify({appKey,runId:run.id,tables:Object.fromEntries(Object.entries(tables).map(([k,v])=>[k,v.length]))}));
}else throw new Error('Unknown mode');
await client.close();

function parse(value){try{return typeof value==='string'?JSON.parse(value):value;}catch{return undefined;}}
function sizes(value){return Object.fromEntries(Object.entries(value??{}).map(([k,v])=>[k,JSON.stringify(v).length]));}
function aggregate(run,rows){
  const result={run,eventCount:rows.length,eventTypes:{},requests:[],tools:[],assemblies:[],projections:[],assessments:[],boundInputs:[],plans:[],features:{},successValues:[]};
  let activeRequest,activeStep,activePlan;
  const signatures=new Map();
  for(const row of rows){
    const d=parse(row.payload_json)??{};const type=row.type;
    result.eventTypes[type]=(result.eventTypes[type]??0)+1;
    if(type==='plan.admitted')result.plans.push({seq:row.seq,version:d.version,steps:d.steps?.map(s=>({id:s.id,role:s.role,dependencies:s.dependencies,objective:s.objective,skillIds:s.skillIds}))});
    if(type==='plan.step.started'){activeStep=d.stepId;activePlan=d.planId;}
    if(type==='model.request.started'){
      const c=d.contextComposition??{};
      activeRequest={seq:row.seq,phase:d.phase,purpose:d.purpose,step:d.step,stepId:activeStep,planId:activePlan,
        contextRevision:d.contextRevision,contextEpoch:d.contextEpoch,request:d.request,
        characters:c.componentCharacters,estimatedTokens:c.totalEstimatedTokens,
        diagnostics:c.decisionContextDiagnostics,skill:c.skillInstructionDiagnostics,
        runtimeDiagnostics:c.runtimeContextDiagnostics,toolCalls:[]};
      result.requests.push(activeRequest);
    }
    if(type==='model.request.completed'&&activeRequest){
      activeRequest.completedSeq=row.seq;activeRequest.usage=d.usage;activeRequest.durationMs=d.durationMs;
      activeRequest.cacheUsageReporting=d.cacheUsageReporting;
      activeRequest.presentation=d.promptDiagnostics?.attempts?.map(a=>({contextPresentation:a.contextPresentation,
        contextTransport:a.contextTransport,historyContinuity:a.historyContinuity,changedComponents:a.changedComponents,
        componentSizes:Object.fromEntries(Object.entries(a.components??{}).map(([k,v])=>[k,{bytes:v.bytes,unchanged:v.unchanged}]))}));
    }
    const committedCalls=type==='assistant.tool_call.committed'?[d]:type==='assistant.committed'?(d.toolCalls??[]).map(c=>({...c,toolCallId:c.id})):[];
    for(const d of committedCalls){
      const a=d.arguments??{},decision=a._agentloopContext?.decision;
      const call={seq:row.seq,name:d.name,id:d.toolCallId,decision:decision?{target:decision.target,disposition:decision.disposition,
        evidence:decision.evidence,remaining:decision.remaining,purpose:decision.purpose}:undefined,
        sql:a.sql,params:a.params,resultHandle:a.result_handle??a.input_result_handle,
        contextId:a.execution_context_id,baseContextId:a.base_execution_context_id,
        candidateIds:a.candidate_ids,sourceIds:a.source_ids,pointer:a.pointer??a.select?.queries?.map(q=>q.pointer),
        resultId:a.resultId,view:a.view,offset:a.offset,limit:a.limit,refresh:a.refresh};
      if(activeRequest&&!activeRequest.toolCalls.some(c=>c.id===call.id))activeRequest.toolCalls.push(call);
    }
    if(type==='tool.completed'||type==='tool.failed'){
      const body=parse(d.result);const p=body?.raw?.structuredContent??body;
      const obs=d.runtimeObservation,receipt=d.toolReceipt;
      let repeated=false;
      if(obs?.integrity==='verified'&&obs.signature){repeated=signatures.has(obs.signature);signatures.set(obs.signature,row.seq);}
      const t={seq:row.seq,name:d.toolName,toolCallId:d.toolCallId,requestSeq:activeRequest?.seq,stepId:activeStep,
        operationStatus:d.operationStatus,isError:d.isError===true,type,characters:typeof d.result==='string'?d.result.length:0,
        resultRef:d.resultRef,observationIntegrity:obs?.integrity,signature:obs?.signature,repeated,
        sourceCompleteness:receipt?.output?.content?.completeness,scope:receipt?.output?.content?.scope,
        continuation:receipt?.output?.continuation?{state:receipt.output.continuation.state,actions:receipt.output.continuation.actions?.map(a=>a.name)}:undefined,
        payloadKeys:p&&typeof p==='object'?Object.keys(p):undefined,payloadSizes:p&&typeof p==='object'?sizes(p):undefined,
        payloadHash:p?createHash('sha256').update(stable(p)).digest('hex'):undefined,
        errorCode:p?.error?.code,diagnosticCode:p?.error?.diagnostic?.code,executionState:p?.execution_state,
        rowCount:p?.row_count??p?.dataset?.row_count,inlineRows:p?.dataset?.rows?.length??p?.preview?.returned,
        datasetComplete:p?.dataset_complete,contentComplete:p?.content_complete,
        datasetCharacters:p?.dataset?JSON.stringify(p.dataset).length:undefined,
        resultHandle:p?.result_handle,previewTotal:p?.preview?.total,nextOffset:p?.preview?.next_offset,
        partialWindow:p?.preview&&Number.isInteger(p.preview.returned)&&Number.isInteger(p.preview.total)?p.preview.returned<p.preview.total:undefined,
        selectedDefinitionCopies:[]};
      if(p?.candidates){t.candidateCount=p.candidates.length;t.candidates=p.candidates.map(c=>({id:c.candidate_id,label:c.label,kind:c.kind,
        definitionHash:c.definition?createHash('sha256').update(stable(c.definition)).digest('hex'):undefined,
        definitionCharacters:c.definition?JSON.stringify(c.definition).length:0}));}
      if(p?.sql_basis){
        const b=p.sql_basis;t.basisSizes=sizes(b);t.selectedDefinitions=[...(b.selected_terms??[]),...(b.metrics??[])].flatMap(x=>x.definition?[{
          id:x.definition.id,label:x.definition.term??x.definition.label,hash:createHash('sha256').update(stable(x.definition)).digest('hex'),characters:JSON.stringify(x.definition).length}]:[]);
        t.goalUnselectedCount=b.goal_review?.unselected_named_candidates?.length;
      }
      result.tools.push(t);
      if(t.name?.endsWith('execute_sql')&&t.operationStatus==='succeeded')result.successValues.push({seq:row.seq,rowCount:t.rowCount,
        datasetCharacters:t.datasetCharacters,datasetComplete:t.datasetComplete});
    }
    if(type==='context.assembled')result.assemblies.push({seq:row.seq,...d});
    if(type==='context.tool_outputs_projected')result.projections.push({seq:row.seq,reason:d.reason,
      tools:d.toolResults?.map(t=>({toolCallId:t.toolCallId,name:t.toolName,originalCharacters:t.originalCharacters,
        projectedCharacters:t.structuredEvidence?.length,reason:t.reason}))});
    if(type==='candidate.approved'||type==='skill.compliance.assessed')result.assessments.push({seq:row.seq,type,
      approvalPolicy:d.approvalPolicy,assessmentMethod:d.assessmentMethod,skillQaPerformed:d.skillQaPerformed,approved:d.approved});
    if(type==='runtime.bound_results.prepared')result.boundInputs.push({seq:row.seq,origin:d.origin,scope:d.scope,
      entries:d.entries?.map(e=>({resultId:e.result?.resultId,characters:e.characters,complete:e.complete,truncated:e.truncated,windows:e.windows}))});
  }
  result.features={recovery:!!result.eventTypes['run.repairing'],synthesis:!!result.eventTypes['runtime.observation_synthesis_requested'],
    failure:result.tools.some(t=>t.isError||t.type==='tool.failed'||t.operationStatus==='failed'),
    repeatedObservation:result.tools.some(t=>t.repeated),readResult:result.tools.some(t=>t.name==='read_result'),
    fileRead:result.tools.some(t=>/computer_read|inspect_table/.test(t.name??'')),
    nativeSkill:result.requests.some(q=>q.toolCalls.some(c=>(c.name??'').startsWith('skill_'))),
    export:result.tools.some(t=>/export_result|register_artifacts/.test(t.name??'')),
    partial:result.tools.some(t=>t.sourceCompleteness==='partial'),
    partialWindow:result.tools.some(t=>t.partialWindow),
    multipleSql:result.tools.filter(t=>/execute_sql|execute_query_spec/.test(t.name??'')&&t.operationStatus==='succeeded').length>1,
    crossStep:new Set(result.requests.filter(r=>r.phase==='execution').map(r=>r.stepId).filter(Boolean)).size>1};
  const priorDefinitions=new Map();
  for(const t of result.tools){
    for(const c of t.candidates??[])if(c.definitionHash)priorDefinitions.set(c.definitionHash,{toolSeq:t.seq,candidateId:c.id});
    for(const s of t.selectedDefinitions??[])if(priorDefinitions.has(s.hash))t.selectedDefinitionCopies.push({...priorDefinitions.get(s.hash),selectedId:s.id,characters:s.characters});
  }
  return result;
}
function stable(value){if(Array.isArray(value))return '['+value.map(stable).join(',')+']';if(value&&typeof value==='object')return '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+stable(value[k])).join(',')+'}';return JSON.stringify(value);}
