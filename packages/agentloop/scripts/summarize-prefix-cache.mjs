import { summarizeContextComposition } from "./context-composition-summary.mjs";
import { readFile } from "node:fs/promises";
const file = process.argv[2];
if (!file) throw new Error("Usage: node summarize-prefix-cache.mjs EVENTS_JSON_OR_JSONL");
const content = file === "-" ? Buffer.concat(await Array.fromAsync(process.stdin)).toString("utf8") : await readFile(file, "utf8");
let events;
try { const value = JSON.parse(content); events = Array.isArray(value) ? value : value.events; }
catch { events = content.trim().split("\n").filter(Boolean).map(line => JSON.parse(line)); }
if (!Array.isArray(events)) throw new Error("Expected an event array, {events: []}, or JSONL");
const groups = new Map();
for (const event of events) {
  if (event.type !== "model.request.completed" && event.type !== "model.request.failed") continue;
  const data = event.data ?? {};
  const key = JSON.stringify({ runId: event.runId ?? data.runId ?? "unknown", model: data.request?.model ?? "unknown", phase: data.request?.phase ?? "unknown", layout: data.promptDiagnostics?.promptLayout ?? data.request?.promptLayout ?? "unknown" });
  const group = groups.get(key) ?? { ...JSON.parse(key), completed: 0, failed: 0, cacheReported: 0, comparableRequests: 0, comparableInputTokens: 0, cacheReadInputTokens: 0, inputTokens: 0, outputTokens: 0, httpAttemptsObserved: 0, retryInputTokensObserved: 0,
    attemptsWithInputUsage: 0, attemptsWithCacheRead: 0, attemptsWithExplicitZeroRead: 0, attemptsWithoutUsage: 0,
    observedAttemptInputTokens: 0, coveredAttemptInputTokens: 0, observedAttemptCacheReadTokens: 0, observedUncachedInputTokens: 0,
    toolChangeReasons: {}, componentChanges: {}, componentRemovals: {}, diagnosticDurationMs: [], diagnosticBytes: [], firstVisibleMs: [], durationMs: [] };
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
  for (const attempt of attempts) {
    const total = attempt.usage?.inputTokens;
    const read = attempt.cacheUsageReporting === "reported" ? attempt.cacheReadInputTokens : undefined;
    if (typeof total === "number" && Number.isSafeInteger(total) && total >= 0) {
      group.attemptsWithInputUsage++; group.observedAttemptInputTokens += total;
      if (typeof read === "number" && Number.isSafeInteger(read) && read >= 0 && read <= total) {
        group.attemptsWithCacheRead++; group.coveredAttemptInputTokens += total;
        group.observedAttemptCacheReadTokens += read; group.observedUncachedInputTokens += total - read;
        if (read === 0) group.attemptsWithExplicitZeroRead++;
      }
    } else group.attemptsWithoutUsage++;
    const reason = attempt.toolCatalog?.comparison ?? "unknown";
    group.toolChangeReasons[reason] = (group.toolChangeReasons[reason] ?? 0) + 1;
    for (const component of attempt.changedComponents ?? []) group.componentChanges[component] = (group.componentChanges[component] ?? 0) + 1;
    for (const component of attempt.removedComponents ?? []) group.componentRemovals[component] = (group.componentRemovals[component] ?? 0) + 1;
    if (typeof attempt.diagnosticDurationMs === "number") group.diagnosticDurationMs.push(attempt.diagnosticDurationMs);
    group.diagnosticBytes.push(Buffer.byteLength(JSON.stringify(attempt)));
  }
  for (const attempt of attempts.slice(0, event.type === "model.request.failed" ? attempts.length : -1)) group.retryInputTokensObserved += attempt.usage?.inputTokens ?? 0;
  groups.set(key, group);
}
const quantile = (values, fraction) => { const sorted = [...values].sort((a,b) => a-b); return sorted.length ? sorted[Math.ceil(sorted.length*fraction)-1] : undefined; };
console.log(JSON.stringify({ ...(process.argv.includes("--context-composition") ? { contextComposition: summarizeContextComposition(events) } : {}), groups: [...groups.values()].map(({ firstVisibleMs, durationMs, diagnosticDurationMs, diagnosticBytes, ...group }) => ({ ...group,
  cacheReportingCoverage: group.completed ? group.cacheReported/group.completed : undefined,
  cacheReadRatio: group.comparableInputTokens ? group.cacheReadInputTokens/group.comparableInputTokens : undefined,
  p50FirstVisibleMs: quantile(firstVisibleMs,.5), p95FirstVisibleMs: quantile(firstVisibleMs,.95), p50DurationMs: quantile(durationMs,.5),
  p95DurationMs: quantile(durationMs,.95),
  attemptCacheReadCoverage: group.httpAttemptsObserved ? group.attemptsWithCacheRead/group.httpAttemptsObserved : undefined,
  attemptCacheReadRatio: group.coveredAttemptInputTokens ? group.observedAttemptCacheReadTokens/group.coveredAttemptInputTokens : undefined,
  p50DiagnosticDurationMs: quantile(diagnosticDurationMs,.5), p95DiagnosticDurationMs: quantile(diagnosticDurationMs,.95),
  p95DiagnosticBytes: quantile(diagnosticBytes,.95),
})), limitations: ["Group only comparable provider input-token definitions; do not pool different providers", "Missing historical cache state remains unknown; token totals cover reported usage only", "Retry accounting covers observed attempts with reported usage; providers may bill unreported failures", "No prices configured: monetary cost is not calculated"] }, null, 2));
