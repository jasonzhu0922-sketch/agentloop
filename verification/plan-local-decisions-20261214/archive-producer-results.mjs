import {readFile,writeFile,readdir} from 'node:fs/promises';
import {parseEnv} from 'node:util';
import {createClient} from '/Users/zhujun/coding/data-agent/node_modules/redis/dist/index.js';
const out='/Users/zhujun/coding/agentloop/verification/plan-local-decisions-20261214/live';
const env=parseEnv(await readFile('/Users/zhujun/coding/data-agent/.env','utf8'));
const c=createClient({url:env.DATA_AGENT_REDIS_URL,socket:{connectTimeout:3000,reconnectStrategy:false}});c.on('error',()=>{});await c.connect();
const prefix=(env.DATA_AGENT_REDIS_STATE_PREFIX??'data-agent:{state-3b9eaa8bad5db509}')+':native-v2';
async function rows(table,column,value){const keys=await c.sMembers(prefix+':i:'+table+':'+column+':'+Buffer.from(JSON.stringify(value)).toString('base64url')+':members');const values=[];for(const key of keys){const s=await c.hGet(key,'data');if(s&&s!=='null'){const r=JSON.parse(s);if(r[column]===value)values.push(r);}}return values;}
try{for(const folder of (await readdir(out)).filter(n=>/^run-\d+-/.test(n))){
 const run=JSON.parse(await readFile(out+'/'+folder+'/run.json','utf8'));
 const results=(await rows('runtime_actions','run_id',run.id)).flatMap(action=>{const result=JSON.parse(action.metadata_json??'{}').runtimeResult;return result?.kind==='tool'?[result]:[];}).sort((a,b)=>a.createdAt-b.createdAt);
 const outcomes=await rows('run_outcomes','run_id',run.id);
 await writeFile(out+'/'+folder+'/producer-results.json',JSON.stringify({basis:'canonical runtime_actions.metadata.runtimeResult and run_outcomes',results,outcomes},null,2)+'\n');
 console.log(JSON.stringify({runId:run.id,status:run.status,toolResults:results.length,outcomes:outcomes.length}));
}}finally{await c.close();}
