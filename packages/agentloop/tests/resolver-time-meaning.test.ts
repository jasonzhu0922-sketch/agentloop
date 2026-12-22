import assert from 'node:assert/strict';
import test from 'node:test';
import { parseResolverTimeRequirements, prepareResolverTimeRequirements, RESOLVER_TIME_REQUIREMENTS_SCHEMA } from '../src/runtime/resolver-time-requirements.ts';
import { createRuntimeClock } from '../src/runtime/runtime-clock.ts';

const input = '查询宝武资源 2026 年10月的账套名称';
const clock = createRuntimeClock(Date.parse('2026-12-18T14:08:16.872Z'), 'Asia/Shanghai');

test('the recorded rephrased local period is accepted without an original-substring requirement', () => {
  const value = [{ kind: 'interval', role: '账套', expression: '宝武资源 2026年10月的账套名称', period: '2026-10' }];
  assert.equal(input.includes(value[0].expression), false);
  const parsed = parseResolverTimeRequirements(value, clock);
  assert.deepEqual(parsed.diagnostics, []);
  assert.deepEqual(prepareResolverTimeRequirements(parsed.requirements).temporalRoles.map(item => item.expression),
    ['宝武资源 2026年10月的账套名称']);
});

test('a rephrased fixed month reaches exact Runtime boundaries without a resolver correction', () => {
  const parsed = parseResolverTimeRequirements([{ kind: 'interval', expression: '2026年10月', period: '2026-10' }], clock);
  assert.deepEqual(parsed.diagnostics, []);
  const prepared = prepareResolverTimeRequirements(parsed.requirements);
  assert.equal(prepared.temporalScope?.startInclusive, '2026-09-30T16:00:00.000Z');
  assert.equal(prepared.temporalScope?.endExclusive, '2026-10-31T16:00:00.000Z');
  assert.deepEqual(prepared.pendingTemporalRequirements, []);
});

test('unresolved meaning is preserved for the existing adoption workflow instead of rejected as a quote mismatch', () => {
  const expression = 'the company reporting month of October 2026';
  const parsed = parseResolverTimeRequirements([{ kind: 'business_calendar', expression }], clock, undefined, true);
  assert.deepEqual(parsed.diagnostics, []);
  const prepared = prepareResolverTimeRequirements(parsed.requirements);
  assert.equal(prepared.temporalScope, undefined);
  assert.deepEqual(prepared.pendingTemporalRequirements, [{ expression }]);
});

test('paraphrasing permission retains kind, shape, length and duplicate validation', () => {
  assert.match(RESOLVER_TIME_REQUIREMENTS_SCHEMA.items.properties.expression.description, /paraphrasing is allowed/i);
  const parsed = parseResolverTimeRequirements([{ kind: 'invalid', expression: 'October 2026' },
    { kind: 'interval', expression: '' }, { kind: 'interval', role: '账套', period: '2026-10', expression: 'x'.repeat(241) }], clock);
  assert.equal(parsed.diagnostics.length, 3);
  assert.equal(parseResolverTimeRequirements([{ kind: 'interval', role: '账套', expression: 'October 2026', period: '2026-10' },
    { kind: 'interval', role: '账套', expression: 'October 2026', period: '2026-10' }], clock).diagnostics.length, 1);
});
