import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const { createTurn, updateTurn, hasTerminalEvent, visibleToolCalls } = await import(new URL('../web/turn-projection.js', import.meta.url).href);
const { readRunUpdate } = await import(new URL('../web/run-polling.js', import.meta.url).href);
const { isNearBottom, nextScrollTop } = await import(new URL('../web/reference/ui/scroll-follow.js', import.meta.url).href);
const { shouldSubmitComposerOnKeydown, composerInputHeight } = await import(new URL('../web/reference/ui/composer-input.js', import.meta.url).href);
// Resolve the virtual /markdown.js asset to the exact same shared renderer as
// the HTTP host. These tests exercise production templates, not a test replica.
const bundle = await build({ entryPoints: [fileURLToPath(new URL('../web/conversation.js', import.meta.url))], bundle: true, write: false, format: 'esm', platform: 'node', plugins: [{ name: 'desktop-markdown-asset', setup(builder) {
  builder.onResolve({ filter: /^\.\/markdown\.js$/ }, () => ({ path: fileURLToPath(new URL('../../../packages/agentloop-artifact-preview/src/index.ts', import.meta.url)) }));
} }] });
const { renderUser, renderAssistant } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles![0]!.contents).toString('base64')}`);
const run = (status = 'running', output?: string) => ({ id: 'run-a', input: '提问', modelKey: 'local:test', status, output, createdAt: 1000, ...(status !== 'running' ? { finishedAt: 2300 } : {}) });
const event = (seq: number, type: string, data = {}) => ({ seq, type, data, createdAt: 1000 + seq });

test('decision input shadow events preserve the active HIL card without adding assistant prose', () => {
  const turn = createTurn(run());
  updateTurn(turn, run(), [event(1, 'run.waiting_user', { request: { id: 'request', status: 'open' } })]);
  const before = { text: turn.text, partialText: turn.partialText, progress: turn.progress };
  updateTurn(turn, run(), [
    event(2, 'context.decision_inputs.observed', { schema: 'agentloop.decisionInputObservation/v1', mode: 'shadow',
      boundary: 'prepared', counts: { openRequests: 1, readyMetadata: 1 } }),
    event(3, 'context.decision_inputs.unavailable', { mode: 'shadow', boundary: 'prepared' }),
  ]);
  assert.equal(turn.humanLoop.id, 'request');
  assert.deepEqual({ text: turn.text, partialText: turn.partialText, progress: turn.progress }, before);
  assert.match(renderAssistant(turn), /等待你的输入/);
  assert.doesNotMatch(renderAssistant(turn), /agentloop.decisionInputObservation|readyMetadata|openRequests/);
  assert.equal(turn.lastSeq, 3);
});

test('cumulative public streaming replaces rather than duplicates text; replay is per Run and idempotent', () => {
  const turn = createTurn(run());
  updateTurn(turn, run(), [event(2, 'assistant.streaming', { content: '你好' }), event(1, 'assistant.streaming', { content: '你' })]);
  assert.equal(turn.text, '你好'); assert.equal(turn.lastSeq, 2);
  const revision = turn.revision; updateTurn(turn, run()); assert.equal(turn.revision, revision);
  updateTurn(turn, run(), [event(2, 'assistant.streaming', { content: 'duplicate' }), event(3, 'assistant.streaming', { content: 'internal-secret', responseVisibility: 'internal' })]);
  assert.equal(turn.text, '你好'); assert.equal(turn.events.length, 3);
  const other = createTurn({ ...run(), id: 'run-b' }); updateTurn(other, other.run, [event(1, 'assistant.streaming', { content: '另一轮' })]);
  assert.equal(other.text, '另一轮'); assert.equal(turn.lastSeq, 3);
});

test('process preserves ordered cumulative messages and tools, then collapses behind the durable final answer', () => {
  const turn = createTurn(run());
  const events = [event(1, 'assistant.streaming', { content: '开始' }), event(2, 'assistant.streaming', { content: '开始检查' }), event(3, 'assistant.committed', { content: '开始检查' }), event(4, 'tool.dispatched', { toolCallId: 'read', toolName: 'read_file' }), event(5, 'tool.completed', { toolCallId: 'read' }), event(6, 'assistant.streaming', { content: '发现问题' }), event(7, 'assistant.committed', { content: '发现问题' }), event(8, 'assistant.committed', { content: '内部内容', responseVisibility: 'internal' })];
  updateTurn(turn, run(), events);
  const live = renderAssistant(turn);
  assert.match(live, /data-toggle="process" aria-expanded="true"/);
  assert.ok(live.indexOf('开始检查') < live.indexOf('read_file') && live.indexOf('read_file') < live.indexOf('发现问题'));
  assert.equal((live.match(/开始检查/g) || []).length, 1);
  assert.doesNotMatch(live, /内部内容/);
  updateTurn(turn, run('completed', '**最终结果**'), [event(9, 'run.completed', { output: '**最终结果**' })]);
  const final = renderAssistant(turn);
  assert.match(final, /data-toggle="process" aria-expanded="false"/);
  assert.match(final, /class="execution-process" id="process-run-a" hidden/);
  assert.match(final, /<strong>最终结果<\/strong>/);
  assert.match(renderAssistant(turn, { process: true }), /class="execution-process" id="process-run-a">/);
  const replay = createTurn(run('completed', '**最终结果**'));
  updateTurn(replay, replay.run, [...events, event(9, 'run.completed', { output: '**最终结果**' })]);
  assert.equal(renderAssistant(replay), final);
});

test('readable progress stays ordered while each tool updates in place and technical events update the footer', () => {
  const turn = createTurn(run());
  updateTurn(turn, run(), [event(1, 'assistant.streaming', { content: '先检查' }), event(2, 'tool.dispatched', { toolCallId: 'a', toolName: 'read_file' }), event(3, 'assistant.streaming', { content: '先检查再分析' }), event(4, 'model.request.started', { purpose: 'conversation_turn_resolver' }), event(5, 'tool.completed', { toolCallId: 'a' }), event(6, 'assistant.committed', { content: '先检查再分析' }), event(7, 'runtime.capability_snapshot.created')]);
  const html = renderAssistant(turn);
  const positions = ['先检查', 'data-tool-call="a"', '再分析', '正在理解本轮需求'].map(text => html.indexOf(text));
  assert.ok(positions.every(position => position >= 0));
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
  assert.equal((html.match(/先检查/g) || []).length, 1);
  assert.equal((html.match(/再分析/g) || []).length, 1);
  assert.equal((html.match(/data-tool-call="a"/g) || []).length, 1);
  assert.match(html, /process-tool-status[^>]*title="已完成"/);
  assert.doesNotMatch(html, /process-tool-status[^>]*title="执行中"/);
  assert.doesNotMatch(html.split('<div class="message-footer event-feedback">')[0], /capability_snapshot/);
  assert.match(html, /data-event-seq="7"[^>]*>[\s\S]*#7[\s\S]*runtime capability_snapshot created/);
});

test('process prose trims boundary blank lines without changing paragraphs or persisted events', () => {
  for (const type of ['assistant.streaming', 'assistant.committed']) {
    const turn = createTurn(run());
    const content = '\n\n先检查资料\n\n保留正文分段\r\n\r\n';
    updateTurn(turn, run(), [event(1, type, { content }), event(2, 'tool.dispatched', { toolCallId: 'a', toolName: 'read_file' })]);
    assert.match(renderAssistant(turn), /<div class="process-text md"><p>先检查资料<\/p>\s*<p>保留正文分段<\/p>\s*<\/div><details class="process-tool-group"/);
    assert.equal(turn.events[0].data.content, content);
  }
});

test('consecutive progress events share one line and stay separated by visible content', () => {
  const turn = createTurn(run());
  const events = [event(1, 'model.request.started', { purpose: 'conversation_turn_resolver' }), event(2, 'runtime.capability_snapshot.created'), event(3, 'planning.started'), event(4, 'plan.admitted'), event(5, 'plan.step.started'), event(6, 'assistant.committed', { content: '开始检查' }), event(7, 'model.request.started'), event(8, 'model.request.started', { phase: 'assessment' }), event(9, 'tool.dispatched', { toolCallId: 'a', toolName: 'read_file' }), event(10, 'model.request.started')];
  updateTurn(turn, run(), events);
  const html = renderAssistant(turn);
  const progress = [...html.matchAll(/<div class="process-progress">([^<]*)<\/div>/g)].map(match => match[1]);
  assert.deepEqual(progress, ['执行计划已确认，准备开始处理', '正在核验当前结果']);
  assert.doesNotMatch(html, /正在执行当前步骤/);
  assert.ok(html.indexOf(progress[0]!) < html.indexOf('开始检查'));
  assert.ok(html.indexOf('开始检查') < html.indexOf(progress[1]!) && html.indexOf(progress[1]!) < html.indexOf('read_file'));
  assert.equal(turn.events.length, events.length);
});

test('adjacent tool events form collapsed, expandable groups without crossing visible text', () => {
  const turn = createTurn(run());
  updateTurn(turn, run(), [event(1, 'tool.dispatched', { toolCallId: 'a', toolName: 'search' }), event(2, 'tool.dispatched', { toolCallId: 'b', toolName: 'read' }), event(3, 'runtime.capability_snapshot.created'), event(4, 'tool.completed', { toolCallId: 'a' }), event(5, 'assistant.committed', { content: '继续分析' }), event(6, 'tool.dispatched', { toolCallId: 'c', toolName: 'write' })]);
  const html = renderAssistant(turn);
  assert.equal((html.match(/class="process-tool-group"/g) || []).length, 2);
  assert.match(html, /data-tool-group="1"><summary>[\s\S]*?工具调用 · 2 次/);
  assert.match(html, /data-tool-group="6"><summary>/);
  assert.ok(html.indexOf('结果：已完成') < html.indexOf('继续分析'));
  assert.match(renderAssistant(turn, { tools: { 1: true } }), /data-tool-group="1" open>/);
});

test('collapsed tool summary follows live lifecycle updates and retains its expansion key', () => {
  const turn = createTurn(run());
  const summary = () => renderAssistant(turn).match(/data-tool-group="1"[^>]*><summary>(.*?)<\/summary>/)![1]!;
  updateTurn(turn, run(), [event(1, 'tool.planned', { toolCallId: 'a', toolName: 'amap_route' })]);
  assert.match(summary(), /process-tool-activity queued/);
  assert.match(summary(), /待执行[\s\S]*amap_route/);
  updateTurn(turn, run(), [event(2, 'tool.dispatched', { toolCallId: 'a' })]);
  assert.match(summary(), /process-tool-activity running/);
  assert.match(summary(), /执行中[\s\S]*amap_route/);
  updateTurn(turn, run(), [event(3, 'tool.completed', { toolCallId: 'a' }), event(4, 'tool.dispatched', { toolCallId: 'b', toolName: 'read_file' })]);
  assert.match(summary(), /执行中[\s\S]*read_file/);
  assert.doesNotMatch(summary(), /amap_route/);
  assert.match(summary(), /工具调用 · 2 次/);
  assert.match(renderAssistant(turn, { tools: { 1: true } }), /data-tool-group="1" open>/);
  updateTurn(turn, run(), [event(5, 'tool.completed', { toolCallId: 'b', isError: true })]);
  assert.match(summary(), /工具调用 · 2 次 · 1 次未成功/);
  assert.match(summary(), /process-tool-activity failed[\s\S]*失败[\s\S]*read_file/);
});

test('parallel tool summary prioritizes newest running call over newer completions and queued work', () => {
  const turn = createTurn(run());
  updateTurn(turn, run(), [event(1, 'tool.dispatched', { toolCallId: 'a', toolName: 'route_a' }), event(2, 'tool.dispatched', { toolCallId: 'b', toolName: 'route_b' }), event(3, 'tool.planned', { toolCallId: 'c', toolName: 'route_c' })]);
  const summary = () => renderAssistant(turn).match(/data-tool-group="1"[^>]*><summary>(.*?)<\/summary>/)![1]!;
  assert.match(summary(), /执行中（2 项）[\s\S]*route_b/);
  updateTurn(turn, run(), [event(4, 'tool.completed', { toolCallId: 'b' })]);
  assert.match(summary(), /执行中[\s\S]*route_a/);
  assert.doesNotMatch(summary(), /route_b|route_c/);
  updateTurn(turn, run(), [event(5, 'tool.completed', { toolCallId: 'a' })]);
  assert.match(summary(), /待执行[\s\S]*route_c/);
});

test('Desktop renders the tool purpose before and after replay without exposing the decision envelope', () => {
  const events = [
    event(1, 'assistant.tool_call.committed', { toolCallId: 'pdf', name: 'computer_run_command', arguments: { command: 'python3', args: ['merge.py'], _agentloopContext: { decision: { purpose: '合并两份 PDF', progress: 'private-progress', remaining: 'private-remaining' } } } }),
    event(2, 'tool.planned', { toolCallId: 'pdf', toolName: 'computer_run_command', arguments: { command: 'python3', args: ['merge.py'] } }),
    event(3, 'tool.dispatched', { toolCallId: 'pdf' }),
  ];
  for (const replayed of [events, JSON.parse(JSON.stringify(events))]) {
    const turn = createTurn(run());
    updateTurn(turn, turn.run, replayed);
    const live = renderAssistant(turn);
    assert.match(live, /process-tool-activity running[\s\S]*执行中[\s\S]*合并两份 PDF/);
    assert.match(live, /process-tool-title[^>]*>合并两份 PDF<\/span>/);
    assert.match(live, /computer_run_command/);
    assert.match(live, /\$ python3 merge.py/);
    assert.doesNotMatch(live, /private-progress|private-remaining|_agentloopContext/);
    updateTurn(turn, run('failed'), [event(4, 'tool.failed', { toolCallId: 'pdf', error: '无法读取输入' })]);
    const failed = renderAssistant(turn, { process: true });
    assert.match(failed, /工具调用 · 1 次 · 1 次未成功/);
    assert.match(failed, /process-tool-call failed[\s\S]*合并两份 PDF[\s\S]*调用未成功/);
    assert.match(failed, /assistant-state failed/);
    assert.match(failed, /无法读取输入/);
    assert.match(failed, /process-tool-activity failed[\s\S]*失败[\s\S]*合并两份 PDF/);
  }
});

test('terminal and replayed tool summaries never imply ongoing execution or manufacture success', () => {
  for (const status of ['cancelled', 'failed', 'completed']) {
    const turn = createTurn(run(status));
    updateTurn(turn, turn.run, [event(1, 'tool.dispatched', { toolCallId: 'a', toolName: '<route>' })]);
    const html = renderAssistant(turn, { process: true });
    const summary = html.match(/data-tool-group="1"[^>]*><summary>(.*?)<\/summary>/)![1]!;
    assert.doesNotMatch(summary, /process-tool-activity running|process-tool-activity completed|<route>/);
    assert.match(html, /&lt;route&gt;/);
    assert.match(summary, status === 'cancelled' ? /已取消/ : /未确认完成/);
  }
  const turn = createTurn(run('completed'));
  const events = [event(1, 'tool.completed', { toolCallId: 'a', toolName: 'first' }), event(2, 'tool.completed', { toolCallId: 'b', toolName: 'last' }), event(3, 'tool.completed', { toolCallId: 'a' })];
  updateTurn(turn, turn.run, JSON.parse(JSON.stringify(events)));
  const html = renderAssistant(turn, { process: true });
  assert.match(html, /工具调用 · 2 次/);
  assert.match(html, /process-tool-call completed[\s\S]*title="first"[\s\S]*已完成/);
  assert.doesNotMatch(html, /未成功|未确认完成/);
  assert.match(html, /process-tool-activity completed[\s\S]*已完成[\s\S]*first/);
});

test('completed Run counts its last failed call and retains raw errors, outputs and hydrated evidence on replay', () => {
  const events = [
    event(1, 'tool.completed', { toolCallId: 'ok', toolName: 'read', result: 'source evidence' }),
    event(2, 'tool.planned', { toolCallId: 'bad', toolName: 'verify', arguments: { path: 'input.txt' } }),
    event(3, 'tool.failed', { toolCallId: 'bad', error: 'network <unavailable>', result: { detail: 'partial verification' } }),
    event(4, 'run.completed', { output: '最终回答' }),
  ];
  for (const replayed of [events, JSON.parse(JSON.stringify(events))]) {
    const turn = createTurn(run());
    updateTurn(turn, run('completed', '最终回答'), replayed);
    const before = structuredClone(turn.events);
    const html = renderAssistant(turn, { process: true, tools: { 1: true }, toolDetails: { bad: true } });
    const summary = html.match(/data-tool-group="1"[^>]*><summary>(.*?)<\/summary>/)![1]!;
    assert.match(summary, /工具调用 · 2 次 · 1 次未成功/);
    assert.match(summary, /role="status" aria-live="polite" aria-atomic="true"/);
    assert.match(summary, /process-tool-activity failed[\s\S]*失败[\s\S]*verify/);
    assert.doesNotMatch(summary, /network/);
    assert.match(html, /process-tool-call failed[\s\S]*title="调用未成功">调用未成功/);
    assert.match(html, /input.txt[\s\S]*partial verification[\s\S]*network &lt;unavailable&gt; · #3/);
    assert.match(html, /assistant-state completed/);
    assert.equal(visibleToolCalls(turn.events, turn.status)[1].status, 'failed');
    turn.toolEvidence = { bad: { arguments: { path: 'durable.txt' }, stdout: 'durable stdout', stderr: '<stderr evidence>' } };
    const hydrated = renderAssistant(turn, { process: true });
    assert.match(hydrated, /durable.txt[\s\S]*durable stdout[\s\S]*&lt;stderr evidence&gt;[\s\S]*network &lt;unavailable&gt;/);
    assert.deepEqual(turn.events, before);
  }
});

test('a failed parallel call cannot hide running or queued work', () => {
  const turn = createTurn(run());
  updateTurn(turn, turn.run, [
    event(1, 'tool.dispatched', { toolCallId: 'active', toolName: 'read_source' }),
    event(2, 'tool.planned', { toolCallId: 'queued', toolName: 'verify_source' }),
    event(3, 'tool.failed', { toolCallId: 'bad', toolName: 'other', error: 'partial failure' }),
  ]);
  const summary = () => renderAssistant(turn).match(/data-tool-group="1"[^>]*><summary>(.*?)<\/summary>/)![1]!;
  assert.match(summary(), /process-tool-activity running[\s\S]*执行中[\s\S]*read_source/);
  assert.doesNotMatch(summary(), /未成功|other|verify_source/);
  updateTurn(turn, turn.run, [event(4, 'tool.completed', { toolCallId: 'active' })]);
  assert.match(summary(), /process-tool-activity queued[\s\S]*待执行[\s\S]*verify_source/);
});

test('failed, rejected, unconfirmed and cancelled calls keep separate counts and honest details', () => {
  const events = [
    event(1, 'tool.failed', { toolCallId: 'failed', toolName: 'read', error: 'raw error', result: 'failed output' }),
    event(2, 'tool.rejected', { toolCallId: 'rejected', toolName: 'write', reason: 'permission denied', result: 'rejection evidence' }),
    event(3, 'tool.dispatched', { toolCallId: 'running', toolName: 'lookup' }),
    event(4, 'tool.planned', { toolCallId: 'queued', toolName: 'verify' }),
  ];
  for (const status of ['completed', 'failed', 'cancelled']) {
    const turn = createTurn(run(status));
    updateTurn(turn, turn.run, JSON.parse(JSON.stringify(events)));
    const html = renderAssistant(turn, { process: true });
    assert.match(html, status === 'cancelled' ? /工具调用 · 4 次 · 2 次未成功 · 2 次已取消/ : /工具调用 · 4 次 · 2 次未成功 · 2 次未确认完成/);
    assert.match(html, /process-tool-call failed[\s\S]*调用未成功[\s\S]*failed output[\s\S]*raw error · #1/);
    assert.match(html, /process-tool-call rejected[\s\S]*调用被拒绝[\s\S]*rejection evidence[\s\S]*permission denied · #2/);
    assert.match(html, status === 'cancelled' ? /process-tool-call cancelled[\s\S]*已取消/ : /process-tool-call unfinished[\s\S]*未确认完成/);
    assert.doesNotMatch(html, /process-tool-activity (running|failed|rejected|completed)|process-tool-call running|已恢复|已解决/);
    assert.equal(turn.status, status);
    assert.deepEqual(visibleToolCalls(turn.events, status).map((call: { status: string }) => call.status), ['failed', 'rejected', ...(status === 'cancelled' ? ['cancelled', 'cancelled'] : ['running', 'queued'])]);
  }
});

test('accepted steer stays at its event position and remains visible when the process is collapsed', () => {
  const turn = createTurn(run());
  const accepted = { id: 'steer-1', seq: 1, text: '补充范围', status: 'accepted' };
  const decided = { ...accepted, status: 'answered', decision: { explanation: '已了解' } };
  updateTurn(turn, run(), [event(1, 'assistant.committed', { content: '先查询' }), event(2, 'run.input.accepted', { message: accepted }), event(3, 'assistant.committed', { content: '继续分析' }), event(4, 'run.input.decided', { message: decided })]);
  const html = renderAssistant(turn, { process: true });
  assert.ok(html.indexOf('先查询') < html.indexOf('补充范围') && html.indexOf('补充范围') < html.indexOf('继续分析'));
  assert.ok(html.indexOf('继续分析') < html.indexOf('已了解'), 'decision is shown when decided, not at acceptance');
  assert.match(html, /class="steer-message-bubble"><div class="steer-message-user">补充范围/);
  assert.match(html, /class="steer-message-decision">已了解/);
  assert.equal((html.match(/data-steer-message="steer-1"/g) || []).length, 1);
  assert.match(html, /已了解/);
  const collapsed = renderAssistant(turn, { process: false });
  assert.match(collapsed, /class="process-text" hidden>先查询/);
  assert.match(collapsed, /data-steer-message="steer-1"/);
  const pending = createTurn(run());
  updateTurn(pending, run(), [], undefined, undefined, undefined, [accepted]);
  assert.match(renderAssistant(pending), /data-steer-message="steer-1"/);
});

test('streaming text after an accepted steer appears after the user message without repeating its prefix', () => {
  const turn = createTurn(run());
  const message = { id: 's', seq: 1, text: '补充问题', status: 'accepted' };
  updateTurn(turn, run(), [event(1, 'assistant.streaming', { content: '先处理' }), event(2, 'run.input.accepted', { message }), event(3, 'assistant.streaming', { content: '先处理再继续' })]);
  const html = renderAssistant(turn);
  assert.ok(html.indexOf('先处理') < html.indexOf('补充问题') && html.indexOf('补充问题') < html.indexOf('再继续'));
  assert.equal((html.match(/先处理/g) || []).length, 1);
});

test('routine execution updates between tool calls stay inside one ordered group', () => {
  const turn = createTurn(run());
  updateTurn(turn, run(), [event(1, 'assistant.committed', { content: '先检查资料' }), event(2, 'tool.completed', { toolCallId: 'a', toolName: 'read_file' }), event(3, 'model.request.started', { phase: 'execution' }), event(4, 'tool.completed', { toolCallId: 'b', toolName: 'read_result' }), event(5, 'model.request.started', { phase: 'execution' }), event(6, 'tool.completed', { toolCallId: 'c', toolName: 'write_file' }), event(7, 'assistant.committed', { content: '检查完成' }), event(8, 'tool.completed', { toolCallId: 'd', toolName: 'search' }), event(9, 'model.request.started', { phase: 'assessment' }), event(10, 'tool.completed', { toolCallId: 'e', toolName: 'read_file' })]);
  const html = renderAssistant(turn);
  assert.equal((html.match(/class="process-tool-group"/g) || []).length, 3);
  assert.match(html, /工具调用 · 3 次/);
  const first = html.slice(html.indexOf('data-tool-group="2"'), html.indexOf('检查完成'));
  assert.ok(first.indexOf('data-tool-call="a"') < first.indexOf('data-tool-call="b"') && first.indexOf('data-tool-call="b"') < first.indexOf('data-tool-call="c"'));
  assert.doesNotMatch(html, /正在执行当前步骤/);
  assert.match(html, /正在核验当前结果/);
  assert.equal(turn.events.length, 10);
});

test('protocol-shaped model text remains inspectable as model output rather than a tool call', () => {
  const turn = createTurn(run());
  updateTurn(turn, run(), [event(1, 'assistant.streaming', { content: '<｜DSML｜ parameter name="tool_call_id">call_123</tool_call_id>\n<tool_response>示例</tool_response>' })]);
  const html = renderAssistant(turn);
  assert.match(html, /<details class="process-protocol" data-protocol-seq="1"><summary>模型输出包含工具协议文本/);
  assert.match(html, /&lt;tool_response&gt;示例&lt;\/tool_response&gt;/);
  assert.doesNotMatch(html, /class="process-tool-group"/);
  assert.match(renderAssistant(turn, { protocol: { 1: true } }), /data-protocol-seq="1" open/);
  const normal = createTurn(run()); updateTurn(normal, run(), [event(1, 'assistant.streaming', { content: '工具协议可以用于调用。' })]);
  assert.match(renderAssistant(normal), /class="process-text md"><p>工具协议可以用于调用/);
});

test('live and historical headers show the configured model name and omit internal labels', () => {
  for (const status of ['running', 'completed']) {
    const turn = createTurn({ ...run(status), modelKey: 'local:bao-ds-flash', runtimeName: '本机 Runtime' });
    const html = renderAssistant(turn, { modelDisplayName: 'D-deepseek <flash>' });
    assert.match(html, /execution-provenance-chip model">D-deepseek &lt;flash&gt;<\/span>/);
    assert.doesNotMatch(html, /execution-provenance-chip runtime|local:bao-ds-flash/);
    assert.doesNotMatch(renderAssistant(turn), /execution-provenance-chip|local:bao-ds-flash/);
  }
});

test('plan steps remain visible while goal round history stays out of the conversation', () => {
  const turn = createTurn(run());
  turn.plan = [{ id: 'step', objective: '分析', status: 'running' }];
  turn.rounds = [{ roundNumber: 1 }];
  const html = renderAssistant(turn, { plan: true, roundHistory: true });
  assert.doesNotMatch(html.split('<div class="execution-process"')[0], /data-toggle="plan"/);
  assert.doesNotMatch(html, /round-history|目标循环/);
  assert.match(html, /class="process-text md" data-process-plan><p>分析<\/p>/);
  turn.rounds = [];
  assert.match(renderAssistant(turn), /data-process-plan/);
});

test('complete event replay retains early Plan state beyond the diagnostic display limit', () => {
  const turn = createTurn(run());
  updateTurn(turn, run(), [event(1, 'plan.admitted', { steps: [{ id: 'step', objective: '检查', status: 'pending' }] }), event(2, 'plan.step.started', { stepId: 'step' }), ...Array.from({ length: 240 }, (_, index) => event(index + 3, 'model.requested'))]);
  updateTurn(turn, run('completed', '**完成**'), [event(243, 'plan.step.completed', { stepId: 'step' }), event(244, 'run.completed', { output: '**完成**' })]);
  assert.equal(turn.plan[0].status, 'completed'); assert.equal(turn.events.length, 244); assert.ok(hasTerminalEvent(turn));
  assert.equal(turn.text, '**完成**'); assert.equal(turn.reasoning, '');
  const html = renderAssistant(turn, { plan: true }); assert.match(html, /data-process-plan(?: hidden)?><p>检查<\/p>/); assert.match(html, /<strong>完成<\/strong>/); assert.doesNotMatch(html, /class="thinking"/);
});

test('durable terminal output is authoritative and a failed report is never rendered as success', () => {
  const turn = createTurn(run()); updateTurn(turn, run(), [event(1, 'assistant.streaming', { content: '草稿', reasoning: '临时思考' })]);
  updateTurn(turn, run('failed', '已持久化的失败总结'), [event(2, 'run.failed', { code: 'RUN_LIMIT_EXCEEDED', output: '已持久化的失败总结' })]);
  assert.equal(turn.text, ''); assert.equal(turn.reasoning, ''); assert.equal(turn.partialText, '已持久化的失败总结');
  const html = renderAssistant(turn); assert.match(html, /处理记录/); assert.match(html, /已持久化的失败总结/); assert.doesNotMatch(html, /class="thinking"|failure-title|执行总结|尚非成功交付/);
  const empty = createTurn(run()); empty.text = 'interim'; updateTurn(empty, run('completed'));
  assert.equal(empty.text, ''); assert.match(renderAssistant(empty), /未返回文本内容/);
});

test('failed report renders once without generic notices on event replay or snapshot reload', () => {
  const report = '已提取 12 条记录，但其中 3 条缺少日期，暂时无法计算月度趋势。';
  for (const code of ['RUN_LIMIT_EXCEEDED', 'STEP_NOT_COMPLETED', 'UNKNOWN']) {
    for (const replay of [false, true]) {
      const turn = createTurn(run());
      updateTurn(turn, run('failed', report), replay ? [event(1, 'run.failed', { code, output: report })] : []);
      const html = renderAssistant(turn);
      assert.match(html, /assistant-state failed/);
      assert.match(html, /处理记录 · 耗时/);
      assert.equal(html.split(report).length - 1, 1);
      assert.doesNotMatch(html, /failure-title|执行总结|尚非成功交付|未发布正式交付|阶段性说明|已完成 · 耗时/);
    }
  }
});

test('failed Run without a report retains a concise failure message and never exposes a draft', () => {
  for (const output of [undefined, '   ']) {
    const turn = createTurn(run());
    turn.text = 'UNVERIFIED_DRAFT';
    updateTurn(turn, run('failed', output));
    const html = renderAssistant(turn);
    assert.match(html, /class="failure-title">暂时还无法给出可靠结果。/);
    assert.doesNotMatch(html, /UNVERIFIED_DRAFT|class="partial-result"|执行总结/);
  }
});

test('interrupted safe model streams render a recovery wait instead of a terminal failure', () => {
  const turn = createTurn(run());
  updateTurn(turn, run(), [event(1, 'run.recovery_required', {
    actionId: 'recovery-action', reason: 'model_stream_interrupted',
  })]);
  assert.equal(turn.recovery?.status, 'required');
  assert.match(renderAssistant(turn), /模型流中断，当前步骤已保留，等待恢复决策/);
  assert.doesNotMatch(renderAssistant(turn), /本次未能形成可提交的最终结果/);
});

test('cancelled and interrupted Runs cannot leave active tool/Plan or successful delivery badges', () => {
  const turn = createTurn(run()); updateTurn(turn, run('cancelled'), [event(1, 'plan.admitted', { steps: [{ id: 'step', status: 'running' }] }), event(2, 'tool.dispatched', { toolCallId: 'call', toolName: 'read_file' }), event(3, 'run.cancelled')]);
  turn.artifacts = [{ id: 'file', name: 'partial.txt', role: 'final', bytes: 12 }];
  assert.equal(visibleToolCalls(turn.events, turn.status)[0].status, 'cancelled');
  const html = renderAssistant(turn, { plan: true }); assert.match(html, /已取消/); assert.match(html, /data-artifact-id="file"/); assert.doesNotMatch(html, /step-dot running|任务已完成|class="thinking"/);
});

test('tool calls retain arguments, real result/error and sequence without manufacturing success', () => {
  const events = [event(1, 'tool.planned', { toolCallId: 'call', toolName: 'computer_run_command', arguments: { command: 'echo', args: ['hello'] } }), event(2, 'tool.dispatched', { toolCallId: 'call' }), event(3, 'tool.completed', { toolCallId: 'call', result: '{"exitCode":2}' }), event(4, 'tool.completed', { toolCallId: 'bad', toolName: 'read', isError: true })];
  const calls = visibleToolCalls(events, 'completed'); assert.equal(calls.length, 2); assert.equal(calls[0].arguments.command, 'echo'); assert.equal(calls[0].exitCode, 2); assert.equal(calls[1].status, 'failed');
});

test('one collapsed row per call retains complete arguments and escaped output across lifecycle updates', () => {
  const turn = createTurn(run());
  const command = 'python3 scripts/analyze.py';
  const args = { command, args: ['--report', 'data/report.json'], content: '<script>argument</script>' };
  const events = [event(1, 'tool.planned', { toolCallId: 'command', toolName: 'computer_run_command', arguments: args }), event(2, 'tool.dispatched', { toolCallId: 'command' })];
  updateTurn(turn, run(), events);
  assert.match(renderAssistant(turn), /data-tool-call="command"><summary>[\s\S]*?执行中/);
  const output = { exitCode: 2, stdout: '<img src=x onerror=alert(1)>\n完整输出', stderr: '检查失败' };
  updateTurn(turn, run(), [event(3, 'tool.completed', { toolCallId: 'command', result: JSON.stringify(output) })]);
  const html = renderAssistant(turn);
  assert.equal((html.match(/data-tool-call="command"/g) || []).length, 1);
  assert.match(html, /data-tool-group="1"><summary>/, 'list stays collapsed with a stable first-event key');
  assert.match(html, /data-tool-call="command"><summary>/, 'call details stay collapsed');
  const summary = html.match(/data-tool-call="command"><summary>(.*?)<\/summary>/s)![1]!;
  assert.match(summary, /python3 scripts\/analyze.py --report data\/report.json/);
  assert.match(summary, /退出码 2/);
  assert.doesNotMatch(summary, /主要参数|<pre>|<br>|完整输出/);
  assert.match(html, /&lt;script&gt;argument&lt;\/script&gt;/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;\n完整输出/);
  assert.match(html, /检查失败/);
  assert.doesNotMatch(html, /<script>|<img src=x/);
  const expanded = renderAssistant(turn, { tools: { 1: true }, toolDetails: { command: true } });
  assert.match(expanded, /data-tool-group="1" open>/);
  assert.match(expanded, /data-tool-call="command" open>/);
  assert.equal(turn.events.length, 3, 'durable lifecycle events are retained');
});

test('terminal reconciliation clears stale waiting state and hides stage files', () => {
  const turn = createTurn(run()); updateTurn(turn, run(), [event(1, 'run.waiting_user', { request: { id: 'request', status: 'open' } })]);
  assert.match(renderAssistant(turn), /等待你的输入/);
  updateTurn(turn, run('completed', '完成')); assert.equal(turn.humanLoop, undefined);
  turn.artifacts = [{ id: 'final', name: 'final.txt', role: 'final', bytes: 1 }, { id: 'process', name: 'process.txt', role: 'process', bytes: 1 }];
  assert.match(renderAssistant(turn), /final.txt/); assert.doesNotMatch(renderAssistant(turn), /process.txt|阶段产物/);
  assert.doesNotMatch(renderAssistant(turn), /data-toggle="artifacts"/);
});

test('artifact list shows three files by default and expands the remaining files', () => {
  const turn = createTurn(run('completed'));
  turn.artifacts = Array.from({ length: 20 }, (_, index) => ({ id: `file-${index}`, name: `file-${index}.txt`, role: 'final', bytes: 1 }));
  turn.artifacts.unshift({ id: 'stage', name: 'route.json', role: 'process', bytes: 1 });
  const html = renderAssistant(turn);
  assert.doesNotMatch(html, /route.json/);
  assert.equal((html.match(/class="desktop-artifact-row"/g) || []).length, 3);
  assert.match(html, /20 个文件/);
  assert.match(html, /data-toggle="artifactsExpanded" aria-expanded="false" aria-controls="artifacts-run-a">展开其余 17 个文件/);
  const expanded = renderAssistant(turn, { artifactsExpanded: true });
  assert.equal((expanded.match(/class="desktop-artifact-row"/g) || []).length, 20);
  assert.match(expanded, /data-toggle="artifactsExpanded" aria-expanded="true"[^>]*>收起/);
  assert.doesNotMatch(expanded, /route.json/);
  assert.match(expanded, /data-artifact-id="file-19"/);
  assert.equal((renderAssistant(turn).match(/class="desktop-artifact-row"/g) || []).length, 3);
});

test('only registered and final files count toward the inline limit', () => {
  const turn = createTurn(run('completed'));
  turn.artifacts = [
    { id: 'stage', name: 'route.json', role: 'process', bytes: 1 },
    { id: 'map', name: 'map.svg', role: 'process', registration: { status: 'registered' }, bytes: 1 },
    { id: 'draft', name: 'draft.svg', role: 'final', verification: { delivery: 'uncommitted' }, bytes: 1 },
    { id: 'result', name: 'result.txt', role: 'final', bytes: 1 },
  ];
  const html = renderAssistant(turn);
  assert.deepEqual([...html.matchAll(/data-artifact-id="([^"]+)"/g)].map(match => match[1]), ['map', 'result']);
  assert.match(html, /本轮产物<\/strong><small>2 个文件/);
  assert.doesNotMatch(html, /阶段产物|route.json|draft.svg|artifactsExpanded/);
});

test('polling retains artifacts during execution and shows them on completion', async () => {
  const turn = createTurn(run());
  const file = { id: 'report', name: 'report.html', role: 'process', bytes: 100, sha256: 'draft' };
  let artifacts: typeof file[] = []; let currentRun = run();
  let events = [event(1, 'tool.completed', { toolName: 'computer_write_file', result: '{"path":"report.html"}' })];
  const requests: string[] = [];
  const api = async (path: string) => {
    requests.push(path);
    if (path.includes('/events?')) return { events: [...events] };
    if (path.endsWith('/artifacts')) return { artifacts: artifacts.map(item => ({ ...item })) };
    return { run: currentRun };
  };
  const poll = async () => {
    const update = await readRunUpdate(api, turn);
    updateTurn(turn, update.run, update.events, update.artifacts);
  };
  await poll(); assert.doesNotMatch(renderAssistant(turn), /data-artifact-id=/);
  events = []; artifacts = [file]; await poll();
  assert.equal(turn.status, 'running'); assert.equal(turn.lastSeq, 1);
  assert.doesNotMatch(renderAssistant(turn), /data-artifact-id="report"|本轮产物/);
  const revision = turn.revision; const previous = turn.artifacts;
  await poll(); assert.equal(turn.revision, revision); assert.equal(turn.artifacts, previous);
  artifacts = [{ ...file, bytes: 200, sha256: 'revised' }]; await poll();
  assert.equal(turn.revision, revision + 1); assert.doesNotMatch(renderAssistant(turn), /200 字节/);
  currentRun = run('completed'); events = [event(2, 'run.completed')];
  artifacts = [{ ...file, role: 'final' }, { ...file, id: 'draft', name: 'draft.html' }]; await poll();
  const html = renderAssistant(turn);
  assert.doesNotMatch(html, /inline-artifacts-head|draft.html/);
  assert.equal((html.match(/data-artifact-id="report"/g) || []).length, 1);
  assert.equal(requests.filter(path => path.endsWith('/artifacts')).length, 5);
});

test('stage-only runs retain files without showing an inline section', () => {
  for (const state of ['completed', 'failed', 'cancelled']) {
    const turn = createTurn(run(state));
    turn.artifacts = [{ id: 'partial', name: 'partial.txt', role: 'process', bytes: 5 }];
    const html = renderAssistant(turn);
    assert.doesNotMatch(html, /partial.txt|本轮产物|inline-artifacts/);
    assert.equal(turn.artifacts.length, 1);
  }
});

test('polling drains a racing terminal commit and does not mutate a turn before its scope is checked', async () => {
  const turn = createTurn(run());
  const snapshot = JSON.stringify(turn); const paths: string[] = [];
  const update = await readRunUpdate(async (path: string) => {
    paths.push(path);
    if (path.endsWith('/events?afterSeq=0')) return { events: [event(1, 'tool.completed')] };
    if (path.endsWith('/events?afterSeq=1')) return { events: [event(2, 'run.failed')] };
    if (path.endsWith('/artifacts')) return { artifacts: [{ id: 'partial', name: 'partial.txt', role: 'process', bytes: 5 }] };
    return { run: run('failed') };
  }, turn);
  assert.equal(JSON.stringify(turn), snapshot, 'a stale response can be discarded without touching the old conversation');
  assert.equal(paths.length, 6);
  updateTurn(turn, update.run, update.events, update.artifacts);
  assert.ok(hasTerminalEvent(turn)); assert.equal(turn.lastSeq, 2);
  assert.equal(turn.artifacts[0].name, 'partial.txt');
  assert.doesNotMatch(renderAssistant(turn), /partial.txt|本轮产物/);
});

test('streaming and replay render headings, emphasis, and tables between tool calls', () => {
  const turn = createTurn(run());
  const before = '先查询。';
  const prefix = '## 路线规划\n\n**起点：** 上海\n**终点：** 乌鲁木齐\n\n| 项目 | 数据 |';
  const complete = prefix + '\n| --- | --- |\n| 距离 | **3957 公里** |\n\n[危险链接](javascript:alert(1))';
  const events = [
    event(1, 'assistant.committed', { content: before }),
    event(2, 'tool.dispatched', { toolCallId: 'route', toolName: 'map_route' }),
    event(3, 'assistant.streaming', { content: prefix }),
  ];
  updateTurn(turn, run(), events);
  const partial = renderAssistant(turn);
  assert.match(partial, /<h2>路线规划<\/h2>/);
  assert.match(partial, /<strong>起点：<\/strong> 上海<br>\s*<strong>终点：<\/strong>/);
  assert.doesNotMatch(partial, /<table>/);
  const finalEvents = [event(4, 'assistant.streaming', { content: complete }), event(5, 'assistant.committed', { content: complete })];
  updateTurn(turn, run(), [finalEvents[0]]);
  const live = renderAssistant(turn);
  assert.match(live, /先查询。[\s\S]*data-tool-call="route"[\s\S]*<h2>路线规划<\/h2>[\s\S]*<table>[\s\S]*<strong>3957 公里<\/strong>/);
  assert.equal(live.match(/<table>/g)?.length, 1);
  assert.doesNotMatch(live, /href="javascript:/);
  const completed = run('completed', '正式交付。');
  const restored = createTurn(completed);
  updateTurn(restored, completed, [...events, ...finalEvents]);
  assert.match(renderAssistant(restored, { process: true }), /<table>[\s\S]*正式交付。/);
  assert.equal(restored.events[2].data.content, prefix);
});

test('templates escape untrusted labels, streaming HTML and Markdown while preserving rich final output', () => {
  const dangerous = '<img src=x onerror=alert(1)>';
  const turn = createTurn({ ...run(), input: dangerous, modelKey: dangerous, sources: [{ originalName: dangerous }] });
  turn.text = dangerous; assert.doesNotMatch(renderUser(turn.run), /<img/);
  const streaming = renderAssistant(turn);
  assert.match(streaming, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(streaming, /<img src=x/);
  updateTurn(turn, { ...turn.run, status: 'completed', output: '# 标题\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n```js\nconst x = 1;\n```\n\n<script>alert(1)</script>\n\n[bad](javascript:alert(1))' });
  const html = renderAssistant(turn); assert.match(html, /<h1>标题<\/h1>/); assert.match(html, /<table>/); assert.match(html, /language-js/); assert.doesNotMatch(html, /<script>|href="javascript:/);
});

test('scroll follow and composer shortcuts match Multi Runtime boundaries', () => {
  assert.ok(isNearBottom({ scrollTop: 670, scrollHeight: 1000, clientHeight: 300 }));
  assert.equal(isNearBottom({ scrollTop: 200, scrollHeight: 1000, clientHeight: 300 }), false);
  assert.equal(nextScrollTop({ scrollHeight: 2000, clientHeight: 300 }, false, 200), 200);
  assert.equal(nextScrollTop({ scrollHeight: 2000, clientHeight: 300 }, true, 200), 1700);
  assert.equal(shouldSubmitComposerOnKeydown({ key: 'Enter' }), false);
  assert.equal(shouldSubmitComposerOnKeydown({ key: 'Enter', metaKey: true, isComposing: true }), false);
  assert.ok(shouldSubmitComposerOnKeydown({ key: 'Enter', ctrlKey: true })); assert.equal(composerInputHeight(300, 24), 72);
});

test('pure presentation snapshots remain exactly aligned with Multi Runtime, not its transport', async () => {
  for (const file of ['presentation/assistant-message-presentation.js', 'projections/assistant-event-projection.js', 'projections/execution-detail-projection.js', 'ui/scroll-follow.js', 'ui/composer-input.js', 'ui/message-selection.js', 'ui/steer-queue.js']) {
    const copied = await readFile(new URL(`../web/reference/${file}`, import.meta.url), 'utf8');
    const original = await readFile(new URL(`../../agentloop-multi-runtime/web/user/${file}`, import.meta.url), 'utf8');
    assert.equal(copied.slice(copied.indexOf('\n') + 1), original, file);
  }
});

test('configuration failure reason and repair instruction survive live projection and history replay', () => {
  const message = '所选 Connector 的凭据已丢失，请在设置中重新填写并保存。';
  const failure = event(3, 'run.failed', { code: 'CAPABILITY_UNAVAILABLE', message });
  const events = [event(1, 'run.started'), failure];
  const live = createTurn(run());
  updateTurn(live, run('failed'), events);
  const restored = createTurn(run('failed'));
  updateTurn(restored, run('failed'), JSON.parse(JSON.stringify(events)));
  for (const turn of [live, restored]) {
    const html = renderAssistant(turn, { process: false });
    assert.equal(turn.error, message);
    assert.equal(html.split(message).length - 1, 1);
    assert.doesNotMatch(html, /本次处理未完成/);
  }
});

test('Skill load diagnostics stay out of live and replayed conversation content', () => {
  const message = 'Skill「broken<script>」加载失败，已隔离，本轮无法使用。请在设置中检查或重新导入。';
  const warning = event(2, 'skill.load.failed', { code: 'SKILL_PACKAGE_INVALID', skillName: 'broken<script>', message });
  const events = [event(1, 'run.started'), warning];
  for (const status of ['running', 'completed', 'failed']) {
    const restored = createTurn(run(status, status === 'completed' ? '正常回答' : undefined));
    updateTurn(restored, restored.run, JSON.parse(JSON.stringify(events)));
    for (const process of [false, true]) {
      const html = renderAssistant(restored, { process });
      assert.doesNotMatch(html, /runtime-diagnostic|broken|SKILL_PACKAGE_INVALID|已隔离，本轮无法使用/);
      if (status === 'completed') assert.match(html, /正常回答/);
    }
    assert.ok(restored.events.some((event: { type: string }) => event.type === 'skill.load.failed'), 'diagnostic evidence remains available');
    assert.equal(restored.status, status, 'a warning must not change the Run outcome');
  }
});


test('artifact cards offer independent preview and scoped download actions', () => {
  const turn = createTurn(run('completed'));
  turn.artifacts = [{ id: 'file"<unsafe>', name: '周报.html', role: 'final', bytes: 100 }];
  const html = renderAssistant(turn);
  assert.match(html, /<button type="button" class="desktop-artifact" data-artifact-id="file&quot;&lt;unsafe&gt;">/);
  assert.match(html, /· 预览/);
  assert.match(html, /href="\/api\/runs\/run-a\/artifacts\/file%22%3Cunsafe%3E\/download\?runtimeId=desktop-default" download="周报.html"/);
  assert.match(html, /aria-label="下载 周报.html"/);
  turn.run.runtimeId = 'runtime-a';
  assert.match(renderAssistant(turn), /download\?runtimeId=runtime-a/);
  assert.match(html, /^<article class="msg assistant [^"]+" data-assistant-message="run-a">/);
  assert.doesNotMatch(html, /aria-label="查看该轮执行详情"|aria-pressed=/);
});

test('only artifact buttons bind the conversation preview action', async () => {
  const source = await readFile(new URL('../web/conversation.js', import.meta.url), 'utf8');
  assert.match(source, /button\.onclick = \(\) => onArtifact\(turn\.id, button\.dataset\.artifactId\)/);
  assert.doesNotMatch(source, /card\.(?:onclick|onkeydown)\s*=/);
});

for (const status of ['running', 'completed', 'failed', 'cancelled']) test(`registered file card remains available during ${status} without claiming task success`, () => {
  const turn = createTurn(run(status));
  turn.artifacts = [{ id: 'registered', name: 'result.xlsx', title: '各组织人数', bytes: 123, role: 'process', registration: { status: 'registered' } }];
  const markup = renderAssistant(turn);
  assert.doesNotMatch(markup, /已登记文件|inline-artifacts-head/);
  assert.equal(markup.match(/1 个文件/g)?.length, 1);
  assert.ok(markup.includes('1 个文件</small></span></div><div class="desktop-artifact-list"'));
  assert.match(markup, /各组织人数/);
  assert.match(markup, /artifacts\/registered\/download/);
  assert.doesNotMatch(markup, /最终产物/);
});


test('current steps render as ordinary process prose before tools without step controls', () => {
  const turn = createTurn(run());
  const events = [event(1, 'planning.started'), event(2, 'plan.admitted', { steps: [{ id: 'report', objective: '生成 <HTML> 周报并保存', status: 'pending' }] }), event(3, 'plan.step.started', { stepId: 'report' }), event(4, 'tool.dispatched', { toolCallId: 'write', toolName: 'write_file' })];
  updateTurn(turn, run(), events);
  const html = renderAssistant(turn);
  assert.equal((html.match(/data-process-plan/g) || []).length, 1);
  assert.match(html, /生成 &lt;HTML&gt; 周报并保存/);
  assert.match(html, /class="process-text md" data-process-plan><p>生成 &lt;HTML&gt; 周报并保存<\/p><\/div>/);
  assert.doesNotMatch(html, /inline-plan-steps|step-dot|live-step-toggle|<b>01/);
  assert.ok(html.indexOf('data-process-plan') < html.indexOf('data-tool-group='));
  assert.doesNotMatch(html, /执行计划已确认，准备开始处理/);
  assert.match(renderAssistant(turn, { plan: false }), /data-process-plan/);
  turn.events = events.slice(2);
  assert.match(renderAssistant(turn), /生成 &lt;HTML&gt; 周报并保存/);
});


test('failed report is presented calmly without a success claim or repeated terminal telemetry', () => {
  const report = '已整理 12 条记录，其中 3 条缺少日期，无法可靠计算月度趋势。';
  const turn = createTurn(run());
  const failure = event(204, 'run.failed', { code: 'STEP_NOT_COMPLETED', output: report });
  updateTurn(turn, run('failed', report), [failure]);
  const html = renderAssistant(turn);
  assert.match(html, /处理记录/);
  assert.equal(html.split(report).length - 1, 1);
  assert.doesNotMatch(html, /未完成|live-event-indicator|live-card failed|已完成/);
  assert.equal(turn.status, 'failed');
  assert.equal(turn.events[0].type, 'run.failed');
  const restored = createTurn(run('failed', report));
  updateTurn(restored, restored.run, [failure]);
  assert.equal(renderAssistant(restored), html);
});
