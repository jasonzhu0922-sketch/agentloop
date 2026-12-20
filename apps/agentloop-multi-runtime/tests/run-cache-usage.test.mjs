import test from 'node:test';
import assert from 'node:assert/strict';
import { runCacheUsageLabel } from '../web/user/presentation/run-cache-usage.js';
import { persistSessions } from '../web/user/state/session-persistence.js';

test('cache rate distinguishes full, partial, explicit zero and unknown usage', () => {
  assert.equal(runCacheUsageLabel({requestCount:2,cacheReadCoveredRequests:2,cacheReadCoveredInputTokens:400,cacheReadCoveredTokens:100}), '缓存命中率 25.0%');
  assert.equal(runCacheUsageLabel({requestCount:3,cacheReadCoveredRequests:2,cacheReadCoveredInputTokens:400,cacheReadCoveredTokens:0}), '缓存命中率 0.0%（已上报 2/3 次请求）');
  assert.equal(runCacheUsageLabel({requestCount:1,cacheReadCoveredRequests:0}), '缓存命中率：未上报');
  assert.equal(runCacheUsageLabel({requestCount:1,cacheReadCoveredRequests:1,cacheReadCoveredInputTokens:0,cacheReadCoveredTokens:0}), '缓存命中率：未上报');
  assert.equal(runCacheUsageLabel({inputTokens:100,cacheReadInputTokens:0}), '缓存命中率：未上报');
});

test('completed conversation cache usage survives browser session compaction', () => {
  let saved;
  const usage={requestCount:3,cacheReadCoveredRequests:2,cacheReadCoveredInputTokens:400,cacheReadCoveredTokens:100};
  persistSessions({setItem(_key,value){saved=value;},removeItem(){}}, [{id:'c',messages:[{id:'m',role:'assistant',status:'completed',usage}]}]);
  const stored=JSON.parse(saved)[0].messages[0].usage;
  assert.deepEqual(stored,usage);
  assert.equal(runCacheUsageLabel(stored), '缓存命中率 25.0%（已上报 2/3 次请求）');
});
