import { testPlanner } from "./fixtures/in-memory-decisions.ts";
import { registeredTestTools } from "./registered-runtime-tools.ts";
import assert from 'node:assert/strict';
import test from 'node:test';
import { GraphDecisionRuntime } from '../src/planning/planner.ts';
import { OpenAICompatibleModel, ResponsesModel } from '../src/runtime/models.ts';
import { createCanonicalRunState } from '../src/runtime/canonical-run-state.ts';
import { understandTask } from '../src/runtime/task-intent.ts';
import { withPromptLayout } from '../src/runtime/prompt-configuration.ts';
import { assertModelPromptSections } from '../src/runtime/prompt-sections.ts';

for (const Model of [OpenAICompatibleModel, ResponsesModel]) for (const layout of ['stable-prefix-v1', 'history-prefix-v1'] as const)
test(`${Model.name}/${layout}: on-demand v2 planning keeps current facts outside its static prefix`, async t => {
  const bodies: any[] = [];
  let currentGoal = '';
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    const args = JSON.stringify({ schema: 'agentloop.planDraft/v2', leaves: [{ key: 'answer', objective: currentGoal,
      targetIds: ['answer'], execution: { kind: 'conversation' } }] });
    return Response.json(Model === ResponsesModel
      ? { status: 'completed', output: [{ type: 'function_call', id: 'plan', call_id: 'plan', name: 'submit_outcome_plan', arguments: args }] }
      : { choices: [{ finish_reason: 'tool_calls', message: { content: '', tool_calls: [{ id: 'plan', type: 'function',
          function: { name: 'submit_outcome_plan', arguments: args } }] } }] });
  });
  const underlying = new Model({ baseUrl: 'https://planner-prefix.example.test/v1', apiKey: 'fixture', model: 'fixture',
    contextWindowTokens: 128000, maxOutputTokens: 8192, maxAttempts: 1 });
  const complete = underlying.complete.bind(underlying);
  t.mock.method(underlying, 'complete', async (invocation, signal) => {
    assertModelPromptSections(invocation);
    assert.match(invocation.systemPrompt!, /Test planner for work_graph/);
    assert.doesNotMatch(invocation.systemPrompt!, /Plan-first/);
    return complete(invocation, signal);
  });
  const planner = new GraphDecisionRuntime(testPlanner, withPromptLayout(underlying, layout));
  for (const revision of [1, 2]) {
    currentGoal = `Reply with exactly CURRENT_VALUE_${revision}.`;
    const taskIntent = { schema: 'agentloop.conversationTaskIntent/v1', operation: 'answer', requiresExecution: true,
      deliverables: [{ targetId: 'answer', purpose: currentGoal, surface: 'conversation', kind: 'none', action: 'none', expectedArtifactCount: 1 }] } as const;
    const state = createCanonicalRunState({ runId: 'dynamic-planner-run', userInput: 'Apply the latest correction.',
      turnResolution: { schema: 'agentloop.conversationTurnResolution/v3', mode: 'execute', relation: 'refine_prior',
         effectiveGoal: currentGoal, taskIntent, userConstraints: [], memoryIntents: [], memoryAction: 'none',
        evidenceDemand: 'none', inputs: [], evidenceStrategy: 'none', source: 'model' },
      understanding: understandTask({ objective: currentGoal, evidenceDemand: 'none', resolvedTaskIntent: taskIntent }) });
    const proposal = await planner.plan({ runId: state.runId, canonicalState: { ...state, revision }, availableSkills: [], availableToolNames: [], availableTools: registeredTestTools([]) });
    assert.equal(proposal.goal, currentGoal);
  }
  assert.equal(bodies.length, 2);
  const head = (body: any) => Model === ResponsesModel ? body.instructions : body.messages[0].content;
  const fixed = (body: any) => head(body).split('<runtime_context')[0];
  assert.equal(fixed(bodies[0]), fixed(bodies[1]));
  assert.doesNotMatch(fixed(bodies[1]), /CURRENT_VALUE_|dynamic-planner-run/);
  assert.deepEqual(bodies[0].tools, bodies[1].tools, 'same authorized planning schema keeps its wire catalog');
  assert.match(JSON.stringify(bodies[1]), /CURRENT_VALUE_2/);
  for (const body of bodies) {
    const messages = Model === ResponsesModel ? body.input : body.messages;
    assert.match(JSON.stringify(messages.filter((item: any) => item.role === 'user')), /Apply the latest correction/);
    assert.equal(JSON.stringify(body).split('Apply the latest correction.').length - 1, 1);
  }
  assert.match(JSON.stringify(bodies[1].tools), /Local business purpose/);
  assert.doesNotMatch(JSON.stringify(bodies[1]), /CURRENT_VALUE_1/);
  assert.equal(bodies[1].promptLayout, undefined);
  assert.doesNotMatch(JSON.stringify(bodies[1].tools), /planDraft\/v1|submit_plan_revision_assessment/);
  if (layout === 'history-prefix-v1') for (const body of bodies) {
    const tail = (Model === ResponsesModel ? body.input : body.messages).at(-1);
    assert.ok(['system', 'developer'].includes(tail.role));
    assert.match(JSON.stringify(tail), /CURRENT_VALUE_/);
  }
});
