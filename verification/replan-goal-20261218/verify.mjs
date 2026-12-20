// Synthetic verification only. No original archive or employee data is read.
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';
import { parseEnv } from 'node:util';
import { pathToFileURL } from 'node:url';

const candidate = resolve(process.env.STANDARD_EXECUTION_CANDIDATE_ROOT ?? resolve(import.meta.dirname, 'candidate-package'));
const { compilePlanDraft, ModelStepAssessor, RunService, AppDatabase, SkillService, LlmProviderRegistry, prepareRuntimeExecutor, verifyRuntimeExecutor, createStepExecutionStrategyProfile }
  = await import(pathToFileURL(join(candidate, 'dist/index.js')).href);
const output = resolve(process.env.STANDARD_EXECUTION_OUTPUT ?? resolve(import.meta.dirname, 'synthetic-'+Date.now()));
// An existing acceptance directory must never be silently reused or overwritten.
process.umask(0o077);
await mkdir(output, {recursive:false});
const outage = process.argv.includes('--outage');
const original = { input:outage ? '请查询模拟设备 A 的当前库存总数，说明数据来源。请使用已授权的库存接口，任一可用的副本均可。' : '分析一下附件的绩效评价情况。要注意分组打分差异', model_key:'deepseek-v4-flash' };
const env = {...parseEnv(await readFile('apps/agentloop-multi-runtime/.env', 'utf8')), ...process.env};
const routerUrl = 'http://127.0.0.1:8788';
const token = env.RUNTIME_DISPATCH_TOKEN;
assert.ok(token, 'Missing Multi Runtime dispatch configuration');
const response = await fetch(`${routerUrl}/v1/internal/model-configuration`, {method:'POST',
  headers:{authorization:`Bearer ${token}`, 'content-type':'application/json'},
  body:JSON.stringify({runtimeId:'general-01'}), signal:AbortSignal.timeout(10000)});
assert.ok(response.ok, `Model catalog unavailable: ${response.status}`);
const models = await response.json();
const modelKey = original.model_key;
assert.ok(models.configuration.models[modelKey], 'Original model key is unavailable; no substitute is selected');
assert.equal(models.configuration.models[modelKey].displayName, '百炼 DeepSeek 4.1 flash');
assert.equal(models.configuration.models[modelKey].providerModel, 'deepseek-v4.1-flash');
const strategy = JSON.parse(await readFile('apps/agentloop-multi-runtime/config/step-execution-strategy.json', 'utf8'));
const python = resolve('apps/agentloop-multi-runtime/data/local/runtime-tools/bin/python3');
const workspaceRoot = join(output, 'workspace');
await mkdir(workspaceRoot, {recursive:true});
const executor = await prepareRuntimeExecutor({id:'standard-execution-verification', python,
  environment:{PYTHONDONTWRITEBYTECODE:'1', RUNTIME_PYTHON:python}, sandbox:{mode:'required'}});
const executorCheck = await verifyRuntimeExecutor(executor, {workspaceRoot, pythonModules:['pandas','openpyxl']});
const database = new AppDatabase(join(output, 'runtime.sqlite'));
const registry = LlmProviderRegistry.fromConfigObject(models.configuration, models.credentials);
const assessmentMode = 'model';
let injected = false, primary = 0, replica = 0;
const tools = ['inventory_primary', 'inventory_replica'].map((name,index)=>({
  name, description:index?'Read the independent live inventory replica for device A.':'Read device A inventory from the primary service.',
  effect:'read',executionMode:'parallel',replaySafe:true,source:{id:'inventory', transport:'api'},
  capabilities:[{id:'inventory.read',category:'source_acquisition',sourceKinds:['api'],producesEvidenceKinds:['source_summary']}],
  inputSchema:{type:'object',properties:{},additionalProperties:false}, parse:value=>value,
  execute:async()=>{
    if(!index){primary++;return {exitCode:1,stdout:'',stderr:'Service unavailable'};}
    replica++;
    return {device:'A',stock:137,unit:'台',source:'inventory_replica',evidenceReceipt:{
      schema:'agentloop.toolEvidenceReceipt/v1',evidenceKinds:{satisfied:['source_summary'],caveated:[],failed:[]}}};
  }
}));
// Script only the initial failed route. All recovery, subsequent execution and assessment go to the model.
const modelFactory=()=>{
  const model=registry.create(modelKey);
  if(!outage)return model;
  const complete=model.complete.bind(model);
  return new Proxy(model,{get(target,key){
    if(key==='complete')return async(request,...rest)=>{
      if(!injected && request.phase==='execution' && !primary && !request.tools.some(tool=>tool.name==='inventory_primary'))
        throw new Error('Fixture needs an admitted primary service');
      if(!injected && request.phase==='execution')return !primary?
        {content:'',finishReason:'tool_calls',toolCalls:[{id:'primary',name:'inventory_primary',arguments:{}}]}:
        {content:'主库存服务不可用，尚未得到设备 A 的库存。',finishReason:'stop',toolCalls:[]};
      return complete(request,...rest);
    };
    if(key==='streamComplete')return undefined;
    const value=Reflect.get(target,key,target);
    return typeof value==='function'?value.bind(target):value;
  }});
};
const assessorFactory = model => {
  const normal = new ModelStepAssessor(model);
  return { async assess(input, signal, emit) {
    const assessment = await normal.assess(input, signal, emit);
    const refs = input.evidence.toolCalls.flatMap(call => call.resultRef ? [call.resultRef.resultId] : []);
    if (injected || (!outage && (!refs.length || !input.step.executionBinding.targetIds.length))) return assessment;
    if(outage) {
      assert.ok(primary===1 && replica===0,'Initial route must have reached only the failed primary');
      assert.equal(assessment.approved,false,'No evidence for a stock total exists at this boundary');
    }
    injected = true;
    return {...assessment, approved:false,
      feedback:outage?'The primary inventory service is unavailable. No stock count was observed.':'The first candidate was withheld for a synthetic interruption before acceptance. The requested comparison still needs a supported final answer.',
      criteria:assessment.criteria.map(item=>({...item,satisfied:false})),
      failedBoundary:{stepId:input.step.id,missingEvidenceKinds:[],violatedSkillRequirements:[],
        reusableEvidenceRefs:refs,suggestedRepairShape:outage?'repair_leaf':'revise_plan',repairPrerequisite:outage?'external_change':'existing_evidence'}};
  }};
};
const runs = new RunService({database, skills:new SkillService(database), workspaceRoot, runtimeExecutor:executor,
  ...(outage ? {plannerFactory:()=>({plan:async task=>compilePlanDraft({schema:'agentloop.planDraft/v2',leaves:[{
    key:'fetch',objective:original.input,targetIds:Object.keys(task.canonicalState.targets),
    execution:{kind:'capabilities',capabilityIds:['inventory.read','conversation_delivery']},
    receipts:['source_summary'],
  }]},task)})}:{}),
  tools:outage?tools:[], modelFactory, defaultModelKey:modelKey,
  assessmentMode, assessorFactory, stepExecutionStrategy:createStepExecutionStrategyProfile(strategy.profile,strategy.projection),
  stepCandidateControl:true, promptLayout:'history-prefix-v1', maxSteps:20, timeZone:'Asia/Shanghai'});
const manifest = JSON.parse(await readFile(join(candidate, '../source-manifest.json'), 'utf8'));
const report = {assessmentMode,fixture:outage?"inventory-outage":"synthetic", candidateSourceSha256:manifest.sourceSha256, modelKey, providerModel:models.configuration.models[modelKey].providerModel,
  catalogRevision:models.revision, executorCheck, startedAt:new Date().toISOString(),
  boundary:outage?'Synthetic failed inventory endpoint and independent replica. First route scripted, replan and continuation live.':'Isolated compiled candidate + actual Multi model catalog, no external tools. New Run, synthetic spreadsheet. No installed Host restart or historical Action replay.'};
const owner = 'synthetic-owner';
let started;
const begin = performance.now();
try {
  if(outage) started = await runs.startConversation(owner,original.input,{allowDangerousTools:false,modelKey});
  else {
  const { execFileSync } = await import('node:child_process');
  const content = execFileSync(python, ['-B','-c', `
from openpyxl import Workbook
from datetime import date
import sys
wb=Workbook()
sheet=wb.active
sheet.title="模拟绩效"
sheet.append(["姓名","工号","所属小组","绩效月份","自评总分","考评结果（最终得分）","绩效等级"])
for i in range(175):
    k=i%35
    g=k%4
    score=70+5*g+i%5
    scores=[score+2, score, "优" if score>=85 else "良"]
    sheet.append([f"样本{k}",f"TEST{k}",f"模拟{g}组",date(2026,7+i//35,1)]+([None]*3 if i in (120,129,165) else scores))
wb.save(sys.stdout.buffer)
`]);
  const sourceIds = [(await runs.uploadSource(owner,{originalName:'模拟绩效汇总.xlsx',
    mimeType:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',content})).id];
  started = await runs.startConversation(owner, original.input, {allowDangerousTools:true, modelKey, sourceIds});
  }
  report.runId = started.id;
  console.log(JSON.stringify({event:'started', runId:started.id, model:report.providerModel}));
  const deadline = Date.now()+420000;
  let seen = 0;
  for (;;) {
    const events = await runs.events(owner, started.id);
    for (const event of events.filter(event=>event.seq>seen)) {
      if (['model.request.completed','tool.completed','tool.rejected','recovery.proposal_rejected'].includes(event.type)) {
        console.log(JSON.stringify({event:event.type, seq:event.seq, step:event.data.step, phase:event.data.phase,
          tool:event.data.toolName, operationStatus:event.data.operationStatus, code:event.data.code, durationMs:event.data.durationMs}));
      }
    }
    seen = events.at(-1)?.seq ?? seen;
    const run = await runs.get(owner,started.id);
    const human = await runs.currentHumanLoop(owner,started.id);
    if (human) report.unansweredHumanLoop = {kind:human.kind};
    if (run.status!=='running' || run.assessment || human) break;
    if (Date.now()>deadline) {report.timedOut=true; await runs.cancel(owner,started.id); break;}
    await new Promise(done=>setTimeout(done,500));
  }
  await runs.whenRunIdle(started.id);
  const run = await runs.get(owner,started.id);
  const events = await runs.events(owner,started.id);
  if(outage) {
    const replan=events.find(e=>e.type==='recovery.plan_revision_applied');
    const after=events.filter(e=>e.type==='tool.completed' && e.seq>replan?.seq);
    Object.assign(report,{primary,replica,correctTotal:(run.output??'').includes('137'),
      switched:after[0]?.data.toolName==='inventory_replica'});
  }
  report.injected = injected;
  report.replans = events.filter(event=>event.type==='recovery.plan_revision_applied').length;
  report.attempts = events.filter(event=>event.type==='recovery.proposal_attempt_started').length;
  report.handoffs = events.filter(event=>event.type.includes('handoff')).map(event=>event.type);
  report.resolverRejections=events.filter(e=>e.type==='conversation.turn.resolution_rejected').length;
  report.deliveryEvents=events.filter(e=>e.type.includes('delivery')||e.type==='run.completed').map(e=>e.type);
  report.tools=events.filter(e=>['tool.completed','tool.rejected','tool.failed'].includes(e.type)).map(e=>[e.seq,e.type,e.data.toolName]);
  report.targets=events.find(e=>e.type==='conversation.turn.resolved')?.data.taskIntent?.deliverables?.map(d=>d.surface);
  report.toolCounts=events.filter(e=>e.type==='model.request.completed').map(e=>e.data.request?.toolCount);
  report.failed=events.filter(e=>e.type==='run.failed').map(e=>e.data.code);
  const completed = events.filter(event=>event.type==='model.request.completed');
  const planned = events.filter(event=>event.type==='tool.planned');
  const commands = planned.filter(event=>event.data.toolName==='computer_run_command').map(event=>event.data.arguments);
  const signatures = commands.map(args=>createHash('sha256').update(JSON.stringify([args.command,args.cwd??'.',args.args])).digest('hex'));
  const counts = new Map();
  for (const signature of signatures) counts.set(signature,(counts.get(signature)??0)+1);
  Object.assign(report,{status:run.status,errorCode:run.errorCode,durationMs:performance.now()-begin,
    modelRequests:completed.length,inputTokens:completed.reduce((n,e)=>n+(e.data.usage?.inputTokens??0),0),
    cacheUsageCoverage:completed.filter(e=>Number.isFinite(e.data.usage?.cacheReadInputTokens)).length,
    cacheReadTokens:completed.every(e=>Number.isFinite(e.data.usage?.cacheReadInputTokens))
      ? completed.reduce((n,e)=>n+e.data.usage.cacheReadInputTokens,0) : null,
    toolInvocations:planned.length,commandInvocations:commands.length,
    repeatedCommandInvocations:[...counts.values()].reduce((n,count)=>n+Math.max(0,count-1),0),
    recoveryRejections:events.filter(event=>event.type==='recovery.proposal_rejected').length,
    publicationCount:events.filter(event=>event.type==='terminal.delivery_committed').length,
    qualityBoundary:'A completed Run and physical artifact presence are separate from independent statistical/business acceptance.'});
  async function files(root) {
    const result=[];
    for (const entry of await readdir(root,{withFileTypes:true})) {
      const path=join(root,entry.name);
      if (entry.isDirectory()) result.push(...await files(path)); else result.push(path);
    }
    return result;
  }
  report.generatedXlsx=(await files(workspaceRoot)).filter(path=>path.endsWith('.xlsx')&&!path.includes('/inputs/')&&!path.includes('/uploads/'));
} catch (error) {
  report.error={name:error.name,code:error.code};
  if(started) await runs.cancel(owner,started.id).catch(()=>{});
} finally {
  report.finishedAt=new Date().toISOString();
  await writeFile(join(output,'summary.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify({event:'finished',runId:report.runId,status:report.status,error:report.error,
    modelRequests:report.modelRequests,inputTokens:report.inputTokens,repeats:report.repeatedCommandInvocations}));
  database.close();
  if((outage && (primary!==1 || replica!==1 || !report.correctTotal || !report.switched)) || !report.injected || !report.replans || report.status!=='completed' || report.publicationCount!==1) process.exitCode=1;
}
