import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {parseEnv} from 'node:util';
import {randomUUID} from 'node:crypto';
import {AppDatabase,AppError,RunService,SkillService,loadMcpToolsFromConfig} from '@zhujun/agentloop';
import {ModelSettings} from '/Users/zhujun/coding/data-agent/src/model-settings.ts';
import {context} from './mcp-context.mts';
const root=new URL('.',import.meta.url).pathname;
const [mode,rep='1']=process.argv.slice(2);if(!['replan','recovery'].includes(mode))throw Error('Invalid mode');
const out=join(root,'private',`${mode}-${rep}`);await mkdir(join(out,'workspace'),{recursive:true,mode:0o700});
const cfg=JSON.parse(await readFile(join(root,'experiment.json'),'utf8'));
const env={...parseEnv(await readFile('/Users/zhujun/coding/data-agent/.env','utf8')),...process.env};
const models=await new ModelSettings('/Users/zhujun/coding/data-agent/config/llm-providers.json',env).load();
const question=mode==='replan'
 ?'只使用高德地图 amap-mcp 作为外部信息来源。分阶段完成：先用 maps_geo 查询上海市黄浦区人民大道200号（city=上海市）的经纬度；取得首个真实结果后，使用系统的工作重规划入口，把剩余工作划成有依赖的步骤：查询北京市东城区东长安街1号（city=北京市），再用 calculate_sum 计算两个纬度之和，最终汇总两个原始经纬度和纬度和。重规划必须复用第一个查询的正式结果，不得重复查询上海。开始时不要预先查询北京，也不要在首次查询前生成独立计划。'
 :'请仅使用高德地图 amap-mcp 的 maps_geo 查询上海市黄浦区人民大道200号的经纬度，city=上海市。得到真实结果后，用 calculate_sum 计算经度与纬度的合计，报告两个原始值及合计。只使用这次取得的结果；若本地推理过程发生中断，恢复后复用已取得的正式结果，不重复查询。';
const owner='goal-replan-validation',requests=[],checkpoints=[];let ctx,loaded,database,runs,runId,faultInjected=false,boundary;
const started=Date.now();
const report={mode,rep,question,modelKey:cfg.modelKey,startedAt:new Date().toISOString(),requests,checkpoints};
try{
 ctx=await context('amap-mcp');loaded=await loadMcpToolsFromConfig({servers:[{...ctx.server,trust:'trusted'}]},{});
 if(loaded.failedServers.length)throw Error('MCP_DISCOVERY_FAILED');
 database=new AppDatabase(join(out,'runtime.sqlite'));
 const sum={name:'calculate_sum',description:'Add two finite numbers. Pure arithmetic; does not acquire external facts.',effect:'pure',replaySafe:true,
  inputSchema:{type:'object',additionalProperties:false,properties:{a:{type:'number'},b:{type:'number'}},required:['a','b']},
  parse:x=>{if(!x||Object.keys(x).some(k=>!['a','b'].includes(k))||!Number.isFinite(x.a)||!Number.isFinite(x.b))throw Error('Invalid summands');return x;},
  execute:async(_ctx,x)=>({a:x.a,b:x.b,sum:x.a+x.b})};
 const wrap=adapter=>new Proxy(adapter,{get(target,key){const fn=Reflect.get(target,key,target);if(typeof fn!=='function')return fn;
  if(!['complete','streamComplete'].includes(String(key)))return fn.bind(target);
  return async(...args)=>{
   if(requests.length>=35)throw Error('EXPERIMENT_MODEL_BUDGET');const req=args[0];
   const row={index:requests.length+1,phase:req.phase,tools:req.tools.map(t=>t.name),startedAt:Date.now(),providerAttempted:false};requests.push(row);
   if(mode==='recovery'&&!faultInjected&&req.phase==='execution'&&runId){
    const actions=await database.prepare('SELECT state,metadata_json FROM runtime_actions WHERE run_id=? AND kind=?').all(runId,'tool_call');
    if(actions.some(a=>a.state==='succeeded'&&JSON.parse(a.metadata_json).toolName==='mcp_amap_mcp_maps_geo')){
     faultInjected=true;row.injectedFailure=true;row.elapsedMs=0;console.log(JSON.stringify({type:'injected-model-failure',request:row.index}));
     if(typeof args[1]==='function')await args[1]({type:'text_delta',text:'Controlled local interruption probe'});
     throw new AppError('MODEL_ERROR','Controlled validation fault: interrupted model stream after committed read',502,{streamFailureStage:'read',streamReceipt:{schema:'agentloop.modelStreamReceipt/v1',sinkEmissionObserved:true,anomalyReasons:['stream_consumption_failed']}});
    }
   }
   console.log(JSON.stringify({type:'request',mode,index:row.index,phase:req.phase,control:req.tools.some(t=>t.name==='request_work_transition')}));
   row.providerAttempted=true;
   try{const response=await Reflect.apply(fn,target,args);Object.assign(row,{elapsedMs:Date.now()-row.startedAt,returnedTools:response.toolCalls?.map(c=>c.name),usage:response.usage});
    await writeFile(join(out,`response-${row.index}.json`),JSON.stringify({content:response.content,toolCalls:response.toolCalls}),{mode:0o600});return response;
   }catch(error){Object.assign(row,{elapsedMs:Date.now()-row.startedAt,errorCode:error.code??error.name});throw error;}
  };
 }});
 runs=new RunService({database,skills:new SkillService(database),workspaceRoot:join(out,'workspace'),
  modelFactory:(retry,key)=>wrap(models.registry.create(key??cfg.modelKey,retry)),modelKeys:models.registry.modelKeys(),defaultModelKey:cfg.modelKey,
  requireExplicitModel:true,planningDraftProtocol:'v2',assessmentMode:'model',promptLayout:cfg.promptLayout,clock:()=>Date.parse(cfg.clock),timeZone:'Asia/Shanghai',maxSteps:20,
  goalExecution:{policy:'goal-execution-v1',executionIsolation:'exclusive-storage-v1',maxRounds:6,maxPlanningCalls:12,maxStepExecutions:12},tools:[...loaded.tools,sum],
  toolExecutionPlugins:[{id:'validation-geocoding',version:'1',evaluate:async input=>{
   if(input.tool.name.startsWith('mcp_')&&input.tool.name!=='mcp_amap_mcp_maps_geo')return{decision:'deny',code:'SOURCE_SCOPE',reason:'Only maps_geo is in this read-only validation scope'};
   if(input.tool.name.startsWith('mcp_')){const current=await ctx.settings.forHost('general-agent',true,true);if(current.stamps['mcp:'+ctx.server.key]!==ctx.config.stamps['mcp:'+ctx.server.key])return{decision:'deny',code:'SOURCE_REVOKED',reason:'Source configuration changed'};}
   return{decision:'allow'};
  }}]});
 const conversationId=randomUUID();await runs.ensureConversation(owner,conversationId,question);
 const run=await runs.startConversation(owner,question,{modelKey:cfg.modelKey,conversationId});runId=run.id;report.runId=runId;
 await writeFile(join(out,'started.json'),JSON.stringify({runId,owner}));
 for(;;){
  const record=await runs.get(owner,runId);if(record.status!=='running')break;
  if(record.assessment){boundary={kind:'assessment_incomplete',status:record.assessment.status};break;}
  const hil=await runs.currentHumanLoop(owner,runId);if(hil){boundary={kind:'human_input',title:hil.title};break;}
  if(!runs.isRunExecuting(runId)){
   const detail=await runs.recoveryForRun(owner,runId);checkpoints.push({state:detail.state?.state,actionKind:detail.action?.kind,actionState:detail.action?.state});
   if(mode==='recovery'&&detail.state?.state==='waiting_recovery'){
    await runs.advanceRecovery(owner,runId);const next=await runs.recoveryForRun(owner,runId);checkpoints.push({state:next.state?.state,decisions:next.decisions.map(d=>({decision:d.decision,rationale:d.rationale}))});
    if(next.state?.state==='ready_to_resume'){await runs.resumeRecovery(owner,runId);continue;}
    boundary={kind:'recovery_boundary',state:next.state?.state};break;
   }
   boundary={kind:'not_executing',recovery:detail.state?.state};break;
  }
  if(Date.now()-started>300000){boundary={kind:'timeout'};await runs.cancel(owner,runId);break;}
  await new Promise(resolve=>setTimeout(resolve,400));
 }
 await runs.whenRunIdle(runId);
}catch(error){report.error={code:error.code??error.name,message:String(error.message).replace(/https?:[^ ]+/g,'[endpoint]').slice(0,500)};}
finally{
 if(runs&&runId){
  const record=await runs.get(owner,runId),events=await runs.events(owner,runId);
  const actions=await database.prepare('SELECT id,run_id,plan_id,step_id,state,result_ref,metadata_json FROM runtime_actions WHERE run_id=?').all(runId);
  const evidence=actions.map(a=>({...a,metadata:JSON.parse(a.metadata_json)}));
  await writeFile(join(out,'answer.txt'),record.output??'',{mode:0o600});
  await writeFile(join(out,'results.json'),JSON.stringify(evidence.filter(a=>a.metadata.runtimeResult).map(a=>({actionId:a.id,state:a.state,tool:a.metadata.toolName,result:a.metadata.runtimeResult})),null,2),{mode:0o600});
  const plan=(await runs.plan(owner,runId)).plan;await writeFile(join(out,'plan.json'),JSON.stringify(plan,null,2),{mode:0o600});
  Object.assign(report,{status:record.status,errorCode:record.errorCode,boundary,faultInjected,elapsedMs:Date.now()-started,
   modelInvocations:requests.length,providerAttempts:requests.filter(r=>r.providerAttempted).length,
   independentPlanCalls:requests.filter(r=>r.tools.includes('submit_outcome_plan')).length,
   sourceActions:evidence.filter(a=>a.metadata.toolName==='mcp_amap_mcp_maps_geo').map(a=>({actionId:a.id,stepId:a.step_id,state:a.state,resultRef:a.result_ref})),
   transitions:events.filter(e=>/^work.transition./.test(e.type)).map(e=>({seq:e.seq,type:e.type,reason:e.data.reason,planVersion:e.data.planVersion})),
   recoveryEvents:events.filter(e=>/^recovery./.test(e.type)).map(e=>({seq:e.seq,type:e.type,decision:e.data.decision,reason:e.data.reason})),
   rejections:events.filter(e=>/rejected|contract_failed|run.failed/.test(e.type)).map(e=>({seq:e.seq,type:e.type,reason:e.data.feedback??e.data.reason,code:e.data.code})),
   planVersion:plan.version,steps:plan.steps.map(s=>({id:s.id,status:s.status,retiredAt:s.retiredAt,dependencies:s.dependencies,role:s.role,inputResultRefs:s.executionBinding.inputResultRefs})),
   eventCounts:Object.fromEntries([...new Set(events.map(e=>e.type))].map(type=>[type,events.filter(e=>e.type===type).length]))});
 }
 await writeFile(join(root,`${mode}-${rep}.json`),JSON.stringify(report,null,2));await runs?.closeRunEvents();await database?.close();await loaded?.close?.();await ctx?.db.close();
 console.log(JSON.stringify({type:'finished',mode,status:report.status,error:report.error,requests:requests.length,boundary}));
}
