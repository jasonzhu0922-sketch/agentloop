import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createCapabilityGrant, ToolRegistry } from '@zhujun/agentloop';
import { DesktopBrowserHost } from '../src/browser/browser-host.ts';
import { startDesktop } from '../src/application.ts';
import { fixtureAuth } from './fixtures/auth.ts';
import { modelPort } from '../../../packages/agentloop-local-runtime/tests/fixtures/models.ts';
test('Desktop browser settings persist in the account database without starting an optional component', async t=>{
 const root=await mkdtemp(join(tmpdir(),'desktop-browser-settings-'));let host=new DesktopBrowserHost(root,'owner');
 t.after(async()=>{await host.close();await rm(root,{recursive:true,force:true});});
 assert.equal(host.view().enabled,false);assert.deepEqual(host.contribution('runtime').tools,[]);
 await host.save({enabled:true,origins:['https://example.test'],revision:0});assert.equal(host.view().connected,false);assert.equal(host.view().componentAvailable,false);
 await assert.rejects(host.connect(),/browser_component_unavailable/);await assert.rejects(host.save({enabled:false,origins:[],revision:0}),/browser_settings_stale/);
 await host.close();host=new DesktopBrowserHost(root,'owner');assert.equal(host.view().enabled,true);assert.equal(host.view().connected,false);assert.equal(host.contribution('runtime').tools.length,0);
 const off=await host.save({enabled:false,origins:[],revision:1});assert.equal(off.enabled,false);
});
test('Desktop HTTP browser API uses authenticated account, CSRF and sanitized component failures',async t=>{
 const root=await mkdtemp(join(tmpdir(),'desktop-browser-http-'));await mkdir(join(root,'skills'));
 const app=await startDesktop({mode:'development',dataDirectory:join(root,'data'),bundledSkillDirectories:[join(root,'skills')],models:modelPort(),cloudAuth:fixtureAuth(),openBrowser:false});assert.equal(app.existing,false);
 t.after(async()=>{if(!app.existing)await app.close();await rm(root,{recursive:true,force:true});});
 const login=await fetch(app.origin+'/api/auth/login',{method:'POST',headers:{Origin:app.origin,'Content-Type':'application/json'},body:JSON.stringify({email:'test@example.test',password:'fixture-only'})});assert.equal(login.status,200);const session=await login.json();const cookie=login.headers.get('set-cookie')!.split(';')[0]!;
 const call=(path:string,body?:unknown)=>fetch(app.origin+path,{method:body===undefined?'GET':'POST',headers:{Cookie:cookie,...(body===undefined?{}:{Origin:app.origin,'Content-Type':'application/json','X-Desktop-CSRF':session.csrfToken})},...(body===undefined?{}:{body:JSON.stringify(body)})});
 assert.equal((await fetch(app.origin+'/api/browser')).status,401);
 let response=await call('/api/browser');assert.equal(response.status,200);assert.equal((await response.json()).enabled,false);
 response=await fetch(app.origin+'/api/browser',{method:'POST',headers:{Cookie:cookie,Origin:app.origin,'Content-Type':'application/json'},body:'{}'});assert.equal(response.status,403);
 response=await call('/api/browser',{enabled:true,origins:['https://example.test'],revision:0});assert.equal(response.status,200);
 response=await call('/api/browser/connect',{});assert.equal(response.status,409);assert.equal((await response.json()).error,'browser_component_unavailable');
 assert.equal((await call('/api/runtimes')).status,200);
 assert.equal((await call('/api/browser',{enabled:false,origins:[],revision:1})).status,200);
 assert.equal((await call('/api/auth/logout',{})).status,200);assert.equal((await call('/api/browser')).status,401);
});
test('real Desktop host contribution revokes old Runtime tools and reconnect requires new contribution', {timeout:30000,skip:!process.env.BROWSER_USE_TEST_PYTHON||!process.env.BROWSER_USE_TEST_CHROME},async t=>{
 const root=await mkdtemp(join(tmpdir(),'desktop-browser-live-'));
 const server=createServer((_req,res)=>res.end('<title>Desktop browser local fixture</title>'));
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const origin=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
 const host=new DesktopBrowserHost(root,'owner',{python:process.env.BROWSER_USE_TEST_PYTHON!,chrome:process.env.BROWSER_USE_TEST_CHROME!,headless:true});
 t.after(async()=>{await host.close();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});});
 await host.save({enabled:true,origins:[origin],revision:0});assert.equal(host.contribution('before-connect').tools.length,0);
 const connected=await host.connect();assert.equal(connected.connected,true);
 const contribution=host.contribution('runtime'),registry=new ToolRegistry(contribution.tools),g=createCapabilityGrant({actorUserId:'owner',runId:'desktop-browser-test-run',depth:0,workspaceRoot:root,allowedToolNames:contribution.tools.map(t=>t.name),allowedSkillIds:[]});
 const call=registry.materialize(g).prepare({id:'desktop-browser-tab',name:'browser_open_tab',arguments:{url:origin}});const result=await call.execute({grant:g}) as any;assert.ok(result.tabRef);
 const stopping=host.save({enabled:false,origins:[],revision:1});assert.equal(registry.materialize(g).definitions.length,0);await stopping;
 const snapshots=await contribution.capabilitySnapshots!();assert.equal(snapshots[0]!.sources[0]!.unavailableReason,'browser_disconnected_or_revoked');
 await host.save({enabled:true,origins:[origin],revision:2});await host.connect();assert.equal(registry.materialize(g).definitions.length,0);assert.ok(host.contribution('new-runtime').tools.length);
});

test('Desktop contribution flows through Local Runtime selection, Action/Result and terminal delivery', {timeout:30000,skip:!process.env.BROWSER_USE_TEST_PYTHON||!process.env.BROWSER_USE_TEST_CHROME},async t=>{
 const { LocalRuntimeFactory }=await import('@zhujun/agentloop-local-runtime/host');
 const { conversationDecisionArguments }=await import('../../../packages/agentloop/tests/fixtures/conversation-decision.ts');
 const root=await mkdtemp(join(tmpdir(),'desktop-browser-run-'));await mkdir(join(root,'skills'));
 const host=new DesktopBrowserHost(root,'owner',{python:process.env.BROWSER_USE_TEST_PYTHON!,chrome:process.env.BROWSER_USE_TEST_CHROME!,headless:true});
 let runtime:Awaited<ReturnType<InstanceType<typeof LocalRuntimeFactory>['create']>>|undefined,listed=false;
 t.after(async()=>{await runtime?.close?.();await runtime?.database.close();await host.close();await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});});
 await host.save({enabled:true,origins:['http://127.0.0.1:41998'],revision:0});await host.connect();
 const goal='列出当前授权的浏览器标签页。';
 const model:import('@zhujun/agentloop').ModelAdapter={limits:{contextWindowTokens:128000,maxOutputTokens:8192},async complete(input){
  const call=(name:string,args:unknown)=>({content:'',finishReason:'tool_calls' as const,toolCalls:[{id:name,name,arguments:args}]});
  const control=input.tools.find(tool=>tool.name==='submit_first_decision'||tool.name==='resolve_conversation_turn');
  if(control)return call(control.name,conversationDecisionArguments(input,{mode:'execute',relation:'new_goal',inputs:[],effectiveGoal:goal,evidenceStrategy:'none',userConstraints:[],memoryAction:'none',memoryIntents:[],requiredCapabilityReferences:[],taskIntent:{operation:'answer',fileRequests:[]},skillIds:[],capabilityIds:['browser_observe']}));
  if(!listed&&input.tools.some(tool=>tool.name==='browser_list_tabs')){listed=true;return call('browser_list_tabs',{});}
  if(input.tools.some(tool=>tool.name==='submit_review'))return call('submit_review',{findings:[]});
  return {content:'已读取当前授权浏览器的标签页列表。',finishReason:'stop',toolCalls:[]};
 }};
 const factory=new LocalRuntimeFactory({databasePath:join(root,'runtime.db'),skillPackageStoreRoot:join(root,'packages'),models:modelPort(model),environment:{AGENTLOOP_BUNDLED_SKILL_DIRECTORIES:join(root,'skills')},createToolContribution:async()=>host.contribution('browser-run')});
 runtime=await factory.create({id:'browser-run',displayName:'Browser test',storageKey:'default',isDefault:true},{customSkillDirectories:[],mcpServers:[],integrationEnvironment:{WEB_SEARCH_DISABLED:'1'}},join(root,'workspace'),join(root,'uploads'));
 const run=await runtime.runs.executeConversation('owner',goal,{modelKey:'local:test'});
 assert.equal(listed,true);assert.equal(run.status,'completed',run.errorCode??run.output??'Run incomplete');const events=await runtime.runs.events('owner',run.id);
 assert.ok(events.some(event=>event.type==='tool.completed'&&event.data.toolName==='browser_list_tabs'));
 assert.ok(events.some(event=>event.type==='terminal.delivery_committed'));
});
