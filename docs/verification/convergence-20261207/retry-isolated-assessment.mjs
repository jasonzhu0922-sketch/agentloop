import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import * as api from '../../../packages/agentloop/dist/index.js';
const root=process.cwd();
process.loadEnvFile(path.join(root,'apps/agentloop-multi-runtime/.env'));
const config=JSON.parse(fs.readFileSync(path.join(root,'apps/agentloop-multi-runtime/config/llm-providers.json'),'utf8'));
for(const p of Object.values(config.providers)){p.maxAttempts=1;p.timeoutMs=60000;}
const registry=api.LlmProviderRegistry.fromConfigObject(config);
const out=process.argv[2];
if(!out?.startsWith('/private/tmp/convergence-live-')) throw Error('Isolated run directory required');
const database=new api.AppDatabase(path.join(out,'state.sqlite'));
const skills=new api.SkillService(database,{skillPackageRoots:[path.join(root,'packages/agentloop-skills/skills/pptx')]});
await skills.syncSkillDirectories();
const service=new api.RunService({database,skills,workspaceRoot:path.join(out,'workspace'),sourceStorageRoot:path.join(out,'sources'),
 timeZone:'Asia/Shanghai',promptLayout:'history-prefix-v1',planningDraftProtocol:'v2',stepCandidateControl:true,maxSteps:30,maxPlanningTurns:8,
 computerExecutableAliases:{node:process.execPath,python3:'/Users/zhujun/.pyenv/versions/3.12.8/bin/python3'},
 modelFactory:()=>registry.create('deepseek-v4-flash'),defaultModelKey:'deepseek-v4-flash',modelKeys:registry.modelKeys(),
 assessmentMode:'model',practiceProfileCatalog:JSON.parse(fs.readFileSync(path.join(root,'apps/agentloop-multi-runtime/config/practice-profiles.json'))),
 runEventLogSink:line=>fs.appendFileSync(path.join(out,'runtime.log'),line+'\n')});
try {
 const original=JSON.parse(fs.readFileSync(path.join(out,'summary.json')));
 const start=Date.now();
 const run=await service.retryAssessment('convergence-verification',original.runId);
 const events=await service.events('convergence-verification',run.id);
 fs.writeFileSync(path.join(out,'retry-events.json'),JSON.stringify(events));
 const summary={runId:run.id,status:run.status,output:run.output,elapsedMs:Date.now()-start,
 requests:events.filter(e=>e.type==='model.request.completed').slice(original.modelRequests).map(e=>({phase:e.data.phase,input:e.data.usage?.inputTokens})),
 newTools:events.filter(e=>e.type==='tool.completed'&&e.seq>754).map(e=>e.data.toolName),
 tail:events.slice(-8).map(e=>({seq:e.seq,type:e.type}))};
 fs.writeFileSync(path.join(out,'retry-summary.json'),JSON.stringify(summary,null,2));console.log(JSON.stringify(summary));
}finally{await service.closeRunEvents();await database.close();}
