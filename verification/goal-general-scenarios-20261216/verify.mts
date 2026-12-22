import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join,basename} from 'node:path';
import {parseEnv} from 'node:util';
import {randomUUID,createHash} from 'node:crypto';
import {AppDatabase,RunService,SkillService,FileRuntimeArchiveStore} from '@zhujun/agentloop';
import {ModelSettings} from '/Users/zhujun/coding/data-agent/src/model-settings.ts';
import {readLoopStepFrame} from '/Users/zhujun/coding/agentloop/packages/agentloop/tests/fixtures/prompt-context.ts';

const root=new URL('.',import.meta.url).pathname;
const [arm='goal',caseId='merge',rep='1']=process.argv.slice(2);
if(!['plan','goal'].includes(arm))throw Error('Invalid arm');
const one='第一份原文\n项目：青禾\n金额：105.50元\n备注：保持  双空格；保留符号 <A>&B。\n';
const two='第二份原文\n负责人：李青\n截止：2026年12月20日\n状态：未验收；不得写成已完成。\n';
const parts=['# 甲章\n项目青禾，金额105.50元。\n第二行保留  双空格。\n','# 乙章\n负责人李青，截止2026年12月20日。\n状态未验收。\n','# 丙章\n风险：供应商报价未确认。\n结论：需要在验收后付款。\n'];
const cases={
 merge:{question:'把上传的 a.txt 和 b.txt 合并为 combined.txt。严格按 a、b 顺序直接拼接原始文本，保留换行、空格和全部字符，不添加标题、分隔符或解释。交付可下载文件。',files:[['a.txt',one],['b.txt',two]],expected:{'combined.txt':one+two}},
 split:{question:'把上传的 chapters.txt 按三个一级标题拆成 part-1.txt、part-2.txt、part-3.txt。每份保留本章标题和原始文本，严格保留空格、换行和顺序；不能遗漏或改写内容。交付三个可下载文件。',files:[['chapters.txt',parts.join('')]],expected:Object.fromEntries(parts.map((p,i)=>[`part-${i+1}.txt`,p]))},
 summary:{question:'阅读上传的 memo.txt，只在对话中用四条简短摘要说明项目进度、金额、负责人和截止日期、未决风险。已决定与建议必须区分，不补造结论，不另做文件。',files:[['memo.txt','项目青禾周报\n进度：接口已联调，客户验收尚未开始，不能认定交付完成。\n金额：合同105.50万元，已付20万元，余款85.50万元。\n负责人李青，下一里程碑为2026年12月20日启动客户验收。\n风险：供应商报价未确认，可能影响交期。\n已决定：验收后支付余款；建议：增加一轮压力测试，此建议尚未批准。\n']]},
 home:{question:'为虚构品牌“青禾工作室”编写一个完整的网站首页，交付可直接打开的 index.html。中文页面，内联 CSS 和 JS，不依赖外部图片、字体、CDN 或网络请求。包含顶部导航、首屏标题与预约按钮、三个服务卡片、作品展示、联系区。预约按钮应滚动到联系区，手机宽度不能横向溢出。采用清晰的视觉层级和足够对比度，不捏造客户评价、电话或项目成绩。',files:[]},
};
const spec=cases[caseId];if(!spec)throw Error('Invalid case');
const out=join(root,'private',`${arm}-${caseId}-${rep}`);await mkdir(out,{recursive:true,mode:0o700});
await mkdir(join(out,'workspace'),{recursive:true,mode:0o700});
const env={...parseEnv(await readFile('/Users/zhujun/coding/data-agent/.env','utf8')),...process.env};
const models=await new ModelSettings('/Users/zhujun/coding/data-agent/config/llm-providers.json',env).load();
const key='deepseek-v4-flash',owner='general-scenario-validation',requests=[],callInputs=new Map();
const db=new AppDatabase(join(out,'runtime.sqlite'));let runs,runId,boundary;
const start=Date.now();const report={arm,caseId,rep,modelKey:key,question:spec.question,startedAt:new Date().toISOString(),requests};
const wrap=adapter=>new Proxy(adapter,{get(t,k){const f=Reflect.get(t,k,t);if(typeof f!=='function')return f;if(!['complete','streamComplete'].includes(String(k)))return f.bind(t);return async(...args)=>{
 const req=args[0],n=requests.length+1;if(n>24)throw Error('VALIDATION_MODEL_BUDGET');
 const frame=readLoopStepFrame(req.runtimeContext?.content);
 const row={n,phase:req.phase,tools:req.tools.map(t=>t.name),startedAt:Date.now(),
   ...(frame?{decision:{identity:frame.currentDecisionView?.identity,nextAction:frame.currentDecisionView?.nextAction,
    readiness:frame.currentDecisionView?.candidateReadiness,stage:frame.currentStage,
    missing:frame.currentDecisionView?.currentGap?.receipts}}:{})};requests.push(row);
 console.log(JSON.stringify({type:'request',arm,caseId,n,phase:req.phase,next:row.decision?.nextAction}));
 try{const r=await Reflect.apply(f,t,args);Object.assign(row,{elapsedMs:Date.now()-row.startedAt,usage:r.usage,calls:r.toolCalls?.map(c=>c.name)});
  for(const call of r.toolCalls??[])callInputs.set(call.id,call.arguments);
  await writeFile(join(out,`response-${n}.json`),JSON.stringify({content:r.content,toolCalls:r.toolCalls}),{mode:0o600});return r;
 }catch(e){row.error=e.code??e.name;throw e;}
}}});
try{
 runs=new RunService({database:db,skills:new SkillService(db),workspaceRoot:join(out,'workspace'),
  artifactArchiveStore:new FileRuntimeArchiveStore(join(out,'archives')),sourceStorageRoot:join(out,'sources'),
  modelFactory:(retry,modelKey)=>wrap(models.registry.create(modelKey??key,retry)),modelKeys:models.registry.modelKeys(),defaultModelKey:key,requireExplicitModel:true,
  planningDraftProtocol:'v2',assessmentMode:'model',promptLayout:'history-prefix-v1',clock:()=>Date.parse('2026-12-16T04:00:00Z'),timeZone:'Asia/Shanghai',
  maxSteps:12,...(arm==='goal'?{goalExecution:{policy:'goal-execution-v1',executionIsolation:'exclusive-storage-v1',maxRounds:4,maxPlanningCalls:6,maxStepExecutions:6}}:{})});
 const conversationId=randomUUID();await runs.ensureConversation(owner,conversationId,spec.question);
 const sourceIds=[];for(const[name,content]of spec.files){const s=await runs.uploadSource(owner,{conversationId,originalName:name,mimeType:'text/plain',content:Buffer.from(content)});sourceIds.push(s.id);}
 const run=await runs.startConversation(owner,spec.question,{modelKey:key,conversationId,sourceIds,allowDangerousTools:true});runId=run.id;report.runId=runId;
 while(runs.isRunExecuting(runId)){
  if(Date.now()-start>240000){boundary='time_budget';await runs.cancel(owner,runId);break;}
  await new Promise(r=>setTimeout(r,250));
 }
 await runs.whenRunIdle(runId);
 const r=await runs.get(owner,runId);const hil=await runs.currentHumanLoop(owner,runId);if(hil)boundary='human_input';if(r.assessment)boundary='assessment_incomplete';
 const events=await runs.events(owner,runId),artifacts=await runs.processArtifacts(owner,runId),contents={};
 for(const a of artifacts){const read=await runs.readProcessArtifact(owner,runId,a.id);const name=basename(a.path);contents[name]=read.content.toString('utf8');await writeFile(join(out,name),read.content,{mode:0o600});}
 await writeFile(join(out,'answer.txt'),r.output??'',{mode:0o600});
 await writeFile(join(out,'events.json'),JSON.stringify(events),{mode:0o600});
 const plan=(await runs.plan(owner,runId)).plan;
 const actions=await db.prepare('SELECT id,step_id,state,metadata_json FROM runtime_actions WHERE run_id=? AND kind=?').all(runId,'tool_call');
 const toolActions=actions.map(a=>{const m=JSON.parse(a.metadata_json),raw=callInputs.get(m.toolCallId)??m.arguments;
  const args=raw&&typeof raw==='object'?{...raw}:undefined;if(args)delete args._agentloopContext;
  return{actionId:a.id,stepId:a.step_id,state:a.state,tool:m.toolName,argumentKeys:args?Object.keys(args):undefined,
   argumentSha256:args?createHash('sha256').update(JSON.stringify(args,(_k,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.entries(v).sort()):v)).digest('hex'):undefined};});
 const count={};for(const a of toolActions){if(a.state!=='succeeded'||!a.argumentSha256)continue;const k=JSON.stringify([a.tool,a.argumentSha256]);count[k]=(count[k]??0)+1;}
 const exact=spec.expected?Object.fromEntries(Object.entries(spec.expected).map(([p,v])=>[p,{exists:typeof contents[p]==='string',exact:contents[p]===v,expectedSha256:createHash('sha256').update(v).digest('hex'),actualSha256:typeof contents[p]==='string'?createHash('sha256').update(contents[p]).digest('hex'):null}])):undefined;
 Object.assign(report,{status:r.status,errorCode:r.errorCode,boundary,elapsedMs:Date.now()-start,
  independentPlanCalls:requests.filter(q=>q.tools.includes('submit_outcome_plan')).length,
  planningRejections:events.filter(e=>['planning.draft.rejected','planning.contract_failed','work.transition.rejected','recovery.proposal_rejected'].includes(e.type)).map(e=>({type:e.type,reason:e.data.feedback??e.data.reason,code:e.data.code})),
  firstToolRequest:requests.find(q=>q.calls?.some(n=>!n.startsWith('submit_')&&!n.startsWith('resolve_')))?.n,
  toolActions,duplicates:Object.entries(count).filter(([,n])=>n>1),artifactFiles:artifacts.map(a=>({path:a.path,bytes:a.bytes,sha256:a.sha256})),exact,
  sourceHashes:spec.files.map(([name,s])=>({name,sha256:createHash('sha256').update(s).digest('hex')})),
  plan:{version:plan.version,steps:plan.steps.map(s=>({id:s.id,status:s.status,role:s.role,retiredAt:s.retiredAt,caps:s.requiredCapabilities}))}});
}catch(e){report.error={code:e.code??e.name,message:String(e.message).slice(0,500)};if(runs&&runId){const r=await runs.get(owner,runId);report.status=r.status;await writeFile(join(out,'events-error.json'),JSON.stringify(await runs.events(owner,runId)),{mode:0o600});}}
finally{await writeFile(join(root,`${arm}-${caseId}-${rep}.json`),JSON.stringify(report,null,2));await runs?.closeRunEvents();await db.close();console.log(JSON.stringify({type:'finished',arm,caseId,status:report.status,error:report.error,boundary,requests:requests.length,exact:report.exact}));}
