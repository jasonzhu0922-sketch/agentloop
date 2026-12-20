import {createClient} from '/Users/zhujun/coding/data-agent/node_modules/redis/dist/index.js';
import {readFile,writeFile} from 'node:fs/promises';
import {parseEnv} from 'node:util';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
const app='/Users/zhujun/coding/data-agent',out=new URL('./',import.meta.url);
const env={...parseEnv(await readFile(app+'/.env','utf8')),...process.env};
const dir=resolve(app,env.DATA_AGENT_FILE_DIR??'data/files');
const ns=(env.DATA_AGENT_REDIS_STATE_PREFIX??`data-agent:{state-${createHash('sha256').update(dir).digest('hex').slice(0,16)}}`)+':native-v2';
const client=createClient({url:env.DATA_AGENT_REDIS_URL,socket:{connectTimeout:3000,reconnectStrategy:false}});client.on('error',()=>{});await client.connect();
const get=async key=>{const s=await client.hGet(key,'data');return s&&s!=='null'?JSON.parse(s):null};
const rows=async(table,col,v)=>{const keys=await client.sMembers(ns+':i:'+table+':'+col+':'+Buffer.from(JSON.stringify(v)).toString('base64url')+':members');const a=[];for(const k of keys){const r=await get(k);if(r&&r[col]===v)a.push(r)}return a};
try{
 const matches=[];let count=0;
 for await(const batch of client.scanIterator({MATCH:ns+':r:runs:*',COUNT:200})){for(const key of Array.isArray(batch)?batch:[batch]){count++;const r=await get(key);if(r?.id?.startsWith('573f63b8'))matches.push(r)}}
 console.log(JSON.stringify({scannedRunKeys:count,matches:matches.map(r=>({id:r.id,status:r.status,input:r.input,model:r.model_key,createdAt:r.created_at,finishedAt:r.finished_at,errorCode:r.error_code}))},null,2));
 for(const run of matches){
  const data={run};for(const table of ['run_events','plans','canonical_run_states','recovery_decisions','plan_revision_assessments','plan_revision_snapshots','run_planning_recovery','runtime_actions']){data[table]=await rows(table,'run_id',run.id)}
  data.run_events=data.run_events.sort((a,b)=>a.seq-b.seq).map(r=>{const d=JSON.parse(r.payload_json);for(const k of ['reasoning','reasoningContent','reasoningText'])delete d[k];return {seq:r.seq,type:r.type,createdAt:r.created_at,data:d}});
  const p=JSON.parse(await readFile(app+'/package.json','utf8'));data.diskVersion={package:p.dependencies['@zhujun/agentloop'],files:{}};for(const n of ['runtime/runtime-clock.js','runtime/recovery-planning.js','runtime/run-service.js']){data.diskVersion.files[n]=createHash('sha256').update(await readFile(app+'/node_modules/@zhujun/agentloop/dist/'+n)).digest('hex')}
  await writeFile(new URL('evidence.json',out),JSON.stringify(data,null,2),{mode:0o600});
  console.log(JSON.stringify({events:data.run_events.length,tables:Object.fromEntries(Object.entries(data).filter(([,v])=>Array.isArray(v)).map(([k,v])=>[k,v.length])),diskVersion:data.diskVersion},null,2));
  console.log(JSON.stringify(data.run_events.filter(e=>/rejected|failed|plan.admitted|turn.resolved/.test(e.type)).map(e=>({seq:e.seq,type:e.type,code:e.data.code,feedback:e.data.feedback,message:e.data.message,scope:e.data.temporalScope,planId:e.data.planId})),null,2));
 }
}finally{await client.close()}
