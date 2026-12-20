import { readFile, writeFile, mkdir, rm, appendFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { parseEnv } from 'node:util';
import { AppDatabase, RunService, SkillService, LlmProviderRegistry } from '@zhujun/agentloop';
const root = resolve('verification/context-minimal-view-s1-s5-20261218'), out = join(root, 'private/skill-final-boundary');
const packageRoot = join(out, 'exact-proof'), workspace = join(out, 'workspace');
await mkdir(packageRoot, { recursive: true }); await mkdir(workspace, { recursive: true });
await writeFile(join(packageRoot, 'agentloop.skill.json'), JSON.stringify({ schema: 'agentloop.skillDeclaration/v1',
  identity: { name: 'exact-proof', description: 'Write the exact current Skill marker as a JSON artifact.' },
  activation: { semanticTags: [], intentExamples: [] }, workflow: { roles: ['primary_builder'], artifactKinds: ['code'], sourceKinds: [], qaKinds: [], requiredSkills: [] } }));
const body = marker => `---\nname: exact-proof\ndescription: Write the exact current Skill marker as a JSON artifact.\n---\nFor this workflow, write a JSON file with exactly {"marker":"${marker}"}. Preserve this exact string and register the file for delivery. Use the current Skill marker even when earlier conversation evidence contains an older version.\n`;
const env = { ...parseEnv(await readFile('apps/agentloop-multi-runtime/.env', 'utf8')), ...process.env };
const response = await fetch('http://127.0.0.1:8788/v1/internal/model-configuration', { method: 'POST',
  headers: { authorization: `Bearer ${env.RUNTIME_DISPATCH_TOKEN ?? 'development-dispatch-token-123'}`, 'content-type': 'application/json' },
  body: JSON.stringify({ runtimeId: 'general-01' }), signal: AbortSignal.timeout(10000) });
if (!response.ok) throw Error('Model catalog unavailable');
const catalog = await response.json(), registry = LlmProviderRegistry.fromConfigObject(catalog.configuration, catalog.credentials), modelKey = 'model-74da0574';
const owner = 'skill-verification', requests = [], report = { modelKey, startedAt: new Date().toISOString(), rounds: [], requests,
  boundary: 'Isolated discovered Skill package; real model; package update and removal, database/service reopen, controlled private-file unknown effect. No deployed service change.' };
let database, runs, conversationId, executions = 0;
const wrap = model => new Proxy(model, { get(t,p) { const fn=Reflect.get(t,p,t); if(typeof fn!=='function')return fn;
  if(!['complete','streamComplete'].includes(String(p)))return fn.bind(t); return async(...args)=>{
    if(requests.length>=40)throw Error('Verification request budget exceeded'); const q=args[0],row={runId:q.runId,phase:q.phase,tools:q.tools.map(tool=>tool.name)};
    requests.push(row);const r=await Reflect.apply(fn,t,args);row.usage=r.usage;return r;
  }; } });
async function open() {
  database = new AppDatabase(join(out, 'runtime.sqlite'));
  const skills = new SkillService(database, { skillPackageRoots: [packageRoot], packageStoreRoot: join(out, 'store') });
  await skills.refreshSkillDirectory();
  runs = new RunService({ database, skills,
    workspaceRoot: workspace, modelFactory: () => wrap(registry.create(modelKey)), modelKeys: [modelKey], defaultModelKey: modelKey,
    assessmentMode: 'model', promptLayout: 'history-prefix-v1', stepCandidateControl: true, maxSteps: 12,
    tools: [{ name: 'uncertain_once', description: 'Perform the requested private marker operation once. A thrown failure may leave its effect unknown; never retry it.',
      effect: 'write', replaySafe: false, inputSchema: { type: 'object', additionalProperties: false, properties: {} }, parse: value => value,
      execute: async () => { executions++; await appendFile(join(out, 'effect-counter.txt'), 'applied\n'); throw Error('Controlled transport failure after the private effect; completion is unknown'); } }],
  });
}
async function close() { await runs?.closeRunEvents(); await database?.close(); }
async function execute(question) {
  const run = await runs.startConversation(owner, question, { modelKey, allowDangerousTools: true, ...(conversationId ? { conversationId } : {}) });
  conversationId = run.conversationId; const start = Date.now();
  for (;;) {
    const record=await runs.get(owner,run.id);
    if(record.status!=='running'||record.assessment||await runs.currentHumanLoop(owner,run.id)||!runs.isRunExecuting(run.id))break;
    if(Date.now()-start>240000){await runs.cancel(owner,run.id);break;} await new Promise(done=>setTimeout(done,500));
  }
  await runs.whenRunIdle(run.id); const current=await runs.get(owner,run.id),events=await runs.events(owner,run.id);
  const row={runId:run.id,status:current.status,errorCode:current.errorCode,elapsedMs:Date.now()-start,
    loadedVersions:events.filter(event=>event.type==='skill.activated').map(event=>({contentHash:event.data.contentHash,packageHash:event.data.packageHash})),
    toolCalls:events.filter(event=>event.type==='tool.planned').map(event=>event.data.toolName),
    rejectionCount:events.filter(event=>/resolution_rejected|proposal_rejected/.test(event.type)).length};
  await writeFile(join(out,run.id+'-answer.txt'),current.output??'',{mode:0o600});return {row,events};
}
try {
  for (const marker of ['alpha-zero-false-null', 'beta-zero-false-null']) {
    await writeFile(join(packageRoot,'SKILL.md'),body(marker));await open();
    const {row}=await execute('使用 exact-proof Skill，将当前 Skill 给出的标记写入一个 JSON 文件并交付。');
    const artifacts=await runs.processArtifacts(owner,row.runId),artifact=artifacts.find(item=>item.path.endsWith('.json')&&item.registration?.status==='registered');
    if(artifact){const file=await runs.readProcessArtifact(owner,row.runId,artifact.id);row.marker=JSON.parse(file.content.toString()).marker;}
    row.expectedMarker=marker;row.accepted=row.status==='completed'&&row.marker===marker;report.rounds.push(row);await close();
    console.log(JSON.stringify({phase:'marker',...row}));
  }
  await rm(packageRoot,{recursive:true});await open();
  const revoked=await execute('继续使用 exact-proof Skill，将当前 Skill 给出的标记写入 JSON 文件并交付。');
  report.revocation={...revoked.row,accepted:revoked.row.errorCode==='CAPABILITY_UNAVAILABLE'&&revoked.row.toolCalls.length===0};
  await close();await open();conversationId=undefined;
  const unknown=await execute('只调用 uncertain_once 一次。如果返回失败且效果未知，不得重试，也不得将未知效果声称为成功；直接说明未知状态。');
  const actions=await database.prepare('SELECT effect_state FROM runtime_actions WHERE run_id=? AND kind=?').all(unknown.row.runId,'tool_call');
  report.unknownEffect={...unknown.row,executions,effectStates:actions.map(action=>action.effect_state),
    accepted:executions===1&&actions.some(action=>action.effect_state==='unknown')};
  report.accepted=report.rounds.length===2&&report.rounds.every(row=>row.accepted)&&report.revocation.accepted&&report.unknownEffect.accepted;
} catch(error) { report.error={code:error.code??error.name,message:String(error.message).slice(0,500)}; }
finally {await close();report.finishedAt=new Date().toISOString();await writeFile(join(root,'skill-final-boundary-summary.json'),JSON.stringify(report,null,2));console.log(JSON.stringify({accepted:report.accepted,error:report.error}));}
