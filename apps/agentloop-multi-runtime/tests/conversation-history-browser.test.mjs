import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { createWebServer } from '../web/server.mjs';

const chrome = process.env.CHROME_EXECUTABLE ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
test('persisted replies survive history hydration, switching and reload', { skip: !existsSync(chrome) }, async () => {
  const server = createWebServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => sessionStorage.setItem('agentloop.multi-runtime.auth-token.v1', 'fixture'));
    await page.route(url => url.pathname.startsWith('/api/'), async route => {
      const path = new URL(route.request().url()).pathname;
      let body = {};
      if (path.endsWith('/auth/me')) body = { user: { id: 'owner', email: 'owner@example.test' }, tenant: { id: 'tenant' } };
      else if (path.endsWith('/agents')) body = { agents: [{ agentId: 'general-agent', displayName: 'General' }] };
      else if (path.endsWith('/models')) body = { models: [{ key: 'model', displayName: 'Model' }] };
      else if (path.endsWith('/conversations')) body = { conversations: ['one', 'two'].map((id, i) => ({ id, title: `History ${id}`, agentId: 'general-agent', runCount: 1, createdAt: 1, updatedAt: 10 - i })), hasMore: false };
      else if (/\/conversations\/(one|two)$/.test(path)) {
        const id = path.split('/').at(-1);
        body = { turns: [{ clientMessageId: `user-${id}`, input: `Request ${id}`, createdAt: 1, assignment: { id, hasRun: true, runtimeId: 'cloud', remoteRunId: `run-${id}` }, finalTurn: { status: 'completed', assistantOutput: `Reply ${id}`, completedAt: 2 } }] };
      } else if (/\/assignments\/(one|two)$/.test(path)) body = { run: { status: 'completed', output: `Reply ${path.split('/').at(-1)}`, finishedAt: 2,
        usage: { requestCount: 3, cacheReadCoveredRequests: 2, cacheReadCoveredInputTokens: 400, cacheReadCoveredTokens: 100 } } };
      else if (path.endsWith('/events')) body = { events: [{ seq: 1, type: 'plan.admitted', data: { steps: [{ id: 'step', objective: 'Read source and deliver the file', status: 'completed' }] }, createdAt: 1 }] };
      else if (path.endsWith('/artifacts')) body = { artifacts: [] };
      else if (path.endsWith('/rounds')) body = { rounds: [] };
      else if (path.endsWith('/messages')) body = { messages: [] };
      return route.fulfill({ json: body });
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/app`);
    await page.waitForLoadState('networkidle');
    assert.deepEqual(errors, []);
    assert.ok(await page.locator('[data-session="one"]').count(), (await page.locator('body').innerText()).slice(-1800));
    for (const id of ['one', 'two', 'one']) {
      await page.locator(`[data-session="${id}"]`).click();
      await page.waitForFunction(expected => document.querySelector('.msg.assistant .live-output-text')?.textContent?.trim() === `Reply ${expected}`
        && document.querySelector('.msg.assistant .message-timing')?.textContent?.includes('缓存命中率'), id);
      assert.deepEqual(errors, []);
      assert.equal(await page.locator('.msg.assistant').count(), 1, `${id}: ${(await page.locator('body').innerText()).slice(-1800)}`);
      assert.equal(await page.locator('.msg.assistant .live-output-text').innerText(), `Reply ${id}`);
      assert.match(await page.locator('.msg.assistant .message-timing').innerText(), /缓存命中率 25\.0%（已上报 2\/3 次请求）/);
      assert.equal(await page.locator('.msg.user').count(), 1);
      assert.equal(await page.locator('.msg.assistant').count(), 1);
    }
    await page.reload();
    await page.waitForLoadState('networkidle');
    await page.locator('[data-session="one"]').click();
    assert.deepEqual(errors, []);
    assert.equal(await page.locator('.msg.assistant .live-output-text').innerText(), 'Reply one');
    await page.getByText('缓存命中率 25.0%（已上报 2/3 次请求）', { exact: false }).waitFor();
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
});

test('live terminal event fetches and displays final cache coverage', { skip: !existsSync(chrome) }, async () => {
  const server = createWebServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  try {
    const page = await browser.newPage(); let finished = false;
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => sessionStorage.setItem('agentloop.multi-runtime.auth-token.v1', 'fixture'));
    await page.route(url => url.pathname.startsWith('/api/'), async route => {
      const path = new URL(route.request().url()).pathname;
      let body = {};
      if (path.endsWith('/auth/me')) body = { user: { id: 'owner', email: 'owner@example.test' }, tenant: { id: 'tenant' } };
      else if (path.endsWith('/agents')) body = { agents: [{ agentId: 'general-agent', displayName: 'General' }] };
      else if (path.endsWith('/models')) body = { models: [{ key: 'model', displayName: 'Model' }] };
      else if (path.endsWith('/conversations')) body = { conversations: [], hasMore: false };
      else if (path.endsWith('/v3/tasks')) body = { assignment: { id: 'live', runtimeId: 'cloud', remoteRunId: 'run-live', status: 'running' } };
      else if (path.endsWith('/assignments/live/events/stream')) {
        finished = true;
        return route.fulfill({ status: 200, contentType: 'text/event-stream', body: `data: ${JSON.stringify({ seq: 1, type: 'run.completed', data: { output: 'Done' }, createdAt: Date.now() })}\n\n` });
      } else if (path.endsWith('/assignments/live')) body = { run: finished
        ? { status: 'completed', output: 'Done', finishedAt: Date.now(), usage: { requestCount: 2, cacheReadCoveredRequests: 2, cacheReadCoveredInputTokens: 200, cacheReadCoveredTokens: 50 } }
        : { status: 'running' } };
      else if (path.endsWith('/artifacts')) body = { artifacts: [] };
      else if (path.endsWith('/rounds')) body = { rounds: [] };
      else if (path.endsWith('/messages')) body = { messages: [] };
      return route.fulfill({ json: body });
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/app`);
    await page.waitForLoadState('networkidle');
    await page.waitForFunction(() => document.querySelector('#model-select option[value="model"]') !== null);
    await page.locator('#input').fill('Hello'); await page.locator('#submit').click();
    await page.getByText('缓存命中率 25.0%', { exact: false }).waitFor();
    assert.equal(await page.locator('.msg.assistant .live-output-text').innerText(), 'Done');
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
});

test('sending from a long conversation shows the new turn above the composer and keeps history readable', { skip: !existsSync(chrome) }, async () => {
  const server = createWebServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 720 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const history = Array.from({ length: 12 }, (_, index) => ({
      clientMessageId: `history-${index}`, input: `Previous request ${index}`, createdAt: index + 1,
      assignment: { id: `old-${index}`, hasRun: true, runtimeId: 'cloud', remoteRunId: `run-old-${index}` },
      finalTurn: { status: 'completed', assistantOutput: `Previous reply ${index}`, completedAt: index + 2 },
    }));
    const task = Promise.withResolvers();
    const finish = Promise.withResolvers();
    let finished = false;
    await page.addInitScript(() => sessionStorage.setItem('agentloop.multi-runtime.auth-token.v1', 'fixture'));
    await page.route(url => url.pathname.startsWith('/api/'), async route => {
      const path = new URL(route.request().url()).pathname;
      let body = {};
      if (path.endsWith('/auth/me')) body = { user: { id: 'owner', email: 'owner@example.test' }, tenant: { id: 'tenant' } };
      else if (path.endsWith('/agents')) body = { agents: [{ agentId: 'general-agent', displayName: 'General' }] };
      else if (path.endsWith('/models')) body = { models: [{ key: 'model', displayName: 'Model' }] };
      else if (path.endsWith('/conversations')) body = { conversations: [{ id: 'long', title: 'Long history', agentId: 'general-agent', runCount: history.length, updatedAt: 1 }], hasMore: false };
      else if (path.endsWith('/conversations/long')) body = { turns: history };
      else if (path.endsWith('/v3/tasks')) {
        await task.promise;
        body = { assignment: { id: 'latest', runtimeId: 'cloud', remoteRunId: 'run-latest', status: 'running' } };
      } else if (path.endsWith('/assignments/latest/events/stream')) {
        await finish.promise;
        finished = true;
        return route.fulfill({ status: 200, contentType: 'text/event-stream', body: `data: ${JSON.stringify({ seq: 1, type: 'run.completed', data: { output: 'Latest reply' }, createdAt: Date.now() })}\n\n` });
      } else if (path.endsWith('/assignments/latest') && !finished) body = { run: { status: 'running' } };
      else if (/\/assignments\/(latest|old-\d+)$/.test(path)) {
        const turn = history.find(item => item.assignment.id === path.split('/').at(-1));
        body = { run: { status: 'completed', output: turn?.finalTurn.assistantOutput ?? 'Latest reply', finishedAt: turn?.finalTurn.completedAt ?? Date.now() } };
      } else if (path.endsWith('/events')) body = { events: [] };
      else if (path.endsWith('/artifacts')) body = { artifacts: [] };
      else if (path.endsWith('/rounds')) body = { rounds: [] };
      else if (path.endsWith('/messages')) body = { messages: [] };
      return route.fulfill({ json: body });
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/app`);
    await page.locator('[data-session="long"]').click();
    await page.getByText('Previous reply 11', { exact: true }).waitFor();
    await page.waitForFunction(() => document.querySelector('#model-select').value === 'model');
    await page.locator('#input').fill('Latest request\nWith a second line\nAnd a third line');
    await page.evaluate(() => {
      const scroll = document.querySelector('#conversation-scroll');
      scroll.scrollTo({ top: 100, behavior: 'instant' });
      document.querySelector('#submit').addEventListener('click', () => {
        // Measure in the send event so a later browser animation cannot hide a stale scroll position.
        const latest = [...document.querySelectorAll('.msg.user')].at(-1);
        const bounds = latest.getBoundingClientRect();
        const viewport = scroll.getBoundingClientRect();
        const composer = document.querySelector('#composer').getBoundingClientRect();
        window.sentTurn = { text: latest.textContent, visible: bounds.top >= viewport.top && bounds.bottom <= Math.min(viewport.bottom, composer.top), gap: scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop };
      }, { once: true });
    });
    await page.locator('#submit').click();
    const sentTurn = await page.evaluate(() => window.sentTurn);
    assert.match(sentTurn.text, /Latest request/);
    assert.equal(sentTurn.visible, true, JSON.stringify(sentTurn));
    assert.ok(Math.abs(sentTurn.gap) <= 1, JSON.stringify(sentTurn));

    const streamStarted = page.waitForRequest(url => new URL(url.url()).pathname.endsWith('/assignments/latest/events/stream'), { timeout: 5000 });
    task.resolve();
    await streamStarted;
    const historyTop = await page.locator('#conversation-scroll').evaluate(scroll => {
      scroll.scrollTo({ top: 100, behavior: 'instant' });
      return scroll.scrollTop;
    });
    assert.equal(historyTop, 100);
    finish.resolve();
    await page.getByText('Latest reply', { exact: true }).waitFor();
    assert.equal(await page.locator('#conversation-scroll').evaluate(scroll => scroll.scrollTop), historyTop);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
});
