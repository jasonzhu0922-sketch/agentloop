import { renderMarkdown } from './markdown.js';
import { assistantMessagePresentation, completedArtifactSummary } from './reference/presentation/assistant-message-presentation.js';
import { isNearBottom, nextScrollTop } from './reference/ui/scroll-follow.js';
import { hasSelectedTextWithin } from './reference/ui/message-selection.js';
import { artifactsVisible } from './turn-projection.js';
import { renderProcess as renderOrderedProcess, revealPlan } from '../../../packages/agentloop-conversation-ui/process.js';
import { installUserMessageFolding } from '../../../packages/agentloop-conversation-ui/user-message.js';
import { liveProgressForEvent } from './reference/projections/assistant-event-projection.js';
import { renderHumanLoop, bindHumanLoop } from './human-loop.js';
const RUNTIME_ICON_ASSETS = Object.freeze({ xuanwu: 'xuanwu-mascot-icon.png', qinglong: 'runtime-qinglong.png', baihu: 'runtime-baihu.png', zhuque: 'runtime-zhuque.png', qilin: 'runtime-qilin.png', taotie: 'runtime-taotie.png', yinglong: 'runtime-yinglong.png', pixiu: 'runtime-pixiu.png' });
const runtimeIconUrl = key => `/assets/${RUNTIME_ICON_ASSETS[key] || RUNTIME_ICON_ASSETS.xuanwu}`;

const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const lines = value => escape(value).replace(/\n/g, '<br>');
const clip = (value, max = 120) => { const text = String(value ?? '').replace(/\s+/g, ' ').trim(); return text.length > max ? `${text.slice(0, max)}…` : text; };
const time = value => Number.isFinite(value) ? new Date(value).toLocaleTimeString('zh-CN', { hour12: false }) : '';
function formatDuration(seconds) {
  if (seconds <= 60) return `${seconds.toFixed(1)} 秒`;
  const tenths = Math.round(seconds * 10);
  return `${Math.floor(tenths / 600)} 分 ${((tenths % 600) / 10).toFixed(1)} 秒`;
}
const copyIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="11" height="12" rx="2"></rect><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"></path></svg>';
function copyButton(kind, disabled = false) { return `<button type="button" class="message-copy" data-copy="${kind}" aria-label="复制${kind === 'user' ? '提问' : '回答'}"${disabled ? ' disabled' : ''}>${copyIcon}</button>`; }
export function renderUser(run) {
  const sources = (run.sources || []).map(source => `<span class="source-chip msg-source-chip">▤ ${escape(source.originalName)}</span>`).join('');
  return `<article class="msg user"><div class="msg-body"><div class="msg-bubble"><div class="msg-role">你</div>${sources ? `<div class="msg-source-row" aria-label="本轮上传文件">${sources}</div>` : ''}<div class="msg-text">${escape(run.input)}</div><div class="message-footer"><div class="message-timing">提问于 ${escape(time(run.createdAt))}</div>${copyButton('user')}</div></div></div></article>`;
}
function renderArtifacts(turn, artifacts, expanded = false) {
  if (!artifacts.length) return '';
  const visible = expanded ? artifacts : artifacts.slice(0, 3);
  const cards = `<div class="desktop-artifact-list" id="artifacts-${escape(turn.id)}">${visible.map(item => {
    const download = `/api/runs/${encodeURIComponent(turn.id)}/artifacts/${encodeURIComponent(item.id)}/download?runtimeId=${encodeURIComponent(turn.run.runtimeId || 'desktop-default')}`;
    return `<div class="desktop-artifact-row"><button type="button" class="desktop-artifact" data-artifact-id="${escape(item.id)}"><span class="desktop-artifact-icon" aria-hidden="true">▤</span><span class="desktop-artifact-name" title="${escape(item.name)}">${escape(item.title || item.name)}</span><small>${escape(item.bytes)} 字节 · 预览</small></button><a class="desktop-artifact-download" href="${escape(download)}" download="${escape(item.name)}" aria-label="下载 ${escape(item.name)}">下载</a></div>`;
  }).join('')}</div>`;
  const toggle = artifacts.length > 3 ? `<button type="button" class="artifact-list-toggle" data-toggle="artifactsExpanded" aria-expanded="${expanded}" aria-controls="artifacts-${escape(turn.id)}">${expanded ? '收起' : `展开其余 ${artifacts.length - 3} 个文件`}<span aria-hidden="true">⌄</span></button>` : '';
  return `<section class="inline-artifacts" aria-label="本轮产物"><div class="artifact-summary"><span class="artifact-summary-icon" aria-hidden="true">▤</span><span><strong>本轮产物</strong><small>${artifacts.length} 个文件</small></span></div>${cards}${toggle}</section>`;
}
export function renderAssistant(turn, ui = {}) {
  const presentation = assistantMessagePresentation(turn.status); const live = presentation.isLive;
  const artifacts = artifactsVisible(turn) ? turn.artifacts.filter(item =>
    item.verification?.delivery !== 'uncommitted' && (item.registration?.status === 'registered' || item.role === 'final')) : [];
  const planContent = turn.plan.map(step => `<p>${lines(step.objective || step.id)}</p>`).join('');
  const reasoning = live && turn.reasoning ? `<details class="live-reasoning"${ui.reasoning !== false ? ' open' : ''}><summary>模型思考</summary><div class="reasoning-body">${lines(turn.reasoning)}</div></details>` : '';
  let output;
  if (turn.status === 'failed') output = turn.partialText?.trim() ? `<div class="partial-result">${renderMarkdown(turn.partialText)}</div>` : `<div class="failure-title">${escape(turn.error || presentation.emptyText)}</div>`;
  else if (!live && turn.text) output = renderMarkdown(turn.text);
  else output = live ? `<div class="live-progress" role="status">${escape(turn.progress || '正在连接本机 Runtime')}</div>` : `<span class="terminal-empty">${escape((turn.status === 'completed' ? completedArtifactSummary(artifacts) : '') || presentation.emptyText)}</span>`;
  const humanLoop = live && turn.humanLoop?.status === 'open' ? renderHumanLoop(turn.humanLoop) : '';
  const last = turn.events.at(-1);
  const eventIndicator = !live ? '' : `<span class="live-event-indicator ${live ? 'active' : 'terminal'} ${escape(turn.status)}" data-event-seq="${last?.seq ?? 'pending'}"${live ? ' role="status" aria-live="polite"' : ''}><i class="live-event-pulse" aria-hidden="true"></i><span class="live-event-number">${last ? `#${last.seq}` : '进行中'}</span><small>${escape(last?.type.replaceAll('.', ' ') || '正在连接 Runtime')}</small></span>`;
  const finished = turn.run.finishedAt; const elapsed = Number.isFinite(finished) ? Math.max(0, (finished - turn.run.createdAt) / 1000) : undefined;
  const timing = finished ? `回答结束于 ${time(finished)} · 耗时 ${formatDuration(elapsed)}` : '';
  const heading = turn.humanLoop?.status === 'open' ? '等待你的输入' : live ? escape(presentation.label) : elapsed !== undefined ? `${escape(presentation.label)} · 耗时 ${formatDuration(elapsed)}` : escape(presentation.label);
  const modelName = ui.modelDisplayName || turn.run.modelDisplayName;
  const processOpen = ui.process === undefined ? live : Boolean(ui.process);
  const process = renderOrderedProcess(turn, ui.tools, ui.protocol, processOpen, ui.toolDetails, liveProgressForEvent, { renderMarkdown, planContent });
  return `<article class="msg assistant ${live ? 'live' : 'final'}${ui.selected ? ' selected' : ''}" data-assistant-message="${escape(turn.id)}"><img class="msg-avatar logo-image" src="${runtimeIconUrl(turn.run.runtimeIconKey)}" alt="Runtime"><div class="msg-body"><div class="live-card ${escape(presentation.cardClass)}"><div class="live-head"><span class="assistant-state ${escape(turn.status)}">${presentation.icon || (live ? '<span class="thinking"><i></i><i></i><i></i></span>' : '')}</span><button type="button" class="process-toggle" data-toggle="process" aria-expanded="${processOpen}" aria-controls="process-${escape(turn.id)}">${heading}<span aria-hidden="true">${processOpen ? '⌄' : '›'}</span></button>${modelName ? `<span class="execution-provenance"><span class="execution-provenance-chip model">${escape(modelName)}</span></span>` : ''}</div><div class="execution-process" id="process-${escape(turn.id)}"${!processOpen && !(turn.inputMessages || []).length && !turn.events.some(event => event.type === 'run.input.accepted') ? ' hidden' : ''}>${reasoning ? `<div${processOpen ? '' : ' hidden'}>${reasoning}</div>` : ''}${process || (live ? `<div class="live-progress" role="status">${escape(turn.progress || '正在连接本机 Runtime')}</div>` : '')}</div>${live ? '' : `<div class="live-output-text md">${output}</div>`}${humanLoop}${renderArtifacts(turn, artifacts, ui.artifactsExpanded)}<div class="message-footer event-feedback">${eventIndicator}${timing ? `<div class="message-timing">${escape(timing)}</div>` : ''}${copyButton('assistant', !(turn.text || turn.partialText))}</div></div></div></article>`;
}

// Keyed turn nodes preserve old replies and browser selection. Only an altered
// assistant card is replaced, and each scroll surface follows independently.
export function createConversationView({ container, scroll, onArtifact, onHumanLoopResponse, onHumanLoopUpload, status, modelDisplayName }) {
  installUserMessageFolding(container);
  const mounted = new Map(); let currentTurns = []; let selected; let pending;
  function render(turns = currentTurns, selectedId = selected, forceBottom = false) {
    currentTurns = turns; selected = selectedId;
    const follow = forceBottom || isNearBottom(scroll); const previousTop = scroll.scrollTop;
    const ids = new Set(turns.map(turn => turn.id));
    for (const [id, state] of mounted) if (!ids.has(id)) { state.wrapper.remove(); mounted.delete(id); }
    for (const turn of turns) {
      let state = mounted.get(turn.id);
      if (!state) {
        const wrapper = document.createElement('div'); wrapper.className = 'desktop-turn'; container.insertBefore(wrapper, pending || null);
        state = { wrapper, ui: {}, signature: '' }; mounted.set(turn.id, state);
      }
      if (state.wasLive === true && turn.status !== 'running') state.ui.process = false;
      state.wasLive = turn.status === 'running';
      const modelName = modelDisplayName?.(turn.run.modelKey) || turn.run.modelDisplayName;
      const uiKey = `${turn.id === selectedId}|${state.ui.trace}|${state.ui.reasoning}|${state.ui.process}|${state.ui.artifactsExpanded}`;
      // Like Multi Runtime's live-card hot path, historical Markdown is not
      // reparsed merely because a different Run received another event.
      if (state.lastTurn === turn && state.revision === turn.revision && state.artifacts === turn.artifacts && state.uiKey === uiKey && state.modelName === modelName) continue;
      const user = renderUser(turn.run);
      if (user !== state.userMarkup) {
        const template = document.createElement('template'); template.innerHTML = user;
        const previous = state.wrapper.querySelector('.msg.user');
        if (previous) previous.replaceWith(template.content); else state.wrapper.prepend(template.content);
        state.userMarkup = user;
        state.wrapper.querySelector('[data-copy="user"]').onclick = () => copy(turn.run.input, state.wrapper.querySelector('[data-copy="user"]'));
      }
      const old = state.wrapper.querySelector('.msg.assistant');
      // Native details toggles queue their event. A poll can render before it
      // fires, so read the current DOM before replacing the assistant card.
      for (const [attribute, key] of [['data-tool-group', 'tools'], ['data-tool-call', 'toolDetails']]) {
        for (const details of old?.querySelectorAll(`[${attribute}]`) || []) {
          state.ui[key] ||= {}; state.ui[key][details.getAttribute(attribute)] = details.open;
        }
      }
      const ui = { ...state.ui, modelDisplayName: modelName, selected: turn.id === selectedId };
      const markup = renderAssistant(turn, ui);
      if (old && hasSelectedTextWithin(window.getSelection(), old)) continue;
      state.lastTurn = turn; state.revision = turn.revision; state.artifacts = turn.artifacts; state.uiKey = uiKey; state.modelName = modelName;
      if (markup === state.signature) continue;
      const metrics = ['.live-output-text', '.reasoning-body', '.execution-trace-list'].map(selector => {
        const target = old?.querySelector(selector); return { selector, follow: !target || isNearBottom(target), top: target?.scrollTop || 0 };
      });
      const focused = old?.contains(document.activeElement) ? document.activeElement?.dataset?.toggle : undefined;
      const template = document.createElement('template'); template.innerHTML = markup;
      // Polling, plan toggles and artifact updates must not erase a draft or
      // reset a submitting form. Preserve its DOM only for the same revision.
      const previousForm = old?.querySelector('form[data-human-loop]');
      const nextForm = template.content.querySelector('form[data-human-loop]');
      const sameRequest = previousForm && nextForm && previousForm.dataset.humanLoop === nextForm.dataset.humanLoop && previousForm.dataset.requestRevision === nextForm.dataset.requestRevision;
      const activeInput = sameRequest && previousForm.contains(document.activeElement) ? document.activeElement : undefined;
      if (sameRequest) nextForm.replaceWith(previousForm);
      if (old) old.replaceWith(template.content); else state.wrapper.append(template.content);
      state.signature = markup;
      const card = state.wrapper.querySelector('.msg.assistant');
      revealPlan(card, old, turn.status === 'running', scroll);
      const form = card.querySelector('form[data-human-loop]');
      if (form && !sameRequest) bindHumanLoop(form, turn.humanLoop, (request, value) => onHumanLoopResponse(turn.id, request, value), { uploadFiles: onHumanLoopUpload ? files => onHumanLoopUpload(turn.id, files) : undefined });
      activeInput?.focus({ preventScroll: true });
      for (const metric of metrics) { const target = card.querySelector(metric.selector); if (target) target.scrollTop = nextScrollTop(target, metric.follow, metric.top); }
      for (const button of card.querySelectorAll('[data-toggle]')) button.onclick = () => { state.ui[button.dataset.toggle] = button.dataset.toggle === 'process' ? button.getAttribute('aria-expanded') !== 'true' : !state.ui[button.dataset.toggle]; render(); };
      for (const button of card.querySelectorAll('[data-artifact-id]')) button.onclick = () => onArtifact(turn.id, button.dataset.artifactId);
      const reasoning = card.querySelector('.live-reasoning'); if (reasoning) reasoning.ontoggle = () => { state.ui.reasoning = reasoning.open; };
      for (const details of card.querySelectorAll('[data-tool-group]')) details.ontoggle = () => { state.ui.tools ||= {}; state.ui.tools[details.dataset.toolGroup] = details.open; };
      for (const details of card.querySelectorAll('[data-tool-call]')) details.ontoggle = () => { state.ui.toolDetails ||= {}; state.ui.toolDetails[details.dataset.toolCall] = details.open; };
      for (const details of card.querySelectorAll('[data-protocol-seq]')) details.ontoggle = () => { state.ui.protocol ||= {}; state.ui.protocol[details.dataset.protocolSeq] = details.open; };
      card.querySelector('[data-copy="assistant"]').onclick = event => copy(turn.text || turn.partialText, event.currentTarget);
      if (focused) card.querySelector(`[data-toggle="${focused}"]`)?.focus({ preventScroll: true });
    }
    scroll.scrollTop = nextScrollTop(scroll, follow, previousTop);
  }
  async function copy(text, button) {
    try { await navigator.clipboard.writeText(text || ''); button.classList.add('copied'); button.title = '已复制'; status('已复制消息'); setTimeout(() => { button.classList.remove('copied'); button.title = ''; }, 1500); }
    catch { status('复制失败，请检查浏览器剪贴板权限。', true); }
  }
  document.addEventListener('selectionchange', () => { if (window.getSelection()?.isCollapsed) render(); });
  return { render, clear() { for (const state of mounted.values()) state.wrapper.remove(); mounted.clear(); currentTurns = []; selected = undefined; pending?.remove(); pending = undefined; },
    submitting(input, failed = false) {
      if (!pending) { pending = document.createElement('div'); pending.className = 'desktop-turn submission-pending'; container.append(pending); }
      pending.replaceChildren(); const text = document.createElement('div'); text.className = 'msg-text'; text.textContent = input;
      const hint = document.createElement('p'); hint.className = 'composer-status'; hint.setAttribute('role', 'status'); hint.textContent = failed ? '发送未确认；相同消息重试将复用请求 ID。' : '正在提交到本机 Runtime…'; pending.append(text, hint);
      scroll.scrollTop = scroll.scrollHeight;
    }, submitted() { pending?.remove(); pending = undefined; } };
}
