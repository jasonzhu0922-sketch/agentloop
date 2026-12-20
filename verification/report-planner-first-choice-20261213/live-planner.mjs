import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { parseEnv } from 'node:util';
import { performance } from 'node:perf_hooks';
import { PgConnection } from '../../packages/agentloop/src/storage/pg-connection.ts';
import { LlmProviderRegistry } from '../../packages/agentloop/src/runtime/provider-registry.ts';
import { ModelPlanner } from '../../packages/agentloop/src/planning/planner.ts';
import { admitPlan } from '../../packages/agentloop/src/planning/admission.ts';
import { bindSkillInvocationRoots } from '../../packages/agentloop/src/runtime/skill-invocation-policy.ts';
import { AgentRegistry } from '../../apps/agentloop-multi-runtime/src/platform/registry.ts';
import { ModelCatalogService } from '../../apps/agentloop-multi-runtime/src/router/models/model-catalog-service.ts';
import { reportPlanningTask } from '../../apps/agentloop-multi-runtime/tests/fixtures/report-planning-task.ts';

const output = new URL('./live-planner-results.json', import.meta.url);
const env = { ...parseEnv(await readFile('apps/agentloop-multi-runtime/.env', 'utf8')), ...process.env };
const db = await PgConnection.create(env.AGENTLOOP_ROUTER_STATE_DATABASE_URL);
let host;
try {
  const catalog = new ModelCatalogService(db, new AgentRegistry(db), await readFile('apps/agentloop-multi-runtime/data/private/model-catalog.key'));
  host = await catalog.forHost(undefined, ['model-74da0574', 'deepseek-v4-flash']);
} finally { await db.close(); }
const configuration = structuredClone(host.configuration);
for (const provider of Object.values(configuration.providers)) Object.assign(provider, { maxAttempts: 1, timeoutMs: 60000 });
const registry = LlmProviderRegistry.fromConfigObject(configuration, { ...env, ...host.credentials });
const report = { schema: 'agentloop.reportPlannerFirstChoice/v1', modelCatalogRevision: host.revision,
  boundary: 'Current source; real provider requests with v2, then real Admission/root binding. Historical source=none and corrected source_grounded. No business-data acquisition, service restart, or deployment.', cases: [] };
for (const modelKey of ['model-74da0574', 'deepseek-v4-flash']) for (const evidence of ['none', 'source_grounded']) {
  const task = await reportPlanningTask(`first-choice-${modelKey}-${evidence}`, evidence);
  const row = { modelKey, evidence, startedAt: new Date().toISOString() };
  const started = performance.now(), events = [];
  try {
    const proposal = await new ModelPlanner(registry.create(modelKey), { draftProtocol: 'v2', maxPlanningTurns: 1 })
      .plan(task, AbortSignal.timeout(90000), async e => { events.push(e); });
    const plan = admitPlan({ runId: task.runId, canonicalState: task.canonicalState, proposal,
      availableSkills: task.availableSkills, availableToolNames: new Set(task.availableToolNames), availableCapabilities: task.availableCapabilities });
    row.skillIds = plan.steps.flatMap(step => step.skillIds);
    row.leaves = plan.steps.length;
    row.roots = bindSkillInvocationRoots(task.availableSkills.filter(skill => row.skillIds.includes(skill.id))).map(root => root.cwd);
    row.requiredEvidence = plan.steps.map(step => step.evidenceContract?.requiredKinds ?? []);
    row.passed = row.leaves === 1 && row.skillIds.length === 1 && row.skillIds[0] === 'discovered:banned-supplier-report'
      && (evidence === 'none' || row.requiredEvidence.some(kinds => kinds.includes('source_summary')));
  } catch (e) { row.passed = false; row.error = { code: e.code || e.name, message: String(e.message).slice(0, 600) }; }
  row.durationMs = Math.round(performance.now() - started);
  row.planningTurns = events.filter(e => e.type === 'planning.turn.started').length;
  row.requests = events.filter(e => e.type === 'model.request.completed').map(e => ({ durationMs: e.data.durationMs, usage: e.data.usage,
    protocol: e.data.request?.protocol, promptLayout: e.data.request?.promptLayout, finishReason: e.data.finishReason }));
  row.drafts = events.filter(e => e.type === 'planning.draft.received').map(e => ({ schema: e.data.privatePlanDraft?.schema,
    execution: e.data.privatePlanDraft?.leaves?.map(leaf => leaf.execution) }));
  report.cases.push(row); await writeFile(output, JSON.stringify(report, null, 2)); console.log(JSON.stringify(row));
}
if (!report.cases.every(row => row.passed)) process.exitCode = 1;
