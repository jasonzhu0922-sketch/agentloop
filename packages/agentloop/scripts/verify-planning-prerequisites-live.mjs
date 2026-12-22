import { OPEN_WORK_POLICY } from "../src/runtime/work-policy.ts";
import { createDefaultPlanner } from "@zhujun/agentloop-planner-default";
import { createDefaultResolver } from "@zhujun/agentloop-resolver-default";
// Real model calls in isolated state; never restarts or submits to the user's running application.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { parseEnv } from 'node:util';
import { AppDatabase } from '../src/storage/database.ts';
import { FileRuntimeArchiveStore } from '../src/storage/runtime-record-maintenance.ts';
import { RunService } from '../src/runtime/run-service.ts';
import { SkillService } from '../src/skills/skill-service.ts';
import { LlmProviderRegistry } from '../src/runtime/provider-registry.ts';

const option = key => process.argv.includes(key) ? process.argv[process.argv.indexOf(key) + 1] : undefined;
const configPath = option('--config'), outputPath = option('--output');
if (!configPath || !outputPath) throw Error('--config and --output are required');
const output = resolve(outputPath), key = option('--model') || 'deepseek-v4-flash';
await mkdir(output, { recursive: true });
const environment = { ...(option('--env') ? parseEnv(await readFile(resolve(option('--env')), 'utf8')) : {}), ...process.env };
const config = JSON.parse(await readFile(resolve(configPath), 'utf8'));
const modelConfig = config.models[key];
if (!modelConfig) throw Error('Selected model is not configured');
config.providers[modelConfig.providerKey] = { ...config.providers[modelConfig.providerKey], maxAttempts: 1, timeoutMs: 60000 };
const registry = LlmProviderRegistry.fromConfigObject(config, environment);
const report = { schema: 'agentloop.prerequisiteVerification/v1', modelKey: key, providerModel: modelConfig.providerModel,
  boundary: 'Current source; real resolver, v2 Planner, execution and independent model Assessment in isolated SQLite/archives. No application restart or deployment.',
  cases: [] };
for (const sample of [
  { id: 'original-27ef1505', goal: '给我制作一份游戏介绍，可以是html格式的，文件要自包含。', expected: 'delivery' },
  { id: 'missing-specific-inputs', goal: '把两份文件合并吧', expected: 'waiting' },
].filter(sample => !option('--case') || sample.id === option('--case'))) {
  const directory = join(output, sample.id); await mkdir(directory, { recursive: true });
  const db = new AppDatabase(join(directory, 'runtime.sqlite'));
  const skills = new SkillService(db, { skillPackageRoots: [resolve('packages/agentloop-skills/skills/build-dashboard')], packageStoreRoot: join(directory, 'skills') });
  await skills.refreshSkillDirectory();
  const runs = new RunService({ decisions: { resolver: createDefaultResolver(), planner: createDefaultPlanner(), workPolicy: OPEN_WORK_POLICY }, database: db, skills, workspaceRoot: directory,
    artifactArchiveStore: new FileRuntimeArchiveStore(join(directory, 'archives')),
    modelFactory: () => registry.create(key), assessmentMode: 'advisory', stepCandidateControl: true,
    promptLayout: 'history-prefix-v1', maxSteps: 16 });
  const row = { id: sample.id, expected: sample.expected, startedAt: new Date().toISOString() };
  try {
    const started = await runs.startConversation('isolated-verification-owner', sample.goal, { modelKey: key, allowDangerousTools: true });
    row.runId = started.id;
    const deadline = Date.now() + 180000;
    for (;;) {
      const run = await runs.get('isolated-verification-owner', started.id), pending = await runs.currentHumanLoop('isolated-verification-owner', started.id);
      if (pending) {
        await runs.whenRunIdle(started.id);
        const reconciled = await runs.reconcileInterruptedRuns([started.id]);
        (row.waitingReconciliations ??= []).push(reconciled);
        if (reconciled) throw new Error('Waiting user prerequisite was treated as interrupted execution by Host reconciliation');
      }
      if (pending && sample.expected === 'delivery' && process.argv.includes('--answer-generation-question') && !row.supplementalAuthorization
        && pending.responseSchema.type === 'form' && pending.responseSchema.fields.every(field => ['text', 'textarea'].includes(field.valueType)
          || field.valueType === 'source_files' && !field.required && !(field.minFiles > 0))) {
        const answer = '请在原任务范围内自行选择合理的介绍对象和呈现方式，使用稳定常识，不要求时效事实；不要虚构用户提供的材料。';
        row.initialQuestion = { prompt: pending.prompt, responseSchema: pending.responseSchema };
        row.supplementalAuthorization = answer;
        await runs.respondHumanLoop('isolated-verification-owner', started.id, pending.id,
          Object.fromEntries(pending.responseSchema.fields.map(field => [field.id, field.valueType === 'source_files' ? [] : answer])), pending.revision);
        continue;
      }
      if (run.status !== 'running' || pending) {
        row.status = run.status; row.waiting = Boolean(pending); row.requestSchema = pending?.responseSchema;
        row.artifacts = (await runs.processArtifacts('isolated-verification-owner', started.id)).map(a => ({ id: a.id, name: a.name, bytes: a.bytes, registered: a.registration?.status === 'registered' }));
        break;
      }
      if (Date.now() > deadline) { row.timedOut = true; await runs.cancel('isolated-verification-owner', started.id); break; }
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    const events = await runs.events('isolated-verification-owner', started.id);
    row.resolution = events.find(e => e.type === 'conversation.turn.resolved')?.data;
    row.planningTurns = events.filter(e => e.type === 'planning.turn.started').length;
    row.resolverAttempts = events.filter(e => e.type === 'conversation.turn.attempt_started').length;
    row.resolverRejections = events.filter(e => e.type === 'conversation.turn.resolution_rejected').map(e => ({ category: e.data.category, feedback: e.data.feedback }));
    row.rejections = events.filter(e => e.type === 'planning.contract_failed').map(e => ({ stage: e.data.stage, code: e.data.errorCode, reason: e.data.validationError }));
    row.boundaries = events.filter(e => ['plan.admitted', 'run.waiting_user', 'run.completed', 'run.failed'].includes(e.type)).map(e => ({ type: e.type, reason: e.data.reason, code: e.data.code }));
    row.passed = sample.expected === 'waiting'
      ? row.waiting && row.requestSchema?.type === 'form'
        && row.requestSchema.fields.some(field => field.valueType === 'source_files' && field.required && field.minFiles === 2 && field.maxFiles === 2)
        && !events.some(e => e.type === 'plan.admitted') && !row.rejections.length && !row.resolverRejections.length
      : row.status === 'completed' && row.artifacts.some(a => a.registered && a.bytes > 0) && !row.rejections.length;
    row.firstDecisionPassed = row.passed && !row.resolverRejections.length && row.planningTurns <= 1;
  } catch (error) { row.error = { code: error.code || error.name, message: String(error.message).slice(0, 400) }; row.passed = false; }
  finally {
    await runs.closeRunEvents(); await db.close();
    report.cases.push(row); await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ sample: row.id, status: row.status, waiting: row.waiting, planningTurns: row.planningTurns, passed: row.passed, error: row.error }));
  }
}
if (!report.cases.every(row => row.passed)) process.exitCode = 1;
