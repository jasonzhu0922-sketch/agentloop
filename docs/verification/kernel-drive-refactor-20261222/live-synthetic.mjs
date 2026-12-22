import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
const repo = process.cwd();
const dir = join(repo, 'docs/verification/kernel-drive-refactor-20261222');
const candidate = (await readFile(join(dir,'candidate-path.txt'),'utf8')).trim();
const { createDefaultResolver } = await import(pathToFileURL(join(candidate,'packages/agentloop-resolver-default/dist/index.js')));
const { createDefaultPlanner } = await import(pathToFileURL(join(candidate,'packages/agentloop-planner-default/dist/index.js')));
try { process.loadEnvFile(join(repo,'apps/agentloop-multi-runtime/.env')); } catch {}
const raw = JSON.parse(await readFile(join(repo,'apps/agentloop-multi-runtime/config/llm-providers.json'),'utf8'));
// No retry changes to running hosts. Synthetic requests have an explicit local ceiling.
for (const item of [...Object.values(raw.providers ?? {}), ...Object.values(raw.models ?? {})]) {
  item.maxAttempts=1; item.timeoutMs=30000;
}
const tasks=[
 {name:'conversation', input:'只回复数字：37 加 58 等于多少？', check: output => output.trim()==='95'},
 {name:'marker_reply', input:'只回复以下文本，不添加其他内容：SYNTHETIC-CHECK-42', check: output => output.trim()==='SYNTHETIC-CHECK-42'},
 {name:'file', input:'请新建并交付 answer.txt，文件正文必须逐字为：SYNTHETIC-CHECK-42', file:'answer.txt', content:'SYNTHETIC-CHECK-42'},
];
const all=[];
const resultName = process.env.AGENTLOOP_SYNTHETIC_RESULT ?? 'live-frozen-results.json';
const versions=(process.env.AGENTLOOP_SYNTHETIC_VERSIONS ?? 'baseline,candidate').split(',');
if(versions.some(version=>!['baseline','candidate'].includes(version)))throw Error('invalid synthetic version');
for(const version of versions) {
 const {RunService,AppDatabase,SkillService,LlmProviderRegistry,OPEN_WORK_POLICY}=await import(pathToFileURL(join(candidate,version==='baseline'?'baseline-kernel/dist/index.js':'packages/agentloop/dist/index.js')));
 const registry=LlmProviderRegistry.fromJson(JSON.stringify(raw), "synthetic-verification", process.env);
 for(const task of tasks){
  const workspace=await mkdtemp(join(tmpdir(),'drive-live-synthetic-'));
  const db=new AppDatabase(':memory:');
  let runs,run;
  const start=Date.now();
  try{
   runs=new RunService({database:db,skills:new SkillService(db),workspaceRoot:workspace,
    decisions:{resolver:createDefaultResolver(),planner:createDefaultPlanner(),workPolicy:OPEN_WORK_POLICY},
    modelFactory:retry=>registry.create(undefined,retry),assessmentMode:'auto_approve',promptLayout:'history-prefix-v1',
    allowDirectWorkspaceCommands:false,maxSteps:6,executionLimits:{maxRounds:2,maxPlanningCalls:8,maxStepExecutions:8}});
   run=await runs.executeConversation('synthetic-owner',task.input);
   const events=await runs.events('synthetic-owner',run.id);
   const requests=events.filter(e=>e.type==='model.request.completed');
   const files=(await runs.processArtifacts('synthetic-owner',run.id)).filter(x=>x.registration);
   let passed=run.status==='completed' && (task.check ? task.check(run.output ?? '') : false);
   if(task.file && files.length===1) passed=run.status==='completed' && (await runs.readProcessArtifact('synthetic-owner',run.id,files[0].id)).content.toString()===task.content;
   all.push({version,task:task.name,status:run.status,passed,durationMs:Date.now()-start,requests:requests.length,
    firstValidDecisionMs: (()=>{const e=events.find(e=>e.type==='conversation.turn.resolved');return e ? e.createdAt-start : null;})(),
    firstActionIssuedMs: (()=>{const e=events.find(e=>e.type==='tool.dispatched'||e.type==='tool.started'||e.type==='tool.planned');return e ? e.createdAt-start : null;})(),
    firstDecisionValid: !events.some(e=>e.type==='conversation.turn.resolution_rejected'),
    resolverCorrections: events.filter(e=>e.type==='conversation.turn.resolution_rejected').length,
    firstSuccessfulToolMs: (()=>{const e=events.find(e=>e.type==='tool.result_committed'&&e.data.operationStatus==='succeeded'&&e.data.isError!==true);return e ? e.createdAt-start : null;})(),
    duplicateToolCalls: (()=>{const plans=events.filter(e=>e.type==='tool.planned'&&Object.hasOwn(e.data,'arguments'));const keys=new Map(plans.map(e=>[e.data.toolCallId,JSON.stringify([e.data.toolName,e.data.arguments])]));const done=events.filter(e=>e.type==='tool.completed');if(done.some(e=>!keys.has(e.data.toolCallId)))return null;const values=done.map(e=>keys.get(e.data.toolCallId));return values.length-new Set(values).size;})(),
    requestStages: Object.fromEntries([...new Set(requests.map(e=>e.data.phase??'unknown'))].map(phase=>[phase,requests.filter(e=>(e.data.phase??'unknown')===phase).length])),
    rejections:events.filter(e=>/draft.rejected|resolution_rejected|candidate.rejected/.test(e.type)).length,
    toolCompletions:events.filter(e=>e.type==='tool.completed').length,files:files.length,
    inputTokens:requests.reduce((n,e)=>n+(e.data.usage?.inputTokens ?? 0),0),outputTokens:requests.reduce((n,e)=>n+(e.data.usage?.outputTokens ?? 0),0),
    usageReports:requests.filter(e=>e.data.usage).length});
  }catch(error){ all.push({version,task:task.name,passed:false,durationMs:Date.now()-start,errorCode:error.code ?? 'INTERNAL_ERROR', errorType:error.name, diagnostic: String(error.message).replace(/(?:sk-|Bearer )[A-Za-z0-9_-]+/g,'[redacted]').slice(0,180)}); }
  finally{ await runs?.closeRunEvents(); await db.close(); await rm(workspace,{recursive:true,force:true}); }
  await writeFile(join(dir,resultName),JSON.stringify(all,null,2)+'\n');
  console.log(JSON.stringify(all.at(-1)));
 }
}
