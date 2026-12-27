// Isolated real-model checks of the Resolver contract. Only synthetic inputs
// are uploaded; the planning fixture stops before execution. No historical Run,
// private document or business service is accessed.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { parseEnv } from "node:util";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createDefaultResolver } from "../../agentloop-resolver-default/src/index.ts";
import { createDefaultPlanner } from "../../agentloop-planner-default/src/index.ts";
import { withPlanFixture } from "../tests/fixtures/compiled-plan.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "../tests/fixtures/resolver-only-policy.ts";
import { reportPdf } from "../tests/fixtures/turn-uploads.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { LlmProviderRegistry } from "../src/runtime/provider-registry.ts";
import { AppError } from "../src/shared/errors.ts";
import { operationScopes } from "../src/runtime/upload-schema.ts";
import { selectedOperations, selectedUploadIds } from "../src/planning/selected-inputs.ts";

const key = process.argv[2], baseline = process.argv.includes("--baseline");
if (!key) throw Error("Pass the configured model key");
const destination = resolve("verification/resolver-source-obligations-20261227");
await mkdir(destination, { recursive: true });
const environment = { ...parseEnv(await readFile("apps/agentloop-multi-runtime/.env", "utf8")), ...process.env };
const response = await fetch("http://127.0.0.1:8788/v1/internal/model-configuration", {
  method: "POST", headers: { authorization: "Bearer " + environment.RUNTIME_DISPATCH_TOKEN, "content-type": "application/json" },
  body: JSON.stringify({ runtimeId: "general-01" }), redirect: "error", signal: AbortSignal.timeout(10000),
});
if (!response.ok) throw Error("Configured model catalog unavailable: HTTP " + response.status);
const catalog = await response.json();
const registry = LlmProviderRegistry.fromConfigObject(catalog.configuration, catalog.credentials);
const oldDescriptions = new Map([
  [operationScopes.description, "Whole-content operations required by the user. Omit for local lookups, samples or operations on the file itself."],
  [operationScopes.items.properties.kind.oneOf[0].description, "Read the entire textual content."],
]);
function baselineSchema(value) {
  if (Array.isArray(value)) return value.map(baselineSchema);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, k === "description" && oldDescriptions.has(v) ? oldDescriptions.get(v) : baselineSchema(v)]));
}
const scenarios = [
  { id: "merge", text: "把文件合并在一起", count: 2, scope: undefined },
  { id: "split", text: "将第一个附件按页数平均拆成两份 PDF 文件。", count: 1, scope: undefined },
  { id: "convert", text: "把第一个附件转成 DOCX 文件，保留原文件内容。", count: 1, scope: undefined },
  { id: "convert_pair", text: "把这两个附件分别转成 DOCX 文件，保留原文件内容。", count: 2, scope: undefined },
  { id: "full_text", text: "通读两个附件的全部文字，分别总结其中的内容。", count: 2, scope: "all_text" },
  { id: "mixed", text: "把两个附件合并为一个 PDF 文件，并通读两个附件的全部文字，另给出完整内容总结。", count: 2, scope: "all_text" },
  { id: "tables", text: "提取两个附件中的全部表格，合并保存为一个 CSV 文件，不做统计。", count: 2, scope: "all_tables" },
];
const results = [];
const evidencePath = join(destination, (baseline ? "baseline-" : "") + "initial-live-" + Date.now() + ".json");
const selectedCases = process.argv.find(arg => arg.startsWith("--cases="))?.slice(8).split(",");
for (const scenario of scenarios.filter(row => selectedCases ? selectedCases.includes(row.id) : row.id !== "convert_pair")) {
  const root = await mkdtemp(join(tmpdir(), "resolver-obligation-live-"));
  const database = new AppDatabase(":memory:");
  const adapter = registry.create(key);
  let captured, modelCalls = 0;
  const runs = withPlanFixture({ database, workspaceRoot: root, skills: new SkillService(database),
    decisions: { resolver: createDefaultResolver(), planner: createDefaultPlanner(), workPolicy: RESOLVER_ONLY_TEST_POLICY },
    assessmentMode: "auto_approve",
    modelFactory: () => ({ limits: adapter.limits, complete: async (request, signal) => {
      modelCalls++;
      return adapter.complete(baseline ? { ...request, tools: request.tools.map(t => ({ ...t, inputSchema: baselineSchema(t.inputSchema) })) } : request, signal);
    } }),
    compiledPlan: () => ({ plan: async task => { captured = task.canonicalState.intent.turnResolution;
      throw new AppError("PLANNING_ERROR", "resolver_probe_complete", 422); } }),
  });
  const startedAt = Date.now();
  try {
    const ids = await Promise.all(["a", "b"].map(async name => (await runs.uploadSource("resolver-probe", {
      originalName: "sample-" + name + ".pdf", content: reportPdf(),
    })).id));
    const run = await runs.startConversation("resolver-probe", scenario.text, { sourceIds: ids, modelKey: key });
    await runs.whenRunIdle(run.id);
    const events = await runs.events("resolver-probe", run.id);
    const scopes = selectedOperations(captured).map(({ kind }) => kind);
    const sources = selectedUploadIds(captured) ?? [];
    const passed = Boolean(captured) && sources.length === scenario.count
      && (scenario.scope ? scopes.length === scenario.count && scopes.every(v => v === scenario.scope) : scopes.length === 0);
    const row = { id: scenario.id, baseline, passed, modelCalls,
      resolverAttempts: events.filter(e => e.type === "conversation.turn.attempt_started").length,
      selectedSourceCount: sources.length, scopes, durationMs: Date.now() - startedAt,
      diagnostics: passed ? undefined : events.filter(e => ["conversation.turn.resolution_rejected", "run.failed"].includes(e.type))
        .map(e => ({ type: e.type, code: e.data.code, feedback: e.data.feedback, diagnostics: e.data.fieldDiagnostics, message: e.data.message })) };
    results.push(row);
    console.log(JSON.stringify(row));
    await writeFile(evidencePath, JSON.stringify({ modelKey: key, results }, null, 2));
  } finally {
    await runs.closeRunEvents(); await database.close(); await rm(root, { recursive: true, force: true });
  }
}
assert.ok(results.every(row => row.passed), "Some real-model source-obligation choices need investigation");
