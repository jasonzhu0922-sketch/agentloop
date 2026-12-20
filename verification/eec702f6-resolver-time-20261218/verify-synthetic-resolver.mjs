import assert from "node:assert/strict";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { parseEnv } from "node:util";
import { pathToFileURL } from "node:url";
const root = resolve(import.meta.dirname);
const {RunService, AppDatabase, SkillService, LlmProviderRegistry, AppError} = await import(pathToFileURL(join(root,"candidate/dist/index.js")).href);
const env={...parseEnv(await readFile("apps/agentloop-multi-runtime/.env","utf8")),...process.env};
const response=await fetch("http://127.0.0.1:8788/v1/internal/model-configuration",{method:"POST",headers:{authorization:`Bearer ${env.RUNTIME_DISPATCH_TOKEN}`,"content-type":"application/json"},body:JSON.stringify({runtimeId:"general-01"}),signal:AbortSignal.timeout(10000)});
assert.ok(response.ok);
const models=await response.json(),key="deepseek-v4-flash";
assert.ok(models.configuration.models[key]);
const registry=LlmProviderRegistry.fromConfigObject(models.configuration,models.credentials);
const output=join(root,"live-synthetic-resolver-v5");await mkdir(output,{recursive:false});
const db=new AppDatabase(join(output,"runtime.sqlite"));
const csv=Buffer.from("所属小组,绩效月份,自评总分,最终得分\n甲组,2026-10,90,88\n甲组,2026-11,92,89\n乙组,2026-10,96,95\n乙组,2026-11,97,96\n");
const filename="2026年7月至11月合成绩效清单.csv";
const cases=[
 {id:"implicit-attachment",input:"分析一下附件的绩效评价情况。要注意分组打分差异",check:r=>{assert.equal(r.temporalScope,undefined);assert.equal(r.recurringTime,undefined);assert.equal(r.pendingTemporalRequirements?.length??0,0);}},
 {id:"named-attachment",input:`分析附件《${filename}》的绩效评价情况，注意分组打分差异。`,check:r=>{assert.equal(r.temporalScope,undefined);assert.equal(r.pendingTemporalRequirements?.length??0,0);}},
 {id:"explicit-month",input:"分析附件中2026年10月的绩效评价，注意分组打分差异，只保留该月。",check:r=>{if(r.temporalScope){assert.equal(r.temporalScope.startInclusive,"2026-09-30T16:00:00.000Z");assert.equal(r.temporalScope.endExclusive,"2026-10-31T16:00:00.000Z");}
   else assert.ok(r.pendingTemporalRequirements?.some(item=>item.expression.includes("2026年10月"))||r.userConstraints.some(item=>item.includes("2026年10月")));
   assert.ok(r.userConstraints.some(item=>item.includes("2026年10月")));}},
 {id:"recurrence",input:"分析附件的绩效评价，核查每周一的打分记录，注意分组差异。",check:r=>{assert.equal(r.temporalScope,undefined);assert.ok(r.recurringTime?.expression.includes("每周一")||r.userConstraints.some(q=>q.includes("每周一")));}},
 {id:"domain-period",input:"分析附件本财年的绩效评价，按公司的财年定义处理，注意分组差异。",check:r=>{assert.equal(r.temporalScope,undefined);assert.ok((r.pendingTemporalRequirements?.length??0)>0||r.userConstraints.some(q=>q.includes("财年")));}},
];
const reports=[];
try{
 for(const scenario of cases){
  await mkdir(join(output,scenario.id),{recursive:true});
  let resolved;
  const runs=new RunService({database:db,skills:new SkillService(db),workspaceRoot:join(output,scenario.id),
   modelFactory:()=>{ const model=registry.create(key); return { ...model, limits:model.limits,
     complete: async request=>{ if(!request.runId.startsWith("conversation-turn:")) throw new AppError("PLANNING_ERROR","Synthetic probe stops after resolution",422); return model.complete(request); } }; },defaultModelKey:key,promptLayout:"history-prefix-v1",timeZone:"Asia/Shanghai",
   plannerFactory:()=>({plan:async task=>{resolved=task.canonicalState.intent.turnResolution;throw new AppError("PLANNING_ERROR","Synthetic resolver verification stops before any execution",422);}})});
  const source=await runs.uploadSource("synthetic-verification",{originalName:filename,mimeType:"text/csv",content:csv});
  let error;try{await runs.executeConversation("synthetic-verification",scenario.input,{sourceIds:[source.id],allowDangerousTools:false,modelKey:key});}catch(e){error=e;}
  const row=await db.prepare("SELECT id FROM runs ORDER BY created_at DESC LIMIT 1").get();
  const events=await runs.events("synthetic-verification",row.id);
  const canonical=await db.prepare("SELECT state_json FROM canonical_run_states WHERE run_id=?").get(row.id);
  resolved??=canonical ? JSON.parse(canonical.state_json).intent.turnResolution : undefined;
  const requests=events.filter(e=>e.type==="model.request.completed");
  let passed=false,failure;
  try{assert.ok(resolved,"resolver did not reach the intentional pre-execution stop");scenario.check(resolved);passed=true;}catch(e){failure=e.message;}
  const report={id:scenario.id,runId:row.id,passed,failure,modelRequests:requests.length,rejections:events.filter(e=>e.type==="conversation.turn.resolution_rejected").map(e=>({seq:e.seq,feedback:e.data.feedback})),
   inputTokens:requests.reduce((n,e)=>n+(e.data.usage?.inputTokens??0),0),resolution:resolved};
  reports.push(report);process.stdout.write(JSON.stringify({id:report.id,passed,modelRequests:report.modelRequests,failure})+"\n");
 }
 await writeFile(join(output,"results.json"),JSON.stringify({boundary:"Synthetic metadata-only Resolver live calls; execution intentionally stopped before any Tool or business delivery. No private input, integration Tools or dangerous execution.",providerModel:models.configuration.models[key].providerModel,cases:reports},null,2));
 assert.ok(reports.every(r=>r.passed),"one or more synthetic decisions failed");
}finally{await db.close();}
