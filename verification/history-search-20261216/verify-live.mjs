// Isolated synthetic archive, then real resolver / v2 Planner / execution / Assessment / publication.
import { readFile, writeFile, mkdir, cp } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { parseEnv } from 'node:util';
import { AppDatabase } from './candidate/package/dist/storage/database.js';
import { RunService } from './candidate/package/dist/runtime/run-service.js';
import { SkillService } from './candidate/package/dist/skills/skill-service.js';
import { LlmProviderRegistry } from './candidate/package/dist/runtime/provider-registry.js';
import { CanonicalRunStateRepository } from './candidate/package/dist/runtime/canonical-run-state-repository.js';
import { singleStepTestPlanner, approvingTestAssessor, TEST_MODEL_LIMITS } from '../../packages/agentloop/tests/runtime-test-helpers.ts';
const option = key => process.argv.includes(key) ? process.argv[process.argv.indexOf(key) + 1] : undefined;
const output = resolve(option('--output')); await mkdir(output, { recursive: true });
const config = JSON.parse(await readFile(resolve(option('--config')), 'utf8'));
const env = { ...parseEnv(await readFile(resolve(option('--env')), 'utf8')), ...process.env };
const key = option('--model') ?? 'deepseek-v4-flash', selected = config.models[key];
config.providers[selected.providerKey] = { ...config.providers[selected.providerKey], timeoutMs: 60000, maxAttempts: 1 };
const registry = LlmProviderRegistry.fromConfigObject(config, env);
const database = new AppDatabase(join(output, 'runtime.sqlite')), skills = new SkillService(database);
const actor = 'history-verification', conversationId = 'synthetic-archive';
const limit = 24;
let requests = 0, seedContent = '', now = Date.now() - 1000000;
const report = { boundary: 'Synthetic published historical Runs created by explicit test planner/assessor. Follow-up uses real resolver, planDraft/v2, execution, model Assessment and publication. Isolated SQLite and workspace; no app restart/install or production data.', modelKey: key, startedAt: new Date().toISOString() };
let runs;
try {
  const seeds = new RunService({ database, skills, workspaceRoot: output, clock: () => now++, planningDraftProtocol: 'v2',
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async () => ({ content: seedContent, finishReason: 'stop', toolCalls: [] }) }),
    plannerFactory: singleStepTestPlanner, assessorFactory: approvingTestAssessor });
  await seeds.ensureConversation(actor, conversationId, 'Synthetic archive');
  const padding = '统计快照通用说明，不含主体与期间；主体期间和原值见正文末尾。'.repeat(100);
  seedContent = JSON.stringify({ description: padding, subject: '华东', period: '2026-11', amount: 0, flag: false, empty: null });
  const source = await seeds.execute(actor, '归档统计快照', { conversationId }); report.expectedSourceRunId = source.id;
  seedContent = JSON.stringify({ description: padding, subject: '华北', period: '2026-12', amount: 999, flag: true, empty: 'none' });
  await seeds.execute(actor, '归档统计快照', { conversationId });
  for (let i = 0; i < 9; i++) { seedContent = `无关主体参考材料 ${i}，不是统计快照。`; await seeds.execute(actor, `讨论无关资料 ${i}`, { conversationId }); }
  await seeds.closeRunEvents();
  const boundedModel = () => {
    const adapter = registry.create(key);
    return new Proxy(adapter, { get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      if (key !== 'complete' && key !== 'streamComplete') return value.bind(target);
      return (...args) => {
        if (requests >= limit) throw Error('Synthetic verification request limit reached');
        requests++; console.log(JSON.stringify({ request: requests, phase: args[0]?.phase }));
        return Reflect.apply(value, target, args);
      };
    } });
  };
  runs = new RunService({ database, skills, workspaceRoot: output, modelFactory: boundedModel, planningDraftProtocol: 'v2',
    stepCandidateControl: true, assessmentMode: 'model', assessmentProtocol: 'result-context-v1', promptLayout: 'history-prefix-v1', maxSteps: 8 });
  const goal = '从本会话历史结果里找出华东主体、2026年11月的统计快照，用其中的 amount、flag、empty 三个原字段生成并交付 snapshot.json。只包含这三个字段，原值保持不变；不要重新查询或重新计算，不需要额外材料。';
  const started = await runs.startConversation(actor, goal, { conversationId, modelKey: key, allowDangerousTools: true }); report.runId = started.id;
  const deadline = Date.now() + 480000;
  for (;;) {
    const run = await runs.get(actor, started.id);
    const hil = await runs.currentHumanLoop(actor, started.id);
    if (run.status !== 'running' || run.assessment || hil) { report.status = run.status; report.assessmentPending = Boolean(run.assessment); report.hil = hil ? { title: hil.title, prompt: hil.prompt } : undefined; break; }
    if (Date.now() > deadline) { report.timedOut = true; await runs.cancel(actor, started.id); break; }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  await runs.whenRunIdle(started.id);
  const events = await runs.events(actor, started.id);
  const state = await new CanonicalRunStateRepository(database).getOptional(started.id);
  report.protocol = state?.executionProtocol;
  report.selectedRunId = state?.intent.turnResolution?.targetRunId;
  report.selectedResult = state?.intent.turnResolution?.targetResult;
  report.phase = state?.phase;
  report.searchDiagnostics = events.filter(e => e.type === 'conversation.history.read' && e.data.view === 'search').map(e => ({ matchCount: e.data.matchCount, coverage: e.data.searchCoverage }));
  report.history = events.filter(e => e.type === 'conversation.history.read').map(e => e.data);
  report.rejections = events.filter(e => /resolution_rejected|assessment.validation.rejected|candidate.control_rejected|planning.contract_failed/.test(e.type)).map(e => ({ type: e.type, feedback: e.data.feedback ?? e.data.validationError ?? e.data.reason }));
  report.failures = events.filter(e => e.type === 'model.request.failed' || e.type === 'run.failed').map(e => ({ type: e.type, code: e.data.code, message: e.data.message }));
  report.boundReads = events.filter(e => e.type === 'runtime.bound_results.prepared').map(e => e.data);
  report.tools = events.filter(e => e.type === 'tool.completed' || e.type === 'tool.failed').map(e => ({ type: e.type, name: e.data.toolName }));
  report.assessments = events.filter(e => e.type === 'skill.compliance.assessed').map(e => ({ approved: e.data.approved, digest: e.data.publicationIdentityDigest }));
  report.modelCalls = events.filter(e => e.type === 'model.request.completed').map(e => ({ phase: e.data.phase, purpose: e.data.purpose, usage: e.data.usage }));
  report.artifacts = [];
  for (const artifact of await runs.processArtifacts(actor, started.id)) {
    const row = { path: artifact.path, registered: artifact.registration?.status === 'registered' };
    if (artifact.path.endsWith('snapshot.json')) {
      const { content } = await runs.readProcessArtifact(actor, started.id, artifact.id);
      await writeFile(join(output, 'delivered-snapshot.json'), content);
      try { const value = JSON.parse(content.toString('utf8')); row.matches = Object.keys(value).sort().join(',') === 'amount,empty,flag' && value.amount === 0 && value.flag === false && value.empty === null; } catch { row.matches = false; }
    }
    report.artifacts.push(row);
  }
  report.passed = report.status === 'completed' && report.phase === 'completed' && report.selectedRunId === source.id
    && !report.hil && report.history.some(r => r.view === 'search')
    && (report.tools.some(t => t.name === 'read_result' && t.type === 'tool.completed') || report.boundReads.some(r => r.origin === 'runtime_input' && r.entries?.some(e => e.result.resultId === report.selectedResult?.resultId && e.integrity === 'verified' && e.complete)))
    && report.artifacts.length === 1 && report.artifacts[0].matches && report.artifacts[0].registered
    && report.assessments.some(a => a.approved && a.digest);
  report.firstDecisionPassed = report.passed && report.rejections.length === 0;
} catch (error) { report.error = { code: error.code ?? error.name, message: String(error.message).slice(0,400) }; report.passed = false; }
finally {
  report.requests = requests; report.finishedAt = new Date().toISOString();
  await runs?.closeRunEvents(); await database.close();
  await writeFile(join(output, 'summary.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ passed: report.passed, status: report.status, historyReads: report.history?.length, rejections: report.rejections?.length, hil: report.hil, error: report.error }));
}
