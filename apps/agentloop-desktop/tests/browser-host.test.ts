import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm, chmod, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createCapabilityGrant, ToolRegistry } from '@zhujun/agentloop';
import { DesktopBrowserHost } from '../src/browser/browser-host.ts';
import { startDesktop } from '../src/application.ts';
import { fixtureAuth } from './fixtures/auth.ts';
import { modelPort } from '../../../packages/agentloop-local-runtime/tests/fixtures/models.ts';
async function writableTree(root:string):Promise<void>{ await chmod(root,0o700);for(const entry of await readdir(root,{withFileTypes:true}))if(entry.isDirectory())await writableTree(join(root,entry.name)); }
test('Desktop browser settings persist in the account database without starting an optional component', async t=>{
 const root=await mkdtemp(join(tmpdir(),'desktop-browser-settings-'));let host=new DesktopBrowserHost(root,'owner');
 t.after(async()=>{await host.close();await rm(root,{recursive:true,force:true});});
 assert.equal(host.view().enabled,false);assert.deepEqual(host.contribution('runtime').tools,[]);
 await host.save({enabled:true,origins:[],revision:0});assert.deepEqual(host.view().origins,[]);assert.equal(host.view().connected,false);assert.equal(host.view().componentAvailable,false);
 await assert.rejects(host.connect(),/browser_component_unavailable/);await assert.rejects(host.save({enabled:false,origins:[],revision:0}),/browser_settings_stale/);
 await host.close();host=new DesktopBrowserHost(root,'owner');assert.equal(host.view().enabled,true);assert.deepEqual(host.view().origins,[]);assert.equal(host.view().connected,false);assert.equal(host.contribution('runtime').tools.length,0);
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
 response=await call('/api/browser',{enabled:true,origins:[],revision:0});assert.equal(response.status,200);assert.deepEqual((await response.json()).origins,[]);
 response=await call('/api/browser/connect',{});assert.equal(response.status,409);assert.equal((await response.json()).error,'browser_component_unavailable');
 assert.equal((await call('/api/runtimes')).status,200);
 assert.equal((await call('/api/browser',{enabled:false,origins:[],revision:1})).status,200);
 assert.equal((await call('/api/auth/logout',{})).status,200);assert.equal((await call('/api/browser')).status,401);
});
test('real Desktop reconnects after scope changes and never revives previously captured tools', {timeout:30000,skip:!process.env.AGENT_BROWSER_TEST_CHROME},async t=>{
 const root=await mkdtemp(join(tmpdir(),'desktop-browser-live-'));
 const server=createServer((_req,res)=>res.end('<title>Desktop browser local fixture</title>'));
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const origin=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
 const host=new DesktopBrowserHost(root,'owner',{chrome:process.env.AGENT_BROWSER_TEST_CHROME!,headless:true});
 t.after(async()=>{await host.close();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});});
 const connected=await host.save({enabled:true,origins:[],revision:0});assert.equal(connected.connected,true);
 const contribution=host.contribution('runtime'),registry=new ToolRegistry(contribution.tools),g=createCapabilityGrant({actorUserId:'owner',runId:'desktop-browser-test-run',depth:0,workspaceRoot:root,allowedToolNames:contribution.tools.map(t=>t.name),allowedSkillIds:[]});
 const call=registry.materialize(g).prepare({id:'desktop-browser-tab',name:'browser_command',arguments:{command:'open',args:[origin]}});const result=await call.execute({grant:g}) as any;assert.ok(result.data.targetId);
 const updating=host.save({enabled:true,origins:[origin],revision:1});assert.equal(registry.materialize(g).definitions.length,0);await updating;
 const snapshots=await contribution.capabilitySnapshots!();assert.equal(snapshots[0]!.sources[0]!.state,'loaded_for_runtime');
 assert.equal(registry.materialize(g).definitions.length,0);
 const restricted=contribution,restrictedRegistry=new ToolRegistry(restricted.tools);
 assert.ok(restricted.tools.length);
 await assert.rejects(restrictedRegistry.materialize(g).prepare({id:'blocked-origin',name:'browser_command',arguments:{command:'open',args:['http://127.0.0.1:1']}}).execute({grant:g}),/browser_origin_not_authorized/);
 const stopping=host.save({enabled:false,origins:[],revision:2});assert.equal(restrictedRegistry.materialize(g).definitions.length,0);await stopping;
 await host.save({enabled:true,origins:[],revision:3});
 assert.equal(registry.materialize(g).definitions.length,0);assert.equal(restrictedRegistry.materialize(g).definitions.length,0);assert.ok(host.contribution('reenabled-runtime').tools.length);
});

for (const saved of [false,true]) test(saved
 ? 'Desktop exports a large saved browser Result through the authorized bundle after navigation'
 : 'Desktop binds a rendered observation to a downloadable spreadsheet', {timeout:60000,skip:!process.env.AGENT_BROWSER_TEST_CHROME}, async t=>{
 const {LocalRuntimeFactory}=await import('@zhujun/agentloop-local-runtime/host');
 const {conversationDecisionArguments}=await import('../../../packages/agentloop/tests/fixtures/conversation-decision.ts');
 const {execFileSync}=await import('node:child_process');
 const {createHash}=await import('node:crypto');
 const root=await mkdtemp(join(tmpdir(),'desktop-observation-'));
 await mkdir(join(root,'skills'));
 const host=new DesktopBrowserHost(root,'owner',{chrome:process.env.AGENT_BROWSER_TEST_CHROME!,headless:true});
 let loads=0;
 const page=createServer((request,response)=>{
  response.setHeader('Content-Type','text/html;charset=utf-8');
  if(request.url==='/next')return response.end('<pre>Other 99 +0 +0%</pre>');
  if(request.url==='/')loads++;
  if(saved)response.write('<body><!--'+'x'.repeat(1_020_000)+'-->');
  response.end('<pre id="rows">Loading</pre><script>setTimeout(()=>document.querySelector("pre").textContent="East 10 -2 -12.5%\\nWest 20 +1 +5%\\nEast 10 -2 -12.5%",100)</script>');
 });
 await new Promise<void>(done=>page.listen(0,'127.0.0.1',done));
 const origin='http://127.0.0.1:'+(page.address() as {port:number}).port;
 let runtime:Awaited<ReturnType<InstanceType<typeof LocalRuntimeFactory>['create']>>|undefined;
 t.after(async()=>{page.closeAllConnections();page.close();await runtime?.close?.();await runtime?.database.close();await host.close();await writableTree(root);await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});});
 const goal='从 '+origin+' 获取页面展示的所有条目，按名称去重，将名称、数值、变化、百分比、来源及采集时间保存为一个 Excel 文件。';
 let turn=0, observedAt='', selectedId='', inlineText='', inlineUrl='';
 const model:import('@zhujun/agentloop').ModelAdapter={limits:{contextWindowTokens:128000,maxOutputTokens:8192},async complete(input){
  const call=(name:string,args:unknown)=>({content:'',finishReason:'tool_calls' as const,toolCalls:[{id:name+'-'+turn,name,arguments:args}]});
  const control=input.tools.find(tool=>tool.name==='submit_first_decision'||tool.name==='resolve_conversation_turn');
  if(control)return call(control.name,conversationDecisionArguments(input,{mode:'execute',relation:'new_goal',inputs:[],effectiveGoal:goal,evidenceStrategy:'source_grounded',userConstraints:[],memoryAction:'none',memoryIntents:[],requiredCapabilityReferences:[],taskIntent:{operation:'analysis',fileRequests:[{targetId:'sheet',requestQuote:goal,purpose:goal,kind:'spreadsheet',format:'xlsx'}]},skillIds:['discovered:agent-browser'],capabilityIds:['browser_observe','browser_interact']}));
  if(input.tools.some(tool=>tool.name==='submit_review'))return call('submit_review',{findings:[]});
  turn++;
  if(turn===1)return call('browser_command',{command:'open',args:[origin]});
  if(turn===2)return call('browser_command',{command:'wait',args:['--text','West']});
  if(turn===3)return call('browser_command',{command:'get',args:[saved?'html':'text','body']});
  if(turn===4){
   const message=input.messages.findLast(m=>m.role==='tool' && m.name==='browser_command');
   const observation=JSON.parse((message!.content as string).split('\n\n')[0]!);
   const ref=observation.evidenceReceipt.sourceRefs[0];
   observedAt=ref.observedAt;
   if(saved){
    assert.equal(observation.evidenceReceipt.facts[0].contentPointer,'/data/html');
    assert.ok(observation.omittedToolResult.originalCharacters>1_000_000);
    selectedId=observation.resultRef.resultId;
    assert.ok(input.tools.some(tool=>tool.name==='materialize_result_json'));
    return call('browser_command',{command:'open',args:[origin+'/next']});
   }
   inlineText=observation.data.text;
   inlineUrl=ref.url;
  }
  if(saved && turn===5){
   assert.ok(input.tools.some(tool=>tool.name==='browser_find_html'));
   return call('browser_find_html',{resultId:selectedId,text:'West'});
  }
  if(saved && turn===6){
   const message=input.messages.findLast(m=>m.role==='tool' && m.name==='browser_find_html');
   const found=JSON.parse((message!.content as string).split('\n\n')[0]!);
   assert.equal(found.sourceResultRef.resultId,selectedId);
   assert.equal(found.count,1);
   const anchor=found.matches[0].path.at(-1);
   assert.equal(anchor.id,'rows');
   assert.ok(anchor.characterOffset>1_000_000);
   return call('read_result',{resultId:selectedId,pointer:found.pointer,characterOffset:anchor.characterOffset,characterLimit:64});
  }
  if(saved && turn===7){
   const message=input.messages.findLast(m=>m.role==='tool' && m.name==='read_result');
   assert.match(JSON.parse((message!.content as string).split('\n\n')[0]!).content,/^<pre id="rows">East.*\nWest/);
   return call('materialize_result_json',{resultIds:[selectedId],path:'observations.json'});
  }
  if(turn===(saved?8:4)){
   const content=[
    'import openpyxl',
    ...(saved?[
     'import json, hashlib, re',
     'source, = json.load(open("observations.json"))["sources"]',
     'assert source["sourceResultRef"]["resultId"] == '+JSON.stringify(selectedId),
     'value = source["value"]',
     'ref = value["evidenceReceipt"]["sourceRefs"][0]',
     'html = value["data"]["html"]',
     'assert hashlib.sha256(html.encode()).hexdigest() == ref["sha256"]',
     'rows = re.search(r"<pre[^>]*>(.*?)</pre>", html, re.S).group(1)',
     'url, observed = ref["url"], ref["observedAt"]',
    ]:['rows = '+JSON.stringify(inlineText),'url, observed = '+JSON.stringify(inlineUrl)+', '+JSON.stringify(observedAt)]),
    'book=openpyxl.Workbook()',
    'sheet=book.active',
    'sheet.append(["Name","Value","Change","Rate","Source","Observed"])',
    'for line in dict.fromkeys(rows.splitlines()):',
    '    name,value,delta,rate=line.split()',
    '    sheet.append([name,float(value),float(delta),float(rate[:-1])/100,url,observed])',
    '    sheet.cell(sheet.max_row,4).number_format="0.0%"',
    'book.save("report.xlsx")',
   ].join('\n');
   return call('computer_write_file',{path:'export.py',mode:'create',content});
  }
  if(turn===(saved?9:5))return call('computer_run_command',{command:'python3',args:['export.py'],cwd:'.',outputBindings:[{targetId:'sheet',path:'report.xlsx'}]});
  return {content:'已按名称去重，表格包含页面数值、变化、百分比、来源及采集时间。',finishReason:'stop',toolCalls:[]};
 }};
 const python=execFileSync('python3',['-I','-c','import sys,openpyxl; print(sys.executable)'],{encoding:'utf8'}).trim();
 const factory=new LocalRuntimeFactory({databasePath:join(root,'runtime.db'),skillPackageStoreRoot:join(root,'packages'),models:modelPort(model),computerCommandEnvironment:{RUNTIME_PYTHON:python},environment:{AGENTLOOP_BUNDLED_SKILL_DIRECTORIES:join(root,'skills')},createToolContribution:async(_,results)=>host.contribution('browser-run',results)});
 await host.save({enabled:true,origins:[origin],revision:0});
 runtime=await factory.create({id:'browser-run',displayName:'Browser test',storageKey:'default',isDefault:true},{customSkillDirectories:[],mcpServers:[],integrationEnvironment:{WEB_SEARCH_DISABLED:'1'}},join(root,'workspace'),join(root,'uploads'));
 const started=await runtime.runs.startConversation('owner',goal,{modelKey:'local:test',allowDangerousTools:true});
 await runtime.runs.whenRunIdle(started.id);
 const events=await runtime.runs.events('owner',started.id);
 const diagnostics=()=>JSON.stringify(events.filter(e=>/failed|rejected|error|planned|repair|committed/.test(e.type)).slice(-20).map(e=>[e.type,e.data.toolName,e.data.reason,e.data.message,e.data.error,e.data.evidenceKinds])).slice(-2700);
 assert.ok(events.some(e=>e.type==='runtime.evidence_facts_committed'&&e.data.toolCallId==='browser_command-3'&&(e.data.evidenceKinds as string[]).includes('source_summary')),diagnostics());
 assert.ok(events.some(e=>e.type==='terminal.delivery_committed'),diagnostics());
 if(saved){
  assert.equal(loads,1);
  assert.equal(events.filter(e=>e.type==='tool.completed'&&e.data.toolName==='materialize_result_json').length,1);
 }
 const artifact=(await runtime.runs.processArtifacts('owner',started.id)).find(a=>a.path.endsWith('report.xlsx'));
 assert.ok(artifact?.registration?.versionId,diagnostics());
 const {content}=await runtime.runs.readProcessArtifact('owner',started.id,artifact.id);
 assert.equal(createHash('sha256').update(content).digest('hex'),artifact.sha256);
 await assert.rejects(runtime.runs.readProcessArtifact('another',started.id,artifact.id));
 const rows=JSON.parse(execFileSync(python,['-I','-c','import io,sys,openpyxl,json;print(json.dumps(list(openpyxl.load_workbook(io.BytesIO(sys.stdin.buffer.read()),read_only=True).active.values)))'],{input:content,encoding:'utf8'}));
 assert.ok(Number.isFinite(Date.parse(observedAt)));
 assert.deepEqual(rows.slice(1),[['East',10,-2,-0.125,origin+'/',observedAt],['West',20,1,0.05,origin+'/',observedAt]]);
});

test('Desktop contribution flows through Local Runtime selection, Action/Result and terminal delivery', {timeout:30000,skip:!process.env.AGENT_BROWSER_TEST_CHROME},async t=>{
 const { LocalRuntimeFactory }=await import('@zhujun/agentloop-local-runtime/host');
 const { conversationDecisionArguments }=await import('../../../packages/agentloop/tests/fixtures/conversation-decision.ts');
 const root=await mkdtemp(join(tmpdir(),'desktop-browser-run-'));await mkdir(join(root,'skills'));
 const host=new DesktopBrowserHost(root,'owner',{chrome:process.env.AGENT_BROWSER_TEST_CHROME!,headless:true});
 let runtime:Awaited<ReturnType<InstanceType<typeof LocalRuntimeFactory>['create']>>|undefined,listed=false;
 t.after(async()=>{await runtime?.close?.();await runtime?.database.close();await host.close();await writableTree(root);await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});});

 const goal='列出当前授权的浏览器标签页。';
 const model:import('@zhujun/agentloop').ModelAdapter={limits:{contextWindowTokens:128000,maxOutputTokens:8192},async complete(input){
  const call=(name:string,args:unknown)=>({content:'',finishReason:'tool_calls' as const,toolCalls:[{id:name,name,arguments:args}]});
  const control=input.tools.find(tool=>tool.name==='submit_first_decision'||tool.name==='resolve_conversation_turn');
  if(control)return call(control.name,conversationDecisionArguments(input,{mode:'execute',relation:'new_goal',inputs:[],effectiveGoal:goal,evidenceStrategy:'none',userConstraints:[],memoryAction:'none',memoryIntents:[],requiredCapabilityReferences:[],taskIntent:{operation:'answer',fileRequests:[]},skillIds:['discovered:agent-browser'],capabilityIds:['browser_observe']}));
  if(!listed&&input.tools.some(tool=>tool.name==='browser_command')){listed=true;return call('browser_command',{command:'get',args:['url']});}
  if(input.tools.some(tool=>tool.name==='submit_review'))return call('submit_review',{findings:[]});
  return {content:'已读取当前授权浏览器的标签页列表。',finishReason:'stop',toolCalls:[]};
 }};
 const factory=new LocalRuntimeFactory({databasePath:join(root,'runtime.db'),skillPackageStoreRoot:join(root,'packages'),models:modelPort(model),environment:{AGENTLOOP_BUNDLED_SKILL_DIRECTORIES:join(root,'skills')},createToolContribution:async()=>host.contribution('browser-run')});
 runtime=await factory.create({id:'browser-run',displayName:'Browser test',storageKey:'default',isDefault:true},{customSkillDirectories:[],mcpServers:[],integrationEnvironment:{WEB_SEARCH_DISABLED:'1'}},join(root,'workspace'),join(root,'uploads'));
 assert.ok(!runtime.runs.toolCatalog().some(t=>t.name==='browser_command'));
 await host.save({enabled:true,origins:['http://127.0.0.1:41998'],revision:0});
 const before=host.view().revision;
 await host['dedicated']!.close();
 // No UI, no host.connect, no Runtime restart. The Run must await a fresh session.
 const run=await runtime.runs.executeConversation('owner',goal,{modelKey:'local:test'});
 assert.ok(host.view().revision>before);
 assert.equal(listed,true);assert.equal(run.status,'completed',run.errorCode??run.output??'Run incomplete');const events=await runtime.runs.events('owner',run.id);
 assert.ok(events.some(event=>event.type==='tool.completed'&&event.data.toolName==='browser_command'));
 assert.ok(events.some(event=>event.type==='terminal.delivery_committed'));
 assert.ok(!events.some(event=>event.type==='planning.draft.rejected'));
 assert.ok(events.some(event=>event.type==='skill.activated'&&event.data.skillId==='discovered:agent-browser'));
 assert.ok(events.some(event=>event.type==='runtime.capability_snapshot.created'&&(event.data.snapshot as import('@zhujun/agentloop').RuntimeCapabilitySnapshot).sources.some(source=>source.state==='loaded_for_runtime'&&source.capabilities.some(c=>c.id==='browser_screenshot'))));
 await host.disconnect();
 assert.ok(!runtime.runs.toolCatalog().some(t=>t.name==='browser_command'));
});

test('unexpected loss recovers without a Run, while disconnect, logout and disable fence reconnection', {timeout:45000,skip:!process.env.AGENT_BROWSER_TEST_CHROME},async t=>{
 const root=await mkdtemp(join(tmpdir(),'desktop-browser-recovery-'));
 const host=new DesktopBrowserHost(root,'owner',{chrome:process.env.AGENT_BROWSER_TEST_CHROME!,headless:true});
 t.after(async()=>{await host.close();await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});});
 const a=host.contribution('one'),b=host.contribution('two');
 await host.save({enabled:true,origins:[],revision:0});
 const first=host['dedicated']!;
 const registry=new ToolRegistry(a.tools);
 const grant=createCapabilityGrant({actorUserId:'owner',runId:'recovery',depth:0,workspaceRoot:root,allowedToolNames:a.tools.map(t=>t.name),allowedSkillIds:[]});
 assert.equal(registry.materialize(grant).definitions.length,2);
 await first.close();
 assert.equal(registry.materialize(grant).definitions.length,0);
 await t.waitFor(()=>assert.equal(host.view().connected,true),{timeout:12000,interval:100});
 assert.notEqual(host['dedicated'],first);
 assert.equal(registry.materialize(grant).definitions.length,0);
 assert.deepEqual(a.tools.map(t=>t.name),['browser_command','browser_screenshot']);
 assert.equal(b.tools.length,2);
 const server=createServer((req,res)=>{
  res.setHeader('Content-Type','text/html; charset=utf-8');
  const url=new URL(req.url!,'http://localhost');
  if(url.pathname==='/sent'){
   submissions.push(Object.fromEntries(url.searchParams));
   res.end('<h1>Received!</h1>');
  }else res.end('<form action="/sent"><input name="text"><textarea name="note"></textarea><button>Submit</button></form>');
 });
 const submissions:Record<string,string>[]=[];
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(()=>{server.closeAllConnections();server.close();});
 const origin='http://127.0.0.1:'+(server.address() as {port:number}).port;
 const fresh=new ToolRegistry(a.tools).materialize(grant);
 let seq=0;
 const command=(command:string,...args:string[])=>fresh.prepare({id:'action-'+(++seq),name:'browser_command',arguments:{command,args}}).execute({grant});
 await command('open',origin);
 await command('fill','input','AGENTLOOP-TEST-001');
 await command('fill','textarea','这是一次浏览器能力验收测试');
 await command('click','button');
 await command('wait','--text','Received!');
 assert.match(JSON.stringify(await command('snapshot')),/Received!/);
 assert.match(JSON.stringify(await command('get','url')),/\/sent\?/);
 const path='browser-form-check-01.png';
 const receipt=await fresh.prepare({id:'capture',name:'browser_screenshot',arguments:{path}}).execute({grant});
 assert.match(JSON.stringify(receipt),/viewport/);
 assert.equal((await readFile(join(root,path))).subarray(0,8).toString('hex'),'89504e470d0a1a0a');
 const previous=host.view().revision;
 await host['dedicated']!.close();
 await Promise.all([a.prepare!(),b.prepare!(),host.prepare()]);
 assert.equal(host.view().revision,previous+2,'one disconnect and one connect');
 assert.deepEqual(submissions,[{text:'AGENTLOOP-TEST-001',note:'这是一次浏览器能力验收测试'}]);
 await host.disconnect();
 await a.prepare!(); assert.equal(a.tools.length,0);assert.equal(host.view().paused,true);
 await host.connect();assert.equal(b.tools.length,2);
 await host.signOut();await b.prepare!();assert.equal(a.tools.length,0);
 await host.resumeAccount();assert.equal(a.tools.length,2);
 await host['dedicated']!.close();
 const preparing=host.prepare();
 await host.save({enabled:false,origins:[],revision:1});await preparing;
 assert.equal(host.view().connected,false);assert.equal(a.tools.length,0);assert.equal(b.skillPackageRoots?.length,0);
 assert.equal(host['timer'],undefined);
});

test('enabled account preparation precedes Runtime binding and survives host reopen', {timeout:60000,skip:!process.env.AGENT_BROWSER_TEST_CHROME}, async t=>{
 const root=await mkdtemp(join(tmpdir(),'desktop-browser-reopen-'));
 const binding={chrome:process.env.AGENT_BROWSER_TEST_CHROME!,headless:true};
 let host=new DesktopBrowserHost(root,'owner',binding);
 t.after(async()=>{await host.close();await rm(root,{recursive:true,force:true});});
 await host.prepare();assert.equal(host.view().connected,false,'disabled stays disabled');
 await host.save({enabled:true,origins:[],revision:0});await host.prepare();
 let contribution=host.contribution('runtime');assert.deepEqual(contribution.tools.map(t=>t.name),['browser_command','browser_screenshot']);assert.equal(contribution.skillPackageRoots?.length,1);
 await host.close();host=new DesktopBrowserHost(root,'owner',binding);
 assert.equal(host.view().connected,false);await host.prepare();
 contribution=host.contribution('reopened-runtime');assert.equal(host.view().connected,true);assert.equal(host.view().preparationError,undefined);
 assert.ok(contribution.tools.some(t=>t.name==='browser_command'));assert.equal((await contribution.capabilitySnapshots!())[0].sources[0].state,'loaded_for_runtime');
});
test('preparation failure advertises declared unavailable capability without granting tools',async t=>{
 const root=await mkdtemp(join(tmpdir(),'desktop-browser-unavailable-'));const host=new DesktopBrowserHost(root,'owner');
 t.after(async()=>{await host.close();await rm(root,{recursive:true,force:true});});
 await host.save({enabled:true,origins:[],revision:0});await host.prepare();
 assert.equal(host.view().preparationError,'browser_component_unavailable');const contribution=host.contribution('runtime');assert.deepEqual(contribution.tools,[]);
 const source=(await contribution.capabilitySnapshots!())[0].sources[0];assert.equal(source.state,'load_failed');assert.equal(source.unavailableReason,'browser_component_unavailable');assert.ok(source.capabilities.some(c=>c.id==='browser_interact'));
});

test('real account reopen restores enabled browser before managed Runtime creation',{timeout:60000,skip:!process.env.AGENT_BROWSER_TEST_CHROME},async t=>{
 const {DesktopAccountManagers}=await import('../src/accounts/account-managers.ts');
 const root=await mkdtemp(join(tmpdir(),'desktop-account-browser-reopen-')),skills=join(root,'skills');await mkdir(skills);
 const owner='cloud_'+'b'.repeat(64),options={dataDirectory:root,defaultRuntimeId:'desktop-default',models:modelPort(),bundledSkillDirectories:[skills],connectorModules:[],browser:{chrome:process.env.AGENT_BROWSER_TEST_CHROME!,headless:true}};
 let accounts=new DesktopAccountManagers(options);
 t.after(async()=>{await accounts.close();await writableTree(root);await rm(root,{recursive:true,force:true});});
 await accounts.ready();await accounts.forOwner(owner);await accounts.browser(owner).save({enabled:true,origins:[],revision:0});
 await accounts.close();accounts=new DesktopAccountManagers(options);await accounts.ready();const manager=await accounts.forOwner(owner);
 const view=accounts.browser(owner).view();assert.equal(view.connected,true);assert.ok(view.appliedRuntimes.some(r=>r.runtimeId==='desktop-default'&&r.effective));
 const contribution=accounts.browser(owner).contribution('probe');assert.ok(contribution.tools.some(t=>t.name==='browser_command'));assert.equal(contribution.skillPackageRoots?.length,1);
 assert.ok(manager.runtime('desktop-default'));
});
