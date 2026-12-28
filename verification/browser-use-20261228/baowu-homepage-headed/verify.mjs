import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:http';
import { mkdir, writeFile, readFile, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { AppDatabase, LlmProviderRegistry } from '@zhujun/agentloop';
import { LocalModelConfigurationStore, EncryptedLocalRuntimeSecretStore } from '@zhujun/agentloop-local-runtime/host';
import { DesktopAccountManagers } from '../../../apps/agentloop-desktop/src/accounts/account-managers.ts';
import { developmentToolEnvironment } from '../../../apps/agentloop-desktop/src/platform/development-tools.ts';
const directory=dirname(fileURLToPath(import.meta.url));
const sourceRoot='/Users/zhujun/Library/Application Support/AgentLoop Desktop Development';
const modelKey='deepseek4.1';
const accountPaths=(await import('node:fs/promises')).readdir(join(sourceRoot,'accounts'));
const accounts=(await accountPaths).filter(name=>/^cloud_[a-f0-9]{64}$/.test(name));
assert.equal(accounts.length,1,'Expected one explicitly configured Desktop account');
const owner=accounts[0],sourceAccount=join(sourceRoot,'accounts',owner);
const sourceDb=new DatabaseSync(join(sourceAccount,'supervisor.db'),{readOnly:true});
const readonlyConnection={dialect:'sqlite',async exec(){throw Error('source_is_read_only');},prepare(sql){
 const stmt=sourceDb.prepare(sql);return{async get(...params){return stmt.get(...params);},async all(...params){return stmt.all(...params);},async run(){throw Error('source_is_read_only');}};
},async transaction(){throw Error('source_is_read_only');},async close(){sourceDb.close();}};
const source=new AppDatabase({connection:readonlyConnection,schema:'none'});
const store=new LocalModelConfigurationStore(source,new EncryptedLocalRuntimeSecretStore(join(sourceAccount,'private','model-secrets')));
const publicConfiguration=await store.read();
const provider=publicConfiguration.providers.find(provider=>provider.models.some(model=>model.key===modelKey));assert.ok(provider&&provider.displayName.includes('百炼'));
const model=provider.models.find(model=>model.key===modelKey);const resolved=await store.resolve();
const registry=LlmProviderRegistry.fromConfigObject(resolved.registryConfig,resolved.environment);
const models={modelKeys:()=>[modelKey],create(key,onRetry){assert.equal(key,modelKey);return registry.create(key,onRetry);}};
await mkdir(join(directory,'data'),{recursive:true});await mkdir(join(directory,'empty-skills'),{recursive:true});
const origin='https://www.baowugroup.com';
const computerCommandEnvironment=await developmentToolEnvironment({...process.env,RUNTIME_PYTHON:'/Users/zhujun/.pyenv/versions/3.12.8/bin/python3'});
const host=new DesktopAccountManagers({dataDirectory:join(directory,'data'),defaultRuntimeId:'desktop-default',models,identity:{installationId:async()=>`browser-verification-${randomUUID()}`},bundledSkillDirectories:[join(directory,'empty-skills')],connectorModules:[],computerCommandEnvironment,browserUse:{python:fileURLToPath(new URL('../venv/bin/python',import.meta.url)),chrome:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:false},runEventLogSink:()=>{}});
let manager,runtime,runId;
const summary={startedAt:new Date().toISOString(),source:'Desktop account model configuration (read-only) → DesktopAccountManagers → Local Runtime facade',modelKey:`local:${modelKey}`,modelDisplayName:model.displayName,providerDisplayName:provider.displayName,providerModel:model.providerModel,protocol:model.protocol??'configured default',realSupplierModel:true,mockedModel:false,sourceDesktopDataModified:false,fixtureOnly:false,targetUrl:origin,browserMode:'headed dedicated Chrome',success:false};
const safeLog=data=>console.log('verification:'+JSON.stringify(data));
async function writeSummary(){await writeFile(join(directory,'summary.json'),JSON.stringify(summary,null,2)+'\n');}
function project(events){return events.map(event=>{
 const output={seq:event.seq,type:event.type,createdAt:event.createdAt};
 if(event.type.startsWith('tool.'))return{...output,data:{toolName:event.data.toolName,callId:event.data.callId,status:event.data.status,result:event.type==='tool.completed'?event.data.result:undefined,errorCode:event.data.errorCode}};
 if(event.type.startsWith('model.'))return{...output,data:{phase:event.data.phase,modelKey:event.data.modelKey,usage:event.data.usage,requestId:event.data.requestId,durationMs:event.data.durationMs}};
 if(event.type.startsWith('terminal.')||event.type.startsWith('run.')||event.type.startsWith('artifact.'))return{...output,data:Object.fromEntries(Object.entries(event.data??{}).filter(([key])=>['status','runId','errorCode','artifactId','path','sha256','versionId','targetId','reason'].includes(key)))};
 return output;
});}
try{
 await host.ready();manager=await host.forOwner(owner);const browser=host.browser(owner);
 await browser.save({enabled:true,origins:[origin],revision:0});await browser.connect();
 // Apply through the same manager lifecycle the Desktop UI uses.
 await manager.restartRuntime('desktop-default');runtime=manager.runtime('desktop-default');
 const catalog=await runtime.models();assert.ok(catalog.includes(`local:${modelKey}`));
 summary.runtimeId='desktop-default';summary.browser=browser.view();await writeSummary();safeLog({stage:'ready',model:summary.modelDisplayName,runtimeId:'desktop-default'});
 const input=`请使用已授权的浏览器工具打开宝武集团官网 ${origin}，观察确认当前网址、页面标题及首页实际内容，等待首页主要内容和图片完成加载，然后截取首页首屏（viewport）PNG，保存为 baowu-homepage.png 并正式交付可下载文件。最后简要说明实际网址、标题和截图文件。不要以浏览器错误页、验证码或空白加载页冒充官网首页；遇到无法访问应如实报告。不要使用命令、HTTP 客户端或下载源码代替浏览器截图。`;
 const started=await runtime.startRun({ownerUserId:owner},{requestId:`browser-baowu-homepage-${randomUUID()}`,input,modelKey:`local:${modelKey}`});runId=started.id;summary.runId=runId;await writeSummary();safeLog({stage:'run_started',runId});
 let lastSeq=0,terminal;
 const deadline=Date.now()+8*60*1000;
 while(Date.now()<deadline){
  const run=await runtime.getRun({ownerUserId:owner},runId);const events=await runtime.events({ownerUserId:owner},runId,lastSeq);
  for(const event of events){lastSeq=Math.max(lastSeq,event.seq);if(event.type==='tool.completed')safeLog({stage:'tool_completed',toolName:event.data.toolName,seq:event.seq});}
  summary.status=run.status;summary.lastEventSeq=lastSeq;await writeSummary();
  if(run.status!=='running'){terminal=run;break;}
  const waiting=await runtime.currentHumanLoop({ownerUserId:owner},runId);if(waiting){summary.waitingUser=true;safeLog({stage:'waiting_user'});break;}
  await new Promise(resolve=>setTimeout(resolve,1000));
 }
 if(!terminal){const run=await runtime.getRun({ownerUserId:owner},runId);if(run.status==='running')await runtime.cancelRun({ownerUserId:owner},runId);terminal=await runtime.getRun({ownerUserId:owner},runId);summary.cancelledAtDeadlineOrWaiting=true;}
 const events=await runtime.events({ownerUserId:owner},runId);await writeFile(join(directory,'events-projected.json'),JSON.stringify(project(events),null,2)+'\n');
 summary.status=terminal.status;summary.errorCode=terminal.errorCode;summary.output=terminal.output;summary.observations=events.filter(event=>event.type==='tool.completed'&&event.data.toolName==='browser_observe').map(event=>{try{const result=JSON.parse(event.data.result);return{url:result.url,title:result.title,ready:result.ready,textPreview:result.text?.slice(0,1200)}}catch{return{}}});
 summary.toolCalls=events.filter(event=>event.type==='tool.completed').map(event=>({seq:event.seq,toolName:event.data.toolName}));
 summary.modelRequests=events.filter(event=>/model\.(request|invocation)\.(started|created)|model\.request$/.test(event.type)).length;
 summary.modelEventTypes=[...new Set(events.filter(event=>event.type.startsWith('model.')).map(event=>event.type))];
 summary.terminalDeliveryCommitted=events.some(event=>event.type==='terminal.delivery_committed');
 const artifacts=await runtime.artifacts({ownerUserId:owner},runId);summary.artifacts=artifacts;
 await writeSummary();safeLog({stage:'terminal',status:summary.status,toolCalls:summary.toolCalls.map(call=>call.toolName),delivery:summary.terminalDeliveryCommitted,artifactCount:artifacts.length??artifacts.artifacts?.length??null});
 summary.success=terminal.status==='completed'&&artifacts.length>0&&summary.terminalDeliveryCommitted;
 await writeSummary();
} catch(error){summary.error={name:error.name,code:error.code??'verification_error',message:/^browser_[a-z_]+$/.test(error.message)?error.message:'see formal Run evidence'};await writeSummary();safeLog({stage:'error',...summary.error});process.exitCode=1;}
finally{
 try{if(runtime&&runId){const run=await runtime.getRun({ownerUserId:owner},runId);if(run.status==='running')await runtime.cancelRun({ownerUserId:owner},runId);}await host.close();}catch{summary.cleanupPending=true;}
 await source.close();summary.finishedAt=new Date().toISOString();await writeSummary();safeLog({stage:'finished',runId,success:summary.success});
}
