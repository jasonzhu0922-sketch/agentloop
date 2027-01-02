import { connectorCredentialStatus } from '../web/connector-status.js';
import { createRuntimePicker } from '../web/runtime-picker.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { randomUUID } from 'node:crypto';
import { createBrowserSteerDrafts } from '../web/reference/ui/steer-queue.js';
import { createComposerPreferences } from '../web/composer-preferences.js';
import { artifactsVisible } from '../web/turn-projection.js';

// Run the actual app controller with a small DOM/transport fixture. Rendering
// dependencies are replaced; the sidebar, click handlers and state are real.
async function fixture(preferencesStorage = new Map(), running = false, runtimeCount = 2, recovery = {}) {
  const source = await readFile(new URL('../web/app.js', import.meta.url), 'utf8');
  class Element {
    children = []; value = ''; hidden = false; disabled = false; textContent = ''; attributes = {};
    classList = { toggle() {} };
    style = {};
    get lastChild() { return this.children.at(-1); }
    showModal() { this.open = true; }
    close() { this.open = false; }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    get firstChild() { return this.children[0]; }
    addEventListener(type, handler) { this[`on${type}`] = handler; }
    setAttribute(key, value) { this.attributes[key] = value; }
    querySelectorAll(tag) { return this.children.flatMap(child => [...((child.tag === tag || (tag === 'input:checked' && child.tag === 'input' && child.checked)) ? [child] : []), ...child.querySelectorAll(tag)]); }
  }
  const elements = new Map();
  const element = id => { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); };
  let records = [{ id: 'first', title: '第一条会话', runCount: 12 }, { id: 'second', title: '第二条会话', runCount: 0 }];
  const runtimeRows = Array.from({ length: runtimeCount }, (_, index) => ({ id: `runtime-${String.fromCharCode(97 + index)}`, displayName: `Runtime ${String.fromCharCode(65 + index)}`, status: 'ready' }));
  let confirmed = true; let failure; let clearCount = 0;
  const requests = []; const storage = new Map(recovery.storage);
  const noop = () => {};
  element('runtime-dock').ownerDocument = { addEventListener: noop, defaultView: { matchMedia: () => ({ addEventListener: noop }) } };
  const sandbox = {
    createRuntimePicker,
    document: { getElementById: element, createElement(tag) { const node = new Element(); node.tag = tag; return node; }, querySelectorAll: () => [], addEventListener: noop, documentElement: { dataset: {} } },
    window: { confirm: () => confirmed }, crypto: { randomUUID }, btoa: value => Buffer.from(value, 'binary').toString('base64'),
    sessionStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
    createBrowserSteerDrafts, createSteerQueueView: () => ({ render: noop, reconcile: noop, add: noop, dispose: noop }),
    localStorage: { getItem: key => preferencesStorage.get(key), setItem: (key, value) => preferencesStorage.set(key, value) }, createComposerPreferences,
    createArtifactWorkspace: () => ({ render: noop, collapse: noop, activate: noop }),
    createConversationView: () => ({ clear() { clearCount++; }, render: noop, submitting: noop, submitted: noop }),
    connectorCredentialStatus, artifactsVisible, createTurn: run => ({ ...run, events: [], lastSeq: 0 }),
    updateTurn: (turn, run) => Object.assign(turn, run),
    readRunUpdate: () => new Promise(() => {}),
    startDesktopPresence: noop, installCapabilitySettings: noop, installSettingsPage: noop, resetComposerInput: noop, autoResizeComposerInput: noop,
    async fetch(path, options) {
      requests.push({ path, ...options }); const url = new URL(path, 'http://fixture'); let data;
      const rejected = recovery.failures?.get(url.pathname);
      if (rejected) return { ok: false, status: rejected.status, json: async () => ({ error: rejected.error }) };
      if (url.pathname === '/api/session') data = { csrfToken: 'fixture-csrf', accountId: 'fixture', user: { email: 'test@example.test' } };
      else if (url.pathname === '/api/agents') data = { agents: recovery.agents ?? [{ agentId: 'general-agent', displayName: runtimeRows.find(r=>r.id===url.searchParams.get("runtimeId")).displayName, connections: recovery.connections ?? [{id:'mail',displayName:'Mail',enabled:true,moduleAvailable:true}] }] };
      else if (url.pathname === '/api/runtimes') data = { runtimes: runtimeRows };
      else if (url.pathname === '/api/connectors') data = { connections: recovery.connections ?? [{ id: 'mail', displayName: 'Mail', enabled: true, moduleAvailable: true }] };
      else if (url.pathname === '/api/models') data = { models: ['model-a', 'model-b'], displayNames: { 'model-a': '日常助手' } };
      else if (url.pathname === '/api/sources' && options.method === 'POST') data = { source: { id: 'source-note', originalName: 'note.txt' } };
      else if (url.pathname === '/api/conversations') data = { conversations: records };
      else if (running && url.pathname === '/api/runs' && options.method === 'POST') {
        const payload = JSON.parse(options.body);
        const conversation = records.find(item => item.id === payload.conversationId);
        if (conversation) conversation.runCount++;
        data = { run: { id: 'run-new', status: 'running', conversationId: payload.conversationId } };
      }
      else if (running && url.pathname === '/api/conversations/first') data = { runs: [{ id: 'run-first', status: 'running', conversationId: 'first' }] };
      else if (running && url.pathname === '/api/runs/run-first/events') data = { events: [] };
      else if (url.pathname.endsWith('/messages')) data = { messages: [] };
      else if (running && url.pathname === '/api/runs/run-first/artifacts') data = { artifacts: [] };
      else if (running && url.pathname === '/api/runs/run-first/human-loop/current') data = {};
      else if (url.pathname.endsWith('/remove')) {
        if (failure) return { ok: false, status: failure, json: async () => ({ error: 'fixture_failure' }) };
        records = records.filter(item => item.id !== url.pathname.split('/')[3]); data = { removed: true };
      } else data = { runs: [] };
      return { ok: true, status: 200, json: async () => data };
    },
  };
  await runInNewContext(`(async () => { ${source.replace(/^import .*;\n/gm, '')} })()`, sandbox);
  return { element, requests, storage, rows: () => element('conversations').children,
    confirm: value => { confirmed = value; }, fail: value => { failure = value; }, clears: () => clearCount };
}

const pendingKey = 'agentloop-desktop-pending:fixture';

test('a broken Connector remains visible with repair guidance and requires explicit authorization', async () => {
  const ui = await fixture(new Map(), false, 2, { connections: [{ id: 'mail', displayName: '我的邮箱', enabled: true, moduleAvailable: true, credentialConfigured: false, unavailableReason: 'connector_credential_key_missing' }] });
  const container = ui.element('run-connectors');
  assert.equal(container.children[0].textContent, '本轮授权 Connector');
  const choice = container.children[1];
  assert.match(choice.children[1].textContent, /我的邮箱.*凭据待修复/);
  assert.match(choice.title, /主密钥缺失.*恢复原密钥/);
  assert.equal(choice.children[0].checked, false);
  assert.equal(choice.children[0].disabled, false);
});
function pendingRecovery(failures = new Map()) {
  const pending = { requestId: 'unconfirmed-request', runtimeId: 'runtime-b', payload: {
    input: '保留这条未确认消息', modelKey: 'model-a', conversationId: 'not-yet-created', uploadedSourceIds: [], connectorConnectionIds: ['mail'],
  } };
  return { pending, storage: [[pendingKey, JSON.stringify(pending)]], failures };
}

test('login restores an unaccepted send whose conversation does not exist and retries the same request', async () => {
  const recovery = pendingRecovery(new Map([['/api/conversations/not-yet-created', { status: 404, error: 'NOT_FOUND' }]]));
  const ui = await fixture(new Map(), true, 2, recovery);
  assert.equal(ui.element('message').disabled, false);
  assert.equal(ui.element('account-identity').textContent, 'test@example.test');
  assert.equal(ui.element('message').value, recovery.pending.payload.input);
  assert.equal(ui.element('runtime-select').value, 'runtime-b');
  assert.equal(ui.element('run-connectors').querySelectorAll('input')[0].checked, true);
  assert.deepEqual(JSON.parse(ui.storage.get(pendingKey)), recovery.pending);
  assert.match(ui.element('status').textContent, /未确认的发送/);
  assert.equal(ui.requests.some(request => request.method === 'POST'), false);
  void ui.element('composer').onsubmit({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  const request = ui.requests.find(request => request.method === 'POST' && request.path.startsWith('/api/runs?'));
  assert.equal(request.path, '/api/runs?runtimeId=runtime-b');
  assert.deepEqual(JSON.parse(request.body), { requestId: recovery.pending.requestId, ...recovery.pending.payload });
});

test('pending restoration still reads an existing conversation', async () => {
  const recovery = pendingRecovery();
  recovery.pending.payload.conversationId = 'first';
  recovery.storage = [[pendingKey, JSON.stringify(recovery.pending)]];
  const ui = await fixture(new Map(), true, 2, recovery);
  assert.equal(ui.element('message').disabled, false);
  assert.equal(ui.requests.some(request => request.path === '/api/runs/run-first/events?runtimeId=runtime-b'), true);
  assert.deepEqual(JSON.parse(ui.storage.get(pendingKey)), recovery.pending);
});

test('an uncreated pending conversation can be left without attempting to delete it', async () => {
  const recovery = pendingRecovery(new Map([['/api/conversations/not-yet-created', { status: 404, error: 'NOT_FOUND' }]]));
  const ui = await fixture(new Map(), false, 2, recovery);
  ui.element('runtime-menu').onclick();
  await ui.element('runtime-options').children[0].onclick();
  assert.equal(ui.element('runtime-select').value, 'runtime-a');
  assert.equal(ui.element('send').disabled, false);
  assert.equal(ui.requests.some(request => request.path.includes('/remove')), false);
});

test('a missing Run inside an existing pending conversation is still a history failure', async () => {
  const recovery = pendingRecovery(new Map([['/api/runs/run-first/events', { status: 404, error: 'NOT_FOUND' }]]));
  recovery.pending.payload.conversationId = 'first';
  recovery.storage = [[pendingKey, JSON.stringify(recovery.pending)]];
  const ui = await fixture(new Map(), true, 2, recovery);
  assert.equal(ui.element('send').disabled, true);
  assert.equal(ui.element('account-identity').textContent, 'test@example.test');
  assert.match(ui.element('status').textContent, /会话恢复失败：NOT_FOUND/);
  assert.deepEqual(JSON.parse(ui.storage.get(pendingKey)), recovery.pending);
});

for (const rejected of [{ status: 500, error: 'desktop_operation_failed' }, { status: 404, error: 'route_not_found' }]) {
  test(`pending restoration preserves a real history failure (${rejected.error})`, async () => {
    const recovery = pendingRecovery(new Map([['/api/conversations/not-yet-created', rejected]]));
    const ui = await fixture(new Map(), false, 2, recovery);
    assert.equal(ui.element('send').disabled, true);
    assert.match(ui.element('status').textContent, new RegExp(rejected.error));
    assert.deepEqual(JSON.parse(ui.storage.get(pendingKey)), recovery.pending);
  });
}

test('sidebar conversations use a dot and highlight the selected conversation', async () => {
  const ui = await fixture();
  assert.equal(ui.rows()[0].children[0].children[0].className, 'session-dot');
  assert.equal(ui.rows()[0].children[0].children[0].tag, 'span');
  await ui.rows()[0].children[0].onclick();
  assert.match(ui.rows()[0].children[0].className, /\bactive\b/);
  assert.equal(ui.rows()[0].children[0].children[0].className, 'session-dot');
});

test('sidebar displays the conversation turn count beside its Runtime and refreshes it after send', async () => {
  const ui = await fixture(new Map(), true);
  const metadata = () => ui.rows().map(row => row.querySelectorAll('span')
    .filter(span => span.className === 'session-meta')[0].children.map(span => span.textContent));
  assert.deepEqual(metadata(), [['本机 Runtime', '12 轮'], ['本机 Runtime', '0 轮']]);
  await ui.rows()[1].children[0].onclick();
  ui.element('model').value = 'model-a'; ui.element('message').value = '下一轮';
  void ui.element('composer').onsubmit({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(metadata(), [['本机 Runtime', '12 轮'], ['本机 Runtime', '1 轮']]);
});

test('sidebar deletion cancellation and failure preserve the selected conversation and draft', async () => {
  const ui = await fixture(); await ui.rows()[0].children[0].onclick();
  ui.element('message').value = '未发送草稿';
  ui.confirm(false); await ui.rows()[0].children[1].onclick();
  assert.equal(ui.requests.filter(item => item.path.includes('/remove')).length, 0);
  ui.confirm(true); ui.fail(409); await ui.rows()[0].children[1].onclick();
  assert.equal(ui.rows().length, 2); assert.equal(ui.element('message').value, '未发送草稿');
  assert.equal(ui.element('conversation-title').textContent, '第一条会话');
  assert.match(ui.element('status').textContent, /任务执行中/);
  assert.equal(ui.element('send').disabled, false);
});

test('a running conversation permits navigation and reconnects when selected again', async () => {
  const ui = await fixture(new Map(), true);
  await ui.rows()[0].children[0].onclick();
  assert.equal(ui.element('message').disabled, false);
  assert.equal(ui.element('cancel').hidden, false);
  assert.equal(ui.element('new-conversation').disabled, false);
  assert.equal(ui.rows()[1].children[0].disabled, false);
  await ui.rows()[1].children[0].onclick();
  assert.equal(ui.element('message').disabled, false);
  assert.equal(ui.element('cancel').hidden, true);
  await ui.rows()[0].children[0].onclick();
  assert.equal(ui.element('message').disabled, false);
  assert.equal(ui.element('cancel').hidden, false);
  ui.element('new-conversation').onclick();
  assert.equal(ui.element('message').disabled, false);
  assert.equal(ui.element('cancel').hidden, true);
  assert.equal(ui.requests.filter(request => request.path.startsWith('/api/conversations/first?')).length, 2);
});

test('choosing a Runtime from the list removes an empty conversation and switches once', async () => {
  const ui = await fixture();
  const initialConversation = ui.element('conversation-title').textContent;
  await ui.rows()[0].children[0].onclick();
  ui.element('runtime-menu').onclick();
  assert.equal(ui.element('runtime-picker').open, true);
  await ui.element('runtime-options').children[1].onclick();
  assert.equal(ui.element('runtime-picker').open, false);
  assert.equal(ui.rows().length, 1);
  assert.notEqual(ui.element('conversation-title').textContent, initialConversation);
  assert.equal(ui.element('status').textContent, '');
  assert.equal(ui.element('runtime-select').value, 'runtime-b');
  assert.equal(ui.requests.filter(request => request.path.includes('/remove')).length, 1);
});

test('the Runtime picker sits directly above New Chat in the sidebar', async () => {
  const html = await readFile(new URL('../web/index.html', import.meta.url), 'utf8');
  const sidebar = html.match(/<aside id="sidebar"[^>]*>([\s\S]*?)<\/aside>/)?.[1] ?? '';
  assert.match(sidebar, /id="runtime-dock"[\s\S]*?id="runtime-carousel"[\s\S]*?<\/div>\s*<button id="new-conversation"/);
  assert.equal(html.match(/id="runtime-carousel"/g)?.length, 1);
});

test('the text carousel previews without changing the draft or active Runtime until clicked', async () => {
  const ui = await fixture(new Map(), false, 4);
  const track = ui.element('runtime-track'), carousel = ui.element('runtime-carousel');
  assert.equal(track.querySelectorAll('img').length, 0);
  assert.deepEqual(track.children.map(card => card.firstChild.textContent), ['Runtime A', 'Runtime B', 'Runtime C', 'Runtime D']);
  ui.element('message').value = '保留草稿';
  const requests = ui.requests.length;
  carousel.onkeydown({ key: 'ArrowLeft', preventDefault() {} });
  assert.equal(carousel.title, 'Runtime D');
  assert.equal(track.style.transform, 'translateX(-300%)');
  assert.equal(ui.element('runtime-select').value, 'runtime-a');
  assert.equal(ui.element('message').value, '保留草稿');
  assert.equal(ui.requests.length, requests);
  carousel.onpointerdown({ target: { closest: () => track.children[0] } });
  assert.equal(carousel.title, 'Runtime A', 'pressing the outgoing card stops on that card');
  carousel.onkeydown({ key: 'ArrowLeft', preventDefault() {} });
  await carousel.onclick();
  assert.equal(ui.element('runtime-select').value, 'runtime-d');
  assert.equal(track.children[3].lastChild.textContent, '当前助手');
});

test('a single Runtime has no switching controls and running tasks disable switching', async () => {
  const single = await fixture(new Map(), false, 1);
  assert.equal(single.element('runtime-menu').hidden, true);
  assert.equal(single.element('runtime-carousel').disabled, true);
  const running = await fixture(new Map(), true);
  await running.rows()[0].children[0].onclick();
  assert.equal(running.element('runtime-menu').disabled, true);
  assert.equal(running.element('runtime-carousel').disabled, true);
});

test('uploading an attachment binds the new conversation to its runtime', async () => {
  const ui = await fixture();
  const fileInput = ui.element('file');
  fileInput.files = [{ size: 1, name: 'note.txt', async arrayBuffer() { return new Uint8Array([65]).buffer; } }];
  await fileInput.onchange({ target: fileInput });
  assert.equal(ui.element('runtime-select').disabled, true);
});

test('a new conversation can start a run while another conversation is running', async () => {
  const ui = await fixture(new Map(), true);
  await ui.rows()[0].children[0].onclick();
  ui.element('new-conversation').onclick();
  ui.element('model').value = 'model-a'; ui.element('message').value = '并行任务';
  void ui.element('composer').onsubmit({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  const request = ui.requests.find(item => item.path.startsWith('/api/runs?') && item.method === 'POST');
  assert.ok(request);
  assert.notEqual(JSON.parse(request.body).conversationId, 'first');
  assert.equal(ui.element('message').disabled, false);
  await ui.rows()[0].children[0].onclick();
  assert.equal(ui.element('cancel').hidden, false);
});

test('deleting another conversation preserves current state; deleting the active one clears it', async () => {
  const ui = await fixture(); await ui.rows()[0].children[0].onclick();
  ui.element('message').value = '未发送草稿'; const clears = ui.clears();
  await ui.rows()[1].children[1].onclick();
  assert.equal(ui.rows().length, 1); assert.equal(ui.clears(), clears);
  assert.equal(ui.element('conversation-title').textContent, '第一条会话');
  assert.equal(ui.element('message').value, '未发送草稿');
  ui.storage.set('agentloop-desktop-pending:fixture', 'pending request');
  await ui.rows()[0].children[1].onclick();
  assert.equal(ui.rows().length, 0); assert.equal(ui.clears(), clears + 1);
  assert.equal(ui.element('conversation-title').textContent, '新对话');
  assert.equal(ui.element('message').value, ''); assert.equal(ui.element('empty-state').hidden, false);
  assert.equal(ui.element('details').hidden, true); assert.equal(ui.storage.size, 0);
  const request = ui.requests.find(item => item.path.includes('/remove'));
  assert.equal(request.path, '/api/conversations/second/remove?runtimeId=runtime-a');
  assert.equal(request.method, 'POST'); assert.equal(request.headers['X-Desktop-CSRF'], 'fixture-csrf');
});


test('composer restores conversation connectors after reload and keeps the chosen model across sessions', async () => {
  const preferences = new Map();
  const ui = await fixture(preferences);
  assert.equal(ui.element('model').children.find(option => option.value === 'model-a').textContent, '日常助手');
  await ui.rows()[0].children[0].onclick();
  const connector = ui.element('run-connectors').querySelectorAll('input')[0];
  connector.checked = true; ui.element('run-connectors').onchange();
  ui.element('model').value = 'model-a'; ui.element('model').onchange();
  await ui.rows()[1].children[0].onclick();
  assert.equal(connector.checked, false);
  assert.equal(ui.element('model').value, 'model-a');
  ui.element('new-conversation').onclick();
  assert.equal(ui.element('model').value, 'model-a');
  const reloaded = await fixture(preferences);
  assert.equal(reloaded.element('model').value, 'model-a');
  await reloaded.rows()[0].children[0].onclick();
  assert.equal(reloaded.element('run-connectors').querySelectorAll('input')[0].checked, true);
  await reloaded.rows()[1].children[0].onclick();
  assert.equal(reloaded.element('run-connectors').querySelectorAll('input')[0].checked, false);
});

test('changing the assistant scopes subsequent history', async () => {
  const {element, requests} = await fixture(new Map(), false, 1, {agents: [
    {agentId:'general-agent', displayName:'General',connections:[{id:'mail',displayName:'Mail',enabled:true,moduleAvailable:true}]}, {agentId:'design', displayName:'Design'}
  ]});
  const picker = element('runtime-menu');
  assert.equal(picker.hidden, false);
  assert.equal(element('run-connectors').querySelectorAll('input').length,1);
  picker.onclick();
  await element('runtime-options').children[1].onclick();
  assert.equal(element('runtime-badge-name').textContent,'Design');
  assert.equal(element('run-connectors').querySelectorAll('input').length,0);
  assert.ok(requests.some(item => item.path === '/api/conversations?runtimeId=runtime-a&agentId=design'));
});
