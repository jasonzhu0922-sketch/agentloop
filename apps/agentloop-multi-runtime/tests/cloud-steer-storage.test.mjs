import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { createWebServer } from '../web/server.mjs';

const chrome = process.env.CHROME_EXECUTABLE ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
async function fixture(run) {
  const server = createWebServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  try { await run(browser, `http://127.0.0.1:${server.address().port}`); }
  finally { await browser.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}

test('browser draft transactions migrate legacy identity, survive full Web Storage, and serialize windows', { skip: !existsSync(chrome) }, async () => fixture(async (browser, origin) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(origin + '/user/ui/steer-queue.js');
  const result = await page.evaluate(async () => {
    const { createBrowserSteerDrafts } = await import('/user/ui/steer-queue.js');
    const scope = ['tenant', 'owner', 'conversation'];
    const key = `agentloop.steer-drafts.v1:${JSON.stringify(scope)}`;
    const legacy = [{ requestId: 'original', text: '完整保留旧消息', state: 'submitting', runId: 'original-run' }];
    localStorage.setItem(key, JSON.stringify(legacy));
    const first = createBrowserSteerDrafts(scope);
    const migrated = await first.list();
    const removedAfterCommit = localStorage.getItem(key) === null;
    // No new path may depend on Web Storage writes, even for begin/reconcile.
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = () => { throw new DOMException('quota', 'QuotaExceededError'); };
    const second = createBrowserSteerDrafts(scope);
    const restored = await second.list();
    await first.begin('original', 'original-run');
    let cannotEdit = false;
    try { await second.edit('original', 'changed'); } catch { cannotEdit = true; }
    await first.failed('original');
    await Promise.all([first.add('one'), second.add('two')]);
    const all = await first.list();
    await second.reconcile([{ requestId: 'original' }]);
    const remaining = await first.list();
    const otherScope = await createBrowserSteerDrafts(['tenant', 'other', 'conversation']).list();
    Storage.prototype.setItem = setItem;
    return { migrated, removedAfterCommit, restored, cannotEdit, all, remaining, otherScope };
  });
  assert.equal(result.migrated[0].state, 'unknown');
  assert.equal(result.removedAfterCommit, true);
  assert.deepEqual(result.restored, result.migrated);
  assert.equal(result.cannotEdit, true);
  assert.equal(result.all.length, 3);
  assert.equal(result.all[0].runId, 'original-run');
  assert.deepEqual(result.remaining.map(item => item.text), ['one', 'two']);
  assert.deepEqual(result.otherScope, []);
  await page.reload();
  assert.equal(await page.evaluate(async () => {
    const { createBrowserSteerDrafts } = await import('/user/ui/steer-queue.js');
    return (await createBrowserSteerDrafts(['tenant', 'owner', 'conversation']).list()).length;
  }), 2);
  const other = await context.newPage();
  await other.goto(origin + '/user/ui/steer-queue.js');
  await Promise.all([page, other].map((window, index) => window.evaluate(async index => {
    const { createBrowserSteerDrafts } = await import('/user/ui/steer-queue.js');
    await createBrowserSteerDrafts(['tenant', 'owner', 'conversation']).add(`window-${index}`);
  }, index)));
  assert.deepEqual(await page.evaluate(async () => {
    const { createBrowserSteerDrafts } = await import('/user/ui/steer-queue.js');
    return (await createBrowserSteerDrafts(['tenant', 'owner', 'conversation']).list()).map(item => item.text).sort();
  }), ['one', 'two', 'window-0', 'window-1']);

  assert.equal(await page.evaluate(async () => {
    const { createBrowserSteerDrafts } = await import('/user/ui/steer-queue.js');
    const scope = ['tenant', 'owner', 'abort-migration'];
    const key = `agentloop.steer-drafts.v1:${JSON.stringify(scope)}`;
    const legacy = JSON.stringify([{ requestId: 'must-survive', text: '未迁移成功不能删除', state: 'submitting', runId: 'bound' }]);
    localStorage.setItem(key, legacy);
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function(...args) { const request = put.apply(this, args); this.transaction.abort(); return request; };
    const drafts = createBrowserSteerDrafts(scope);
    let rejected = false;
    try { await drafts.list(); } catch { rejected = true; }
    IDBObjectStore.prototype.put = put;
    const retained = localStorage.getItem(key) === legacy;
    const recovered = await drafts.list();
    return rejected && retained && recovered[0].requestId === 'must-survive' && recovered[0].state === 'unknown';
  }), true, 'transaction abort preserves the legacy request and permits retry');
}));

for (const storageUnavailable of [false, true]) test(`running cloud Run preserves composer and request identity with ${storageUnavailable ? 'unavailable IndexedDB' : 'full localStorage'}`, { skip: !existsSync(chrome) }, async () => fixture(async (browser, origin) => {
  const page = await browser.newPage();
  const errors = [], posted = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => sessionStorage.setItem('agentloop.multi-runtime.auth-token.v1', 'fixture'));
  if (storageUnavailable) await page.addInitScript(() => {
    Object.defineProperty(globalThis, 'indexedDB', { value: { open() { throw new DOMException('denied', 'SecurityError'); } } });
  });
  await page.route(url => url.pathname.startsWith('/api/'), async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    let body = {};
    if (path.endsWith('/auth/me')) body = { user: { id: 'owner', email: 'owner@example.test' }, tenant: { id: 'tenant' } };
    else if (path === '/api/v1/agents') body = { agents: [{ agentId: 'general-agent', displayName: 'General fixture' }] };
    else if (path === '/api/v1/models') body = { models: [{ key: 'model', displayName: 'Fixture model' }] };
    else if (path === '/api/v1/conversations') body = { conversations: [], hasMore: false };
    else if (path === '/api/v3/tasks') body = { assignment: { id: 'assignment', runtimeId: 'cloud-1', remoteRunId: 'run', status: 'accepted' } };
    else if (path.endsWith('/messages')) {
      if (request.method() === 'POST') {
        const input = request.postDataJSON(); posted.push(input);
        // Server accepted the first request, but its response was lost.
        if (posted.length === 1) return route.abort('failed');
        body = { message: { ...input, id: 'message', runId: 'run', seq: 1, status: 'accepted' } };
      } else body = { messages: [] };
    }
    else if (path.endsWith('/events/stream')) return route.fulfill({ contentType: 'text/event-stream', body: `data: ${JSON.stringify({ seq: 1, type: 'run.started', data: {}, createdAt: Date.now() })}\n\n` });
    else if (path.endsWith('/events')) body = { events: [] };
    else if (path.endsWith('/artifacts')) body = { artifacts: [] };
    else if (path.endsWith('/rounds')) body = { rounds: [] };
    else if (path === '/api/v1/assignments/assignment') body = { assignment: { id: 'assignment', remoteRunId: 'run', status: 'running' }, run: { remoteRunId: 'run', status: 'running' } };
    return route.fulfill({ json: body });
  });
  await page.goto(origin + '/app');
  await page.locator('#model-select').selectOption('model');
  await page.locator('#input').fill('Start fixture');
  await page.locator('#submit').click();
  await page.locator('#steer-stop:not([hidden])').waitFor();
  if (!storageUnavailable) {
    const full = await page.evaluate(() => {
      let lower = 0, upper = 6 * 1024 * 1024;
      while (lower + 1 < upper) {
        const size = Math.floor((lower + upper) / 2);
        try { localStorage.setItem('fixture-unrelated-data', 'x'.repeat(size)); lower = size; }
        catch { upper = size; }
      }
      try { localStorage.setItem('fixture-extra', 'no room'); return false; } catch { return true; }
    });
    assert.equal(full, true, 'real browser Web Storage quota is exhausted');
  }
  const text = '保留精确输入，不能因存储配额丢失。'.repeat(700);
  await page.locator('#input').fill(text);
  await page.locator('#submit').click();
  if (storageUnavailable) {
    await page.getByText(/无法打开消息草稿存储/).first().waitFor();
    assert.equal(await page.locator('#input').inputValue(), text);
    assert.equal(posted.length, 0);
  } else {
    const queue = page.locator('#steer-queue');
    await queue.locator('textarea').waitFor();
    assert.equal(await queue.locator('textarea').inputValue(), text);
    assert.equal(await page.locator('#input').inputValue(), '');
    await queue.getByRole('button', { name: 'Steer', exact: true }).click();
    await queue.getByRole('button', { name: '确认并重试', exact: true }).waitFor();
    const restored = await page.evaluate(async () => {
      // Query the database itself: the queue must be durable before a retry.
      return new Promise(resolve => {
        const request = indexedDB.open('agentloop.steer-drafts.v1', 1);
        request.onsuccess = () => {
          const db = request.result, transaction = db.transaction('drafts');
          const read = transaction.objectStore('drafts').getAll();
          read.onsuccess = () => resolve(read.result.map(value => JSON.parse(value)).flat());
          transaction.oncomplete = () => db.close();
        };
      });
    });
    assert.equal(restored[0].state, 'unknown');
    assert.equal(restored[0].requestId, posted[0].requestId);
    await queue.getByRole('button', { name: '确认并重试', exact: true }).click();
    await page.locator('.steer-message-user').first().waitFor();
    await page.waitForFunction(() => document.querySelectorAll('#steer-queue .steer-queue-item').length === 0);
    assert.equal(posted.length, 2);
    assert.deepEqual(posted[1], posted[0]);
    assert.equal(posted[0].text, text);
    assert.equal(await page.evaluate(() => localStorage.getItem('fixture-unrelated-data')?.length > 1_000_000), true);
  }
  assert.deepEqual(errors, []);
}));
