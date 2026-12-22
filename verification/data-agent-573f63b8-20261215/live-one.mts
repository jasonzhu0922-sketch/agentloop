import{readFile,writeFile,mkdir,copyFile,unlink}from'node:fs/promises';import{join,resolve}from'node:path';import{createHash,randomUUID}from'node:crypto';
import{SqliteConnection}from'@zhujun/agentloop';
import{createDataAgent}from'./data-agent-fixture-complete/src/agent.ts';import{SharedPython}from'./data-agent-fixture-complete/src/shared-python.ts';import{ModelSettings}from'./data-agent-fixture-complete/src/model-settings.ts';
const app='/Users/zhujun/coding/data-agent',base=new URL('./',import.meta.url),out=resolve(process.env.TEMPORAL_OUTPUT!);
const config=JSON.parse(await readFile(new URL('./experiment-config.json',base),'utf8'));const hash=(v:any)=>createHash('sha256').update(v).digest('hex');
for(const[n,h]of[['config/llm-providers.json',config.modelsConfigSha256],['data/files/connection-settings.json',config.connectionConfigSha256]])if(hash(await readFile(join(app,n)))!==h)throw Error('EXPERIMENT_CONFIG_DRIFT:'+n);
await mkdir(join(out,'files'),{recursive:true,mode:0o700});await copyFile(join(app,'data/files/connection-settings.json'),join(out,'files/connection-settings.json'));
const scenario=process.env.TEMPORAL_SCENARIO??config.scenario;
const input=process.env.TEMPORAL_INPUT??'今年营收、销售额、合同金额分别是多少?',synthetic=process.env.TEMPORAL_INJECT==='1',resolverOnly=process.env.TEMPORAL_RESOLVER_ONLY==='1';
const models=await new ModelSettings(join(app,'config/llm-providers.json')).load();
const proposals:any[]=[],wire:any[]=[],schemas:any={},pythonDiagnostics:any[]=[];let injected=false;
const catalog=SharedPython.prototype.catalog;
SharedPython.prototype.catalog=async function(...args:any[]){
 const begin=Date.now();
 try{const result=await catalog.apply(this,args);if(result.exitCode!==0){const stderr=result.stderr??'';pythonDiagnostics.push({action:args[1],elapsedMs:Date.now()-begin,exitCode:result.exitCode,stderrCharacters:stderr.length,stderrSha256:hash(stderr),exceptionClass:['ModuleNotFoundError','FileNotFoundError','ImportError','OperationalError','ConnectionError','PermissionError'].find(x=>stderr.includes(x))??'unknown'});}return result;}
 catch(error:any){pythonDiagnostics.push({action:args[1],elapsedMs:Date.now()-begin,code:error.code??'unknown',name:error.name??'Error'});throw error;}
};
const originalFetch=globalThis.fetch;
globalThis.fetch=async(...args:any[])=>{
 const init=args[1],body=typeof init?.body==='string'?JSON.parse(init.body):undefined;
 if(body?.model&&Array.isArray(body.tools)){
  const messages=body.messages??body.input??[],flat=JSON.stringify({instructions:body.instructions,messages});
  const row:any={model:body.model,protocol:body.messages?'chat-completions':'responses',tools:body.tools.map((t:any)=>t.function?.name??t.name),requestCharacters:JSON.stringify(body).length,hasUserInput:flat.includes(input),hasClock:flat.includes(config.clock),hasTimeZone:flat.includes('Asia/Shanghai'),tailRole:messages.at(-1)?.role};
  for(const t of body.tools){const n=t.function?.name??t.name,p=t.function?.parameters??t.parameters;if(n==='resolve_conversation_turn'){const s=p.properties.temporalScope;const h=hash(JSON.stringify(s));schemas[h]=s;row.timeSchema=h;row.timeSchemaCharacters=JSON.stringify(s).length}
   if(n==='submit_conversation_turn_correction'){const h=hash(JSON.stringify(p));schemas[h]=p;row.correctionSchema=h;row.correctionSchemaCharacters=JSON.stringify(p).length}}
  wire.push(row);
 }
 return originalFetch(...args);
};
const records=JSON.parse(await readFile(new URL('./evidence.json',base),'utf8'));
const bad=records.run_events.find((e:any)=>e.seq===12).data.privateResolverDraft;
const factory=(retry:any,key:any)=>{
 const adapter:any=models.registry.create(key??config.modelKey,retry);
 return new Proxy(adapter,{get(target,key,receiver){
  if(key==='complete')return async(request:any,...rest:any[])=>{
   if(synthetic&&!injected&&request.runId.startsWith('conversation-turn:')){injected=true;proposals.push({synthetic:true,kind:'initial',temporalScope:bad.temporalScope,nonTimeHash:hash(JSON.stringify({...bad,temporalScope:undefined}))});return{content:'',finishReason:'tool_calls',toolCalls:[{id:'injected-unexecuted-relative-candidate',name:'resolve_conversation_turn',arguments:bad}]}}
   const response=await target.complete(request,...rest);
   if(request.runId.startsWith('conversation-turn:'))for(const call of response.toolCalls){const value=typeof call.arguments==='string'?JSON.parse(call.arguments):call.arguments;proposals.push({synthetic:false,tool:call.name,temporalScope:value?.temporalScope,edits:value?.edits,nonTimeHash:call.name==='resolve_conversation_turn'?hash(JSON.stringify({...value,temporalScope:undefined})):undefined})}
   return response;
  };
  const value=Reflect.get(target,key,receiver);return typeof value==='function'?value.bind(target):value;
 }});
};
const agent=await createDataAgent({connection:new SqliteConnection(join(out,'runtime.sqlite')),fileDirectory:join(out,'files'),workspaceRoot:join(out,'workspace'),skillRoot:new URL('./data-agent-fixture-complete/skills/data-analysis',base).pathname,python:process.env.DATA_AGENT_PYTHON??'python3',metadataCacheDirectory:false,
 modelFactory:factory,modelKeys:models.registry.modelKeys(),defaultModelKey:config.modelKey,assessmentMode:config.runSettings.assessmentMode,promptLayout:config.runSettings.promptLayout,queryCompilerMode:config.runSettings.queryCompilerMode});
agent.setScenarios([{id:scenario,name:scenario==='group'?'集团经营分析':'演示数据'}]);const user=agent.forUser('temporal-first-choice'),owner=user.ownerForScenario(scenario),begin=Date.now();
try{
 const run=await user.start({requestId:randomUUID(),conversationId:randomUUID(),scenarioId:scenario,input,modelKey:config.modelKey});
 await writeFile(join(out,'started.json'),JSON.stringify({runId:run.id,input,scenario,synthetic,resolverOnly,modelKey:config.modelKey,expectedRequestModel:config.expectedRequestModel,clock:config.clock,sourceConfig:'experiment-config.json',queryMemory:'disabled in both isolated arms',databaseSnapshot:'not transactionally frozen'},null,2));
 let timedOut=false;
 while((await agent.runs.get(owner,run.id)).status==='running'){
  if(await agent.runs.currentHumanLoop(owner,run.id))break;
  if(Date.now()-begin>180000){timedOut=true;await agent.runs.cancel(owner,run.id);break;}
  await new Promise(r=>setTimeout(r,1000));
 }
 await agent.runs.whenRunIdle(run.id);
 const current=await agent.runs.get(owner,run.id),events=await agent.runs.events(owner,run.id),resolved=events.find(e=>e.type==='conversation.turn.resolved'),completed=events.filter(e=>e.type==='model.request.completed');
 const usage:any={inputTokens:0,outputTokens:0,cacheReadInputTokens:0,reported:0};for(const e of completed){const u:any=e.data.usage??{};usage.inputTokens+=u.inputTokens??0;usage.outputTokens+=u.outputTokens??0;if(u.cacheReadInputTokens!==undefined){usage.cacheReadInputTokens+=u.cacheReadInputTokens;usage.reported++}}
 if(!usage.reported)usage.cacheReadInputTokens=null;
 const rejections=events.filter(e=>e.type==='conversation.turn.resolution_rejected').map(e=>({seq:e.seq,feedback:e.data.feedback,diagnostics:e.data.fieldDiagnostics,scope:(e.data.privateResolverDraft as any)?.temporalScope}));
 const metrics={runId:run.id,input,scenario,synthetic,resolverOnly,timedOut,status:current.status,errorCode:current.errorCode,output:current.output,elapsedMs:Date.now()-begin,proposals,wire,pythonDiagnostics,temporalScope:resolved?.data.temporalScope,recurringTime:resolved?.data.recurringTime,pendingTemporalRequirements:resolved?.data.pendingTemporalRequirements,
 firstLegalAndAdopted:!synthetic&&!!resolved&&!rejections.length,correctionAttempts:proposals.filter(p=>p.tool==='submit_conversation_turn_correction').length,rejections,planAdmitted:events.some(e=>e.type==='plan.admitted'),modelRequests:events.filter(e=>e.type==='model.request.started').length,actualProviderHttpAttempts:wire.length,toolCalls:events.filter(e=>e.type==='tool.planned').length,usage,failures:events.filter(e=>/failed|rejected/.test(e.type)).map(e=>({seq:e.seq,type:e.type,code:e.data.code,message:e.data.message,feedback:e.data.feedback})),businessAccepted:false};
 await writeFile(join(out,'metrics.json'),JSON.stringify(metrics,null,2));await writeFile(join(out,'wire-schemas.json'),JSON.stringify(schemas,null,2));
 console.log(JSON.stringify({runId:run.id,status:current.status,resolverOnly,synthetic,firstLegalAndAdopted:metrics.firstLegalAndAdopted,rejections:rejections.length,actualProviderHttpAttempts:wire.length,elapsedMs:metrics.elapsedMs,scope:metrics.temporalScope}));
}finally{await agent.close();globalThis.fetch=originalFetch;try{await unlink(join(out,'files/connection-settings.json'))}catch{}}
