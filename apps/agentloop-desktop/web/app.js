import { installSettingsPage } from './settings-page.js';
import { connectorCredentialStatus } from './connector-status.js';
import { startDesktopPresence } from './client-presence.js';
import { createBrowserSteerDrafts, createSteerQueueView } from './reference/ui/steer-queue.js';
import { createComposerPreferences } from './composer-preferences.js';
import { createArtifactWorkspace } from './artifact-workspace.js';
import { installCapabilitySettings } from './capability-settings.js';
import { artifactsVisible, createTurn, updateTurn } from './turn-projection.js';
import { readRunUpdate } from './run-polling.js';
import { createConversationView } from './conversation.js';
import { autoResizeComposerInput, resetComposerInput, shouldSubmitComposerOnKeydown } from './reference/ui/composer-input.js';
import { createRuntimePicker } from './runtime-picker.js';
const element = id => document.getElementById(id);
let agentId="general-agent";
let csrf; let conversationId; let activeRun; let pending; let selectedSources = []; let runtimeId; const runtimeNames = new Map(); const runtimeIcons = new Map();
let conversationRuntimeLocked = false; let conversationPersisted = false;
let generation = 0; let selectedRunId; let cancelling = false;
let locked = true; let operationLocked = true; const turns = new Map(); let orderedRunIds = [];
let PENDING_KEY; let ACTIVE_KEY; let preferences; let steerAccount; let steerQueue; let steerScope;
const status = (message, error = false) => { const target = element('status'); target.textContent = message; target.hidden = !message; target.className = `composer-status${error ? ' error' : ''}`; };
function node(tag, className, text) {
  const result = document.createElement(tag); result.className = className;
  if (text !== undefined) result.textContent = text;
  return result;
}
let modelDisplayNames = new Map();
const artifactWorkspace = createArtifactWorkspace({ element, api, onOpen: () => details(true) });
const view = createConversationView({ container: element('transcript'), scroll: element('conversation-scroll'), status,
  modelDisplayName: key => modelDisplayNames.get(key),
  onHumanLoopResponse: respondHumanLoop,
  onHumanLoopUpload: async (id, files) => {
    const run = turns.get(id)?.run;
    if (!run) throw new Error('任务已变化，请重新打开对话');
    const refs = [];
    for (const file of files) {
      if (!file.size || file.size > 4 * 1024 * 1024) throw new Error('附件必须为 1 字节至 4 MiB。');
      const bytes = new Uint8Array(await file.arrayBuffer()); let binary = '';
      for (const byte of bytes) binary += String.fromCharCode(byte);
      const { source } = await api(`/api/sources?runtimeId=${encodeURIComponent(run.runtimeId || 'desktop-default')}`,
        { conversationId: run.conversationId, originalName: file.name, contentBase64: btoa(binary) });
      refs.push(source.id);
    }
    return refs;
  },
  onArtifact(id, artifactId) { selectedRunId = id; renderTurns(); renderDetails(); artifactWorkspace.select(artifactId); } });
function renderTurns(forceBottom = false) {
  element('empty-state').hidden = orderedRunIds.length > 0 || Boolean(pending);
  view.render(orderedRunIds.map(id => turns.get(id)), selectedRunId, forceBottom);
}
function renderDetails() {
  const turn = turns.get(selectedRunId);
  artifactWorkspace.render(turn && !artifactsVisible(turn) ? { ...turn, artifacts: [] } : turn, runtimeId || 'desktop-default',agentId);
}
function details(open) {
  element('details').hidden = !open; element('workspace').classList.toggle('artifact-open', open);
  if (open) artifactWorkspace.activate(); else artifactWorkspace.collapse();
}
function navigation(open) {
  element('sidebar').classList.toggle('navigation-open', open);
  element('navigation-toggle').setAttribute('aria-expanded', String(open));
}
function resetAttachments() { element('attachments').replaceChildren(); element('attachments').hidden = true; }
async function api(path, body) {
  const scoped = /^(\/api\/(?:models|conversations|runs|sources))(?:\/|$)/.test(path) && path !== '/api/conversations' && !path.includes('runtimeId=');
  if (scoped) { const joiner = path.includes('?') ? '&' : '?'; path = `${path}${joiner}runtimeId=${encodeURIComponent(runtimeId || 'desktop-default')}`; }
  if (/^\/api\/(models|conversations|runs|sources)(\/|\?|$)/.test(path) && agentId !== "general-agent" && !path.includes("agentId="))
    path+=(path.includes("?")?"&":"?")+"agentId="+encodeURIComponent(agentId);
  const response = await fetch(path, { method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json', 'X-Desktop-CSRF': csrf ?? '' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const data = await response.json();
  if (!response.ok) {
    if (response.status === 401) { generation++; busy(true); location.replace(location.pathname === '/settings' ? '/login?next=/settings' : '/login'); }
    const error = new Error(data.error || '请求失败'); error.status = response.status; throw error;
  }
  return data;
}
function renderSteerQueue() {
  if (!steerAccount || !conversationId) return;
  const scope = [steerAccount, runtimeId || 'desktop-default', conversationId,agentId];
  const key = JSON.stringify(scope);
  if (key !== steerScope) {
    steerQueue?.dispose();
    steerScope = key;
    steerQueue = createSteerQueueView({ container: element('steer-queue'), drafts: createBrowserSteerDrafts(agentId === 'general-agent' ? scope.slice(0,3) : scope),
      getRunId: () => activeRun,
      submit: async (id, input) => (await api(`/api/runs/${encodeURIComponent(id)}/messages?runtimeId=${encodeURIComponent(scope[1])}&agentId=${encodeURIComponent(scope[3])}`, input)).message,
      read: async id => (await api(`/api/runs/${encodeURIComponent(id)}/messages?runtimeId=${encodeURIComponent(scope[1])}&agentId=${encodeURIComponent(scope[3])}`)).messages,
      onAccepted: messages => { for (const message of messages) { const turn = turns.get(message.runId); if (turn) { turn.inputMessages = [...(turn.inputMessages || []).filter(item => item.id !== message.id), message].sort((a, b) => a.seq - b.seq); turn.revision++; } } renderTurns(true); },
      onMoveToComposer: text => { element('message').value = text; autoResizeComposerInput(element('message')); element('message').focus(); },
      onError: error => status(`Steer 未确认：${error.message}。消息保留在队列中。`, true),
    });
  } else steerQueue.render();
}
function busy(value) {
  operationLocked = value; locked = value || Boolean(activeRun);
  element('send').disabled = value; element('message').disabled = value; element('model').disabled = locked;
  element('cancel').disabled = !activeRun || cancelling; element('cancel').hidden = !activeRun; element('send').hidden = false; element('send').title = activeRun ? '加入待处理队列' : '发送';
  element('file').disabled = locked; element('upload-file').disabled = locked;
  element('new-conversation').disabled = value;
  updateRuntimePicker(); renderSteerQueue();
  for (const checkbox of element('run-connectors').querySelectorAll('input')) checkbox.disabled = locked;
  for (const button of element('conversations').querySelectorAll('button')) button.disabled = value;
}
const runtimePicker = createRuntimePicker({ element, node, onSelect: startRuntimeConversation });
function updateRuntimePicker() {
  const select = element('runtime-select');
  select.disabled = operationLocked || conversationRuntimeLocked;
  const badge = element('runtime-badge-name');
  if (badge) badge.textContent = runtimeNames.get(runtimeId) || runtimeId || '本机 Runtime';
  runtimePicker.update(runtimeId, operationLocked || Boolean(activeRun));
}
function decorateRun(run) {
  if (!run) return run;
  return { ...run, runtimeName: runtimeNames.get(run.runtimeId) || run.runtimeName || run.runtimeId || '本机 Runtime', runtimeIconKey: runtimeIcons.get(run.runtimeId) || run.runtimeIconKey || 'xuanwu' };
}
async function loadRuntimes() {
  const { runtimes } = await api('/api/runtimes');
  runtimeNames.clear(); runtimeIcons.clear(); for (const runtime of runtimes) { runtimeNames.set(runtime.id, runtime.displayName); runtimeIcons.set(runtime.id, runtime.iconKey || 'xuanwu'); }
  const select = element('runtime-select'); select.replaceChildren();
  for (const runtime of runtimes) { const option = node('option', '', `${runtime.displayName} · ${runtime.status}`); option.value = runtime.id; select.append(option); }
  select.value = runtimeId || runtimes[0]?.id || 'desktop-default'; runtimeId = select.value;
  await loadAgents();
  runtimePicker.setRuntimes(runtimes);
  updateRuntimePicker();
  return runtimes;
}
let agentCatalog=[];
async function loadAgents() {
  const id=runtimeId, picker=element("agent-select");
  const {agents}=await api("/api/agents?runtimeId="+encodeURIComponent(id));
  if(id!==runtimeId) return;
  agentCatalog=agents;
  picker.replaceChildren();
  for (const agent of agents) {
    const option = node('option', '', agent.displayName);
    option.value = agent.agentId;
    const scope = agent.capabilities;
    option.title = [agent.runtimeId,agent.agentId,agent.releaseId,agent.storageDomainId,
      scope?.reason ? "授权已改变，请重新加载" : "已加载，运行时复核授权",
      ...(scope?.executor ? ["Node " + (scope.executor.nodeVersion ?? "未知") + " · Python " + (scope.executor.pythonVersion ?? "未知"),
        "已核验驱动（连接另需授权） " + (scope.executor.databaseDrivers.join(", ") || "未知")] : []),
      ...(scope?.mcp ?? []).map(server=>server.key+" · "+server.state+" · "+server.operations.join(", ")),
      ...(scope?.skills ?? []),...Object.values(scope?.unavailable ?? {})].join("\n");
    picker.append(option);
  }
  picker.hidden=agents.length<2;
  picker.value=agentId;
}
element("agent-select").onchange=async event=>{
  if(operationLocked || activeRun || pending) {event.target.value=agentId;status("请先处理当前任务或待确认消息。",true);return;}
  agentId=event.target.value;resetConversation();resetComposerInput(element("message"));
  try {await loadAgents();await loadConnectors();await conversations()} catch(error){status(error.message,true)}
};
function preferenceScope(id) {
  return agentId === 'general-agent' ? id : JSON.stringify([id, agentId]);
}
function restoreConnectors() {
  const selected = new Set(preferences?.connectors(preferenceScope(runtimeId), conversationId) || []);
  for (const checkbox of element('run-connectors').querySelectorAll('input')) checkbox.checked = selected.has(checkbox.value);
}
element('run-connectors').addEventListener('change', () => {
  preferences?.setConnectors(preferenceScope(runtimeId), conversationId, [...element('run-connectors').querySelectorAll('input:checked')].map(input => input.value));
});
element('model').addEventListener('change', () => preferences?.setModel(element('model').value));
async function loadConnectors() {
  const container = element('run-connectors'); container.replaceChildren();
  try {
    const { connections = [], capabilities } = agentCatalog.find(a=>a.agentId===agentId) ?? {};
    if (capabilities?.reason) {status("助手授权已改变，请重新加载实例。",true);return;}
    if (!connections.length) return;
    const title = node('span', 'desktop-connector-title', '本轮授权 Connector'); container.append(title);
    for (const connection of connections.filter(c => c.enabled && c.moduleAvailable)) { const label = node('label', 'desktop-connector-choice'); const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.value = connection.id; checkbox.checked = false; checkbox.disabled = locked; label.title = connectorCredentialStatus(connection); label.append(checkbox, node('span', '', `${connection.displayName}${connection.unavailableReason ? '（凭据待修复）' : ''}`)); container.append(label); }
    restoreConnectors();
  } catch { status('Connector 列表读取失败；本轮不会自动授权连接。', true); }
}
async function conversations() {
  const { conversations } = await api('/api/conversations'); element('conversations').replaceChildren();
  for (const item of conversations) {
    const isCurrent = item.id === conversationId && (!item.runtimeId || item.runtimeId === runtimeId);
    const row = node('div', `session-wrap${isCurrent ? ' active' : ''}`);
    const button = node('button', `session${isCurrent ? ' active' : ''}`); button.type = 'button'; button.disabled = operationLocked;
    const meta = node('span', 'session-meta');
    meta.append(node('span', 'session-runtime', item.runtimeName || item.runtimeId || '本机 Runtime'));
    if (Number.isSafeInteger(item.runCount) && item.runCount >= 0) meta.append(node('span', 'session-turn-count', `${item.runCount} 轮`));
    const body = node('span', 'session-body'); body.append(node('span', 'session-title', item.title), meta);
    const dot = node('span', 'session-dot'); dot.setAttribute('aria-hidden', 'true');
    button.append(dot, body);
    if (isCurrent) element('conversation-title').textContent = item.title;
    button.onclick = () => selectConversation(item.id, item.runtimeId).catch(error => status(error.message, true));
    const remove = node('button', 'session-delete', '×'); remove.type = 'button'; remove.disabled = operationLocked;
    remove.title = '删除会话'; remove.setAttribute('aria-label', `删除会话：${item.title}`);
    remove.onclick = () => deleteConversation(item);
    row.append(button, remove); element('conversations').append(row);
  }
}
async function deleteConversation(item) {
  if (operationLocked || !window.confirm(`确定删除会话「${item.title}」及其历史记录？此操作无法撤销。`)) return;
  busy(true);
  try {
    await api(`/api/conversations/${encodeURIComponent(item.id)}/remove?runtimeId=${encodeURIComponent(item.runtimeId || runtimeId)}`, {});
  } catch (error) {
    status(error.status === 409 ? '该会话仍有任务执行中，请停止任务并等待结束后再删除。' : `删除会话失败：${error.message}`, true);
    busy(false); return;
  }
  preferences?.removeConversation(preferenceScope(item.runtimeId || runtimeId), item.id);
  if (conversationId === item.id && (!item.runtimeId || item.runtimeId === runtimeId)) resetConversation();
  status('会话已删除。');
  try { await conversations(); }
  catch (error) { status(`会话已删除，但列表刷新失败：${error.message}`, true); }
  finally { busy(false); }
}
async function transcript(token = generation, unconfirmedConversation = false) {
  if (!conversationId) return;
  let history;
  try { history = await api(`/api/conversations/${encodeURIComponent(conversationId)}`); }
  catch (error) {
    // A saved send is written before admission. A rejected/unreceived request
    // may never have created its conversation; keep its exact request for retry.
    // Only the conversation lookup may be absent, not any persisted Run data.
    if (unconfirmedConversation && error.status === 404 && error.message === 'NOT_FOUND') return;
    throw error;
  }
  const { runs } = history;
  if (token !== generation) return;
  // Hydrate every turn from durable events, not only the newest Run. The same
  // projector handles reconnect, history, and incremental running updates.
  const hydrated = await Promise.all(runs.map(async run => {
    const turn = createTurn(decorateRun(run));
    const [{ events }, { artifacts }, { rounds }, { messages }] = await Promise.all([
      api(`/api/runs/${encodeURIComponent(run.id)}/events`), api(`/api/runs/${encodeURIComponent(run.id)}/artifacts`), api(`/api/runs/${encodeURIComponent(run.id)}/rounds`), api(`/api/runs/${encodeURIComponent(run.id)}/messages`),
    ]);
    const humanLoop = run.status === 'running' ? await api(`/api/runs/${encodeURIComponent(run.id)}/human-loop/current`) : {};
    return updateTurn(turn, decorateRun(run), events, artifacts, humanLoop, rounds, messages);
  }));
  if (token !== generation) return;
  turns.clear(); for (const turn of hydrated) turns.set(turn.id, turn);
  orderedRunIds = runs.map(run => run.id); selectedRunId = runs.at(-1)?.id;
  renderTurns(true); renderDetails();
  return runs;
}
async function watch(id, token) {
  activeRun = id; busy(false);
  try {
    while (token === generation) {
      const turn = turns.get(id); if (!turn) break;
      const { run, events, artifacts, rounds, humanLoop, messages } = await readRunUpdate(api, turn);
      if (token !== generation) return;
      updateTurn(turn, decorateRun(run), events, artifacts, humanLoop, rounds, messages);
      steerQueue?.reconcile(turn.inputMessages || []);
      renderTurns(); if (selectedRunId === id) renderDetails();
      if (run.status !== 'running') {
        await conversations(); break;
      }
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  } catch (error) { if (token === generation) status(`连接中断：${error.message}。重新选择对话可从持久化记录恢复。`, true); }
  finally { if (token === generation) { activeRun = undefined; cancelling = false; busy(operationLocked); } }
}
async function respondHumanLoop(id, request, value) {
  const token = generation, turn = turns.get(id), scope = runtimeId || 'desktop-default';
  if (!turn || turn.status !== 'running' || turn.humanLoop?.id !== request.id || turn.humanLoop.revision !== request.revision) throw new Error('问题已变化，请等待同步后再回答');
  try {
    await api(`/api/runs/${encodeURIComponent(id)}/human-loop/${encodeURIComponent(request.id)}/respond?runtimeId=${encodeURIComponent(scope)}`, { value, expectedRevision: request.revision });
  } catch (error) {
    if (token === generation && error.status === 409) {
      const current = await api(`/api/runs/${encodeURIComponent(id)}/human-loop/current?runtimeId=${encodeURIComponent(scope)}`).catch(() => undefined);
      if (token === generation && current) { updateTurn(turn, turn.run, [], undefined, current); renderTurns(); }
    }
    throw error;
  }
  if (token !== generation) return;
  status('回答已提交，正在继续原任务。');
  // A disconnected watcher may have stopped while the user was filling in
  // the form. Reconnect to the same Run instead of creating another one.
  if (!activeRun) void watch(id, token);
}
async function selectConversation(id, conversationScope) {
  if (operationLocked) return;
  const runtimeChanged = conversationScope && conversationScope !== runtimeId;
  if (runtimeChanged) {
    runtimeId = conversationScope; element('runtime-select').value = runtimeId; updateRuntimePicker();
  }
  conversationRuntimeLocked = true; conversationPersisted = true; busy(true); navigation(false);
  status('');
  const token = ++generation; activeRun = undefined; cancelling = false; conversationId = id; pending = undefined; selectedSources = [];
  sessionStorage.removeItem(PENDING_KEY);
  sessionStorage.setItem(ACTIVE_KEY, JSON.stringify({ conversationId: id, runtimeId,agentId }));
  restoreConnectors();
  resetAttachments(); turns.clear(); orderedRunIds = []; selectedRunId = undefined; view.clear(); renderDetails();
  try {
    if (runtimeChanged) await refreshModels();
    if (token !== generation) return;
    const runs = await transcript(token); if (token !== generation) return; await conversations();
    const last = runs?.at(-1);
    if (last) {
      if (last.status === 'running') { void watch(last.id, generation); return; }
    }
  } finally { if (!activeRun) busy(false); }
}
let addingSteer = false;
element('composer').onsubmit = async event => {
  event.preventDefault();
  if (operationLocked) return;
  const input = element('message').value;
  if (activeRun) {
    if (!input.trim() || addingSteer) return;
    addingSteer = true;
    try {
      renderSteerQueue(); const queue = steerQueue;
      await queue.add(input);
      if (queue === steerQueue) {
        if (element('message').value === input) { element('message').value = ''; resetComposerInput(element('message')); }
        status('已加入队列；点击 Steer 后提交给当前任务。');
      }
    } catch (error) { status(error.message, true); }
    finally { addingSteer = false; }
    return;
  } const modelKey = element('model').value;
  if (!input.trim() || !modelKey) { status('请输入消息，并显式选择执行模型。', true); return; }
  const connectorConnectionIds = [...element('run-connectors').querySelectorAll('input:checked')].map(input => input.value);
  const payload = { input, modelKey, ...(conversationId ? { conversationId } : {}), uploadedSourceIds: [...selectedSources], connectorConnectionIds };
  if (!pending || pending.agentId!==agentId || pending.runtimeId !== runtimeId || JSON.stringify(pending.payload) !== JSON.stringify(payload)) pending = { requestId: crypto.randomUUID(), runtimeId,agentId, payload };
  busy(true);
  view.submitting(input); element('empty-state').hidden = true;
  try {
    // Business request only, never Session/CSRF/model credentials. Persist before
    // sending so a reload after a lost response can reuse the same request ID.
    sessionStorage.setItem(PENDING_KEY, JSON.stringify(pending));
    const { run } = await api('/api/runs', { requestId: pending.requestId, ...pending.payload });
    view.submitted();
    status('');
    sessionStorage.removeItem(PENDING_KEY);
    pending = undefined; conversationId = run.conversationId; sessionStorage.setItem(ACTIVE_KEY, JSON.stringify({ conversationId, runtimeId,agentId })); conversationRuntimeLocked = true; conversationPersisted = true; selectedSources = []; resetAttachments();
    element('message').value = ''; resetComposerInput(element('message')); generation++;
    const decoratedRun = decorateRun(run);
    turns.set(run.id, updateTurn(createTurn(decoratedRun), decoratedRun)); if (!orderedRunIds.includes(run.id)) orderedRunIds.push(run.id);
    selectedRunId = run.id; renderTurns(true); renderDetails();
    // A sidebar refresh failure must not abandon an already accepted Run or
    // mislabel it as an unconfirmed send.
    void conversations().catch(error => status(`会话列表刷新失败：${error.message}`, true));
    await watch(run.id, generation);
  } catch (error) { busy(false); if (pending) view.submitting(input, true); status(`发送未确认：${error.message}。相同消息重试将复用请求 ID。`, true); }
};
element('cancel').onclick = async () => {
  if (!activeRun || cancelling) return;
  const token = generation; const id = activeRun;
  cancelling = true; busy(false);
  try { await api(`/api/runs/${encodeURIComponent(id)}/cancel`, {}); if (token === generation) status('已请求取消；执行退出前，本地服务仍会保护资源。'); }
  catch (error) { if (token === generation) { cancelling = false; busy(operationLocked); status(error.message, true); } }
};
function resetConversation() {
  sessionStorage.removeItem(ACTIVE_KEY);
  generation++; activeRun = undefined; cancelling = false; conversationRuntimeLocked = false; conversationPersisted = false; conversationId = crypto.randomUUID(); pending = undefined; selectedSources = [];
  sessionStorage.removeItem(PENDING_KEY);
  restoreConnectors();
  turns.clear(); orderedRunIds = []; selectedRunId = undefined; view.clear(); resetAttachments(); renderDetails(); resetComposerInput(element('message'));
  element('empty-state').hidden = false; element('conversation-title').textContent = '新对话'; element('message').value = ''; details(false); navigation(false);
}
element('new-conversation').onclick = () => {
  if (operationLocked) return;
  resetConversation(); status(element('model').value ? '新对话 · 可直接发送任务。' : '新对话 · 请选择模型后发送任务。'); busy(false);
  void conversations().catch(error => status(error.message, true));
};
async function startRuntimeConversation(targetRuntimeId) {
  if (operationLocked) return;
  if (!runtimeNames.has(targetRuntimeId) || targetRuntimeId === runtimeId) return;
  if (activeRun) { status('当前任务仍在执行，请完成或取消后再切换 Runtime。', true); return; }
  const hasRounds = orderedRunIds.length > 0 || turns.size > 0;
  const shouldRemoveEmpty = !hasRounds && conversationPersisted && conversationId;
  busy(true);
  try {
    if (shouldRemoveEmpty) {
      await api(`/api/conversations/${encodeURIComponent(conversationId)}/remove`, {});
      preferences?.removeConversation(preferenceScope(runtimeId), conversationId);
    }
    runtimeId = targetRuntimeId;agentId="general-agent";await loadAgents();
    element('runtime-select').value = runtimeId; updateRuntimePicker();
    resetConversation();
    await refreshModels(); await loadConnectors(); await conversations();
    status('');
  } catch (error) {
    status(`Runtime 会话切换失败：${error.message}`, true);
  } finally { busy(false); }
}
element('runtime-select').onchange = event => { if (event.target.value) void startRuntimeConversation(event.target.value); };
element('file').onchange = async event => {
  const file = event.target.files[0]; if (!file) return;
  if (file.size > 4 * 1024 * 1024 || file.size === 0) { status('附件必须为 1 字节至 4 MiB。', true); return; }
  busy(true);
  try {
    const bytes = new Uint8Array(await file.arrayBuffer()); let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    const { source } = await api('/api/sources', { conversationId, originalName: file.name, contentBase64: btoa(binary) });
    conversationRuntimeLocked = true; conversationPersisted = true;
    selectedSources.push(source.id); element('attachments').hidden = false;
    const chip = node('span', 'source-chip'); const remove = node('button', '', '×'); remove.type = 'button'; remove.setAttribute('aria-label', `移除附件 ${source.originalName}`);
    remove.onclick = () => { if (locked) return; selectedSources = selectedSources.filter(id => id !== source.id); chip.remove(); element('attachments').hidden = selectedSources.length === 0; };
    chip.append(node('span', 'file-icon'), node('span', '', source.originalName), remove); element('attachments').append(chip);
    status('附件已保存到本机，将绑定下一次 Run。');
  } catch (error) { status(error.message, true); }
  finally { busy(false); event.target.value = ''; }
};
element('upload-file').onclick = () => element('file').click();
element('details-close').onclick = () => details(false);
element('navigation-toggle').onclick = () => navigation(!element('sidebar').classList.contains('navigation-open'));
const themeButton = element('theme-toggle');
const themeKey = 'agentloop.desktop.theme.v1';
const themes = [{ id: 'light', label: '蓝白' }, { id: 'green', label: '清新绿' }, { id: 'dark', label: '深色' }];
let themeIndex = themes.findIndex(theme => theme.id === localStorage.getItem(themeKey));
if (themeIndex < 0) {
  themeIndex = 0;
  persistTheme('light');
}
function applyTheme() {
  const current = themes[themeIndex];
  const next = themes[(themeIndex + 1) % themes.length];
  document.documentElement.dataset.theme = current.id;
  const label = `当前主题：${current.label}；点击切换到${next.label}`;
  themeButton.title = label;
  themeButton.setAttribute('aria-label', label);
}
applyTheme();
themeButton.addEventListener('click', () => {
  themeIndex = (themeIndex + 1) % themes.length;
  persistTheme(themes[themeIndex].id);
  applyTheme();
});
function persistTheme(value) { try { localStorage.setItem(themeKey, value); } catch { /* Keep the theme usable when storage is full. */ } }
element('logout').onclick = async () => {
  const button = element('logout'); button.disabled = true;
  try {
    if (!csrf) csrf = (await api('/api/auth/logout-token')).csrfToken;
    const result = await api('/api/auth/logout', {});
    if (PENDING_KEY) sessionStorage.removeItem(PENDING_KEY);
    generation++; busy(true);
    // Full navigation clears private transcripts/settings from the document.
    // The fixed flag reports unconfirmed cloud revocation without reflecting
    // arbitrary query text, credentials or server exception messages.
    location.replace(result.cloudRevoked ? '/login' : '/login?logout=local-only');
  } catch (error) {
    const text = `退出结果未确认：${error.message}`;
    if (location.pathname === '/settings') element('settings-logout-error').textContent = text;
    else status(text, true);
    button.disabled = false;
  }
};
element('message').onkeydown = event => {
  if (shouldSubmitComposerOnKeydown(event) && !operationLocked) { event.preventDefault(); element('composer').requestSubmit(); }
};
element('message').oninput = () => autoResizeComposerInput(element('message'));
for (const button of document.querySelectorAll('.suggestion')) button.onclick = () => { if (!locked) { element('message').value = button.textContent; autoResizeComposerInput(element('message')); element('message').focus(); } };
document.addEventListener('keydown', event => { if (event.key === 'Escape' && element('model-settings').hidden) { details(false); navigation(false); } });
async function refreshModels() {
  const scope = runtimeId;
  const { models, displayNames = {} } = await api('/api/models');
  if (runtimeId !== scope) return models;
  modelDisplayNames = new Map(Object.entries(displayNames));
  const selection = preferences?.model() || element('model').value;
  element('model').replaceChildren(node('option', '', '请选择模型')); element('model').firstChild.value = '';
  for (const model of models) {
    const option = node('option', '', displayNames[model] ?? model.replace(/^local:/, ''));
    option.value = model;
    element('model').append(option);
  }
  element('model').value = models.includes(selection) ? selection : '';
  if (turns.size) renderTurns();
  return models;
}
const settings = installCapabilitySettings({ api, element, refreshModels, status, currentRuntime: () => runtimeId, refreshCapabilities: async () => { await loadRuntimes(); await loadConnectors(); } });
busy(true);
let initializationPhase = '账号确认';
try {
  const session = await api('/api/session'); csrf = session.csrfToken;
  startDesktopPresence(csrf);
  initializationPhase = '本地初始化';
  PENDING_KEY = `agentloop-desktop-pending:${session.accountId}`;
  ACTIVE_KEY = `agentloop-desktop-active:${session.accountId}`;
  steerAccount = session.accountId;
  preferences = createComposerPreferences(localStorage, session.accountId);
  conversationId = crypto.randomUUID();
  element('account-identity').textContent = session.user.displayName || session.user.email;
  element('account-identity').title = session.user.email;
  await loadRuntimes(); await loadConnectors();
  const models = await refreshModels();
  await conversations(); status(models.length ? (element('model').value ? '请选择任务并发送。' : '请选择本机模型后发送。') : '尚未配置本机模型。请在「设置」的「模型配置」中添加服务和模型。');
  initializationPhase = '会话恢复';
  const saved = sessionStorage.getItem(PENDING_KEY);
  if (saved) {
    const restored = JSON.parse(saved);
    if (typeof restored.requestId !== 'string' || typeof restored.payload?.input !== 'string' || !Array.isArray(restored.payload?.uploadedSourceIds)) throw new Error('待确认发送记录无效，请检查当前标签页的本机存储。');
    if (restored.runtimeId !== undefined && typeof restored.runtimeId !== 'string') throw new Error('待确认发送记录无效，请检查当前标签页的本机存储。');
    if (restored.runtimeId && restored.runtimeId !== runtimeId) { runtimeId = restored.runtimeId; await loadRuntimes(); await refreshModels(); await loadConnectors(); }
    agentId=restored.agentId??"general-agent";await loadAgents();await loadConnectors();
    pending = { ...restored, agentId }; conversationId = pending.payload.conversationId || crypto.randomUUID(); conversationRuntimeLocked = true; conversationPersisted = false; selectedSources = pending.payload.uploadedSourceIds;
    element('message').value = pending.payload.input; element('model').value = pending.payload.modelKey;
    const pendingConnectors = new Set(pending.payload.connectorConnectionIds || []);
    for (const checkbox of element('run-connectors').querySelectorAll('input')) checkbox.checked = pendingConnectors.has(checkbox.value);
    if (conversationId) conversationPersisted = (await transcript(generation, true)) !== undefined;
    autoResizeComposerInput(element('message')); view.submitting(pending.payload.input, true); element('empty-state').hidden = true;
    status('已恢复一条未确认的发送。保持消息和模型不变，点击发送将复用原请求 ID。');
  }
  busy(false);
  if (!saved) {
    const active = JSON.parse(sessionStorage.getItem(ACTIVE_KEY) || 'null');
    if (typeof active?.conversationId === 'string' && typeof active?.runtimeId === 'string') {agentId=active.agentId??'general-agent';await selectConversation(active.conversationId, active.runtimeId);await loadAgents();await loadConnectors();}
  }
} catch (error) {
  busy(true);
  if (initializationPhase === '账号确认') element('account-identity').textContent = '云端账号确认失败';
  status(`${initializationPhase}失败：${error.message}。${initializationPhase === '账号确认' ? '可退出后重新登录。' : '请检查本机配置或刷新页面重试。'}`, true);
}
if (csrf) installSettingsPage({ element, settings });
