import assert from 'node:assert/strict';
import test from 'node:test';
import {createServer} from 'node:http';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {ComputerExecutor,createCapabilityGrant,ToolRegistry} from '@zhujun/agentloop';
import {AgentBrowserClient,BrowserPlugin} from '../src/index.ts';
const live={skip:!process.env.AGENT_BROWSER_TEST_CHROME,timeout:60000};
async function fixture(t:any){
 let secondHits=0,submitted:any;const receipt=randomUUID();
 const second=createServer((_,res)=>{secondHits++;res.end('<h1>Second origin</h1>');});
 await new Promise<void>(r=>second.listen(0,'127.0.0.1',r));const other=`http://127.0.0.1:${(second.address() as any).port}`;
 const server=createServer(async(req,res)=>{
  res.setHeader('Content-Type','text/html;charset=utf-8');
  if(req.url==='/redirect'){res.writeHead(302,{Location:other});res.end();return;}
  if(req.method==='POST'){let raw='';for await(const chunk of req)raw+=chunk;submitted=Object.fromEntries(new URLSearchParams(raw));res.end(`<h1>Form submitted</h1><output>Received! ${receipt}</output>`);return;}
  res.end(`<form method="post"><label>Name<input name="name"></label><label>Note<textarea name="note"></textarea></label><button>Submit</button></form><a href="${other}">Other</a><button onclick="window.open('${other}')">Popup</button>`);
 });
 await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));const origin=`http://127.0.0.1:${(server.address() as any).port}`;
 t.after(async()=>{for(const s of [server,second]){s.closeAllConnections();await new Promise<void>(r=>s.close(()=>r()));}});
 return{origin,other,receipt,get secondHits(){return secondHits},get submitted(){return submitted}};
}
test('production Vercel session: official guide, real form, JS predicate, PNG and immediate revocation',live,async t=>{
 const f=await fixture(t),root=await mkdtemp(join(tmpdir(),'agent-browser-live-'));
 const client=await AgentBrowserClient.launch({chrome:process.env.AGENT_BROWSER_TEST_CHROME!,headless:true},[]);
 const plugin=new BrowserPlugin('owner',()=>client,async(context,input)=>new ComputerExecutor(context.grant.workspaceRoot!,{fileRevisionScope:context.grant.runId}).writeBinaryFile(input.path,input.bytes));
 t.after(async()=>{await plugin.disable();await rm(root,{recursive:true,force:true});});plugin.enable();await plugin.connect({endpoint:client.endpoint,mode:'dedicated',origins:[]});
 const tools=plugin.tools(),registry=new ToolRegistry(tools),grant=createCapabilityGrant({actorUserId:'owner',runId:'vercel-live',depth:0,workspaceRoot:root,allowedToolNames:tools.map(x=>x.name),allowedSkillIds:[]});let n=0;
 const invoke=async(name:string,args:object)=>await registry.materialize(grant).prepare({id:`call-${++n}`,name,arguments:args}).execute({grant}) as any;
 const command=(command:string,args:string[])=>invoke('browser_command',{command,args});
 const guide=await command('skills',['get','core']);assert.match(JSON.stringify(guide.guide),/agent-browser core/);assert.equal(guide.binding.sessionManagedByRuntime,true);
 await command('open',[f.origin]);const snapshot=await command('snapshot',['-i']);const refs=snapshot.data.refs;
 const ref=(name:string)=>'@'+Object.keys(refs).find(k=>refs[k].name===name)!;
 await command('fill',[ref('Name'),'AGENTLOOP-TEST-001']);await command('fill',[ref('Note'),'浏览器验收']);await command('click',[ref('Submit')]);
 await command('wait',['--fn',"/Received/.test(document.body.innerText)"]);
 const after=await command('snapshot',[]);assert.match(after.data.snapshot,new RegExp(f.receipt));assert.deepEqual(f.submitted,{name:'AGENTLOOP-TEST-001',note:'浏览器验收'});
 assert.deepEqual(after.evidenceReceipt.evidenceKinds.satisfied,['source_summary','source_urls']);
 assert.equal(snapshot.evidenceReceipt.evidenceKinds.satisfied.includes('source_summary'),false);
 const text=await command('get',['text','body']);
 assert.equal(text.evidenceReceipt.sourceRefs[0].url.startsWith(f.origin),true);
 assert.equal(text.evidenceReceipt.sourceRefs[0].characters,text.data.text.length);
 assert.equal(text.untrustedPageContent,true);
 const png=await invoke('browser_screenshot',{path:'form.png'});assert.equal(png.nativeImageProvided,false);assert.equal(png.source.captureScope,'viewport');assert.match(png.revisionId,/^rev_/);assert.deepEqual((await readFile(join(root,'form.png'))).subarray(0,8),Buffer.from('89504e470d0a1a0a','hex'));
 await command('open',[f.other]);assert.match((await command('snapshot',[])).data.snapshot,/Second origin/);
 await plugin.disable();assert.equal(registry.materialize(grant).definitions.length,0);
});
test('exact origin guard blocks direct opens, redirects, clicked links and popup documents before network',live,async t=>{
 const f=await fixture(t),client=await AgentBrowserClient.launch({chrome:process.env.AGENT_BROWSER_TEST_CHROME!,headless:true},[f.origin]);t.after(()=>client.close());
 const command=(command:string,args:string[])=>client.request('command',{command,args}) as Promise<any>;
 await command('open',[f.origin]);
 await assert.rejects(command('open',[f.other]),/browser_origin_not_authorized/);await assert.rejects(command('tab',['new',f.other]),/browser_origin_not_authorized/);
 for(const url of ['file:///etc/hosts','chrome://settings','data:text/html,test'])await assert.rejects(command('open',[url]),/browser_origin_not_authorized/);
 await assert.rejects(command('open',[f.origin+'/redirect']),/browser_command_failed|browser_origin_not_authorized/);assert.equal(f.secondHits,0);
 await command('open',[f.origin]);let snapshot=await command('snapshot',['-i']);let refs=snapshot.data.refs;
 let ref='@'+Object.keys(refs).find(k=>refs[k].name==='Other');
 await command('click',[ref]).catch(e=>{assert.match(e.message,/browser_command_failed|browser_origin_not_authorized/);});assert.equal(f.secondHits,0);
 await command('open',[f.origin]);snapshot=await command('snapshot',['-i']);refs=snapshot.data.refs;ref='@'+Object.keys(refs).find(k=>refs[k].name==='Popup');
 await command('click',[ref]).catch(e=>{assert.match(e.message,/browser_command_failed|browser_origin_not_authorized/);});
 await command('get',['url']).catch(e=>{assert.match(e.message,/browser_origin_not_authorized/);});assert.equal(f.secondHits,0);
 await command('open',[f.origin]);assert.equal((await command('get',['url'])).data.url,f.origin+'/');
});
