import { conversationDecisionArguments } from "../../../packages/agentloop/tests/fixtures/conversation-decision.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import JSZip from "jszip";
import {
  AppDatabase, OPEN_WORK_POLICY, RunService, SkillService, prepareRuntimeExecutor, verifyRuntimeExecutor,
  type ModelResponse, type RuntimeTool,
} from "@zhujun/agentloop";
import { createDefaultResolver } from "@zhujun/agentloop-resolver-default";
import { createDefaultPlanner } from "@zhujun/agentloop-planner-default";
import { skillOperationCapabilityId } from "../../../packages/agentloop/dist/planning/step-execution-binding.js";
import reportModule from "../agents/report-agent/module.mjs";

for (const via of ["initial", "transition"] as const) test(`Report export via ${via} consumes the approved list Result and publishes exactly one readable XLSX`, async t => {
  const root = await mkdtemp(join(tmpdir(), "report-export-fixture-"));
  const database = new AppDatabase(join(root, "run.sqlite"));
  let runs: RunService;
  t.after(async () => {
    await runs?.closeRunEvents();
    await database.close();
    for (const dir of await readdir(root, { withFileTypes: true, recursive: true }))
      if (dir.isDirectory()) await chmod(join(dir.parentPath, dir.name), 0o700);
    await rm(root, { force: true, recursive: true });
  });
  const python = process.env.REPORT_EXPORT_TEST_PYTHON ?? (process.platform === "darwin" ? "/opt/homebrew/bin/python3" : "/usr/bin/python3");
  const deployment = { agentId: "report-agent", releaseId: "fixture", storageDomainId: "fixture",
    runtimeId: "report-export-fixture", protocolVersion: 2 as const };
  const domain = await reportModule.prepare({ moduleConfig: { python }, workspaceRoot: join(root, "workspace"), deployment,
    release: { schema: "agentloop.agentRelease/v1", agentId: deployment.agentId, releaseId: deployment.releaseId,
      module: { specifier: "fixture", sha256: "1".repeat(64) }, kernel: "fixture", skills: "fixture", python,
      executionConfig: "fixture", modelKeys: ["fixture"] } });
  assert.ok(domain.runOptions);
  const { computerExecutableAliases, computerCommandEnvironment, computerCommandSandbox, ...runOptions } = domain.runOptions;
  const runtimeExecutor = await prepareRuntimeExecutor({ id: "report-export-fixture", python,
    executableAliases: computerExecutableAliases, environment: computerCommandEnvironment,
    sandbox: computerCommandSandbox });
  await verifyRuntimeExecutor(runtimeExecutor, { workspaceRoot: root });
  const skills = new SkillService(database, {
    skillPackageRoots: [resolve(import.meta.dirname, "../agents/report-agent/skills/company-accounts-export")],
    packageStoreRoot: join(root, "skills"),
  });
  await skills.refreshSkillDirectory();
  const [skill] = await skills.resolveForConversation("fixture");
  assert.equal(skill?.name, "company-accounts-export");
  const capability = skillOperationCapabilityId(skill!.id, "report", "generate");
  const month = "202610", sourceName = "mcp_fixture_baowu_list_company_accounts", operation = "baowu_list_company_accounts";
  let listCalls = 0, planned = 0, sourceId: string | undefined, outputId: string | undefined;
  const tool: RuntimeTool = {
    name: sourceName, description: "Read the selected month of the synthetic account directory.",
    inputSchema: { type: "object", additionalProperties: false, required: ["period"], properties: { period: { const: month } } },
    source: { id: "fixture", transport: "mcp", toolName: operation },
    capabilities: [{ id: "company_accounts.list", category: "company_directory", sourceKinds: ["api"],
      producesEvidenceKinds: ["source_summary"] }],
    effect: "read", executionMode: "parallel", replaySafe: true, parse: value => value, execute: async (_context, value) => {
      assert.deepEqual(value, { period: month });
      listCalls++;
      return { schema: "agentloop.mcpToolResult/v1", serverKey: "fixture", toolName: operation, isError: false,
        raw: { isError: false, structuredContent: {
          schema: "baowu.mainData.companyAccounts/v2", period: month, operation,
          source: { connectorId: "report-eplat-connector", operation: "YFZK_RPT02", period: month,
            companyFlag: "集团外", expireMonthNum: "1", version: "fixture-v1", directoryRowCount: 1, dataMode: "live" },
          matches: [{ accountCode: "0001", companyName: "合成样例公司", currency: "CNY", shareCenter: "合成中心" }],
          matchCount: 1, returnedCount: 1, offset: 0, truncated: false,
        } } };
    },
  };
  const call = (name: string, args: unknown): ModelResponse => ({ content: "", finishReason: "tool_calls",
    toolCalls: [{ id: name, name, arguments: args }] });
  await mkdir(join(root, "workspace"));
  runs = new RunService({ ...runOptions, decisions: { resolver: createDefaultResolver(), planner: createDefaultPlanner(), workPolicy: OPEN_WORK_POLICY },
    runtimeExecutor, database, skills, tools: [tool], workspaceRoot: join(root, "workspace"),
    skillInvocationBindings: [{ skillId: skill!.id, packageHash: skill!.package!.packageHash, mode: "named-actions" }],
    assessmentMode: "auto_approve", modelFactory: () => ({
      limits: { contextWindowTokens: 128_000, maxOutputTokens: 4096 },
      async complete(request) {
        if (request.phase === "planning") {
          planned++;
          assert.ok(request.tools.some(tool => tool.name === "submit_first_decision"));
          return call("submit_first_decision", conversationDecisionArguments(request, { skillIds: [], capabilityIds: via === "initial" ? [capability] : ["company_accounts.list"],
            evidenceStrategy: "source_grounded", taskIntent: { fileRequests: [{ targetId: "accounts",
              purpose: "导出 2026 年10月全部账套清单", kind: "spreadsheet", format: "xlsx", requestQuote: "导出 2026 年10月全部账套清单为 XLSX" }] } }));
        }
        const events = await runs.events("fixture", request.runId);
        const committed = events.filter(e => e.type === "tool.completed" && !e.data.isError);
        const source = committed.find(e => e.data.toolName === sourceName);
        if (!source) return call(sourceName, { period: month });
        const ref = source.data.resultRef;
        assert.ok(ref && typeof ref === "object" && "resultId" in ref && typeof ref.resultId === "string");
        sourceId = ref.resultId;
        if (via === "transition" && !events.some(e => e.type === "work.transition.applied")) {
          assert.ok(request.runtimeContext?.content.includes(capability));
          return call("request_work_transition", { kind: "select_methods", capabilityIds: [capability] });
        }
        const bundle = committed.find(e => e.data.toolName === "materialize_result_json");
        if (!bundle) return call("materialize_result_json", { resultIds: [sourceId], path: "input.json" });
        const generate = request.tools.find(tool => tool.description.startsWith("company-accounts-export/report/generate:"));
        assert.ok(generate, "admitted XLSX target should expose the chosen generate operation");
        if (!outputId) {
          outputId = generate.name;
          return call(generate.name, { request: { period: month }, "input-file": "input.json", output: "accounts.xlsx" });
        }
        return { content: "已导出账套清单。", finishReason: "stop", toolCalls: [] };
      },
    }) });
  const run = await runs.executeConversation("fixture", "导出 2026 年10月全部账套清单为 XLSX，只交付一个文件。", { allowDangerousTools: true });
  const events = await runs.events("fixture", run.id);
  const diagnostic = JSON.stringify(events.filter(e => /failed|rejected|assessment|waiting/.test(e.type))
    .map(e => ({ type: e.type, reason: e.data.reason, message: e.data.message, code: e.data.code })).slice(-10));
  assert.equal(run.status, "completed", diagnostic);
  assert.equal(planned, 1);
  assert.equal(listCalls, 1);
  assert.ok(!events.some(e => e.type === "runtime.artifact_acceptance.scheduled" || e.data.toolName === "verify_artifact_acceptance"));
  assert.equal(events.filter(e => e.type === "tool.completed" && e.data.toolName === "register_artifacts").length, 1);
  const sink = events.find(e => e.type === "tool.completed" && (e.data.invokedToolName ?? e.data.toolName) === outputId && !e.data.isError);
  assert.ok(sink);
  assert.ok(typeof sink.data.result === "string");
  const command = JSON.parse(sink.data.result);
  assert.equal(command.workflowEvidenceReceipt?.schema, "agentloop.skillWorkflowEvidenceReceipt/v1");
  assert.equal(command.workflowEvidenceReceipt.skill.actionId, "generate");
  assert.equal(command.workflowEvidenceReceipt.sourceRefs.length, 1);
  const receipt = JSON.parse(command.stdout);
  assert.equal(receipt.rowCount, 1);
  assert.equal(receipt.evidenceReceipt.schema, "agentloop.toolEvidenceReceipt/v1");
  assert.deepEqual(receipt.evidenceReceipt.evidenceKinds.satisfied, ["source_summary", "record_counts"]);
  assert.equal(receipt.sourceResultRefs[0].resultId, sourceId);
  const [file, extra] = (await runs.processArtifacts("fixture", run.id)).filter(artifact => artifact.role === "final");
  assert.ok(file?.registration && !extra);
  const { content } = await runs.readProcessArtifact("fixture", run.id, file.id);
  assert.equal(createHash("sha256").update(content).digest("hex"), receipt.sha256);
  const xml = await (await JSZip.loadAsync(content)).file("xl/worksheets/sheet1.xml")!.async("string");
  assert.match(xml, /0001/);
  assert.match(xml, /合成样例公司/);
  assert.equal(events.filter(e => e.type === "terminal.delivery_committed").length, 1);
});
