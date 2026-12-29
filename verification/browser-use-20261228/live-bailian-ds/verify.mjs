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
const nonce='OK-'+randomUUID().slice(0,8).toUpperCase(),expectedInput='DS-BROWSER-VERIFY';
const fixture={submitted:false,value:null,requests:[]};
const server=createServer(async(req,res)=>{
 const path=new URL(req.url,'http://127.0.0.1').pathname;fixture.requests.push({method:req.method,path});
 res.setHeader('Cache-Control','no-store');
 if(path==='/confirm'&&req.method==='POST'){
  let body='';for await(const chunk of req)body+=chunk;const data=JSON.parse(body);fixture.value=data.value;fixture.submitted=data.value===expectedInput;
  res.setHeader('Content-Type','application/json');res.end(JSON.stringify({status:fixture.submitted?'已确认':'输入不匹配',code:fixture.submitted?nonce:'INVALID'}));return;
 }
 if(path==='/fixture'){
  res.setHeader('Content-Type','text/html; charset=utf-8');res.end(`<!doctype html><html lang="zh"><meta charset="UTF-8"><title>AgentLoop 浏览器通用验收</title><style>body{font:24px sans-serif;max-width:760px;margin:64px auto;background:#f4f7fb;color:#173253}main{background:white;padding:40px;border-radius:20px}input,button{font:22px sans-serif;padding:12px;margin:12px 0}output{display:block;margin-top:24px;min-height:100px;background:#e9f7ef;padding:20px}label{display:block}</style><main><h1>浏览器通用能力验收</h1><p>仅为本地测试网页，无真实业务数据。</p><label for="value">测试值</label><input id="value" aria-label="测试值" autocomplete="off"><button id="confirm" onclick="confirmValue()">确认测试值</button><output id="result">尚未确认</output><script>async function confirmValue(){let r=await fetch('/confirm',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({value:document.getElementById('value').value})});let v=await r.json();document.getElementById('result').textContent=v.status+'；回执码：'+v.code}</script></main></html>`);return;
 }
 res.statusCode=404;res.end('Not found');
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const origin=`http://127.0.0.1:${server.address().port}`;
const computerCommandEnvironment=await developmentToolEnvironment({...process.env,RUNTIME_PYTHON:'/Users/zhujun/.pyenv/versions/3.12.8/bin/python3'});
const host=new DesktopAccountManagers({dataDirectory:join(directory,'data'),defaultRuntimeId:'desktop-default',models,identity:{installationId:async()=>`browser-verification-${randomUUID()}`},bundledSkillDirectories:[join(directory,'empty-skills')],connectorModules:[],computerCommandEnvironment,browserUse:{python:fileURLToPath(new URL('../venv/bin/python',import.meta.url)),chrome:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true},runEventLogSink:()=>{}});
let manager,runtime,runId;
const summary={startedAt:new Date().toISOString(),source:'Desktop account model configuration (read-only) → DesktopAccountManagers → Local Runtime facade',modelKey:`local:${modelKey}`,modelDisplayName:model.displayName,providerDisplayName:provider.displayName,providerModel:model.providerModel,protocol:model.protocol??'configured default',realSupplierModel:true,mockedModel:false,sourceDesktopDataModified:false,fixtureOnly:true,success:false};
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
 const input=`请仅使用已授权的浏览器工具完成本地网页验收：打开 ${origin}/fixture，在“测试值”输入框中填写 ${expectedInput}，点击“确认测试值”，重新观察并读取页面实际显示的回执码，然后截取该网页的 viewport PNG，保存为 browser-verification.png 并作为文件交付。最终回复给出实际回执码及截图下载文件。不要使用命令、HTTP 客户端或文件读取代替网页交互。`;
 const started=await runtime.startRun({ownerUserId:owner},{requestId:`browser-bailian-ds-${randomUUID()}`,input,modelKey:`local:${modelKey}`});runId=started.id;summary.runId=runId;await writeSummary();safeLog({stage:'run_started',runId});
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
 summary.status=terminal.status;summary.errorCode=terminal.errorCode;summary.output=terminal.output;summary.fixture={submitted:fixture.submitted,value:fixture.value,requestCount:fixture.requests.length};
 summary.toolCalls=events.filter(event=>event.type==='tool.completed').map(event=>({seq:event.seq,toolName:event.data.toolName}));
 summary.modelRequests=events.filter(event=>/model\.(request|invocation)\.(started|created)|model\.request$/.test(event.type)).length;
 summary.modelEventTypes=[...new Set(events.filter(event=>event.type.startsWith('model.')).map(event=>event.type))];
 summary.terminalDeliveryCommitted=events.some(event=>event.type==='terminal.delivery_committed');
 const artifacts=await runtime.artifacts({ownerUserId:owner},runId);summary.artifacts=artifacts;
 await writeSummary();safeLog({stage:'terminal',status:summary.status,toolCalls:summary.toolCalls.map(call=>call.toolName),fixtureSubmitted:fixture.submitted,delivery:summary.terminalDeliveryCommitted,artifactCount:artifacts.length??artifacts.artifacts?.length??null});
 summary.success=terminal.status==='completed'&&fixture.submitted&&String(terminal.output).includes(nonce)&&summary.terminalDeliveryCommitted;
 summary.expectedReceipt=nonce;await writeSummary();
} catch(error){summary.error={name:error.name,code:error.code??'verification_error',message:/^browser_[a-z_]+$/.test(error.message)?error.message:'see formal Run evidence'};await writeSummary();safeLog({stage:'error',...summary.error});process.exitCode=1;}
finally{
 try{if(runtime&&runId){const run=await runtime.getRun({ownerUserId:owner},runId);if(run.status==='running')await runtime.cancelRun({ownerUserId:owner},runId);}await host.close();}catch{summary.cleanupPending=true;}
 server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await source.close();summary.finishedAt=new Date().toISOString();await writeSummary();safeLog({stage:'finished',runId,success:summary.success});
}
