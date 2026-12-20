import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {writeFile} from 'node:fs/promises';
const require=createRequire('/Users/zhujun/coding/data-agent/package.json');
const {createClient}=require('redis');
const files=resolve('/Users/zhujun/coding/data-agent',process.env.DATA_AGENT_FILE_DIR??'data/files');
const ns=(process.env.DATA_AGENT_REDIS_STATE_PREFIX??`data-agent:{state-${createHash('sha256').update(files).digest('hex').slice(0,16)}}`)+':native-v2';
const c=createClient({url:process.env.DATA_AGENT_REDIS_URL??'redis://127.0.0.1:6379',socket:{connectTimeout:3000,reconnectStrategy:false}});c.on('error',()=>{});await c.connect();
async function indexed(table,column,value){const keys=await c.sMembers(`${ns}:i:${table}:${column}:${Buffer.from(JSON.stringify(value)).toString('base64url')}:members`);const rows=[];for(let i=0;i<keys.length;i+=100){for(const raw of await Promise.all(keys.slice(i,i+100).map(k=>c.hGet(k,'data')))){if(raw&&raw!=='null')rows.push(JSON.parse(raw));}}return rows;}
const runs=(await indexed('runs','all',true)).sort((a,b)=>b.created_at-a.created_at).slice(0,25);
for(const run of runs){const events=(await indexed('run_events','run_id',run.id)).sort((a,b)=>a.seq-b.seq);const values=events.map(e=>({...e,data:JSON.parse(e.payload_json)}));const synth=values.filter(e=>e.type==='runtime.observation_synthesis_requested');const recovery=values.filter(e=>/recovery|revision/.test(e.type));const tools=values.filter(e=>e.type==='tool.completed'||e.type==='tool.failed');console.log(JSON.stringify({id:run.id,status:run.status,input:run.input,model:run.model_key,createdAt:new Date(run.created_at).toISOString(),events:events.length,synthesis:synth.map(e=>({seq:e.seq,...e.data})),recovery:recovery.map(e=>({seq:e.seq,type:e.type})).slice(0,10),inspect:tools.filter(e=>JSON.stringify(e.data).includes('inspect_results')).map(e=>({seq:e.seq,tool:e.data.toolName})),requests:values.filter(e=>e.type==='model.request.completed').length}));}
await c.close();
