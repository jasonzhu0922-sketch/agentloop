import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { parseEnv } from 'node:util';
import { execFileSync } from 'node:child_process';
import { AppDatabase, runtimePersistence, LlmProviderRegistry, PgConnection } from '../../packages/agentloop/dist/index.js';
import { createAgentRuntime } from '../../apps/agentloop-multi-runtime/src/platform/runtime-factory.ts';
import { ModelCatalogService } from '../../apps/agentloop-multi-runtime/src/router/models/model-catalog-service.ts';
import { AgentRegistry } from '../../apps/agentloop-multi-runtime/src/platform/registry.ts';

const root = resolve('verification/runtime-executor-20261215/live-pdf');
await mkdir(root, { recursive: true });
const environment = { ...parseEnv(await readFile('apps/agentloop-multi-runtime/.env', 'utf8')), ...process.env };
const modelKey = 'model-74da0574';
const sql = await PgConnection.create(environment.AGENTLOOP_ROUTER_STATE_DATABASE_URL);
let catalog;
try { catalog = await new ModelCatalogService(sql, new AgentRegistry(sql),
  await readFile('apps/agentloop-multi-runtime/data/private/model-catalog.key')).forHost(undefined, [modelKey]); }
finally { await sql.close(); }
if (!catalog.configuration.models[modelKey]) throw Error('original model unavailable');
const registry = LlmProviderRegistry.fromConfigObject(catalog.configuration, catalog.credentials);
const database = new AppDatabase(join(root, 'runtime.sqlite'));
const python = resolve('apps/agentloop-multi-runtime/data/local/runtime-tools/bin/python3');
const original = resolve('apps/agentloop-multi-runtime/data/local/workspace/conversations/816753d6-926f-47e3-ae46-14cacab5fdf3');
const sources = [
  { name: '2603.16975v1.pdf', path: join(original, 'inputs/src_99e8623b23cf4f7683c4254cef3a7a36/2603.16975v1.pdf') },
  { name: '关于发布合同管理常见问题及提升合同管理质量的通知.pdf', path: join(original, 'inputs/src_b63ceed90ddc4452839ce7069a5021e1/关于发布合同管理常见问题及提升合同管理质量的通知.pdf') },
];
let runtime, runId;
const report = { sourceRun: 'e7d48c7a-3c90-4a81-b9ed-15805f6b112b', modelKey, startedAt: new Date().toISOString(),
  boundary: 'Isolated public cloud Runtime composition, original files and task, same configured model, v2 planning and standard sandbox executor; no live Run mutation or service restart.' };
try {
  runtime = await createAgentRuntime({ runtimeId: 'executor-pdf-acceptance', state: runtimePersistence(database), catalogue: database,
    namespace: 'executor-pdf-acceptance', workspaceRoot: join(root, 'workspace'), archiveRoot: join(root, 'archives'),
    skillOptions: { skillDirectories: [resolve('packages/agentloop-skills/skills/pdf')], packageStoreRoot: join(root, 'skills') },
    runOptions: { modelFactory: () => registry.create(modelKey), modelKeys: [modelKey], planningDraftProtocol: 'v2',
      assessmentMode: 'model', stepCandidateControl: true, promptLayout: 'history-prefix-v1', maxSteps: 18, maxPlanningTurns: 8,
      computerCommandEnvironment: { RUNTIME_PYTHON: python, NODE_PATH: resolve('node_modules') } },
    executorRequirements: { pythonModules: ['pypdf'] }, maxConcurrentRuns: 1, attachmentToken: 'isolated-verification-unused',
  });
  report.executor = runtime.executorVerification;
  const owner = 'executor-verification';
  const uploads = [];
  for (const source of sources) uploads.push(await runtime.runs.uploadSource(owner, {
    originalName: source.name, mimeType: 'application/pdf', content: await readFile(source.path),
  }));
  const run = await runtime.runs.startConversation(owner, '把两份文件合并吧', {
    modelKey, allowDangerousTools: true, sourceIds: uploads.map(source => source.id),
  });
  runId = run.id; report.runId = runId;
  console.log(JSON.stringify({ observation: 'run.started', runId, executor: runtime.runs.executorBinding }));
  const deadline = Date.now() + 360_000;
  let observed = 0;
  while (Date.now() < deadline) {
    const current = await runtime.runs.get(owner, runId);
    const events = await runtime.runs.events(owner, runId);
    for (const event of events.slice(observed)) if (['model.request.completed', 'tool.completed', 'tool.failed', 'candidate.approved', 'run.failed', 'run.completed'].includes(event.type)) {
      console.log(JSON.stringify({ seq: event.seq, type: event.type, tool: event.data.toolName, isError: event.data.isError, code: event.data.code }));
    }
    observed = events.length;
    if (current.status !== 'running' || await runtime.runs.currentHumanLoop(owner, runId)) break;
    await new Promise(done => setTimeout(done, 500));
  }
  if (runtime.runs.isRunExecuting(runId)) { report.timedOut = true; await runtime.runs.cancel(owner, runId); }
  await runtime.runs.whenRunIdle(runId);
  const current = await runtime.runs.get(owner, runId), events = await runtime.runs.events(owner, runId);
  report.status = current.status; report.errorCode = current.errorCode; report.output = current.output;
  report.toolFailures = events.filter(event => event.type === 'tool.failed' || event.type === 'tool.rejected' || (event.type === 'tool.completed' && event.data.isError))
    .map(event => ({ seq: event.seq, type: event.type, tool: event.data.toolName, code: event.data.code }));
  report.commands = events.filter(event => event.type === 'tool.planned' && event.data.toolName === 'computer_run_command')
    .map(event => ({ seq: event.seq, command: event.data.arguments?.command }));
  const artifacts = await runtime.runs.processArtifacts(owner, runId); report.artifacts = artifacts;
  const pdf = artifacts.find(artifact => artifact.path.endsWith('.pdf') && artifact.registration?.status === 'registered');
  if (pdf) {
    const delivered = await runtime.runs.readProcessArtifact(owner, runId, pdf.id);
    const saved = join(root, 'merged.pdf'); await writeFile(saved, delivered.content);
    const validation = execFileSync(python, ['-I', '-B', '-c', `import json,sys,hashlib
from pypdf import PdfReader
def pages(path):
 r=PdfReader(path)
 return [hashlib.sha256((p.get_contents().get_data() if p.get_contents() else b'')+str(p.mediabox).encode()+str(p.get('/Rotate',0)).encode()).hexdigest() for p in r.pages]
a,b,c=[pages(p) for p in sys.argv[1:]]
print(json.dumps({'sourcePages':[len(a),len(b)],'mergedPages':len(c),'pageStreamsAndGeometryPreserved':c==a+b or c==b+a}))`, sources[0].path, sources[1].path, saved], { encoding: 'utf8' });
    report.pdfValidation = JSON.parse(validation);
    report.downloadedArtifact = saved;
  }
  report.accepted = current.status === 'completed' && report.pdfValidation?.pageStreamsAndGeometryPreserved === true;
} catch (error) { report.failure = error instanceof Error ? error.message : String(error); }
finally {
  if (runtime) {
    if (runId && runtime.runs.isRunExecuting(runId)) { await runtime.runs.cancel('executor-verification', runId); await runtime.runs.whenRunIdle(runId); }
    await runtime.maintenance.close(); await runtime.history.worker?.close(); await runtime.runs.closeRunEvents();
  }
  await database.close(); report.finishedAt = new Date().toISOString();
  await writeFile(join(root, 'summary.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ observation: 'verification.completed', accepted: report.accepted, status: report.status, failure: report.failure }));
}
if (!report.accepted) process.exitCode = 1;
