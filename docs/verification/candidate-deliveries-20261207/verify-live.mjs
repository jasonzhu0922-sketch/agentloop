import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import * as api from '../../../packages/agentloop/dist/index.js';
const root=process.cwd();
process.loadEnvFile(path.join(root,'apps/agentloop-multi-runtime/.env'));
const config=JSON.parse(fs.readFileSync('apps/agentloop-multi-runtime/config/llm-providers.json','utf8'));
for(const provider of Object.values(config.providers)){provider.maxAttempts=1;provider.timeoutMs=60000;}
const providers=api.LlmProviderRegistry.fromConfigObject(config);
const out=fs.mkdtempSync('/private/tmp/candidate-deliveries-live-');
fs.writeFileSync('/private/tmp/candidate-deliveries-live-directory.txt',out);
fs.mkdirSync(path.join(out,'workspace'));
const db=new api.AppDatabase(path.join(out,'state.sqlite'));
const input='这是合成软件回归测试。请生成三份独立的 UTF-8 纯文本文件并交付：目标 intro 的文件写“项目介绍：星灯邮局”；目标 gameplay 的文件写“玩法：探索、解谜、送信”；目标 status 的文件写“阶段：概念设计”。三个文件内容必须分别准确。文件名可自行选择。';
const targets=[['intro','项目介绍'],['gameplay','玩法'],['status','阶段']];
const service=new api.RunService({database:db,skills:new api.SkillService(db),workspaceRoot:path.join(out,'workspace'),
 assessmentMode:'model',stepCandidateControl:true,planningDraftProtocol:'v2',promptLayout:'history-prefix-v1',allowDirectWorkspaceCommands:true,
 maxSteps:14,enableGoalEvaluationContract:true,modelFactory:()=>{const model=providers.create('deepseek-v4-flash');return {...model,limits:model.limits,complete:async(request,signal)=>{
  if(request.runId.startsWith('conversation-turn:'))return {content:'',finishReason:'tool_calls',toolCalls:[{id:'resolve',name:'resolve_conversation_turn',arguments:{mode:'execute',relation:'new_goal',inputMode:'none',effectiveGoal:input,evidenceStrategy:'none',sourceBinding:{mode:'none',visibleDirectoryIds:[]},userConstraints:[],memoryAction:'none',memoryIntents:[],requiredCapabilityReferences:[],taskIntent:{schema:'agentloop.conversationTaskIntent/v1',operation:'create_artifact',requiresExecution:true,deliverables:targets.map(([targetId,purpose])=>({targetId,purpose,expectedArtifactCount:1,action:'create',kind:'document',format:'txt',surface:'workspace_artifact'}))}}}]};
  const response=await model.complete(request,signal);
  fs.appendFileSync(path.join(out,'provider-responses.jsonl'),JSON.stringify({phase:request.phase,response})+'\n');
  return response;
}};},defaultModelKey:'deepseek-v4-flash',modelKeys:providers.modelKeys(),
 plannerFactory:()=>({plan:async()=>({goal:input,selectedSkillIds:[],steps:[{id:'produce',objective:input,dependencies:[],skillIds:[],targetIds:targets.map(t=>t[0]),
 requiredCapabilities:['workspace_artifact_write'],successCriteria:targets.map(([id,label])=>({id:'content-'+id,targetId:id,description:label+'文件包含用户要求的准确内容',source:'task',verification:'model_judged'}))}]})}),
 computerExecutableAliases:{node:process.execPath},runEventLogSink:line=>fs.appendFileSync(path.join(out,'runtime.log'),line+'\n')});
try{
 const start=Date.now(); const run=await service.executeConversation('synthetic-candidate-verification',input,{allowDangerousTools:true});
 const events=await service.events('synthetic-candidate-verification',run.id);fs.writeFileSync(path.join(out,'events.json'),JSON.stringify(events));
 const artifacts=await service.processArtifacts('synthetic-candidate-verification',run.id);
 const contents=[];for(const artifact of artifacts){const result=await service.readProcessArtifact('synthetic-candidate-verification',run.id,artifact.id);contents.push({path:artifact.path,content:result.content.toString()});}
 const summary={runId:run.id,status:run.status,output:run.output,elapsedMs:Date.now()-start,candidates:events.filter(e=>e.type==='candidate.submitted').map(e=>e.data),
 nextRounds:events.filter(e=>e.type==='round.next.started').length,registrations:events.filter(e=>e.type==='tool.completed'&&e.data.toolName==='register_artifacts').length,
 assessments:events.filter(e=>e.type==='skill.compliance.assessed').map(e=>({approved:e.data.approved,method:e.data.assessmentMethod})),contents,
 failures:events.filter(e=>['candidate.control_rejected','candidate.rejected','run.failed','tool.failed'].includes(e.type)).map(e=>({type:e.type,...e.data})),
 boundary:'Real provider execution and model assessment; fixed synthetic three-target plan. No production data used and no service restarted. Not a full PDF workflow acceptance.'};
 fs.writeFileSync(path.join(out,'summary.json'),JSON.stringify(summary,null,2));console.log(JSON.stringify({out,...summary}));
 assert.equal(run.status,'completed');assert.equal(summary.nextRounds,0);assert.equal(contents.length,3);
}finally{await service.closeRunEvents();await db.close();}
