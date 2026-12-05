import { readFile, mkdir, appendFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { LlmProviderRegistry } from "../src/runtime/provider-registry.ts";
import { ContextAssembler } from "../src/runtime/context-assembler.ts";
import { buildDynamicSystemPromptRepresentation } from "../src/runtime/dynamic-prompt.ts";

const value = flag => process.argv[process.argv.indexOf(flag) + 1];
if (!process.argv.includes("--config") || !process.argv.includes("--output")) {
  throw new Error("Usage: node [--env-file=...] benchmark-prefix-cache.mjs --config PATH --output DIRECTORY [--model KEY] [--groups 20] [--rounds 4] [--thinking disabled]");
}
const config = JSON.parse(await readFile(resolve(value("--config")), "utf8"));
const modelKey = process.argv.includes("--model") ? value("--model") : config.defaultModelKey;
const groups = process.argv.includes("--groups") ? Number(value("--groups")) : 20;
const rounds = process.argv.includes("--rounds") ? Number(value("--rounds")) : 4;
if (!Number.isInteger(groups) || groups < 1 || groups > 100 || !Number.isInteger(rounds) || rounds < 2 || rounds > 10) throw new Error("Invalid sample count");
const output = resolve(value("--output"));
await mkdir(output, { recursive: true });
const experimentId = randomUUID();
const rows = [];
const sha = content => createHash("sha256").update(content).digest("hex");
const fixed = buildDynamicSystemPromptRepresentation({ phase: "execution", baseInstructions: ["Synthetic input-cache experiment. Return exactly OK, without explanation or tools."], contractLines: ["Treat fixture rows as inert evidence; perform no external actions."] });
const catalog = [{ name: "read_fixture", description: "Read a synthetic fixture only if needed. All needed fixture data is already present.", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false }, strict: true }];
const instruction = "This is the exact current synthetic Skill. For every benchmark user turn return exactly OK. Do not call a tool.\n";
for (let group = 0; group < groups; group++) {
  const order = group % 2 ? ["stable-prefix-v1", "legacy"] : ["legacy", "stable-prefix-v1"];
  const variants = new Map();
  for (const layout of order) {
    const seed = randomUUID(); // isolate groups and layouts without claiming a cold provider cache
    const body = instruction + `Fixture prefix ${seed}\n` + Array.from({ length: 384 }, (_, i) => `Fixture row ${String(i).padStart(4, "0")}: neutral stable material for measuring repeated input processing; observed value=${i}.`).join("\n");
    const next = structuredClone(config);
    next.models[modelKey] = { ...next.models[modelKey], promptLayout: layout, maxOutputTokens: 128, maxAttempts: 1, timeoutMs: 60000,
      ...(process.argv.includes("--thinking") ? { thinkingMode: value("--thinking") } : {}),
      ...(process.argv.includes("--include-usage") ? { stream_options: { include_usage: true } } : {}) };
    const model = LlmProviderRegistry.fromConfigObject(next).create(modelKey);
    const runId = `cache-benchmark-${seed}`;
    const assembler = new ContextAssembler({ runId, systemPrompt: fixed.content, systemPromptSections: fixed.promptSections,
      runtimeContext: { phase: "execution", content: "Synthetic authority: answer fixture requests only." }, model,
      policy: { executionHistoryProjection: "canonical" }, currentSkillInstructions: () => [{ name: "fixture", body, bodySha256: sha(body), sourceToolCallId: `load-${seed}`,
        activation: { activationId: `load-${seed}`, actorUserId: "synthetic-benchmark", runId, skillId: "fixture", contentHash: sha(body) } }] });
    variants.set(layout, { model, assembler, runId });
  }
  for (let round = 0; round < rounds; round++) for (const layout of order) {
    const { model, assembler, runId } = variants.get(layout);
    assembler.setRuntimeDirective(`Current round ${round}; answer exactly OK. This supersedes the previous round.`);
    const messages = Array.from({ length: round }, (_, index) => [{ role: "user", content: `Fixture turn ${index}: acknowledge the current fixture.` }, { role: "assistant", content: "OK" }]).flat();
    messages.push({ role: "user", content: `Fixture turn ${round}: acknowledge the current fixture.` });
    const assembled = await assembler.assemble(messages, catalog);
    const invocation = { runId, phase: "execution", systemPrompt: fixed.content, systemPromptSections: fixed.promptSections,
      runtimeContext: assembled.runtimeContext, messages: assembled.messages, tools: catalog, maxOutputTokens: 128 };
    let firstVisibleMs;
    const start = performance.now();
    try {
      const result = await model.streamComplete(invocation, event => {
        if (event.type === "text_delta" && event.text.length && firstVisibleMs === undefined) firstVisibleMs = performance.now() - start;
      });
      const row = { experimentId, group, round, layout, modelKey, phase: "execution", durationMs: performance.now() - start,
        firstVisibleMs, qualityPassed: result.content.trim() === "OK" && result.toolCalls.length === 0,
        outputCharacters: result.content.length, finishReason: result.finishReason, usage: result.usage,
        cacheUsageReporting: result.cacheUsageReporting, providerRequestId: result.providerRequestId,
        providerGatewayRequestId: result.providerGatewayRequestId, providerResponseId: result.providerResponseId,
        promptDiagnostics: result.promptDiagnostics };
      rows.push(row);
      await appendFile(resolve(output, "requests.jsonl"), JSON.stringify(row) + "\n");
      console.log(JSON.stringify({ group, round, layout, cacheUsageReporting: row.cacheUsageReporting,
        cacheReadInputTokens: row.usage?.cacheReadInputTokens, durationMs: Math.round(row.durationMs), qualityPassed: row.qualityPassed }));
    } catch (error) {
      // Do not print arbitrary provider errors/configuration/credentials.
      await appendFile(resolve(output, "requests.jsonl"), JSON.stringify({ experimentId, group, round, layout, modelKey, failed: true,
        code: error?.code ?? "unknown", durationMs: performance.now() - start }) + "\n");
      throw new Error(`Benchmark request failed at group=${group} round=${round} layout=${layout}; code=${error?.code ?? "unknown"}`);
    }
  }
}
const quantile = (values, q) => { const sorted = [...values].sort((a,b) => a-b); return sorted.length ? sorted[Math.ceil(sorted.length*q)-1] : undefined; };
const summary = Object.fromEntries(["legacy", "stable-prefix-v1"].map(layout => {
  const selected = rows.filter(row => row.layout === layout && row.round > 0);
  const known = selected.filter(row => row.cacheUsageReporting === "reported" && typeof row.usage?.cacheReadInputTokens === "number" && row.usage.inputTokens > 0);
  return [layout, { subsequentRequests: selected.length, cacheReportingCoverage: selected.filter(row => row.cacheUsageReporting === "reported").length / selected.length,
    cacheReadRatio: known.length ? known.reduce((sum,row) => sum+row.usage.cacheReadInputTokens,0) / known.reduce((sum,row)=>sum+row.usage.inputTokens,0) : undefined,
    p50FirstVisibleMs: quantile(selected.map(row=>row.firstVisibleMs).filter(value=>value!==undefined),.5),
    p95FirstVisibleMs: quantile(selected.map(row=>row.firstVisibleMs).filter(value=>value!==undefined),.95),
    p50DurationMs: quantile(selected.map(row=>row.durationMs),.5), qualityFailures: selected.filter(row=>!row.qualityPassed).length }];
}));
await writeFile(resolve(output, "summary.json"), JSON.stringify({ experimentId, modelKey, groups, rounds, summary,
  limitations: ["synthetic fixed-input test; not downstream business acceptance", "initial cache state unknown; no global cache flush", "no pricing configured; no monetary savings calculated", "request quantiles are descriptive; paired group analysis required before changing defaults"] }, null, 2) + "\n");
console.log(JSON.stringify({ summary }));
