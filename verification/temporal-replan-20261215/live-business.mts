import { readFile, writeFile, mkdir, copyFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { SqliteConnection } from '@zhujun/agentloop';
import { createDataAgent } from '/Users/zhujun/coding/data-agent/src/agent.ts';
import { ModelSettings } from '/Users/zhujun/coding/data-agent/src/model-settings.ts';
const app='/Users/zhujun/coding/data-agent',out=resolve(process.env.TEMPORAL_SAMPLE_OUTPUT!);
await mkdir(join(out,'files'),{recursive:true,mode:0o700});
await copyFile(join(app,'data/files/connection-settings.json'),join(out,'files/connection-settings.json'));
const modelKey='deepseek-v4-flash', models=await new ModelSettings(join(app,'config/llm-providers.json')).load();
const runSettings=JSON.parse(await readFile(join(app,'data/files/run-settings.json'),'utf8'));
const settingsBytes=await readFile(join(app,'data/files/connection-settings.json'));
const agent=await createDataAgent({connection:new SqliteConnection(join(out,'runtime.sqlite')),fileDirectory:join(out,'files'),workspaceRoot:join(out,'workspace'),skillRoot:join(app,'skills/data-analysis'),python:process.env.DATA_AGENT_PYTHON??'python3',metadataCacheDirectory:false,
 modelFactory:(retry,key)=>models.registry.create(key??modelKey,retry),modelKeys:models.registry.modelKeys(),defaultModelKey:modelKey,assessmentMode:runSettings.assessmentMode,promptLayout:runSettings.promptLayout,queryCompilerMode:runSettings.queryCompilerMode});
agent.setScenarios([{id:'group',name:'集团经营分析'}]);
const user=agent.forUser('temporal-verification'), owner=user.ownerForScenario('group');
const input=process.env.TEMPORAL_INPUT??'2025年1月2日，乐从镇那边采集了多少厂家产品的价格？';
const startedAt=Date.now();
try {
 const run=await user.start({requestId:randomUUID(),conversationId:randomUUID(),scenarioId:'group',input,modelKey});
 await writeFile(join(out,'started.json'),JSON.stringify({runId:run.id,modelKey,requestModel:'deepseek-v4.1-flash',clock:'2026-12-15T00:21:43.229Z',configHash:createHash('sha256').update(settingsBytes).digest('hex'),settings:{assessmentMode:runSettings.assessmentMode,promptLayout:runSettings.promptLayout,queryCompilerMode:runSettings.queryCompilerMode,queryMemory:'disabled in both isolated arms; no production history copied'},databaseSnapshot:'unknown; remote source versions must be checked from receipts'},null,2));
 let timeout=false;
 while((await agent.runs.get(owner,run.id)).status==='running') {
  if(await agent.runs.currentHumanLoop(owner,run.id))break;
  if(Date.now()-startedAt>180000){timeout=true;await agent.runs.cancel(owner,run.id);break;}
  await new Promise(r=>setTimeout(r,1000));
 }
 await agent.runs.whenRunIdle(run.id);
 const record=await agent.runs.get(owner,run.id),events=await agent.runs.events(owner,run.id);
 const completed=events.filter(e=>e.type==='model.request.completed');
 const usage={inputTokens:0,outputTokens:0,cacheReadTokens:0,cacheReported:0};
 for(const e of completed){const u:any=e.data.usage??{};usage.inputTokens+=u.inputTokens??0;usage.outputTokens+=u.outputTokens??0;if(u.cacheReadInputTokens!==undefined){usage.cacheReadTokens+=u.cacheReadInputTokens;usage.cacheReported++;}}
 const resolution=events.find(e=>e.type==='conversation.turn.resolved');
 const firstRejection=events.find(e=>e.type==='conversation.turn.resolution_rejected');
 const initialTemporal=(firstRejection?.data.privateResolverDraft as any)?.temporalScope;
 const initialTemporalDiagnostic=(firstRejection?.data.fieldDiagnostics as any[]|undefined)?.some(d=>String(d.pointer).startsWith('/temporalScope/'));
 const failures=events.filter(e=>/failed|rejected/.test(e.type)).map(e=>({seq:e.seq,type:e.type,code:e.data.code,message:e.data.message,feedback:e.data.feedback}));
 const metrics={runId:run.id,status:record.status,output:record.output,elapsedMs:Date.now()-startedAt,timeout,modelRequests:events.filter(e=>e.type==='model.request.started').length,toolCalls:events.filter(e=>e.type==='tool.planned').length,resolverRejections:events.filter(e=>e.type==='conversation.turn.resolution_rejected').length,planRejections:events.filter(e=>e.type==='plan.proposal_rejected'||e.type==='recovery.proposal_rejected').length,temporalScope:resolution?.data.temporalScope,recurringTime:resolution?.data.recurringTime,pendingTemporalRequirements:resolution?.data.pendingTemporalRequirements,firstTimeCorrect:firstRejection?(initialTemporalDiagnostic?false:null):resolution?.data.temporalScope?((resolution.data.temporalScope as any).startInclusive==='2025-01-01T16:00:00.000Z'&&(resolution.data.temporalScope as any).endExclusive==='2025-01-02T16:00:00.000Z'):null,usage,failures,businessAnswerVerified:false};
 await writeFile(join(out,'metrics.json'),JSON.stringify(metrics,null,2));
 await writeFile(join(out,'event-summary.json'),JSON.stringify(events.filter(e=>['model.request.started','model.request.completed','tool.result_committed','conversation.turn.resolved','plan.admitted','recovery.plan_revision_applied'].includes(e.type)).map(e=>({seq:e.seq,type:e.type,data:e.type==='conversation.turn.resolved'?{temporalScope:e.data.temporalScope}:e.type==='model.request.completed'?{phase:e.data.phase,purpose:e.data.purpose,durationMs:e.data.durationMs,usage:e.data.usage}:e.type==='tool.result_committed'?{toolName:e.data.toolName,resultRef:e.data.resultRef}:{phase:e.data.phase,purpose:e.data.purpose}})),null,2));
 console.log(JSON.stringify({runId:run.id,status:record.status,elapsedMs:metrics.elapsedMs,firstTimeCorrect:metrics.firstTimeCorrect,modelRequests:metrics.modelRequests,failures:failures.map(f=>({type:f.type,code:f.code,message:f.message}))}));
} finally {await agent.close();}
