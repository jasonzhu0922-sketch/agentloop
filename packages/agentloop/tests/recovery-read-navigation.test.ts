import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { RecoveryContext, completeRecoveryContext } from '../src/runtime/recovery-context.ts';

const body = JSON.stringify({ schema: 'example.result/v1', rows: [{ id: 0, description: '原始证据😀'.repeat(1200), value: null, flag: false }] });
const data = { userAuthority: { exact: 'authorized task', privateExample: 'not an offered payload' },
  events: [{ seq: 1, type: 'tool.completed', data: { toolCallId: 'acquisition', result: body,
    resultRef: { resultId: 'rr_acquisition' } } }],
  decisionWorkingSet: { currentEvidence: [{ toolCallId: 'acquisition', resultRef: { resultId: 'rr_acquisition' },
    result: JSON.stringify({ values: [{ text: 'an already inline observation' }] }) }] } };
const bad = { id: 'wrong', name: 'read_recovery_evidence', arguments: {
  pointer: '#/decisionWorkingSet/currentEvidence/0/result/values/0/text', offset: 0, maxCharacters: 4096 } };

test('a local evidence pointer gets an exact offered continuation without changing authorization', () => {
  const context = new RecoveryContext('navigation', 'planning', data); context.repair();
  const snapshot = JSON.parse(context.snapshot().content);
  const offered = snapshot.events[0].data.result;
  let diagnostic: any;
  assert.throws(() => context.read(bad), (error: any) => {
    assert.equal(error.code, 'FORBIDDEN'); diagnostic = error.details.recoveryReadDiagnostic; return true;
  });
  assert.equal(diagnostic.suggestedRead.arguments.pointer, offered.pointer);
  const window = JSON.parse(context.read({ id: 'correct', ...diagnostic.suggestedRead }));
  assert.equal(window.content, body.slice(0, 2048));
  assert.equal(window.sha256, createHash('sha256').update(body).digest('hex'));
  assert.equal(window.complete, false);
  for (const pointer of ['#/userAuthority/privateExample', '#/events/99/data/result', '#/decisionWorkingSet/currentEvidence/99/result']) {
    assert.throws(() => context.read({ ...bad, arguments: { ...bad.arguments, pointer } }), (error: any) => {
      assert.equal(error.code, 'FORBIDDEN');
      const detail = error.details.recoveryReadDiagnostic;
      assert.equal(detail.suggestedRead, undefined);
      assert.ok(detail.offeredReads.length <= 4);
      assert.ok(detail.offeredReads.every((call: any) => call.arguments.pointer === offered.pointer));
      assert.doesNotMatch(JSON.stringify(detail), /not an offered payload/); return true;
    });
  }
  assert.deepEqual(context.data, data);
});

test('mismatched Result identities do not receive a guessed source redirect', () => {
  const other = structuredClone(data); other.decisionWorkingSet.currentEvidence[0].resultRef.resultId = 'rr_other';
  const context = new RecoveryContext('different', 'planning', other); context.repair(); context.snapshot();
  assert.throws(() => context.read(bad), (error: any) => {
    assert.equal(error.details.recoveryReadDiagnostic.suggestedRead, undefined); return true;
  });
});

test('recovery tool error reaches the next model request and its continuation restores the original evidence', async () => {
  const context = new RecoveryContext('pipeline', 'planning', data); context.repair();
  let turn = 0, recovered = '', pending: any;
  const events: any[] = [];
  const answer = { content: '', finishReason: 'tool_calls' as const,
    toolCalls: [{ id: 'decide', name: 'submit_recovery_decision', arguments: { decision: 'resume' } }] };
  const result = await completeRecoveryContext({ context, actionId: 'review', purpose: 'recovery_planning',
    invocation: { runId: 'pipeline', phase: 'planning', systemPrompt: 'Use existing evidence.', messages: [],
      tools: [{ name: 'submit_recovery_decision', description: 'decide', inputSchema: { type: 'object' } }] },
    emit: e => { events.push(e); }, model: { limits: { contextWindowTokens: 128000, maxOutputTokens: 4096 },
      complete: async request => {
        turn++;
        if (turn === 1) pending = bad;
        else {
          const message = request.messages.at(-1)!; const receipt = JSON.parse(message.content);
          if (turn === 2) {
            assert.equal(message.isError, true);
            assert.equal(receipt.code, 'FORBIDDEN');
            assert.equal(receipt.recoveryReadDiagnostic.schema, 'agentloop.recoveryReadDiagnostic/v1');
            pending = receipt.recoveryReadDiagnostic.suggestedRead;
          } else {
            assert.equal(message.isError, false);
            assert.equal(receipt.offset, recovered.length);
            recovered += receipt.content; pending = receipt.nextRead;
            if (!pending) { assert.equal(recovered, body); return answer; }
          }
        }
        return { content: '', finishReason: 'tool_calls', toolCalls: [{ ...pending, id: 'read-' + turn }] };
      } } });
  assert.equal(result.toolCalls[0].name, 'submit_recovery_decision');
  assert.deepEqual(JSON.parse(recovered), JSON.parse(body));
  assert.equal(events.filter(e => e.type === 'recovery.evidence_read' && e.data.isError).length, 1);
  assert.ok(events.some(e => e.type === 'recovery.evidence_read' && e.data.delivered));
});
