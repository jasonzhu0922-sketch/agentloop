import {readFileSync,mkdirSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {parseEnv} from 'node:util';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {mock} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import assert from 'node:assert/strict';
import {AppDatabase,RunService,SkillService,LlmProviderRegistry,SqliteConnection,loadMcpToolsFromConfig} from '@zhujun/agentloop';
const [id,label]=process.argv.slice(2);
const root=join(import.meta.dirname,label+'-'+id);
mkdirSync(root);
const dir=resolve('apps/agentloop-multi-runtime');
const registry=LlmProviderRegistry.fromConfigObject(JSON.parse(readFileSync(dir+'/config/llm-providers.json')),parseEnv(readFileSync(dir+'/.env','utf8')));
const key='deepseek-v4-flash';
const goal='基于给定的两项预算和实际数编写一段简短经营分析，列明各项差额、总差额和是否超预算。单位万元。甲预算40，实际47，乙预算30，实际25。不能推测原因。仅在对话中回答。';
const save=(run,extra={})=>{
 const card={id,runId:run.id,status:run.status,output:run.output,error:run.errorCode,...extra};
 writeFileSync(join(root,'summary.json'),JSON.stringify(card,null,2));
 console.log(JSON.stringify(card).slice(0,630));
};
if(id==='desktop'){
 const {startDesktop}=await import('../../apps/agentloop-desktop/src/application.ts');
 const {fixtureAuth}=await import('../../apps/agentloop-desktop/tests/fixtures/auth.ts');
 const skills=join(root,'skills');mkdirSync(skills);
 const options={mode:'development',dataDirectory:join(root,'runtime'),cloudAuth:fixtureAuth(),models:{modelKeys:()=>['test'],create:()=>registry.create(key)},bundledSkillDirectories:[skills],openBrowser:false};
 let app;
 const open=async()=>{
   app=await startDesktop(options);assert.ok(!app.existing);
   const origin=app.origin;
   const auth=await fetch(origin+'/api/auth/login',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({email:'test@example.test',password:'fixture-password-only'})});
   const cookie=auth.headers.get('set-cookie').split(';')[0],csrf=(await auth.json()).csrfToken;
   return async (p,data)=>{const r=await fetch(origin+'/api/'+p,{method:data?'POST':'GET',headers:{Cookie:cookie,Origin:origin,'Content-Type':'application/json','X-Desktop-CSRF':csrf},body:data?JSON.stringify(data):undefined});assert.equal(r.status,200);return r.json()};
 };
 try{
 let call=await open();
 let {run}=await call('runs',{requestId:randomUUID(),modelKey:'local:test',input:goal});
 for(let i=0;i<400 && run.status==='running';i++){await delay(300);run=(await call('runs/'+run.id)).run;}
 await app.close();app=undefined;call=await open();
 const after=(await call('runs/'+run.id)).run;
 assert.equal(after.output,run.output);assert.equal(after.status,run.status);save(run,{reopened:true});
 }finally{await app?.close()}
}else if(id==='data'){
 process.chdir('../data-agent');
 const {createDataAgent}=await import('../../../data-agent/src/agent.ts');
 const {mcpQueryFixture}=await import('../../../data-agent/tests/support/mcp-query.ts');
 const fixture=mcpQueryFixture({mock},undefined,{mcp_roles:[{id:'value',role:'measure',candidate_indices:[0],total_candidates:1,next_offset:null}]});
 const agent=await createDataAgent({connection:new SqliteConnection(join(root,'runtime.sqlite')),fileDirectory:join(root,'files'),skillRoot:resolve('skills/data-analysis'),python:'python3',assessmentMode:'model',stepMaxTurns:12,modelFactory:()=>registry.create(key),modelKeys:['fixture'],defaultModelKey:'fixture'});
 try{
 agent.setScenarios([{id:'demo',name:'demo'}]);
 const run=await agent.start({input:'查出当前场景的样本值。先做语义发现，再准备查询上下文并执行只读查询。回答实际查询结果。',scenarioId:'demo',requestId:randomUUID(),conversationId:randomUUID(),modelKey:'fixture'});
 await agent.runs.whenRunIdle(run.id);
 const owner=agent.ownerForScenario('demo'),events=await agent.runs.events(owner,run.id);
 save(await agent.runs.get(owner,run.id),{executions:fixture.executions.length,sql:fixture.executions.map(e=>e.request.sql),calls:events.filter(e=>e.type==='tool.planned').map(e=>e.data.toolName)});
 }finally{await agent.close();mock.restoreAll()}
}else{
 const db=new AppDatabase(join(root,'runtime.sqlite'));
 const server=createServer(async(req,res)=>{
 let body='';for await(const block of req)body+=block;
 if(!body){res.writeHead(405).end();return}
 const q=JSON.parse(body);if(!q.id&&q.id!==0){res.writeHead(202).end();return}
 const result=q.method==='initialize'?{protocolVersion:q.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'local',version:'1'}}:
 q.method==='tools/list'?{tools:['stock_lookup','address_lookup'].map(name=>({name,description:name==='stock_lookup'?'按 sku 读取库存和计量单位':'按 sku 读取地址',inputSchema:{type:'object',required:['sku'],properties:{sku:{type:'string'}}}}))}:
 {content:[{type:'text',text:JSON.stringify({sku:q.params.arguments.sku,quantity:67,unit:'箱'})}]};
 if(q.method==='tools/call')calls.push([q.params.name,q.params.arguments.sku]);
 res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id:q.id,result}));
 });
 const calls=[];let opts={},input=goal;
 try{
 if(id==='mcp'){
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const loaded=await loadMcpToolsFromConfig({servers:[{key:'warehouse',displayName:'库存服务',transport:'http',trust:'trusted',url:'http://127.0.0.1:'+server.address().port+'/mcp',
 operationCapabilities:['stock_lookup','address_lookup'].map(toolName=>({toolName,capabilities:[{id:'warehouse.'+toolName,category:'data',description:toolName,sourceKinds:['api'],producesEvidenceKinds:['source_summary']}]}))}]});
 assert.equal(loaded.tools.length,2);
 opts={tools:loaded.tools,skills:new SkillService(db),modelFactory:()=>registry.create(key)};
 input='只用库存服务的 stock_lookup 查询 SKU-9 的数量与计量单位，直接回答实际库存。';
 }else{
 const report=(await import('../../apps/agentloop-multi-runtime/agents/report-agent/module.mjs')).default;
 const {withAgentPlanningKnowledge}=await import('../../apps/agentloop-multi-runtime/src/platform/module-contributions.ts');
 const domain=await report.prepare({moduleConfig:{python:dir+'/data/report-runtime-python/bin/python'}});
 const skills=new SkillService(db,{...domain.skillOptions,packageStoreRoot:join(root,'skills')});await skills.refreshSkillDirectory();
 const available=await skills.resolveForConversation('sample');
 opts={...domain.runOptions,skills,skillInvocationBindings:available.map(s=>({skillId:s.id,packageHash:s.package.packageHash,mode:'named-actions'})),modelFactory:()=>withAgentPlanningKnowledge(registry.create(key),domain.planningKnowledge)};
 }
 const runs=new RunService({...opts,database:db,workspaceRoot:root,promptLayout:'history-prefix-v1',assessmentMode:'model',maxSteps:10});
 const r=await runs.startConversation('sample',input,{modelKey:key,allowDangerousTools:false});
 for(let i=0;i<300;i++){await delay(400);const run=await runs.get('sample',r.id);if(run.status!=='running'||await runs.currentHumanLoop('sample',r.id)){save(run,{calls});break;}}
 }finally{server.close();await db.close()}
}
