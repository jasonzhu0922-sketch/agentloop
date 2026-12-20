import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {parseEnv} from 'node:util';
import {pathToFileURL} from 'node:url';
const root=resolve(import.meta.dirname),output=join(root,'live-synthetic-business-explicit-method');
await mkdir(output,{recursive:false});
const {RunService,AppDatabase,SkillService,LlmProviderRegistry}=await import(pathToFileURL(join(root,'business-candidate/dist/index.js')).href);
const env={...parseEnv(await readFile('apps/agentloop-multi-runtime/.env','utf8')),...process.env};
const config=await fetch('http://127.0.0.1:8788/v1/internal/model-configuration',{method:'POST',headers:{authorization:`Bearer ${env.RUNTIME_DISPATCH_TOKEN}`,'content-type':'application/json'},body:JSON.stringify({runtimeId:'general-01'}),signal:AbortSignal.timeout(10000)});
assert.ok(config.ok);
const catalog=await config.json(),key='deepseek-v4-flash',registry=LlmProviderRegistry.fromConfigObject(catalog.configuration,catalog.credentials);
const database=new AppDatabase(join(output,'runtime.sqlite'));
const csv=Buffer.from('team,month,score,grade\nA,7,80,high\nA,7,90,other\nA,8,,other\nB,9,95,high\nB,10,96,high\nB,11,,high\n');
const goal='分析合成附件的分组打分差异。使用 computer_compute_table 表格计算工具，按team与month联合分组列出记录数、有效分数数和平均分，并比较两组整体均分；单独比较每组grade=other的最低分。仅使用实际观察到的组合；无数值时说明缺失，不补0，不使用命令执行器。最后说明缺分月份。直接在对话交付。';
const runs=new RunService({database,skills:new SkillService(database),workspaceRoot:output,modelFactory:()=>registry.create(key),defaultModelKey:key,
  tools:[],assessmentMode:'model',promptLayout:'history-prefix-v1',timeZone:'Asia/Shanghai',maxSteps:16});
try {
 const source=await runs.uploadSource('synthetic-business',{originalName:'synthetic-sparse-scores.csv',mimeType:'text/csv',content:csv});
 const started=await runs.startConversation('synthetic-business',goal,{sourceIds:[source.id],modelKey:key,allowDangerousTools:false});
 process.stdout.write(JSON.stringify({event:'started',runId:started.id})+'\n');
 let run;const deadline=Date.now()+240000;
 for(;;){run=await runs.get('synthetic-business',started.id);if(['completed','failed','cancelled'].includes(run.status))break;if(Date.now()>deadline){await runs.cancel('synthetic-business',started.id);throw Error('synthetic business timeout');}await new Promise(resolve=>setTimeout(resolve,500));}
 const events=await runs.events('synthetic-business',started.id);
 const report={boundary:'Only newly invented synthetic CSV; no original attachment, employee records or recorded scores transmitted. Independent model Assessment enabled; isolated candidate, not installed.',runId:run.id,status:run.status,output:run.output,
   toolCalls:events.filter(event=>event.type==='tool.planned').map(event=>({name:event.data.toolName,arguments:event.data.arguments})),
   requests:events.filter(event=>event.type==='model.request.completed').map(event=>({phase:event.data.phase,inputTokens:event.data.usage?.inputTokens})),
   candidateRejections:events.filter(event=>event.type==='candidate.rejected').map(event=>({seq:event.seq,feedback:event.data.feedback})),
   terminalDeliveries:events.filter(event=>event.type==='terminal.delivery_committed').length};
 await writeFile(join(output,'results.json'),JSON.stringify(report,null,2));
 assert.equal(run.status,'completed');assert.equal(report.terminalDeliveries,1);
 assert.ok(report.requests.some(request=>request.phase==='assessment'));
 assert.ok(report.toolCalls.some(call=>call.name==='computer_compute_table'&&call.arguments.queries.some(query=>Array.isArray(query.groupBy)&&query.groupBy.length===2)));
 assert.equal(report.toolCalls.some(call=>call.name==='computer_run_command'),false);
 assert.match(run.output,/85/);assert.match(run.output,/95\.5/);
 process.stdout.write(JSON.stringify({runId:run.id,status:run.status,requests:report.requests.length,toolCalls:report.toolCalls.length,verified:true})+'\n');
}finally{await database.close();}
