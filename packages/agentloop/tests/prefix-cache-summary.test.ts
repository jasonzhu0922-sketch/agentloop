import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("cache summary counts retries and reported zero while preserving missing failure usage", () => {
  const events = [
    { type: "model.request.completed", data: { request: { phase: "execution", model: "fixture" }, cacheUsageReporting: "reported",
      usage: { inputTokens: 100, cacheReadInputTokens: 60 }, promptDiagnostics: { attempts: [
        { usage: { inputTokens: 40 }, cacheUsageReporting: "reported", cacheReadInputTokens: 0, toolCatalog: { comparison: "initial" } },
        { usage: { inputTokens: 100 }, cacheUsageReporting: "reported", cacheReadInputTokens: 60, toolCatalog: { comparison: "order_only" } },
      ] } } },
    { type: "model.request.failed", data: { request: { phase: "execution", model: "fixture" }, promptDiagnostics: { attempts: [
      { failed: true, cacheUsageReporting: "unreported", toolCatalog: { comparison: "membership_changed" } },
    ] } } },
  ];
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("../scripts/summarize-prefix-cache.mjs", import.meta.url)), "-"],
    { input: JSON.stringify(events), encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const { groups: [summary] } = JSON.parse(result.stdout);
  assert.equal(summary.httpAttemptsObserved, 3);
  assert.equal(summary.observedAttemptInputTokens, 140);
  assert.equal(summary.observedUncachedInputTokens, 80);
  assert.equal(summary.attemptsWithExplicitZeroRead, 1);
  assert.equal(summary.attemptsWithoutUsage, 1);
  assert.equal(summary.attemptCacheReadCoverage, 2 / 3);
  assert.equal(summary.failed, 1);
  assert.deepEqual(summary.toolChangeReasons, { initial: 1, order_only: 1, membership_changed: 1 });
});
