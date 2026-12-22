import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { renderMarkdown } from '@zhujun/agentloop-artifact-preview';
import { renderProcess, visibleToolCalls } from '../../../packages/agentloop-conversation-ui/process.js';
import { renderHumanLoop as renderInlineHumanLoop } from '../../../packages/agentloop-conversation-ui/human-loop.js';
import { liveProgressForEvent, replayAssistantEvents } from '../web/user/projections/assistant-event-projection.js';
import { assistantMessagePresentation, completedArtifactSummary } from '../web/user/presentation/assistant-message-presentation.js';
import { fallbackToolLabel } from '../web/user/presentation/tool-label.js';
import { isExecutionLogArtifact, isFinalDeliveryArtifact, artifactVerificationLabel } from '../web/user/presentation/artifact-display.js';

const source = await readFile(new URL('../web/user/app.js', import.meta.url), 'utf8');
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const code = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
const view = runInNewContext(`${code('function planStepLabel(', 'function formatDuration(ms)')}
${code('function eventTypeLabel(', 'function renderMessageFooter(')}
${code('function renderMessage(', '\nasync function copyConversationMessage')}
${code('function renderHumanLoop(message)', '\nasync function startFromCheckpoint')}
renderMessage`, {
  renderProcess, liveProgressForEvent, assistantMessagePresentation, completedArtifactSummary, fallbackToolLabel,
  isExecutionLogArtifact, isFinalDeliveryArtifact, artifactVerificationLabel,
  activeConversation: () => undefined, selectedAssistantMessage: () => undefined,
  projectPlanStatuses: plan => plan, executionProvenanceParts: () => [], availableModels: [],
  formatMessageTime: () => '', formatConversationDuration: () => '',
  escapeHtml, formatText: escapeHtml, renderMarkdown,
  formatBytes: bytes => `${bytes} B`, renderInlineHumanLoop,
});
const event = (seq, type, data = {}) => ({ seq, type, data, createdAt: seq });
const message = (extra = {}) => ({ id: 'turn', role: 'assistant', status: 'running', text: '', plan: [], events: [], ...extra });

test('Skill load diagnostics stay out of the conversation while actual configuration failures remain readable', () => {
  const turn = message();
  replayAssistantEvents(turn, [
    event(1, 'skill.load.failed', { code: 'SKILL_PACKAGE_INVALID', message: 'Skill 加载失败，请在设置中重新导入。' }),
    event(2, 'run.failed', { code: 'CAPABILITY_UNAVAILABLE', message: '所选 Connector 的凭据已丢失，请在设置中重新填写并保存。' }),
  ]);
  const html = view(turn);
  assert.doesNotMatch(html, /runtime-diagnostic|Skill 加载失败|SKILL_PACKAGE_INVALID/);
  assert.ok(turn.events.some(event => event.type === 'skill.load.failed'));
  assert.match(html, /所选 Connector 的凭据已丢失，请在设置中重新填写并保存/);
  assert.doesNotMatch(html, /本次处理未完成/);
});

test('successful replies remain free of Skill load warnings after history replay', () => {
  const events = [
    event(1, 'skill.load.failed', { code: 'SKILL_PACKAGE_INVALID', message: 'Skill 加载失败，请在设置中重新导入。' }),
    event(2, 'run.completed', { output: '已记住您的周报格式。' }),
  ];
  for (const replayed of [events, JSON.parse(JSON.stringify(events))]) {
    const turn = message();
    replayAssistantEvents(turn, replayed);
    const html = view(turn);
    assert.match(html, /已记住您的周报格式/);
    assert.doesNotMatch(html, /runtime-diagnostic|Skill 加载失败|SKILL_PACKAGE_INVALID/);
    assert.equal(turn.status, 'completed');
  }
});

test('Multi Runtime uses Desktop ordered process, one row per call and chronological steer', () => {
  const events = [
    event(1, 'assistant.streaming', { content: '先检查' }),
    event(2, 'assistant.committed', { content: '先检查资料' }),
    event(3, 'tool.planned', { toolCallId: 'call', toolName: 'read_file', arguments: { path: '<report>' } }),
    event(4, 'tool.dispatched', { toolCallId: 'call' }),
    event(5, 'tool.completed', { toolCallId: 'call', result: '检查结果' }),
    event(6, 'run.input.accepted', { message: { id: 'steer', text: '请保留原文', status: 'accepted' } }),
    event(7, 'assistant.committed', { content: '继续整理' }),
    event(8, 'assistant.committed', { content: '内部评估秘密', responseVisibility: 'internal' }),
  ];
  const html = view(message({ text: '继续整理', detailEvents: events }));
  assert.ok(html.indexOf('先检查资料') < html.indexOf('read_file'));
  assert.ok(html.indexOf('read_file') < html.indexOf('请保留原文'));
  assert.ok(html.indexOf('请保留原文') < html.indexOf('继续整理'));
  assert.equal(html.split('data-tool-call="call"').length - 1, 1);
  assert.match(html, /data-tool-call="call"><summary>/);
  assert.match(html, /&lt;report&gt;/);
  assert.doesNotMatch(html, /内部评估秘密|class="live-output-text|role="button"|查看该轮执行详情/);
});

test('routine execution events stay in history without adding placeholder rows between tools', () => {
  const events = [
    event(1, 'plan.admitted', { steps: [{ id: 'step', status: 'pending' }] }),
    event(2, 'plan.step.started', { stepId: 'step' }),
    event(3, 'assistant.committed', { content: '先检查资料' }),
    event(4, 'tool.completed', { toolCallId: 'a', toolName: 'read_file' }),
    event(5, 'model.request.started', { phase: 'execution' }),
    event(6, 'tool.completed', { toolCallId: 'b', toolName: 'read_result' }),
    event(7, 'model.request.started'),
  ];
  const turn = message();
  replayAssistantEvents(turn, events);
  assert.equal(turn.progress, '');
  assert.equal(turn.plan[0].status, 'running');
  assert.equal(turn.events.length, events.length);
  for (const status of ['running', 'failed']) {
    const html = view({ ...turn, status, detailEvents: JSON.parse(JSON.stringify(events)) });
    assert.doesNotMatch(html, /正在执行当前步骤|<div class="process-progress"><\/div>/);
    assert.match(html, /工具调用 · 2 次/);
    assert.ok(html.indexOf('data-tool-call="a"') < html.indexOf('data-tool-call="b"'));
    assert.match(html, /process-tool-status[^>]*title="已完成"/);
  }
});

test('process prose has no boundary blank lines before tools during streaming or history replay', () => {
  for (const type of ['assistant.streaming', 'assistant.committed']) {
    const events = [event(1, type, { content: '\n\n先检查资料\n\n保留正文分段\r\n\r\n' }), event(2, 'tool.dispatched', { toolCallId: 'a', toolName: 'read_file' })];
    for (const replayed of [events, JSON.parse(JSON.stringify(events))]) {
      const html = view(message({ detailEvents: replayed }));
      assert.match(html, /<div class="process-text md"><p>先检查资料<\/p>\s*<p>保留正文分段<\/p>\s*<\/div><details class="process-tool-group"/);
      assert.equal(replayed[0].data.content, events[0].data.content);
    }
  }
});

test('Multi Runtime renders partial and replayed Markdown without reparsing unchanged process segments', () => {
  const prefix = '## 路线\n\n| 项目 | 数据 |';
  const table = prefix + '\n| --- | --- |\n| 距离 | **3957 公里** |';
  const events = [event(1, 'assistant.committed', { content: '先查询。' }),
    event(2, 'tool.dispatched', { toolCallId: 'route', toolName: 'map_route' }),
    event(3, 'assistant.streaming', { content: prefix })];
  const turn = message({ detailEvents: events });
  assert.match(view(turn), /<h2>路线<\/h2>/);
  assert.doesNotMatch(view(turn), /<table>/);
  const calls = [];
  const options = { cacheOwner: turn, renderMarkdown(text, options) {
    calls.push(text);
    return renderMarkdown(text, options);
  } };
  renderProcess({ ...turn, events }, {}, {}, true, {}, undefined, options);
  events.push(event(4, 'assistant.streaming', { content: table }));
  assert.match(renderProcess({ ...turn, events }, {}, {}, true, {}, undefined, options), /<table>[\s\S]*<strong>3957 公里<\/strong>/);
  assert.deepEqual(calls, ['先查询。', prefix, table]);
  assert.match(view({ ...turn, status: 'completed', processOpen: true, text: '正式交付。' }), /<table>[\s\S]*正式交付。/);
});

test('Multi Runtime collapsed tool summary refreshes from replayed live events and stops on termination', () => {
  const turn = message();
  const summary = () => view(turn).match(/data-tool-group="1"[^>]*><summary>(.*?)<\/summary>/)[1];
  replayAssistantEvents(turn, [event(1, 'tool.dispatched', { toolCallId: 'a', toolName: 'amap_route' })]);
  assert.match(summary(), /process-tool-activity running[\s\S]*执行中[\s\S]*amap_route/);
  replayAssistantEvents(turn, [event(2, 'tool.completed', { toolCallId: 'a' }), event(3, 'tool.dispatched', { toolCallId: 'b', toolName: 'search_routes' })]);
  assert.match(summary(), /执行中[\s\S]*search_routes[\s\S]*工具调用 · 2 次/);
  assert.doesNotMatch(summary(), /amap_route/);
  replayAssistantEvents(turn, [event(4, 'run.failed', { message: '服务中断' })]);
  assert.match(summary(), /工具调用 · 2 次 · 1 次未确认完成/);
  assert.match(summary(), /process-tool-activity unfinished[\s\S]*未确认完成[\s\S]*search_routes/);
});

test('Multi Runtime completed history counts unsuccessful calls and keeps errors and outputs in details', () => {
  const events = [
    event(1, 'tool.completed', { toolCallId: 'ok', toolName: 'read', result: 'source evidence' }),
    event(2, 'tool.rejected', { toolCallId: 'rejected', toolName: 'write', reason: 'permission <denied>', result: 'rejection evidence' }),
    event(3, 'tool.failed', { toolCallId: 'failed', toolName: 'verify', error: 'network unavailable', result: 'partial output' }),
    event(4, 'run.completed', { output: '持久化回答' }),
  ];
  for (const replayed of [events, JSON.parse(JSON.stringify(events))]) {
    const before = structuredClone(replayed);
    const turn = message({ processOpen: true });
    replayAssistantEvents(turn, replayed);
    const html = view(turn);
    const summary = html.match(/data-tool-group="1"[^>]*><summary>(.*?)<\/summary>/)[1];
    assert.match(summary, /工具调用 · 3 次 · 2 次未成功/);
    assert.match(summary, /role="status" aria-live="polite" aria-atomic="true"/);
    assert.match(summary, /process-tool-activity failed[\s\S]*失败[\s\S]*verify/);
    assert.doesNotMatch(summary, /network/);
    assert.match(html, /process-tool-call rejected[\s\S]*调用被拒绝[\s\S]*rejection evidence[\s\S]*permission &lt;denied&gt; · #2/);
    assert.match(html, /process-tool-call failed[\s\S]*调用未成功[\s\S]*partial output[\s\S]*network unavailable · #3/);
    assert.match(html, /assistant-state completed/);
    assert.equal(turn.status, 'completed');
    assert.deepEqual(visibleToolCalls(replayed, turn.status).map(call => call.status), ['completed', 'rejected', 'failed']);
    assert.deepEqual(replayed, before);
  }
});

test('Multi Runtime replay keeps parallel work active and distinguishes interrupted from cancelled calls', () => {
  const turn = message({ processOpen: true });
  replayAssistantEvents(turn, [
    event(1, 'tool.dispatched', { toolCallId: 'active', toolName: 'read_source' }),
    event(2, 'tool.planned', { toolCallId: 'queued', toolName: 'verify_source' }),
    event(3, 'tool.failed', { toolCallId: 'bad', error: 'raw failure' }),
  ]);
  const summary = html => html.match(/data-tool-group="1"[^>]*><summary>(.*?)<\/summary>/)[1];
  assert.match(summary(view(turn)), /process-tool-activity running[\s\S]*执行中[\s\S]*read_source/);
  for (const status of ['failed', 'cancelled']) {
    const restored = message({ processOpen: true });
    replayAssistantEvents(restored, JSON.parse(JSON.stringify([...turn.events, event(4, `run.${status}`)])));
    const html = view(restored);
    assert.match(summary(html), status === 'cancelled' ? /工具调用 · 3 次 · 1 次未成功 · 2 次已取消/ : /工具调用 · 3 次 · 1 次未成功 · 2 次未确认完成/);
    assert.match(html, status === 'cancelled' ? /process-tool-call cancelled[\s\S]*已取消/ : /process-tool-call unfinished[\s\S]*未确认完成/);
    assert.match(html, new RegExp(`assistant-state ${status}`));
    assert.match(summary(html), /process-tool-activity failed[\s\S]*失败[\s\S]*工具/);
    assert.doesNotMatch(html, /process-tool-activity running|已恢复|已解决/);
    assert.equal(restored.status, status);
  }
});

test('tool purposes survive stripped execution arguments, parallel completion and history replay', () => {
  const args = purpose => ({ path: 'source.pdf', _agentloopContext: { decision: {
    purpose, target: 'private-target', progress: 'private-progress', remaining: 'private-remaining', evidence: ['@e1'], disposition: 'carry',
  } } });
  const events = [
    event(1, 'assistant.tool_call.committed', { toolCallId: 'a', name: 'materialize', arguments: args('获取可合并的原始 PDF') }),
    event(2, 'tool.planned', { toolCallId: 'a', toolName: 'materialize', arguments: { path: 'source.pdf' } }),
    event(3, 'tool.dispatched', { toolCallId: 'a' }),
    event(4, 'assistant.tool_call.committed', { toolCallId: 'b', name: 'inspect', arguments: args('核对页数 <script>alert(1)</script>') }),
    event(5, 'tool.dispatched', { toolCallId: 'b' }),
    event(6, 'tool.completed', { toolCallId: 'b' }),
  ];
  for (const replayed of [events, JSON.parse(JSON.stringify(events))]) {
    const turn = message({ detailEvents: replayed });
    const html = view(turn);
    const summary = html.match(/data-tool-group="1"[^>]*><summary>(.*?)<\/summary>/)[1];
    assert.match(summary, /执行中[\s\S]*获取可合并的原始 PDF/);
    assert.doesNotMatch(summary, /核对页数/);
    assert.match(html, /process-tool-title[^>]*>获取可合并的原始 PDF<\/span>/);
    assert.match(html, /核对页数 &lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.doesNotMatch(html, /private-target|private-progress|private-remaining|_agentloopContext|<script>/);
    assert.match(html, /process-tool-detail-label">工具<\/div><pre>materialize<\/pre>/);
    assert.match(html, /source.pdf/);
    assert.equal(visibleToolCalls(replayed)[0].purpose, '获取可合并的原始 PDF');
    assert.deepEqual(replayed, events, 'rendering never mutates persisted evidence');
    const cancelled = view({ ...turn, status: 'cancelled' });
    assert.match(cancelled, /process-tool-call cancelled[\s\S]*获取可合并的原始 PDF[\s\S]*已取消/);
    assert.doesNotMatch(cancelled, /process-tool-activity running/);
  }
});

test('public batch purposes label only matching calls without creating or completing rows', () => {
  const entry = (id, purpose) => ({ id, name: 'computer_run_command', arguments: { _agentloopContext: { decision: { purpose } } } });
  const events = [
    event(1, 'assistant.committed', { toolCalls: [entry('cmd', '核对每份 PDF 的页数'), entry('unused', '未执行的提案')] }),
    event(2, 'assistant.committed', { responseVisibility: 'internal', toolCalls: [entry('cmd', '内部说明')] }),
    event(3, 'tool.planned', { toolCallId: 'cmd', toolName: 'computer_run_command', arguments: { command: 'python3', args: ['-c', 'print(123)'] } }),
    event(4, 'tool.dispatched', { toolCallId: 'cmd' }),
  ];
  const turn = message();
  replayAssistantEvents(turn, events);
  for (const current of [turn, JSON.parse(JSON.stringify(turn))]) {
    const html = view(current);
    assert.match(html, /data-tool-group="3"><summary>.*执行中.*>核对每份 PDF 的页数<.*工具调用 · 1 次/);
    assert.match(html, /process-tool-title[^>]*>核对每份 PDF 的页数</);
    assert.match(html, /\$ python3 -c print\(123\)/);
    assert.doesNotMatch(html, /内部说明|未执行的提案|_agentloopContext|已完成/);
  }
});

test('Multi Runtime uses concise action labels without inventing a purpose or exposing parameters in summaries', () => {
  const events = [
    event(1, 'tool.planned', { toolCallId: 'a', toolName: 'load_skill', arguments: { name: 'pdf' } }),
    event(2, 'tool.planned', { toolCallId: 'b', toolName: 'computer_run_command', arguments: { command: 'python3', args: ['-c', 'print(123)'] } }),
    event(3, 'tool.planned', { toolCallId: 'c', toolName: 'mcp_custom_lookup', arguments: { query: 'private-query' } }),
    event(4, 'tool.planned', { toolCallId: 'd', toolName: 'verify_artifact_acceptance', arguments: { artifactPath: 'out/第三部分<1>.pdf' } }),
    event(5, 'tool.dispatched', { toolCallId: 'd' }),
  ];
  const html = view(message({ detailEvents: events }));
  const titles = [...html.matchAll(/class="process-tool-(?:activity-name|title)"[^>]*>([^<]*)</g)].map(match => match[1]);
  assert.deepEqual(titles, ['检查交付文件 第三部分&lt;1&gt;.pdf', '加载技能 pdf', '运行 Python 程序', '调用外部服务', '检查交付文件 第三部分&lt;1&gt;.pdf']);
  assert.doesNotMatch(html, /调用目的|<1>/);
  assert.match(html, /<pre>\$ python3 -c print\(123\)<\/pre>/);
  assert.match(html, /private-query/);
  assert.match(html, /<small>正在使用工具<\/small>/);
});

test('missing or malformed purpose keeps legacy labels and hydrated evidence can supply a purpose', () => {
  for (const purpose of [undefined, null, '', '  ', 42, { text: 'invalid' }]) {
    const events = [event(1, 'tool.planned', { toolCallId: 'a', toolName: 'legacy_tool', arguments: { path: 'source.pdf', _agentloopContext: { decision: { purpose } } } })];
    const html = renderProcess({ status: 'running', events });
    assert.match(html, /process-tool-activity-name[^>]*>legacy_tool<\/span>/);
    assert.match(html, /legacy_tool · path=source.pdf/);
    assert.doesNotMatch(html, /_agentloopContext|调用目的/);
    const hydrated = renderProcess({ status: 'running', events, toolEvidence: { a: { arguments: { path: 'source.pdf', _agentloopContext: { decision: { purpose: '读取完整 PDF' } } } } } });
    assert.match(hydrated, /process-tool-activity-name[^>]*>读取完整 PDF<\/span>/);
    assert.match(hydrated, /process-tool-title[^>]*>读取完整 PDF<\/span>/);
    assert.doesNotMatch(hydrated, /_agentloopContext/);
  }
  const delegated = visibleToolCalls([event(1, 'tool.planned', { toolCallId: 'a', toolName: 'delegate', arguments: { command: 'python3' }, invocationArguments: { _agentloopContext: { decision: { purpose: '合并文档' } } } })]);
  assert.equal(delegated[0].purpose, '合并文档');
});

test('terminal answer collapses process and excludes stage files from counts and expansion', () => {
  const artifacts = Array.from({ length: 6 }, (_, i) => ({ id: `f${i}`, name: `f${i}.txt`, bytes: i, role: i >= 2 ? 'final' : 'process', verification: { delivery: i >= 2 ? 'committed' : 'uncommitted' } }));
  const turn = message({ status: 'completed', text: '最终回答', artifacts, detailEvents: [event(1, 'assistant.committed', { content: '处理过程' })] });
  const html = view(turn);
  assert.match(html, /data-process-toggle="turn" aria-expanded="false"/);
  assert.match(html, /class="process-text" hidden/);
  assert.equal(html.split('最终回答').length - 1, 1);
  assert.deepEqual([...html.matchAll(/data-artifact-card="([^"]+)"/g)].map(match => match[1]), ['f2', 'f3', 'f4']);
  assert.match(html, /本轮产物<\/strong><small>4 个文件/);
  assert.match(html, /展开其余 1 个文件/);
  const expanded = view({ ...turn, artifactsExpanded: true });
  assert.deepEqual([...expanded.matchAll(/data-artifact-card="([^"]+)"/g)].map(match => match[1]), ['f2', 'f3', 'f4', 'f5']);
  assert.doesNotMatch(expanded, /阶段产物|f0.txt|f1.txt/);
  assert.doesNotMatch(view({ ...turn, status: 'running' }), /data-artifact-card=/);
  for (const status of ['failed', 'cancelled']) {
    const stopped = view({ ...turn, status });
    assert.match(stopped, /data-artifact-card="f2"/);
    assert.doesNotMatch(stopped, /<span>最终产物<\/span>|class="artifact-role final">已交付/);
  }
});

test('stage files never create a section or appear beside a registered file', () => {
  const stage = { id: 'stage', name: 'route.json', role: 'process', bytes: 1 };
  const draft = { ...stage, id: 'draft', role: 'final', verification: { delivery: 'uncommitted' } };
  const map = { id: 'map', name: 'map.svg', role: 'process', bytes: 2, registration: { status: 'registered' } };
  for (const status of ['completed', 'failed', 'cancelled']) {
    const turn = message({ status, artifacts: [stage, draft] });
    assert.doesNotMatch(view(turn), /本轮产物|route.json|inline-artifacts/);
    const html = view({ ...turn, artifacts: [stage, map] });
    assert.match(html, /本轮产物<\/strong><small>1 个文件/);
    assert.doesNotMatch(html, /inline-artifacts-head/);
    assert.equal(html.match(/1 个文件/g)?.length, 1);
    assert.ok(html.includes('1 个文件</small></span></div><div class="desktop-artifact-list"'));
    assert.match(html, /data-artifact-download="map"/);
    assert.doesNotMatch(html, /route.json|data-artifacts-toggle/);
  }
});

test('HIL is inline in its own assistant turn and requires explicit choice and rejection reason', () => {
  const html = view(message({ humanLoop: { id: 'question', revision: 3, status: 'open', title: '请确认', prompt: '是否继续', rationale: '需要授权', responseSchema: { type: 'confirm', acceptLabel: '同意', rejectLabel: '拒绝', requireReasonOnReject: true } } }));
  assert.match(html, /<form class="human-loop"/);
  assert.match(html, /data-request-revision="3"/);
  assert.match(html, /拒绝时必填/);
  assert.doesNotMatch(html, / checked|role="dialog"|human-loop-panel/);
});

test('history replay restores all event positions and Plan state beyond bounded browser cache', async () => {
  const events = [event(1, 'plan.admitted', { steps: [{ id: 'first', objective: '检查源文件', status: 'pending' }] }), event(2, 'plan.step.started', { stepId: 'first' }), event(3, 'assistant.committed', { content: '早期文字' }), ...Array.from({ length: 240 }, (_, i) => event(i + 4, 'model.request.started', { phase: 'execution' })), event(244, 'plan.step.completed', { stepId: 'first' }), event(245, 'run.completed', { output: '持久化回答' })];
  const replay = runInNewContext(`(${code('async function replayPersistedRunEvents(', '\nasync function hydrateCommandEvidence').trim()})`, {
    api: '/api', fetch: async url => { assert.equal(url, '/api/v1/assignments/assignment/events?afterSeq=0'); return { ok: true, json: async () => ({ events }) }; },
    replayAssistantEvents, completeAssistantMessage: () => {},
    setVolatile: (target, key, value) => Object.defineProperty(target, key, { value, configurable: true, writable: true }),
    mergeDetailEvents: (current = [], incoming = []) => [...new Map([...current, ...incoming].map(event => [event.seq, event])).values()].sort((a, b) => a.seq - b.seq),
  });
  const turn = message({ assignmentId: 'assignment' });
  assert.equal(await replay(turn, 'tenant', 'user'), true);
  assert.equal(turn.events.length, 160);
  assert.equal(turn.detailEvents.length, 245);
  assert.equal(turn.plan[0].status, 'completed');
  assert.equal(turn.status, 'completed');
  assert.equal(turn.text, '持久化回答');
  assert.match(view(turn), /早期文字/);
});

test('internal model responses never replace user-facing state or reasoning', () => {
  const turn = message({ text: '公开内容', reasoning: '公开思考' });
  replayAssistantEvents(turn, [event(1, 'assistant.streaming', { content: '内部内容', reasoning: '内部思考', responseVisibility: 'internal' })]);
  assert.equal(turn.text, '公开内容'); assert.equal(turn.reasoning, '公开思考');
  assert.equal(visibleToolCalls([event(1, 'tool.dispatched', { toolCallId: 'call' })], 'cancelled')[0].status, 'cancelled');
});


test('current steps render as ordinary process prose before tools without step controls', () => {
  const objective = '生成 <HTML> 周报并保存';
  const steps = [{ id: 'report', objective, status: 'pending' }];
  const events = [event(1, 'planning.started'), event(2, 'plan.admitted', { steps }), event(3, 'plan.step.started', { stepId: 'report' }), event(4, 'tool.dispatched', { toolCallId: 'write', toolName: 'write_file' })];
  const cloud = message({ rounds: [{ roundNumber: 1 }] });
  replayAssistantEvents(cloud, events);
  for (const html of [view(cloud)]) {
    assert.equal((html.match(/data-process-plan/g) || []).length, 1);
    assert.match(html, /生成 &lt;HTML&gt; 周报并保存/);
    assert.match(html, /class="process-text md" data-process-plan><p>生成 &lt;HTML&gt; 周报并保存<\/p><\/div>/);
  assert.doesNotMatch(html, /inline-plan-steps|step-dot|live-step-toggle|<b>01/);
    assert.ok(html.indexOf('data-process-plan') < html.indexOf('data-tool-group='));
    assert.doesNotMatch(html, /执行计划已确认，准备开始处理/);
    assert.doesNotMatch(html, /round-history|目标循环/);

  }
  for (const html of [view({ ...cloud, planOpen: false })]) {
    assert.match(html, /data-process-plan/);
    assert.doesNotMatch(html, /live-step-toggle|step-dot|inline-plan-steps/);
  }
  // Restored snapshots need the same visible plan even if admission was pruned.
  cloud.events = events.slice(2);
  for (const html of [view(cloud)]) {
    assert.match(html, /生成 &lt;HTML&gt; 周报并保存/);
    assert.ok(html.indexOf('data-process-plan') < html.indexOf('data-tool-group='));
  }
});
