import {readFileSync,mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {parseEnv} from 'node:util';
import {execFileSync} from 'node:child_process';
import {randomUUID, createHash} from 'node:crypto';
import {runtimePersistence, AppDatabase, LlmProviderRegistry} from '@zhujun/agentloop';
import {createAgentRuntime} from '../../apps/agentloop-multi-runtime/src/platform/runtime-factory.ts';
const [label,count]=process.argv.slice(2);
const root=join(import.meta.dirname,label);
mkdirSync(root);
const content=execFileSync('python3',['-c',`
import sys
from reportlab.pdfgen import canvas
pdf=canvas.Canvas(sys.stdout.buffer,invariant=1)
for page in range(4):
 t=pdf.beginText(36,790)
 t.textLine("Annual field report. Pilot installed 43 sensor stations." if page==0 else "Field log appendix")
 for i in range(42): t.textLine("Test log %03d: temperature sensor calibration followed the standard procedure."%(42*page+i))
 if page==3: t.textLine("FINAL DECISION: suspend expansion until all 17 defective units are replaced.")
 pdf.drawText(t)
 pdf.showPage()
pdf.save()`]);
const hash=x=>createHash('sha256').update(x).digest('hex');
const dir='apps/agentloop-multi-runtime/';
const registry=LlmProviderRegistry.fromConfigObject(JSON.parse(readFileSync(dir+'config/llm-providers.json')),parseEnv(readFileSync(dir+'.env','utf8')));
const key='deepseek-v4-flash', db=new AppDatabase(join(root,'host.sqlite')),state=runtimePersistence(db);
const binding={agentId:'test-agent',releaseId:'r1',runtimeId:'demo-host',storageDomainId:'sample',protocolVersion:2};
const tools=['inventory','customers','products','orders','suppliers','currency','weather','transit','flights'].slice(0,+count).map(name=>({
 name:'lookup_'+name,description:'Look up live '+name+' records by business identifier',effect:'read',source:{id:'catalog',transport:'mcp'},
 inputSchema:{type:'object',properties:{id:{type:'string'}},required:['id']},parse:x=>x,execute:async()=>({found:false}),
 capabilities:[{id:'demo.'+name,description:'Search '+name+' by ID',category:'source_acquisition',sourceKinds:['api']}]}));
const orig=globalThis.fetch;
let wire=[];
globalThis.fetch=async(url,init)=>{
 if(typeof init?.body==='string'){
 const b=JSON.parse(init.body), messages=b.messages??b.input;
 if(messages){const s=JSON.stringify(messages);wire.push({model:b.model,tools:b.tools?.map(t=>t.function?.name??t.name),
 schema:hash(JSON.stringify(b.tools??[])),prefix:hash(JSON.stringify(messages[0])),size:s.length,
 priorContent:s.includes('priorArtifactInput'),current:s.includes('currentUserAttachments'),reader:s.includes('extractedText'),tail:s.split('17 defective units').length-1,chunkCopies:s.split('Test log 141:').length-1,headCopies:s.split('Test log 010:').length-1});}
 }
 return orig(url,init);
};
const runtime=await createAgentRuntime({runtimeId:binding.runtimeId,state,catalogue:db,namespace:'fixture',workspaceRoot:join(root,'workspace'),
 archiveRoot:join(root,'archive'),skillOptions:{skillDirectories:[],packageStoreRoot:join(root,'skills')},
 runOptions:{modelFactory:()=>registry.create(key),modelKeys:[key],assessmentMode:'model',promptLayout:'history-prefix-v1',maxSteps:12,tools},
 maxConcurrentRuns:1,attachmentToken:randomUUID(),resourceImporter:runs=>({importForRun:async({subject,resources})=>Promise.all(resources.map(async ref=>{
 const source=await runs.uploadSource(subject.userId,{originalName:ref.originalName,content});console.log('source',source.id,source.chunkCount);return source.id;}))}),
 module:{manifest:{schema:'agentloop.agentManifest/v1',agentId:binding.agentId,displayName:'Test',description:'Test',capabilities:[]},prepare:()=>({})},
 deployment:{...binding,endpoint:'http://fixture',serviceTokenEnv:'FIXTURE',modelKeys:[key],capabilities:[]},
 release:{schema:'agentloop.agentRelease/v1',agentId:binding.agentId,releaseId:'r1',module:{specifier:'fixture',sha256:'1'.repeat(64)},kernel:'fixture',skills:'none',python:'none',executionConfig:'fixture',modelKeys:[key]},authorize:async()=>{}});
await runtime.history.worker?.close();
const conversationId=randomUUID();
async function turn(name,input,file=false){
 wire=[];const t=Date.now();
 const {remoteRunId:id}=await runtime.host.dispatch({schema:'agentloop.runtimeDispatch/v2',binding,subject:{tenantId:'fixture',userId:'sample'},
 assignmentId:randomUUID(),dispatchKey:randomUUID(),conversationId,input,allowDangerousTools:false,requestedModelKey:key,
 resourceRefs:file?[{attachmentId:randomUUID(),uri:'fixture://report',mediaType:'application/pdf',originalName:'field.pdf',sha256:hash(content),byteSize:content.length}]:[]});
 const owner=(await state.records.find('runs',{id}))[0].owner_user_id;
 const timer=setTimeout(()=>runtime.runs.cancel(owner,id),210000);
 await runtime.runs.whenRunIdle(id);clearTimeout(timer);
 if(name==='clarification'){
   const pending=await runtime.host.currentHumanLoop(id);
   if(pending){
     const schema=pending.responseSchema;
     const option=schema.type==='select' && schema.options.find(item=>item.label.includes('乙'));
     const value=option ? [option.id] : schema.type==='form' ? {answer:'乙组'} : undefined;
     console.log('pending',id,pending.prompt,schema);
     if(value!==undefined){
       await runtime.host.respondHumanLoop(id,pending.id,{value,expectedRevision:pending.revision});
       await runtime.runs.whenRunIdle(id);
     }
   }
 }
 const run=await runtime.runs.get(owner,id),events=await runtime.runs.events(owner,id);
 const turn=events.find(e=>e.type==='conversation.turn.resolved')?.data;
 const report={id,quote:turn?.priorInputQuote,ms:Date.now()-t,wire,mode:turn?.mode,input:turn?.inputMode,uploads:turn?.requiredUploadedSourceIds,prior:turn?.targetArtifact,
 goal:turn?.effectiveGoal,status:run.status,error:run.errorCode,output:run.output,
 events:events.filter(e=>/reject|fail|admitted|assess|committed|waiting|planning.turn|attempt|approved/.test(e.type)).map(e=>[e.type,e.data.code,e.data.purpose]),
 reads:events.filter(e=>e.type==='tool.completed'&&e.data.toolName==='read_source').map(e=>{try{const r=JSON.parse(e.data.result);return [r.sourceId,r.returnedChunks,r.totalChunks]}catch{return 'external'}}),
 calls:events.filter(e=>e.type==='tool.planned').map(e=>e.data.toolName),
 requests:events.filter(e=>e.type==='model.request.completed').map(e=>({phase:e.data.phase,usage:e.data.usage}))};
 writeFileSync(join(root,name+'.json'),JSON.stringify(report,null,2));
 console.log(name,id,run.status,run.errorCode,report.input,report.uploads,report.calls,run.output?.slice(0,90));
 return run;
}
try{
 if(process.env.CLARIFICATION){
   await turn('clarification','甲组的记录是 5、7，乙组的记录是 9、13。请先让我选择甲组还是乙组，只算我选的那一组的合计。最终只回复数字。');
 }else{
 const site=await turn('site','创建一个独立的 HTML 网站文件 index.html，介绍蓝鲸书店，营业时间为每天 9 点至 18 点。只交付这一个文件。');
 if(site.status==='completed'){
 await turn('summary',process.env.HISTORY_FIRST ? '只总结刚才创建的网站，暂时不用附件。' : '总结一下内容要点',true);
 await turn('correction','我说的是上传的 PDF，请总结它的内容要点。');
 if(process.env.EXTRA_TURNS) {
   await turn('history','只总结刚才生成的蓝鲸书店网站，不用新附件。',true);
   await turn('mixed','比较这份新上传的报告和刚才生成的网站，各自的主题和关键数字分别是什么？',true);
   await turn('unrelated','另起一个问题，计算 327 加 168，只回答数字。',true);
 }
 }
 }
}finally{await db.close()}
