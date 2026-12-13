import { readFile } from "node:fs/promises";
const file = process.argv[2];
if (!file) throw new Error("Usage: node summarize-prefix-cache.mjs EVENTS_JSON_OR_JSONL");
const content = await readFile(file, "utf8");
let events;
try { const value = JSON.parse(content); events = Array.isArray(value) ? value : value.events; }
catch { events = content.trim().split("\n").filter(Boolean).map(line => JSON.parse(line)); }
if (!Array.isArray(events)) throw new Error("Expected an event array, {events: []}, or JSONL");
const groups = new Map();
for (const event of events) {
  if (event.type !== "model.request.completed" && event.type !== "model.request.failed") continue;
  const data = event.data ?? {};
  const key = JSON.stringify({ runId: event.runId ?? data.runId ?? "unknown", model: data.request?.model ?? "unknown", phase: data.request?.phase ?? "unknown", layout: data.promptDiagnostics?.promptLayout ?? data.request?.promptLayout ?? "unknown" });
  const group = groups.get(key) ?? { ...JSON.parse(key), completed: 0, failed: 0, cacheReported: 0, comparableRequests: 0, comparableInputTokens: 0, cacheReadInputTokens: 0, inputTokens: 0, outputTokens: 0, httpAttemptsObserved: 0, retryInputTokensObserved: 0, firstVisibleMs: [], durationMs: [] };
  if (event.type === "model.request.failed") group.failed++;
  else {
    group.completed++;
    if (data.cacheUsageReporting === "reported") group.cacheReported++;
    if (data.cacheUsageReporting === "reported" && typeof data.usage?.cacheReadInputTokens === "number" && data.usage.inputTokens > 0) {
      group.comparableRequests++; group.comparableInputTokens += data.usage.inputTokens; group.cacheReadInputTokens += data.usage.cacheReadInputTokens;
    }
    group.inputTokens += data.usage?.inputTokens ?? 0;
    group.outputTokens += data.usage?.outputTokens ?? 0;
    if (typeof data.timeToFirstVisibleOutputMs === "number") group.firstVisibleMs.push(data.timeToFirstVisibleOutputMs);
    if (typeof data.durationMs === "number") group.durationMs.push(data.durationMs);
  }
  const attempts = data.promptDiagnostics?.attempts ?? [];
  group.httpAttemptsObserved += attempts.length;
  for (const attempt of attempts.slice(0, event.type === "model.request.failed" ? attempts.length : -1)) group.retryInputTokensObserved += attempt.usage?.inputTokens ?? 0;
  groups.set(key, group);
}
const quantile = (values, fraction) => { const sorted = [...values].sort((a,b) => a-b); return sorted.length ? sorted[Math.ceil(sorted.length*fraction)-1] : undefined; };
console.log(JSON.stringify({ groups: [...groups.values()].map(({ firstVisibleMs, durationMs, ...group }) => ({ ...group,
  cacheReportingCoverage: group.completed ? group.cacheReported/group.completed : undefined,
  cacheReadRatio: group.comparableInputTokens ? group.cacheReadInputTokens/group.comparableInputTokens : undefined,
  p50FirstVisibleMs: quantile(firstVisibleMs,.5), p95FirstVisibleMs: quantile(firstVisibleMs,.95), p50DurationMs: quantile(durationMs,.5),
})), limitations: ["Group only comparable provider input-token definitions; do not pool different providers", "Missing historical cache state remains unknown; token totals cover reported usage only", "Retry accounting covers observed attempts with reported usage; providers may bill unreported failures", "No prices configured: monetary cost is not calculated"] }, null, 2));
