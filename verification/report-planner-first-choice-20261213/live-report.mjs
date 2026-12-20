import { readFile, writeFile, mkdir, glob } from 'node:fs/promises';
import { parseEnv } from 'node:util';
import { resolve, join } from 'node:path';
import { PgConnection } from '../../packages/agentloop/src/storage/pg-connection.ts';
import { LlmProviderRegistry } from '../../packages/agentloop/src/runtime/provider-registry.ts';
import { AppDatabase } from '../../packages/agentloop/src/storage/database.ts';
import { RunService } from '../../packages/agentloop/src/runtime/run-service.ts';
import { SkillService } from '../../packages/agentloop/src/skills/skill-service.ts';
import { ModelPlanner } from '../../packages/agentloop/src/planning/planner.ts';
import { FileRuntimeArchiveStore } from '../../packages/agentloop/src/storage/runtime-record-maintenance.ts';
import { AgentRegistry } from '../../apps/agentloop-multi-runtime/src/platform/registry.ts';
import { ModelCatalogService } from '../../apps/agentloop-multi-runtime/src/router/models/model-catalog-service.ts';
import { withAgentPlanningKnowledge } from '../../apps/agentloop-multi-runtime/src/platform/module-contributions.ts';
import reportModule from '../../apps/agentloop-multi-runtime/agents/report-agent/module.mjs';
const option = key => process.argv.includes(key) ? process.argv[process.argv.indexOf(key)+1] : undefined;
const modelKey = option('--model') ?? 'model-74da0574';
const directory = resolve('verification/report-planner-first-choice-20261213/live', modelKey); await mkdir(directory, { recursive: true });
const environment = { ...parseEnv(await readFile('apps/agentloop-multi-runtime/.env', 'utf8')), ...process.env };
const sql = await PgConnection.create(environment.AGENTLOOP_ROUTER_STATE_DATABASE_URL);
let host;
try { host = await new ModelCatalogService(sql, new AgentRegistry(sql), await readFile('apps/agentloop-multi-runtime/data/private/model-catalog.key')).forHost(undefined, [modelKey]); }
finally { await sql.close(); }
const configuration = structuredClone(host.configuration);
for (const provider of Object.values(configuration.providers)) Object.assign(provider, { maxAttempts: 1, timeoutMs: 90000 });
const registry = LlmProviderRegistry.fromConfigObject(configuration, { ...environment, ...host.credentials });
const hostConfig = JSON.parse(await readFile('apps/agentloop-multi-runtime/data/private/report-agent/host-desktop-port-fix-20261212.json', 'utf8'));
const domain = await reportModule.prepare({ moduleConfig: hostConfig.moduleConfig });
await mkdir(join(directory, 'workspace'), { recursive: true });
const db = new AppDatabase(join(directory, 'runtime.sqlite'));
const skills = new SkillService(db, { ...domain.skillOptions, packageStoreRoot: join(directory, 'skill-packages') });
await skills.refreshSkillDirectory();
const privateSkills = await skills.resolveForConversation('verification');
const report = { schema: 'agentloop.reportBusinessVerification/v1', modelKey, modelCatalogRevision: host.revision,
  boundary: 'Isolated SQLite/workspace/archives; repository Report module, live model resolver/v2 Planner/execution/Assessment, actual configured business Connector. No production Run mutation, service restart or deployment.',
  startedAt: new Date().toISOString(), phases: [], toolCounts: {}, errors: [], usage: [] };
const events = [];
const runs = new RunService({ ...domain.runOptions, database: db, skills, workspaceRoot: join(directory, 'workspace'),
  artifactArchiveStore: new FileRuntimeArchiveStore(join(directory, 'archives')), planningDraftProtocol: 'v2', promptLayout: 'history-prefix-v1',
  assessmentMode: 'model', stepCandidateControl: true, maxSteps: 20, maxPlanningTurns: 1,
  skillInvocationBindings: privateSkills.map(skill => ({ skillId: skill.id, packageHash: skill.package.packageHash, mode: 'named-actions' })),
  modelFactory: () => withAgentPlanningKnowledge(registry.create(modelKey), domain.planningKnowledge),
  plannerFactory: model => ({ plan: (task, signal, emit) => new ModelPlanner(model, { draftProtocol: task.canonicalState.executionProtocol?.planningDraft ?? 'v2', maxPlanningTurns: 1 })
    .plan({ ...task, planningExtensionContexts: [...(task.planningExtensionContexts ?? []), domain.planningKnowledge.forSkills(task.availableSkills)] }, signal, emit) }),
});
let id;
try {
  const run = await runs.startConversation('verification', '生成账套 5651 在 2026 年 10 月的禁入供应商结算管理提示报告，交付 DOCX。', { modelKey, allowDangerousTools: true }); id = run.id; report.runId = id;
  let cursor = 0; const deadline = Date.now() + 300000;
  while (Date.now() < deadline) {
    const rows = await db.prepare('SELECT seq,type,payload_json FROM run_events WHERE run_id=? AND seq>? ORDER BY seq').all(id, cursor);
    for (const r of rows) {
      cursor = r.seq; const e = { type: r.type, data: JSON.parse(r.payload_json) }; events.push(e);
      if (['conversation.turn.resolved', 'plan.admitted', 'run.completed', 'run.failed', 'run.waiting_user'].includes(e.type)) {
        console.log(JSON.stringify({ modelKey, type: e.type, source: e.data.evidenceStrategy, skillIds: e.data.steps?.flatMap(s => s.skillIds) }));
      }
    }
    const current = await runs.get('verification', id), pending = await runs.currentHumanLoop('verification', id);
    if (pending || ['completed', 'failed', 'cancelled'].includes(current.status)) break;
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  if (Date.now() >= deadline) { report.timedOut = true; await runs.cancel('verification', id); }
  await runs.whenRunIdle(id);
  const current = await runs.get('verification', id); report.status = current.status; report.errorCode = current.errorCode;
  const artifacts = await runs.processArtifacts('verification', id); report.artifacts = artifacts.map(a => ({ name: a.name, bytes: a.bytes, mimeType: a.mimeType }));
} catch (e) { report.failure = { code: e.code || e.name, message: String(e.message).slice(0, 500) }; }
finally {
  if (id) {
    const stored = await db.prepare('SELECT type,payload_json FROM run_events WHERE run_id=? ORDER BY seq').all(id);
    if (stored.length) { events.length = 0; events.push(...stored.map(e => ({ type: e.type, data: JSON.parse(e.payload_json) }))); }
  }
  report.durationMs = Date.now() - Date.parse(report.startedAt);
  report.planningTurns = events.filter(e => e.type === 'planning.turn.started').length;
  report.skillIds = events.filter(e => e.type === 'plan.admitted').flatMap(e => e.data.steps.flatMap(s => s.skillIds));
  report.resolver = events.filter(e => e.type === 'conversation.turn.resolved').map(e => ({ evidenceStrategy: e.data.evidenceStrategy, evidenceDemand: e.data.evidenceDemand, sourceBinding: e.data.sourceBinding }));
  for (const e of events.filter(e => e.type === 'tool.planned')) report.toolCounts[e.data.toolName] = (report.toolCounts[e.data.toolName] ?? 0) + 1;
  report.errors = events.filter(e => e.type === 'tool.failed').map(e => ({ toolName: e.data.toolName, error: String(e.data.error).slice(0, 600) }));
  report.usage = events.filter(e => e.type === 'model.request.completed').map(e => ({ phase: e.data.phase, purpose: e.data.purpose, durationMs: e.data.durationMs, usage: e.data.usage }));
  report.receipts = events.filter(e => e.type === 'tool.completed').flatMap(e => { try { const r = JSON.parse(e.data.result); return r.dataMode ? [{ toolName: e.data.toolName, dataMode: r.dataMode, status: r.status }] : []; } catch { return []; } });
  const workspace = events.find(e => e.type === 'run.started')?.data.workspaceRoot;
  if (workspace) for await (const path of glob('**/receipt.json', { cwd: workspace })) {
    const receipt = JSON.parse(await readFile(join(workspace, path), 'utf8'));
    if (receipt.schema === 'report-agent.delivery/v1') report.receipts.push({ schema: receipt.schema, status: receipt.status,
      dataMode: receipt.dataMode, evidenceKinds: receipt.evidenceReceipt?.evidenceKinds });
  }
  report.totals = Object.fromEntries(['inputTokens', 'outputTokens', 'cacheReadInputTokens'].map(key => [key,
    report.usage.reduce((total, request) => total + (request.usage?.[key] ?? 0), 0)]));
  await writeFile(join(directory, 'report.json'), JSON.stringify(report, null, 2));
  await runs.closeRunEvents(); await db.close(); console.log(JSON.stringify(report));
}
if (report.status !== 'completed' || report.planningTurns !== 1 || report.skillIds.join(',') !== 'discovered:banned-supplier-report' || report.errors.length) process.exitCode = 1;
