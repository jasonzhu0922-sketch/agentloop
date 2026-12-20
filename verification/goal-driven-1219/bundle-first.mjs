// Integration probe. Run from apps/agentloop-multi-runtime with the isolated build loader.
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {parseEnv} from 'node:util';
import {randomUUID,createHash} from 'node:crypto';
import {AppDatabase, runtimePersistence, LlmProviderRegistry, inspectSkillPackage} from '@zhujun/agentloop';
import {once} from 'node:events';
import {homedir} from 'node:os';
import {RouterIntegrations, loadHostIntegrationTools} from '../../apps/agentloop-multi-runtime/src/runtime-host/service/router-integrations.ts';
import {createAgentRuntime} from '../../apps/agentloop-multi-runtime/src/platform/runtime-factory.ts';
import report from '../../apps/agentloop-multi-runtime/agents/report-agent/module.mjs';
const root=join(import.meta.dirname,process.argv[2]);
await mkdir(root,{mode:0o700});
const env=parseEnv(await readFile('.env','utf8'));
const key='deepseek-v4-flash',agentId='report-agent';
const registry=LlmProviderRegistry.fromConfigObject(JSON.parse(await readFile('config/llm-providers.json','utf8')),env);
const {createMcpHttpServer}=await import(join(homedir(),'coding/shared-mcp/baowu-main-data-mcp/src/server.mjs'));
const token=randomUUID();
const directory=createMcpHttpServer({token,source:{lookup:async period=>{
 const rows=Array.from({length:189},(_,i)=>({COMPANY_CODE:'DEMO'+String(i).padStart(3,'0'),COMPANY_CODE_CN:i?'模拟企业'+i:'模拟华东公司',COMPANY_ACCOUNT:'CNY',SHARE_CENTER_BRANCH_CN:i?'其他':'华东'}));
 return {rows,rowCount:rows.length,period,requestId:'synthetic-'+period,connector:'report-eplat-connector',operation:'YFZK_RPT02',dataMode:'live'};
}}});
directory.listen(0,'127.0.0.1');await once(directory,'listening');
const example=JSON.parse(await readFile('config/mcp-servers.example.json','utf8')).servers.find(s=>s.key==='baowu-main-data-mcp');
const mcpServers=[{key:example.key,operationCapabilities:example.operationCapabilities,transport:'http',url:'http://127.0.0.1:'+directory.address().port+'/mcp',trust:'trusted',auth:{kind:'custom_headers',headers:{Authorization:'Bearer '+token}}}];
const client=new RouterIntegrations({routerUrl:'http://fixture.invalid',runtimeId:'fixture',token:'fixture',fetchImpl:async()=>Response.json({schema:'agentloop.hostIntegrations/v1',revision:1,mcpServers,stamps:{['mcp:'+example.key]:'a'.repeat(64)}})});
const loaded=await loadHostIntegrationTools({client,mcpConfigPath:'',webOptions:{},webDisabled:true,warn:console.warn});
const domain=await report.prepare({moduleConfig:{python:resolve('data/report-runtime-python/bin/python')}});
const bindings=await Promise.all(domain.skillSelection.map(async({name})=>({
 skillId:'discovered:'+name,mode:'named-actions',packageHash:(await inspectSkillPackage(resolve('agents/report-agent/skills',name))).packageHash
})));
console.log({operations:loaded.tools.map(t=>t.source?.toolName),skills:bindings.map(b=>b.skillId)});
const db=new AppDatabase(join(root,'host.sqlite')),state=runtimePersistence(db);
const binding={agentId,runtimeId:'report-validation',releaseId:'probe',storageDomainId:'probe',protocolVersion:2};
const runtime=await createAgentRuntime({runtimeId:binding.runtimeId,state,catalogue:db,namespace:'probe',module:report,
 workspaceRoot:join(root,'workspace'),archiveRoot:join(root,'archive'),moduleConfig:{python:resolve('data/report-runtime-python/bin/python')},
 skillOptions:{skillDirectories:[],packageStoreRoot:join(root,'store')},platformTools:loaded.tools,
 runOptions:{skillInvocationBindings:bindings,modelFactory:retry=>registry.create(key,retry),modelKeys:[key],assessmentMode:'model',stepCandidateControl:true,promptLayout:'history-prefix-v1',maxSteps:24},
 maxConcurrentRuns:1,attachmentToken:randomUUID(),resourceImporter:()=>({importForRun:async()=>[]}),
 deployment:{...binding,endpoint:'http://localhost',serviceTokenEnv:'PROBE',modelKeys:[key],capabilities:[]},
 release:{schema:'agentloop.agentRelease/v1',agentId,releaseId:binding.releaseId,module:{specifier:'report',sha256:'1'.repeat(64)},kernel:'candidate',skills:'local',python:'local',executionConfig:'probe',modelKeys:[key]},
 moduleAccess:async()=>({skillNames:domain.skillSelection.map(s=>s.name)}),authorize:async e=>{if(e.binding.agentId!==agentId||e.subject.userId!=='verification') throw Error('fixture only')}});
await runtime.history.worker?.close();
const conversationId=randomUUID(), subject={tenantId:'isolated',userId:'verification'};
const original=globalThis.fetch;
let wire=[];
globalThis.fetch=async(url,init)=>{
 if(typeof init?.body==='string'&&new URL(url).hostname==='dashscope.aliyuncs.com'){
  const b=JSON.parse(init.body), tools=b.tools?.map(t=>t.function??t)??[];
  wire.push({model:b.model,tools:tools.map(t=>t.name),intent:tools.find(t=>t.name==='resolve_conversation_turn')?.parameters.properties.taskIntent});
 }
 const response=await original(url,init)
 if(!response.ok && new URL(url).hostname==='dashscope.aliyuncs.com'){
  const err=(await response.clone().json().catch(()=>({})))?.error;
  console.log('provider',response.status,err?.code,err?.message?.slice(0,220))
 }
 return response
};
async function turn(name,input){
 wire=[];const start=Date.now();
 const {remoteRunId:id}=await runtime.host.dispatch({schema:'agentloop.runtimeDispatch/v2',binding,subject,
 assignmentId:randomUUID(),dispatchKey:randomUUID(),conversationId,input,allowDangerousTools:true,requestedModelKey:key,resourceRefs:[]});
 console.log(name,id);
 const owner=(await state.records.find('runs',{id}))[0].owner_user_id;
 const timer=setTimeout(()=>runtime.runs.cancel(owner,id),300000);
 await runtime.runs.whenRunIdle(id);clearTimeout(timer);
 const run=await runtime.runs.get(owner,id), events=await runtime.runs.events(owner,id);
 const usages=events.filter(e=>e.type==='model.request.completed').map(e=>e.data.usage);
 const ms=Date.now()-start;
 const downloads=[];
 if(name==='export' && run.status==='completed'){
  for(const descriptor of await runtime.runs.processArtifacts(owner,id)){
   if(!descriptor.path.endsWith('.xlsx')) continue;
   const {content}=await runtime.runs.readProcessArtifact(owner,id,descriptor.id);
   const sha256=createHash('sha256').update(content).digest('hex');
   if(sha256!==descriptor.sha256)throw Error("Returned workbook has a different digest");
   await writeFile(join(root,sha256+'.xlsx'),content);
   downloads.push({sha256,bytes:content.length});
  }
 }
 const result={name,id,ms,downloads,status:run.status,requests:usages.length,wire:wire.length,
  tokens:Object.fromEntries(['inputTokens','outputTokens','cacheReadInputTokens'].map(k=>[k,usages.length && usages.every(u=>u?.[k]!=null)?usages.reduce((n,u)=>n+u[k],0):null])),
  operations:events.filter(e=>e.type==='tool.planned').map(e=>e.data.toolName),
  rejections:events.filter(e=>/failed|rejected|waiting_user/.test(e.type)).map(e=>[e.type,e.data.code]),
  assessments:events.filter(e=>e.type==='assessment.turn.completed').length,delivered:events.filter(e=>e.type==='terminal.delivery_committed').length};
 console.log(result);
 await writeFile(join(root,name+'.json'),JSON.stringify({result,wire},null,2));
 return run.status;
}
try{
 await turn('lookup','请查询模拟华东公司在 2026 年 9 月的账套名称。');
 await turn('export','请先查询所有的企业账套清单，将正式查询结果物化到 accounts.json，然后用该相对路径调用导出流程的输入准备动作，使用该结果导出一个 Excel。');
}finally{await runtime.close();await db.close();await loaded.mcp.close?.();directory.closeAllConnections();directory.close()}
