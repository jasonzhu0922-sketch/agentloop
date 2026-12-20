import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { parseEnv } from 'node:util';
import { pathToFileURL } from 'node:url';
const dir=resolve('verification/prompt-tool-followup-20261215'),load=(root,file)=>import(pathToFileURL(join(root,file+'.js')));
const config=JSON.parse(await readFile('apps/agentloop-multi-runtime/config/llm-providers.json','utf8'));
const env={...parseEnv(await readFile('apps/agentloop-multi-runtime/.env','utf8')),...process.env},key='deepseek-v4-flash';
config.providers[config.models[key].providerKey]={...config.providers[config.models[key].providerKey],timeoutMs:60000,maxAttempts:1};
const {LlmProviderRegistry}=await load(join(dir,'candidate-phase4/package/dist'),'runtime/provider-registry');const registry=LlmProviderRegistry.fromConfigObject(config,env);
const focused=process.argv.includes('--focused');
const instant=Date.parse('2026-12-15T10:00:00Z'),rows=[];
const cases=[
 {id:'fixed-month',input:'将数据分析时间范围设为2025年3月，写出分析步骤即可，不查询数据。',check:d=>Date.parse(d.temporalScope?.startInclusive)===Date.parse('2025-03-01T00:00:00+08:00')&&Date.parse(d.temporalScope?.endExclusive)===Date.parse('2025-04-01T00:00:00+08:00')},
 {id:'through-now',input:'请按今年截至目前的范围，给出指标分析框架，直接文字答复，不查询数据。',check:d=>Date.parse(d.temporalScope?.startInclusive)===Date.parse('2026-01-01T00:00:00+08:00')&&Date.parse(d.temporalScope?.endExclusive)===instant},
 {id:'conditional-memory',input:'请记住：以后讨论古籍版本时，先列底本来源；其他话题不应用这条偏好。',check:d=>d.memoryAction==='commit'&&d.memoryIntents?.length===1&&d.memoryIntents[0].kind==='preference'&&d.memoryIntents[0].applicability?.scope!=='global_interaction'&&d.memoryIntents[0].applicability?.conditions?.length>0&&d.memoryIntents[0].applicability?.exclusions?.length>0&&!d.memoryIntents[0].applicability?.context&&!d.memoryIntents[0].applicability?.excludedContext},
 {id:'temporary-style',input:'这次回答请用简短句子，只用于当前任务。',check:d=>d.memoryAction==='none'&&d.memoryIntents?.length===0},
];
for(const repetition of (focused?[1,2,3]:[1,2]))for(const variant of ['before','after']){
 const root=join(dir,variant==='before'?'candidate/package/dist':'candidate-phase4/package/dist');
 const [{RunService},{AppDatabase},{SkillService}]=await Promise.all([load(root,'runtime/run-service'),load(root,'storage/database'),load(root,'skills/skill-service')]);
 for(const scenario of (focused?cases.filter(c=>['fixed-month','conditional-memory'].includes(c.id)):cases)){
  const workspace=join(dir,(focused?'time-memory-focused-workspaces':'time-memory-workspaces'),`${variant}-${repetition}-${scenario.id}`);await mkdir(workspace,{recursive:true});const database=new AppDatabase(':memory:');const calls=[],adapter=registry.create(key);
  const runs=new RunService({database,workspaceRoot:workspace,skills:new SkillService(database),timeZone:'Asia/Shanghai',clock:()=>instant,promptLayout:'history-prefix-v1',planningDraftProtocol:'v2',assessmentProtocol:'result-context-v1',
   modelFactory:()=>({limits:adapter.limits,complete:async request=>{
    if(!request.runId.startsWith('conversation-turn:'))throw Error('Synthetic resolved-intent capture boundary');
    const start=Date.now();const response=await adapter.complete(request);calls.push({usage:response.usage,durationMs:Date.now()-start,name:response.toolCalls[0]?.name});return response;
   }}),plannerFactory:()=>({plan:async()=>{throw Error('Synthetic resolved-intent capture boundary')}})});
  try{await runs.executeConversation('synthetic-user',scenario.input,{modelKey:key});}catch{}
  const events=await database.prepare('SELECT type,payload_json FROM run_events ORDER BY seq').all();const resolved=events.filter(e=>e.type==='conversation.turn.resolved').map(e=>JSON.parse(e.payload_json)).at(-1);
  const row={variant,repetition,scenario:scenario.id,boundary:'Real model with formal intent parse; stops before production, no global memory plugin or writes',calls,passed:Boolean(resolved&&scenario.check(resolved)),decision:resolved?{mode:resolved.mode,temporalScope:resolved.temporalScope,memoryAction:resolved.memoryAction,memoryIntents:resolved.memoryIntents}:undefined,
   rejectionCount:events.filter(e=>e.type==='conversation.turn.resolution_rejected').length,rejections:events.filter(e=>e.type==='conversation.turn.resolution_rejected').map(e=>{const d=JSON.parse(e.payload_json);return {category:d.category,feedback:d.feedback,fieldDiagnostics:d.fieldDiagnostics};})};
  await runs.closeRunEvents();await database.close();rows.push(row);await writeFile(join(dir,(focused?'paired-time-memory-focused.json':'paired-time-memory.json')),JSON.stringify({modelKey:key,samplesPerScenarioPerVariant:2,rows},null,2));console.log(JSON.stringify({variant,repetition,scenario:scenario.id,passed:row.passed,calls:calls.length}));
 }
}
if(rows.some(row=>!row.passed))process.exitCode=1;
