import { openRuntimeState, RunService, SkillService, AppDatabase } from '/Users/zhujun/coding/data-agent/node_modules/@zhujun/agentloop/dist/index.js';
import { readFile, writeFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
const root='/Users/zhujun/coding/data-agent';const out='/Users/zhujun/coding/agentloop/verification/plan-local-decisions-20261214/live';
const env={...parseEnv(await readFile(root+'/.env','utf8')),...process.env};
const fileDir=resolve(root,env.DATA_AGENT_FILE_DIR??'data/files');
const namespace=env.DATA_AGENT_REDIS_STATE_PREFIX??`data-agent:{state-${createHash('sha256').update(fileDir).digest('hex').slice(0,16)}}`;
const state=await openRuntimeState({backend:'redis',url:env.DATA_AGENT_REDIS_URL??'redis://127.0.0.1:6379',namespace});
const skillDb=new AppDatabase(':memory:');
const runs=new RunService({database:state,skills:new SkillService(skillDb),workspaceRoot:resolve(fileDir,'workspace'),
 executionRuntimeId:'data-agent-local-8810',modelFactory:()=>{throw new Error('Cancellation must never invoke a model');}});
const ids=['af7c8728-587b-4736-ad93-5cd238bc4aba','c9413cf9-e5fe-4bc6-bf40-96aa54444710','0193fe73-6164-4f1a-9a06-8f21698264ef'];
const report=[];
try{for(const id of ids){const row=(await state.records.find('runs',{id}))[0];if(!row)throw Error('Missing Run '+id);
 const before=await runs.events(row.owner_user_id,id);await writeFile(out+'/'+id+'-before-cancel.json',JSON.stringify({run:row,events:before},null,2)+'\n',{mode:0o600});
 const result=await runs.cancel(row.owner_user_id,id);const after=await runs.events(row.owner_user_id,id);
 report.push({id,status:result.status,beforeEvents:before.length,afterEvents:after.length,cancellationEvents:after.filter(e=>['run.cancelled','run.cancellation_requested'].includes(e.type))});}
 const remaining=await state.records.find('runs',{status:'running'});await writeFile(out+'/cancel-old-runs.json',JSON.stringify({checkedAt:new Date().toISOString(),results:report,remainingActive:remaining.map(r=>r.id)},null,2)+'\n');console.log(JSON.stringify({results:report.map(({id,status})=>({id,status})),remainingActive:remaining.map(r=>r.id)},null,2));
}finally{await state.close();await skillDb.close();}
