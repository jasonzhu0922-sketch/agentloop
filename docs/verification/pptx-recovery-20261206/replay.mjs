import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const source = name => pathToFileURL(path.join(root, 'packages/agentloop/src/runtime', name)).href;
const { ModelRecoveryPlanner } = await import(source('recovery-planning.ts'));
const { ToolArgumentsReferenceStore } = await import(source('tool-arguments-reference-store.ts'));
const { projectEvidenceContext } = await import(source('evidence-context-projection.ts'));
const { estimateModelInputTokens } = await import(source('model-input-budget.ts'));
const archives = path.join(root, 'apps/agentloop-multi-runtime/data/runtime-archives');
const store = new ToolArgumentsReferenceStore(path.join(root, 'apps/agentloop-multi-runtime/data/local/workspace'));
const summaries = [];
const outputPath = process.argv[2] ?? '/tmp/pptx-recovery-summary.json';
const capacityRepair = process.argv.includes('--admit');
for (const prefix of ['fd73437c', 'f93c7067', '8f8252d1']) {
  let snapshot, snapshotPath;
  for (const file of fs.globSync('*/*/snapshots/*.json', { cwd: archives })) {
    const candidate = JSON.parse(fs.readFileSync(path.join(archives, file), 'utf8'));
    if (candidate.tables.runs?.[0]?.id.startsWith(prefix)) { snapshot = candidate; snapshotPath = path.join(archives, file); break; }
  }
  if (!snapshot) throw new Error(`Archived Run not found: ${prefix}`);
  const t = snapshot.tables, run = t.runs[0];
  const eventDirectory = path.join(path.dirname(path.dirname(snapshotPath)), 'events');
  const bySeq = new Map();
  for (const file of fs.readdirSync(eventDirectory)) {
    if (!file.endsWith('.json')) continue;
    for (const row of JSON.parse(fs.readFileSync(path.join(eventDirectory, file), 'utf8'))) {
      if (row.run_id === run.id) bySeq.set(row.seq, { ...row, payload: JSON.parse(row.payload_json) });
    }
  }
  const persisted = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  const rejected = persisted.find(e => e.type === 'model.input_budget.rejected');
  if (!rejected) throw new Error(`No admission rejection in ${prefix}`);
  const events = [];
  for (const event of persisted.filter(e => e.seq < rejected.seq)) events.push({ seq: event.seq, type: event.type,
    createdAt: event.created_at, data: await store.resolveEventData(event.payload) });
  const diagnostic = events.findLast(e => e.type === 'execution.diagnostic_recorded');
  const failedBoundary = diagnostic.data.failedBoundary;
  const planRow = t.plans[0];
  const steps = t.plan_steps.map(row => ({
    id: row.step_id, kind: row.kind, position: row.position, objective: row.objective,
    dependencies: JSON.parse(row.dependencies_json), role: row.role, refinementState: row.refinement_state,
    requiredFacts: JSON.parse(row.required_facts_json), skillIds: JSON.parse(row.skill_ids_json),
    executionBinding: JSON.parse(row.execution_binding_json), evidenceContract: JSON.parse(row.evidence_contract_json),
    successCriteria: JSON.parse(row.success_criteria_json), status: row.status,
  }));
  const plan = { id: planRow.id, version: planRow.version, goal: planRow.goal, steps,
    selectedSkillIds: JSON.parse(planRow.selected_skill_ids_json) };
  const repairing = events.findLast(e => e.type === 'run.repairing');
  const a = t.runtime_actions.find(row => row.id === repairing.data.actionId);
  const action = { id: a.id, revision: a.revision, stepId: a.step_id, kind: a.kind, state: a.state,
    replayPolicy: a.replay_policy, attempt: a.attempt, maxAttempts: a.max_attempts, metadata: JSON.parse(a.metadata_json) };
  const canonicalState = JSON.parse(t.canonical_run_state_revisions.find(row => row.reason === 'execution_stalled').state_json);
  const refs = new Set([...failedBoundary.reusableEvidenceRefs, ...failedBoundary.unmetCriteria.flatMap(c => c.evidenceRefs)]);
  const calls = new Set(events.filter(e => refs.has(e.data.toolCallId) || refs.has(e.data.resultRef?.resultId)).map(e => e.data.toolCallId));
  const keep = ['arguments', 'invocationStatus', 'operationStatus', 'exitCode', 'isError', 'failurePhase', 'error', 'resultPreview', 'resultRef'];
  // Match persistedEvidenceTimeline: it reads the stored, not restored, argument projection.
  const evidenceTimeline = persisted.filter(e => e.seq < rejected.seq && calls.has(e.payload.toolCallId)
    && ['assistant.tool_call.committed','tool.planned','tool.dispatched','tool.result_committed','tool.completed','tool.failed','tool.rejected'].includes(e.type))
    .map(e => ({ seq: e.seq, createdAt: e.created_at, type: e.type, toolCallId: e.payload.toolCallId,
      toolName: e.payload.toolName ?? e.payload.name,
      data: Object.fromEntries(keep.filter(k => e.payload[k] !== undefined).map(k => [k, e.payload[k]])) }));
  let invocation;
  const telemetry = [];
  const stop = new Error('capture only');
  const model = { limits: { contextWindowTokens: 128000, maxOutputTokens: 16384 }, estimateInputTokens: invocation => capacityRepair ? estimateModelInputTokens({}, invocation) : 1,
    async complete(input) { invocation = input; throw stop; } };
  const start = events[0].data;
  await assert.rejects(new ModelRecoveryPlanner(model).decide({ runId: run.id, userInput: run.input,
    workspaceId: start.workspaceRoot, action, plan, failedBoundary, canonicalState,
    canonicalGap: canonicalState.gaps.find(g => g.status === 'open'), events, evidenceTimeline, userResponses: [],
    availableResults: [], unresolvedActionEffects: t.runtime_actions.filter(row => row.replay_policy === 'unsafe' && row.effect_state === 'unknown')
      .map(row => ({ actionId: row.id, kind: row.kind, stepId: row.step_id, effectState: 'unknown' })),
  }, undefined, event => { telemetry.push(event); }), e => e === stop);
  const context = JSON.parse(invocation.runtimeContext.content);
  const { view, diagnostics } = projectEvidenceContext(context);
  // Verify all same-block references are exactly reversible; the existing encoder
  // normalizes selected Result strings with explicit byte restoration metadata.
  const expand = value => {
    if (value?.schema === 'agentloop.assessmentEvidenceReference/v1') {
      const target = value.ref.slice(2).split('/').reduce((v, k) => v[k.replace(/~1/g,'/').replace(/~0/g,'~')], view);
      assert.notEqual(target, undefined); return expand(target);
    }
    if (Array.isArray(value)) return value.map(expand);
    if (value && typeof value === 'object') {
      const record = Object.fromEntries(Object.entries(value).map(([k,v]) => [k,expand(v)]));
      if (record.resultEncoding?.format === 'json') {
        for (const [name, encoding] of Object.entries(record.resultEncoding.streams ?? {}))
          record.result[name] = encoding.prefix + JSON.stringify(record.result[name]) + encoding.suffix;
        record.result = JSON.stringify(record.result); delete record.resultEncoding;
      }
      return record;
    }
    return value;
  };
  assert.deepEqual(expand(view), expand(context));
  const projected = { ...invocation, runtimeContext: { id: invocation.runtimeContext.id, phase: 'planning', content: JSON.stringify(view) } };
  const counts = {};
  for (const e of context.events ?? []) counts[e.type] = (counts[e.type] ?? 0) + JSON.stringify(e).length;
  summaries.push({ run: prefix, persistedAdmission: rejected.payload,
    reconstructionLimits: 'Real events, referenced arguments, stalled Canonical state and plan; catalog and HIL authority omitted. Estimates are generic offline estimates, not original invocation/provider usage.',
    eventWatermark: rejected.seq - 1, contextCharacters: invocation.runtimeContext.content.length,
    topLevelCharacters: Object.fromEntries(Object.entries(context).map(([k,v]) => [k, JSON.stringify(v).length])),
    selectedEventsCharactersByType: counts, losslessEncoding: diagnostics,
    originalGenericEstimate: estimateModelInputTokens({}, invocation), projectedGenericEstimate: estimateModelInputTokens({}, projected),
    exactRoundTrip: true, historicalPayloadsPaged: capacityRepair,
    capacityRepairAttempts: telemetry.filter(event => event.type === "model.input_budget.repair_started").length,
    admittedBeforeSend: capacityRepair && telemetry.some(event => event.type === "model.input_budget.checked") });
}
fs.writeFileSync(outputPath, JSON.stringify(summaries, null, 2) + '\n');
console.log(JSON.stringify(summaries, null, 2));
