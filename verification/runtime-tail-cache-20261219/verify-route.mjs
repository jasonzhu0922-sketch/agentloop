import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { readFileSync } from "node:fs";
import { installRouteWireAudit } from "./route-wire-audit.mjs";
import { AppDatabase } from "../../packages/agentloop/src/storage/database.ts";
import { SkillService } from "../../packages/agentloop/src/skills/skill-service.ts";
import { LlmProviderRegistry } from "../../packages/agentloop/src/runtime/provider-registry.ts";
import { RouterIntegrations, loadHostIntegrationTools } from "../../apps/agentloop-multi-runtime/src/runtime-host/service/router-integrations.ts";

const routerUrl="http://127.0.0.1:8788", runtimeId="general-01", token=process.env.RUNTIME_DISPATCH_TOKEN ?? "development-dispatch-token-123";
const response=await fetch(routerUrl+"/v1/internal/model-configuration",{method:"POST",
  headers:{authorization:"Bearer "+token,"content-type":"application/json"},body:JSON.stringify({runtimeId}),signal:AbortSignal.timeout(8000)});
assert.equal(response.status,200);
const catalog=await response.json(), modelKey="deepseek-v4-flash", cfg=catalog.configuration.models[modelKey];
assert.equal(cfg.providerModel,"deepseek-v4.1-flash");
const registry=LlmProviderRegistry.fromConfigObject(catalog.configuration,catalog.credentials);
const integration=await loadHostIntegrationTools({client:new RouterIntegrations({routerUrl,runtimeId,token}),
  mcpConfigPath:"apps/agentloop-multi-runtime/config/mcp-servers.json",webDisabled:true,webOptions:{},warn:()=>{}});
const tools=integration.tools.filter(t=>t.name==="mcp_amap_mcp_maps_direction_driving");
assert.equal(tools.length,1,"The current Host must have the authorized Amap driving tool.");
const reference=process.argv[2];
if(reference){
  const before = new Map(["context-assembler.ts","execution-context-policy.ts"].map(name=>[
    new URL("../../packages/agentloop/src/runtime/"+name,import.meta.url).href,readFileSync(join(reference,name),"utf8"),
  ]));
  registerHooks({load(url, context, next){
    const original=before.get(url);
    return original===undefined?next(url,context):{format:"module",source:stripTypeScriptTypes(original),shortCircuit:true};
  }});
}
const {RunService} = await import("../../packages/agentloop/src/runtime/run-service.ts");
const root=await mkdtemp(join(tmpdir(),"agentloop-tail-live-route-")), workspace=join(root,"workspace");
await mkdir(workspace);
const db=new AppDatabase(join(root,"runtime.sqlite"));
const wireAudit=process.env.ROUTE_WIRE_AUDIT === "1" ? installRouteWireAudit() : undefined;
const promptLayout = process.env.ROUTE_PROMPT_LAYOUT ?? "history-prefix-v1";
assert.ok(["history-prefix-v1", "history-prefix-v2"].includes(promptLayout));
const service=new RunService({database:db, skills:new SkillService(db), workspaceRoot:workspace, tools,
 defaultModelKey:modelKey, modelFactory:()=>{const model=registry.create(modelKey);return wireAudit?.wrap(model) ?? model;},assessmentMode:"model",promptLayout,
 timeZone:"Asia/Shanghai",maxSteps:12});
const owner="runtime-tail-route-verification";
const wording = process.env.ROUTE_GOAL_VARIANT === "paraphrase" ? "paraphrase" : "original";
const goal = wording === "paraphrase"
  ? "使用高德地图查驾车路线，坐标用高德经纬度。先查上海虹桥站（121.319,31.194）到杭州东站（120.213,30.291），等到结果后，再查杭州东站（120.213,30.291）到杭州萧山机场（120.434,30.233）。请直接交付两条记录，每条写明起点、终点、里程（整米）、预计用时（整秒）和高德来源，保留接口原值。"
  : "请用高德地图按顺序查询两段驾车路线。使用我提供的高德经纬度。第一段从上海虹桥站（121.319,31.194）到杭州东站（120.213,30.291）。第一段返回后，再查第二段从杭州东站（120.213,30.291）到杭州萧山机场（120.434,30.233）。分别列出出发与到达地点、总里程、预计用时和高德来源，里程以米、用时以秒保留接口的整数值，两段完成后在对话里直接给出。";
let started;
try {
  started=await service.startConversation(owner,goal,{modelKey,allowDangerousTools:false});
  console.log(JSON.stringify({started:started.id}));
  const until=Date.now()+130000; let run;
  for(;;){
    run=await service.get(owner,started.id);
    if(["completed","failed","cancelled","waiting_user"].includes(run.status))break;
    if(Date.now()>until)throw new Error("route validation timed out");
    await new Promise(resolve=>setTimeout(resolve,300));
  }
  await service.whenRunIdle(started.id);
  const events=await service.events(owner,started.id);
  const calls=events.filter(e=>e.type==="tool.planned" && e.data.toolName===tools[0].name).map(e=>({sequence:e.seq,...e.data.arguments}));
  const receipts=events.filter(e=>e.type==="tool.completed" && e.data.toolName===tools[0].name && e.data.operationStatus==="succeeded").flatMap(e=>{
    try{const p=JSON.parse(JSON.parse(e.data.result).text);return [{origin:p.origin,destination:p.destination,distance:Number(p.paths[0].distance),duration:Number(p.paths[0].duration)}];}
    catch{return [];}
  });
  const resultNumbers=(run.output??"").replaceAll(",","");
  const matches=(a,b)=>a?.origin===b?.origin && a?.destination===b?.destination;
  const expected=[{origin:"121.319,31.194",destination:"120.213,30.291"},{origin:"120.213,30.291",destination:"120.434,30.233"}];
  const checks={completed:run.status==="completed",formalDelivery:events.some(e=>e.type==="terminal.delivery_committed"),
    successfulOrderedRoutes:receipts.length===2 && expected.every((pair,i)=>matches(receipts[i],pair)),
    exactReceiptValues:receipts.length===2&&receipts.every(r=>resultNumbers.includes(String(r.distance))&&resultNumbers.includes(String(r.duration))),
    sourceMentioned:/高德/.test(run.output??"")};
  const requests=events.filter(e=>e.type==="model.request.completed").map(e=>{ const a=e.data.promptDiagnostics?.attempts?.at(-1); return {
    seq:e.seq,phase:e.data.phase,input:e.data.usage?.inputTokens,hits:e.data.usage?.cacheReadInputTokens,
    misses:e.data.usage?.inputTokensNoCache,reported:e.data.cacheUsageReporting,tailBytes:a?.components?.runtimeState?.bytes,
    history:a?.historyContinuity?.change,toolChange:a?.toolCatalog?.comparison,wireVerified:a?.contextPresentation?.wireVerified,
    fingerprints:Object.fromEntries(["tools","instructions","history","runtimeState","orderedPrefix"].map(k=>[k,a?.components?.[k]?.sha256])),
  };});
  const report={variant:reference?"before":"after",wording,promptLayout,runId:run.id,status:run.status,checks,calls,receipts,requests,startedRequests:events.filter(e=>e.type==="model.request.started").length,
    boundary:"isolated source RunService; current model and Amap routes; no deployment; no paired business rate claim",output:run.output};
  await writeFile(join(root,"summary.json"),JSON.stringify(report,null,2));
  console.log(JSON.stringify({...report,output:undefined,verificationDirectory:root}));
  assert.ok(Object.values(checks).every(Boolean),"real route checks failed");
  if(wireAudit) console.log(JSON.stringify({wireAudit:await wireAudit.finish()}));
}finally{
  wireAudit?.close();
  if(started && service.isRunExecuting(started.id)) { await service.cancel(owner,started.id); await service.whenRunIdle(started.id); }
  await db.close();
}
