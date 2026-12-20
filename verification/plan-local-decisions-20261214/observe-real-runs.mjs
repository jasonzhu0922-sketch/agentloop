import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { parseEnv } from 'node:util';
import { createHash } from 'node:crypto';
import { createClient } from '/Users/zhujun/coding/data-agent/node_modules/redis/dist/index.js';
const out='/Users/zhujun/coding/agentloop/verification/plan-local-decisions-20261214/live';const env=parseEnv(await readFile('/Users/zhujun/coding/data-agent/.env','utf8'));
const client=createClient({url:env.DATA_AGENT_REDIS_URL,socket:{connectTimeout:3000,reconnectStrategy:false}});client.on('error',()=>{});await client.connect();const prefix=(env.DATA_AGENT_REDIS_STATE_PREFIX??'data-agent:{state-3b9eaa8bad5db509}')+':native-v2';
async function row(table,id){const k=prefix+':r:'+table+':'+createHash('sha256').update(JSON.stringify([id])).digest('hex');const s=await client.hGet(k,'data');return s&&s!=='null'?JSON.parse(s):null;}
async function rows(table,column,value){const ks=await client.sMembers(prefix+':i:'+table+':'+column+':'+Buffer.from(JSON.stringify(value)).toString('base64url')+':members');const result=[];for(const k of ks){const s=await client.hGet(k,'data');if(s&&s!=='null'){const r=JSON.parse(s);if(r[column]===value)result.push(r);}}return result;}
try{
 const loaded=(await Promise.all((await readdir(out)).filter(f=>/^startup-loaded-kernel-\d+\.json$/.test(f)).map(async f=>JSON.parse(await readFile(out+'/'+f,'utf8'))))).sort((a,b)=>Date.parse(a.recordedAt)-Date.parse(b.recordedAt));const since=Date.parse(loaded[0].recordedAt);
 const all=(await rows('runs','owner_user_id','data-agent-user:admin:scenario:demo')).filter(r=>r.created_at>=since&&r.model_key==='model-3eba18f1').sort((a,b)=>a.created_at-b.created_at);
 if(!all.length)throw Error('No validation Run found');const ids=process.argv.slice(2);const selected=ids.length?all.filter(r=>ids.some(id=>r.id.startsWith(id))):all;
 const summaries=[];
 for(const initial of selected){const proof=loaded.filter(p=>Date.parse(p.recordedAt)<=initial.created_at).at(-1);const id=initial.id;const sample=all.findIndex(r=>r.id===id)+1;const folder=out+'/run-'+sample+'-'+id;await mkdir(folder,{mode:0o700,recursive:true});let lastProgress='';let stopped=false;
  for(let i=0;i<450;i++){
   const run=await row('runs',id);const events=(await rows('run_events','run_id',id)).sort((a,b)=>a.seq-b.seq).map(e=>({seq:e.seq,type:e.type,createdAt:e.created_at,data:JSON.parse(e.payload_json)}));const canonical=(await rows('canonical_run_states','run_id',id))[0];const plans=await rows('plans','run_id',id);const results=await rows('runtime_results','run_id',id);const hil=await rows('human_loop_requests','run_id',id);
   const last=events.at(-1);const turn=events.find(e=>e.type==='conversation.turn.resolved');const requests=events.filter(e=>e.type==='model.request.completed');const pendingHil=hil.some(r=>r.status==='pending'||r.state==='pending');const paused=['run.waiting_user','run.assessment_incomplete'].includes(last?.type)||pendingHil;
   const summary={sample,runId:id,status:run.status,lastEvent:last?.type,eventCount:events.length,elapsedMs:(run.finished_at??Date.now())-run.created_at,planAdmitted:events.some(e=>e.type==='plan.admitted'),resolverCalls:events.filter(e=>e.type==='conversation.turn.attempt_started').length,resolverRejections:events.filter(e=>e.type==='conversation.turn.resolution_rejected').length,completedModelRequests:requests.length,pendingDecisionCount:turn?.data.decisionObligations?.length??0,pendingTemporalCount:turn?.data.pendingTemporalRequirements?.length??0,temporalAdoptions:events.filter(e=>e.type==='runtime.temporal_scope.adopted').length,toolResults:events.filter(e=>e.type==='tool.result_committed').map(e=>e.data.toolName),stopReason:run.status!=='running'?'terminal':paused?'waiting_user':'in_progress',loadedKernelSha:proof.packageSha256,folder};
   const progress=JSON.stringify([summary.status,summary.planAdmitted,summary.completedModelRequests,summary.toolResults,summary.stopReason]);if(progress!==lastProgress){console.log(JSON.stringify({...summary,toolResults:undefined,toolResultCount:summary.toolResults.length}));lastProgress=progress;}
   await writeFile(folder+'/run.json',JSON.stringify(run,null,2)+'\n');await writeFile(folder+'/events.json',JSON.stringify(events,null,2)+'\n');await writeFile(folder+'/formal-state.json',JSON.stringify({canonical,plans,results,humanLoop:hil},null,2)+'\n');await writeFile(folder+'/metrics.json',JSON.stringify({...summary,requests:requests.map(e=>({seq:e.seq,...e.data})),output:run.output},null,2)+'\n');
   if(run.status!=='running'||paused){summaries.push(summary);stopped=true;break;}
   await new Promise(r=>setTimeout(r,2000));
  }
  if(!stopped)console.log(JSON.stringify({runId:id,observation:'observation timeout; Run was not cancelled or relabelled'}));
 }
 const previous=await readFile(out+'/real-runs-summary.json','utf8').then(JSON.parse).catch(()=>[]);const map=new Map(previous.map(s=>[s.runId,s]));for(const s of summaries)map.set(s.runId,s);await writeFile(out+'/real-runs-summary.json',JSON.stringify([...map.values()].sort((a,b)=>a.sample-b.sample),null,2)+'\n');
}finally{await client.close();}
