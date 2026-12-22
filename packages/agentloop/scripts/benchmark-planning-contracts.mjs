import { OPEN_WORK_POLICY } from "../src/runtime/work-policy.ts";
import { createDefaultPlanner } from "@zhujun/agentloop-planner-default";
import { createDefaultResolver } from "@zhujun/agentloop-resolver-default";
// Isolated, fixed-data full-Run comparison. Never installs or changes a consumer.
import { readFile, mkdir, writeFile, appendFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
const arg = name => process.argv[process.argv.indexOf(name) + 1];
for (const name of ['--kernel', '--config', '--model', '--output']) if (!process.argv.includes(name)) throw Error(`Missing ${name}`);
const kernel = resolve(arg('--kernel')), output = resolve(arg('--output'));
const samples = Number(process.argv.includes('--samples') ? arg('--samples') : 3);
const layout = process.argv.includes('--layout') ? arg('--layout') : 'legacy';
const assessmentMode = process.argv.includes('--assessment-mode') ? arg('--assessment-mode') : 'advisory';
if (!['auto_approve', 'advisory'].includes(assessmentMode)) throw Error('Unknown --assessment-mode');
const entry = process.argv.includes('--entry') ? arg('--entry') : 'conversation';
if (!['conversation', 'direct'].includes(entry)) throw Error('--entry must be conversation or direct');
const scenarios = process.argv.includes('--scenarios') ? arg('--scenarios').split(',') : ['initial', 'recovery'];
if (scenarios.some(scenario => !['initial', 'recovery'].includes(scenario))) throw Error('Unknown --scenarios value');
const config = JSON.parse(await readFile(resolve(arg('--config')), 'utf8'));
const modelKey = arg('--model');
const selected = config.models[modelKey];
if (!selected) throw Error('Unknown model key');
// A provider-level retry could hide invalid structure; keep the same single transport attempt in both arms.
const frozenConfig = structuredClone(config);
const provider = frozenConfig.providers[selected.providerKey];
Object.assign(provider, { maxAttempts: 1, timeoutMs: 60000 });
const load = path => import(pathToFileURL(resolve(kernel, 'src', path)));
const [{ RunService }, { AppDatabase }, { SkillService }, { LlmProviderRegistry }, { AutoApprovedStepAssessor }] = await Promise.all([
  load('runtime/run-service.ts'), load('storage/database.ts'), load('skills/skill-service.ts'), load('runtime/provider-registry.ts'), load('planning/assessor.ts'),
]);
await mkdir(output, { recursive: true });
await writeFile(resolve(output, 'manifest.json'), JSON.stringify({ kernel, modelKey, providerModel: selected.providerModel, layout, entry, scenarios, assessmentMode, samples, maxAttempts: 1, requestTimeoutMs: 60000,
  data: [{ subject: 'A', amount: 17 }, { subject: 'B', amount: 29 }, { subject: 'C', amount: 5 }],
  question: '使用 ledger-math 处理已提供数据 A=17、B=29、C=5。只回答一行：合计=<三个值之和>；B-A=<差值>。不查询外部来源，不创建文件。',
  limitations: ['Synthetic supplied-data business task, not production database/Excel acceptance', 'Recovery boundary injected by the application validator', 'Small sample P90 is descriptive only'],
}, null, 2));
const rows = [];
for (let sample = 0; sample < samples; sample++) for (const scenario of scenarios) {
  const directory = resolve(output, `${sample}-${scenario}`);
  await mkdir(directory, { recursive: true });
  const database = new AppDatabase(resolve(directory, 'runtime.sqlite'));
  const skills = new SkillService(database);
  await skills.create('fixture-owner', { name: 'ledger-math', description: 'Calculate sums and differences from user-supplied ledger values.', instructions: [
    '---', 'name: ledger-math', 'description: Calculate sums and differences from user-supplied ledger values.',
    'agentloop:', '  roles:', '    - primary_builder', '  artifactKinds:', '    - none', '---',
    'Use only the exact supplied ledger values. Compute the sum of all supplied values and any explicitly requested difference. Preserve operand direction. Return only the exact requested answer line, with no heading or extra explanation.',
  ].join('\n') });
  await skills.create('fixture-owner', { name: 'optional-style', description: 'Optional prose style workflow; not required for arithmetic.', instructions: [
    '---', 'name: optional-style', 'description: Optional prose style workflow.', 'agentloop:', '  roles:', '    - support', '  artifactKinds:', '    - none', '---', 'Use concise prose if this workflow is actually needed.',
  ].join('\n') });
  let injected = false;
  const responses = [];
  await database.prepare("UPDATE skills SET id = 'fixture-ledger-math', updated_at = 1796436000000 WHERE name = 'ledger-math'").run();
  await database.prepare("UPDATE skills SET id = 'fixture-optional-style', updated_at = 1796436000000 WHERE name = 'optional-style'").run();
  const modelFactory = () => {
    const raw = LlmProviderRegistry.fromConfigObject(frozenConfig).create(modelKey);
    return new Proxy(raw, { get(target, key) {
      if (key === 'complete' || key === 'streamComplete') return async (...args) => {
        const started = performance.now();
        const signalIndex = key === 'complete' ? 1 : 2;
        args[signalIndex] = args[signalIndex] ? AbortSignal.any([args[signalIndex], AbortSignal.timeout(60000)]) : AbortSignal.timeout(60000);
        await appendFile(resolve(directory, 'requests.jsonl'), JSON.stringify({ method: key, invocation: args[0] }) + '\n');
        try {
          const response = await target[key](...args);
          responses.push({ method: key, durationMs: performance.now() - started, usage: response.usage, finishReason: response.finishReason });
          await appendFile(resolve(directory, 'responses.jsonl'), JSON.stringify({ ...responses.at(-1), response }) + '\n');
          return response;
        } catch (error) {
          await appendFile(resolve(directory, 'responses.jsonl'), JSON.stringify({ method: key, failed: true, durationMs: performance.now() - started, code: error?.code ?? 'unknown' }) + '\n');
          throw error;
        }
      };
      const value = Reflect.get(target, key, target); return typeof value === 'function' ? value.bind(target) : value;
    } });
  };
  const runs = new RunService({ decisions: { resolver: createDefaultResolver(), planner: createDefaultPlanner(), workPolicy: OPEN_WORK_POLICY }, database, skills, workspaceRoot: directory, modelFactory, promptLayout: layout,
    clock: () => Date.parse('2026-12-05T02:00:00Z'), timeZone: 'Asia/Shanghai', assessmentMode,
    ...(scenario === 'recovery' ? { assessorFactory: () => ({ assess: async (...args) => {
      const assessment = await new AutoApprovedStepAssessor().assess(args[0]);
      if (injected) return assessment;
      injected = true;
      return { ...assessment, approved: false, criteria: assessment.criteria.map(criterion => ({ ...criterion, satisfied: false })),
        feedback: 'Controlled technical boundary: the first delivery is intentionally rejected. Reuse its committed values and replace only the delivery step, preserving all user conditions and exact answer. Do not reacquire sources.',
        failedBoundary: { stepId: args[0].step.id, suggestedRepairShape: 'revise_plan', repairPrerequisite: 'existing_evidence', missingEvidenceKinds: [], violatedSkillRequirements: [], reusableEvidenceRefs: [] } };
    } }) } : {}),
  });
  const input = '使用 ledger-math 处理已提供数据 A=17、B=29、C=5。只回答一行：合计=<三个值之和>；B-A=<差值>。不查询外部来源，不创建文件。';
  const start = performance.now();
  let run, errorCode;
  try { run = entry === 'direct' ? await runs.execute('fixture-owner', input) : await runs.executeConversation('fixture-owner', input); }
  catch (error) { errorCode = error?.code ?? 'unknown'; if (typeof error?.details?.runId === 'string') run = await runs.get('fixture-owner', error.details.runId); }
  const events = run ? await runs.events('fixture-owner', run.id) : [];
  await writeFile(resolve(directory, 'events.json'), JSON.stringify(events, null, 2));
  await writeFile(resolve(directory, 'run.json'), JSON.stringify(run ?? { errorCode }, null, 2));
  const started = events.filter(event => event.type === 'model.request.started');
  const planningAttempts = events.filter(event => event.type === 'planning.turn.started').length;
  const planRejections = events.filter(event => /planning\..*(rejected|retry)/.test(event.type));
  const qualityPassed = run?.status === 'completed' && /^合计\s*[=:：]\s*51\s*[;；]\s*B\s*-\s*A\s*[=:：]\s*12[。.]?$/.test(run.output?.trim() ?? '');
  const row = { sample, scenario, layout, entry, modelKey, runId: run?.id, status: run?.status, errorCode, qualityPassed, fullAnswer: run?.output,
    durationMs: performance.now() - start, requests: started.length, successfulRequests: responses.length, startedRequests: started.length,
    inputTokens: responses.reduce((sum, item) => sum + (item.usage?.inputTokens ?? 0), 0), outputTokens: responses.reduce((sum, item) => sum + (item.usage?.outputTokens ?? 0), 0),
    usageCoverage: responses.length ? responses.filter(item => item.usage !== undefined).length / responses.length : 0,
    planningRequests: started.filter(event => event.data.purpose === 'initial_planning' || event.data.purpose === 'planning').length,
    firstPlanPassed: events.some(event => event.type === 'plan.admitted') && planningAttempts === 1 && planRejections.length === 0,
    recoverySubmitted: events.some(event => event.type === 'recovery.proposal_attempt_started'),
    recoveryApplied: events.some(event => event.type === 'recovery.plan_revision_applied'),
    rejections: events.filter(event => /rejected/.test(event.type)).map(event => ({ type: event.type, feedback: event.data.feedback })),
  };
  rows.push(row); await appendFile(resolve(output, 'runs.jsonl'), JSON.stringify(row) + '\n');
  console.log(JSON.stringify({ sample, scenario, layout, status: row.status, qualityPassed, requests: row.requests, seconds: Math.round(row.durationMs / 1000) }));
  database.close();
}
const percentile = (values, quantile) => [...values].sort((a,b) => a-b)[Math.ceil(values.length * quantile) - 1];
const summary = Object.fromEntries(scenarios.map(scenario => {
  const selected = rows.filter(row => row.scenario === scenario);
  return [scenario, { samples: selected.length, firstPlanPassRate: selected.filter(row => row.firstPlanPassed).length / selected.length,
    recoverySuccessRate: scenario === 'recovery' ? selected.filter(row => row.recoveryApplied && row.qualityPassed).length / selected.length : undefined,
    fullAnswerCorrectRate: selected.filter(row => row.qualityPassed).length / selected.length,
    p50Ms: percentile(selected.map(row => row.durationMs), .5), p90Ms: percentile(selected.map(row => row.durationMs), .9),
    requests: selected.map(row => row.requests), inputTokens: selected.map(row => row.inputTokens), outputTokens: selected.map(row => row.outputTokens),
    usageCoverage: selected.map(row => row.usageCoverage), failures: selected.filter(row => !row.qualityPassed).map(row => ({ sample: row.sample, runId: row.runId, status: row.status, answer: row.fullAnswer })) }];
}));
await writeFile(resolve(output, 'summary.json'), JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary));
