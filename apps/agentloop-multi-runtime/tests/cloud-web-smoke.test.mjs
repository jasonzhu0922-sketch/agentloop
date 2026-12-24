import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { createWebServer } from '../web/server.mjs';

const chrome = process.env.CHROME_EXECUTABLE ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
test('upload rejection stays visible beside the composer after model status changes', { skip: !existsSync(chrome) }, async () => {
  const server = createWebServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    await page.addInitScript(() => sessionStorage.setItem('agentloop.multi-runtime.auth-token.v1', 'fixture'));
    let rejectUpload = true;
    await page.route(url => url.pathname.startsWith('/api/'), async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/v1/auth/me') return route.fulfill({ json: { user: { id: 'owner', email: 'owner@example.test' }, tenant: { id: 'tenant' } } });
      if (path === '/api/v1/agents') return route.fulfill({ json: { agents: [{ agentId: 'general-agent', displayName: 'General' }] } });
      if (path === '/api/v1/models') return route.fulfill({ json: { models: [{ key: 'model', displayName: 'Fixture model' }] } });
      if (path === '/api/v1/conversations') return route.fulfill({ json: { conversations: [], hasMore: false } });
      if (path === '/api/v1/attachments') return rejectUpload
        ? route.fulfill({ status: 400, json: { error: '未检测到可用内容。' } })
        : route.fulfill({ status: 201, json: { attachment: { id: 'accepted', originalName: '绩效汇总.xlsx', byteSize: 5 } } });
      return route.fulfill({ json: {} });
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/app`);
    await page.waitForLoadState('networkidle');
    await page.locator('#attachment').setInputFiles({ name: '绩效汇总.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: Buffer.from('fixture') });
    await page.locator('#attachment-error').waitFor({ state: 'visible' });
    assert.match(await page.locator('#attachment-error').textContent(), /绩效汇总.xlsx.*未检测到可用内容/);
    await page.locator('#model-select').selectOption('model');
    assert.match(await page.locator('#runtime-status').textContent(), /模型/);
    assert.equal(await page.locator('#attachment-error').isVisible(), true);
    assert.equal(await page.locator('#upload-file').isEnabled(), true);
    await page.screenshot({ path: '/tmp/agentloop-upload-error.png', fullPage: true });
    rejectUpload = false;
    await page.locator('#attachment').setInputFiles({ name: '绩效汇总.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: Buffer.from('hello') });
    await page.locator('#pending-attachments [data-remove-attachment="accepted"]').waitFor();
    assert.equal(await page.locator('#attachment-error').isVisible(), false);
  } finally {
    await browser.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  }
});

for (const unavailableDraftStorage of [false, true]) test(`cloud Web boots and dispatches to terminal reply${unavailableDraftStorage ? ' when draft storage is full' : ''}`, { skip: !existsSync(chrome) }, async () => {
  const server = createWebServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const errors = [], requests = [], tasks = [];
    let statusReads = 0;
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    page.on('requestfailed', request => errors.push(request.url() + ':' + request.failure()?.errorText));
    await page.addInitScript(() => sessionStorage.setItem('agentloop.multi-runtime.auth-token.v1', 'fixture'));
    if (unavailableDraftStorage) await page.addInitScript(() => {
      const setItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function(key, value) {
        if (key.startsWith('agentloop.steer-drafts.v1:')) throw new DOMException('Draft quota exceeded', 'QuotaExceededError');
        return setItem.call(this, key, value);
      };
    });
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
      else if (url.pathname.endsWith('/events/stream')) return route.fulfill({ contentType: 'text/event-stream', body: [
        { seq: 1, type: 'run.started', data: {}, createdAt: Date.now() },
        { seq: 2, type: 'run.completed', data: { output: 'Cloud fixture completed' }, createdAt: Date.now() },
      ].map(event => `data: ${JSON.stringify(event)}\n\n`).join('') });
      else if (url.pathname.endsWith('/events')) body = { events: [{ seq: 1, type: 'run.completed', data: { output: 'Cloud fixture completed' }, createdAt: Date.now() }] };
      else if (url.pathname === '/api/v1/assignments/assignment') body = { assignment: { id: 'assignment', runtimeId: 'cloud-1', remoteRunId: 'run', status: 'completed' }, run: { remoteRunId: 'run', status: statusReads++ === 0 ? 'running' : 'completed', output: 'Cloud fixture completed', finishedAt: Date.now() } };
      return route.fulfill({ json: body });
    });
    const port = server.address().port;
    await page.goto(`http://127.0.0.1:${port}/app`);
    await page.waitForLoadState('networkidle');
    assert.deepEqual(errors, [], JSON.stringify({errors,requests,url:page.url()}));
    if (unavailableDraftStorage) assert.equal(await page.getByText(/待处理消息暂不可用/).count(), 0);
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
    assert.equal(requests.some(path => path.endsWith('/events/stream')), true);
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

test('user password form validates confirmation, reports an incorrect current password, then returns to login', { skip: !existsSync(chrome) }, async () => {
  const server = createWebServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const errors = [], changes = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => { if (location.pathname !== '/login') sessionStorage.setItem('agentloop.multi-runtime.auth-token.v1', 'fixture'); });
    await page.route(url => url.pathname.startsWith('/api/'), async route => {
      if (new URL(route.request().url()).pathname.endsWith('/auth/me')) return route.fulfill({ json: { user: { id: 'owner', email: 'owner@example.test' }, tenant: { id: 'tenant' } } });
      changes.push(route.request().postDataJSON());
      return changes.length === 1 ? route.fulfill({ status: 400, json: { error: 'current_password_invalid' } }) : route.fulfill({ status: 204 });
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/change-password`);
    await page.getByText('owner@example.test', { exact: true }).waitFor();
    await page.getByLabel('当前密码', { exact: true }).fill('fixture-current-password');
    await page.getByLabel('新密码', { exact: true }).fill('fixture-new-password');
    await page.getByLabel('确认新密码', { exact: true }).fill('fixture-other-password');
    await page.getByRole('button', { name: '保存新密码' }).click();
    await page.getByText('两次输入的新密码不一致。', { exact: true }).waitFor();
    assert.equal(changes.length, 0);
    await page.getByLabel('确认新密码', { exact: true }).fill('fixture-new-password');
    await page.getByRole('button', { name: '保存新密码' }).click();
    await page.getByText('当前密码不正确。', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await page.screenshot({ path: '/tmp/agentloop-user-change-password.png', fullPage: true });
    await page.getByRole('button', { name: '保存新密码' }).click();
    await page.getByText('密码已修改，请使用新密码登录。', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => sessionStorage.getItem('agentloop.multi-runtime.auth-token.v1')), null);
    assert.equal(changes.length, 2);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  }
});
