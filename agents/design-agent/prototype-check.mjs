import { badRequest } from '@zhujun/agentloop';
import { chromium } from 'playwright-core';
import readPlan from './skills/ui-ux-pro-max/scripts/plan.cjs';

// Never open a file: URL, load workspace scripts in Node, or use a personal profile.
const address = 'https://prototype.invalid/';
const policy = "sandbox allow-scripts allow-same-origin; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'";
const decode = bytes => new TextDecoder('utf-8', { fatal: true }).decode(bytes);

// Only return fixed categories and coordinates. Page exceptions and browser
// logs can contain arbitrary document text. Map against these exact bytes.
function scriptDiagnostic(event, html) {
  const type = ['SyntaxError','ReferenceError','TypeError'].includes(event.name) ? event.name : 'Error';
  const access = type === 'TypeError' && /^Cannot (read|set) properties of (undefined|null)\b/.exec(event.message);
  let reason = '脚本异常 ' + type;
  if (access) reason += '，无法' + (access[1] === 'read' ? '读取 ' : '设置 ') + access[2] + ' 的属性';
  const location = /prototype\.invalid\/:(\d{1,9}):(\d{1,9})\b/.exec(event.stack ?? '');
  if (!location) return reason;
  const line = Number(location[1]), column = Number(location[2]);
  reason += '，行列 ' + line + ':' + column;
  const marker = '\n<script data-source="app.js">\n';
  const normalized = html.replace(/\r\n?/g, '\n');
  const start = normalized.indexOf(marker);
  if (start < 0 || start !== normalized.lastIndexOf(marker)) return reason;
  const script = start + marker.length;
  const end = normalized.indexOf('</script>', script);
  if (end < 0) return reason;
  const row = line - (normalized.slice(0, script).match(/\n/g)?.length ?? 0);
  const sourceLine = normalized.slice(script, end).split('\n')[row - 1];
  if (!sourceLine || column > sourceLine.length + 1) return reason;
  // Asset expansion preserves lines but may move columns.
  return reason + '，源稿 app.js:' + row + (sourceLine.slice(0, column).includes('data:image/') ? '' : ':' + column);
}

export async function checkPrototype({ path, content, sha256, readCompanion }) {
  if (!/\.html?$/i.test(path)) return;
  let browser, timer, error, probe, step = 0, phase = 'HTML 需要有效的 UTF-8 编码';
  const fail = reason => { error ??= reason; };
  try {
    const html = decode(content);
    phase = '请检查同目录的 ' + path + '.check.json 及其 UTF-8 编码';
    const companion = await readCompanion('.check.json');
    const source = companion && decode(companion);
    let plan;
    try { plan = readPlan(source); }
    catch (cause) { fail(cause.message); throw cause; }
    const { viewport, checks } = plan;
    phase = '无法启动沙箱 Chromium，请检查视觉设计师的浏览器安装';
    browser = await chromium.launch({ chromiumSandbox: true, headless: true, timeout: 10000,
      env: { LANG: 'en_US.UTF-8', PATH: '/usr/bin:/bin' } });
    timer = setTimeout(() => {
      fail('页面无响应或检查超时');
      void browser.close().catch(() => {});
    }, 20000);
    phase = '页面加载失败';
    const context = await browser.newContext({ viewport, offline: true, serviceWorkers: 'block',
      acceptDownloads: false, permissions: [] });
    const page = await context.newPage();
    page.setDefaultTimeout(2000);
    let served = false;
    await context.route('**/*', route => {
      if (!served && route.request().isNavigationRequest() && route.request().url() === address) {
        served = true;
        return route.fulfill({ body: Buffer.from(content), contentType: 'text/html; charset=utf-8',
          headers: { 'Content-Security-Policy': policy } });
      }
      fail('页面依赖外部资源或离开了原型');
      return route.abort();
    });
    page.on('pageerror', event => { if (!error) fail(scriptDiagnostic(event, html)); });
    page.on('console', msg => { if (msg.type() === 'error') fail('控制台报错，请检查脚本和离线资源'); });
    page.on('dialog', dialog => { fail('出现阻塞对话框'); void dialog.dismiss().catch(() => {}); });
    await page.goto(address);
    const inspect = async () => {
      const issue = await page.evaluate(async () => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const text = document.body?.innerText?.trim() ?? '';
        if (/\$\{[^{}\n]{1,240}\}/.test(text) || text.includes('\uFFFD')) return '页面残留模板变量或替换字符，请检查 script 闭合与变量注入';
        if (!text && !document.querySelector('svg,img,canvas,video')) return '页面为空';
        const ids = new Set();
        for (const { id } of document.querySelectorAll('[id]')) {
          if (id && ids.has(id)) return '页面存在重复 id' + (/^[\w-]{1,80}$/.test(id) ? ' #' + id : '') + '，请检查是否重复拼接组件或页面';
          ids.add(id);
        }
        if ([...document.images].some(img => img.getClientRects().length && img.complete && !img.naturalWidth)) return '存在损坏的图片';
        if (document.documentElement.scrollWidth > innerWidth + 2) return '页面出现横向溢出';
      });
      if (issue) fail(issue);
      if (error) throw Error('invalid_page');
    };
    await inspect();
    const interactive = await page.evaluate(() => !!document.querySelector(
      'button:not([disabled]),[role="button"],[onclick],a[href],input:not([type="hidden"]),select,textarea'));
    if (interactive && !checks.some(check => check.actions.length)) {
      fail('请为可操作控件写 ' + path + '.check.json，例如 {"steps":[{"click":"#next","expect":"#detail"}]}，再登记 HTML');
      throw Error('missing_flow');
    }
    const find = css => page.locator('css=' + css);
    let observedChange = false;
    for (const { actions, step: assertion, expect, text } of checks) {
      step = assertion;
      const target = find(expect);
      probe = { locator: target, field: 'expect' };
      phase = '请使用唯一的 CSS 选择器检查预期结果';
      const before = actions.length && await target.isVisible() ? (await target.innerText()).trim() : undefined;
      for (const action of actions) {
        step = action.step;
        phase = '操作控件不可用，请核对选择器与当前页面';
        probe = { locator: find(action.click ?? action.fill), field: action.click ? 'click' : 'fill' };
        if (action.click) await probe.locator.click();
        else await probe.locator.fill(action.value);
        if (step !== assertion) await inspect();
      }
      step = assertion;
      probe = { locator: target, field: 'expect' };
      phase = '预期元素未显示';
      await target.waitFor({ state: 'visible' });
      if (text !== undefined) {
        probe.text = text;
        phase = '显示值与预期不符，请核对 expect 选中元素的完整可见文字';
        await page.waitForFunction(({ expect, text }) =>
          document.querySelector(expect)?.innerText?.trim() === text, {expect, text});
        if ((await target.innerText()).trim() !== text) throw Error('changed_text');
      }
      await inspect();
      if (actions.length && before !== (await target.innerText()).trim()) observedChange = true;
    }
    if (interactive && !observedChange) {
      fail('操作后未验证到变化，请检查事件绑定并断言新出现的元素或变化后的文字');
      throw Error('unchanged_flow');
    }
  } catch {
    if (!error && probe) {
      const count = await probe.locator.count().catch(() => undefined);
      if (count !== undefined && count !== 1) phase += '，' + probe.field + ' 匹配 ' + count + ' 个元素，需要 1 个';
      else if (count === 1 && probe.field !== 'expect') {
        const blocked = await probe.locator.evaluate(control => {
          const modal = document.querySelector('dialog:modal');
          if (modal && !modal.contains(control)) return 'modal';
          if (control.matches(':disabled,[aria-disabled="true"]')) return 'disabled';
          if (!control.getClientRects().length) return 'hidden';
        }, undefined, {timeout:250}).catch(() => undefined);
        if (blocked === 'modal') phase += '，弹窗仍挡住目标，请检查上一步是否关闭 dialog';
        if (blocked === 'disabled') phase += '，控件处于禁用状态';
        if (blocked === 'hidden') phase += '，控件或父节点处于隐藏状态';
      } else if (count === 1 && probe.text !== undefined) {
        const actual = await probe.locator.innerText({ timeout: 250 }).catch(() => undefined);
        if (actual !== undefined) {
          const value = actual.trim();
          phase += value.includes(probe.text) ? '，预期仅为实际文字的一部分' :
            '，预期 ' + probe.text.length + ' 字符，实际 ' + value.length + ' 字符';
        }
      } else if (count === 1) phase += '，已找到目标，请检查页面切换与父节点显示样式';
    }
    throw badRequest('HTML 验收失败（' + (step ? '第 ' + step + ' 步' : '初始页') + '）' + (error ?? phase),
      { reason: 'prototype_check_failed', path, sha256, step });
  } finally {
    clearTimeout(timer);
    await browser?.close();
  }
}
