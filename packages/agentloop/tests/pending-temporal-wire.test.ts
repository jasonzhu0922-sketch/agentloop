import assert from 'node:assert/strict';
import test from 'node:test';
import { OpenAICompatibleModel, ResponsesModel } from '../src/runtime/models.ts';
import { createRuntimeClock, resolveTemporalScope, withRuntimeClock } from '../src/runtime/runtime-clock.ts';
import { renderPromptBlocks } from '../src/runtime/prompt-sections.ts';

for (const Model of [OpenAICompatibleModel, ResponsesModel]) for (const layout of ['stable-prefix-v1', 'history-prefix-v1'] as const)
  test(`${Model.name} ${layout}: pending and adoption stay dynamic on the actual HTTP wire`, async t => {
    const sent: any[] = [];
    t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify(Model === ResponsesModel ? { status: 'completed', output_text: 'observed' }
        : { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'observed' } }] }), { headers: { 'content-type': 'application/json' } });
    });
    const model = new Model({ baseUrl: 'https://temporal.example.test/v1', apiKey: 'test-key', model: 'test-model', contextWindowTokens: 128000, maxOutputTokens: 4096, maxAttempts: 1, promptLayout: layout });
    const representation = renderPromptBlocks([{ key: 'static', stability: 'stable', content: 'STATIC_TIME_RULES' }]);
    const invocation = { runId: 'wire-time', phase: 'execution' as const, promptLayout: layout,
      systemPrompt: representation.content, systemPromptSections: representation.promptSections,
      runtimeContext: { id: "temporal-wire-context", phase: "execution" as const, ...renderPromptBlocks([{ key: "runtime.base", content: "CURRENT_AUTHORITY" }]) },
      messages: [{ role: 'user' as const, content: 'Use the reporting cycle.' }], tools: [] };
    const clock = createRuntimeClock(Date.parse('2026-12-14T00:00:00Z'), 'UTC');
    const scope = resolveTemporalScope({ expression: 'reporting cycle', basis: 'user_explicit', startInclusive: '2026-11-01T00:00:00Z', endExclusive: '2026-12-01T00:00:00Z' }, clock, ['Use the reporting cycle.']);
    await model.complete(withRuntimeClock(invocation, clock, undefined, undefined, [{ expression: 'reporting cycle' }]));
    await model.complete(withRuntimeClock(invocation, clock, scope));
    for (const wire of sent) {
      assert.equal(Object.hasOwn(wire, 'pendingTemporalRequirements'), false);
      assert.equal(Object.hasOwn(wire, 'temporalContext'), false);
      assert.equal(Object.hasOwn(wire, 'promptLayout'), false);
    }
    const text = (v: any) => typeof v?.content === 'string' ? v.content : (v?.content ?? []).map((p: any) => p.text ?? '').join('');
    const staticPrefix = (wire: any) => Model === ResponsesModel ? wire.instructions : text(wire.messages[0]);
    if (layout === 'history-prefix-v1') {
      assert.equal(staticPrefix(sent[0]), staticPrefix(sent[1]));
      for (let i = 0; i < sent.length; i++) {
        const tail = (Model === ResponsesModel ? sent[i].input : sent[i].messages).at(-1);
        assert.ok(['system', 'developer'].includes(tail.role));
        assert.match(text(tail), i === 0 ? /pending_temporal_requirements/ : /resolved_temporal_scope/);
      }
    } else {
      for (const wire of sent) assert.ok(staticPrefix(wire).startsWith('STATIC_TIME_RULES'));
    }
    assert.match(JSON.stringify(sent[0]), /pending_temporal_requirements/);
    assert.doesNotMatch(JSON.stringify(sent[1]), /pending_temporal_requirements/);
    assert.match(JSON.stringify(sent[1]), /2026-11-01T00:00:00.000Z/);
  });
