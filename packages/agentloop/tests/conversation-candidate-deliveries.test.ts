import { conversationDecisionArguments } from "./runtime-test-helpers.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { conversationDecisionToolName } from "./runtime-test-helpers.ts";
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppDatabase } from '../src/storage/database.ts';
import { SkillService } from '../src/skills/skill-service.ts';
import { RunService } from '../src/runtime/run-service.ts';
import { CanonicalRunStateRepository } from '../src/runtime/canonical-run-state-repository.ts';
import { TEST_MODEL_LIMITS, approvingTestAssessor } from './runtime-test-helpers.ts';

const goal = 'Use computer_write_file and register_artifacts to retain a process file, then return structured JSON in this conversation, preserving zero, false and null.';
const result = { zero: 0, flag: false, empty: null };
const call = (name: string, args: unknown) => ({ content: '', finishReason: 'tool_calls' as const,
  toolCalls: [{ id: name, name, arguments: args }] });

// Same boundary as 69f28446: a conversation leaf with authorized Tools has
// successfully registered a process file, but has no admitted file targets.
for (const repair of [false, true]) test(`conversation result reaches assessment after a process file registration (repair=${repair})`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'conversation-candidate-'));
  const database = new AppDatabase(join(root, 'runtime.sqlite'));
  let turns = 0, assessments = 0;
  try {
    const runs = new RunService({ decisions: testDecisions, database, workspaceRoot: root, skills: new SkillService(database),
      stepCandidateControl: true, assessmentMode: 'advisory', maxSteps: 6,
      assessorFactory: () => ({ assess: async input => {
        assessments++;
        assert.deepEqual(JSON.parse(input.evidence.candidateOutput), result);
        assert.deepEqual(input.evidence.deliveryCandidate!.deliveryClaims.map(c => c.targetId), ['answer']);
        assert.equal(input.canonicalState.targets.answer.surface, 'conversation');
        assert.equal(input.canonicalState.targets.answer.artifactBinding, undefined);
        return approvingTestAssessor().assess(input);
      } }),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (request.runId.startsWith('conversation-turn:')) return call(conversationDecisionToolName(request), conversationDecisionArguments(request, {
          mode: 'execute', relation: 'new_goal', inputs: [], effectiveGoal: goal, evidenceStrategy: 'none',
          userConstraints: [], memoryAction: 'none', memoryIntents: [], requiredCapabilityReferences: ['computer_write_file', 'register_artifacts'].map(reference => ({
            kind: 'tool', reference, instructionQuote: 'Use computer_write_file and register_artifacts' })),
          taskIntent: { fileRequests: [], operation: 'answer' },
        }));
        if (++turns === 1) return call('computer_write_file', { path: 'result.json', content: JSON.stringify(result) });
        if (turns === 2) return call('register_artifacts', { files: [{ path: 'result.json' }] });
        const control = request.tools.find(t => t.name === 'submit_step_candidate')!;
        assert.ok(control);
        assert.equal(Object.hasOwn((control.inputSchema as any).properties, 'deliveries'), false);
        assert.match((control.inputSchema as any).properties.output.description, /Complete requested conversation result/);
        if (repair && turns === 3) {
          const receipt = request.messages.findLast(m => m.role === 'tool' && m.name === 'register_artifacts')!;
          const ref = JSON.parse(receipt.content).artifacts[0].artifactRef;
          return call('submit_step_candidate', { output: 'See result.json', deliveries: [{ targetId: 'answer', artifactRefs: [ref] }] });
        }
        assert.equal(turns, repair ? 4 : 3, 'correct only the candidate; never write/register again');
        if (repair) assert.match(request.runtimeContext!.content, /Omit \/deliveries and put the complete requested result in \/output/);
        return call('submit_step_candidate', { output: JSON.stringify(result) });
      } }),
    });
    const run = await runs.executeConversation('owner', goal, { allowDangerousTools: true });
    const events = await runs.events('owner', run.id);
    assert.equal(run.status, 'completed', JSON.stringify(events.filter(e => /failed|rejected/.test(e.type))));
    assert.equal(assessments, 1);
    assert.deepEqual(JSON.parse(run.output!), result);
    assert.equal(events.filter(e => e.type === 'candidate.control_rejected').length, repair ? 1 : 0);
    assert.equal(events.filter(e => e.type === 'tool.completed' && e.data.toolName === 'computer_write_file').length, 1);
    assert.equal(events.filter(e => e.type === 'tool.completed' && e.data.toolName === 'register_artifacts').length, 1);
    const state = await new CanonicalRunStateRepository(database).get(run.id);
    assert.equal(state.targets.answer.status, 'accepted');
    assert.equal(state.targets.answer.artifactBinding, undefined);
    assert.equal(Object.keys(state.targets).length, 1, 'registration never invents a canonical target');
    assert.equal((await runs.processArtifacts('owner', run.id)).length, 1, 'process file survives candidate correction');
    await runs.closeRunEvents();
  } finally { await database.close(); await rm(root, { recursive: true, force: true }); }
});

for (const responses of [false, true]) for (const promptLayout of ['stable-prefix-v1', 'history-prefix-v1'] as const)
  test(`conversation-only candidate schema and repair reach actual wire (${responses ? 'Responses' : 'Chat'}, ${promptLayout})`, async t => {
    const { OpenAICompatibleModel, ResponsesModel } = await import('../src/runtime/models.ts');
    const { runAgentLoop } = await import('../src/runtime/agent-loop.ts');
    const { ToolRegistry } = await import('../src/tools/tool-registry.ts');
    const { createCapabilityGrant } = await import('../src/runtime/capability-grant.ts');
    const sent: any[] = [];
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      sent.push(JSON.parse(String(init!.body)));
      const args = JSON.stringify({ output: JSON.stringify(result), ...(sent.length === 1 ? { deliveries: [{ targetId: 'answer', artifactRefs: ['ar_process'] }] } : {}) });
      return new Response(JSON.stringify(responses
        ? { id: `resp_${sent.length}`, status: 'completed', output: [{ type: 'function_call', id: `fc_${sent.length}`, call_id: `call_${sent.length}`, name: 'submit_step_candidate', arguments: args, status: 'completed' }] }
        : { id: `chat_${sent.length}`, choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: `call_${sent.length}`, type: 'function', function: { name: 'submit_step_candidate', arguments: args } }] } }] }),
        { headers: { 'content-type': 'application/json' } });
    });
    const Model = responses ? ResponsesModel : OpenAICompatibleModel;
    const model = new Model({ baseUrl: 'https://conversation-wire.example.test/v1', apiKey: 'fixture', model: 'custom-model', contextWindowTokens: 128000, maxOutputTokens: 4096, maxAttempts: 1 });
    const events: any[] = [];
    const completion = await runAgentLoop({ runId: 'run', model, promptLayout, input: goal, systemPrompt: 'FIXED RULES',
      maxSteps: 3, stepCandidateControl: true, candidateDeliveryProtocol: 'artifact-ref-v1',
      tools: new ToolRegistry([]), grant: createCapabilityGrant({ actorUserId: 'owner', runId: 'run', depth: 0, allowedToolNames: [], allowedSkillIds: [] }),
      deliveryTargets: [{ targetId: 'answer', surface: 'conversation' }],
      workProductContext: { workspaceId: 'workspace', goalId: 'goal', goal, deliveryTargets: [], storeSnapshot: async () => { throw Error('unused'); } },
      emit: e => { events.push(e); }, evaluateCandidate: async c => {
        assert.deepEqual(JSON.parse(c.output), result);
        return { approved: true, feedback: '' };
      } });
    assert.deepEqual(JSON.parse(completion.output), result);
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[0].tools, sent[1].tools);
    const control = sent[0].tools.find((tool: any) => (tool.name ?? tool.function?.name) === 'submit_step_candidate');
    assert.equal(Object.hasOwn((control.parameters ?? control.function.parameters).properties, 'deliveries'), false);
    assert.equal(events.filter(e => e.type === 'candidate.control_rejected').length, 1);
    const prefix = (body: any) => {
      const content = body.instructions ?? body.messages[0].content;
      return content.slice(0, content.indexOf('FIXED RULES') + 'FIXED RULES'.length);
    };
    assert.equal(prefix(sent[0]), prefix(sent[1]), 'dynamic repair follows the fixed instruction prefix');
    const dynamic = responses ? sent[1].input : sent[1].messages;
    const authority = dynamic.filter((item: any) => item.role === 'system' || item.role === 'developer');
    assert.match(JSON.stringify([sent[1].instructions, ...authority]), /Omit \/deliveries/);
    if (promptLayout === 'history-prefix-v1') assert.ok(['system', 'developer'].includes(dynamic.at(-1).role));
  });
