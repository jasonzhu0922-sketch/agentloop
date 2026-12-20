import { writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { AppDatabase } from '../../packages/agentloop/src/storage/database.ts';
import { RunService } from '../../packages/agentloop/src/runtime/run-service.ts';
import { SkillService } from '../../packages/agentloop/src/skills/skill-service.ts';
import { OpenAICompatibleModel, ResponsesModel } from '../../packages/agentloop/src/runtime/models.ts';
import { singleStepTestPlanner, approvingTestAssessor, TEST_MODEL_LIMITS } from '../../packages/agentloop/tests/runtime-test-helpers.ts';
const clean=(v,kind='schema')=>Array.isArray(v)?v.map(x=>clean(x,kind)):v&&typeof v==='object'?Object.fromEntries(Object.entries(v).filter(([k,x])=>kind!=='schema'||k!=='description'||typeof x!=='string').map(([k,x])=>[k,kind==='raw'?x:['properties','$defs','definitions','patternProperties'].includes(k)?Object.fromEntries(Object.entries(x).map(([name,schema])=>[name,clean(schema)])):['const','enum','default','examples'].includes(k)?x:clean(x)])):v;
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const rows=[];
for(const [protocol,Model] of [['chat',OpenAICompatibleModel],['responses',ResponsesModel]])for(const layout of ['legacy','stable-prefix-v1','history-prefix-v1'])for(const history of [false,true]){
 const root=await mkdtemp(join(tmpdir(),'tool-contract-wire-')),database=new AppDatabase(':memory:');let body;
 const skills=new SkillService(database),clock=()=>Date.parse('2026-12-16T04:00:00Z');
 let conversationId;
 if(history){const seed=new RunService({database,skills,workspaceRoot:root,clock,planningDraftProtocol:'v2',modelFactory:()=>({limits:TEST_MODEL_LIMITS,complete:async()=>({content:'Prior accepted synthetic reference.',finishReason:'stop',toolCalls:[]})}),plannerFactory:singleStepTestPlanner,assessorFactory:approvingTestAssessor});const run=await seed.execute('owner','Archive reference');conversationId=run.conversationId;await seed.closeRunEvents();}
 const fetch=globalThis.fetch;globalThis.fetch=async(_url,init)=>{body=JSON.parse(String(init.body));throw Error('Synthetic HTTP capture before network');};
 const model=new Model({model:'fixture',baseUrl:'https://tool-contract.example.test/v1',apiKey:'fixture',contextWindowTokens:128000,maxOutputTokens:4096,maxAttempts:1});
 const runs=new RunService({database,skills,workspaceRoot:root,clock,modelFactory:()=>model,planningDraftProtocol:'v2',promptLayout:layout});
 try{await runs.executeConversation('owner','Explain the supplied reference briefly.',conversationId?{conversationId}:{});}catch{}
 finally{globalThis.fetch=fetch;await runs.closeRunEvents();await database.close();await rm(root,{recursive:true,force:true});}
 if(!body)throw Error('No HTTP request captured');
 const messages=body.messages??body.input??[];
 rows.push({protocol,layout,history,requestCharacters:JSON.stringify(body).length,toolCharacters:JSON.stringify(body.tools).length,toolSchemaHash:hash(clean(body.tools)),roles:messages.map(m=>m.role??m.type),runtimeLayoutLeaked:Object.hasOwn(body,'promptLayout')||Object.hasOwn(body,'promptSections')});
}
await writeFile(process.argv[2],JSON.stringify(rows,null,2));console.log(JSON.stringify(rows.map(({toolSchemaHash,...row})=>row)));
