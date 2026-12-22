import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunService } from '../src/runtime/run-service.ts';
import { AppDatabase } from '../src/storage/database.ts';
import { SkillService } from '../src/skills/skill-service.ts';
import { RuntimeResultRepository } from '../src/runtime/runtime-result-repository.ts';
import { approvingTestAssessor, singleStepTestPlanner, TEST_MODEL_LIMITS } from './runtime-test-helpers.ts';

const intent = (goal: string) => ({ mode: 'execute', relation: 'new_goal', inputs: [], effectiveGoal: goal,
  evidenceStrategy: 'none', userConstraints: [],
  memoryAction: 'none', memoryIntents: [], requiredCapabilityReferences: [],
  taskIntent: { fileRequests: [], operation: 'analysis' } });
const call = (name: string, args: any) => ({ content: '', reasoningContent: 'trusted-test-reasoning', finishReason: 'tool_calls',
  toolCalls: [{ id: `call-${name}-${JSON.stringify(args)}`, name, arguments: args }] });

for (const promptLayout of ['legacy', 'stable-prefix-v1', 'history-prefix-v1'] as const)
test(`old source discovery reaches actual Result binding and downstream consumption (${promptLayout})`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'history-consumption-')), database = new AppDatabase(':memory:');
  let phase = 'seed', seedContent = '', selected: string | undefined, selectedId: string | undefined, resolverCalls = 0;
  let now = 1, downstreamRead = false;
  const goal = '根据历史中华东主体十一月的快照总结总额，保持原值。';
  try {
    const service = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database), workspaceRoot: root, promptLayout,
      clock: () => now++, modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (phase === 'seed') return { content: seedContent, finishReason: 'stop', toolCalls: [] };
        if (request.runId.startsWith('conversation-turn:')) {
          resolverCalls++;
          const context = JSON.parse(request.runtimeContext!.content.split('\n')[1]);
          const older = context.priorGoalCandidates.filter((c: any) => c.input === '归档的统计快照');
          const historyMessages = request.messages.filter(m => m.role === 'tool' && m.name === 'read_conversation_history');
          for (const m of historyMessages) {
            const index = request.messages.indexOf(m);
            const assistant = request.messages.slice(0, index).findLast(message => message.role === "assistant");
            assert.ok(assistant);
            assert.equal(assistant.role, 'assistant');
            assert.equal((assistant as any).reasoningContent, 'trusted-test-reasoning');
            assert.ok((assistant as any).toolCalls.some((call: any) => call.id === (m as any).toolCallId));
          }
          if (!older.length) return call('read_conversation_history', { view: 'runs' });
          const missing = older.filter((old: any) => !context.inputCandidates.some((item: any) => item.goal === old.candidateId && item.summary !== undefined));
          if (missing.length) return { ...call('read_conversation_history', {}), toolCalls: missing.map((old: any) => call('read_conversation_history', { view: 'results', goalCandidateId: old.candidateId }).toolCalls[0]) };
          const candidates = context.inputCandidates.filter((item: any) => item.summary !== undefined && older.some((g: any) => g.candidateId === item.goal));
          for (const c of candidates) {
            const inspected = historyMessages.map(m => JSON.parse(m.content)).find(r => r.view === 'result' && r.resultCandidateId === c.id);
            assert.equal(c.summaryTruncated, true);
            if (!inspected) return call('read_conversation_history', { view: 'result', resultCandidateId: c.id, characterOffset: 1200, characterLimit: 3000 });
            assert.equal(inspected.coverage.sourceComplete, false);
            if (inspected.content.includes('华东 十一月 amount=0 flag=false empty=null')) selected = c.id;
          }
          assert.ok(selected, 'must inspect exact bodies to distinguish equal summaries');
          return call('resolve_conversation_turn', { ...intent(goal), relation: 'refine_prior', inputs: [{ id: selected }] });
        }
        const read = request.messages.findLast(m => m.role === 'tool' && m.name === 'read_result');
        if (!read) return call('read_result', { resultId: selectedId });
        assert.match(read.content, /华东 十一月 amount=0 flag=false empty=null/);
        downstreamRead = true;
        return { content: '华东十一月总额为 0，flag=false，empty=null。', finishReason: 'stop', toolCalls: [] };
      } }), compiledPlan: () => ({ plan: async task => {
        if (phase === 'followup') {
          selectedId = task.canonicalState.intent.turnResolution?.inputs.flatMap(i => i.kind === "result" ? [i.result] : [])?.[0]?.resultId;
          assert.ok(selectedId);
          assert.equal(task.canonicalState.intent.turnResolution?.inputs.flatMap(i => i.kind === "result" ? [i.result] : [])?.length, 1);
        }
        return singleStepTestPlanner().plan(task);
      } }), assessorFactory: () => approvingTestAssessor(),
    });
    await service.ensureConversation('owner', 'history', 'History');
    const padding = '相同统计快照目录。'.repeat(210);
    seedContent = padding + '\n华东 十一月 amount=0 flag=false empty=null';
    const source = await service.execute('owner', '归档的统计快照', { conversationId: 'history' });
    seedContent = padding + '\n华北 十二月 amount=999 flag=true empty=none';
    await service.execute('owner', '归档的统计快照', { conversationId: 'history' });
    for (let i = 0; i < 9; i++) { seedContent = `其他主体快照 ${i}`; await service.execute('owner', `无关记录 ${i}`, { conversationId: 'history' }); }
    phase = 'followup';
    const run = await service.executeConversation('owner', goal, { conversationId: 'history' });
    assert.equal(run.status, 'completed', JSON.stringify({run, hil: await service.currentHumanLoop('owner', run.id), events: (await service.events('owner',run.id)).filter(e => /failed|rejected|history.read|planning.retry/.test(e.type))}));
    assert.match(run.output!, /总额为 0/);
    assert.equal(downstreamRead, true);
    assert.equal(resolverCalls, 7, 'one Run page, a batch of two catalogs, four published Step/Run reads and a valid first resolution');
    const plan = await service.plan('owner', run.id);
    assert.equal(plan.plan.resultBindings?.[0]?.result.resultId, selectedId);
    const repository = new RuntimeResultRepository(database);
    const r = await repository.readConversationPublishedResult({ actorUserId: 'owner', conversationId: 'history', runId: run.id, resultId: selectedId! });
    assert.equal(r?.producer.runId, source.id);
    assert.equal(await repository.readConversationPublishedResult({ actorUserId: 'other', conversationId: 'history', runId: run.id, resultId: selectedId! }), undefined);
    assert.equal(await repository.readConversationPublishedResult({ actorUserId: 'owner', conversationId: 'foreign', runId: run.id, resultId: selectedId! }), undefined);
    const events = await service.events('owner', run.id);
    assert.equal(events.filter(e => e.type === 'conversation.history.read').length, 7);
    assert.equal(events.some(e => e.type === 'conversation.turn.resolution_rejected'), false);
    assert.equal(await service.currentHumanLoop('owner', run.id), undefined);
    assert.doesNotMatch(JSON.stringify(events.filter(e => e.type === 'conversation.history.read')), /amount=0|trusted-test-reasoning/);
    assert.equal((await service.get('owner', source.id)).output, padding + '\n华东 十一月 amount=0 flag=false empty=null');
  } finally { database.close(); await rm(root, { recursive: true, force: true }); }
});

test('twelve new exact windows leave one decision with no discovery tools', async () => {
  const root = await mkdtemp(join(tmpdir(), 'history-windows-')), database = new AppDatabase(':memory:');
  const goal = 'Summarize the earlier sensor trace';
  let calls = 0;
  try {
    const service = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database,
      skills: new SkillService(database), workspaceRoot: root, modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (!request.runId.startsWith('conversation-turn:')) return { content: 'sample: 0.25 '.repeat(160), finishReason: 'stop', toolCalls: [] };
        const view = JSON.parse(request.runtimeContext!.content.split('\n')[1]);
        const id = view.inputCandidates.find((item: any) => item.kind === 'run_reply').id;
        if (++calls <= 12) return call('read_conversation_history',
          { view: 'result', resultCandidateId: id, characterOffset: (calls - 1) * 20, characterLimit: 20 });
        assert.equal(request.tools.some(tool => ['read_conversation_history', 'search_history'].includes(tool.name)), false);
        return call('resolve_conversation_turn', { ...intent(goal), inputs: [{ id }] });
      } }), compiledPlan: singleStepTestPlanner, assessorFactory: approvingTestAssessor });
    const seed = await service.execute('owner', 'Record trace');
    const run = await service.executeConversation('owner', goal, { conversationId: seed.conversationId });
    assert.equal(run.status, 'completed');
    assert.equal(calls, 13);
    const reads = (await service.events('owner', run.id)).filter(e => e.type === 'conversation.history.read');
    assert.equal(reads.length, 12);
    assert.ok(reads.every(e => e.data.progress === 'advanced' && e.data.batchAdvanced === true));
  } finally { await database.close(); await rm(root, { recursive: true, force: true }); }
});

test('repeated history controls stop without progress without asking for internal selectors', async () => {
  const root = await mkdtemp(join(tmpdir(), 'history-budget-')), database = new AppDatabase(':memory:');
  let phase = 'seed', calls = 0;
  try {
    const service = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database), workspaceRoot: root,
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async () => {
        if (phase === 'seed') return { content: 'old source', finishReason: 'stop', toolCalls: [] };
        calls++; return call('read_conversation_history', calls === 1 ? 'invalid root' : { view: 'runs', runOffset: 0 });
      } }), compiledPlan: singleStepTestPlanner, assessorFactory: approvingTestAssessor,
    });
    const seed = await service.execute('owner', 'Seed'); phase = 'followup';
    await assert.rejects(() => service.executeConversation('owner', 'Use old result', { conversationId: seed.conversationId }), (e: any) => e.details?.reason === 'history_discovery_no_progress');
    assert.equal(calls, 3);
  } finally { database.close(); await rm(root, { recursive: true, force: true }); }
});

for (const protocol of ['chat', 'responses'] as const) for (const layout of ['stable-prefix-v1', 'history-prefix-v1'] as const)
test(`history read schema and native pairs survive the actual ${protocol}/${layout} HTTP boundary`, async t => {
  const { OpenAICompatibleModel, ResponsesModel } = await import('../src/runtime/models.ts');
  const { AppError } = await import('../src/shared/errors.ts');
  const bodies: any[] = [], database = new AppDatabase(':memory:');
  const root = await mkdtemp(join(tmpdir(), 'history-wire-'));
  let seed = true;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    const name = bodies.length < 3 ? 'read_conversation_history' : 'resolve_conversation_turn';
    const args = bodies.length === 1 ? 'scalar root' : bodies.length === 2 ? { view: 'result', resultCandidateId: 'result_candidate_1' }
      : { ...intent('总结历史快照'), relation: 'refine_prior', inputs: [{ id: 'result_candidate_1' }] };
    const calls = bodies.length === 2
      ? [0, 20].map(offset => ({ id: `read-${bodies.length}-${offset}`, name, arguments: { ...args as any, characterOffset: offset, ...(offset === 0 ? { characterLimit: 20 } : {}) } }))
      : [{ id: `read-${bodies.length}`, name, arguments: args }];
    return new Response(JSON.stringify(protocol === 'responses'
      ? { id: 'response', status: 'completed', output: calls.map(c => ({ type: 'function_call', call_id: c.id, name: c.name, arguments: JSON.stringify(c.arguments) })) }
      : { choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: '', tool_calls: calls.map(c => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.arguments) } })) } }] }),
      { headers: { 'content-type': 'application/json' } });
  });
  const Model = protocol === 'chat' ? OpenAICompatibleModel : ResponsesModel;
  const model = new Model({ baseUrl: 'https://history.example.test/v1', model: 'fixture', apiKey: 'fixture', contextWindowTokens: 128000,
    maxOutputTokens: 4096, promptLayout: layout, maxAttempts: 1 });
  try {
    const service = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database), workspaceRoot: root, promptLayout: layout,
      modelFactory: () => seed ? { limits: TEST_MODEL_LIMITS, complete: async () => ({ content: 'exact source zero=0 flag=false empty=null', finishReason: 'stop', toolCalls: [] }) } : model,
      compiledPlan: () => ({ plan: async task => {
        if (!seed) { assert.ok(task.canonicalState.intent.turnResolution?.inputs.flatMap(i => i.kind === "result" ? [i.result] : [])?.[0]); throw new AppError('PLANNING_ERROR', 'wire boundary checked', 422, { initialPlanningTechnicalFailure: true }); }
        return singleStepTestPlanner().plan(task);
      } }), assessorFactory: approvingTestAssessor,
    });
    const prior = await service.execute('owner', 'Archive snapshot'); seed = false;
    await assert.rejects(() => service.executeConversation('owner', '总结历史快照', { conversationId: prior.conversationId }), /wire boundary checked/);
    assert.equal(bodies.length, 3);
    const prefix = (body: any) => protocol === 'chat' ? body.messages[0].content : body.instructions;
    const left = String(prefix(bodies[0])), right = String(prefix(bodies[2]));
    let common = 0; while (common < left.length && left[common] === right[common]) common++;
    assert.match(left.slice(0, common), /Test resolver for conversation/);
    if (layout === "history-prefix-v1") assert.equal(left, right);
    else assert.ok(common >= left.indexOf("<runtime_context"));
    for (const body of bodies) {
      assert.equal(body.promptLayout, undefined);
      assert.equal(body.contextSources, undefined);
      const schema = body.tools.find((t: any) => (t.name ?? t.function?.name) === 'read_conversation_history');
      assert.equal((schema.parameters ?? schema.function.parameters).oneOf.some((b: any) => b.properties.resultCandidateId?.enum.includes('result_candidate_1')), body !== bodies[2]);
    }
    const final = bodies[2], messages = protocol === 'chat' ? final.messages : final.input;
    const resultIndex = messages.findIndex((m: any) => protocol === 'chat' ? m.role === 'tool' : m.type === 'function_call_output');
    assert.ok(resultIndex > 0);
    const outputs = messages.filter((m: any) => protocol === 'chat' ? m.role === 'tool' : m.type === 'function_call_output');
    assert.equal(outputs.length, 2);
    assert.equal(outputs.map((m: any) => JSON.parse(m.content ?? m.output).content).join(''), 'exact source zero=0 flag=false empty=null');
    const callIds = protocol === 'chat' ? messages[resultIndex - 1].tool_calls.map((c: any) => c.id)
      : messages.filter((m: any) => m.type === 'function_call').map((c: any) => c.call_id);
    for (const output of outputs) assert.ok(callIds.includes(protocol === 'chat' ? output.tool_call_id : output.call_id));
    assert.ok(JSON.stringify(messages).includes('resolverRejection'));
    if (layout === 'history-prefix-v1') assert.ok(['system', 'developer'].includes(messages.at(-1).role));
  } finally { database.close(); await rm(root, { recursive: true, force: true }); }
});


test('invalid history selectors remain a technical failure even when all Run goals are visible', async () => {
  const root = await mkdtemp(join(tmpdir(), 'history-binding-')), database = new AppDatabase(':memory:');
  let seed = true;
  try {
    const service = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database), workspaceRoot: root,
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async () => seed
        ? { content: 'source', finishReason: 'stop', toolCalls: [] }
        : call('resolve_conversation_turn', { ...intent('Use the historical result'), relation: 'refine_prior', inputs: [{ id: 'invented' }] }) }),
      compiledPlan: singleStepTestPlanner, assessorFactory: approvingTestAssessor });
    const prior = await service.execute('owner', 'Archive'); seed = false;
    await assert.rejects(() => service.executeConversation('owner', 'Use the historical result', { conversationId: prior.conversationId }),
      (e: any) => e.details?.reason === 'history_source_binding_unresolved');
  } finally { database.close(); await rm(root, { recursive: true, force: true }); }
});
