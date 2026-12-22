import fs from'node:fs/promises';import{execFileSync}from'node:child_process';import{join,resolve}from'node:path';import{createHash}from'node:crypto';import{loadLiveContext}from'./live-context.mjs';
const evidence=resolve('verification/goal-driven-20261222'),selectedCase=process.argv[2];
if(!['route-brief-steer','route-detail','route-brief','account-query','account-export'].includes(selectedCase))throw Error('Select exactly one acceptance case');
const ctx=await loadLiveContext({sourceSet:selectedCase.startsWith('route-')?'public-route':'accounts'});
const {RunService,AppDatabase,SkillService,OPEN_WORK_POLICY,prepareRuntimeExecutor,verifyRuntimeExecutor}=ctx.kernel;
const{createDefaultResolver}=await ctx.load('packages/agentloop-resolver-default/dist/index.js');
const{createDefaultPlanner}=await ctx.load('packages/agentloop-planner-default/dist/index.js');
const reportModule=(await ctx.load('apps/agentloop-multi-runtime/agents/report-agent/module.mjs')).default;
const cases=[
 {id:'account-query',input:'查询宝武资源 2026 年10月的账套名称',report:true},
 {id:'account-export',input:'使用 company-accounts-export 导出 2026 年10月全部账套清单为 Excel，只交付一个 XLSX 文件。',report:true},
 {id:'route-detail',input:'使用 drive-planner 规划上海到兰州的自驾行程，给出总里程、纯驾驶时间和主要道路，按导航步骤分段列里程。不要天气，不要文件或路线图。'},
 {id:'route-brief',input:'使用 drive-planner 简略规划上海到兰州的自驾行程，给出总里程、纯驾驶时间和主要道路。不要天气，不要文件或路线图。'},
 {id:'route-brief-steer',input:'使用 drive-planner 规划上海到兰州的自驾行程，给出总里程、纯驾驶时间和主要道路。不要天气，不要文件或路线图。',steer:true},
];
const selected=cases.filter(item=>item.id===selectedCase);
const results=[];let activeWire;
const outputRoot=await fs.mkdtemp(join(evidence,'live-refactor-'));
console.log(JSON.stringify({outputRoot}));
const fetchOriginal=globalThis.fetch;
globalThis.fetch=async(url,init)=>{
 let body;try{body=JSON.parse(String(init?.body??''));}catch{}
 if(body?.model&&activeWire){
  if(new URL(url instanceof Request?url.url:url).origin!==process.env.AGENTLOOP_ACCEPTANCE_MODEL_ORIGIN)throw Error('Unapproved model request destination');
  init={...init,redirect:'error'};
  const text=JSON.stringify(body);activeWire.push({protocol:body.messages?'chat':'responses',bodySha256:createHash('sha256').update(text).digest('hex'),bodyBytes:Buffer.byteLength(text),
  roles:(body.messages??body.input??[]).map(m=>m.role??m.type),toolNames:(body.tools??[]).map(t=>t.function?.name??t.name),
  nativeSteer:(body.messages??body.input??[]).some(m=>m.role==='user'&&m.content==='不需要过于细节'),choice:body.tool_choice,
  containsToolHint:text.includes('如果你是要调用工具就不要输出正文'),containsNotFound:text.includes('not_found'),containsCompleteDirectory:text.includes('directoryRowCount'),containsSteer:text.includes('不需要过于细节'),containsCalculation:text.includes('drivePlanner.routeCalculation/v1')});}
 return fetchOriginal(url,init);
};
try{for(const task of selected){
 const folder=join(outputRoot,task.id);await fs.mkdir(join(folder,'workspace'),{recursive:true,mode:0o700});const db=new AppDatabase(join(folder,'runtime.sqlite'));
 const domain=task.report?await reportModule.prepare({moduleConfig:{python:join(ctx.repo,'apps/agentloop-multi-runtime/data/report-runtime-python/bin/python')}}):{};
 const archiveRoot=join(folder,'package');
 const workspaceRoot=join(folder,'workspace');
 const runtimeExecutor=!task.report?await prepareRuntimeExecutor({id:'route-acceptance',python:'/opt/homebrew/bin/python3',sandbox:{mode:'required'}}):undefined;
 if(runtimeExecutor){
   await verifyRuntimeExecutor(runtimeExecutor,{workspaceRoot});
   execFileSync('/usr/bin/unzip',['-q',join(evidence,'drive-planner.zip'),'-d',archiveRoot]);
 }
 const skillOptions=task.report?domain.skillOptions:{skillPackageRoots:[join(archiveRoot,'drive-planner')]};
 const skills=new SkillService(db,{...skillOptions,packageStoreRoot:join(folder,'skills')});await skills.refreshSkillDirectory();const available=await skills.resolveForConversation('verification');
 const packages=available.map(skill=>({name:skill.name,sha256:skill.package.packageHash}));
 if(runtimeExecutor&&packages.find(skill=>skill.name==='drive-planner')?.sha256!==(await fs.readFile(join(evidence,'drive-planner-package-sha256.txt'),'utf8')).trim())
   throw Error('Unexpected installed route Skill package hash');
 if(runtimeExecutor){
  const reopened=new SkillService(db,{...skillOptions,packageStoreRoot:join(folder,'skills')});
  await reopened.refreshSkillDirectory();
  const reopenedPackages=(await reopened.resolveForConversation('verification')).map(skill=>({name:skill.name,sha256:skill.package.packageHash}));
  if(JSON.stringify(packages)!==JSON.stringify(reopenedPackages))throw Error('Installed Skill changed on reopen');
 }
 let runs,runId,steered=false;const sourceCalls=[];activeWire=[];const wires=activeWire;
 const wanted=task.report?['company_accounts.lookup','company_accounts.list','company_accounts.get']:['spatial_planning.geocode','spatial_planning.route.driving'];
 const tools=ctx.tools.filter(tool=>tool.capabilities?.some(cap=>wanted.includes(cap.id))).map(tool=>({...tool,execute:async(context,value)=>{
   sourceCalls.push({name:tool.name,arguments:value,startedAt:Date.now()});const result=await tool.execute(context,value);const call=sourceCalls.at(-1);call.finishedAt=Date.now();call.resultSha256=createHash('sha256').update(typeof result==='string'?result:JSON.stringify(result)).digest('hex');
   if(task.steer&&!steered&&tool.capabilities.some(cap=>cap.id==='spatial_planning.route.driving')){steered=true;await runs.submitInput('verification',context.grant.runId,{requestId:'brief-steer',text:'不需要过于细节'});}
   return result;
 }}));
 if(!tools.length)throw Error('No registered source capability for '+task.id);
 const start=Date.now();let seen=0;
 runs=new RunService({decisions:{resolver:createDefaultResolver(),planner:createDefaultPlanner(),workPolicy:OPEN_WORK_POLICY,
   ...(domain.planningKnowledge?.resolverGuidance?{resolverKnowledge:{source:domain.planningKnowledge.name,content:domain.planningKnowledge.resolverGuidance}}:{})},...domain.runOptions,
   database:db,skills,tools,workspaceRoot,...(runtimeExecutor?{runtimeExecutor}:{}),assessmentMode:'auto_approve',promptLayout:'history-prefix-v1',maxSteps:18,maxPlanningTurns:2,
   skillInvocationBindings:available.map(skill=>({skillId:skill.id,packageHash:skill.package.packageHash,mode:'named-actions'})),
   modelFactory:()=>ctx.models.create(ctx.modelKey),...(domain.planningKnowledge?{decisionHost:{authorize:async()=>{},planningKnowledge:candidates=>domain.planningKnowledge.forSkills(candidates)}}:{})});
 try{
  const run=await runs.startConversation('verification',task.input,{modelKey:ctx.modelKey,allowDangerousTools:true});runId=run.id;
  let current=run,question;
  const deadline=Date.now()+300000;
  for(;;){
   current=await runs.get('verification',runId);const events=await runs.events('verification',runId);
   for(const event of events.slice(seen))if(['model.request.started','tool.completed','run.waiting_user','run.completed','run.failed'].includes(event.type))console.log(JSON.stringify({case:task.id,event:event.type,seq:event.seq,phase:event.data.phase,tool:event.data.toolName,isError:event.data.isError}));seen=events.length;
   question=await runs.currentHumanLoop('verification',runId);
   if(current.status!=='running'||question)break;
   if(Date.now()>deadline){await runs.cancelRun('verification',runId);current=await runs.get('verification',runId);break;}
   await new Promise(resolve=>setTimeout(resolve,500));
  }
  const events=await runs.events('verification',runId),requests=events.filter(e=>e.type==='model.request.completed');
  const artifacts=await runs.processArtifacts('verification',runId),registered=artifacts.filter(a=>a.registration);const files=[];
  for(const artifact of registered){const read=await runs.readProcessArtifact('verification',runId,artifact.id);files.push({id:artifact.id,name:artifact.name??artifact.path,bytes:read.content.length,sha256:createHash('sha256').update(read.content).digest('hex')});}
  const calculations=events.filter(e=>e.type==='tool.completed').flatMap(e=>{try{const envelope=typeof e.data.result==='string'?JSON.parse(e.data.result):e.data.result;const result=typeof envelope?.stdout==='string'?JSON.parse(envelope.stdout):envelope;return result?.schema==='drivePlanner.routeCalculation/v1'?[result]:[];}catch{return[];}});
  const result={case:task.id,runId,status:current.status,modelKey:ctx.modelKey,durationMs:Date.now()-start,output:current.output??'',question:question?{kind:question.kind,prompt:question.prompt,responseSchema:question.responseSchema}:undefined,
   sourceCalls,modelRequests:requests.length,stages:requests.map(e=>e.data.purpose??e.data.phase),inputTokens:requests.reduce((n,e)=>n+(e.data.usage?.inputTokens??0),0),outputTokens:requests.reduce((n,e)=>n+(e.data.usage?.outputTokens??0),0),
   cacheReadInputTokens:requests.reduce((n,e)=>n+(e.data.usage?.cacheReadInputTokens??0),0),usageReports:requests.filter(e=>e.data.usage).length,
   recoveries:events.filter(e=>e.type==='recovery.decision_received').length,resolverCorrections:events.filter(e=>e.type==='conversation.turn.resolution_rejected').length,
   files,packages,calculations:calculations.map(c=>({status:c.status,distanceMeters:c.distanceMeters,durationSeconds:c.durationSeconds,sourceDifferenceMeters:c.sourceDifferenceMeters,coverage:c.coverage,inputSha256:c.inputSha256,presentationMarkdown:c.presentationMarkdown})),wires};
  results.push(result);await fs.writeFile(join(folder,'result.json'),JSON.stringify(result,null,2)+'\n');await fs.writeFile(join(folder,'output.md'),result.output+'\n');console.log(JSON.stringify({case:task.id,status:result.status,requests:result.modelRequests,durationMs:result.durationMs,files:files.length,question:!!question}));
 }catch(error){results.push({case:task.id,runId,status:'error',errorCode:error.code,errorMessage:error.message,durationMs:Date.now()-start});console.log(JSON.stringify(results.at(-1)));}
 finally{await runs.closeRunEvents();await db.close();activeWire=undefined;await fs.writeFile(join(outputRoot,'results.json'),JSON.stringify(results,null,2)+'\n');}
}}
finally{globalThis.fetch=fetchOriginal;await ctx.close();}
