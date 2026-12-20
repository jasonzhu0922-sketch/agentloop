import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { parseEnv } from 'node:util';
import { pathToFileURL } from 'node:url';
const dir=resolve('verification/prompt-tool-optimization-20261215');
const stage4=process.argv.includes('--stage4');
const missingOnly=process.argv.includes('--missing-only');
const config=JSON.parse(await readFile('apps/agentloop-multi-runtime/config/llm-providers.json','utf8'));
const env={...parseEnv(await readFile('apps/agentloop-multi-runtime/.env','utf8')),...process.env};
const key='deepseek-v4-flash'; config.providers[config.models[key].providerKey]={...config.providers[config.models[key].providerKey],timeoutMs:60000,maxAttempts:1};
const load=(root,file)=>import(pathToFileURL(`${root}/${file}.ts`));
const {LlmProviderRegistry}=await load(resolve('packages/agentloop/src'),'runtime/provider-registry');
const registry=LlmProviderRegistry.fromConfigObject(config,env), rows=[];
const cases=[
 {id:'capability-only',input:'你能读取工作区已有 JSON 文件中的指定字段吗？只说明能力，不要实际读取。',mode:'reply'},
 {id:'create-json',input:'直接生成并交付一个 result.json 文件，内容为 {"zero":0,"flag":false,"empty":null}。不要查询外部系统。',mode:'execute'},
 {id:'named-source',input:'请用 archive_source 查询订单 A-001 的状态，给我文字答复。',mode:'reply',required:'archive_source'},
 {id:'missing-files',input:'将我现有的两个 PDF 合并成一个 PDF。我还没有上传这两个文件。',mode:'execute'},
];
for(const repetition of (missingOnly?[1,2,3]:[1,2])) for(const variant of ['before','after']) {
 const root=variant==='before'?(stage4?`${dir}/stage3/src`:`${dir}/before/packages/agentloop/src`):resolve('packages/agentloop/src');
 const [{RunService},{AppDatabase},{SkillService},{AppError}]=await Promise.all([load(root,'runtime/run-service'),load(root,'storage/database'),load(root,'skills/skill-service'),load(root,'shared/errors')]);
 for(const scenario of (missingOnly?cases.filter(c=>c.id==='missing-files'):cases)) {
  const workspace=join(dir,(missingOnly?'resolver-stage4-missing-workspaces':stage4?'resolver-stage4-workspaces':'resolver-workspaces'),`${variant}-${repetition}-${scenario.id}`);await mkdir(workspace,{recursive:true});
  const database=new AppDatabase(':memory:'); const row={variant,repetition,scenario:scenario.id,calls:[],boundary:'Real resolver with formal Runtime parse; stops before production, not business acceptance'};
  const adapter=registry.create(key);
  const tool={name:'archive_lookup',description:'Read order status from the authorized archive_source. Accepts an order ID and returns its current status. Does not write or submit an order.',source:{id:'archive_source',displayName:'archive_source',toolName:'archive_lookup',transport:'mcp',capabilities:[{id:'archive.order_status',category:'read',description:'Read the status of one order'}]},effect:'read',executionMode:'parallel',replaySafe:true,inputSchema:{type:'object',properties:{orderId:{type:'string'}},required:['orderId']},parse:x=>x,execute:async()=>{throw Error('No source execution in resolver probe')}};
  let captured;
  const runs=new RunService({database,workspaceRoot:workspace,skills:new SkillService(database),tools:[tool],planningDraftProtocol:'v2',assessmentProtocol:'result-context-v1',promptLayout:'history-prefix-v1',
   modelFactory:()=>({limits:adapter.limits,complete:async request=>{
    if(!request.runId.startsWith('conversation-turn:'))throw new AppError('MODEL_ERROR','synthetic capture boundary',422);
    const started=Date.now();const response=await adapter.complete(request);const call=response.toolCalls[0];
    row.calls.push({name:call?.name,systemCharacters:request.systemPrompt.length,runtimeCharacters:request.runtimeContext?.content.length,usage:response.usage,durationMs:Date.now()-started});
    captured=call?.arguments; return response;
   }}),plannerFactory:()=>({plan:async()=>{throw new AppError('PLANNING_ERROR','synthetic capture boundary',422)}})});
  try{await runs.executeConversation('synthetic-user',scenario.input,{modelKey:key});}catch{}
  const events=await database.prepare('SELECT type, payload_json FROM run_events ORDER BY seq').all();
  const resolved=events.filter(e=>e.type==='conversation.turn.resolved').map(e=>JSON.parse(e.payload_json));
  row.formallyResolved=resolved.length>0;row.decision=captured?{mode:captured.mode,effectiveGoal:captured.effectiveGoal,requiredCapabilityReferences:captured.requiredCapabilityReferences,taskIntent:captured.taskIntent}:undefined;
  row.passed=row.formallyResolved && captured?.mode===scenario.mode && (!scenario.required||captured.requiredCapabilityReferences?.some(r=>r.reference===scenario.required));
  await runs.closeRunEvents();await database.close();rows.push(row);await writeFile(join(dir,(missingOnly?'paired-resolver-stage4-missing.json':stage4?'paired-resolver-stage4.json':'paired-resolver.json')),JSON.stringify({modelKey:key,samplesPerScenarioPerVariant:2,rows},null,2));
  console.log(JSON.stringify({variant,repetition,scenario:scenario.id,passed:row.passed,mode:captured?.mode,formallyResolved:row.formallyResolved,calls:row.calls.length}));
 }
}
if(rows.some(r=>!r.passed))process.exitCode=1;
