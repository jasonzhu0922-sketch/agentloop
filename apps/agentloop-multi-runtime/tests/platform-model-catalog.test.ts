import { catalogGeneration } from "../agents/design-agent/runtime/services.ts";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import test from "node:test";
import { AppDatabase, PgConnection, runtimePersistence, type ModelInvocation } from "@zhujun/agentloop";
import { AgentRegistry } from "../src/platform/registry.ts";
import { ControlPlaneStore } from "../src/router/persistence/control-plane-store.ts";
import { ModelCatalogService } from "../src/router/models/model-catalog-service.ts";
import { RouterModelCatalog } from "../src/runtime-host/service/router-model-catalog.ts";
import { createRuntimeServices } from "../src/router/composition/runtime-services.ts";
import { createRuntimeHostHttpServer } from "../src/runtime-host/api/runtime-host-api.ts";
import { createRouterHttpServer } from "../src/router/api/router-api.ts";
import { platformAdminRequest } from "../src/router/admin/service/platform-admin-service.ts";
import { IdentityService } from "@zhujun/agentloop-identity";
import { RouterService } from "../src/router/service/router-service.ts";
import { executionScope } from "../src/platform/contracts.ts";
async function listen(server: Server) { server.listen(0, "127.0.0.1"); await once(server, "listening"); return `http://127.0.0.1:${(server.address() as any).port}`; }
async function close(server: Server) { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); }
const config = (baseUrl = "https://synthetic.invalid/v1") => ({ defaultProvider: "synthetic", defaultModelKey: "fixture", providers: { synthetic: { kind: "openai-compatible", baseUrl, apiKeyEnv: "SYNTHETIC_KEY", defaultModel: "fixture", protocol: "chat-completions" } }, models: { fixture: { providerKey: "synthetic", providerModel: "fixture", displayName: "合成模型", contextWindowTokens: 32000, maxOutputTokens: 1024 } } });

test("model catalogs retain immutable revisions, encrypt secrets, reject concurrent edits and use current credentials for old revisions", async () => {
 const db=new AppDatabase(":memory:"),registry=new AgentRegistry(db);const store=new ControlPlaneStore(db,registry);await store.ready();
 try{
 const models=new ModelCatalogService(db,registry,Buffer.alloc(32,9));
 await models.seed(config(),{SYNTHETIC_KEY:"synthetic-secret-one"});
 let snapshot=await models.adminSnapshot();assert.equal(snapshot.revision,1);assert.ok(!JSON.stringify(snapshot).includes("synthetic-secret-one"));assert.ok(!JSON.stringify(await registry.list("model-credential")).includes("synthetic-secret-one"));
 await assert.rejects(models.save({expectedRevision:0,configuration:config()},"admin"),/revision_conflict/);
 const next=config();(next.models as any).second={...next.models.fixture,providerModel:"second",displayName:"第二模型"};
 await models.save({expectedRevision:1,configuration:next},"admin");
 assert.equal((await models.forHost(1)).configuration.models.second,undefined);assert.ok((await models.forHost()).configuration.models.second);
 await assert.rejects(models.save({expectedRevision:2,configuration:config("https://changed.invalid/v1")},"admin"),/semantics_immutable/);
 await assert.rejects(models.save({expectedRevision:2,configuration:{...next,models:{...next.models,fixture:{...next.models.fixture,promptLayout:"history-prefix-v1"}}}},"admin"),/runtime_owned/);
 await models.save({expectedRevision:2,configuration:next,credentials:{synthetic:"synthetic-secret-two"}},"admin");
 assert.equal((await models.forHost(1)).credentials.SYNTHETIC_KEY,"synthetic-secret-two");
 const reopened=new ModelCatalogService(db,registry,Buffer.alloc(32,9));assert.equal((await reopened.adminSnapshot()).revision,3);
 await assert.rejects(new ModelCatalogService(db,registry,Buffer.alloc(32,8)).forHost(),/credential_unavailable/);
 const collision=structuredClone(next);(collision.providers as any).other={...collision.providers.synthetic,baseUrl:"https://other.invalid/v1"};
 await assert.rejects(models.save({expectedRevision:3,configuration:collision},"admin"),/credential_environment_collision/);
 const limited=await models.forHost(2,["second"]);assert.deepEqual(Object.keys(limited.configuration.models),["second"]);
 }finally{await db.close();}
});

test("model management rejects users and wrong Host identities before access; scoped Hosts share the platform catalog and retain Run revisions", async t=>{
 const db=new AppDatabase(":memory:"),accounts=new AppDatabase(":memory:"),registry=new AgentRegistry(db),store=new ControlPlaneStore(db,registry);await store.ready();
 const models=new ModelCatalogService(db,registry,Buffer.alloc(32,1));await models.seed(config(),{SYNTHETIC_KEY:"synthetic-only-secret"});
 const identity=new IdentityService(accounts),admin=await identity.register("model-admin@example.test","synthetic-password-1234"),user=await identity.register("model-user@example.test","synthetic-password-1234");
 const deployment={agentId:"example",releaseId:"r1",runtimeId:"private-host",storageDomainId:"private",protocolVersion:2 as const,endpoint:"http://host.invalid",serviceTokenEnv:"PRIVATE_TOKEN",modelKeys:["fixture"],capabilities:["image"]};
 await registry.registerAgent({schema:"agentloop.agentManifest/v1",agentId:"example",displayName:"Example",description:"Synthetic",capabilities:["image"]});await registry.registerRelease({schema:"agentloop.agentRelease/v1",agentId:"example",releaseId:"r1",module:{specifier:"fixture",sha256:"1".repeat(64)},kernel:"fixture",skills:"none",python:"none",executionConfig:"fixture",modelKeys:["fixture"],modelCatalogRevision:1});await registry.registerDeployment(deployment);
 const services=createRuntimeServices({deployments:[deployment],environment:{PRIVATE_TOKEN:"synthetic-private-token"},legacyGeneral:true,legacyRuntimeIds:["general"],dispatchToken:"synthetic-general-token",attachmentToken:"synthetic-upload-token",store,registry,models});
 const server=createRouterHttpServer({submit:async()=>{throw Error("unexpected");},assignment:async()=>undefined},{identity,...services.api,platformAdmin:(p,m,path,b)=>platformAdminRequest(registry,p,[admin.principal],m,path,b,undefined,undefined,undefined,models)}),url=await listen(server);
 t.after(async()=>{await close(server);await accounts.close();await db.close();});
 const request=(path:string,token:string,body?:unknown)=>fetch(url+path,{headers:{authorization:`Bearer ${token}`,"content-type":"application/json"},...(body?{method:"POST",body:JSON.stringify(body)}:{})});
 assert.equal((await request("/v1/platform/admin/models",user.token)).status,403);
 assert.equal((await request("/v1/platform/admin/models","synthetic-private-token")).status,401);
 assert.equal((await request("/v1/platform/admin/models",admin.token)).status,200);
 const expanded=config();(expanded.models as any).second={...expanded.models.fixture,providerModel:"second",displayName:"Second"};await models.save({expectedRevision:1,configuration:expanded},"admin");
 const internal="/v1/internal/model-configuration",binding={...executionScope(deployment),runtimeId:deployment.runtimeId,protocolVersion:2 as const};
 assert.equal((await request(internal,user.token,{runtimeId:"general"})).status,403);
 assert.equal((await request(internal,"synthetic-general-token",{runtimeId:"unregistered"})).status,403);
 assert.equal((await request(internal,"synthetic-private-token",{runtimeId:"private-host",binding,revision:2})).status,200);
 assert.equal((await request(internal,"synthetic-private-token",{runtimeId:"private-host",binding:{...binding,agentId:"other"}})).status,403);
 const allowed=await request(internal,"synthetic-private-token",{runtimeId:"private-host",binding});assert.equal(allowed.status,200);const shared=await allowed.json();assert.equal(shared.revision,2);assert.ok(shared.configuration.models.second);
 assert.equal((await request(internal,"synthetic-private-token",{runtimeId:"private-host",binding,revision:1})).status,200);
 await registry.activate('example','r1','test');
 await registry.setUserAgents({tenantId:user.principal.tenantId,userId:user.principal.userId,agentIds:['example']},'test');
 await store.seedRuntimes([{id:deployment.runtimeId,endpoint:deployment.endpoint,profile:'general',capabilities:[],maxConcurrentRuns:2,activeRunCount:0,status:'ready'}]);
 await store.heartbeat({generation:1,sequence:1,instances:[{binding,status:"ready",activeRunCount:0,capabilities:deployment.capabilities}],runtimeId:deployment.runtimeId,status:'ready',activeRunCount:0,queuedRunCount:0,observedAt:Date.now()});
 const router=new RouterService({store,registry,endpointFactory:()=>({models:async()=>[{key:'second',displayName:'Second'}]}) as any});
 assert.deepEqual((await router.models(user.principal.tenantId,user.principal.userId,'example')).map(m=>m.key),['second']);
 const task={tenantId:user.principal.tenantId,ownerUserId:user.principal.userId,agentId:'example',conversationId:'shared-model',clientMessageId:'m',input:'synthetic',requestedModelKey:'second',requiredCapabilities:[],executionTarget:{kind:'cloud_pool' as const},dataPolicy:{mode:'cloud' as const}};
 const assigned=await store.reserve(task,{heartbeatTtlMs:60000,reservationTtlMs:30000});assert.equal(assigned.runtimeId,deployment.runtimeId);
 await assert.rejects(store.reserve({...task,conversationId:'unknown-model',clientMessageId:'m2',requestedModelKey:'unknown'},{heartbeatTtlMs:60000,reservationTtlMs:30000}),/model_not_authorized/);
 const route = "/v1/platform/admin/models/images";
 const create = { action: "save", expectedRevision: 0, displayName: "合成插画", model: "art-v1", baseUrl: "https://art.invalid/v1", apiKey: "image-secret" };
 assert.equal((await request(route, user.token, create)).status, 403);
 const result = await (await request(route, admin.token, create)).json();
 const id = result.models[0].id;
 assert.doesNotMatch(JSON.stringify([result, await models.adminSnapshot(), await registry.list("image-models"), await registry.list("audit")]), /image-secret/);
 assert.equal((await request(route, admin.token, create)).status, 409);
 const bind = { action: "bind", id, agentId: "example", expectedRevision: 1 };
 assert.equal((await request(route, admin.token, { ...bind, agentId: "general-agent" })).status, 400);
 assert.equal((await request(route, admin.token, bind)).status, 200);
 const scoped = await (await request(internal, "synthetic-private-token", { runtimeId: "private-host", binding })).json();
 assert.equal(scoped.imageEnabled, true);
 assert.doesNotMatch(JSON.stringify([scoped, await models.forHost()]), /image-secret|art-v1|art.invalid/);
 const imageExecution = { schema: "agentloop.runtimeDispatch/v2" as const, assignmentId: assigned.id, dispatchKey: assigned.dispatchKey,
   subject: { tenantId: user.principal.tenantId, userId: user.principal.userId }, conversationId: assigned.conversationId, input: "query",
   requestedModelKey: "second", allowDangerousTools: false, resourceRefs: [], binding: assigned.binding! };
 const imageBody = { runtimeId: "private-host", binding, imageExecution };
 const resolveImage = () => request(internal, "synthetic-private-token", imageBody);
 assert.equal((await request(internal, "synthetic-general-token", { ...imageBody, runtimeId: "general" })).status, 403);
 assert.equal((await request(internal, "synthetic-private-token", { ...imageBody, imageExecution: { ...imageExecution, dispatchKey: "fake" } })).status, 403);
 assert.equal((await (await resolveImage()).json()).apiKey, "image-secret");
 assert.equal((await request(route, admin.token, { action: "delete", id, expectedRevision: 2 })).status, 409);
 await assert.rejects(models.images.change({ ...create, id, expectedRevision: 2, baseUrl: "https://other.invalid", apiKey: undefined }, "admin"), /credential_required/);
 const client = new RouterModelCatalog({ routerUrl: url, runtimeId: "private-host", token: "synthetic-private-token", binding, state: runtimePersistence(db), fetchImpl: fetch });
 await client.refresh();
 const image = catalogGeneration(client,{runtimeId:"private-host",state:runtimePersistence(db),executionForRun:async () => imageExecution});
 assert.equal(image.enabled(), true);
 const upstream = t.mock.method(globalThis, "fetch", async (url: string | URL, init: RequestInit) => {
   assert.equal(new Headers(init.headers).get("authorization"), "Bearer image-secret");
   assert.equal(init.redirect, "error");
   if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "unrelated" }] });
   assert.equal(String(url), "https://art.invalid/v1/responses");
   const body = JSON.parse(String(init.body));
   assert.equal(body.model, "art-v1");
   assert.deepEqual(body.tools, [{ type: "image_generation" }]);
   return new Response("synthetic");
 });
 assert.deepEqual(await models.images.probe({ id, expectedRevision: 2 }), { ok: true, listed: false });
 await image.request("fixture", "actor", "ocean", new AbortController().signal);
 assert.equal(upstream.mock.callCount(), 2);
 upstream.mock.restore();
 await assert.rejects(models.images.change({ ...create, expectedRevision: 2, id, protocol: "unknown" }, "admin"), /invalid_image_model_request/);
 await models.images.change({ ...create, expectedRevision: 2, id, apiKey: "rotated", protocol: "seektoken-jobs" }, "admin");
 assert.equal((await resolveImage()).status, 409);
 const jobs = () => request(internal, "synthetic-private-token", { ...imageBody, imageJobs: true });
 const ready = await (await jobs()).json();
 assert.equal(ready.apiKey, "rotated");
 assert.equal(ready.protocol, "seektoken-jobs");
 await registry.setUserAgents({tenantId:user.principal.tenantId,userId:user.principal.userId,agentIds:[]},'test');
 assert.equal((await jobs()).status, 403);
 await models.images.change({ ...bind, expectedRevision: 3, id: null }, "admin");
 await client.refresh();
 assert.equal(image.enabled(), false);
 await assert.rejects(models.images.forExecution("example"), /not_bound/);
 await models.images.change({ action: "delete", id, expectedRevision: 4 }, "admin");
 assert.equal((await models.images.snapshot()).models.length, 0);
 assert.equal((await models.adminSnapshot()).revision, 2);


});

test("Router-distributed model config reaches real provider HTTP, preserves Runtime prompt sections, pins Run revision and rotates credentials", async t=>{
 const calls:any[]=[];
 const provider=createServer(async(req,res)=>{let text="";for await(const chunk of req)text+=chunk;calls.push({path:req.url,authorization:req.headers.authorization,body:JSON.parse(text)});
 if(JSON.parse(text).stream&&!req.url?.endsWith("/responses")){res.setHeader("content-type","text/event-stream");res.end('data: {"choices":[{"index":0,"delta":{"content":"synthetic stream"},"finish_reason":"stop"}],"usage":{"prompt_tokens":7,"completion_tokens":2,"prompt_tokens_details":{"cached_tokens":0}}}\n\ndata: [DONE]\n\n');return;}
 res.setHeader("content-type","application/json");res.end(JSON.stringify(req.url?.endsWith("/responses")?{status:"completed",output_text:"synthetic response"}:{choices:[{finish_reason:"stop",message:{role:"assistant",content:"synthetic response"}}],usage:{prompt_tokens:7,completion_tokens:2,total_tokens:9}}));});
 const upstream=await listen(provider),db=new AppDatabase(":memory:"),registry=new AgentRegistry(db),store=new ControlPlaneStore(db,registry);await store.ready();const models=new ModelCatalogService(db,registry,Buffer.alloc(32,4));await models.seed(config(upstream+"/v1"),{SYNTHETIC_KEY:"synthetic-key-one"});
 const services=createRuntimeServices({deployments:[],environment:{},legacyGeneral:true,legacyRuntimeIds:["general"],dispatchToken:"synthetic-general-token",attachmentToken:"unused",store,registry,models});
 const server=createRouterHttpServer({submit:async()=>{throw Error("unexpected");},assignment:async()=>undefined},services.api),url=await listen(server);
 t.after(async()=>{await close(server);await close(provider);await db.close();});
 const state=runtimePersistence(db),client=new RouterModelCatalog({routerUrl:url,runtimeId:"general",token:"synthetic-general-token",state});await client.refresh();
 const runtimeContext=(revision:number)=>{
   const content=`EXACT SKILL\nCurrent authority revision=${revision}`;
   return {id:`context-${revision}`,phase:"execution" as const,content,promptSections:{schema:"agentloop.runtimePromptSections/v1" as const,legacyContentSha256:createHash("sha256").update(content).digest("hex"),sections:[{key:"runtime.skills",stability:"stable" as const,content:"EXACT SKILL"},{key:"runtime.base",stability:"dynamic" as const,content:`Current authority revision=${revision}`}]}};
 };
 const invocation:ModelInvocation={runId:"synthetic-run",phase:"execution",promptLayout:"history-prefix-v1",systemPrompt:"Fixed rules",systemPromptSections:{schema:"agentloop.runtimePromptSections/v1",legacyContentSha256:createHash("sha256").update("Fixed rules").digest("hex"),sections:[{key:"rules",stability:"stable",content:"Fixed rules"}]},runtimeContext:runtimeContext(1),messages:[{role:"user",content:"synthetic request"}],tools:[]};
 const model=client.create("fixture");const first=await model.complete(invocation);assert.equal(first.content,"synthetic response");assert.equal((first.promptDiagnostics?.attempts?.[0] as any).comparisonAvailable,false);assert.equal(calls[0].authorization,"Bearer synthetic-key-one");assert.equal(calls[0].body.model,"fixture");assert.ok(!Object.hasOwn(calls[0].body,"promptLayout"));
 const next=config(upstream+"/v1");(next.models as any).second={...next.models.fixture,providerModel:"second"};await models.save({expectedRevision:1,configuration:next,credentials:{synthetic:"synthetic-key-two"}},"admin");
 await client.refresh();const compared=await model.complete({...invocation,runtimeContext:runtimeContext(2)});assert.equal(calls.at(-1).authorization,"Bearer synthetic-key-two");
 const diag=compared.promptDiagnostics?.attempts?.[0] as any;assert.equal(diag.comparisonAvailable,true);assert.equal(diag.components.instructions.unchanged,true);assert.equal(diag.components.runtimeState.unchanged,false);
 const separate=await model.complete({...invocation,runId:"separate-run"});assert.equal((separate.promptDiagnostics?.attempts?.[0] as any).comparisonAvailable,false);
 assert.equal(calls[0].body.messages[0].content,calls[1].body.messages[0].content);
 assert.match(calls[0].body.messages[0].content,/EXACT SKILL/);assert.doesNotMatch(calls[0].body.messages[0].content,/revision=/);
 assert.equal(calls[1].body.messages.at(-1).role,"system");assert.match(calls[1].body.messages.at(-1).content,/revision=2/);
 await assert.rejects(model.complete({...invocation,runtimeContext:{...runtimeContext(2),content:"stale"}}));
 const observation=(await state.records.find("runtime_observations",{scope:"platform.run-model-catalog/v1",id:"synthetic-run"}))[0];assert.equal(JSON.parse(observation.payload_json).revision,1);
 const restart=new RouterModelCatalog({routerUrl:url,runtimeId:"general",token:"synthetic-general-token",state});await restart.refresh();await restart.create("fixture").complete(invocation);assert.equal(calls.at(-1).body.model,"fixture");
 await restart.create("second").complete({...invocation,runId:"new-run"});assert.equal(calls.at(-1).body.model,"second");
 assert.equal(JSON.parse((await state.records.find("runtime_observations",{scope:"platform.run-model-catalog/v1",id:"new-run"}))[0].payload_json).revision,2);
 const responses=structuredClone(next);(responses.models as any).responses={...responses.models.fixture,protocol:"responses"};
 await models.save({expectedRevision:2,configuration:responses},"admin");await restart.refresh();
 await restart.create("responses").complete({...invocation,runId:"responses-run"});
 const wire=calls.at(-1).body;assert.match(wire.instructions,/Fixed rules/);assert.match(wire.instructions,/EXACT SKILL/);assert.doesNotMatch(wire.instructions,/revision=/);
 assert.ok(["system","developer"].includes(wire.input.at(-1).role));assert.match(JSON.stringify(wire.input.at(-1).content),/revision=1/);
 assert.equal(wire.promptLayout,undefined);
 // The Host's model-proxy HTTP path must use the same durable central adapter as Kernel Runs.
 const removed=structuredClone(responses);delete (removed.models as any).fixture;removed.defaultModelKey="second";
 await models.save({expectedRevision:3,configuration:removed},"admin");await restart.refresh();
 const host=createRuntimeHostHttpServer({} as never,{dispatchToken:"synthetic-proxy-token",providers:()=>restart,refresh:async()=>{await restart.refresh();}}),hostUrl=await listen(host);t.after(()=>close(host));
 const proxied=await fetch(hostUrl+"/v1/model-completions",{method:"POST",headers:{authorization:"Bearer synthetic-proxy-token","content-type":"application/json"},body:JSON.stringify({modelKey:"fixture",invocation})});
 assert.equal(proxied.status,200);const records=(await proxied.text()).trim().split("\n").map(line=>JSON.parse(line));
 assert.equal(records.at(-1).type,"result");assert.equal(records.at(-1).response.content,"synthetic stream");assert.equal(records.at(-1).response.usage.cacheReadInputTokens,0);
 assert.equal(calls.at(-1).body.model,"fixture");assert.equal(calls.at(-1).authorization,"Bearer synthetic-key-two");assert.equal(calls.at(-1).body.messages.at(-1).role,"system");
});


test("PostgreSQL serializes concurrent catalog updates and retains encrypted old revisions after reopen", {skip: !process.env.PLATFORM_MODEL_TEST_DATABASE_URL}, async t=>{
 const url=process.env.PLATFORM_MODEL_TEST_DATABASE_URL!;assert.match(new URL(url).pathname,/_test$/);
 const admin=await PgConnection.create(url),schema="model_catalog_"+randomUUID().replaceAll("-","");
 await admin.exec(`CREATE SCHEMA ${schema}`);
 t.after(async()=>{await admin.exec(`DROP SCHEMA ${schema} CASCADE`);await admin.close();});
 const db=await PgConnection.create({connectionString:url,options:`-c search_path=${schema}`,max:4});t.after(()=>db.close());
 const registry=new AgentRegistry(db);await db.exec("CREATE TABLE mr_platform_records(kind TEXT NOT NULL,id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(kind,id))");
 const models=new ModelCatalogService(db,registry,Buffer.alloc(32,5));await models.seed(config(),{SYNTHETIC_KEY:"synthetic-pg-secret"});
 const results=await Promise.allSettled([models.save({expectedRevision:1,configuration:config()},"one"),models.save({expectedRevision:1,configuration:config()},"two")]);
 assert.equal(results.filter(r=>r.status==="fulfilled").length,1);assert.match(String((results.find(r=>r.status==="rejected") as PromiseRejectedResult).reason),/revision_conflict/);
 assert.equal((await models.adminSnapshot()).revision,2);assert.equal((await registry.list("model-catalog-revision")).length,2);
 const reopened=await PgConnection.create({connectionString:url,options:`-c search_path=${schema}`,max:1});
 try{assert.equal((await new ModelCatalogService(reopened,new AgentRegistry(reopened),Buffer.alloc(32,5)).forHost(1)).credentials.SYNTHETIC_KEY,"synthetic-pg-secret");}finally{await reopened.close();}
});
