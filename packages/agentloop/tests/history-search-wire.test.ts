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
import { OpenAICompatibleModel, ResponsesModel } from '../src/runtime/models.ts';
import { AppError } from '../src/shared/errors.ts';
import { approvingTestAssessor, singleStepTestPlanner, TEST_MODEL_LIMITS } from './runtime-test-helpers.ts';

for (const protocol of ['chat', 'responses'] as const) for (const promptLayout of ['stable-prefix-v1', 'history-prefix-v1'] as const)
test(`search_history schema, snippets, issued selection and native pairs survive ${protocol}/${promptLayout} HTTP`, async t => {
  const root = await mkdtemp(join(tmpdir(), 'search-wire-')), database = new AppDatabase(':memory:');
  const bodies: any[] = []; let seed = true;
  const Model = protocol === 'chat' ? OpenAICompatibleModel : ResponsesModel;
  const model = new Model({ model: 'fixture', baseUrl: 'https://search.example.test/v1', apiKey: 'fixture', contextWindowTokens: 128000, maxOutputTokens: 4096, promptLayout, maxAttempts: 1 });
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body)); bodies.push(body);
    const messages = protocol === 'chat' ? body.messages : body.input;
    const outputs = messages.filter((m: any) => protocol === 'chat' ? m.role === 'tool' : m.type === 'function_call_output');
    const found = outputs.map((m: any) => { try { return JSON.parse(m.content ?? m.output); } catch { return undefined; } }).find((m: any) => m?.schema === 'agentloop.historySearch/v1');
    const name = bodies.length === 1 ? 'search_history' : 'resolve_conversation_turn';
    const args = bodies.length === 1 ? { query: '华东 INV_38', sourceKind: 'result' } : {
      mode: 'execute', relation: 'refine_prior', inputs: [{ id: found.matches[0].resultCandidateId }],
      effectiveGoal: '根据历史快照总结华东 INV_38', evidenceStrategy: 'none', userConstraints: [], memoryAction: 'none', memoryIntents: [], requiredCapabilityReferences: [],
      taskIntent: { fileRequests: [], operation: 'analysis' },
    };
    return new Response(JSON.stringify(protocol === 'responses'
      ? { id: 'response', status: 'completed', output: [{ type: 'function_call', call_id: `call-${bodies.length}`, name, arguments: JSON.stringify(args) }] }
      : { choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: '', tool_calls: [{ id: `call-${bodies.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] }), { headers: { 'content-type': 'application/json' } });
  });
  try {
    const service = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database), workspaceRoot: root, promptLayout, modelFactory: () => seed ? { limits: TEST_MODEL_LIMITS, complete: async () => ({ content: 'prefix '.repeat(400) + ' 华东 INV_38 amount=0 flag=false empty=null', finishReason: 'stop', toolCalls: [] }) } : model,
      compiledPlan: () => ({ plan: async task => {
        if (!seed) { assert.ok(task.canonicalState.intent.turnResolution?.inputs.flatMap(i => i.kind === "result" ? [i.result] : [])?.[0]); throw new AppError('PLANNING_ERROR', 'search wire checked', 422, { initialPlanningTechnicalFailure: true }); }
        return singleStepTestPlanner().plan(task);
      } }), assessorFactory: approvingTestAssessor,
    });
    const prior = await service.execute('owner', '归档快照'); seed = false;
    await assert.rejects(() => service.executeConversation('owner', '根据历史快照总结华东 INV_38', { conversationId: prior.conversationId }), /search wire checked/);
    assert.equal(bodies.length, 2);
    for (const body of bodies) {
      const tool = body.tools.find((t: any) => (t.name ?? t.function?.name) === 'search_history');
      const schema = tool.parameters ?? tool.function.parameters;
      assert.deepEqual(schema.required, ['query']); assert.equal(schema.properties.limit.maximum, 8);
      assert.equal(body.promptLayout, undefined); assert.equal(body.promptSections, undefined);
    }
    const prefix = (body: any) => protocol === 'chat' ? body.messages[0].content : body.instructions;
    const a = prefix(bodies[0]), b = prefix(bodies[1]); let common = 0;
    while (common < a.length && a[common] === b[common]) common++;
    assert.match(a, /Test resolver for conversation/);
    if (promptLayout === "history-prefix-v1") assert.equal(a, b, "static instructions must be identical across discovery");
    else assert.ok(common > a.indexOf("Test resolver for conversation") + "Test resolver for conversation".length);
    const messages = protocol === 'chat' ? bodies[1].messages : bodies[1].input;
    const outputs = messages.filter((m: any) => protocol === 'chat' ? m.role === 'tool' : m.type === 'function_call_output');
    assert.equal(outputs.length, 1);
    const result = JSON.parse(outputs[0].content ?? outputs[0].output);
    assert.equal(result.schema, 'agentloop.historySearch/v1'); assert.ok(result.matches.length <= 8);
    assert.match(result.matches[0].snippet.content, /amount=0 flag=false empty=null/);
    assert.equal(result.matches[0].snippet.evidence, false); assert.ok(result.matches[0].suggestedRead);
    const calls = protocol === 'chat' ? messages.flatMap((m: any) => m.tool_calls ?? []).map((c: any) => c.id)
      : messages.filter((m: any) => m.type === 'function_call').map((c: any) => c.call_id);
    assert.ok(calls.includes(protocol === 'chat' ? outputs[0].tool_call_id : outputs[0].call_id));
    if (promptLayout === 'history-prefix-v1') assert.ok(['system', 'developer'].includes(messages.at(-1).role));
  } finally { database.close(); await rm(root, { recursive: true, force: true }); }
});
