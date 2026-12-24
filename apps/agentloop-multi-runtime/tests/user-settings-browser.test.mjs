import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { createWebServer } from '../web/server.mjs';

const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const evidence = '/tmp/agentloop-user-settings/';
test('personal settings edits only the profile, keeps conversation drafts, and truthfully gates local capabilities', { skip: !existsSync(chrome) }, async () => {
  const server = createWebServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  try {
    await mkdir(evidence, { recursive: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    const errors = [], requests = [];
    let displayName = '林舟', userNumber = '000017', rejectProfile = false;
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => sessionStorage.setItem('agentloop.multi-runtime.auth-token.v1', 'fixture'));
    await page.route(url => url.pathname.startsWith('/api/'), async route => {
      const request = route.request(), path = new URL(request.url()).pathname; requests.push({ path, method: request.method() });
      let body = {};
      if (path.endsWith('/auth/me')) body = { user: { id: 'owner', email: 'owner@example.test', displayName, userNumber }, tenant: { id: 'tenant' } };
      else if (path.endsWith('/auth/profile')) {
        if (rejectProfile) return route.fulfill({ status: 400, json: { error: 'invalid_display_name' } });
        displayName = request.postDataJSON().displayName; body = { user: { id: 'owner', email: 'owner@example.test', displayName, userNumber }, tenant: { id: 'tenant' } };
      } else if (path.endsWith('/agents')) body = { agents: [{ agentId: 'general-agent', displayName: '通用助手' }] };
      else if (path.endsWith('/models')) body = { models: [{ key: 'model', displayName: '测试模型' }] };
      else if (path.endsWith('/conversations')) body = { conversations: [], hasMore: false };
      await route.fulfill({ json: body });
    });
    const origin = `http://127.0.0.1:${server.address().port}`;
    const startup = Promise.withResolvers();
    await page.route('**/user/app.js', async route => { await startup.promise; await route.continue(); });
    await page.goto(origin + '/app', { waitUntil: 'commit' });
    await page.locator('#user-settings-trigger').click();
    await page.getByRole('status').filter({ hasText: '正在加载账户资料' }).waitFor();
    startup.resolve();
    await page.getByRole('dialog', { name: '个人设置', exact: true }).waitFor();
    await page.getByRole('button', { name: '关闭个人设置' }).click();
    await page.waitForFunction(() => document.querySelector('#model-select')?.options.length > 1);
    await page.locator('#input').fill('保留正在写的会话草稿');
    await page.getByRole('button', { name: '打开个人设置', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '个人设置', exact: true }); await dialog.waitFor();
    assert.equal(await page.getByLabel('用户编号', { exact: true }).inputValue(), '000017');
    assert.equal(await page.getByLabel('用户编号', { exact: true }).evaluate(input => input.readOnly), true);
    await page.getByLabel('用户名', { exact: true }).fill('新的称呼');
    await page.getByRole('tab', { name: '个人偏好' }).click();
    await page.getByRole('button', { name: '清新绿', exact: true }).click();
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'green');
    await page.getByRole('tab', { name: '账户资料' }).click();
    assert.equal(await page.getByLabel('用户名', { exact: true }).inputValue(), '新的称呼');
    rejectProfile = true; await page.getByRole('button', { name: '保存修改' }).click();
    await page.getByRole('alert').filter({ hasText: '用户名须为' }).waitFor();
    assert.equal(await page.locator('#identity-label').textContent(), '林舟');
    rejectProfile = false; await page.getByRole('button', { name: '保存修改' }).click();
    await page.getByRole('status').filter({ hasText: '账户资料已更新' }).waitFor();
    assert.equal(await page.locator('#identity-label').textContent(), '新的称呼');
    await page.getByRole('button', { name: '关闭个人设置' }).click();
    assert.equal(await page.locator('#input').inputValue(), '保留正在写的会话草稿');
    await page.reload(); await page.waitForFunction(() => document.querySelector('#identity-label')?.textContent === '新的称呼');
    await page.getByRole('button', { name: '打开个人设置' }).click();
    await page.getByRole('tab', { name: '个人偏好' }).click(); await page.getByRole('button', { name: '蓝白', exact: true }).click();
    for (const [tab, file] of [['账户资料', 'account'], ['密码与安全', 'security'], ['个人偏好', 'preferences'], ['记忆', 'memory'], ['个人连接', 'connectors'], ['本地模型', 'models']]) {
      await page.getByRole('tab', { name: tab, exact: true }).click();
      if (tab === '记忆') { assert.equal(await page.getByRole('checkbox', { name: '启用个人记忆' }).isDisabled(), true); assert.equal(await page.getByRole('checkbox', { name: '启用个人记忆' }).isChecked(), false); }
      if (tab === '个人连接') { assert.equal(await dialog.locator('input').count(), 0); await page.getByText('已有只读模块，等待本地代理接入。').waitFor(); }
      await page.screenshot({ path: evidence + file + '-desktop.png' });
      assert.equal(await dialog.evaluate(el => el.scrollWidth > el.clientWidth), false);
    }
    await page.getByRole('tab', { name: '账户资料' }).click();
    await page.getByRole('tab', { name: '账户资料' }).press('ArrowRight');
    assert.equal(await page.getByRole('tab', { name: '密码与安全' }).getAttribute('aria-selected'), 'true');
    await page.getByLabel('当前密码', { exact: true }).fill('synthetic-only');
    await page.getByRole('button', { name: '关闭个人设置' }).click();
    await page.getByRole('button', { name: '打开个人设置' }).click();
    await page.getByRole('tab', { name: '密码与安全' }).click(); assert.equal(await page.getByLabel('当前密码', { exact: true }).inputValue(), '');
    await page.setViewportSize({ width: 390, height: 844 });
    for (const [tab, file] of [['账户资料', 'account'], ['个人偏好', 'preferences'], ['个人连接', 'connectors']]) {
      await page.getByRole('tab', { name: tab, exact: true }).click();
      await page.screenshot({ path: evidence + file + '-mobile.png' });
      assert.equal(await dialog.evaluate(el => el.scrollWidth > el.clientWidth), false);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    }
    await page.keyboard.press('Escape'); assert.equal(await dialog.isVisible(), false);
    await page.waitForFunction(() => document.querySelector('#user-settings-mobile-trigger') === document.activeElement);
    await page.getByRole('button', { name: '打开个人设置' }).click(); await dialog.waitFor();
    await page.getByRole('button', { name: '关闭个人设置' }).click();
    assert.deepEqual(errors, []);
    assert.equal(requests.some(request => /connector|memory|runtime-runs|model-completions|\/tasks/.test(request.path)), false);
  } finally {
    await browser.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  }
});
