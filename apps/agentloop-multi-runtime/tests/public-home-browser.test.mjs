import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { createWebServer } from '../web/server.mjs';
import { staticFilePath } from '../web/server/shared/static-files.mjs';

const chrome = process.env.CHROME_EXECUTABLE ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

test('public homepage, authenticated workspace, and public product routes keep distinct entry points', async t => {
  assert.ok(staticFilePath('/')?.endsWith('/web/home/index.html'));
  assert.equal(staticFilePath('/index.html'), staticFilePath('/'));
  assert.ok(staticFilePath('/app')?.endsWith('/web/user/index.html'));
  assert.equal(staticFilePath('/server.mjs'), undefined);

  const root = await mkdtemp(join(tmpdir(), 'agentloop-public-home-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const arm = join(root, 'production-arm64'), intel = join(root, 'production-x64'), external = join(root, 'outside');
  await mkdir(arm); await mkdir(intel); await mkdir(external);
  await Promise.all([
    writeFile(join(arm, 'desktop-3.pkg'), Buffer.from('signed-installer-release-3')),
    writeFile(join(arm, 'desktop-8.pkg'), Buffer.from('signed-installer-release-8')),
    writeFile(join(arm, 'desktop-80.pkg.asc'), 'ignored non-installer'),
    writeFile(join(intel, 'desktop-2.pkg'), Buffer.from('signed-installer-intel')),
    writeFile(join(external, 'desktop-99.pkg'), Buffer.from('outside controlled downloads')),
  ]);
  await symlink(external, join(root, 'production-windows-x64'));

  const server = createWebServer({ desktopUpdateDirectory: root });
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const homepage = await fetch(origin + '/');
  assert.equal(homepage.status, 200);
  assert.match(homepage.headers.get('content-type'), /text\/html/);
  assert.match(await homepage.text(), /开始在线使用/);
  assert.equal((await fetch(origin + '/index.html')).status, 200);
  assert.equal((await fetch(origin + '/app')).status, 200);
  assert.equal((await fetch(origin + '/login?next=%2Fapp')).status, 200);

  const downloadsResponse = await fetch(origin + '/api/public/desktop-downloads');
  assert.equal(downloadsResponse.status, 200);
  assert.equal(downloadsResponse.headers.get('cache-control'), 'no-store');
  const downloads = (await downloadsResponse.json()).platforms;
  assert.deepEqual(downloads, [
    { id: 'mac-arm64', label: 'macOS · Apple 芯片', sequence: 8, url: '/downloads/desktop/production-arm64/desktop-8.pkg' },
    { id: 'mac-x64', label: 'macOS · Intel 芯片', sequence: 2, url: '/downloads/desktop/production-x64/desktop-2.pkg' },
  ]);
  const pkg = await fetch(origin + downloads[0].url);
  assert.equal(pkg.status, 200);
  assert.equal(await pkg.text(), 'signed-installer-release-8');

  const unavailableRoot = await mkdtemp(join(tmpdir(), 'agentloop-public-home-no-releases-'));
  t.after(() => rm(unavailableRoot, { recursive: true, force: true }));
  const noUpdates = createWebServer({ desktopUpdateDirectory: unavailableRoot });
  t.after(async () => { noUpdates.closeAllConnections(); await new Promise(resolve => noUpdates.close(resolve)); });
  noUpdates.listen(0, '127.0.0.1'); await once(noUpdates, 'listening');
  const unavailable = await fetch(`http://127.0.0.1:${noUpdates.address().port}/api/public/desktop-downloads`);
  assert.deepEqual((await unavailable.json()).platforms.map(({ id, url, sequence }) => ({ id, url, sequence })), [
    { id: 'mac-arm64', url: null, sequence: null }, { id: 'mac-x64', url: null, sequence: null },
  ]);
});

test('landing page download choices and narrow-screen layout render in the browser', { skip: !existsSync(chrome) }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'agentloop-public-home-browser-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'production-arm64'));
  await writeFile(join(root, 'production-arm64', 'desktop-12.pkg'), Buffer.from('fixture package'));
  const server = createWebServer({ desktopUpdateDirectory: root });
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.getByRole('heading', { name: /把一个目标/ }).waitFor();
  await page.getByRole('link', { name: /开始在线使用/ }).waitFor();
  await page.getByRole('link', { name: /下载 macOS · Apple 芯片/ }).waitFor();
  assert.equal(await page.locator('#download-options .download-row').count(), 2);
  await page.screenshot({ path: '/tmp/agentloop-public-home-desktop.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  assert.equal(await page.getByRole('link', { name: /开始在线使用/ }).isVisible(), true);
  assert.equal(await page.getByRole('link', { name: /下载 macOS · Apple 芯片/ }).isVisible(), true);
  await page.screenshot({ path: '/tmp/agentloop-public-home-mobile.png', fullPage: true });
  assert.deepEqual(errors, []);
});

