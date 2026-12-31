import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { startDesktop } from '../../src/application.ts';
import { fixtureAuth } from './auth.ts';

const root = await mkdtemp(join(tmpdir(), 'desktop-search-'));
await mkdir(join(root, 'skills'));
const calls: Array<{ url?: string; auth?: string; body: string }> = [];
const upstream = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  calls.push({ url: req.url, auth: req.headers.authorization, body });
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ message: { annotations: [
    { url_citation: { url: 'https://example.org/', title: 'Example' } },
  ] } }] }));
});
await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
const address = upstream.address();
assert.ok(address && typeof address !== 'string');
const endpoint = 'http://127.0.0.1:' + address.port + '/v1/chat/completions';
const app = await startDesktop({ mode: 'development', port: 0, dataDirectory: join(root, 'data'),
  cloudAuth: fixtureAuth(), bundledSkillDirectories: [join(root, 'skills')], openBrowser: false,
  runtimeTurnDefaults: { webSearch: { searchProvider: 'bocha', searchEndpoint: 'https://search.example/v1', searchApiKey: 'expired-fixture' } } });
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 1360, height: 950 } });
  const login = await context.request.post(app.origin + '/api/auth/login', {
    headers: { Origin: app.origin }, data: { email: 'test@example.test', password: 'fixture-only' },
  });
  assert.equal(login.status(), 200);
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(app.origin);
  await page.locator('#message:not([disabled])').waitFor();
  await page.locator('#model-settings-open').click();
  await page.waitForURL(app.origin + '/settings');
  await page.locator('[data-settings-tab="web-search"]').click();
  const form = page.locator('#capability-body');
  const field = (name: string) => form.locator('label').filter({ has: page.getByText(name, { exact: true }) }).locator('input,select,textarea');
  const action = (name: string) => form.getByRole('button', { name }).click();
  const saved = async () => (await context.request.get(app.origin + '/api/web-search-configuration')).json();
  assert.equal(await field('搜索服务').inputValue(), 'bocha');
  await field('搜索服务').selectOption('model');
  assert.equal(await field('搜索端点').inputValue(), '');
  await field('搜索端点').fill(endpoint);
  await field('模型 ID').fill('search-preview');
  await action('测试搜索');
  await page.getByText(/请填写 API Key/).waitFor();
  assert.equal(calls.length, 0);
  await field('API Key').fill('custom-fixture');
  await action('测试搜索');
  await page.getByText(/测试成功/).waitFor();
  assert.equal((await saved()).webSearch.searchProvider, 'bocha');
  assert.equal(calls[0]?.auth, 'Bearer custom-fixture');
  assert.equal(calls[0]?.url, '/v1/chat/completions');
  assert.deepEqual(JSON.parse(calls[0]!.body), { model: 'search-preview', messages: [{ role: 'user', content: 'OpenAI official website' }], web_search_options: {} });
  await action('保存搜索配置');
  await page.getByText(/联网搜索配置已保存/).waitFor();
  assert.ok(!JSON.stringify(await saved()).includes('custom-fixture'));
  assert.equal(await field('API Key').inputValue(), '');
  assert.equal(await field('模型 ID').inputValue(), 'search-preview');
  await action('测试搜索');
  await page.getByText(/测试成功/).waitFor();
  assert.deepEqual(calls[1], calls[0]);
  const output = process.env.SEARCH_QA_OUTPUT;
  if (output) {
    await mkdir(output, { recursive: true });
    await page.screenshot({ path: join(output, 'search.png') });
  }
  await page.setViewportSize({ width: 760, height: 720 });
  await field('搜索服务').selectOption('http');
  await field('认证方式').selectOption('bws-hmac-sha256');
  assert.ok(await field('Secret Key（SK）').isVisible());
  await form.locator('summary').click();
  await field('HTTP 方法').selectOption('GET');
  assert.equal(await field('请求体').isVisible(), false);
  assert.ok(await form.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
  assert.deepEqual(errors, []);
  console.log('Desktop search UI, draft probe, saved probe and narrow layout passed');
} finally {
  await browser.close();
  if (!app.existing) await app.close();
  upstream.close();
  await rm(root, { recursive: true, force: true });
}
