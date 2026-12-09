import assert from 'node:assert/strict';
import test from 'node:test';
import { runAgentLoop } from '../src/runtime/agent-loop.ts';
import { createCapabilityGrant } from '../src/runtime/capability-grant.ts';
import { ToolRegistry } from '../src/tools/tool-registry.ts';
import { AppDatabase } from '../src/storage/database.ts';
import { RuntimeActionRepository } from '../src/runtime/runtime-action-repository.ts';
import { RuntimeResultRepository } from '../src/runtime/runtime-result-repository.ts';
import { createRuntimeResult } from '../src/runtime/runtime-result.ts';
import { classifyToolOperationOutcome, toolOperationFailureCode } from '../src/runtime/tool-operation-outcome.ts';
import { reconstructRecoveryTranscript } from '../src/runtime/recovery-transcript.ts';
import { committedDecisionRecords } from '../src/runtime/committed-decision-records.ts';
import { committedToolHandoffs } from '../src/runtime/tool-result-handoff.ts';
import { RunService } from '../src/runtime/run-service.ts';
import { SkillService } from '../src/skills/skill-service.ts';
import { AppError } from '../src/shared/errors.ts';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { coalesceProviderToolCalls, reconcileToolOutcomes } from '../src/runtime/tool-call-protocol.ts';
import { toolEventOutcome, toolEventReceipt } from '../src/runtime/tool-event-outcome.ts';
import { ContextAssembler } from '../src/runtime/context-assembler.ts';
import { createToolReceipt, defineToolOutput } from '../src/runtime/tool-output-protocol.ts';

const limits = { contextWindowTokens: 1000000, maxOutputTokens: 4096 };
const call = (id: string, n = 1) => ({ id, name: 'query', arguments: { n } });
const grant = createCapabilityGrant({ actorUserId: 'owner', runId: 'chain', planId: 'plan', stepId: 'step', depth: 0,
  allowedToolNames: ['query'], allowedSkillIds: [] });
function tools(execute: () => Promise<unknown>) {
  return new ToolRegistry([{ name: 'query', description: 'neutral operation', inputSchema: { type: 'object' },
    executionMode: 'exclusive', replaySafe: false, parse: value => value, execute }]);
}

test('duplicate batch identities are rejected before any tool effect', async () => {
  let effects = 0;
  await assert.rejects(() => runAgentLoop({ runId: grant.runId, systemPrompt: 'audit', input: 'audit', grant,
    tools: tools(async () => ({ value: ++effects })), maxSteps: 3,
    model: { limits, complete: async () => ({ content: '', finishReason: 'tool_calls', toolCalls: [call('same'), call('same', 2)] }) } }),
    (error: any) => error.details?.reason === 'duplicate_tool_call_id');
  assert.equal(effects, 0);
});

test('streamed ready identity cannot change its arguments before final response', async () => {
  let effects = 0;
  await assert.rejects(() => runAgentLoop({ runId: grant.runId, systemPrompt: 'audit', input: 'audit', grant,
    tools: tools(async () => ({ value: ++effects })), maxSteps: 3,
    model: { limits, complete: async () => { throw new Error('stream required'); }, streamComplete: async (_request, sink) => {
      await sink({ type: 'tool_call_ready', index: 0, ...call('stream') });
      return { content: '', finishReason: 'tool_calls', toolCalls: [call('stream', 2)] };
    } } }), (error: any) => error.details?.reason === 'tool_call_identity_conflict');
  assert.equal(effects, 1, 'already admitted stream effect remains; changed incarnation never executes');
});

test('committed Result survives history sink failure without a second model turn or a false tool failure', async () => {
  const database = new AppDatabase(':memory:');
  try {
    await database.prepare("INSERT INTO runs(id,owner_user_id,parent_run_id,depth,allow_dangerous_tools,status,input,created_at) VALUES('chain','owner',NULL,0,0,'running','test',?)").run(Date.now());
    await database.prepare("INSERT INTO plans(id,run_id,version,goal,selected_skill_ids_json,input_bindings_json,status,created_at,updated_at) VALUES('plan','chain',1,'test','[]','[]','running',?,?)").run(Date.now(), Date.now());
    const actions = new RuntimeActionRepository(database), results = new RuntimeResultRepository(database);
    let turns = 0, effects = 0;
    const events: any[] = [];
    await assert.rejects(() => runAgentLoop({ runId: grant.runId, systemPrompt: 'audit', input: 'audit', grant,
      tools: tools(async () => ({ value: ++effects })), maxSteps: 3,
      actionTracker: { executeToolCall: async (input, operation) => {
        let resultRef: any;
        const value = await actions.execute({ runId: grant.runId, planId: 'plan', stepId: 'step', kind: 'tool_call', replayPolicy: 'unsafe', deadlineMs: 5000,
          metadata: { toolCallId: input.toolCallId, toolName: input.toolName }, resultFailureCode: toolOperationFailureCode,
          prepareResult: async (value, action) => {
            const result = createRuntimeResult({ kind: 'tool', producer: { runId: grant.runId, planId: 'plan', stepId: 'step', actionId: action.id,
              toolCallId: input.toolCallId, toolName: input.toolName }, value, publication: { status: 'committed' } });
            resultRef = result.ref; return result;
          } }, operation);
        return { value, resultRef };
      } }, emit: event => {
        if (event.type === 'tool.completed') throw new Error('injected sink failure');
        events.push(event);
      }, model: { limits, complete: async () => ++turns === 1
        ? { content: '', finishReason: 'tool_calls', toolCalls: [call('committed')] }
        : { content: 'finished', finishReason: 'stop', toolCalls: [] } } }),
      (error: any) => error.details?.reason === 'tool_result_handoff_failed' && !!error.details.resultRef);
    assert.equal(effects, 1); assert.equal(turns, 1);
    assert.equal(events.filter(event => event.type === 'tool.failed').length, 0);
    assert.equal((await results.listPlanResults({ runId: grant.runId, planId: 'plan', actorUserId: 'owner' })).length, 1);
    const ledger = [{ seq: 0, type: 'plan.step.started', data: { stepId: 'step', planId: 'plan' } },
      ...events.map((event, i) => ({ ...event, seq: i + 1 }))];
    const saved = await results.listPlanResults({ runId: grant.runId, planId: 'plan', actorUserId: 'owner' });
    const closedActions = await actions.list(grant.runId);
    const repairs = committedToolHandoffs({ runId: grant.runId, planId: 'plan', stepId: 'step', events: ledger, results: saved, actions: closedActions });
    assert.equal(repairs.length, 1);
    assert.equal(repairs[0].data.result, saved[0].payload.content);
    const complete = [...ledger, ...repairs.map((event, i) => ({ ...event, seq: ledger.length + i }))];
    const recovered = reconstructRecoveryTranscript({ userInput: 'audit', stepId: 'step', events: complete });
    assert.equal(recovered.facts.unfinishedToolCalls.length, 0);
    assert.equal(recovered.toolEvidence[0].operationStatus, 'succeeded');
    assert.deepEqual(recovered.toolEvidence[0].resultRef, saved[0].ref);
    assert.equal(committedToolHandoffs({ runId: grant.runId, planId: 'plan', stepId: 'step', events: complete, results: saved, actions: closedActions }).length, 0);
    assert.equal(committedToolHandoffs({ runId: 'other', planId: 'plan', stepId: 'step', events: ledger, results: saved, actions: closedActions }).length, 0);
    assert.equal(committedToolHandoffs({ runId: grant.runId, planId: 'plan', stepId: 'step', events: ledger, results: saved, actions: [] }).length, 0);
    await runAgentLoop({ runId: grant.runId, systemPrompt: 'audit', input: 'audit', grant, tools: tools(async () => { effects++; return {}; }),
      initialMessages: recovered.messages, initialToolEvidence: recovered.toolEvidence, maxSteps: 2,
      model: { limits, complete: async request => {
        assert.match(request.messages.find(m => m.role === 'tool')!.content, /value/);
        return { content: 'used the committed result', finishReason: 'stop', toolCalls: [] };
      } } });
    assert.equal(effects, 1, 'resume consumes the old Result instead of dispatching again');
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'tool-handoff-service-'));
    try {
      const service = new RunService({ database, workspaceRoot, skills: new SkillService(database) });
      const host = service as any;
      await host.appendRunEvent(grant.runId, { type: 'plan.step.started', data: { planId: 'plan', stepId: 'step' } });
      for (const event of events) await host.appendRunEvent(grant.runId, event);
      const paused = await host.pauseToolResultHandoffRecovery({ runId: grant.runId, planId: 'plan', stepId: 'step',
        error: new AppError('TOOL_EXECUTION_ERROR', 'injected handoff error', 503, { reason: 'tool_result_handoff_failed',
          resultRef: saved[0].ref, toolCallId: 'committed' }) });
      assert.equal(paused, true);
      const ledger = await host.runtimeEvents(grant.runId);
      assert.equal(ledger.filter((e: any) => e.type === 'tool.completed' && e.data.toolCallId === 'committed').length, 1);
      const pausedAction = (await actions.list(grant.runId)).find(action => action.state === 'recovery_required')!;
      assert.equal(pausedAction.replayPolicy, 'safe');
      assert.equal(pausedAction.metadata.executionAlreadyCommitted, true);
      assert.equal((await database.prepare('SELECT status FROM runs WHERE id=?').get(grant.runId)).status, 'running');
    } finally { await rm(workspaceRoot, { recursive: true, force: true }); }
  } finally { await database.close(); }
});

test('metadata rejection cannot overwrite a known successful command result', () => {
  assert.deepEqual(classifyToolOperationOutcome({ exitCode: 0, toolOutput: { schema: 'agentloop.toolOutput/v99' } }),
    { status: 'succeeded', exitCode: 0 });
  assert.equal(classifyToolOperationOutcome({ toolOutput: { schema: 'agentloop.toolOutput/v99' } }).status, 'unknown');
});

test('old events have the same conservative state in recovery receipt, evidence and current records', () => {
  const events = [
    { seq: 1, type: 'plan.step.started', data: { stepId: 'step' } },
    { seq: 2, type: 'assistant.committed', data: { content: '', toolCalls: [call('legacy')] } },
    { seq: 3, type: 'tool.completed', data: { toolCallId: 'legacy', toolName: 'query', result: '{"rows":[0]}' } },
  ];
  const recovered = reconstructRecoveryTranscript({ userInput: 'audit', stepId: 'step', events });
  const evidence = recovered.toolEvidence[0];
  const record = committedDecisionRecords(events).observations[0];
  assert.equal(evidence.operationStatus, 'unknown');
  assert.equal(evidence.toolReceipt!.operation.status, 'unknown');
  assert.equal(record.executionOutcome!.operationStatus, 'unknown');
  assert.equal(evidence.invocationStatus, 'completed');
});

test('unknown operation stays unknown in the persisted Action outcome and effect knowledge', async () => {
  const database = new AppDatabase(':memory:');
  try {
    await database.prepare("INSERT INTO runs(id,owner_user_id,parent_run_id,depth,allow_dangerous_tools,status,input,created_at) VALUES('chain','owner',NULL,0,0,'running','test',?)").run(Date.now());
    const actions = new RuntimeActionRepository(database);
    await database.prepare("INSERT INTO plans(id,run_id,version,goal,selected_skill_ids_json,input_bindings_json,status,created_at,updated_at) VALUES('plan','chain',1,'test','[]','[]','running',?,?)").run(Date.now(), Date.now());
    let ref: any;
    await actions.execute({ runId: 'chain', planId: 'plan', stepId: 'step', kind: 'tool_call', replayPolicy: 'unsafe', deadlineMs: 5000, resultFailureCode: toolOperationFailureCode,
      prepareResult: async (value, action) => {
        const saved = createRuntimeResult({ kind: 'tool', producer: { runId: 'chain', planId: 'plan', stepId: 'step', actionId: action.id },
          value, publication: { status: 'committed' } }); ref = saved.ref; return saved;
      } },
      async () => ({ toolOutput: { schema: 'agentloop.toolOutput/v1', operation: { status: 'unknown' } } }));
    const action = (await actions.list('chain'))[0];
    assert.equal(action.state, 'succeeded', 'closed invocation state remains compatible');
    assert.equal(action.effectState, 'unknown');
    assert.equal((action.metadata.toolOperationOutcome as any).status, 'unknown');
    assert.equal((await new RuntimeResultRepository(database).validateRecoveryHandoff({ runId: 'chain', ownerUserId: 'owner', resultId: ref.resultId })).reason,
      'source_operation_not_successful');
    assert.ok(await new RuntimeResultRepository(database).readAuthorized({ runId: 'chain', actorUserId: 'owner', planId: 'plan', stepId: 'step', resultId: ref.resultId }),
      'unknown Result remains readable under its original grant');
  } finally { await database.close(); }
});

test('reconciliation uses identity across out-of-order, missing, duplicate and unknown outcomes', () => {
  const a = call('a'), b = call('b');
  assert.deepEqual(reconcileToolOutcomes([a, b], [{ call: b }, { call: a }]).map(x => x.call.id), ['a', 'b']);
  for (const outcomes of [[{ call: a }], [{ call: a }, { call: a }], [{ call: a }, { call: call('unknown') }]])
    assert.throws(() => reconcileToolOutcomes([a, b], outcomes));
  assert.equal(coalesceProviderToolCalls([a, { ...a }]).length, 1, 'exact SDK representation duplicates may coalesce');
  assert.throws(() => coalesceProviderToolCalls([a, call('a', 2)]), (e: any) => e.details.reason === 'tool_call_identity_conflict');
});

test('negative facts and conflicts survive the same event interpreter in recovery and current evidence', () => {
  const data = { toolCallId: 'conflict', toolName: 'query', invocationStatus: 'completed', operationStatus: 'succeeded',
    result: JSON.stringify({ schema: 'agentloop.mcpToolResult/v1', isError: true }) };
  assert.equal(toolEventOutcome('tool.completed', data).operation.status, 'failed');
  const receipt = toolEventReceipt('tool.completed', data);
  assert.deepEqual(receipt.statusConflicts, ['recorded_success_conflicts_with_failure']);
  const events = [{ seq: 1, type: 'plan.step.started', data: { stepId: 'step' } },
    { seq: 2, type: 'assistant.committed', data: { content: '', toolCalls: [call('conflict')] } },
    { seq: 3, type: 'tool.completed', data }];
  const recovered = reconstructRecoveryTranscript({ userInput: 'test', stepId: 'step', events }).toolEvidence[0];
  const current = committedDecisionRecords(events).observations[0];
  assert.equal(recovered.operationStatus, 'failed'); assert.equal(current.executionOutcome!.operationStatus, 'failed');
  assert.deepEqual(recovered.toolReceipt, current.toolReceipt);
  const command = toolEventOutcome('tool.completed', { ...data, result: '{"exitCode":2}', exitCode: 0 });
  assert.equal(command.operation.status, 'failed'); assert.equal(command.operation.exitCode, 2);
  assert.ok(command.conflicts!.includes('recorded_exit_code_conflicts_with_result'));
  const oldExit = toolEventOutcome('tool.completed', { ...data, result: 'legacy command output', exitCode: 3 });
  assert.equal(oldExit.operation.status, 'failed'); assert.equal(oldExit.operation.exitCode, 3);
  assert.equal(toolEventOutcome('tool.completed', { result: 'old stdout', exitCode: 0 }).operation.status, 'succeeded');
});

test('early orphan and full assistant checkpoints produce the same operation and failure facts', () => {
  for (const type of ['tool.completed', 'tool.failed', 'tool.rejected']) {
    const data = { toolCallId: 'early', toolName: 'query', result: '{"exitCode":2}', exitCode: 0,
      operationStatus: 'succeeded', error: 'preflight failed', reason: 'denied', failurePhase: 'prepare' };
    const start = { seq: 1, type: 'plan.step.started', data: { stepId: 'step' } };
    const outcome = { seq: 3, type, data };
    const checkpoint = { seq: 2, type: 'assistant.committed', data: { content: '', toolCalls: [call('early')] } };
    const ready = { seq: 2, type: 'assistant.tool_call.committed', data: { toolCallId: 'early', name: 'query', arguments: { n: 1 } } };
    const full = reconstructRecoveryTranscript({ userInput: 'test', stepId: 'step', events: [start, checkpoint, outcome] }).toolEvidence[0];
    const early = reconstructRecoveryTranscript({ userInput: 'test', stepId: 'step', events: [start, ready, outcome] }).toolEvidence[0];
    assert.equal(early.operationStatus, full.operationStatus);
    assert.equal(early.invocationStatus, full.invocationStatus);
    assert.equal(early.failurePhase, full.failurePhase);
    assert.equal(early.exitCode, full.exitCode);
    assert.deepEqual(early.toolReceipt, full.toolReceipt);
  }
});

test('actual history compaction preserves the retained current receipt and exact continuation', async () => {
  const output = defineToolOutput({ operation: { status: 'succeeded' }, content: { completeness: 'partial', scope: { selection: 'current-page' } },
    continuation: { state: 'ready', actions: [{ name: 'query', arguments: { handle: 'exact-current-handle' } }] } });
  const value = { rows: [0, null, false], toolOutput: output };
  const receipt = createToolReceipt({ toolCallId: 'current', toolName: 'query', invocationStatus: 'completed', operation: { status: 'succeeded' }, value });
  const messages: any[] = [{ role: 'user', content: 'Keep the current result.' }];
  for (let i = 0; i < 12; i++) messages.push({ role: 'assistant', content: '', toolCalls: [call(`old-${i}`)] },
    { role: 'tool', toolCallId: `old-${i}`, name: 'query', content: 'old neutral evidence '.repeat(300), isError: false });
  messages.push({ role: 'assistant', content: '', toolCalls: [call('current')] },
    { role: 'tool', toolCallId: 'current', name: 'query', content: JSON.stringify(value), toolReceipt: receipt, isError: false });
  const events: any[] = [];
  const assembler = new ContextAssembler({ runId: 'compact', systemPrompt: 'Keep current evidence.', runtimeContext: { phase: 'execution', content: 'state' },
    policy: { preserveRecentTokens: 1000, pruneProtectTokens: 1000 }, emit: e => { events.push(e); },
    model: { limits: { contextWindowTokens: 128000, maxOutputTokens: 4096 }, complete: async () => ({
      content: '## Goal\nKeep current evidence.\n## Constraints & Preferences\nUse existing evidence.\n## Progress\nOld observations summarized.\n## Evidence\nCurrent result remains native.\n## Next Steps\nContinue current handle.\n## Critical Context\nTask still pending.',
      finishReason: 'stop', toolCalls: [] }) } });
  assert.equal(await assembler.forceCompactForCompletionRepair(messages, []), true);
  const assembled = await assembler.assemble(messages, []);
  const current = assembled.messages.find(m => m.role === 'tool' && m.toolCallId === 'current')!;
  assert.deepEqual(JSON.parse(current.content.split('\n\n')[0]).toolReceipt, receipt);
  assert.ok(events.some(e => e.type === 'context.compacted'));
  assert.equal(messages.at(-1).content, JSON.stringify(value), 'compaction never overwrites canonical evidence');
});

test('continuation suggestions never dispatch another tool or install their own retry/wait policy', async () => {
  for (const state of ['ready', 'pending', 'blocked']) {
    let effects = 0, turns = 0;
    const result = await runAgentLoop({ runId: grant.runId, grant, systemPrompt: 'test', input: 'test', maxSteps: 3,
      tools: tools(async () => ({ value: ++effects, toolOutput: { schema: 'agentloop.toolOutput/v1', operation: { status: 'succeeded' },
        content: { completeness: 'partial' }, continuation: { state, actions: [{ name: 'not_authorized', arguments: {} }] } } })),
      model: { limits, complete: async request => {
        if (++turns === 1) return { content: '', finishReason: 'tool_calls', toolCalls: [call('suggestion')] };
        assert.equal(request.tools.some(t => t.name === 'not_authorized'), false);
        const output = JSON.parse(request.messages.filter(m => m.role === 'tool').at(-1)!.content).toolReceipt.output;
        assert.equal(output.continuation.state, state);
        assert.equal(output.content.completeness, 'partial');
        return { content: 'Only the requested invocation was performed.', finishReason: 'stop', toolCalls: [] };
      } } });
    assert.equal(effects, 1); assert.equal(result.toolEvidence.length, 1);
  }
});
