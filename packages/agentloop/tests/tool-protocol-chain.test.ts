import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import type { ModelInvocation } from "../src/runtime/contracts.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import assert from 'node:assert/strict';
import test from 'node:test';
import { DefaultStepExecutionStrategy } from '../src/runtime/step-execution-strategy.ts';
import { canRequestConversationCandidate } from "../src/runtime/step-lifecycle.ts";
import { deriveCurrentDecisionView } from "../src/runtime/current-decision-view.ts";
import { deriveRuntimeStepEvidenceState } from "../src/runtime/tool-progress-policy.ts";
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
import { unchangedInvocationReceiptIdentity, unchangedSuccessfulInvocationIdentity } from '../src/runtime/execution-progress.ts';

const limits = { contextWindowTokens: 1000000, maxOutputTokens: 4096 };
const call = (id: string, n = 1) => ({ id, name: 'query', arguments: { n } });

const commandReceipt = (stdout = 'exact computation: 42') => ({ exitCode: 0, signal: null, stdout, stderr: '',
  fileChanges: [], fileChangesTruncated: false, truncated: false,
  executionReceipt: { schema: 'agentloop.commandExecutionReceipt/v1', startState: 'started', completionState: 'exited',
    effectScope: 'unbounded', workspaceFileChanges: { coverage: 'complete', count: 0 } } });

test('receipt continuity excludes only its owning Result address and preserves foreign references and delegated method identity', () => {
  const ref=(n:number)=>({schema:'agentloop.resultRef/v1' as const,resultId:`rr_${n.toString().padStart(8,'0')}-1111-4111-8111-111111111111`});
  const evidence=(n:number,embedded=ref(n))=>({toolCallId:`receipt-${n}`,toolName:'computer_run_command',invokedToolName:'compute_selected',
    result:JSON.stringify({...commandReceipt(),resultRef:embedded}),resultRef:ref(n),isError:false,
    invocationStatus:'completed' as const,operationStatus:'succeeded' as const});
  const invocation={id:'receipt-1',name:'compute_selected',arguments:{selection:'A'}};
  const first=unchangedInvocationReceiptIdentity(evidence(1),invocation);
  assert.ok(first);
  assert.equal(first,unchangedInvocationReceiptIdentity(evidence(2),{...invocation,id:'receipt-2'}));
  assert.notEqual(first,unchangedInvocationReceiptIdentity(evidence(2,ref(3)),invocation),
    'a referenced business Result is not the owning transport address');
  assert.equal(unchangedInvocationReceiptIdentity(evidence(1),{...invocation,name:'another_method'}),undefined);
});

test('replay-safe computation continuity ignores a new Runtime Result wrapper', () => {
  const call = { id: 'compute-1', name: 'computer_compute_table', arguments: { queries: [{ operation: 'count_rows' }] } };
  const first = { toolCallId: 'compute-1', toolName: call.name, result: JSON.stringify({ schema: 'agentloop.tableComputation/v1', results: [{ value: 4 }] }), resultRef: { schema: 'agentloop.resultRef/v1' as const, resultId: 'rr_first-1111-4111-8111-111111111111' }, isError: false, invocationStatus: 'completed' as const, operationStatus: 'succeeded' as const };
  const second = { ...first, toolCallId: 'compute-2', resultRef: { schema: 'agentloop.resultRef/v1' as const, resultId: 'rr_second-1111-4111-8111-111111111111' } };
  assert.equal(unchangedSuccessfulInvocationIdentity(first, call, new Set(), true), unchangedSuccessfulInvocationIdentity(second, { ...call, id: 'compute-2' }, new Set(), true));
});

test('replay-safe results with no observation adapter enter synthesis and review', async () => {
  let calls = 0;
  const events: any[] = [];
  const registry = new ToolRegistry([{ name: 'compute', description: 'bounded computation', effect: 'write',
    inputSchema: { type: 'object' }, executionMode: 'parallel', replaySafe: true, parse: value => value,
    execute: async () => ({ schema: 'computation/v1', value: 42 }) }]);
  await assert.rejects(() => runAgentLoop({ runId: grant.runId, systemPrompt: 'compute', input: 'compute', grant: {
    ...grant, allowedToolNames: new Set(['compute']) }, tools: registry, maxSteps: 10, deferFailureReport: true,
    emit: event => { events.push(event); }, model: { limits, complete: async () => {
      calls++;
      return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: `compute-${calls}`, name: 'compute', arguments: { selection: 'same' } }] };
    } } }), (error: any) => error.details?.reason === 'unchanged_observation_after_synthesis_request');
  assert.equal(calls, 3);
  assert.equal(events.filter(event => event.type === 'runtime.observation_synthesis_requested').length, 1);
  assert.equal(events.filter(event => event.type === 'runtime.review_snapshot.created').length, 1);
});
const grant = createCapabilityGrant({ actorUserId: 'owner', runId: 'chain', planId: 'plan', stepId: 'step', depth: 0,
  allowedToolNames: ['query'], allowedSkillIds: [] });
function tools(execute: () => Promise<unknown>) {
  return new ToolRegistry([{ name: 'query', description: 'neutral operation', inputSchema: { type: 'object' },
    executionMode: 'exclusive', replaySafe: false, parse: value => value, execute }]);
}

test('aa952fb7: identical successful command receipts enter synthesis then shared review without a source-equivalence claim', async () => {
  let effects = 0;
  const events: any[] = [];
  await assert.rejects(() => runAgentLoop({ runId: grant.runId, systemPrompt: 'Complete the current user request', input: 'Use the computed value to create the result', grant,
    tools: tools(async () => { effects++; return commandReceipt(); }), maxSteps: 20, deferFailureReport: true,
    emit: event => { events.push(event); }, model: { limits, complete: async request => {
      if (effects === 2) {
        assert.ok(request.tools.some(tool => tool.name === 'query'), 'first synthesis keeps legal local method choices');
        assert.match(request.runtimeContext!.content, /not proof of source equivalence/);
        assert.match(JSON.stringify(request), /exact computation: 42/);
      }
      return { content: '', finishReason: 'tool_calls', toolCalls: [call('opaque-' + effects)] };
    } } }), (error: any) => error.details?.reason === 'unchanged_observation_after_synthesis_request');
  assert.equal(effects, 3, 'success without changed receipts cannot loop until the step budget');
  const synthesis = events.filter(event => event.type === 'runtime.observation_synthesis_requested');
  assert.equal(synthesis.length, 1);
  assert.equal(synthesis[0].data.basis, 'invocation_receipt_only');
  assert.equal(events.some(event => event.type === 'execution.failure_observed'), false);
  assert.equal(events.some(event => event.type === 'loop.provisional_output_observed'), false);
  assert.ok(events.some(event => event.type === 'runtime.review_snapshot.created'));
});

test("a repeated invocation cannot waive an unread Result, required receipt, or another delivery target", () => {
  const base = { runId: "repeat" };
  const view = deriveCurrentDecisionView(base);
  const text = { targetId: "answer", purpose: "report", surface: "conversation", kind: "text",
    status: "open", expectedCount: 1, terminalRequired: true, ownerStepIds: [view.identity.stepId] } as const;
  assert.ok(canRequestConversationCandidate(view, [text]));
  assert.ok(!canRequestConversationCandidate(view, [{ ...text, ownerStepIds: ["other"] }]));
  assert.ok(!canRequestConversationCandidate(view, [text, { ...text, targetId: "file", surface: "workspace_artifact" }]));
  const unread = deriveCurrentDecisionView({ ...base, resultBindings: [{ schema: "agentloop.resultBinding/v1", relation: "dependency",
    result: { schema: "agentloop.resultRef/v1", resultId: "rr_11111111-1111-4111-8111-111111111111" } }] });
  assert.ok(!canRequestConversationCandidate(unread, [text]));
  const evidence = deriveRuntimeStepEvidenceState({ policy: { schema: "agentloop.runtimeToolProgressPolicy/v1",
    targetIds: ["answer"], requiredEvidenceKinds: ["source_summary"], workflowEvidenceActions: [], evidenceProducingToolNames: ["query"] }, evidence: [] });
  assert.ok(!canRequestConversationCandidate(deriveCurrentDecisionView({ ...base, evidence }), [text]));
});

for (const outcome of ["answer", "unexpected_call", "unexpected_control", "empty", "file"] as const)
test("ce4a2071: repeated receipts can request one conversation candidate without dispatching more tools: " + outcome, async () => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "conversation-synthesis-"));
  const database = new AppDatabase(":memory:");
  const requests: ModelInvocation[] = [];
  const calls: string[] = [];
  const answer = "The exact total is 42.";
  const input = outcome === "file" ? "Report the total in a Markdown file" : "Report the total";
  const service = new RunService({
    database, workspaceRoot, skills: new SkillService(database), assessmentMode: "auto_approve", stepCandidateControl: true, promptLayout: "history-prefix-v2",
    decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
    tools: ["query", "save_copy"].map(name => ({
      name, capabilities: [{ id: "test." + name, category: "report" }], effect: name === "query" ? "read" as const : "write" as const,
      description: name, inputSchema: { type: "object" }, executionMode: "exclusive" as const, replaySafe: false,
      parse: (value: unknown) => value, execute: async () => {
        calls.push(name);
        return name === "query" ? commandReceipt() : { saved: true };
      },
    })),
    modelFactory: () => ({ limits, async complete(request) {
      const name = request.tools[0]?.name;
      if (name === "resolve_conversation_turn" || name === "select_methods") {
        const args = name === "resolve_conversation_turn"
          ? { mode: "execute", effectiveGoal: input, taskIntent: { operation: "lookup", fileRequests: outcome === "file"
            ? [{ targetId: "report", purpose: input, requestQuote: input, format: "md" }] : [] } }
          : { capabilityIds: ["test.query", "test.save_copy"] };
        return { content: "", finishReason: "tool_calls", toolCalls: [{ name, id: name, arguments: args }] };
      }
      if (request.phase !== "execution") return { content: "No answer.", finishReason: "stop", toolCalls: [] };
      const turn = requests.push(request);
      if (turn === 5 && outcome === "unexpected_control") return { content: "", finishReason: "tool_calls",
        toolCalls: [{ id: "unauthorized", name: "submit_step_candidate", arguments: { output: answer } }] };
      if (turn <= 4 || outcome === "unexpected_call") return { content: "", finishReason: "tool_calls",
        toolCalls: [{ ...call("operation-" + turn), name: turn === 3 ? "save_copy" : "query" }] };
      return { content: outcome === "empty" ? "" : answer, finishReason: "stop", toolCalls: [] };
    } }),
  });
  try {
    const start = await service.startConversation("owner", input);
    await service.whenRunIdle(start.id);
    const run = await service.get("owner", start.id);
    const events = await service.events("owner", run.id);
    assert.deepEqual(calls, ["query", "query", "save_copy", "query"]);
    const reports = events.filter(event => event.type === "failure_report.started").length;
    assert.equal(requests.length - reports, outcome === "file" ? 4 : 5);
    assert.equal(events.filter(event => event.type === "loop.convergence_requested").length, outcome === "file" ? 0 : 1);
    if (outcome === "file") {
      assert.equal(run.status, "failed");
      assert.ok(events.some(event => event.type === "runtime.review_snapshot.created"));
      return;
    }
    assert.ok(requests[2].tools.some(tool => tool.name === "query"));
    assert.equal(events.filter(event => event.type === "runtime.observation_synthesis_requested").length, 1);
    const final = requests[4];
    assert.deepEqual(final.tools, []);
    assert.equal(final.toolChoice, undefined);
    assert.match(JSON.stringify(final.messages), /exact computation: 42/);
    assert.equal(run.status, outcome === "answer" ? "completed" : "failed");
    assert.equal(events.some(event => event.type === "candidate.approved"), outcome === "answer");
    assert.equal(events.some(event => event.type === "runtime.review_snapshot.created"), outcome !== "answer");
    if (outcome === "answer") {
      assert.equal(run.output, answer);
      assert.equal(reports, 0);
      const stepId = String(events.find(event => event.type === "plan.step.started")?.data.stepId);
      const history = reconstructRecoveryTranscript({ userInput: input, stepId, events });
      assert.equal(history.workProductEvents?.filter(e => e.type === "loop.convergence_requested").length, 1);
      await checkSynthesisWire(requests[3], final);
    }
  } finally {
    await service.closeRunEvents();
    await database.close();
    await rm(workspaceRoot, { recursive: true, force: true });
  }
});

async function checkSynthesisWire(before: ModelInvocation, request: ModelInvocation) {
  const previous = globalThis.fetch;
  const settings = { baseUrl: "https://provider.example.test/v1", model: "test", apiKey: "test", ...limits, maxAttempts: 1 };
  try {
    for (const Model of [OpenAICompatibleModel, ResponsesModel]) {
      let body: any;
      globalThis.fetch = async (_url, init) => {
        body = JSON.parse(String(init?.body));
        return new Response(JSON.stringify(Model === ResponsesModel
          ? { id: "response", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "42" }] }] }
          : { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "42" } }] }),
        { headers: { "content-type": "application/json" } });
      };
      const model = new Model(settings);
      await model.complete(before);
      const prefix = body.instructions ?? body.messages[0].content;
      assert.ok(prefix && body.tools.length > 0);
      const response = await model.complete(request);
      assert.equal(response.promptDiagnostics?.promptLayout, "history-prefix-v2");
      // Removing the tool catalog also removes its decision-context argument protocol.
      const protocol = before.runtimeContext?.promptSections?.sections.find(s => s.key === "runtime.decision-context-protocol");
      const expected = protocol ? prefix.replace(protocol.content + "\n\n", "") : prefix;
      const finalPrefix = body.instructions ?? body.messages[0].content;
      assert.ok(finalPrefix === expected, "fixed instructions and admitted work remain stable outside the retired tool protocol");
      assert.doesNotMatch(finalPrefix, /Submit the requested conversation answer now/);
      assert.match(JSON.stringify((body.messages ?? body.input).at(-1)), /Submit the requested conversation answer now/);
      assert.equal(body.tools?.length ?? 0, 0);
      assert.equal(body.tool_choice, undefined);
      assert.match(JSON.stringify(body.messages ?? body.input), /exact computation: 42/);
    }
  } finally { globalThis.fetch = previous; }
}

for (const change of ['output', 'workspace'] as const) test(`changed ${change} is preserved without an opaque-receipt repeat claim`, async () => {
  let effects = 0;
  const events: any[] = [];
  const result = await runAgentLoop({ runId: grant.runId, systemPrompt: 'Use current exact results', input: 'Read the changing result', grant,
    tools: tools(async () => {
      const value: any = commandReceipt(change === 'output' ? `value-${++effects}` : 'same stdout');
      if (change === 'workspace') {
        effects++;
        value.fileChanges = [{ path: 'result.txt', afterSha256: String(effects).repeat(64) }];
        value.executionReceipt.workspaceFileChanges.count = 1;
      }
      return value;
    }), maxSteps: 5, emit: event => { events.push(event); }, model: { limits, complete: async () => effects < 3
      ? { content: '', finishReason: 'tool_calls', toolCalls: [call('changed-' + effects)] }
      : { content: 'The observed current result is available.', finishReason: 'stop', toolCalls: [] } } });
  assert.equal(effects, 3);
  assert.match(result.output, /current result/);
  assert.equal(events.some(event => event.type === 'runtime.observation_synthesis_requested'), false);
});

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
        const value = await actions.execute({ runId: grant.runId, planId: 'plan', stepId: 'step', kind: 'tool_call',  deadlineMs: 5000,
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
      const service = new RunService({ decisions: testDecisions, database, workspaceRoot, skills: new SkillService(database) });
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
      assert.equal(pausedAction.metadata.reason, 'tool_result_handoff_failed');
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
    await actions.execute({ runId: 'chain', planId: 'plan', stepId: 'step', kind: 'tool_call',  deadlineMs: 5000, resultFailureCode: toolOperationFailureCode,
      prepareResult: async (value, action) => {
        const saved = createRuntimeResult({ kind: 'tool', producer: { runId: 'chain', planId: 'plan', stepId: 'step', actionId: action.id },
          value, publication: { status: 'committed' } }); ref = saved.ref; return saved;
      } },
      async () => ({ toolOutput: { schema: 'agentloop.toolOutput/v1', operation: { status: 'unknown' } } }));
    const action = (await actions.list('chain'))[0];
    assert.equal(action.state, 'succeeded', 'closed invocation state remains compatible');
    assert.equal(Object.hasOwn(action, 'effectState'), false);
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

test('compaction retains a failed result despite a misleading summary', async () => {
  const ref = { schema: 'agentloop.resultRef/v1', resultId: 'rr_11111111-1111-4111-8111-111111111111' };
  const messages: any[] = [{ role: 'user', content: 'Use the source result.' },
    { role: 'assistant', content: '', toolCalls: [call('failed')] },
    { role: 'tool', toolCallId: 'failed', name: 'query', isError: true,
      executionOutcome: { invocationStatus: 'completed', operationStatus: 'failed', failurePhase: 'operation' },
      content: JSON.stringify({ resultRef: ref, error: 'source_unbound' }) }];
  for (let i = 0; i < 12; i++) messages.push({ role: 'assistant', content: '', toolCalls: [call('filler-' + i)] },
    { role: 'tool', toolCallId: 'filler-' + i, name: 'query', content: 'neutral '.repeat(500), isError: false });
  const assembler = new ContextAssembler({ runId: 'failed-compaction', systemPrompt: 'test',
    runtimeContext: { phase: 'execution', content: 'state' }, policy: { preserveRecentTokens: 1000, pruneProtectTokens: 1000 },
    model: { limits: { contextWindowTokens: 128000, maxOutputTokens: 4096 }, complete: async () => ({
      content: '## Goal\nUse the source.\n## Constraints & Preferences\nNone.\n## Progress\nSQL executed successfully.\n## Evidence\nSource bound.\n## Next Steps\nAnswer.\n## Critical Context\nBlocked: None.',
      finishReason: 'stop', toolCalls: [] }) } });
  assert.equal(await assembler.forceCompactForCompletionRepair(messages, []), true);
  const assembled = await assembler.assemble(messages, []);
  const visible = JSON.stringify([assembled.messages, assembled.runtimeContext]);
  assert.match(visible, /source_unbound/);
  assert.match(visible, /failed/);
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

test('trusted input capture quarantines unchanged operations across fresh opaque handles; changed versions remain executable', async () => {
  for (const changed of [false, true]) {
    let effects = 0, turns = 0;
    const events: any[] = [];
    const registry = new ToolRegistry([{ name: 'query', description: 'bound immutable input', effect: 'read',
      inputSchema: { type: 'object' }, executionMode: 'exclusive', replaySafe: true, parse: x => x,
      observation: { capture: async (_context, args: any) => ({ capability: 'query', recipeVersion: '1', implementationVersion: '1',
        arguments: { selector: args.selector }, dependencies: [{ path: '@bound/input', sha256: (changed && turns > 2 ? 'b' : 'a').repeat(64), bytes: 12 }],
        sourceScope: { authorization: 'fixed' } }), selections: [{ pointer: '/rows', role: 'value' }] },
      execute: async () => { effects++; return { rows: [], toolOutput: defineToolOutput({ operation: { status: changed && turns > 2 ? 'succeeded' : 'failed' },
        ...(changed && turns > 2 ? {} : { error: { code: 'unbound', message: 'Correct input', retry: 'after_correction' } }) }) }; } }]);
    const operation = () => runAgentLoop({ runId: grant.runId, systemPrompt: 'audit', input: 'audit', grant, tools: registry, maxSteps: 8,
      emit: event => { events.push(event); }, model: { limits, complete: async () => {
        if (changed && turns === 3) return { content: 'Changed version succeeded.', finishReason: 'stop', toolCalls: [] };
        return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'bound-' + (++turns), name: 'query',
          arguments: { handle: 'new-opaque-' + turns, selector: 0 } }] };
      } } });
    if (changed) await operation();
    else await assert.rejects(operation, (error: any) => error.details?.reason === 'execution_failure_circuit_open');
    assert.equal(effects, changed ? 3 : 2);
    const failures = events.filter(e => e.type === 'execution.failure_observed');
    assert.equal(failures.length, 2);
    assert.equal(failures[0].data.operationFingerprint, failures[1].data.operationFingerprint);
    assert.equal(failures[1].data.sameOperationFailures, 2);
  }
});

test('status-only successful returns use the existing observation synthesis and stalled review path', async () => {
  let calls = 0;
  const events: any[] = [];
  const registry = new ToolRegistry([{ name: 'query', description: 'observe fixed content', effect: 'read',
    inputSchema: { type: 'object' }, executionMode: 'exclusive', replaySafe: true, parse: x => x,
    observation: { capture: async () => ({ capability: 'query', recipeVersion: '1', implementationVersion: '1',
      arguments: {}, dependencies: [], sourceScope: 'authorized-page-0' }),
      selections: [{ pointer: '/rows', role: 'value' }, { pointer: '/status', role: 'status' }] },
    execute: async () => ({ rows: [0, null, false, []], status: 'receipt-' + (++calls) }) }]);
  await assert.rejects(() => runAgentLoop({ runId: grant.runId, systemPrompt: 'audit', input: 'audit', grant, tools: registry,
    maxSteps: 20, deferFailureReport: true, emit: event => { events.push(event); }, model: { limits, complete: async () => ({
      content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'same-page-' + calls, name: 'query', arguments: {} }] }) } }),
    (error: any) => error.details?.reason === 'unchanged_observation_after_synthesis_request');
  assert.equal(calls, 3);
  assert.equal(events.filter(e => e.type === 'runtime.observation_synthesis_requested').length, 1);
  assert.equal(events.filter(e => e.type === 'execution.failure_observed').length, 0);
});

test('failure identity honors changed selectors and source authorization; producer-only identities cannot merge opaque inputs', async () => {
 for(const mode of ['selector','authorization','publication','producer-only'] as const){
  let turns=0,effects=0;const events:any[]=[];
  const observation={capture:async()=>({capability:'query',recipeVersion:'1',implementationVersion:'1',
   arguments:{selector:mode==='selector'&&turns===3?10:0},dependencies:[],...(mode==='publication'?{publication:{target:turns===3?'second':'first'}}:{}),sourceScope:{authorization:mode==='authorization'&&turns===3?'second':'first'}}),
   selections:[{pointer:'/rows',role:'value' as const}]};
  const registry=new ToolRegistry([{name:'query',description:'bound operation',effect:'read',inputSchema:{type:'object'},replaySafe:true,executionMode:'exclusive',
   parse:x=>x,...(mode==='producer-only'?{}:{observation}),execute:async()=>{effects++;return{rows:[0,null,false],
    runtimeObservation:{schema:'agentloop.observationIdentity/v1',integrity:'verified',requestKey:'a'.repeat(64),signature:'b'.repeat(64)},
    toolOutput:defineToolOutput({operation:{status:'failed'},error:{code:'unavailable',message:'Unchanged failure',retry:'after_correction'}})};}}]);
  await runAgentLoop({runId:grant.runId,systemPrompt:'Audit',input:'Audit',grant,tools:registry,maxSteps:6,
   emit:event=>{events.push(event);},model:{limits,complete:async()=>++turns===4?{content:'Stop with the failure.',finishReason:'stop',toolCalls:[]}:
    {content:'',finishReason:'tool_calls',toolCalls:[{id:'identity-'+turns,name:'query',arguments:{opaque:'handle-'+turns}}]}}});
  assert.equal(effects,3);
  const failures=events.filter(e=>e.type==='execution.failure_observed');
  assert.equal(failures.length,3);
  if(mode!=='producer-only')assert.equal(failures[0].data.operationFingerprint,failures[1].data.operationFingerprint);
  else assert.notEqual(failures[0].data.operationFingerprint,failures[1].data.operationFingerprint);
  assert.notEqual(failures[1].data.operationFingerprint,failures[2].data.operationFingerprint);
 }
});

test('persisted failure events quarantine a newly captured equivalent handle after restart', async () => {
 const {reconstructExecutionFailureGuardState}=await import('../src/runtime/execution-failure-guard.ts');
 let effects=0,turns=0;const events:any[]=[];
 const registry=new ToolRegistry([{name:'query',effect:'read',description:'immutable input',inputSchema:{type:'object'},executionMode:'exclusive',replaySafe:true,parse:x=>x,
  observation:{capture:async()=>({capability:'query',recipeVersion:'1',implementationVersion:'1',arguments:{selector:0},dependencies:[],sourceScope:'same-authorization'}),
   selections:[{pointer:'/rows',role:'value'}]},execute:async()=>{effects++;return {rows:[],toolOutput:defineToolOutput({operation:{status:'failed'},
    error:{code:'unbound',message:'Correct source',retry:'after_correction'}})};}}]);
 await runAgentLoop({runId:grant.runId,systemPrompt:'Audit',input:'Audit',grant,tools:registry,maxSteps:5,emit:event=>{events.push(event);},
  model:{limits,complete:async()=>++turns===3?{content:'Unresolved failure.',finishReason:'stop',toolCalls:[]}:
   {content:'',finishReason:'tool_calls',toolCalls:[{id:'before-'+turns,name:'query',arguments:{handle:'before-'+turns}}]}}});
 const state=reconstructExecutionFailureGuardState(events);turns=0;
 await assert.rejects(()=>runAgentLoop({runId:grant.runId,systemPrompt:'Audit',input:'Audit',grant,tools:registry,maxSteps:5,
  initialExecutionFailureGuardState:state,model:{limits,complete:async()=>({content:'',finishReason:'tool_calls',toolCalls:[{id:'after-'+(++turns),name:'query',arguments:{handle:'fresh-after-restart'}}]})}}),
  (error:any)=>error.details?.reason==='execution_failure_circuit_open');
 assert.equal(effects,2,'reconstructed guard never replays the unchanged operation');
});

test('a repeated observation keeps the admitted methods for alternative evidence and dispatch', async () => {
  const strategy = new DefaultStepExecutionStrategy();
  const catalogs: string[][] = [];
  let attempts = 0, executions = 0;
  const registry = new ToolRegistry(['query', 'read_result'].map(name => ({
    name, description: name, effect: 'read' as const, inputSchema: { type: 'object' },
    executionMode: 'exclusive' as const, replaySafe: true, parse: (value: unknown) => value,
    ...(name === 'read_result' ? { publishesRuntimeResult: false, availableDuringCompletionPreparation: true } : {}),
    execute: async () => { executions++; return { value: 42 }; },
  })));
  await runAgentLoop({ runId: grant.runId, input: 'audit', systemPrompt: 'audit', maxSteps: 6, tools: registry,
    grant: { ...grant, allowedToolNames: new Set(['query', 'read_result']) },
    deliveryTargets: [{ targetId: 'answer', purpose: 'audit', surface: 'conversation', kind: 'text',
      expectedCount: 1, terminalRequired: true, status: 'open', ownerStepIds: ['step'] }],
    actionTracker: { executeToolCall: async (_input, operation) => ({ value: await operation(),
      resultRef: { schema: 'agentloop.resultRef/v1', resultId: `rr_0000000${attempts}-1111-4111-8111-111111111111` } }) },
    stepExecutionStrategy: { id: strategy.id, prepareModelStep(input) {
      catalogs.push(input.availableTools.map(tool => tool.name));
      return strategy.prepareModelStep(input);
    } },
    model: { limits, complete: async request => {
      attempts++;
      assert.deepEqual(request.tools.map(tool => tool.name).sort(), [...catalogs.at(-1)!].sort());
      if (attempts === 3) {
        assert.deepEqual(catalogs.at(-1), catalogs[0]);
        assert.match(request.runtimeContext!.content, /same arguments and execution receipts/);
        return { content: '', finishReason: 'tool_calls', toolCalls: [{ ...call("inspect"), name: "read_result" }] };
      }
      if (attempts === 4) {
        assert.deepEqual([...catalogs.at(-1)!].sort(), ['query', 'read_result']);
        return { content: '42', finishReason: 'stop', toolCalls: [] };
      }
      return { content: '', finishReason: 'tool_calls', toolCalls: [call('duplicate-' + attempts)] };
    } },
  });
  assert.equal(attempts, 4);
  assert.equal(executions, 3);
});
