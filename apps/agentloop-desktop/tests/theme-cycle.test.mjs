import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

for (const [name, file, end, key] of [
  ['Desktop', new URL('../web/app.js', import.meta.url), "element('logout').onclick", 'agentloop.desktop.theme.v1'],
  ['Multi Runtime', new URL('../../agentloop-multi-runtime/web/user/app.js', import.meta.url), 'const userSettings = createUserSettings({', 'agentloop.multi-runtime.theme.v1'],
]) {
  test(`${name} defaults to blue and white, cycles themes and migrates purple preferences`, () => {
    const source = readFileSync(file, 'utf8');
    const start = source.indexOf('const themeButton = ');
    const finish = source.indexOf(end, start);
    assert.ok(start >= 0 && finish > start);
    const storage = new Map();
    function load() {
      const button = { setAttribute(name, value) { this[name] = value; }, addEventListener(_event, handler) { this.click = handler; } };
      const document = { documentElement: { dataset: {} } };
      const localStorage = { getItem: name => storage.get(name) ?? null, setItem: (name, value) => storage.set(name, value) };
      runInNewContext(source.slice(start, finish), { element: () => button, $: () => button, document, localStorage });
      return { button, document };
    }
    const first = load();
    assert.equal(first.document.documentElement.dataset.theme, 'light');
    assert.match(first.button['aria-label'], /蓝白/);
    first.button.click();
    assert.equal(first.document.documentElement.dataset.theme, 'green');
    assert.equal(load().document.documentElement.dataset.theme, 'green');
    first.button.click();
    assert.equal(first.document.documentElement.dataset.theme, 'dark');
    assert.equal(load().document.documentElement.dataset.theme, 'dark');
    first.button.click();
    assert.equal(first.document.documentElement.dataset.theme, 'light');
    assert.equal(storage.get(key), 'light');
    for (const old of ['purple', 'invalid']) {
      storage.set(key, old);
      const migrated = load();
      assert.equal(migrated.document.documentElement.dataset.theme, 'light');
      assert.equal(storage.get(key), 'light');
      assert.equal(load().document.documentElement.dataset.theme, 'light');
    }
  });
}
