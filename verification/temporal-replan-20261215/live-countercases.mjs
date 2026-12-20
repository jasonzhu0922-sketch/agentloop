import {spawn} from 'node:child_process';
import {mkdir,readFile,writeFile,unlink} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
const out=fileURLToPath(new URL('./',import.meta.url)),app='/Users/zhujun/coding/data-agent';
while(true){try{if(JSON.parse(await readFile(out+'live-expression-only/pairs.json')).length===6)break;}catch{}await new Promise(r=>setTimeout(r,1000));}
const cases=[{id:'yesterday',input:'昨天乐从镇采集了多少厂家产品的价格？',start:'2026-12-13T16:00:00.000Z',end:'2026-12-14T16:00:00.000Z'},
{id:'last-month',input:'上月乐从镇采集了多少厂家产品的价格？',start:'2026-10-31T16:00:00.000Z',end:'2026-11-30T16:00:00.000Z'},
{id:'recurring',input:'统计今年每月2日乐从镇采集的厂家产品价格，按月分别列出。'}];
const reports=[];
for(const c of cases)for(const arm of ['baseline','candidate']){
 const dir=out+'resolver-countercases/'+c.id+'-'+arm;await mkdir(dir,{recursive:true,mode:0o700});
 const entry=arm==='baseline'?app+'/node_modules/@zhujun/agentloop/dist/index.js':out+'candidate-expression-only/package/dist/index.js';
 const p=await new Promise(resolve=>{const child=spawn(process.execPath,['--env-file-if-exists='+app+'/.env','--import',out+'live-kernel-loader.mjs',out+'live-business.mts'],{cwd:app,env:{...process.env,TEMPORAL_KERNEL_ENTRY:entry,TEMPORAL_SAMPLE_OUTPUT:dir,TEMPORAL_INPUT:c.input,TEMPORAL_RESOLVER_ONLY:'1'},stdio:['ignore','pipe','pipe']});let stdout='',stderr='';child.stdout.on('data',v=>stdout+=v);child.stderr.on('data',v=>stderr+=v);child.on('exit',code=>resolve({code,stdout,stderr}));});
 let m;try{m=JSON.parse(await readFile(dir+'/metrics.json'))}catch{}
 const scope=m?.temporalScope;
 const correct=c.id==='recurring'?!!m?.recurringTime&&scope?.alignment!=='calendar_day':scope?.startInclusive===c.start&&scope?.endExclusive===c.end;
 reports.push({case:c.id,arm,scope,recurringTime:m?.recurringTime,pending:m?.pendingTemporalRequirements,resolverRejections:m?.resolverRejections,correct,modelRequests:m?.modelRequests,elapsedMs:m?.elapsedMs,usage:m?.usage,process:p});
 try{await unlink(dir+'/files/connection-settings.json')}catch{}
 await writeFile(out+'resolver-countercases/summary.json',JSON.stringify(reports,null,2));console.log(JSON.stringify({...reports.at(-1),process:undefined}));
}
