import { mkdir, readFile, writeFile, copyFile, cp } from 'node:fs/promises';
import { randomUUID,createHash } from 'node:crypto';
import { join } from 'node:path';
import { createDataAgent } from '/Users/zhujun/coding/data-agent/src/agent.ts';
import { ModelSettings } from '/Users/zhujun/coding/data-agent/src/model-settings.ts';
import { configuredQueryMemory } from '/Users/zhujun/coding/data-agent/src/query-memory/config.ts';
import { SqliteConnection } from '/Users/zhujun/coding/agentloop/packages/agentloop/dist/index.js';
const source='/Users/zhujun/coding/data-agent';
const root='/private/tmp/agentloop-headroom-live-'+(process.env.CONTEXT_BUDGET_TRIAL??'legacy')+'-'+Date.now();
await mkdir(join(root,'files'),{recursive:true});
await copyFile(join(source,'data/files/runtime-capabilities.json'),join(root,'files/runtime-capabilities.json'));
// Isolated snapshot of query memory; preserve recall without changing shared memory.
await cp(join(source,'data/query-memory'),join(root,'query-memory'),{recursive:true});
const models=await new ModelSettings(join(source,'config/llm-providers.json')).load();
const config=JSON.parse(await readFile(join(source,'data/files/run-settings.json'),'utf8'));
const memory=await configuredQueryMemory(source,[join(root,'files'),join(root,'workspace'),join(source,'skills/data-analysis')],{
 ...process.env,DATA_AGENT_QUERY_MEMORY_DIR:join(root,'query-memory')},config.queryMemory);
const report:any={root,strategy:process.env.CONTEXT_BUDGET_TRIAL??'legacy',startedAt:new Date().toISOString(),modelKey:'model-3eba18f1',promptLayout:config.promptLayout,
 limitations:['Isolated state/workspace and snapshot of query memory; same configured model/catalog and question; live data can drift.','Candidate and control use same current source kernel with only budget strategy toggled; archived installed baseline differs.']};
let agent:any;
try{
 agent=await createDataAgent({connection:new SqliteConnection(join(root,'state.sqlite')),runtimeId:randomUUID(),fileDirectory:join(root,'files'),workspaceRoot:join(root,'workspace'),
  metadataCacheDirectory:false,skillRoot:join(source,'skills/data-analysis'),python:process.env.DATA_AGENT_PYTHON??'python3',
  modelFactory:(retry:any,key:string)=>models.registry.create(key,retry),modelKeys:models.registry.modelKeys(),defaultModelKey:models.defaultModelKey,
  promptLayout:config.promptLayout,assessmentMode:config.assessmentMode,queryCompilerMode:config.queryCompilerMode,queryMemory:memory,queryMemoryUsage:config.queryMemory});
 agent.setScenarios([{id:'demo',name:'演示场景'}]);
 const owner='data-agent-user:admin:scenario:demo';
 const start=Date.now();const run=await agent.start({requestId:randomUUID(),conversationId:randomUUID(),input:'最近一年各生产线的计划产量和合格产量趋势',modelKey:report.modelKey,scenarioId:'demo',actorUserId:'admin'});
 report.runId=run.id;await writeFile(join(root,'report.json'),JSON.stringify(report,null,2));console.log(JSON.stringify({started:run.id,root}));
 while(true){const current=await agent.runs.get(owner,run.id);if(current.status!=='running')break;if(await agent.runs.currentHumanLoop(owner,run.id)){report.attention=true;break;}
  if(Date.now()-start>600000){await agent.runs.cancel(owner,run.id);report.timeout=true;break;}await new Promise(r=>setTimeout(r,1500));}
 await agent.runs.whenRunIdle(run.id);
 const final=await agent.runs.get(owner,run.id);const events=await agent.runs.events(owner,run.id);await writeFile(join(root,'events.json'),JSON.stringify(events,null,2));
 const completed=events.filter((e:any)=>e.type==='model.request.completed');const tools=events.filter((e:any)=>['tool.completed','tool.failed','tool.rejected'].includes(e.type));
 Object.assign(report,{status:final.status,output:final.output,durationMs:Date.now()-start,modelRequests:completed.length,toolCalls:tools.length,
  inputTokens:completed.reduce((n:number,e:any)=>n+(e.data.usage?.inputTokens??0),0),outputTokens:completed.reduce((n:number,e:any)=>n+(e.data.usage?.outputTokens??0),0),
  compaction:completed.filter((e:any)=>e.data.phase==='compaction').map((e:any)=>({durationMs:e.data.durationMs,usage:e.data.usage})),
  toolErrors:tools.filter((e:any)=>e.type!=='tool.completed'||e.data.isError).map((e:any)=>({seq:e.seq,name:e.data.toolName,error:e.data.error??e.data.result})),
  requests:completed.map((e:any)=>({phase:e.data.phase,step:e.data.step,usage:e.data.usage,durationMs:e.data.durationMs})),
  failure:events.filter((e:any)=>e.type==='run.failed').map((e:any)=>e.data)});
}catch(e:any){report.error={message:e.message,code:e.code,details:e.details};console.log(JSON.stringify(report.error));}
finally{await agent?.close();await memory?.close();report.finishedAt=new Date().toISOString();await writeFile(join(root,'report.json'),JSON.stringify(report,null,2));console.log(JSON.stringify({root,status:report.status,error:report.error,durationMs:report.durationMs,modelRequests:report.modelRequests,toolCalls:report.toolCalls}));}
