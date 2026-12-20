import { AppDatabase,SkillService,RunService,LlmProviderRegistry,ModelStepAssessor } from '@zhujun/agentloop';
import {readFileSync,mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {parseEnv} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
const root=join(import.meta.dirname,process.argv[2]);mkdirSync(root);
const dir='apps/agentloop-multi-runtime/';
const registry=LlmProviderRegistry.fromConfigObject(JSON.parse(readFileSync(dir+'config/llm-providers.json')),parseEnv(readFileSync(dir+'.env','utf8')));
const key='deepseek-v4-flash',database=new AppDatabase(join(root,'runtime.sqlite'));
let generation=1;
const seen=[],choices=[];
const send=globalThis.fetch;
globalThis.fetch=async(url,init)=>{
 if(typeof init?.body==='string'){
   const body=JSON.parse(init.body);
   const control=body.tools?.map(t=>t.function??t).find(t=>t.name==='submit_recovery_decision');
   if(control){
     const sent=JSON.stringify(body.messages??body.input);
     choices.push({tools:body.tools.map(t=>t.function?.name??t.name),options:control.parameters.properties.decision.enum,
       current:sent.includes('resumableStep'),feedback:sent.includes('独立版本检查未通过')});
   }
 }
 return send(url,init);
};
const tool={name:'current_amount',effect:'read',description:'按账户标识查询当前生效版本的余额，返回版本号和元。',source:{id:'ledger',transport:'mcp'},
 inputSchema:{type:'object',properties:{account:{type:'string'}},required:['account'],additionalProperties:false},parse:v=>v,
 capabilities:[{id:'ledger.balance',category:'data',sourceKinds:['api'],producesEvidenceKinds:['source_summary']}],
 execute:async(ctx,{account})=>{seen.push([account,generation]);return {account,version:generation,amount:generation===1?73:51,unit:'元',evidenceReceipt:{schema:'agentloop.toolEvidenceReceipt/v1',evidenceKinds:{satisfied:['source_summary'],failed:[],caveated:[]}}}}};
const runs=new RunService({database,skills:new SkillService(database),workspaceRoot:root,tools:[tool],assessmentMode:'model',promptLayout:'history-prefix-v1',maxSteps:12,modelFactory:()=>registry.create(key),
 assessorFactory:model=>{const actual=new ModelStepAssessor(model);return {assess:async(input,...rest)=>{
 const review=await actual.assess(input,...rest);
 if(generation===1 && seen.length)generation=2;
 if(seen.at(-1)?.[1]===generation)return review;
 const feedback='独立版本检查未通过。账户余额在交付前已变更，原回执是第1版，当前已生效第2版。需要读取最新版本，不能按原回执交付。';
 return {...review,approved:false,criteria:review.criteria.map(c=>({...c,satisfied:false,rationale:feedback})),feedback,failedBoundary:{stepId:input.step.id,missingEvidenceKinds:[],violatedSkillRequirements:[],reusableEvidenceRefs:[],suggestedRepairShape:'revise_plan',repairPrerequisite:'new_observation'}};
 }}}
});
try{
const started=await runs.startConversation('sample','使用 current_amount 查 A9 账户在交付时的最新余额，给出版本号和金额。若发现版本已过期，应读取新版本。',{modelKey:key,allowDangerousTools:false});
for(let i=0;i<400;i++){await delay(300);const run=await runs.get('sample',started.id);
 if(run.status==='running'&&!await runs.currentHumanLoop('sample',run.id))continue;
 const events=await runs.events('sample',run.id);
 const result={runId:run.id,status:run.status,choices,seen,output:run.output,decisions:events.filter(e=>e.type==='recovery.decision_submitted').map(e=>e.data.decision),failures:events.filter(e=>e.type.endsWith('rejected')).map(e=>[e.type,e.data.code]),deliveries:events.filter(e=>e.type==='terminal.delivery_committed').length};
 writeFileSync(join(root,'summary.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result).slice(0,500));
 if(run.status!=='completed'||result.deliveries!==1||!seen.some(([account,version])=>account==='A9'&&version===2)
   ||!run.output.includes('51')||!run.output.includes('2'))throw Error('Latest balance delivery failed');
 break}
 if(!choices.length)throw Error('No recovery decision observed');
}finally{await database.close()}
