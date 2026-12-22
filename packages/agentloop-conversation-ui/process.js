// Canonical Desktop conversation process. Host and Router transports stay outside this module.
const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const lines = value => escape(value).replace(/\n/g, '<br>');
const clip = (value, max = 120) => { const text = String(value ?? '').replace(/\s+/g, ' ').trim(); return text.length > max ? `${text.slice(0, max)}…` : text; };
const steerStatus = status => ({ accepted: '已接收，等待处理', processing: '正在处理', applied: '已应用', answered: '已回答', needs_clarification: '需要澄清', unprocessed: '未处理' }[status] || status || '');
function renderSteerMessage(message) {
  return `<div class="steer-message" data-steer-message="${escape(message.id)}"><div class="steer-message-bubble"><div class="steer-message-user">${escape(message.text)}</div><small>${escape(steerStatus(message.status))}</small></div></div>`;
}
const stepLabel = status => ({ completed: '已完成', running: '执行中', failed: '失败', cancelled: '已取消', pending: '待执行', queued: '待执行', rejected: '已拒绝', unfinished: '未确认完成', selected: '已选择', bound: '已绑定' }[status] || '待执行');
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
function toolPurpose(args) {
  const purpose = record(record(record(args)?._agentloopContext)?.decision)?.purpose;
  return typeof purpose === 'string' && purpose.trim() ? purpose.trim() : undefined;
}
function domainArguments(args) {
  const { _agentloopContext: _context, ...parameters } = record(args) || {};
  return parameters;
}

const toolEvents = new Set(['tool.planned', 'assistant.tool_call.committed', 'tool.dispatched', 'tool.effect_pending', 'tool.completed', 'tool.failed', 'tool.rejected']);

export function visibleToolCalls(events, runStatus) {
  const calls = new Map();
  const committedPurposes = new Map();
  for (const event of events) {
    const data = event.data || {}; const id = data.toolCallId;
    if (data.responseVisibility === 'internal') continue;
    // A batch checkpoint can be the only public record of the original
    // arguments. It supplies labels, never rows or execution status.
    if (event.type === 'assistant.committed' && Array.isArray(data.toolCalls)) {
      for (const entry of data.toolCalls) {
        const purpose = toolPurpose(entry?.arguments);
        if (entry?.id && purpose) committedPurposes.set(entry.id, purpose);
      }
      continue;
    }
    if (!id || !toolEvents.has(event.type)) continue;
    const call = calls.get(id) || { id, name: data.toolName || data.name || '工具', status: 'queued', arguments: {} };
    call.seq = event.seq;
    if (data.toolName || data.name) call.name = data.toolName || data.name;
    // Committed native arguments carry the purpose; planned/delegated arguments
    // may already have the Runtime envelope stripped. Keep it on this call only.
    const purpose = toolPurpose(data.invocationArguments) || toolPurpose(data.arguments);
    if (purpose) call.purpose = purpose;
    if (data.arguments && typeof data.arguments === 'object') call.arguments = data.arguments;
    if (event.type === 'tool.completed') call.status = 'completed';
    else if (event.type === 'tool.failed') call.status = 'failed';
    else if (event.type === 'tool.rejected') call.status = 'rejected';
    else if (['tool.dispatched', 'tool.effect_pending'].includes(event.type)) call.status = 'running';
    if (event.type === 'tool.failed') call.error = data.error;
    if (event.type === 'tool.rejected') call.error = data.reason;
    if (data.result !== undefined) call.result = data.result;
    if (event.type === 'tool.completed') {
      let result = data.result;
      if (typeof result === 'string') { try { result = JSON.parse(result); } catch { result = undefined; } }
      if (Number.isFinite(result?.exitCode)) call.exitCode = result.exitCode;
      if (data.isError === true) { call.status = 'failed'; call.error = '工具返回错误'; }
    }
    calls.set(id, call);
  }
  for (const [id, purpose] of committedPurposes) {
    const call = calls.get(id);
    if (call) call.purpose ??= purpose;
  }
  return [...calls.values()].map(call => ({ ...call, status: runStatus === 'cancelled' && ['queued', 'running'].includes(call.status) ? 'cancelled' : call.status }));
}

function toolRow(call, open = false, evidence = {}, runStatus) {
  // Preserve the event status; only the presentation of an unconfirmed call
  // changes once the Run is no longer executing.
  const status = runStatus !== 'running' && ['queued', 'running'].includes(call.status) ? 'unfinished' : call.status;
  const command = typeof call.arguments.command === 'string' ? [call.arguments.command, ...(Array.isArray(call.arguments.args) ? call.arguments.args : [])].join(' ') : undefined;
  const title = call.label || command || [call.name, ...Object.entries(call.arguments)
    .filter(([key]) => !['input', 'content', 'body'].includes(key))
    .map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`)].join(' · ');
  const result = call.error || (status === 'completed' && call.exitCode !== undefined ? `已完成 · 退出码 ${call.exitCode}` : stepLabel(status));
  const summaryResult = status === 'failed' ? '调用未成功' : status === 'rejected' ? '调用被拒绝' : result;
  const format = value => typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  let output = call.result;
  if (typeof output === 'string') { try { output = JSON.parse(output); } catch { /* Plain text results stay verbatim. */ } }
  if (typeof evidence.stdout === 'string' || typeof evidence.stderr === 'string') output = {
    ...(output && typeof output === 'object' ? output : {}),
    ...(typeof evidence.stdout === 'string' ? { stdout: evidence.stdout } : {}),
    ...(typeof evidence.stderr === 'string' ? { stderr: evidence.stderr } : {}),
  };
  const streams = output && typeof output === 'object' && (typeof output.stdout === 'string' || typeof output.stderr === 'string');
  const section = (label, text) => `<section><div class="process-tool-detail-label">${label}</div><pre>${escape(text)}</pre></section>`;
  const outputDetail = streams ? ['stdout', 'stderr'].filter(key => output[key]).map(key => section(key, output[key])).join('') : output !== undefined ? section('输出', format(output)) : '';
  return `<details class="process-tool-call ${escape(status)}" data-tool-call="${escape(call.id)}"${open ? ' open' : ''}><summary><span class="process-tool-icon" aria-hidden="true">${command ? '›_' : '↗'}</span><span class="process-tool-title" title="${escape(title)}">${escape(title)}</span><small class="process-tool-status" title="${escape(summaryResult)}">${escape(clip(summaryResult, 80))}</small></summary><div class="process-tool-detail">${call.purpose ? section('调用目的', call.purpose) : ''}${section('工具', call.name)}${command ? section('Shell', `$ ${command}`) : ''}${section('参数', format(call.arguments))}${outputDetail}${section('结果', `${result} · #${call.seq}`)}</div></details>`;
}

function toolGroupSummary(calls, runStatus) {
  // A later completion from a parallel call must not hide work still running.
  const running = runStatus === 'running' ? calls.filter(call => call.status === 'running') : [];
  const queued = runStatus === 'running' ? calls.filter(call => call.status === 'queued') : [];
  const candidates = running.length ? running : queued.length ? queued : calls;
  const latest = candidates.reduce((current, call) => call.seq > current.seq ? call : current);
  const status = runStatus !== 'running' && ['queued', 'running'].includes(latest.status) ? 'unfinished' : latest.status;
  const hasActiveCalls = running.length > 0 || queued.length > 0;
  const label = `${stepLabel(status)}${running.length > 1 ? `（${running.length} 项）` : ''}`;
  const unsuccessful = hasActiveCalls ? 0 : calls.filter(call => ['failed', 'rejected'].includes(call.status)).length;
  const unfinished = hasActiveCalls ? 0 : calls.filter(call => ['queued', 'running'].includes(call.status)).length;
  const cancelled = hasActiveCalls ? 0 : calls.filter(call => call.status === 'cancelled').length;
  const counts = [`工具调用 · ${calls.length} 次`, ...(unsuccessful ? [`${unsuccessful} 次未成功`] : []), ...(unfinished ? [`${unfinished} 次未确认完成`] : []), ...(cancelled ? [`${cancelled} 次已取消`] : [])].join(' · ');
  const tooltip = latest.label ? `${latest.label} · ${latest.name}` : latest.name;
  return `<span class="process-tool-activity ${escape(status)}" role="status" aria-live="polite" aria-atomic="true"><span class="process-tool-activity-dot" aria-hidden="true"></span><span class="process-tool-activity-label">${escape(label)}</span><span class="process-tool-activity-name" title="${escape(tooltip)}">${escape(latest.label || latest.name)}</span></span><span class="process-tool-count${unsuccessful || unfinished || cancelled ? ' warning' : ''}">${escape(counts)}</span>`;
}
const processMarkdownCache = new WeakMap();

// Streaming content is a cumulative snapshot until it is committed. Keep each
// committed segment in event order instead of replacing it with the next one.
export function renderProcess(turn, openTools = {}, openProtocol = {}, processOpen = true, openToolDetails = {}, liveProgressForEvent = () => undefined, { renderMarkdown, cacheOwner = turn, planContent = '', fallbackToolLabel } = {}) {
  const renderProse = processOpen && renderMarkdown;
  const previous = renderProse ? processMarkdownCache.get(cacheOwner) : undefined;
  const previousSegments = previous?.renderer === renderProse ? previous?.segments : undefined;
  const renderedSegments = renderProse ? new Map() : undefined;
  if (renderedSegments) processMarkdownCache.set(cacheOwner, { renderer: renderProse, segments: renderedSegments });

  const items = [];
  const tools = new Map(visibleToolCalls(turn.events, turn.status).map(call => {
    const args = turn.toolEvidence?.[call.id]?.arguments || call.arguments;
    const purpose = call.purpose || toolPurpose(args);
    const parameters = domainArguments(args);
    const label = purpose || fallbackToolLabel?.(call.name, parameters);
    return [call.id, { ...call, arguments: parameters, purpose, label }];
  }));
  const shownTools = new Set(); let segment; let previousContent = ''; let segmentPrefix = '';
  const messages = new Map((turn.inputMessages || []).map(message => [message.id, message]));
  const shownMessages = new Set();
  // The current plan has one display position, at its latest admission. Old
  // persisted projections may retain the plan without retaining that event.
  const admission = turn.events.findLast(event => event.type === 'plan.admitted' && event.data?.responseVisibility !== 'internal');
  if (planContent && !admission) items.push({ kind: 'plan' });
  for (const event of turn.events) {
    const data = event.data || {};
    if (event.type === 'run.input.accepted' && data.message) {
      segment = undefined; segmentPrefix = previousContent;
      items.push({ kind: 'steer', message: messages.get(data.message.id) || data.message });
      shownMessages.add(data.message.id);
      continue;
    }
    if (event.type === 'run.input.decided' && data.message) {
      const explanation = data.message.decision?.explanation || data.message.decision?.reason;
      if (explanation) { segment = undefined; segmentPrefix = previousContent; items.push({ kind: 'steer-decision', text: explanation }); }
      continue;
    }
    if (data.responseVisibility === 'internal') continue;
    if (planContent && event.type === 'plan.admitted') {
      segment = undefined; segmentPrefix = previousContent;
      if (event === admission) {
        if (items.at(-1)?.kind === 'progress') items.pop();
        items.push({ kind: 'plan' });
      }
      continue;
    }
    if (event.type === 'assistant.streaming' || event.type === 'assistant.committed') {
      if (typeof data.content === 'string') {
        const content = data.content;
        if (!content.startsWith(segmentPrefix)) segmentPrefix = '';
        const visible = content.slice(segmentPrefix.length);
        if (visible.trim()) {
          if (!segment) { segment = { kind: 'text', text: '', seq: event.seq }; items.push(segment); }
          segment.text = visible;
        }
        previousContent = content;
      }
      if (event.type === 'assistant.committed') { segment = undefined; previousContent = ''; segmentPrefix = ''; }
      continue;
    }
    const projected = toolEvents.has(event.type) ? tools.get(data.toolCallId) : undefined;
    // Each call occupies its first event position and reflects its latest state.
    // All lifecycle events remain available in the persisted Run history.
    if (projected && shownTools.has(projected.id)) continue;
    const label = projected ? undefined : liveProgressForEvent(event);
    // Technical events advance the footer, but do not interrupt the readable
    // transcript or split cumulative model text into separate paragraphs.
    if (!projected && !label) continue;
    // A subsequent snapshot may still belong to the same model response.
    // Only append its new suffix after an intervening visible event.
    segment = undefined; segmentPrefix = previousContent;
    if (projected) {
      shownTools.add(projected.id);
      items.push({ kind: 'tool', call: projected, seq: event.seq });
      continue;
    }
    // Consecutive progress events describe the same stretch of work. Show its
    // latest state in place while retaining every event in the Run history.
    const last = items.at(-1);
    const toolContinuation = event.type === 'model.request.started' && !['conversation_turn_resolver', 'first_decision'].includes(data.purpose) && !['planning', 'assessment'].includes(data.phase);
    if (last?.kind === 'progress') { last.text = label; last.seq = event.seq; last.toolContinuation = toolContinuation; }
    else items.push({ kind: 'progress', text: label, seq: event.seq, toolContinuation });
  }
  // A submit acknowledgement can arrive before its persisted event is polled.
  for (const message of messages.values()) if (!shownMessages.has(message.id)) items.push({ kind: 'steer', message });
  if (!items.length && turn.text && turn.status === 'running') items.push({ kind: 'text', text: turn.text });
  const groups = [];
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    const last = groups.at(-1);
    if (item.kind === 'progress' && item.toolContinuation && last?.kind === 'tools' && items[index + 1]?.kind === 'tool') last.entries.push(item);
    else if (item.kind === 'tool' && last?.kind === 'tools') { last.calls.push(item.call); last.entries.push(item); }
    else if (item.kind === 'tool') groups.push({ kind: 'tools', calls: [item.call], entries: [item], seq: item.seq });
    else groups.push(item);
  }
  return groups.map(item => {
    if (item.kind === 'steer') return renderSteerMessage(item.message);
    if (item.kind === 'steer-decision') return `<div class="steer-message-decision">${lines(item.text)}</div>`;
    const hidden = processOpen ? '' : ' hidden';
    if (item.kind === 'plan') return `<div class="process-text md" data-process-plan${hidden}>${planContent}</div>`;
    if (item.kind === 'text') {
      // Preserve protocol-shaped model text as evidence, without presenting it
      // as either user-facing prose or an actual structured tool invocation.
      const normalized = item.text.replaceAll('＜', '<').replaceAll('＞', '>').replaceAll('｜', '|');
      const protocol = /<\s*\|+\s*[\w-]+\s*\|+\s*(?:parameter|invoke|calls)\b|<\/?(?:tool_response|tool_calls?)\b/i.test(normalized);
      // Segment spacing belongs to the transcript layout. Model boundary
      // newlines must not add empty rows before the next tool or message.
      // Trim only the prose projection; keep snapshots and protocol evidence.
      if (protocol) return `<details class="process-protocol" data-protocol-seq="${escape(item.seq)}"${openProtocol[item.seq] ? ' open' : ''}${hidden}><summary>模型输出包含工具协议文本</summary><div class="process-protocol-text">${lines(item.text)}</div></details>`;
      if (!renderProse) return `<div class="process-text"${hidden}>${lines(item.text.trim())}</div>`;
      // Keep the indentation of the first content line. Markdown handles trailing blank lines.
      const source = item.text.replace(/^(?:[ \t]*\r?\n)+/u, '');
      const html = renderedSegments.get(source) ?? previousSegments?.get(source) ?? renderProse(source, { breaks: true });
      renderedSegments.set(source, html);
      return `<div class="process-text md">${html}</div>`;
    }
    if (item.kind === 'progress') return `<div class="process-progress"${hidden}>${escape(item.text)}</div>`;
    return `<details class="process-tool-group" data-tool-group="${escape(item.seq)}"${openTools[item.seq] ? ' open' : ''}${hidden}><summary>${toolGroupSummary(item.calls, turn.status)}</summary><div class="process-tool-list">${item.entries.map(entry => entry.kind === 'tool' ? toolRow(entry.call, openToolDetails[entry.call.id], turn.toolEvidence?.[entry.call.id], turn.status) : `<div class="process-progress">${escape(entry.text)}</div>`).join('')}</div></details>`;
  }).join('');
}

const planRevealState = new WeakMap();

// Presentation only: reveal a newly received plan in under a second. Carry the
// clock across card replacement; first mounts (including history) are complete.
export function revealPlan(next, previous, live, scroll) {
  const plan = next.querySelector('[data-process-plan]');
  if (!plan) return;
  // First mounts can still belong to an inert template document. History,
  // terminal and hidden plans are already complete and need no animation clock.
  if (!live || !previous || plan.closest('[hidden]')) return;
  const oldPlan = previous?.querySelector('[data-process-plan]');
  const source = plan.textContent;
  const oldState = oldPlan && planRevealState.get(oldPlan);
  const view = plan.ownerDocument.defaultView;
  const now = view.performance.now();
  const duration = Math.min(850, Math.max(300, Array.from(source).length * 1.5));
  const animate = !view.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const state = animate && oldState?.source === source ? oldState
    : { source, start: animate && oldPlan?.textContent !== source ? now : now - duration, duration };
  planRevealState.set(plan, state);
  if (!animate || now - state.start >= state.duration) return;
  const walker = plan.ownerDocument.createTreeWalker(plan, 4 /* SHOW_TEXT */);
  const nodes = []; let node;
  while ((node = walker.nextNode())) nodes.push({ node, chars: Array.from(node.data) });
  const total = nodes.reduce((sum, item) => sum + item.chars.length, 0);
  function paint(time) {
    const follow = scroll && scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop <= 32;
    let remaining = Math.min(total, Math.floor(total * Math.max(0, time - state.start) / state.duration));
    for (const item of nodes) {
      item.node.data = item.chars.slice(0, remaining).join('');
      remaining = Math.max(0, remaining - item.chars.length);
    }
    if (follow) scroll.scrollTop = Math.max(0, scroll.scrollHeight - scroll.clientHeight);
  }
  paint(now);
  function frame(time) {
    if (!plan.isConnected) return;
    paint(time);
    if (time - state.start < state.duration) view.requestAnimationFrame(frame);
  }
  view.requestAnimationFrame(frame);
}
