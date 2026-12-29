import assert from 'node:assert/strict';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { DesktopAccountManagers } from '../../../apps/agentloop-desktop/src/accounts/account-managers.ts';
import { developmentToolEnvironment } from '../../../apps/agentloop-desktop/src/platform/development-tools.ts';
const root=dirname(fileURLToPath(import.meta.url)),summary=JSON.parse(await readFile(join(root,'summary.json'),'utf8'));
const owner=(await readdir(join(root,'data/accounts'))).find(name=>/^cloud_[a-f0-9]{64}$/.test(name));assert.ok(owner);
const host=new DesktopAccountManagers({dataDirectory:join(root,'data'),defaultRuntimeId:'desktop-default',models:{modelKeys:()=>['deepseek4.1'],create(){throw Error('readback_must_not_call_model');}},identity:{installationId:async()=> 'browser-readback'},bundledSkillDirectories:[join(root,'empty-skills')],connectorModules:[],computerCommandEnvironment:await developmentToolEnvironment({...process.env,RUNTIME_PYTHON:'/Users/zhujun/.pyenv/versions/3.12.8/bin/python3'})});
try{
 await host.ready();const manager=await host.forOwner(owner);const runtime=manager.runtime('desktop-default');
 const artifacts=await runtime.artifacts({ownerUserId:owner},summary.runId);assert.equal(artifacts.length,1);
 const {artifact,content}=await runtime.readArtifact({ownerUserId:owner},summary.runId,artifacts[0].id);
 const sha256=createHash('sha256').update(content).digest('hex');assert.equal(sha256,artifact.sha256);assert.equal(content.length,artifact.bytes);assert.equal(artifact.registration.versionId,sha256);assert.equal(artifact.verification.delivery,'committed');
 assert.deepEqual(content.subarray(0,8),Buffer.from('89504e470d0a1a0a','hex'));await writeFile(join(root,'browser-verification.png'),content);
 const events=await runtime.events({ownerUserId:owner},summary.runId);
 const completed=events.filter(event=>event.type==='model.request.completed');
 const sum=key=>completed.reduce((total,event)=>total+(event.data.usage?.[key]??0),0);
 summary.usage={modelRequests:completed.length,byPhase:Object.fromEntries([...new Set(completed.map(event=>event.data.phase))].map(phase=>[phase,completed.filter(event=>event.data.phase===phase).length])),inputTokens:sum('inputTokens'),outputTokens:sum('outputTokens'),cacheReadInputTokens:sum('cacheReadInputTokens'),inputTokensNoCache:sum('inputTokensNoCache'),reportedRequestCount:completed.filter(event=>event.data.usage!==undefined).length};
 summary.elapsedMs=events.at(-1).createdAt-events[0].createdAt;
 summary.artifactReadback={via:'Desktop Local Runtime readArtifact',hostReopened:true,readbackInvokedModel:false,sha256,bytes:content.length,width:content.readUInt32BE(16),height:content.readUInt32BE(20),registrationVersionMatches:true,formalDeliveryCommitted:true};
 const screenshot=events.find(event=>event.type==='tool.completed'&&event.data.toolName==='browser_screenshot');const receipt=JSON.parse(screenshot.data.result);
 summary.screenshotReceipt={path:receipt.path,revisionId:receipt.revisionId,sha256:receipt.sha256,bytes:receipt.bytes,width:receipt.width,height:receipt.height,nativeImageProvided:receipt.nativeImageProvided};
 const failed=events.filter(event=>event.type==='tool.failed'||event.type==='model.request.failed');summary.failureCount=failed.length;
 await writeFile(join(root,'summary.json'),JSON.stringify(summary,null,2)+'\n');
 console.log(JSON.stringify({runId:summary.runId,status:summary.status,success:summary.success,artifact:summary.artifactReadback,usage:summary.usage,elapsedMs:summary.elapsedMs,failureCount:failed.length}));
}finally{await host.close();}
