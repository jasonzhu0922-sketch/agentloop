import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { LlmProviderRegistry } from "./kernel/dist/runtime/provider-registry.js";

const root = new URL("./", import.meta.url), originalFetch = globalThis.fetch;
const hash = value => createHash("sha256").update(value).digest("hex");
const env = { ...process.env };
for (const line of (await readFile("apps/agentloop-multi-runtime/.env", "utf8")).split(/\r?\n/)) {
  const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
  if (match && !(match[1] in env)) env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, "$2");
}
const report = { boundary: "One frozen baseline/candidate synthetic execution pair; real model, actual SDK HTTP and local report tool. Warm-order and sampling are uncontrolled: not a cache-benefit experiment, not production application acceptance.", variants: [] };
const save = () => writeFile(new URL("live-results.json", root), JSON.stringify(report, null, 2)+"\n");
try {
  const response = await originalFetch("http://127.0.0.1:8788/v1/internal/model-configuration", { method: "POST",
    headers: { authorization: "Bearer "+(env.RUNTIME_DISPATCH_TOKEN ?? "development-dispatch-token-123"), "content-type": "application/json" },
    body: JSON.stringify({ runtimeId: "general-01" }), signal: AbortSignal.timeout(10000) });
  assert.ok(response.ok, "model_catalog_unavailable_"+response.status);
  const catalog = await response.json(), modelKey = "deepseek-v4-flash", selected = catalog.configuration.models[modelKey];
  assert.ok(selected, "model_not_configured");
  catalog.configuration.models[modelKey] = { ...selected, maxAttempts: 1, timeoutMs: 60000, maxOutputTokens: 1024 };
  report.modelKey = modelKey; report.providerModel = selected.providerModel; report.catalogRevision = catalog.revision;
  for (const variant of ["baseline", "candidate"]) {
    const folder = variant === "baseline" ? "baseline-kernel" : "kernel";
    const { runAgentLoop } = await import("./"+folder+"/dist/runtime/agent-loop.js");
    const { ToolRegistry } = await import("./"+folder+"/dist/tools/tool-registry.js");
    const { createCapabilityGrant } = await import("./"+folder+"/dist/runtime/capability-grant.js");
    const { renderPromptBlocks } = await import("./"+folder+"/dist/runtime/prompt-sections.js");
    const { buildDynamicSystemPromptRepresentation } = await import("./"+folder+"/dist/runtime/dynamic-prompt.js");
    const records = [17, 29, 5, 0, -3], total = records.reduce((a,b) => a+b,0), unit = "CNY";
    const original = ["prepare_records", "describe_source", "inspect_schema", "inspect_coverage", "list_columns", "list_types",
      "list_limits", "read_metadata", "check_units", "check_dates", "count_sources", "check_integrity", "save_report"];
    const added = ["sum_records", "mean_records", "count_records", "range_records"];
    const registered = [original[0], ...added, ...original.slice(1)];
    let prepared = false, calculated = false, delivered = false;
    const calls = [], receipts = [], usages = [], bodies = [];
    const definitions = registered.map(name => ({
      name, effect: name === "save_report" ? "write" : "read", replaySafe: name !== "save_report", executionMode: "parallel",
      description: name === "prepare_records" ? "Acquire the exact immutable input rows and units for this authorized task."
        : name === "sum_records" ? "Compute the exact sum of the prepared input rows and return a formal computation receipt."
        : name === "mean_records" ? "Compute the arithmetic mean of the prepared input rows."
        : name === "count_records" ? "Count the prepared input rows."
        : name === "range_records" ? "Compute the minimum and maximum of the prepared input rows."
        : name === "save_report" ? "Save the final JSON total and unit after a successful sum computation receipt. Runtime binds the file path."
        : "Return only source metadata for "+name+". Does not provide row values, compute totals, or save a report.",
      inputSchema: name === "save_report" ? { type: "object", properties: { total: { type: "number" }, unit: { type: "string", enum: ["CNY"] } }, required: ["total","unit"], additionalProperties: false }
        : { type: "object", properties: {}, additionalProperties: false },
      isAvailableInGrant: () => !added.includes(name) || prepared,
      parse: value => value,
      execute: async (_context, value) => {
        calls.push(name);
        if (name === "prepare_records") { prepared = true; return JSON.stringify({ sourceId: "fixture-records", version: 1, records, unit, completeness: "complete" }); }
        if (name === "sum_records") { assert.ok(prepared); calculated = true; return JSON.stringify({ sourceId: "fixture-records", version: 1, total, unit, computed: true }); }
        if (name === "save_report") {
          assert.ok(calculated, "missing_computation_receipt");
          assert.equal(value.total,total); assert.equal(value.unit,unit);
          const content = JSON.stringify({ sourceId: "fixture-records", version: 1, total, unit },null,2)+"\n";
          await writeFile(new URL(variant+"-report.json",root),content);
          delivered = true; return JSON.stringify({ saved: true, sha256: hash(content), total, unit });
        }
        return JSON.stringify({ sourceId: "fixture-records", version: 1, metadata: name, prepared });
      },
    }));
    globalThis.fetch = async (url, init) => {
      if (init?.body) {
        try {
          const body = JSON.parse(String(init.body));
          if (Array.isArray(body.tools)) bodies.push(body.tools);
        } catch {}
      }
      return originalFetch(url,init);
    };
    const sdk = LlmProviderRegistry.fromConfigObject(catalog.configuration,catalog.credentials).create(modelKey);
    const runId = "append-order-live-"+variant+"-"+Date.now();
    const grant = createCapabilityGrant({ runId, actorUserId: "isolated-verifier", depth: 0, allowedToolNames: registered, allowedSkillIds: [] });
    const system = buildDynamicSystemPromptRepresentation({ phase: "execution", baseInstructions: [
      "Complete the current task using exact prepared records. Use an available computation tool for arithmetic; its successful receipt is required before saving the final report.",
      "Do not invent row values or reacquire external data. Tool availability is current. A saved report is the delivery receipt; after it succeeds, return a concise completion.",
    ], contractLines: ["Use only the currently exposed authorized tools."] });
    const started = performance.now();
    const result = await runAgentLoop({ runId, input: "请读取给定测试明细，计算净额总和，并保存含 total 和 unit 的 JSON 汇总。不要获取外部数据。",
      systemPrompt: system.content, systemPromptSections: system.promptSections, promptLayout: "history-prefix-v1",
      runtimeContext: { phase: "execution", ...renderPromptBlocks([{ key: "runtime.base", content: "Current work: report the sum of the exact fixture input rows, in CNY. Preserve source identity and use a computation receipt before delivery." }]) },
      tools: new ToolRegistry(definitions), grant, maxSteps: 7,
      model: { limits: sdk.limits, complete: (invocation, signal) => sdk.complete(invocation,signal),
        estimateInputTokens: invocation => sdk.estimateInputTokens?.(invocation) },
      emit: async event => {
        if (event.type === "model.request.completed") usages.push({ usage: event.data.usage, cacheUsageReporting: event.data.cacheUsageReporting });
        if (event.type === "tool.completed") receipts.push({ name: event.data.toolName, isError: event.data.isError });
      },
    });
    globalThis.fetch = originalFetch;
    const old = JSON.stringify(bodies[0] ?? []), next = JSON.stringify(bodies[1] ?? []);
    const prefixPreserved = bodies.length >= 2 && next.startsWith(old.slice(0,-1)+",");
    const inputTokens = usages.reduce((sum,row) => sum+(row.usage?.inputTokens ?? 0),0);
    const cacheReadInputTokens = usages.reduce((sum,row) => sum+(row.usage?.cacheReadInputTokens ?? 0),0);
    const record = { variant, correct: prepared && calculated && delivered && calls.slice(0,3).join(",")==="prepare_records,sum_records,save_report" && !receipts.some(row => row.isError),
      durationMs: Math.round(performance.now()-started), toolCounts: bodies.map(tools => tools.length), prefixPreserved,
      firstSelections: calls.slice(0,3), wireOrderHashes: bodies.map(tools => tools.slice(0,32).map(tool => hash(tool.function?.name ?? tool.name))),
      requests: usages, total: { inputTokens, cacheReadInputTokens, uncachedInputTokens: inputTokens-cacheReadInputTokens },
      outputPresent: Boolean(result.output), artifact: delivered ? variant+"-report.json" : undefined };
    report.variants.push(record); await save();
    process.stdout.write(JSON.stringify({ variant, correct: record.correct, toolCounts: record.toolCounts, prefixPreserved, total: record.total })+"\n");
    assert.ok(record.correct, variant+"_functional_probe_failed");
    if (variant === "candidate") assert.ok(prefixPreserved,"candidate_prefix_failed");
  }
} catch (error) {
  globalThis.fetch = originalFetch;
  report.failed = true; report.errorCode = error.code ?? error.name ?? "unknown";
  await save(); process.exitCode=1;
  process.stdout.write(JSON.stringify({ failed: true, errorCode: report.errorCode })+"\n");
}
