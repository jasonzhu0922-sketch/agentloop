import assert from "node:assert/strict";
import {readFile,writeFile,mkdir} from "node:fs/promises";
import {join,resolve} from "node:path";
import {parseEnv} from "node:util";
import {pathToFileURL} from "node:url";
const root=resolve(import.meta.dirname),output=join(root,"live-synthetic-itinerary-v3");
await mkdir(output,{recursive:false});
const {RunService,AppDatabase,SkillService,LlmProviderRegistry}=await import(pathToFileURL(join(root,"candidate/dist/index.js")).href);
const env={...parseEnv(await readFile("apps/agentloop-multi-runtime/.env","utf8")),...process.env};
const response=await fetch("http://127.0.0.1:8788/v1/internal/model-configuration",{method:"POST",headers:{authorization:`Bearer ${env.RUNTIME_DISPATCH_TOKEN}`,"content-type":"application/json"},body:JSON.stringify({runtimeId:"general-01"}),signal:AbortSignal.timeout(10000)});
assert.ok(response.ok);const catalog=await response.json(),key="deepseek-v4-flash",registry=LlmProviderRegistry.fromConfigObject(catalog.configuration,catalog.credentials);
const database=new AppDatabase(join(output,"runtime.sqlite"));
const goal='这是合成测试。模板为{"departDate":"2025-01-01","leaveDate":"2025-01-02","returnDate":"2025-01-03","fromCity":"示例城市","toCity":"示例城市","projectNo":"示例项目","amount":"999"}。请将下面说明提取为同结构的JSON：本人2026年12月1日从甲城赴乙城开展设备培训，12月3日晚离开乙城，12月4日返回甲城，项目号DEMO-001。未提供的信息置空，不抄模板，不用工具，直接交付JSON。';
const runs=new RunService({database,skills:new SkillService(database),workspaceRoot:output,modelFactory:()=>registry.create(key),defaultModelKey:key,
  tools:[],assessmentMode:"model",promptLayout:"history-prefix-v1",timeZone:"Asia/Shanghai",maxSteps:6});
try{
 const started=await runs.startConversation("synthetic-itinerary",goal,{modelKey:key,allowDangerousTools:false});
 process.stdout.write(JSON.stringify({event:"started",runId:started.id})+"\n");
 const deadline=Date.now()+150000;
 let run;
 for(;;){run=await runs.get("synthetic-itinerary",started.id);if(["completed","failed","cancelled"].includes(run.status))break;if(Date.now()>deadline)throw new Error("synthetic verification timeout");await new Promise(r=>setTimeout(r,250));}
 const events=await runs.events("synthetic-itinerary",started.id);
 const report={boundary:"Entire synthetic JSON transformation and independent model Assessment; no private records, integration Tools or dangerous execution. Original Run unchanged.",
   runId:run.id,status:run.status,model:catalog.configuration.models[key].providerModel,output:run.output,
   resolverRejections:events.filter(e=>e.type==="conversation.turn.resolution_rejected").map(e=>({seq:e.seq,feedback:e.data.feedback})),
   candidateRejections:events.filter(e=>e.type==="candidate.rejected").map(e=>({seq:e.seq,feedback:e.data.feedback})),
   toolCalls:events.filter(e=>e.type==="tool.planned").map(e=>e.data.toolName),
   requests:events.filter(e=>e.type==="model.request.completed").map(e=>({phase:e.data.phase,purpose:e.data.purpose,inputTokens:e.data.usage?.inputTokens}))};
 await writeFile(join(output,"results.json"),JSON.stringify(report,null,2));
 assert.equal(run.status,"completed");
 const json=JSON.parse(run.output.trim().replace(/^\x60\x60\x60(?:json)?\s*/i,"").replace(/\s*\x60\x60\x60$/,""));
 assert.deepEqual(json,{departDate:"2026-12-01",leaveDate:"2026-12-03",returnDate:"2026-12-04",fromCity:"甲城",toCity:"乙城",projectNo:"DEMO-001",amount:""});
 assert.deepEqual(report.toolCalls,[]);assert.deepEqual(report.resolverRejections,[]);assert.deepEqual(report.candidateRejections,[]);
 process.stdout.write(JSON.stringify({runId:run.id,status:run.status,toolCalls:0,requests:report.requests.length,verified:true})+"\n");
}finally{await database.close();}
