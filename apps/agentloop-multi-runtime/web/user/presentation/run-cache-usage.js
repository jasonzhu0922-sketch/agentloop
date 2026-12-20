/** A hit rate covers only requests with both provider-reported cache reads and input totals. */
export function runCacheUsageLabel(usage) {
  const valid = value => Number.isSafeInteger(value) && value >= 0;
  const covered = usage?.cacheReadCoveredRequests;
  const input = usage?.cacheReadCoveredInputTokens;
  const hits = usage?.cacheReadCoveredTokens;
  if (!valid(covered) || covered === 0 || !valid(input) || input === 0 || !valid(hits) || hits > input) return "缓存命中率：未上报";
  const requests = usage?.requestCount;
  const partial = valid(requests) && requests > covered ? `（已上报 ${covered}/${requests} 次请求）` : "";
  return `缓存命中率 ${(hits / input * 100).toFixed(1)}%${partial}`;
}
