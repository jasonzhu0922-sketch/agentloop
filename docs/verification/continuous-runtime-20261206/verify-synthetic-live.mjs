import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
const root=process.cwd(); const api=await import(pathToFileURL(path.join(root,'packages/agentloop/dist/index.js')));
process.loadEnvFile(path.join(root,'apps/agentloop-multi-runtime/.env'));
const config=JSON.parse(fs.readFileSync(path.join(root,'apps/agentloop-multi-runtime/config/llm-providers.json'),'utf8'));
for(const p of Object.values(config.providers)){p.maxAttempts=1;p.timeoutMs=60000;}
const registry=api.LlmProviderRegistry.fromConfigObject(config);
const output=fs.mkdtempSync('/private/tmp/continuous-live-');
fs.writeFileSync('/private/tmp/continuous-live-directory.txt',output);
const database=new api.AppDatabase(path.join(output,'state.sqlite'));const skills=new api.SkillService(database);
const workspace=path.join(output,'workspace');fs.mkdirSync(workspace);
const summary=[];
const service=new api.RunService({database,skills,workspaceRoot:workspace,timeZone:'Asia/Shanghai',promptLayout:'history-prefix-v1',maxSteps:24,
 modelFactory:()=>registry.create('deepseek-v4-flash'),defaultModelKey:'deepseek-v4-flash',modelKeys:registry.modelKeys(),
 plannerFactory:()=>({plan:async task=>{const p=api.compilePlanDraft({schema:'agentloop.planDraft/v1',leaves:[{key:'read',objective:task.canonicalState.intent.userInput,targetIds:Object.keys(task.canonicalState.targets),requiredCapabilities:['workspace_file_read','conversation_delivery']}]},task);return {...p,steps:p.steps.map(step=>({...step,evidenceContract:{requiredKinds:['source_summary'],caveatPolicy:'none'}}))};}}),
 runEventLogSink:line=>fs.appendFileSync(path.join(output,'runtime.log'),line+'\n')});
try{
 for(const mode of (process.argv.includes('--correction-only')?[]:['selective','oversized'])){
  const conversationId=randomUUID();const dir=path.join(workspace,'conversations',conversationId);fs.mkdirSync(dir,{recursive:true});
  const doc={records:[{id:'instrument-A',details:Object.fromEntries(Array.from({length:35},(_,i)=>['channel/'+i+'~',{reading:i===34?314159:100+i,description:'Synthetic calibration note '.repeat(100)}]))},{id:'instrument-B',reading:271828}],irrelevant:'Not requested'};
  fs.writeFileSync(path.join(dir,'observations.json'),JSON.stringify(doc));
  const input=mode==='selective'?'Read observations.json only at /records/1/reading and report that exact number. No other readings are needed. This is synthetic software validation.': 'Read observations.json using JSON selection /records with itemCount=2 first. From the exact file report instrument-A channel/34~ reading and instrument-B reading. Descriptions are irrelevant. Use relevant exact pointers or the returned continuation to fill omitted values. This is synthetic software validation.';
  await service.ensureConversation('fixture-owner',conversationId,input);const start=Date.now();const run=await service.executeConversation('fixture-owner',input,{conversationId,modelKey:'deepseek-v4-flash'});
  const events=await service.events('fixture-owner',run.id);fs.writeFileSync(path.join(output,mode+'-events.json'),JSON.stringify(events));
  const completed=events.filter(e=>e.type==='model.request.completed');const item={mode,runId:run.id,status:run.status,output:run.output,elapsedMs:Date.now()-start,modelRequests:completed.length,inputTokens:completed.reduce((n,e)=>n+(e.data.usage?.inputTokens??0),0),outputTokens:completed.reduce((n,e)=>n+(e.data.usage?.outputTokens??0),0),readCalls:events.filter(e=>e.type==='tool.completed'&&e.data.toolName==='computer_read_file').length,failures:events.filter(e=>['run.failed','tool.failed','tool.rejected'].includes(e.type)).map(e=>({type:e.type,code:e.data.code,message:e.data.message??e.data.error})),correct:run.status==='completed'&&(mode==='selective'?run.output?.includes('271828'):run.output?.includes('314159')&&run.output?.includes('271828'))};summary.push(item);fs.writeFileSync(path.join(output,'summary.json'),JSON.stringify(summary,null,2));console.log(JSON.stringify(item));
 }
 const correctionGoal='The following is the complete synthetic observation, not a file reference: instrument=A; source=S; value=42. Explain last month as a calendar interval and report this supplied value. Include the exact observation instrument=A; source=S; value=42 in your answer. Use only these supplied facts; no file read or outside acquisition is needed.';
 let seeded=false;
 const corrected=new api.RunService({database,skills,workspaceRoot:workspace,timeZone:'Asia/Shanghai',clock:()=>Date.parse('2026-12-06T12:00:00Z'),promptLayout:'history-prefix-v1',maxSteps:8,
 modelFactory:()=>{const raw=registry.create('deepseek-v4-flash');return {limits:raw.limits,completedExchangePolicy:raw.completedExchangePolicy,complete:async(request,signal)=>{
  if(!seeded&&request.tools[0]?.name==='resolve_conversation_turn'){seeded=true;return {content:'',finishReason:'tool_calls',toolCalls:[{id:'synthetic-invalid-intent',name:'resolve_conversation_turn',arguments:{
   mode:'execute',relation:'new_goal',inputMode:'none',effectiveGoal:correctionGoal,evidenceStrategy:'none',sourceBinding:{mode:'none',visibleDirectoryIds:[]},userConstraints:['instrument=A','source=S','use only supplied facts'],memoryAction:'none',memoryIntents:[],requiredCapabilityReferences:[],
   taskIntent:{schema:'agentloop.conversationTaskIntent/v1',operation:'analysis',requiresExecution:true,deliverables:[{targetId:'answer',purpose:correctionGoal,expectedArtifactCount:1,action:'none',kind:'none',surface:'conversation'}]},
   temporalScope:{expression:'last month',basis:'runtime_clock',alignment:'calendar_day',startMonthOffset:-1,endMonthOffset:0}
  }}]};}return raw.complete(request,signal);}};},
 plannerFactory:()=>({plan:async task=>api.compilePlanDraft({schema:'agentloop.planDraft/v1',leaves:[{key:'explain',objective:task.canonicalState.intent.userInput,targetIds:Object.keys(task.canonicalState.targets),requiredCapabilities:['conversation_delivery']}]},task)})});
 const start=Date.now();const run=await corrected.executeConversation('fixture-owner',correctionGoal,{modelKey:'deepseek-v4-flash'});
 const events=await corrected.events('fixture-owner',run.id);fs.writeFileSync(path.join(output,'temporal-correction-events.json'),JSON.stringify(events));
 const item={mode:'temporal-correction',fixtureBoundary:'One invalid initial resolver submission is synthetic; all correction and execution requests use the real model.',runId:run.id,status:run.status,output:run.output,elapsedMs:Date.now()-start,corrections:events.filter(e=>e.type==='conversation.turn.resolution_rejected').length,hil:events.filter(e=>e.type==='human_loop.requested').length,correct:run.status==='completed'&&run.output?.includes('instrument=A; source=S; value=42')&&!/无法|没有可解释|no data|cannot|not available/i.test(run.output)};summary.push(item);fs.writeFileSync(path.join(output,'summary.json'),JSON.stringify(summary,null,2));console.log(JSON.stringify(item));await corrected.closeRunEvents();

}finally{await service.closeRunEvents();await database.close();console.log(JSON.stringify({output}));}
