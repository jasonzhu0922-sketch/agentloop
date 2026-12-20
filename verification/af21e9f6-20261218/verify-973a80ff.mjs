// A new isolated Run using the archived input. Never resume or replay its Actions.
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';
import { parseEnv } from 'node:util';
import { pathToFileURL } from 'node:url';
import { RouterIntegrations, loadHostIntegrationTools } from '../../apps/agentloop-multi-runtime/src/runtime-host/service/router-integrations.ts';

const candidate = resolve(process.env.STANDARD_EXECUTION_CANDIDATE_ROOT ?? resolve(import.meta.dirname, 'candidate-package'));
const { RunService, AppDatabase, SkillService, LlmProviderRegistry, prepareRuntimeExecutor, verifyRuntimeExecutor, createStepExecutionStrategyProfile }
  = await import(pathToFileURL(join(candidate, 'dist/index.js')).href);
const output = resolve(process.env.STANDARD_EXECUTION_OUTPUT ?? resolve(import.meta.dirname, 'live-original'));
// An existing acceptance directory must never be silently reused or overwritten.
process.umask(0o077);
await mkdir(output, {recursive:false});
const archive = resolve('apps/agentloop-multi-runtime/data/runtime-archives/8c73d14c8ba7b021356699af84c16b429ae277088fd7612d162fefcd2f241f5e/d0d8ff7e1e3b96a3d0fc5e33a800795321d14afcb0dac2e5abfcaee66f0541c4');
const snapshot = JSON.parse(await readFile(join(archive, 'snapshots/398-f3686e8a65c31a349c2b69c5cac19ef3f4c60febd7d5ba9cfcac4f42f30b312d.json'), 'utf8'));
const original = snapshot.summary.run;
assert.equal(original.input, '分析一下附件的绩效评价情况。要注意分组打分差异');
assert.equal(snapshot.tables.sources.length,1);
assert.equal(snapshot.tables.sources[0].sha256,'d1c9e20e34ade17a9487e27a6b4e90c092751a442f46d7866c973704bd9277ec');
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
assert.equal(models.configuration.models[modelKey].displayName, '宝武 DeepSeek');
assert.equal(models.configuration.models[modelKey].providerModel, 'DeepSeek-V4-flash-GC');
const integrations = await loadHostIntegrationTools({client:new RouterIntegrations({routerUrl, runtimeId:'general-01', token}),
  mcpConfigPath:resolve('apps/agentloop-multi-runtime/config/mcp-servers.json'), webDisabled:false, webOptions:{}, warn:()=>{}});
const strategy = JSON.parse(await readFile('apps/agentloop-multi-runtime/config/step-execution-strategy.json', 'utf8'));
const python = resolve('apps/agentloop-multi-runtime/data/local/runtime-tools/bin/python3');
const workspaceRoot = join(output, 'workspace');
await mkdir(workspaceRoot, {recursive:true});
const executor = await prepareRuntimeExecutor({id:'standard-execution-verification', python,
  environment:{PYTHONDONTWRITEBYTECODE:'1', RUNTIME_PYTHON:python}, sandbox:{mode:'required'}});
const executorCheck = await verifyRuntimeExecutor(executor, {workspaceRoot, pythonModules:['pandas','openpyxl']});
const database = new AppDatabase(join(output, 'runtime.sqlite'));
const registry = LlmProviderRegistry.fromConfigObject(models.configuration, models.credentials);
const assessmentMode=process.argv.includes("--model-assessment") ? "model" : "auto_approve";
const runs = new RunService({database, skills:new SkillService(database), workspaceRoot, runtimeExecutor:executor,
  tools:integrations.tools, modelFactory:()=>registry.create(modelKey), defaultModelKey:modelKey,
  assessmentMode, stepExecutionStrategy:createStepExecutionStrategyProfile(strategy.profile,strategy.projection),
  stepCandidateControl:true, promptLayout:'history-prefix-v1', maxSteps:20, timeZone:'Asia/Shanghai'});
const manifest = JSON.parse(await readFile(join(candidate, '../source-manifest.json'), 'utf8'));
const report = {assessmentMode,originalRunId:original.id, candidateSourceSha256:manifest.sourceSha256, modelKey, providerModel:models.configuration.models[modelKey].providerModel,
  catalogRevision:models.revision, executorCheck, startedAt:new Date().toISOString(),
  boundary:'Isolated compiled candidate + actual Multi model/integration catalog. New Run, unchanged user input and original attachment. No installed Host restart or historical Action replay.'};
const owner = original.owner_user_id;
let started;
const begin = performance.now();
try {
  const sourceIds = [];
  for (const source of snapshot.tables.sources) {
    const content = await readFile('/Users/zhujun/数据资产管理中心/2026年7月至11月绩效汇总清单（剔除联合团队）.xlsx');
    assert.equal(createHash('sha256').update(content).digest('hex'), source.sha256);
    sourceIds.push((await runs.uploadSource(owner, {originalName:source.original_name, mimeType:source.mime_type, content})).id);
  }
  started = await runs.startConversation(owner, original.input, {allowDangerousTools:true, modelKey, sourceIds});
  report.runId = started.id;
  console.log(JSON.stringify({event:'started', runId:started.id, model:report.providerModel}));
  const deadline = Date.now()+420000;
  let seen = 0;
  for (;;) {
    const events = await runs.events(owner, started.id);
    for (const event of events.filter(event=>event.seq>seen)) {
      if (['model.request.completed','tool.completed','tool.rejected','recovery.proposal_rejected'].includes(event.type)) {
        console.log(JSON.stringify({event:event.type, seq:event.seq, step:event.data.step, phase:event.data.phase,
          tool:event.data.toolName, code:event.data.code, durationMs:event.data.durationMs}));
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
  integrations.close?.();
  database.close();
}
