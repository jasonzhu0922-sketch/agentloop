import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import test from "node:test";
import { AppDatabase } from "@zhujun/agentloop";
import { IdentityService } from "@zhujun/agentloop-identity";
import { chromium } from "playwright-core";
import { AgentRegistry } from "../src/platform/registry.ts";
import { ControlPlaneStore } from "../src/router/persistence/control-plane-store.ts";
import { RouterService } from "../src/router/service/router-service.ts";
import { createRouterHttpServer } from "../src/router/api/router-api.ts";
import { createWebServer } from "../web/server.mjs";
const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
test("history delete button removes a terminal conversation through real Router persistence and preserves active work", {skip:!existsSync(chrome)}, async t => {
 const db=new AppDatabase(":memory:"),accounts=new AppDatabase(":memory:");t.after(()=>db.close());t.after(()=>accounts.close());
 const registry=new AgentRegistry(db),store=new ControlPlaneStore(db,registry);await store.ready();
 const identity=new IdentityService(accounts),user=await identity.register("delete@example.test","synthetic-delete-password");
 await store.seedRuntimes([{id:"host",endpoint:"http://host.invalid",profile:"general",capabilities:[],status:"ready",activeRunCount:0,maxConcurrentRuns:4}]);
 await store.heartbeat({runtimeId:"host",status:"ready",activeRunCount:0,queuedRunCount:0,maxConcurrentRuns:4,observedAt:Date.now()});
 for(const id of ["finished","active"]){
 const a=await store.reserve({...user.principal,ownerUserId:user.principal.userId,agentId:"general-agent",conversationId:id,clientMessageId:id,input:id==="finished"?"已完成的合成对话":"执行中的合成对话",requestedModelKey:"fixture",allowDangerousTools:false},{heartbeatTtlMs:15000,reservationTtlMs:30000});
 await store.markAccepted(a.id,id);
 if(id==="finished")await store.observeRun(a.id,{remoteRunId:id,status:"completed",output:"合成回复",finishedAt:Date.now()});
 }
 const router=new RouterService({store,registry,endpointFactory:()=>({dispatch:async()=>{throw Error("unexpected");},models:async()=>[{key:"fixture",displayName:"Fixture"}],getRun:async id=>({remoteRunId:id,status:id==="active"?"running":"completed",output:"合成回复"})})});
 const api=createRouterHttpServer(router,{identity,authorizeConversation:(tenant,user,id,agent)=>store.authorizeConversation(tenant,user,id,agent)});
 api.listen(0,"127.0.0.1");await once(api,"listening");t.after(async()=>{api.closeAllConnections();await new Promise<void>(done=>api.close(()=>done()));});
 const web=createWebServer({routerUpstreamUrl:`http://127.0.0.1:${(api.address() as any).port}`});web.listen(0,"127.0.0.1");await once(web,"listening");t.after(async()=>{web.closeAllConnections();await new Promise<void>(done=>web.close(()=>done()));});
 const browser=await chromium.launch({executablePath:chrome,headless:true});t.after(()=>browser.close());
 const page=await browser.newPage({viewport:{width:1440,height:1000}}),errors:string[]=[],deletions:number[]=[];page.on("pageerror",e=>errors.push(e.message));page.on("response",r=>{if(r.request().method()==="DELETE")deletions.push(r.status());});
 await page.addInitScript(token=>sessionStorage.setItem("agentloop.multi-runtime.auth-token.v1",token),user.token);
 await page.goto(`http://127.0.0.1:${(web.address() as any).port}/app`);
 const finished=page.locator('[data-delete-session="finished"]');await finished.waitFor({state:"attached"});
 await page.locator('.session-wrap').filter({has:finished}).hover();await finished.click();
 await page.waitForFunction(()=>!document.querySelector('[data-delete-session="finished"]'));
 await page.getByRole("status").filter({hasText:"会话已删除"}).waitFor();
 assert.deepEqual(deletions,[204]);assert.equal(await store.conversation(user.principal.tenantId,user.principal.userId,"finished"),undefined);
 const active=page.locator('[data-delete-session="active"]');await page.locator('.session-wrap').filter({has:active}).hover();await active.click();
 await page.getByRole("alert").filter({hasText:"会话仍在执行"}).waitFor();

 const denied=await fetch(`http://127.0.0.1:${(api.address() as any).port}/v1/conversations/active`,{method:"DELETE",headers:{authorization:`Bearer ${user.token}`}});
 assert.equal(denied.status,409);
 assert.ok(await store.conversation(user.principal.tenantId,user.principal.userId,"active"));
 assert.deepEqual(errors,[]);
});
