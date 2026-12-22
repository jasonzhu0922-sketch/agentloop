import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunService } from '../src/runtime/run-service.ts';
import { AppDatabase } from '../src/storage/database.ts';
import { SkillService } from '../src/skills/skill-service.ts';
import { approvingTestAssessor, singleStepTestPlanner, TEST_MODEL_LIMITS } from './runtime-test-helpers.ts';
const call = (name: string, args: any, id = name) => ({ content: '', finishReason: 'tool_calls', reasoningContent: 'reasoning-test', toolCalls: [{ id, name, arguments: args }] });
const intent = (goal: string) => ({ mode: 'execute', relation: 'new_goal', inputs: [], effectiveGoal: goal,
  evidenceStrategy: 'none', userConstraints: [], memoryAction: 'none', memoryIntents: [], requiredCapabilityReferences: [],
  taskIntent: { fileRequests: [], operation: 'analysis' } });
for (const sourceKind of ['result', 'file'] as const) for (const promptLayout of ['legacy', 'stable-prefix-v1', 'history-prefix-v1'] as const)
test(`indexed ${sourceKind} search reaches actual downstream consumption (${promptLayout})`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'search-consumption-')), database = new AppDatabase(':memory:');
  let phase = 'seed', seedContent = '', now = Date.now() - 5000, turns = 0, consumed = false, resultId: string | undefined, file: any;
  const goal = '总结华东 INV_38 的原始统计值，保留零值。';
  try {
    const service = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database), workspaceRoot: root, promptLayout, clock: () => now++, modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (phase === 'seed') return { content: seedContent, finishReason: 'stop', toolCalls: [] };
        if (request.runId.startsWith('conversation-turn:')) {
          turns++;
          assert.ok(request.tools.some(t => t.name === 'search_history'));
          const searched = request.messages.findLast(m => m.role === 'tool' && m.name === 'search_history');
          if (!searched) return call('search_history', { query: '华东 INV_38', sourceKind });
          const data = JSON.parse(searched.content);
          assert.equal(data.matches.length, sourceKind === 'file' ? 1 : 2, 'published Run and Step retain distinct identities');
          const selected = data.matches[0];
          assert.match(selected.snippet.content, /amount=0 flag=false empty=null/);
          assert.equal(selected.snippet.evidence, false);
          const exact = request.messages.findLast(m => m.role === 'tool' && m.name === 'read_conversation_history');
          if (!exact) return call(selected.suggestedRead.name, selected.suggestedRead.arguments);
          assert.match(JSON.parse(exact.content).content, /amount=0 flag=false empty=null/);
          if (sourceKind === 'file') {
            const context = JSON.parse(request.runtimeContext!.content.split('\n')[1]);
            const selectedFile = context.inputCandidates.find(item => item.kind === 'workspace_file');
            assert.equal(selectedFile.path, 'old-source.json');
            return call('resolve_conversation_turn', { ...intent(goal), inputs: [{ id: selectedFile.id }] });
          }
          return call('resolve_conversation_turn', { ...intent(goal), relation: 'refine_prior', inputs: [{ id: selected.resultCandidateId }] });
        }
        const reader = sourceKind === 'result' ? 'read_result' : 'computer_read_file';
        const read = request.messages.findLast(m => m.role === 'tool' && m.name === reader);
        if (!read) return call(reader, sourceKind === 'result' ? { resultId } : { path: file.path, expectedSha256: file.sha256 });
        assert.match(read.content, /amount=0 flag=false empty=null/); consumed = true;
        return { content: '华东 INV_38：amount=0，flag=false，empty=null。', finishReason: 'stop', toolCalls: [] };
      } }), compiledPlan: () => ({ plan: async task => {
        if (phase === 'followup') {
          if (sourceKind === 'result') { resultId = task.canonicalState.intent.turnResolution?.inputs.flatMap(i => i.kind === "result" ? [i.result] : [])?.[0]?.resultId; assert.ok(resultId); }
          else {
            file = task.conversationWorkingSet?.workspaceSourceCandidates?.[0]; assert.equal(file?.path, 'old-source.json'); assert.ok(file.sha256);
            assert.equal(task.canonicalState.intent.turnResolution?.inputs.flatMap(i => i.kind === "result" ? [i.result] : [])?.[0], undefined, 'a current file is never promoted to a published Result');
          }
        }
        return singleStepTestPlanner().plan(task);
      } }), assessorFactory: approvingTestAssessor,
    });
    await service.ensureConversation('owner', 'history', 'Archive');
    seedContent = 'same summary '.repeat(120) + ' 华东 INV_38 amount=0 flag=false empty=null';
    const old = await service.execute('owner', '归档快照', { conversationId: 'history' });
    for (let i = 0; i < 9; i++) { seedContent = `other snapshot ${i}`; await service.execute('owner', `unrelated ${i}`, { conversationId: 'history' }); }
    if (sourceKind === 'file') await writeFile(join(root, 'conversations/history/old-source.json'), 'padding '.repeat(1100) + ' 华东 INV_38 amount=0 flag=false empty=null');
    phase = 'followup';
    const run = await service.executeConversation('owner', goal, { conversationId: 'history' });
    assert.equal(run.status, 'completed', JSON.stringify(run)); assert.equal(consumed, true); assert.equal(turns, 3);
    assert.match(run.output!, /amount=0/);
    assert.equal(await service.currentHumanLoop('owner', run.id), undefined);
    const events = await service.events('owner', run.id);
    const reads = events.filter(e => e.type === 'conversation.history.read');
    assert.deepEqual(reads.map(e => e.data.view), ['search', sourceKind === 'file' ? 'file' : 'result']);
    assert.doesNotMatch(JSON.stringify(reads), /INV_38|amount=0|reasoning-test/);
    if (sourceKind === 'result') {
      const plan = await service.plan('owner', run.id); assert.equal(plan.plan.resultBindings?.[0]?.result.resultId, resultId);
      assert.equal((await service.get('owner', old.id)).status, 'completed');
    }
  } finally { database.close(); await rm(root, { recursive: true, force: true }); }
});
