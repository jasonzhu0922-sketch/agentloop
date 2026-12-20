import assert from 'node:assert/strict';
import test from 'node:test';
import { revealPlan } from '../../../packages/agentloop-conversation-ui/process.js';

// Exercise card replacement with a controlled animation clock and text nodes.
function scene() {
  let now = 0; let frames = []; let reduced = false;
  const view = { performance: { now: () => now }, matchMedia: () => ({ matches: reduced }), requestAnimationFrame: fn => frames.push(fn) };
  const document = { defaultView: view, createTreeWalker: plan => {
    let index = 0; return { nextNode: () => plan.nodes[index++] };
  } };
  const card = (text, hidden = false) => {
    const plan = text === undefined ? undefined : { nodes: text.map(data => ({ data })), ownerDocument: document, isConnected: true,
      closest: () => hidden, get textContent() { return this.nodes.map(node => node.data).join(''); } };
    return { plan, querySelector: () => plan };
  };
  return { card, reduced: () => { reduced = true; }, tick(time) { now = time; const pending = frames; frames = []; pending.forEach(fn => fn(now)); }, get pending() { return frames.length; } };
}

test('new plan reveals quickly, survives poll replacement and never splits a Unicode character', () => {
  const ui = scene(); const original = ['创建😀报告', '保存文件'];
  const empty = ui.card(); const first = ui.card(original);
  revealPlan(first, empty, true);
  assert.equal(first.plan.textContent, '');
  ui.tick(120);
  const partial = first.plan.textContent;
  assert.ok(partial.length > 0 && partial.length < original.join('').length);
  assert.doesNotMatch(partial, /[\uD800-\uDBFF]$/u);
  const next = ui.card(original);
  first.plan.isConnected = false;
  revealPlan(next, first, true);
  assert.equal(next.plan.textContent, partial);
  ui.tick(300);
  assert.equal(next.plan.textContent, original.join(''));
  assert.equal(ui.pending, 0);
  const updated = ui.card(original);
  revealPlan(updated, next, true);
  assert.equal(updated.plan.textContent, original.join(''));
  assert.equal(ui.pending, 0);
});

test('history, terminal, hidden and reduced-motion plans show full text immediately', () => {
  for (const mode of ['history', 'terminal', 'hidden', 'reduced']) {
    const ui = scene(); const previous = ui.card(); const next = ui.card(['执行步骤'], mode === 'hidden');
    if (mode === 'reduced') ui.reduced();
    revealPlan(next, mode === 'history' ? undefined : previous, mode !== 'terminal');
    assert.equal(next.plan.textContent, '执行步骤', mode);
    assert.equal(ui.pending, 0, mode);
  }
});

test('removed cards stop scheduling and terminal replacement shows the complete plan', () => {
  const ui = scene(); const next = ui.card(['执行步骤']);
  revealPlan(next, ui.card(), true);
  const terminal = ui.card(['执行步骤']);
  revealPlan(terminal, next, false);
  assert.equal(terminal.plan.textContent, '执行步骤');
  next.plan.isConnected = false;
  ui.tick(100);
  assert.equal(ui.pending, 0);
});

test('reveal follows the bottom but preserves a reader who has scrolled up', () => {
  for (const scrollTop of [0, 100]) {
    const ui = scene(); const scroll = { scrollTop, scrollHeight: 200, clientHeight: 100 };
    revealPlan(ui.card(['执行步骤']), ui.card(), true, scroll);
    scroll.scrollHeight = 220;
    ui.tick(300);
    assert.equal(scroll.scrollTop, scrollTop === 0 ? 0 : 120);
  }
});
