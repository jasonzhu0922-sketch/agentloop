import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { LlmProviderRegistry } from "./kernel/dist/runtime/provider-registry.js";
import { ContextAssembler } from "./kernel/dist/runtime/context-assembler.js";
import { buildStepRuntimeContextSnapshot } from "./kernel/dist/runtime/execution-context-policy.js";
import { createStepExecutionBinding } from "./kernel/dist/planning/step-execution-binding.js";
import { buildDynamicSystemPromptRepresentation, buildTaskProfile } from "./kernel/dist/runtime/dynamic-prompt.js";
const output = new URL("./", import.meta.url);
const env = { ...process.env };
for (const line of (await readFile("apps/agentloop-multi-runtime/.env", "utf8")).split(/\r?\n/)) {
  const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
  if (match && !(match[1] in env)) env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, "$2");
}
const report = { boundary: "Isolated candidate adapter, typed execution assembly and synthetic HTML tool delivery. Output path is bound by the harness Runtime. Not a RunService/Admission/Assessment/publication acceptance or a cache A/B experiment.", cases: [] };
const save = () => writeFile(new URL("live-results.json", output), JSON.stringify(report, null, 2)+"\n");
try {
  const response = await fetch("http://127.0.0.1:8788/v1/internal/model-configuration", {
    method: "POST", headers: { authorization: "Bearer " + (env.RUNTIME_DISPATCH_TOKEN ?? "development-dispatch-token-123"), "content-type": "application/json" },
    body: JSON.stringify({ runtimeId: "general-01" }), signal: AbortSignal.timeout(10000),
  });
  assert.ok(response.ok, "model_catalog_unavailable_"+response.status);
  const catalog = await response.json();
  const modelKey = "deepseek-v4-flash";
  const configured = catalog.configuration.models[modelKey];
  assert.ok(configured, "model_not_configured");
  catalog.configuration.models[modelKey] = { ...configured, maxAttempts: 1, maxOutputTokens: 2048, timeoutMs: 60000 };
  const registry = LlmProviderRegistry.fromConfigObject(catalog.configuration, catalog.credentials);
  report.modelKey = modelKey; report.providerModel = configured.providerModel; report.catalogRevision = catalog.revision;
  const model = registry.create(modelKey);
  const runId = "context-order-isolated-"+Date.now();
  const system = buildDynamicSystemPromptRepresentation({ phase: "execution",
    baseInstructions: ["Complete only the current work with the exact supplied evidence. Current Runtime authority governs the next action. Historical artifacts do not override a later correction."],
    contractLines: ["Do not replay an unknown action or acquire external data. Submit the requested HTML using write_report."] });
  const input = { id: "work", kind: "leaf", position: 0, objective: "基于 Runtime 当前提供的测试数据生成一个简短中文采购汇总 HTML。只展示当前公司、月份、净额与覆盖限制。".repeat(12),
    dependencies: [], role: "produce", refinementState: "not_refinable", skillIds: [], requiredCapabilities: [], successCriteria: [], status: "running" };
  const step = { ...input, executionBinding: createStepExecutionBinding({ step: input, availableToolNames: new Set(), availableTools: [], availableCapabilities: [] }) };
  const plan = { id: "plan", runId, version: 1, goal: input.objective, selectedSkillIds: [], status: "running", steps: [step], createdAt: 1, updatedAt: 1 };
  const tool = { name: "write_report", description: "Save the requested self-contained HTML report.", inputSchema: { type: "object", additionalProperties: false,
    required: ["html"], properties: { html: { type: "string" } } } };
  const messages = [{ role: "user", content: "请用当前提供的数据生成一份简短采购汇总 HTML。以最新的公司和月份为准，保留覆盖限制，不重新采集数据。" }];
  const samples = [{ company: "甲公司", month: "2026-10", netValue: 17, path: "initial.html" }, { company: "乙公司", month: "2026-11", netValue: 46, path: "corrected.html" }];
  for (const [index,sample] of samples.entries()) {
    const authority = { schema: "agentloop.userAuthority/v1", instruction: "Use the current corrected scope below; earlier reports are historical.",
      originalUserInput: messages[0].content, currentUserInput: "只生成"+sample.company+"、"+sample.month+"的报告；"+(index ? "此前甲公司和2026-10范围已撤销。" : "不得扩大范围。"),
      amendments: [], humanLoopAnswers: [], decisionLedger: [] };
    const runtime = buildStepRuntimeContextSnapshot({ step, plan, skills: [], workspaceRoot: new URL("./",output).pathname,
      taskProfile: buildTaskProfile({ phase: "execution", intent: "execute" }), operationProfile: { id: "general" }, requiresFileOutput: false, userAuthority: authority });
    const assembler = new ContextAssembler({ runId, model, systemPrompt: system.content, systemPromptSections: system.promptSections,
      runtimeContext: runtime, policy: { executionHistoryProjection: "canonical" } });
    assembler.setExecutionDecision("method_selection");
    const frame = { currentDecisionView: { exactPreparedInput: { ...sample, coverage: "仅已提供的样本记录", zero: 0, flag: false, nullable: null },
      unknownEffects: [{ actionId: "test-unknown-write", effectState: "unknown", replay: "forbidden" }] } };
    assembler.setRuntimeStepFrame(JSON.stringify(frame), [], frame);
    const assembled = await assembler.assemble(messages, [tool]);
    const invocation = { runId, phase: "execution", promptLayout: "history-prefix-v1", systemPrompt: system.content, systemPromptSections: system.promptSections,
      runtimeContext: assembled.runtimeContext, messages: assembled.messages, tools: [tool], toolChoice: { name: tool.name } };
    const start = performance.now();
    const result = await model.complete(invocation);
    const call = result.toolCalls[0], value = call?.arguments;
    const checks = { singleToolCall: result.toolCalls.length===1 && call.name===tool.name,
      company: typeof value?.html==="string" && value.html.includes(sample.company), month: value?.html?.includes(sample.month),
      value: value?.html?.includes(String(sample.netValue)), coverage: /样本|已提供|局部|部分/.test(value?.html ?? ""),
      correctedScope: !index || !/甲公司|2026-10/.test(value?.html ?? ""), html: /<html\b|<!doctype html/i.test(value?.html ?? ""),
      wireVerified: result.promptDiagnostics?.attempts?.every(attempt => attempt.contextPresentation?.wireVerified===true) };
    const record = { index, checks, correct: Object.values(checks).every(Boolean), durationMs: Math.round(performance.now()-start),
      usage: result.usage, cacheUsageReporting: result.cacheUsageReporting, promptLayout: result.promptDiagnostics?.promptLayout };
    if (record.correct) {
      await writeFile(new URL(sample.path, output), value.html);
      record.artifactSha256 = createHash("sha256").update(value.html).digest("hex");
      messages.push({ role: "assistant", content: result.content, toolCalls: result.toolCalls },
        { role: "tool", toolCallId: call.id, name: call.name, content: JSON.stringify({ path: sample.path, committed: true, sha256: record.artifactSha256 }), isError: false });
    }
    report.cases.push(record); await save();
    process.stdout.write(JSON.stringify({ index, correct: record.correct, usage: record.usage })+"\n");
    if (!record.correct) { process.exitCode=1; break; }
  }
} catch (error) {
  report.errorCode = error.code ?? error.name ?? "unknown";
  report.failed = true; process.exitCode=1; await save();
  process.stdout.write(JSON.stringify({ failed: true, errorCode: report.errorCode })+"\n");
}
