import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { createWebServer } from '../web/server.mjs';

const chrome = process.env.CHROME_EXECUTABLE ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

test('Web scrollbars hide after 800ms, reset on scrolling, and cover dynamic nested scrollers', { skip: !existsSync(chrome) }, async () => {
  const server = createWebServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let browser;
  try {
    browser = await chromium.launch({ executablePath: chrome, headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => sessionStorage.setItem('agentloop.multi-runtime.auth-token.v1', 'fixture'));
    await page.route(url => url.pathname.startsWith('/api/'), route => {
      const path = new URL(route.request().url()).pathname;
      const body = path.endsWith('/auth/me')
        ? { user: { id: 'owner', email: 'owner@example.test' }, tenant: { id: 'tenant' } }
        : path.endsWith('/models') ? { models: [] }
          : path.endsWith('/conversations') ? { conversations: [], hasMore: false } : {};
      return route.fulfill({ json: body });
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/app`);
    await page.waitForLoadState('networkidle');
    await page.evaluate(() => {
      document.querySelector('#sessions').innerHTML = '<div style="height:4000px">Scroll fixture</div>';
      // Created after installation; horizontal scrolling must work as well.
      const nested = document.createElement('div');
      nested.id = 'nested-scroll-fixture';
      nested.style.cssText = 'width:200px;height:100px;overflow:auto';
      nested.innerHTML = '<div style="width:1000px;height:500px">Nested scroll fixture</div>';
      document.querySelector('#messages').append(nested);
    });
    const state = selector => page.locator(selector).evaluate(el => ({
      active: el.classList.contains('is-scrolling'),
      color: getComputedStyle(el).scrollbarColor,
      width: el.clientWidth,
      top: el.scrollTop,
      left: el.scrollLeft,
    }));
    const idle = await state('#sessions');
    assert.equal(idle.color, 'rgba(0, 0, 0, 0) rgba(0, 0, 0, 0)');
    await page.locator('#sessions').hover();
    await page.mouse.wheel(0, 200);
    await page.waitForFunction(() => document.querySelector('#sessions').classList.contains('is-scrolling'));
    const active = await state('#sessions');
    assert.ok(active.top > 0);
    assert.notEqual(active.color, idle.color);
    assert.equal(active.width, idle.width);
    // Deterministic timeout checks after a real wheel scroll has settled.
    await page.clock.install();
    await page.clock.runFor(500);
    await page.locator('#sessions').evaluate(el => { el.scrollTop += 100; });
    await page.waitForFunction(() => document.querySelector('#sessions').scrollTop >= 300);
    // Flush native scroll delivery before advancing the inactivity timer.
    await page.clock.runFor(20);
    await page.clock.runFor(500);
    assert.equal((await state('#sessions')).active, true);
    await page.clock.runFor(300);
    const hidden = await state('#sessions');
    assert.equal(hidden.active, false);
    assert.equal(hidden.color, idle.color); // Pointer still hovers over the list.
    assert.equal(hidden.width, idle.width);
    await page.locator('#nested-scroll-fixture').evaluate(el => {
      el.scrollLeft = 100;
      el.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    await page.clock.runFor(20);
    const nested = await state('#nested-scroll-fixture');
    assert.equal(nested.left, 100);
    assert.equal(nested.active, true);
    assert.equal((await state('#conversation-scroll')).active, false);
    await page.clock.runFor(800);
    assert.equal((await state('#nested-scroll-fixture')).color, idle.color);
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
