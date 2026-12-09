import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import * as api from '../../../packages/agentloop/dist/index.js';
const root=process.cwd();
process.loadEnvFile(path.join(root,'apps/agentloop-multi-runtime/.env'));
const config=JSON.parse(fs.readFileSync(path.join(root,'apps/agentloop-multi-runtime/config/llm-providers.json'),'utf8'));
for(const p of Object.values(config.providers)){p.maxAttempts=1;p.timeoutMs=60000;}
const registry=api.LlmProviderRegistry.fromConfigObject(config);
const out=fs.mkdtempSync('/private/tmp/convergence-live-');fs.writeFileSync('/private/tmp/convergence-live-directory.txt',out);
fs.mkdirSync(path.join(out,'workspace'));
const database=new api.AppDatabase(path.join(out,'state.sqlite'));
const skills=new api.SkillService(database,{skillPackageRoots:[path.join(root,'packages/agentloop-skills/skills/pptx')]});
await skills.syncSkillDirectories();
const service=new api.RunService({database,skills,workspaceRoot:path.join(out,'workspace'),sourceStorageRoot:path.join(out,'sources'),
 timeZone:'Asia/Shanghai',promptLayout:'history-prefix-v1',planningDraftProtocol:'v2',stepCandidateControl:true,maxSteps:30,maxPlanningTurns:8,
 computerExecutableAliases:{node:process.execPath,python3:'/Users/zhujun/.pyenv/versions/3.12.8/bin/python3'},
 modelFactory:()=>registry.create('deepseek-v4-flash'),defaultModelKey:'deepseek-v4-flash',modelKeys:registry.modelKeys(),
 assessmentMode:'model',practiceProfileCatalog:JSON.parse(fs.readFileSync(path.join(root,'apps/agentloop-multi-runtime/config/practice-profiles.json'))),
 runEventLogSink:line=>fs.appendFileSync(path.join(out,'runtime.log'),line+'\n')});
const mode=process.argv[2]??'presentation';
try {
 const conversationId=randomUUID(); const owner='convergence-verification';
 const source=JSON.parse(fs.readFileSync('/private/tmp/convergence-original-source.json','utf8'));
 const input=mode==='presentation'?'基于设计稿给我搞一个ppt吧，我来推介一下这个游戏':
 '以下是完整的合成观测：instrument=A; source=S; value=42。请解释上一个自然月的日期区间，并报告此观测值。只用这里给定的事实，不需要外部查询。';
 await service.ensureConversation(owner,conversationId,input);
 let sourceIds=[];
 if(mode==='presentation'){
  const content=source.chunks.map(c=>c.content??c.text??'').join('\n');
  if(content.length<4000)throw Error('Original source missing');
  const uploaded=await service.uploadSource(owner,{originalName:source.originalName,mimeType:'text/markdown',content:Buffer.from(content),conversationId});sourceIds=[uploaded.id];
 }
 const start=Date.now();const run=await service.executeConversation(owner,input,{conversationId,sourceIds,modelKey:'deepseek-v4-flash'});
 const events=await service.events(owner,run.id);fs.writeFileSync(path.join(out,'events.json'),JSON.stringify(events));
 const completed=events.filter(e=>e.type==='model.request.completed');const {plan}=await service.plan(owner,run.id);
 const summary={mode,runId:run.id,status:run.status,output:run.output,elapsedMs:Date.now()-start,modelRequests:completed.length,
 inputTokens:completed.reduce((n,e)=>n+(e.data.usage?.inputTokens??0),0),outputTokens:completed.reduce((n,e)=>n+(e.data.usage?.outputTokens??0),0),
 loads:events.filter(e=>e.type==='tool.completed'&&e.data.toolName==='load_skill').length,
 repairs:events.filter(e=>e.type==='run.repairing').length,checkpoints:events.filter(e=>e.type==='loop.artifact_repair_checkpoint').map(e=>e.data),
 candidateControls:events.filter(e=>e.type==='candidate.submitted').length,
 plan:plan?.steps.map(s=>({id:s.id,role:s.role,skillIds:s.skillIds,status:s.status})),
 failures:events.filter(e=>['run.failed','tool.failed','tool.rejected','planning.draft.rejected'].includes(e.type)).map(e=>({type:e.type,code:e.data.code,message:e.data.message??e.data.error??e.data.feedback})),
 entrySha256:createHash('sha256').update(fs.readFileSync(path.join(root,'packages/agentloop/dist/runtime/agent-loop.js'))).digest('hex')};
 fs.writeFileSync(path.join(out,'summary.json'),JSON.stringify(summary,null,2));console.log(JSON.stringify({out,...summary}));
}finally{await service.closeRunEvents();await database.close();}
