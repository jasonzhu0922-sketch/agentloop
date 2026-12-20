// Offline experiment only: replay the recorded Skill consumer with selected
// canonical Results. This is not Runtime authorization or automatic binding.
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { parseRuntimeResult } from '../../packages/agentloop/src/runtime/runtime-result.ts';
import { serializeRuntimeResultEvidenceBundle } from '../../packages/agentloop/src/runtime/result-evidence-bundle.ts';
import { toolCallWithoutDecisionContext } from '../../packages/agentloop/src/runtime/decision-context-transport.ts';

const dbPath = process.argv[2];
if (!dbPath) throw new Error('Usage: node replay.ts <isolated-run-sqlite>');
const db = new DatabaseSync(dbPath, { readOnly: true });
const runId = '3ede1971-8bdc-435c-b978-411c504d2d07';
const events = (db.prepare('SELECT seq, type, payload_json FROM run_events WHERE run_id = ? ORDER BY seq').all(runId) as Record<string, any>[])
  .map(row => ({ seq: row.seq as number, type: row.type as string, data: JSON.parse(row.payload_json) }));
// The explicit request-generation Result is selected for this experiment; the
// manifest and runtime implementation must establish this identity themselves.
const producerEvent = events.find(event => event.seq === 144 && event.type === 'tool.completed');
if (!producerEvent || producerEvent.data.operationStatus !== 'succeeded') throw new Error('Missing source request Action');
const producer = JSON.parse(producerEvent.data.result);
if (producer.truncated || producer.exitCode !== 0) throw new Error('Request declaration stdout incomplete');
const declaration = JSON.parse(producer.stdout);
if (declaration.schema !== 'report-agent.sourceInputs/v1' || declaration.status !== 'calls_required'
    || declaration.remainingCallCount !== 0 || !Array.isArray(declaration.calls)) throw new Error('Invalid request declaration');
const requestAction = db.prepare('SELECT * FROM runtime_actions WHERE run_id = ? AND id = ?').get(runId, producerEvent.data.toolReceipt.execution.actionId) as Record<string, any>;
if (!requestAction || requestAction.state !== 'succeeded' || requestAction.result_ref !== producerEvent.data.resultRef?.resultId)
  throw new Error('Request Action identity mismatch');
// Simulates an already-selected host ToolSource; this is not a grant.
const selectedTool = { sourceId: 'report-data', operation: 'report_data_call', name: 'mcp_report_data_report_data_call' };
const actions = db.prepare('SELECT * FROM runtime_actions WHERE run_id = ? AND plan_id = ? AND step_id = ? AND state = ?').all(runId, requestAction.plan_id, requestAction.step_id, 'succeeded') as Record<string, any>[];
function select(requested: any, candidatesToScan = actions) {
  if (requested.tool !== selectedTool.operation) throw new Error('Unknown selected source operation');
  const candidates = candidatesToScan.flatMap(row => {
    const metadata = JSON.parse(row.metadata_json);
    if (metadata.toolName !== selectedTool.name || metadata.toolOperationOutcome?.status !== 'succeeded') return [];
    const record = parseRuntimeResult(metadata.runtimeResult);
    if (!record || record.kind !== 'tool' || record.publication.status !== 'committed' || record.ref.resultId !== row.result_ref
      || record.producer.actionId !== row.id || record.producer.runId !== runId || record.producer.planId !== row.plan_id
      || record.producer.stepId !== row.step_id || record.producer.toolName !== selectedTool.name
      || record.producer.toolCallId !== metadata.toolCallId) return [];
    const checkpoints = events.filter(event => event.type === 'assistant.committed'
      && event.data.executionHistoryBasis?.identity?.planId === row.plan_id
      && event.data.executionHistoryBasis?.identity?.stepId === row.step_id
      && event.data.toolCalls?.some((call: any) => call.id === metadata.toolCallId && call.name === selectedTool.name));
    const completion = events.filter(event => event.type === 'tool.completed' && event.data.toolCallId === metadata.toolCallId
      && event.data.resultRef?.resultId === row.result_ref && event.data.operationStatus === 'succeeded');
    if (checkpoints.length !== 1 || completion.length !== 1 || checkpoints[0].seq <= producerEvent.seq) return [];
    const checkpoint = checkpoints[0].data;
    const call = checkpoint.toolCalls.find((entry: any) => entry.id === metadata.toolCallId);
    const normalized = toolCallWithoutDecisionContext(call, new Set(checkpoint.executionHistoryBasis.contextArgumentTools ?? []));
    return isDeepStrictEqual(normalized.arguments, requested.arguments) ? [record] : [];
  });
  if (candidates.length !== 1) throw new Error(`Request result is missing or ambiguous: ${candidates.length}`);
  return candidates[0];
}
const records = declaration.calls.map((requested: any) => select(requested));
if (new Set(records.map((record: any) => record.ref.resultId)).size !== records.length) throw new Error('Duplicate Result binding');
const alteredRequest = structuredClone(declaration.calls[0]);
alteredRequest.arguments.operation += '_different';
try { select(alteredRequest); throw new Error('Different operation matched'); }
catch (error) { if (!(error instanceof Error) || error.message !== 'Request result is missing or ambiguous: 0') throw error; }
try { select(declaration.calls[0], [...actions, ...actions]); throw new Error('Ambiguous result matched'); }
catch (error) { if (!(error instanceof Error) || error.message !== 'Request result is missing or ambiguous: 2') throw error; }
const event = db.prepare('SELECT payload_json FROM run_events WHERE run_id = ? AND seq = 280').get(runId) as { payload_json: string };
const request = JSON.parse(event.payload_json).arguments.request;
db.close();
const dir = mkdtempSync(join(tmpdir(), 'report-handoff-replay-'));
const bundle = join(dir, 'results.json');
writeFileSync(bundle, serializeRuntimeResultEvidenceBundle(records));
const skillRoot = resolve('apps/agentloop-multi-runtime/agents/report-agent/skills/prepay-overdue-report');
const pythonRoot = resolve('apps/agentloop-multi-runtime/agents/report-agent/python');
const script = join(skillRoot, 'scripts/run_report.py');
function prepare(input?: string, selectedRequest = request) {
  const args = [script, 'prepare-inputs', '--request-json', JSON.stringify(selectedRequest)];
  if (input) args.push('--input-file', input);
  return JSON.parse(execFileSync('python3', args, { cwd: skillRoot, encoding: 'utf8', env: { ...process.env, PYTHONPATH: pythonRoot } }));
}
const without = prepare();
const withResults = prepare(bundle);
const partialBundle = join(dir, 'partial.json');
writeFileSync(partialBundle, serializeRuntimeResultEvidenceBundle(records.slice(0, 1)));
const partial = prepare(partialBundle);
const otherPeriod = prepare(bundle, { ...request, periodStart: '202610', periodEnd: '202610' });
if (without.status !== 'calls_required' || without.calls.length !== 2) throw new Error('Historical missing-input path did not reproduce');
if (withResults.status !== 'ready' || withResults.calls.length !== 0) throw new Error('Selected Results were not sufficient');
if (partial.status !== 'calls_required' || partial.calls.length !== 1) throw new Error('Partial source set was treated as complete');
if (otherPeriod.status !== 'calls_required' || otherPeriod.calls.length !== 2) throw new Error('Different period incorrectly reused source set');
console.log(JSON.stringify({ runId, sourceCount: records.length, without: { status: without.status, calls: without.calls.length },
  withResults: { status: withResults.status, calls: withResults.calls.length }, bundleBytes: readFileSync(bundle).length,
  partial: { status: partial.status, calls: partial.calls.length }, otherPeriod: { status: otherPeriod.status, calls: otherPeriod.calls.length },
  mismatchRejected: true, ambiguityRejected: true,
  note: 'Offline checkpoint matching with a simulated source selection; no Runtime binding, authorization, report generation or delivery.' }));
