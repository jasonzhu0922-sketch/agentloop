// Isolated real-model verification. Never restarts an application or rewrites historical Runs.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { parseEnv } from 'node:util';
import { AppDatabase } from '../prompt-tool-optimization-20261215/candidate/package/dist/storage/database.js';
import { RunService } from '../prompt-tool-optimization-20261215/candidate/package/dist/runtime/run-service.js';
import { SkillService } from '../prompt-tool-optimization-20261215/candidate/package/dist/skills/skill-service.js';
import { LlmProviderRegistry } from '../prompt-tool-optimization-20261215/candidate/package/dist/runtime/provider-registry.js';
import { CanonicalRunStateRepository } from '../prompt-tool-optimization-20261215/candidate/package/dist/runtime/canonical-run-state-repository.js';

const option = key => process.argv.includes(key) ? process.argv[process.argv.indexOf(key) + 1] : undefined;
if (!option('--config') || !option('--output')) throw Error('--config and --output are required');
const output = resolve(option('--output')); await mkdir(output, { recursive: true });
const key = option('--model') ?? 'deepseek-v4-flash';
const config = JSON.parse(await readFile(resolve(option('--config')), 'utf8'));
const env = { ...(option('--env') ? parseEnv(await readFile(resolve(option('--env')), 'utf8')) : {}), ...process.env };
const selected = config.models[key]; if (!selected) throw Error('Selected model is unavailable');
config.providers[selected.providerKey] = { ...config.providers[selected.providerKey], timeoutMs: 60000, maxAttempts: 1 };
const registry = LlmProviderRegistry.fromConfigObject(config, env);
const requestLimit = Number(option('--max-model-requests') ?? '20');
let modelRequests = 0;
const boundedModel = () => {
  const adapter = registry.create(key);
  return new Proxy(adapter, { get(target, key) {
    const value = Reflect.get(target, key, target);
    if (typeof value !== 'function') return value;
    if (key !== 'complete' && key !== 'streamComplete') return value.bind(target);
    return (...args) => {
      if (modelRequests >= requestLimit) throw new Error('Synthetic verification model-request budget exhausted');
      modelRequests++;
      console.log(JSON.stringify({ request: modelRequests, phase: args[0]?.phase }));
      return Reflect.apply(value, target, args);
    };
  } });
};
const database = new AppDatabase(join(output, 'runtime.sqlite'));
const runs = new RunService({ database, workspaceRoot: output, skills: new SkillService(database), assessmentMode: 'model',
  assessmentProtocol: 'result-context-v1', modelFactory: boundedModel, planningDraftProtocol: 'v2', stepCandidateControl: true,
  promptLayout: 'history-prefix-v1', maxSteps: 12 });
const goal = '请直接生成并交付一个 result.json 文件。文件内容为 {"billId":"195241","serialNo":"L2026121300000000004","zero":0,"flag":false,"empty":null}，字段和值必须原样保留，不查询外部系统，不添加其他文件。';
const report = { boundary: 'Current source, isolated SQLite; real resolver/PlanDraft-v2/execution/model Assessment/terminal publication. Synthetic data only; no deployment or historical Run mutation.', modelKey: key, modelRequestLimit: requestLimit, startedAt: new Date().toISOString() };
try {
  const started = await runs.startConversation('result-context-verification', goal, { modelKey: key, allowDangerousTools: true }); report.runId = started.id;
  const deadline = Date.now() + 240000;
  for (;;) {
    const run = await runs.get('result-context-verification', started.id);
    if (run.status !== 'running' || run.assessment || await runs.currentHumanLoop('result-context-verification', started.id)) {
      report.status = run.status; report.assessmentPending = Boolean(run.assessment); break;
    }
    if (Date.now() > deadline) { report.timedOut = true; await runs.cancel('result-context-verification', started.id); break; }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  await runs.whenRunIdle(started.id);
  const events = await runs.events('result-context-verification', started.id);
  const state = await new CanonicalRunStateRepository(database).getOptional(started.id);
  report.protocol = state?.executionProtocol;
  report.canonical = state ? { stateId: state.stateId, revision: state.revision, phase: state.phase,
    targets: Object.values(state.targets).map(target => ({ targetId: target.targetId, status: target.status, kind: target.kind, format: target.format })) } : undefined;
  report.failures = events.filter(event => event.type === 'model.request.failed' || event.type === 'run.failed')
    .map(event => ({ type: event.type, code: event.data.code, message: event.data.message }));
  report.assessments = events.filter(event => event.type === 'skill.compliance.assessed').map(event => ({ approved: event.data.approved,
    publicationIdentityDigest: event.data.publicationIdentityDigest, method: event.data.assessmentMethod }));
  report.rejections = events.filter(event => /assessment.validation.rejected|candidate.control_rejected|candidate.rejected/.test(event.type))
    .map(event => ({ type: event.type, reason: event.data.reason ?? event.data.validationError ?? event.data.feedback }));
  report.tools = events.filter(event => event.type === 'tool.completed' || event.type === 'tool.failed').map(event => ({ type: event.type, name: event.data.toolName }));
  report.modelCalls = events.filter(event => event.type === 'model.request.completed').map(event => ({ phase: event.data.phase, usage: event.data.usage }));
  const artifacts = await runs.processArtifacts('result-context-verification', started.id);
  report.artifacts = [];
  for (const artifact of artifacts) {
    const row = { path: artifact.path, bytes: artifact.bytes, registered: artifact.registration?.status === 'registered' };
    if (artifact.path.endsWith('result.json')) {
      const { content } = await runs.readProcessArtifact('result-context-verification', started.id, artifact.id);
      try { row.matches = JSON.stringify(JSON.parse(content.toString('utf8'))) === JSON.stringify({ billId: '195241', serialNo: 'L2026121300000000004', zero: 0, flag: false, empty: null }); }
      catch { row.matches = false; }
    }
    report.artifacts.push(row);
  }
  report.passed = state?.phase === 'completed' && report.assessments.some(row => row.approved && row.publicationIdentityDigest)
    && report.artifacts.length === 1 && report.artifacts[0].matches && report.artifacts[0].registered;
} catch (error) { report.error = { code: error.code ?? error.name, message: String(error.message).slice(0, 400) }; report.passed = false; }
finally {
  report.modelRequests = modelRequests; report.finishedAt = new Date().toISOString(); await runs.closeRunEvents(); await database.close();
  await writeFile(join(output, 'summary.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ status: report.status, passed: report.passed, assessmentCount: report.assessments?.length, rejectionCount: report.rejections?.length, error: report.error }));
}
if (!report.passed) process.exitCode = 1;
