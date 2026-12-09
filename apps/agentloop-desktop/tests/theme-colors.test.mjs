import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('Desktop and Web share the same blue, green and dark semantic palettes', () => {
  const theme = readFileSync(new URL('../web/multi-runtime.css', import.meta.url), 'utf8');
  const web = readFileSync(new URL('../../agentloop-multi-runtime/web/user/styles/styles.css', import.meta.url), 'utf8');
  for (const selector of [':root', ':root[data-theme="green"]', ':root[data-theme="dark"]']) {
    const rule = source => source.slice(source.indexOf(`${selector}{`)).split('}')[0];
    assert.equal(rule(theme), rule(web), `${selector} matches Web`);
  }
  const conversation = readFileSync(new URL('../web/conversation.css', import.meta.url), 'utf8');
  for (const selector of ['.assistant-state.completed', '.live-card.completed', '.event-feedback .live-event-indicator.completed']) {
    const rule = conversation.slice(conversation.indexOf(`${selector} {`)).split('}')[0];
    assert.match(rule, /var\(--completion-accent, var\(--ok\)\)/);
  }
});
