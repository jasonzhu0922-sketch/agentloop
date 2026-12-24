import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { createWebServer } from '../web/server.mjs';
import { persistSessions } from '../web/user/state/session-persistence.js';

const chrome = process.env.CHROME_EXECUTABLE ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const sha256 = 'a'.repeat(64);
const registration = { status: 'registered', sourceRunId: 'run', registeredAt: 1, versionId: sha256 };

test('session cache preserves registered snapshot identity alongside the workspace observation', () => {
  const file = { runId: 'run', path: 'map.svg', name: 'map.svg', bytes: 123, sha256 };
  const artifacts = [{ ...file, id: 'snapshot', registration }, { ...file, id: 'stage' }];
  let saved;
  persistSessions({ setItem(_, value) { saved = JSON.parse(value); } }, [
    { id: 'one', messages: [{ role: 'assistant', id: 'reply', artifacts }] },
  ]);
  const [snapshot, stage] = saved[0].messages[0].artifacts;
  assert.deepEqual(snapshot.registration, registration);
  assert.equal(stage.registration, undefined);
  assert.equal(snapshot.sha256, stage.sha256);
});

test('reply Markdown binds raw and encoded paths to the same assignment before browser navigation', { skip: !existsSync(chrome) }, async () => {
  const name = '上海至甘肃兰州自驾路线图.svg';
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="320"><circle r="20"/></svg>';
  const output = [
    `![路线图](${name})`,
    `[查看路线图](./${encodeURIComponent(name)})`,
    `[![缩略图](a/map.svg)](${name})`,
    '[原始数据](data.zip) [外部](https://example.test/map.svg) `[示例](data.zip)`',
    '![缺失](missing.svg) [重名](map.svg) [越界](%2e%2e/map.svg) ![失败](failed.svg)',
    '[版本不同](versions.svg)',
  ].join('\n\n');
  const image = { runId: 'run', name, path: name, mimeType: 'image/svg+xml', previewable: true, role: 'process', bytes: Buffer.byteLength(svg), sha256 };
  const artifacts = [
    { ...image, id: 'stage', verification: { delivery: 'uncommitted' } },
    { ...image, id: 'route', registration },
    { ...image, id: 'revision', name: 'versions.svg', path: 'versions.svg', registration },
    { ...image, id: 'old', name: 'versions.svg', path: 'versions.svg', sha256: 'b'.repeat(64) },
    { ...image, id: 'other', path: 'a/map.svg', name: 'map.svg', registration },
    { ...image, id: 'third', path: 'b/map.svg', name: 'map.svg' },
    { ...image, id: 'failed', path: 'failed.svg', name: 'failed.svg' },
    { id: 'data', name: 'data.zip', path: 'data.zip', previewable: false },
  ];
  const server = createWebServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const errors = [], reads = [];
    let reloadOrder = false;
    page.on('pageerror', err => errors.push(err.message));
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (/\.(svg|zip)$/i.test(path) && !path.startsWith('/shared/')) errors.push(path);
    });
    await page.addInitScript(() => sessionStorage.setItem('agentloop.multi-runtime.auth-token.v1', 'fixture'));
    await page.route(url => url.pathname.startsWith('/api/'), async route => {
      const path = new URL(route.request().url()).pathname;
      let body = {};
      if (path.endsWith('/auth/me')) body = { user: { id: 'owner', email: 'owner@example.test' }, tenant: { id: 'tenant' } };
      else if (path.endsWith('/agents')) body = { agents: [{ agentId: 'general-agent', displayName: 'General' }] };
      else if (path.endsWith('/models')) body = { models: [{ key: 'model', displayName: 'Model' }] };
      else if (path.endsWith('/conversations')) body = { conversations: [{ id: 'one', title: 'History', agentId: 'general-agent', runCount: 1, createdAt: 1, updatedAt: 2 }] };
      else if (path.endsWith('/conversations/one')) body = { turns: [{ clientMessageId: 'user', input: '绘图', createdAt: 1,
        assignment: { id: 'task', hasRun: true, runtimeId: 'cloud', remoteRunId: 'run' },
        finalTurn: { status: 'completed', assistantOutput: output, completedAt: 2 } }] };
      else if (path.endsWith('/assignments/task')) body = { run: { status: 'completed', output, finishedAt: 2 } };
      else if (path.endsWith('/artifacts')) body = { artifacts: reloadOrder ? [...artifacts].reverse() : artifacts };
      else if (path.includes('/artifacts/')) {
        const headers = route.request().headers();
        if (headers.authorization !== 'Bearer fixture' || headers['x-user-id'] !== 'owner' || headers['x-tenant-id'] !== 'tenant') errors.push('missing identity');
        if (path.endsWith('/assignments/task/artifacts/failed')) return route.fulfill({ status: 404 });
        reads.push(path);
        return route.fulfill({ contentType: 'image/svg+xml', body: svg });
      }
      else if (path.endsWith('/events')) body = { events: [] };
      else if (path.endsWith('/rounds')) body = { rounds: [] };
      else if (path.endsWith('/messages')) body = { messages: [] };
      return route.fulfill({ json: body });
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/app`);
    const reply = page.locator('.msg.assistant .live-output-text');
    for (const reload of [false, true]) {
      reloadOrder = reload;
      await page.setViewportSize({ width: reload ? 1000 : 1600, height: 950 });
      if (reload) await page.reload();
      await page.locator('[data-session="one"]').click();
      const picture = reply.locator('img.md-image[alt="路线图"]');
      await picture.waitFor();
      assert.equal(await reply.locator('[data-artifact-preview="route"]').count(), 3);
      assert.match(await reply.innerText(), /版本不同（本轮有多个同名文件）/);
      await reply.locator('[data-artifact-preview="route"] img[alt="缩略图"]').waitFor();
      assert.ok(await picture.evaluate(img => img.src.startsWith('blob:') && img.naturalWidth > 0));
      await reply.getByText('失败（图片加载失败）').waitFor();
      assert.match(await reply.innerText(), /缺失（本轮未找到该文件）.*重名（本轮有多个同名文件）.*越界（无效的文件路径）/);
      assert.equal(await reply.locator('a').getAttribute('href'), 'https://example.test/map.svg');
      assert.equal(await reply.locator('code').innerText(), '[示例](data.zip)');
      assert.equal(await reply.locator('[data-artifact-download]').getAttribute('data-artifact-download'), 'data');
      await (reload ? picture : reply.getByRole('button', { name: '查看路线图' })).click();
      const preview = page.locator(reload ? '.preview-dialog img.preview-image' : '#artifact-inline-preview img.preview-image');
      await preview.waitFor();
      assert.equal(await preview.getAttribute('alt'), name);
      assert.ok(await preview.evaluate(img => img.naturalWidth > 0));
      assert.equal(page.context().pages().length, 1);
    }
    assert.ok(reads.filter(path => path.endsWith('/route')).length >= 4);
    assert.deepEqual([...new Set(reads)].sort(), ['/api/v1/assignments/task/artifacts/other', '/api/v1/assignments/task/artifacts/route']);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
});
