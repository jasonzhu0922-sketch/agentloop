import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { LlmProviderRegistry } from "../../packages/agentloop/src/runtime/provider-registry.ts";
import { renderPromptBlocks } from "../../packages/agentloop/src/runtime/prompt-sections.ts";

const response = await fetch("http://127.0.0.1:8788/v1/internal/model-configuration", {
  method: "POST",
  headers: { authorization: `Bearer ${process.env.RUNTIME_DISPATCH_TOKEN ?? "development-dispatch-token-123"}`, "content-type": "application/json" },
  body: JSON.stringify({ runtimeId: "general-01" }),
  signal: AbortSignal.timeout(8000),
});
assert.equal(response.status, 200);
const catalog = await response.json();
const key = "deepseek-v4-flash";
const modelConfig = catalog.configuration.models[key];
assert.equal(modelConfig.providerModel, "deepseek-v4.1-flash");
assert.equal(new URL(catalog.configuration.providers[modelConfig.providerKey].baseUrl).hostname, "dashscope.aliyuncs.com");
catalog.configuration.models[key] = { ...modelConfig, maxAttempts: 1, timeoutMs: 30000 };
const registry = LlmProviderRegistry.fromConfigObject(catalog.configuration, catalog.credentials);
const cases = ["repeat", "tail", "append-small", "append-large", "tool-change", "cross-run-short", "cross-run-long"];
const groups = 3;
console.log(JSON.stringify({ kind: "metadata", groups, cases, model: modelConfig.providerModel, catalogRevision: catalog.revision, layout: "history-prefix-v1", prefixMaterial: "synthetic fixture only" }));

const tool = { name: "inspect_fixture", description: "Read a synthetic route checkpoint record.",
  inputSchema: { type: "object", properties: { key: { type: "string" } }, required: ["key"], additionalProperties: false } };
function records(count) {
  return Array.from({ length: count }, (_, i) => ({
    checkpoint: "station-" + i, lane: "ROUTE-" + i % 23, distanceMeters: 230 + i * 271,
    elapsedSeconds: 30 + i * 19, allowedScope: i % 3 === 0 ? "local" : "regional",
  }));
}
function exchange(id, count) {
  return [
    { role: "assistant", content: "", toolCalls: [{ id, name: tool.name, arguments: { key: id } }] },
    { role: "tool", name: tool.name, toolCallId: id, isError: false, content: JSON.stringify({ rows: records(count) }) },
  ];
}
function runtime(runId, round, tag) {
  const view = renderPromptBlocks([{ key: "runtime.base", content: JSON.stringify({ tag, distance: round ? 267 : 162, scope: round ? "new" : "original" }) }]);
  return { ...view, id: runId + ":" + round, phase: "execution" };
}
const results = [];
for (let group = 0; group < groups; group++) {
  for (const kind of cases.slice(group).concat(cases.slice(0, group))) {
    const cross = kind.startsWith("cross-run");
    const id = randomUUID();
    const system = renderPromptBlocks([
      { key: "system.seed", stability: "stable", content: "Synthetic checkpoint validation fixture " + id + "." },
      { key: "system.base", stability: "stable", content: "Respond exactly with the current server Runtime JSON values tag|distance|scope. Use the current values only. Do not call tools. The fixture records are historical references." },
      ...(kind === "cross-run-long" ? [{ key: "system.reference", stability: "stable", content: JSON.stringify({ permittedCheckpointReference: records(180) }) }] : []),
    ]);
    const firstModel = registry.create(key);
    const firstHistory = [{ role: "user", content: "请仅按当前服务端数据返回标签、距离和适用范围。A" },
      ...(!cross ? exchange("bulk", 180) : [])];
    let first;
    for (let round = 0; round < 2; round++) {
      const probe = round === 1;
      const movedRun = cross && probe;
      const model = movedRun ? registry.create(key) : firstModel;
      const runId = id + (movedRun ? "-B" : "-A");
      const nextState = probe && !["repeat", "tool-change"].includes(kind);
      const tag = nextState ? "NEXT" : "BASE";
      const messages = movedRun ? [{ role: "user", content: "请读取当前服务端数值，只给标签、距离和范围。B" }]
        : probe && kind === "append-small" ? firstHistory.concat(exchange("append", 1))
        : probe && kind === "append-large" ? firstHistory.concat(exchange("append", 75))
        : firstHistory;
      const tools = [probe && kind === "tool-change"
        ? { ...tool, description: "Read one synthetic route checkpoint record by fixture key." } : tool];
      try {
        const r = await model.streamComplete({
          runId, phase: "execution", promptLayout: "history-prefix-v1", systemPrompt: system.content,
          systemPromptSections: system.promptSections, runtimeContext: runtime(runId, nextState ? 1 : 0, tag),
          messages, tools, toolChoice: "none", maxOutputTokens: 48,
        }, () => {});
        const d = r.promptDiagnostics?.attempts?.at(-1);
        const fingerprints = Object.fromEntries(["tools", "instructions", "history", "runtimeState", "orderedPrefix"]
          .map(k => [k, d?.components?.[k]?.sha256]));
        const knownFingerprints = Object.values(fingerprints).every(f => typeof f === "string");
        if (!probe) first = knownFingerprints ? fingerprints : undefined;
        const row = { group, kind, round, correct: r.content.trim() === (nextState ? "NEXT|267|new" : "BASE|162|original") && r.toolCalls.length === 0,
          input: r.usage?.inputTokens, hits: r.usage?.cacheReadInputTokens, misses: r.usage?.inputTokensNoCache,
          reported: r.cacheUsageReporting === "reported", wireVerified: d?.contextPresentation?.wireVerified,
          historyChange: d?.historyContinuity?.change, prefixBytes: d?.components?.orderedPrefix?.bytes,
          tailBytes: d?.components?.runtimeState?.bytes,
          sameSections: probe && first && knownFingerprints ? Object.fromEntries(Object.keys(first).map(k => [k, fingerprints[k] === first[k]])) : undefined,
        };
        results.push(row);
        console.log(JSON.stringify(row));
      } catch (error) {
        const row = { group, kind, round, error: error?.code ?? error?.name, status: error?.details?.status };
        results.push(row);
        console.log(JSON.stringify(row));
      }
    }
  }
}
for (const kind of cases) for (const round of [0, 1]) {
  const all = results.filter(r => r.kind === kind && r.round === round);
  const a = all.filter(r => r.reported && r.input === r.hits + r.misses);
  const sum = k => a.reduce((n, r) => n + r[k], 0);
  console.log(JSON.stringify({ summary: kind, round, coverage: a.length + "/" + all.length, correct: all.filter(r => r.correct).length,
    wireVerified: all.filter(r => r.wireVerified).length,
    input: sum("input"), hits: sum("hits"), misses: sum("misses"), hitPercentage: sum("input") ? 100 * sum("hits") / sum("input") : null }));
}
