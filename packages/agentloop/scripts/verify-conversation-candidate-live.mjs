import { OPEN_WORK_POLICY } from "../src/runtime/work-policy.ts";
import { createDefaultPlanner } from "@zhujun/agentloop-planner-default";
import { createDefaultResolver } from "@zhujun/agentloop-resolver-default";
// Read-only source Run export; isolated real-model Run, never modifies live history.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { parseEnv } from 'node:util';
import { AppDatabase } from '../src/storage/database.ts';
import { RunService } from '../src/runtime/run-service.ts';
import { SkillService } from '../src/skills/skill-service.ts';
import { LlmProviderRegistry } from '../src/runtime/provider-registry.ts';
import { CanonicalRunStateRepository } from '../src/runtime/canonical-run-state-repository.ts';

const option = key => process.argv.includes(key) ? process.argv[process.argv.indexOf(key) + 1] : undefined;
if (!option('--events') || !option('--run') || !option('--output')) throw Error('--events, --run and --output required');
const output = resolve(option('--output')); await mkdir(output, { recursive: true });
const env = { ...parseEnv(await readFile('apps/agentloop-multi-runtime/.env', 'utf8')), ...process.env };
const response = await fetch('http://127.0.0.1:8788/v1/internal/model-configuration', {
  method: 'POST', headers: { authorization: `Bearer ${env.RUNTIME_DISPATCH_TOKEN ?? 'development-dispatch-token-123'}`, 'content-type': 'application/json' },
  body: JSON.stringify({ runtimeId: 'general-01' }), signal: AbortSignal.timeout(10000),
});
if (!response.ok) throw Error(`model configuration unavailable: ${response.status}`);
const catalog = await response.json();
const key = option('--model') ?? 'model-74da0574';
if (!catalog.configuration.models[key]) throw Error('Source model unavailable');
const registry = LlmProviderRegistry.fromConfigObject(catalog.configuration, catalog.credentials);
const sourceEvents = JSON.parse(await readFile(resolve(option('--events')), 'utf8')).map(row => typeof row === 'string' ? JSON.parse(row) : row);
const resolved = JSON.parse(sourceEvents.find(row => row.type === 'conversation.turn.resolved').payload_json);
const sourceRun = JSON.parse(await readFile(resolve(option('--run')), 'utf8'));
const pinnedResolution = process.argv.includes('--historical-resolution');
const { schema: _schema, source: _source, evidenceDemand: _demand, taskIntent: recordedIntent, ...resolutionArguments } = resolved;
if (pinnedResolution) {
  const files = recordedIntent.deliverables.filter(item => item.surface === 'workspace_artifact').map(
    ({ targetId, kind, purpose, action, format, expectedArtifactCount }) => ({ targetId, kind, purpose, action, format: format ?? null, expectedArtifactCount }));
  const inline = recordedIntent.deliverables.filter(item => item.surface === 'conversation').map(item => item.purpose);
  resolutionArguments.taskIntent = { operation: files.length ? undefined : recordedIntent.operation,
    deliverables: files,
    conversationOutputs: inline.length && (files.length || inline.length > 1) ? inline : undefined };
}
const modelFactory = () => {
  const model = registry.create(key);
  if (!pinnedResolution) return model;
  // Isolate the recorded conversation branch. All execution and Assessment
  // calls remain real; this is not a fresh resolver acceptance test.
  return new Proxy(model, { get(target, property) {
    if (property === 'streamComplete') return undefined;
    if (property === 'complete') return (invocation, signal) => invocation.runId.startsWith('conversation-turn:')
      ? Promise.resolve({ content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'historical-resolution', name: 'resolve_conversation_turn', arguments: resolutionArguments }] })
      : target.complete(invocation, signal);
    const value = Reflect.get(target, property); return typeof value === 'function' ? value.bind(target) : value;
  } });
};
const database = new AppDatabase(join(output, 'runtime.sqlite'));
const runs = new RunService({ decisions: { resolver: createDefaultResolver(), planner: createDefaultPlanner(), workPolicy: OPEN_WORK_POLICY }, database, workspaceRoot: output, skills: new SkillService(database), assessmentMode: 'advisory',
  modelFactory, stepCandidateControl: true,
  promptLayout: 'history-prefix-v1', maxSteps: 10 });
const report = { boundary: 'Isolated source RunService; complete original user input; same current catalog model; real resolver/planning/execution/assessment/publication. No live Run mutation or app restart.',
  ...(pinnedResolution ? { boundary: 'Isolated source RunService; complete original user input and recorded resolver decision (not model-tested); real same-model execution/assessment/publication. No live Run mutation or app restart.' } : {}),
  modelKey: key, catalogRevision: catalog.revision, startedAt: new Date().toISOString() };
try {
  const started = await runs.startConversation('candidate-verification', sourceRun.input, { modelKey: key, allowDangerousTools: true }); report.runId = started.id;
  const deadline = Date.now() + 240000;
  for (;;) {
    const run = await runs.get('candidate-verification', started.id);
    if (run.status !== 'running' || run.assessment || await runs.currentHumanLoop('candidate-verification', started.id)) {
      report.status = run.status; report.assessmentPending = Boolean(run.assessment); break;
    }
    if (Date.now() > deadline) { report.timedOut = true; await runs.cancel('candidate-verification', started.id); break; }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  await runs.whenRunIdle(started.id);
  const run = await runs.get('candidate-verification', started.id);
  const events = await runs.events('candidate-verification', started.id);
  const state = await new CanonicalRunStateRepository(database).getOptional(started.id);
  report.protocol = state?.executionProtocol;
  report.targets = Object.values(state?.targets ?? {}).map(t => ({ surface: t.surface, status: t.status }));
  report.rejections = events.filter(e => /candidate.control_rejected|assessment.validation.rejected|candidate.rejected/.test(e.type)).map(e => ({ type: e.type, reason: String(e.data.reason ?? e.data.feedback ?? '').slice(0, 300) }));
  report.assessments = events.filter(e => e.type === 'delivery.checked').map(e => ({ approved: e.data.approved }));
  report.failures = events.filter(e => e.type === 'run.failed' || e.type === 'model.request.failed').map(e => ({ type: e.type, code: e.data.code }));
  report.tools = events.filter(e => e.type === 'tool.completed' || e.type === 'tool.failed').map(e => ({ type: e.type, name: e.data.toolName }));
  report.calls = events.filter(e => e.type === 'model.request.completed').map(e => ({ phase: e.data.phase, usage: e.data.usage }));
  const contents = [run.output ?? ''];
  for (const artifact of await runs.processArtifacts('candidate-verification', started.id)) {
    if (artifact.path.endsWith('.json')) contents.push((await runs.readProcessArtifact('candidate-verification', started.id, artifact.id)).content.toString('utf8'));
  }
  report.businessChecks = [];
  for (const content of contents) {
    const json = content.includes('```json') ? content.split('```json')[1].split('```')[0] : content;
    try {
      const value = JSON.parse(json);
      if (value.schemaVersion !== 'reimbursement-container/v1') continue;
      const d = value.draft;
      // Acceptance checks derive from the source request: narrative facts and
      // explicitly absent information. Never publish personal field values.
      report.businessChecks.push({ schema: true,
        itinerary: d.itineraryLegs?.[0]?.fromCity === '上海' && d.itineraryLegs?.[0]?.toCity === '南京'
          && d.itineraryLegs?.[0]?.departDate === '2026-12-01' && d.itineraryLegs?.[1]?.departDate === '2026-12-03' && d.itineraryLegs?.[1]?.arriveDate === '2026-12-04',
        project: d.expenseOwners?.some(owner => owner.projectNo === 'BS25P3419' && owner.projectType === 'C') === true,
        noInventedInvoices: Array.isArray(d.invoices) && d.invoices.length === 0,
        noInventedAmount: d.totalAmount === '' || d.totalAmount === null,
      });
    } catch { /* User-facing prose is not a JSON document. */ }
  }
  report.passed = run.status === 'completed' && report.rejections.length === 0 && report.assessments.length === 1
    && report.assessments[0].approved && report.businessChecks.some(check => Object.values(check).every(Boolean));
} catch (error) { report.error = { code: error.code ?? error.name }; report.passed = false; }
finally {
  report.finishedAt = new Date().toISOString(); await runs.closeRunEvents(); await database.close();
  await writeFile(join(output, 'summary.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ status: report.status, passed: report.passed, rejections: report.rejections?.length, assessments: report.assessments?.length, businessChecks: report.businessChecks, error: report.error }));
}
if (!report.passed) process.exitCode = 1;
