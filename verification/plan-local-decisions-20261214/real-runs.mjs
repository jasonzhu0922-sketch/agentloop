import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { parseEnv } from 'node:util';
import { randomUUID, createHash } from 'node:crypto';
import { createClient } from '/Users/zhujun/coding/data-agent/node_modules/redis/dist/index.js';
const root='/Users/zhujun/coding/data-agent';const out='/Users/zhujun/coding/agentloop/verification/plan-local-decisions-20261214/live';
const env={...parseEnv(await readFile(root+'/.env','utf8')),...process.env};
const baseline=JSON.parse(await readFile(out+'/baseline-records.json','utf8'));
const client=createClient({url:env.DATA_AGENT_REDIS_URL,socket:{connectTimeout:3000,reconnectStrategy:false}});client.on('error',()=>{});await client.connect();
const ns=env.DATA_AGENT_REDIS_STATE_PREFIX??'data-agent:{state-3b9eaa8bad5db509}';const prefix=ns+':native-v2';
async function row(table,id){const k=prefix+':r:'+table+':'+createHash('sha256').update(JSON.stringify([id])).digest('hex');const s=await client.hGet(k,'data');return s&&s!=='null'?JSON.parse(s):null;}
async function rows(table,column,value){const ks=await client.sMembers(prefix+':i:'+table+':'+column+':'+Buffer.from(JSON.stringify(value)).toString('base64url')+':members');const result=[];for(const k of ks){const s=await client.hGet(k,'data');if(s&&s!=='null'){const r=JSON.parse(s);if(r[column]===value)result.push(r);}}return result;}
let cookie='';
async function api(path,body){const r=await fetch('http://127.0.0.1:8810'+path,{method:body===undefined?'GET':'POST',headers:{...(cookie?{cookie}:{}),'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(20000)});if(path==='/api/auth/login'&&r.ok)cookie=r.headers.get('set-cookie').split(';')[0];const d=await r.json();if(!r.ok)throw Error('HTTP '+r.status+' '+JSON.stringify(d).slice(0,500));return d;}
const report=[];
try{
 const password=(await readFile(root+'/data/files/admin-initial-password.txt','utf8')).trim();await api('/api/auth/login',{username:'admin',password});
 console.log('Authenticated through the normal local login; no credentials logged.');
 await writeFile('/tmp/data-agent-local-decisions-session',cookie,{mode:0o600});
 const config=await api('/api/config?scenario_id=demo');await writeFile(out+'/live-public-config.json',JSON.stringify(config,null,2)+'\n');
 const load=JSON.parse(await readFile(out+'/startup-loaded-kernel-2243.json','utf8'));
 for(let sample=1;sample<=3;sample++){
  const conversationId=randomUUID();const startedAt=Date.now();const submitted=await api('/api/messages',{requestId:randomUUID(),conversationId,input:baseline.run.input,modelKey:baseline.run.model_key,scenarioId:'demo'});
  const id=submitted.run.id;const folder=out+'/run-'+sample+'-'+id;await mkdir(folder,{mode:0o700});
  await writeFile(folder+'/submission.json',JSON.stringify({sample,submittedAt:new Date(startedAt).toISOString(),request:{conversationId,input:baseline.run.input,modelKey:baseline.run.model_key,scenarioId:'demo'},baselineStartingConversationHadPriorRuns:0,loadedKernel:load,run:submitted.run},null,2)+'\n');
  console.log(JSON.stringify({sample,runId:id,state:'started'}));let lastState='',stopReason='time_limit';
  for(let n=0;n<450;n++){
   const current=await row('runs',id);const events=(await rows('run_events','run_id',id)).sort((a,b)=>a.seq-b.seq).map(e=>({seq:e.seq,type:e.type,createdAt:e.created_at,data:JSON.parse(e.payload_json)}));
   const last=events.at(-1);const plan=events.find(e=>e.type==='plan.admitted');const completedRequests=events.filter(e=>e.type==='model.request.completed');const state=JSON.stringify({status:current?.status,plan:!!plan,requests:completedRequests.length,lastTool:events.filter(e=>e.type==='tool.result_committed').at(-1)?.data?.toolName});
   if(state!==lastState){console.log(JSON.stringify({sample,runId:id,...JSON.parse(state),lastEvent:last?.type,elapsedMs:Date.now()-startedAt}));lastState=state;}
   const paused=last?.type==='run.waiting_user'||last?.type==='run.assessment_incomplete'||last?.type==='run.recovery_required';
   await writeFile(folder+'/run.json',JSON.stringify(current,null,2)+'\n');await writeFile(folder+'/events.json',JSON.stringify(events,null,2)+'\n');
   if(current?.status!=='running'||paused){stopReason=paused?'waiting_for_user_or_recovery':'terminal';break;}
   await new Promise(r=>setTimeout(r,2000));
  }
  const run=await row('runs',id);const events=JSON.parse(await readFile(folder+'/events.json','utf8'));const canonical=(await rows('canonical_run_states','run_id',id))[0];const plans=await rows('plans','run_id',id);const results=await rows('runtime_results','run_id',id);const hil=await rows('human_loop_requests','run_id',id);
  await writeFile(folder+'/formal-state.json',JSON.stringify({canonical,plans,results,humanLoop:hil},null,2)+'\n');
  const requests=events.filter(e=>e.type==='model.request.completed').map(e=>({seq:e.seq,phase:e.data.phase,purpose:e.data.purpose,resolverAttempt:e.data.resolverAttempt,request:e.data.request,durationMs:e.data.durationMs,usage:e.data.usage,promptDiagnostics:e.data.promptDiagnostics}));
  const stats={sample,runId:id,status:run?.status,stopReason,elapsedMs:Date.now()-startedAt,planAdmitted:events.some(e=>e.type==='plan.admitted'),resolverCalls:events.filter(e=>e.type==='conversation.turn.attempt_started').length,resolverRejections:events.filter(e=>e.type==='conversation.turn.resolution_rejected').length,requests,failures:events.filter(e=>/failed|rejected/.test(e.type)).map(e=>({seq:e.seq,type:e.type,code:e.data.code,feedback:e.data.feedback,message:e.data.message})),toolResults:events.filter(e=>e.type==='tool.result_committed').map(e=>({seq:e.seq,toolName:e.data.toolName,resultRef:e.data.resultRef})),output:run?.output};
  await writeFile(folder+'/metrics.json',JSON.stringify(stats,null,2)+'\n');report.push({sample,runId:id,status:run?.status,stopReason,planAdmitted:stats.planAdmitted,resolverCalls:stats.resolverCalls,resolverRejections:stats.resolverRejections,completedModelRequests:requests.length,elapsedMs:stats.elapsedMs,folder});await writeFile(out+'/real-runs-summary.json',JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report.at(-1)));
 }
}finally{await client.close();}
