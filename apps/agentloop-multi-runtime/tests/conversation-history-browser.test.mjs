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
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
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
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.waitForLoadState('networkidle');
    await page.waitForFunction(() => document.querySelector('#model-select option[value="model"]') !== null);
    await page.locator('#input').fill('Hello'); await page.locator('#submit').click();
    await page.getByText('缓存命中率 25.0%', { exact: false }).waitFor();
    assert.equal(await page.locator('.msg.assistant .live-output-text').innerText(), 'Done');
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
});
