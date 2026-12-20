import { createClient } from '/Users/zhujun/coding/data-agent/node_modules/redis/dist/index.js';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { readFile, writeFile, readdir, stat, copyFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';
const root='/Users/zhujun/coding/data-agent';
const out='/Users/zhujun/coding/agentloop/verification/plan-local-decisions-20261214/live';
const env={...parseEnv(await readFile(root+'/.env','utf8')),...process.env};
const fileDir=resolve(root,env.DATA_AGENT_FILE_DIR??'data/files');
const ns=env.DATA_AGENT_REDIS_STATE_PREFIX??`data-agent:{state-${createHash('sha256').update(fileDir).digest('hex').slice(0,16)}}`;
const prefix=ns+':native-v2';
const client=createClient({url:env.DATA_AGENT_REDIS_URL??'redis://127.0.0.1:6379',socket:{connectTimeout:3000,reconnectStrategy:false}});
client.on('error',()=>{}); await client.connect();
async function readRow(table,id){const k=prefix+':r:'+table+':'+createHash('sha256').update(JSON.stringify([id])).digest('hex'); const s=await client.hGet(k,'data');return s&&s!=='null'?JSON.parse(s):null;}
async function rowsWhere(table,key,value){const i=prefix+':i:'+table+':'+key+':'+Buffer.from(JSON.stringify(value)).toString('base64url')+':members';const keys=await client.sMembers(i);const rows=[];for(const k of keys){const s=await client.hGet(k,'data');if(s&&s!=='null'){const r=JSON.parse(s);if(r[key]===value)rows.push(r);}}return rows;}
try{
 const active=await rowsWhere('runs','status','running');
 const id='c9413cf9-e5fe-4bc6-bf40-96aa54444710';const baseline=await readRow('runs',id);
 const events=await rowsWhere('run_events','run_id',id);events.sort((a,b)=>a.seq-b.seq);
 const parsed=events.map(r=>({seq:r.seq,type:r.type,created_at:r.created_at,data:JSON.parse(r.payload_json??'{}')}));
 const priorConversation=baseline?.conversation_id?await rowsWhere('runs','conversation_id',baseline.conversation_id):[];
 const configs={};for(const p of ['package.json','package-lock.json','data/files/run-settings.json','config/llm-providers.json','data/files/connection-settings.json','data/files/scenarios.json']){try{const b=await readFile(root+'/'+p);configs[p]={sha256:createHash('sha256').update(b).digest('hex'),bytes:b.length};}catch{}}
 const models=JSON.parse(await readFile(root+'/config/llm-providers.json','utf8'));
 const runSettings=await readFile(fileDir+'/run-settings.json','utf8').then(JSON.parse).catch(()=>null);
 const summary={checkedAt:new Date().toISOString(),namespace:ns,storage:'redis-native-v2',activeRuns:active.map(({id,status,owner_user_id,runtime_id})=>({id,status,owner_user_id,runtime_id})),baseline:baseline?{id:baseline.id,status:baseline.status,input:baseline.input,conversationId:baseline.conversation_id,owner:baseline.owner_user_id,runtimeId:baseline.runtime_id,createdAt:baseline.created_at}:null,baselineEventCount:events.length,events:parsed.map(e=>({seq:e.seq,type:e.type})),configFiles:configs,runSettings,modelConfigShape:Object.keys(models),priorConversation:priorConversation.map(({id,status,input,created_at})=>({id,status,input,created_at}))};
 await writeFile(out+'/preflight.json',JSON.stringify(summary,null,2)+'\n',{mode:0o600});
 await writeFile(out+'/baseline-records.json',JSON.stringify({run:baseline,events:parsed},null,2)+'\n',{mode:0o600});
 console.log(JSON.stringify({...summary,events:undefined,priorConversation:undefined},null,2));
}finally{await client.close();}
