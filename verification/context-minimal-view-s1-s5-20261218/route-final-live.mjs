import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { parseEnv } from 'node:util';
import { createHash } from 'node:crypto';
import { AppDatabase, RunService, SkillService, LlmProviderRegistry, loadMcpToolsFromConfig, CanonicalRunStateRepository } from '@zhujun/agentloop';

const root = resolve('verification/context-minimal-view-s1-s5-20261218');
const out = join(root, 'private/route-final'); await mkdir(out, { recursive: true, mode: 0o700 });
await mkdir(join(out, 'workspace'), { recursive: true });
const env = { ...parseEnv(await readFile('apps/agentloop-multi-runtime/.env', 'utf8')), ...process.env };
const response = await fetch('http://127.0.0.1:8788/v1/internal/model-configuration', {
  method: 'POST', headers: { authorization: `Bearer ${env.RUNTIME_DISPATCH_TOKEN ?? 'development-dispatch-token-123'}`, 'content-type': 'application/json' },
  body: JSON.stringify({ runtimeId: 'general-01' }), signal: AbortSignal.timeout(10000),
});
if (!response.ok) throw Error('Model catalog unavailable: ' + response.status);
const catalog = await response.json(), modelKey = 'deepseek-v4-flash';
const registry = LlmProviderRegistry.fromConfigObject(catalog.configuration, catalog.credentials);
const config = JSON.parse(await readFile('apps/agentloop-multi-runtime/config/mcp-servers.json', 'utf8'));
const loaded = await loadMcpToolsFromConfig({ servers: config.servers.filter(server => server.key === 'amap-maps') }, env);
if (loaded.tools.length !== 15) throw Error('Exact operation discovery unavailable');
const database = new AppDatabase(join(out, 'runtime.sqlite')), requests = [], observations = [], owner = 'minimal-route-verification';
const wrap = model => new Proxy(model, { get(t, p) {
  const fn = Reflect.get(t, p, t); if (typeof fn !== 'function') return fn;
  if (!['complete', 'streamComplete'].includes(String(p))) return fn.bind(t);
  return async (...args) => {
    const q = args[0]; if (requests.length >= 45) throw Error('Verification request budget exceeded');
    const row = { runId: q.runId, phase: q.phase, tools: q.tools.map(tool => tool.name), runtimeCharacters: q.runtimeContext?.content.length ?? 0, startedAt: Date.now() };
    requests.push(row); const r = await Reflect.apply(fn, t, args); row.usage = r.usage; row.elapsedMs = Date.now() - row.startedAt; return r;
  };
} });
const tools = loaded.tools.map(tool => ({ ...tool, execute: async (context, input) => {
  const result = await tool.execute(context, input);
  observations.push({ runId: context.grant.runId, name: tool.name, arguments: input, result }); return result;
} }));
const runs = new RunService({ database, skills: new SkillService(database), workspaceRoot: join(out, 'workspace'),
  modelFactory: () => wrap(registry.create(modelKey)), modelKeys: [modelKey], defaultModelKey: modelKey,
  assessmentMode: 'model', stepCandidateControl: true, promptLayout: 'history-prefix-v1', maxSteps: 16, tools,
  toolExecutionPlugins: [{ id: 'verification.readonly-map', version: '1', evaluate: ({ tool }) =>
    tool.source && !['maps_geo', 'maps_direction_driving', 'maps_distance'].includes(tool.source.toolName)
      ? { decision: 'deny', code: 'verification_read_scope', reason: 'Only geocoding, driving routes and distance reads are in this verification scope' }
      : { decision: 'allow' } }],
});
const report = { modelKey, catalogRevision: catalog.revision, startedAt: new Date().toISOString(), turns: [], requests,
  boundary: 'Isolated current-source RunService. Three new Runs in one conversation; real read-only Amap source; no live history replay or service restart.' };
let conversationId;
const cpu = process.cpuUsage();
try {
  for (const question of [
    '请只使用高德地图 amap-maps 查询上海到杭州的自驾路线，给出总里程和预计行车时间。',
    '终点改成武汉，起点仍是上海，其余要求保持。',
    '终点再改成乌鲁木齐，起点仍是上海，其余要求保持。',
  ]) {
    const run = await runs.startConversation(owner, question, { modelKey, ...(conversationId ? { conversationId } : {}) });
    conversationId = run.conversationId; const started = Date.now();
    for (;;) {
      const current = await runs.get(owner, run.id);
      if (current.status !== 'running' || current.assessment || await runs.currentHumanLoop(owner, run.id) || !runs.isRunExecuting(run.id)) break;
      if (Date.now() - started > 360000) { await runs.cancel(owner, run.id); break; }
      await new Promise(done => setTimeout(done, 500));
    }
    await runs.whenRunIdle(run.id);
    const current = await runs.get(owner, run.id), events = await runs.events(owner, run.id);
    const state = await new CanonicalRunStateRepository(database).get(run.id);
    const row = { runId: run.id, question, status: current.status, errorCode: current.errorCode, elapsedMs: Date.now() - started,
      resolution: state.intent.turnResolution, rejections: events.filter(event => /resolution_rejected|proposal_rejected/.test(event.type)).map(event => ({ type: event.type, feedback: event.data.feedback })),
      sourceCalls: observations.filter(observation => observation.runId === run.id).map(({ name, arguments: args, result }) => ({ name, arguments: args, resultSha256: createHash('sha256').update(JSON.stringify(result)).digest('hex') })),
      formallyPublished: events.some(event => event.type === 'terminal.delivery_committed'),
    };
    report.turns.push(row); await writeFile(join(out, run.id + '-answer.txt'), current.output ?? '', { mode: 0o600 });
    console.log(JSON.stringify({ runId: run.id, status: current.status, calls: row.sourceCalls.length, rejections: row.rejections.length }));
    if (current.status !== 'completed') break;
  }
} catch (error) { report.error = { code: error.code ?? error.name, message: String(error.message).replace(/https?:\/\/\S+/g, '[endpoint]').slice(0, 500) }; }
finally {
  report.cpuMicroseconds = process.cpuUsage(cpu); report.finishedAt = new Date().toISOString();
  report.acceptance = 'Pending independent check of current endpoint, exact map results, distance/duration and full answer.';
  await writeFile(join(out, 'observations.json'), JSON.stringify(observations), { mode: 0o600 });
  await writeFile(join(root, 'route-final-summary.json'), JSON.stringify(report, null, 2));
  await runs.closeRunEvents(); await database.close(); await loaded.close?.();
}
