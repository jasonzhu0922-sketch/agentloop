// Read-only saved-event replay. No historical record is rewritten and the
// explicitly fixed authorized anchor tests association, not production auth.
import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
const [kernelRoot, traceFile] = process.argv.slice(2);
if (!kernelRoot || !traceFile) throw Error('Expected kernelRoot traceFile');
const { RuntimeResultRepository } = await import(pathToFileURL(resolve(kernelRoot, 'src/runtime/runtime-result-repository.ts')));
const traces = JSON.parse(await fs.readFile(traceFile, 'utf8'));
const trace = traces.find(trace => trace.run.id === 'ac2b547f-3832-4796-aadc-7daae17a8e04');
const receipt = trace.events.find(event => event.seq === 186);
const call = trace.events.find(event => event.type === 'assistant.tool_call.committed' && event.data.toolCallId === receipt.data.toolCallId);
const plan = trace.events.find(event => event.type === 'plan.admitted').data;
const producer = { runId: trace.run.id, planId: plan.planId, stepId: plan.steps[0].id, toolCallId: receipt.data.toolCallId, toolName: call.data.name };
const input = { ...producer, resultId: receipt.data.resultRef.resultId, actorUserId: trace.run.owner_user_id };
const database = { records: { find: async (table, where) => {
  if (table !== 'run_events') throw Error('Replay supports event reads only');
  return trace.events.filter(event => event.run_id === where.run_id);
} }, transaction: async () => { throw Error('Read-only replay forbids writes'); }, close: async () => {} };
const repository = new RuntimeResultRepository(database);
repository.readAuthorized = async () => ({ kind: 'tool', ref: receipt.data.resultRef, producer, publication: { status: 'committed' } });
const exchange = await repository.readHistoryAuthorized(input);
console.log(JSON.stringify({ source: 'original saved events, fixed authorized anchor', kernelRoot, runId: trace.run.id,
  assistantCheckpointSeq: exchange?.source?.assistantEventSeq, committedOutcomeSeq: exchange?.outcome?.eventSeq,
  mappedExecutor: exchange?.outcome?.toolName, actualInvocationArgumentsAvailable: Boolean(exchange?.execution?.arguments),
  gaps: exchange?.gaps, limitation: 'Event association only; production authorization and full task correctness are not inferred.' }, null, 2));
