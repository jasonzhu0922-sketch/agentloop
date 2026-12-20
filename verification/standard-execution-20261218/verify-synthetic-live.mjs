// Public synthetic measurements only. This script never reads the personnel attachment or its archive.
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { parseEnv, promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { RunService, AppDatabase, SkillService, LlmProviderRegistry, prepareRuntimeExecutor, verifyRuntimeExecutor } from './candidate-package/dist/index.js';
const output=resolve(import.meta.dirname,process.env.STANDARD_EXECUTION_OUTPUT??'live-synthetic');
await mkdir(output,{recursive:true});
const env={...parseEnv(await readFile('apps/agentloop-multi-runtime/.env','utf8')),...process.env};
const response=await fetch('http://127.0.0.1:8788/v1/internal/model-configuration',{method:'POST',
  headers:{authorization:`Bearer ${env.RUNTIME_DISPATCH_TOKEN??'development-dispatch-token-123'}`,'content-type':'application/json'},
  body:JSON.stringify({runtimeId:'general-01'}),signal:AbortSignal.timeout(10000)});
assert.ok(response.ok,`Model catalog unavailable: ${response.status}`);
const models=await response.json();
const modelKey='model-74da0574';
assert.ok(models.configuration.models[modelKey],'Requested configured model unavailable');
const python=resolve('apps/agentloop-multi-runtime/data/local/runtime-tools/bin/python3');
const workspaceRoot=join(output,'workspace');
await mkdir(workspaceRoot,{recursive:true});
const executor=await prepareRuntimeExecutor({id:'standard-execution-synthetic',python,
  environment:{PYTHONDONTWRITEBYTECODE:'1',RUNTIME_PYTHON:python},sandbox:{mode:'required'}});
const executorCheck=await verifyRuntimeExecutor(executor,{workspaceRoot,pythonModules:['pandas','openpyxl']});
const database=new AppDatabase(join(output,'runtime.sqlite'));
const registry=LlmProviderRegistry.fromConfigObject(models.configuration,models.credentials);
const induceRepeat=process.env.STANDARD_EXECUTION_INDUCE_REPEAT==='1';
let sourceId, injectedDecisions=0, providerRequests=0;
const modelFactory=()=>{
  const actual=registry.create(modelKey);
  return new Proxy(actual,{get(target,key){
    if(key==='streamComplete')return undefined;
    if(key==='complete')return async(request,signal)=>{
      if(induceRepeat&&sourceId&&request.phase==='execution'&&injectedDecisions<4&&!String(request.runtimeContext?.content).includes('runtime_failure_report')){
        const ordinal=injectedDecisions++;
        const path=`inputs/${sourceId}/synthetic-measurements.csv`;
        const program=`import csv,json,statistics\nr=list(csv.DictReader(open(${JSON.stringify(path)})))\nout={}\nfor g in ['A','B']:\n s=[x for x in r if x['group']==g]\n v=[float(x['measurement']) for x in s if x['measurement']]\n out[g]={'records':len(s),'valid':len(v),'missing':len(s)-len(v),'mean':statistics.mean(v)}\nprint(json.dumps(out))`;
        return{content:'',finishReason:'tool_calls',toolCalls:[{id:`induced-${ordinal}`,
          name:ordinal===0?'materialize_source_file':'computer_run_command',
          arguments:ordinal===0?{sourceId}:{command:'python3',args:['-c',program]}}]};
      }
      providerRequests++;
      return target.complete(request,signal);
    };
    const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value;
  }});
};
const runs=new RunService({database,skills:new SkillService(database),workspaceRoot,runtimeExecutor:executor,
  modelFactory,defaultModelKey:modelKey,assessmentMode:'model',
  stepCandidateControl:true,promptLayout:'history-prefix-v1',maxSteps:16,timeZone:'Asia/Shanghai'});
const report={modelKey,providerModel:models.configuration.models[modelKey].providerModel,catalogRevision:models.revision,
  executorCheck,startedAt:new Date().toISOString(),
  boundary:'Public synthetic fixture, actual configured model, isolated compiled kernel and standard executor. No personnel data, historical Run access, production integrations or installed Host restart.',
  expected:{A:{records:3,valid:2,missing:1,mean:15},B:{records:3,valid:3,missing:0,mean:40}}};
const owner='standard-execution-synthetic-owner';
const begin=performance.now();
let started;
try {
  const source=await runs.uploadSource(owner,{originalName:'synthetic-measurements.csv',mimeType:'text/csv',
    content:Buffer.from('sample_id,group,measurement\ns1,A,10\ns2,A,20\ns3,A,\ns4,B,30\ns5,B,40\ns6,B,50\n')});
  sourceId=source.id;
  started=await runs.startConversation(owner,
    '分析附件的实验测量数据，比较各组的测量差异。请交付一个 xlsx 分析文件，包含各组记录数、有效测量数、缺失数和均值，明确缺失值的统计口径。',
    {allowDangerousTools:true,modelKey,sourceIds:[source.id]});
  report.runId=started.id;
  console.log(JSON.stringify({event:'started',runId:started.id,model:report.providerModel}));
  const deadline=Date.now()+300000;
  let seen=0;
  for(;;){
    const events=await runs.events(owner,started.id);
    for(const event of events.filter(event=>event.seq>seen))if(['model.request.completed','tool.completed','tool.rejected','recovery.proposal_rejected'].includes(event.type))
      console.log(JSON.stringify({event:event.type,seq:event.seq,step:event.data.step,phase:event.data.phase,
        tool:event.data.toolName,code:event.data.code,durationMs:event.data.durationMs}));
    seen=events.at(-1)?.seq??seen;
    const run=await runs.get(owner,started.id),human=await runs.currentHumanLoop(owner,started.id);
    if(human)report.unansweredHumanLoop={kind:human.kind,title:human.title};
    if(run.status!=='running'||run.assessment||human)break;
    if(Date.now()>deadline){report.timedOut=true;await runs.cancel(owner,started.id);break;}
    await new Promise(done=>setTimeout(done,500));
  }
  await runs.whenRunIdle(started.id);
  const run=await runs.get(owner,started.id),events=await runs.events(owner,started.id);
  await writeFile(join(output,'run.json'),JSON.stringify(run,null,2));
  await writeFile(join(output,'events.json'),JSON.stringify(events.filter(event=>!event.type.endsWith('.streaming')),
    (key,value)=>key==='reasoningContent'?undefined:value));
  const completed=events.filter(event=>event.type==='model.request.completed');
  const planned=events.filter(event=>event.type==='tool.planned');
  Object.assign(report,{status:run.status,errorCode:run.errorCode,durationMs:performance.now()-begin,
    modelRequests:completed.length,inputTokens:completed.reduce((n,e)=>n+(e.data.usage?.inputTokens??0),0),
    cacheReadTokens:completed.reduce((n,e)=>n+(e.data.usage?.cacheReadInputTokens??0),0),toolInvocations:planned.length,
    recoveryRejections:events.filter(event=>event.type==='recovery.proposal_rejected').length,
    publicationCount:events.filter(event=>event.type==='terminal.delivery_committed').length,
    induceRepeat,injectedDecisions,providerRequests,
    inductionBoundary:induceRepeat?'Four scripted choices: materialize once, execute the same public-fixture computation three times. All effects run through the actual executor; subsequent Recovery, execution and Assessment use the actual model. Not an unsteered first-decision benchmark.':undefined});
  async function files(root){const result=[];for(const entry of await readdir(root,{withFileTypes:true})){
    const path=join(root,entry.name);if(entry.isDirectory())result.push(...await files(path));else result.push(path);}return result;}
  report.generatedXlsx=(await files(workspaceRoot)).filter(path=>path.endsWith('.xlsx')&&!path.includes('/inputs/')&&!path.includes('/uploads/'));
  const inspect="import json,sys,openpyxl\nw=openpyxl.load_workbook(sys.argv[1],data_only=True)\nprint(json.dumps({s.title:list(s.values) for s in w.worksheets},ensure_ascii=False,default=str))";
  report.artifactContents=[];
  for(const path of report.generatedXlsx){const {stdout}=await promisify(execFile)(python,['-c',inspect,path]);report.artifactContents.push({path,sheets:JSON.parse(stdout)});}
  report.qualityBoundary='Workbook values are preserved for independent comparison against expected fixture; model approval alone is not statistical acceptance.';
}catch(error){report.error={name:error.name,code:error.code};if(started)await runs.cancel(owner,started.id).catch(()=>{});}
finally{
  report.finishedAt=new Date().toISOString();
  await writeFile(join(output,'summary.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify({event:'finished',runId:report.runId,status:report.status,error:report.error,
    modelRequests:report.modelRequests,inputTokens:report.inputTokens,artifacts:report.generatedXlsx?.length}));
  database.close();
}
