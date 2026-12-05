import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { createWebServer } from '../web/server.mjs';

const chrome = process.env.CHROME_EXECUTABLE ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
test('cloud Web boots, uploads through Router, dispatches and renders a terminal reply without device requests', { skip: !existsSync(chrome) }, async () => {
  const server = createWebServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const errors = [], requests = [], tasks = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    page.on('requestfailed', request => errors.push(request.url() + ':' + request.failure()?.errorText));
    await page.addInitScript(() => sessionStorage.setItem('agentloop.multi-runtime.auth-token.v1', 'fixture'));
    await page.route(url => url.pathname.startsWith('/api/'), async route => {
      const request = route.request(), url = new URL(request.url()); requests.push(url.pathname);
      let body = {};
      if (url.pathname === '/api/v1/agents') body = { agents: [{ agentId: 'general-agent', displayName: 'General fixture' }, { agentId: 'third-example', displayName: 'Third fixture' }] };
      else if (url.pathname === '/api/v1/auth/me') body = { user: { id: 'owner', email: 'owner@example.test' }, tenant: { id: 'tenant' } };
      else if (url.pathname === '/api/v1/models') body = { models: [{ key: 'model', displayName: 'Fixture model' }] };
      else if (url.pathname === '/api/v1/conversations') body = { conversations: [], hasMore: false };
      else if (url.pathname === '/api/v1/attachments') body = { attachment: { id: 'attachment', originalName: 'brief.txt', byteSize: 5, mediaType: 'text/plain' } };
      else if (url.pathname === '/api/v3/tasks') { tasks.push(request.postDataJSON()); body = { assignment: { id: 'assignment', runtimeId: 'cloud-1', remoteRunId: 'run', status: 'accepted' } }; }
      else if (url.pathname.endsWith('/artifacts')) body = { artifacts: [] };
      else if (url.pathname.endsWith('/rounds')) body = { rounds: [] };
      else if (url.pathname.endsWith('/human-loop/current')) body = {};
      else if (url.pathname.endsWith('/messages')) body = { messages: [] };
      else if (url.pathname.endsWith('/events')) body = { events: [{ seq: 1, type: 'run.completed', data: { output: 'Cloud fixture completed' }, createdAt: Date.now() }] };
      else if (url.pathname === '/api/v1/assignments/assignment') body = { assignment: { id: 'assignment', runtimeId: 'cloud-1', remoteRunId: 'run', status: 'completed' }, run: { remoteRunId: 'run', status: 'completed', output: 'Cloud fixture completed', finishedAt: Date.now() } };
      return route.fulfill({ json: body });
    });
    const port = server.address().port;
    await page.goto(`http://127.0.0.1:${port}/`);
    await page.waitForLoadState('networkidle');
    assert.deepEqual(errors, [], JSON.stringify({errors,requests,url:page.url()}));
    await page.locator('#model-select').selectOption('model', { timeout: 5000 });
    await page.locator('#attachment').setInputFiles({ name: 'brief.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') });
    await page.waitForFunction(() => document.querySelector('#upload-file')?.disabled === false);
    await page.locator('#input').fill('Run cloud fixture');
    await page.locator('#submit').click();
    await page.getByText('Cloud fixture completed', { exact: true }).first().waitFor();
    assert.equal(tasks[0].schema, 'agentloop.task/v3');
    assert.equal(tasks[0].agentId, 'general-agent');
    assert.deepEqual(tasks[0].executionTarget, { kind: 'cloud_pool' });
    assert.deepEqual(tasks[0].dataPolicy, { mode: 'cloud' });
    assert.deepEqual(tasks[0].attachmentIds, ['attachment']);
    assert.equal(tasks.length, 1);
    assert.equal(requests.some(path => /devices|local-agent|strict-local/.test(path)), false);
    assert.equal(await page.locator('#enable-local-runtime').count(), 0);
    assert.deepEqual(errors, []);
    await page.screenshot({ path: '/tmp/agentloop-cloud-only-web.png', fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  } finally {
    await browser.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  }
});
