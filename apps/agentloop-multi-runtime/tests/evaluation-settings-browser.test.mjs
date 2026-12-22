import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { AppDatabase } from '@zhujun/agentloop';
import { IdentityService } from '@zhujun/agentloop-identity';
import { AgentRegistry } from '../src/platform/registry.ts';
import { ControlPlaneStore } from '../src/router/persistence/control-plane-store.ts';
import { RouterService } from '../src/router/service/router-service.ts';
import { RunSettingsService } from '../src/router/settings/run-settings-service.ts';
import { platformAdminRequest } from '../src/router/admin/service/platform-admin-service.ts';
import { createRouterHttpServer } from '../src/router/api/router-api.ts';
import { createWebServer } from '../web/server.mjs';
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const evidence = fileURLToPath(new URL('../../../verification/runtime-tail-cache-b416e67e/browser/', import.meta.url));
async function listen(server) { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return 'http://127.0.0.1:' + server.address().port; }
async function close(server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
test('admin evaluation page saves real SQL settings, shows pending and active states, handles stale saves and fits mobile', { skip: !existsSync(chrome) }, async () => {
 const db = new AppDatabase(':memory:'), accounts = new AppDatabase(':memory:'), registry = new AgentRegistry(db), store = new ControlPlaneStore(db, registry); await store.ready();
 const settings = new RunSettingsService(db, registry), identity = new IdentityService(accounts);
 const owner = await identity.register('evaluation-admin@example.test', 'synthetic-long-password');
 await store.seedRuntimes([{ id: 'general-01', endpoint: 'http://fixture', profile: 'general', capabilities: [], maxConcurrentRuns: 2, activeRunCount: 0, status: 'ready' }]);
 const heartbeat = async config => store.heartbeat({ runtimeId: 'general-01', status: 'ready', activeRunCount: 0, queuedRunCount: 0, observedAt: Date.now(), runSettings: config });
 await heartbeat({ revision: 0, assessmentMode: 'advisory' });
 const router = createRouterHttpServer(new RouterService({ store, endpointFactory: () => { throw new Error('no dispatch expected'); } }), { identity,
  platformAdmin: (principal, method, path, body) => platformAdminRequest(registry, principal, [owner.principal], method, path, body, undefined, undefined, () => store.adminOperations(), undefined, settings),
 });
 const upstream = await listen(router), web = createWebServer({ routerUpstreamUrl: upstream }); const origin = await listen(web);
 const browser = await chromium.launch({ executablePath: chrome, headless: true });
 try {
  await mkdir(evidence, { recursive: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } }), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(token => sessionStorage.setItem('agentloop.multi-runtime.auth-token.v1', token), owner.token);
  await page.goto(origin + '/admin/evaluation');
  await page.getByRole('heading', { name: '答案评估', exact: true }).waitFor();
  assert.equal(await page.locator('#assessment-mode').inputValue(), 'advisory');
  await page.locator('#assessment-mode').selectOption('auto_approve');
  assert.equal(await page.locator('select#runtime-prompt-layout').count(), 0);
  await page.getByText('长历史与工作契约前缀', { exact: true }).waitFor();
  await page.getByRole('button', { name: '保存运行设置', exact: true }).click();
  await page.getByText('已保存 · 配置修订 1', { exact: true }).waitFor();
  await page.getByText('待重启应用', { exact: true }).waitFor();
  assert.equal((await settings.snapshot()).promptLayout, 'history-prefix-v2');
  await page.screenshot({ path: evidence + 'pending-desktop.png', fullPage: true });
  await page.reload(); await page.locator('#assessment-mode').waitFor();
  assert.equal(await page.locator('#assessment-mode').inputValue(), 'auto_approve');
  await heartbeat({ revision: 1, assessmentMode: 'auto_approve', promptLayout: 'history-prefix-v2' });
  await page.locator('#refresh').click(); await page.getByText('已生效 · 配置修订 1', { exact: true }).waitFor();
  await settings.save({ expectedRevision: 1, assessmentMode: 'auto_approve' }, 'same-policy');
  assert.equal((await settings.snapshot()).revision, 1);
  // A previous administrator may have saved identical values under a later revision.
  const samePolicy = { ...await settings.snapshot(), revision: 2 };
  await registry.put('runtime-run-settings', 'current', samePolicy);
  await page.locator('#refresh').click();
  await page.getByText('已保存 · 配置修订 2', { exact: true }).waitFor();
  await page.getByText('已生效 · 配置修订 1', { exact: true }).waitFor();
  assert.equal(await page.getByText('待重启应用', { exact: true }).count(), 0);
  await registry.put('runtime-run-settings', 'current', { ...samePolicy, revision: 1 });
  await page.locator('#refresh').click();

  await page.screenshot({ path: evidence + 'active-desktop.png', fullPage: true });
  await settings.save({ expectedRevision: 1, assessmentMode: 'advisory' }, 'another-admin');
  await page.getByRole('button', { name: '保存运行设置', exact: true }).click();
  await page.locator('#evaluation-error').getByText('运行设置已被其他管理员更新，请刷新后重新编辑。', { exact: true }).waitFor();
  assert.equal((await settings.snapshot()).revision, 2);
  await page.locator('#refresh').click(); await page.getByText('已保存 · 配置修订 2', { exact: true }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(() => document.querySelector('#sidebar').getBoundingClientRect().right <= 1);
  await page.locator('#toast').waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await page.screenshot({ path: evidence + 'mobile.png', fullPage: true });
  assert.deepEqual(errors, []);
 } finally { await browser.close(); await close(web); await close(router); await db.close(); await accounts.close(); }
});
