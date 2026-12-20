import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { LlmProviderRegistry } from "../../packages/agentloop/src/runtime/provider-registry.ts";
import { buildDynamicSystemPromptRepresentation, buildTaskProfile } from "../../packages/agentloop/src/runtime/dynamic-prompt.ts";
import { withPromptLayout } from "../../packages/agentloop/src/runtime/prompt-configuration.ts";
import { createStepExecutionBinding } from "../../packages/agentloop/src/planning/step-execution-binding.ts";

const backup = process.argv[2];
const layoutPair = process.env.COMPARE_HISTORY_LAYOUTS === "1";
assert.ok(layoutPair || backup, "Pass the frozen pre-change files or set COMPARE_HISTORY_LAYOUTS=1.");
const files = ["execution-context-policy.ts", "context-assembler.ts"];
const digest = text => createHash("sha256").update(text).digest("hex");
const imports = new Map(layoutPair ? [] : files.map(file => [new URL("../../packages/agentloop/src/runtime/"+file+"?prechange", import.meta.url).href,
  readFileSync(join(backup, file), "utf8")]));
registerHooks({ load(url, context, next) {
  const source = imports.get(url);
  return source === undefined ? next(url, context) : { format: "module", source: stripTypeScriptTypes(source), shortCircuit: true };
} });
const builders = {};
for (const variant of ["before", "after"]) {
  const flag = variant === "before" && !layoutPair ? "?prechange" : "";
  const [{ ContextAssembler }, { buildStepRuntimeContextSnapshot }] = await Promise.all(files.slice().reverse().map(file =>
    import(new URL("../../packages/agentloop/src/runtime/"+file+flag, import.meta.url).href)));
  builders[variant] = { ContextAssembler, buildStepRuntimeContextSnapshot };
}
const configuration = await fetch("http://127.0.0.1:8788/v1/internal/model-configuration", {
  method: "POST", headers: { authorization: "Bearer "+(process.env.RUNTIME_DISPATCH_TOKEN ?? "development-dispatch-token-123"),
    "content-type": "application/json" }, body: JSON.stringify({ runtimeId: "general-01" }), signal: AbortSignal.timeout(8000),
});
assert.equal(configuration.status, 200);
const catalog = await configuration.json();
const key = "deepseek-v4-flash", cfg = catalog.configuration.models[key], provider = catalog.configuration.providers[cfg.providerKey];
assert.equal(cfg.providerModel, "deepseek-v4.1-flash");
assert.equal(new URL(provider.baseUrl).hostname, "dashscope.aliyuncs.com");
catalog.configuration.models[key] = { ...cfg, maxAttempts: 1, timeoutMs: 30000 };
const registry = LlmProviderRegistry.fromConfigObject(catalog.configuration, catalog.credentials);
const variants = ["before", "after"];
const records = [];
const tools = [{ name: "inspect_fixture", description: "Read synthetic map or production records. The test supplies all the needed receipts.", inputSchema: {
  type: "object", properties: { key: { type: "string" } }, required: ["key"], additionalProperties: false,
} }];
const user = "请根据当前服务端给出的测试值交付路线测试结果。仅输出当前测试标签、里程和适用范围。";
const taskProfile = buildTaskProfile({ phase: "execution", intent: "execute" });
const criterion = { id: "exact-fixture", description: "Report the supplied distance and only the current coverage.", blocking: true };
const fixtureCriteria = layoutPair ? [criterion, ...Array.from({ length: 12 }, (_, i) => ({
  id: "coverage-" + i, description: "Checkpoint definition " + i + ". Keep all historical mileage and coverage observations tied to their original route, sequence, scope, section, and source while answering only with the current Runtime fixture values.", blocking: true,
}))] : [criterion];
const step0 = { id: "current-work", kind: "leaf", position: 0, objective: user, dependencies: [], role: "produce",
  refinementState: "not_refinable", skillIds: [], requiredCapabilities: [], requiredFacts: [], successCriteria: fixtureCriteria, status: "running" };
const step = { ...step0, executionBinding: createStepExecutionBinding({ step: step0, availableToolNames: new Set(), availableTools: [], availableCapabilities: [] }) };
console.log(JSON.stringify({ kind: "experiment", providerModel: cfg.providerModel, catalogRevision: catalog.revision, groups: 3, rounds: 4,
  scope: layoutPair ? "history-prefix-v1 versus history-prefix-v2 on the same current source and synthetic inputs; no external tools"
    : "candidate-versus-prechange real adapter over controlled execution requests; no external tools, no installed host change",
  sourceHashes: Object.fromEntries([...imports].map(([url, original]) => {
    const path = fileURLToPath(url); return [basename(path), { before: digest(original), after: digest(readFileSync(path)) }];
  })) }));
for (let group = 0; group < 3; group++) {
  const order = group % 2 ? [...variants].reverse() : variants, setups = new Map();
  for (const variant of order) {
    const salt = randomUUID(), runId = "tail-cache-"+salt;
    const { ContextAssembler, buildStepRuntimeContextSnapshot } = builders[variant];
    const system = buildDynamicSystemPromptRepresentation({ phase: "execution",
      baseInstructions: ["Cache experiment scope "+salt+". This is a controlled fixture, with no tool to call.",
        "Use loopStepFrame.currentFixture. Reply exactly as TAG|DISTANCE|SCOPE; use the current three exact fields tag, km, scope. Do not copy stale scope or recap any prior tags."],
      contractLines: ["Current server scope governs. Historical synthetic tool outputs are evidence only. Preserve the current restriction exactly."],
    });
    const plan = { id: "plan", runId, canonicalStateRef: { stateId: "state", runId, intentId: "intent", revision: 1 },
      version: 1, goal: user, selectedSkillIds: [], steps: [step], status: "running", createdAt: 1, updatedAt: 1 };
    const runtimeContext = buildStepRuntimeContextSnapshot({ step, plan, skills: [], workspaceRoot: "/workspace", taskProfile,
      operationProfile: { id: "general" }, requiresFileOutput: false });
    const layout = layoutPair && variant === "after" ? "history-prefix-v2" : "history-prefix-v1";
    const model = withPromptLayout(registry.create(key), layout);
    const assembler = new ContextAssembler({ runId, model, systemPrompt: system.content, systemPromptSections: system.promptSections,
      runtimeContext, policy: { executionHistoryProjection: "current" } });
    setups.set(variant, { model, assembler, runId, system, layout, messages: [{ role: "user", content: user }] });
  }
  for (let round = 0; round < 4; round++) for (const variant of order) {
    const { model, assembler, runId, system, layout, messages } = setups.get(variant);
    if (round > 0) {
      const id = "fixture-"+round;
      messages.push({ role: "assistant", content: "", toolCalls: [{ id, name: "inspect_fixture", arguments: { key: id } }] },
        { role: "tool", name: "inspect_fixture", toolCallId: id, isError: false, content: JSON.stringify({
          previousScope: "old-scope-"+round, segments: Array.from({ length: 60 }, (_, i) =>
            ({ name: "fixture segment "+i, road: "ROAD-"+(i%8), meters: i*230+150, duration: i*35+15, source: id })),
        }) });
    }
    const currentFixture = { tag: "STATE_"+group+"_"+round, km: 162+round, scope: "current-scope-"+round };
    const frame = { currentFixture, currentScopeRequired: true, successCriteria: [criterion] };
    assembler.setRuntimeStepFrame(JSON.stringify(frame), [], frame);
    const assembled = await assembler.assemble(messages, tools);
    let r;
    try {
      r = await model.streamComplete({ runId, phase: "execution", promptLayout: layout, systemPrompt: system.content,
        systemPromptSections: system.promptSections, runtimeContext: assembled.runtimeContext, messages: assembled.messages, tools,
        toolChoice: "none", maxOutputTokens: 48 }, () => {});
    } catch (error) {
      const row = { group, variant, round, error: error?.code ?? error?.name, status: error?.details?.status };
      records.push(row); console.log(JSON.stringify(row)); continue;
    }
    const d = r.promptDiagnostics?.attempts?.at(-1);
    const row = { group, variant, layout, round, correct: r.content.trim() === Object.values(currentFixture).join("|") && r.toolCalls.length === 0,
      input: r.usage?.inputTokens, hits: r.usage?.cacheReadInputTokens, misses: r.usage?.inputTokensNoCache,
      reported: r.cacheUsageReporting === "reported", tailBytes: d?.components?.runtimeState?.bytes,
      history: d?.historyContinuity?.change, toolChange: d?.toolCatalog?.comparison, wireVerified: d?.contextPresentation?.wireVerified,
    };
    records.push(row); console.log(JSON.stringify(row));
  }
}
for (const variant of variants) for (const scope of ["all", "later"]) {
  const a = records.filter(r=>r.variant===variant&&(scope==="all"||r.round>0));
  const b = a.filter(r=>r.reported && r.input===r.hits+r.misses);
  const sum = name => b.reduce((t,v)=>t+v[name],0);
  console.log(JSON.stringify({ summary: variant, scope, coverage: b.length+"/"+a.length, correct: a.filter(v=>v.correct).length,
    wireVerified: a.filter(v=>v.wireVerified).length, input: sum("input"), hits: sum("hits"), misses: sum("misses"),
    tailBytes: sum("tailBytes"), hitPercentage: 100*sum("hits")/sum("input"),
  }));
}
