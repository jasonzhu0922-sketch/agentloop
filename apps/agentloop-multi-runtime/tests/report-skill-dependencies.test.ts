import assert from "node:assert/strict";
import { conversationDecisionArguments } from "../../../packages/agentloop/tests/fixtures/conversation-decision.ts";
import { chmod, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { AppDatabase, RuntimeResultRepository, runtimePersistence, type ModelAdapter, type ModelResponse } from "@zhujun/agentloop";
import { createAgentRuntime } from "../src/platform/runtime-factory.ts";
import reportModule from "../../../agents/report-agent/module.mjs";
import { reportPlanningTools } from "./fixtures/report-planning-tools.ts";

const goal = "生成宝钢股份 2026 年 10 月份的供应商结算管理报告";
const skillId = "discovered:banned-supplier-report";
const call = (name: string, args: object): ModelResponse => ({
  content: "", finishReason: "tool_calls", toolCalls: [{ id: name, name, arguments: args }],
});

for (const via of ["planning", "transition", "no-observation", "denied"] as const) test(`e165eb5c / ddd029b0: report dependencies for a conversation via ${via}`, async t => {
  const root = await mkdtemp(join(tmpdir(), "report-skill-"));
  const db = new AppDatabase(":memory:"), state = runtimePersistence(db);
  let runtime: Awaited<ReturnType<typeof createAgentRuntime>> | undefined;
  t.after(async () => {
    await runtime?.close();
    await db.close();
    // The package store installs immutable copies under this temporary root.
    for (const dir of await readdir(root, { recursive: true, withFileTypes: true }))
      if (dir.isDirectory()) await chmod(join(dir.parentPath, dir.name), 0o700);
    await rm(root, { recursive: true, force: true });
  });
  let offered = false, switched = false, prepareName = "";
  const operations: string[] = [];
  const catalogs: string[][] = [];
  const adapter: ModelAdapter = { limits: { contextWindowTokens: 128000, maxOutputTokens: 8192 }, async complete(input) {
    const names = input.tools.map(tool => tool.name);
    const resolver = names.find(name => ["submit_first_decision", "resolve_conversation_turn"].includes(name));
    if (resolver) {
      const schema = input.tools.find(tool => tool.name === resolver)!.inputSchema as any;
      const work = resolver === "submit_first_decision" ? schema.oneOf.find((branch: any) => branch.title === "work") : undefined;
      offered = !!work?.properties.skillIds?.items?.enum?.includes(skillId);
      return call(resolver, conversationDecisionArguments(input, { mode: "reply", relation: "new_goal", inputs: [], effectiveGoal: goal,
      skillIds: offered && (via === "planning" || via === "no-observation") ? [skillId] : [], capabilityIds: ["company_accounts.lookup"],
      taskIntent: { operation: "composite", fileRequests: [] }, evidenceStrategy: via === "no-observation" ? "none" : "source_grounded",
      userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [] }));
    }
    if (names.includes("select_methods")) {
      offered = !!input.runtimeContext?.content.includes(skillId);
      return call("select_methods", { skillIds: offered && (via === "planning" || via === "no-observation") ? [skillId] : [], capabilityIds: ["company_accounts.lookup"] });
    }
    if (input.phase === "execution") {
      catalogs.push(names);
      if ((via === "transition" && !switched) || via === "denied") {
        switched = true;
        return call("request_work_transition", { kind: "select_methods", skillIds: [skillId], capabilityIds: ["company_accounts.lookup"] });
      }
      const prepare = input.tools.find(tool => tool.description.startsWith("banned-supplier-report/report/prepare-inputs:"));
      if (prepare && !prepareName) {
        prepareName = prepare.name;
        return call(prepare.name, { request: { companies: ["1001"], periodStart: "202610", periodEnd: "202610" } });
      }
      if (prepareName && catalogs.length <= 3)
        return call("submit_step_candidate", { output: "本次测试账套 1001 在 2026 年 10 月两项供应商结算查询均为 0 条，未生成报告和附件。" });
    }
    throw new Error("Unexpected decision after report preparation");
  } };
  const platformTools = reportPlanningTools().filter(tool => tool.name.startsWith("mcp_")
    && !(via === "denied" && tool.capabilities?.some(c => c.id === "report_data.call"))).map(tool => ({
    ...tool, replaySafe: true, executionMode: "parallel" as const, inputSchema: { type: "object" }, parse: (value: unknown) => value,
    execute: async (_context: unknown, value: unknown) => {
      const args = value as { operation: string };
      operations.push(args.operation);
      return { schema: "agentloop.mcpToolResult/v1", serverKey: "registered", toolName: "report_data_call",
        isError: false, raw: { isError: false, structuredContent: {
          schema: "baowu.reportDataResult/v1", ...args, complete: true, dataMode: "live", requestId: args.operation, payload: [],
        } } };
    },
  }));
  runtime = await createAgentRuntime({ runtimeId: "report-host", state, catalogue: db, namespace: "fixture",
    workspaceRoot: join(root, "workspace"), archiveRoot: join(root, "archive"),
    skillOptions: { skillDirectories: [], packageStoreRoot: join(root, "skills") },
    moduleRoot: resolve(import.meta.dirname, "../../../agents/report-agent"), module: reportModule, moduleConfig: { python: process.env.REPORT_MODULE_PYTHON ?? resolve(import.meta.dirname, "../data/report-runtime-python/bin/python") },
    runOptions: { modelFactory: () => adapter, modelKeys: ["fixture"], requireExplicitModel: true, assessmentMode: "auto_approve", stepCandidateControl: true, maxSteps: 8 },
    platformTools, maxConcurrentRuns: 1, attachmentToken: "unused", resourceImporter: () => ({ importForRun: async () => [] }) });
  await runtime.history.worker?.close();
  const { remoteRunId } = await runtime.host.dispatch({ schema: "agentloop.runtimeDispatch/v1", dispatchKey: via,
    subject: { tenantId: "fixture", userId: "fixture" }, assignmentId: via, conversationId: via,
    input: goal, allowDangerousTools: true, requestedModelKey: "fixture", resourceRefs: [] });
  await runtime.runs.whenRunIdle(remoteRunId);
  const owner = (await state.records.find("runs", { id: remoteRunId }))[0]!.owner_user_id;
  const events = await runtime.runs.events(owner, remoteRunId);
  const diagnostic = JSON.stringify(events.filter(e => /planning.started|failed|rejected|plan.step.started|stopped|tool.completed/.test(e.type))
    .map(e => [e.type, e.data.availableSkillCount, e.data.error, e.data.reason, e.data.message, e.data.skillIds, e.data.toolName])).slice(0, 900);
  assert.equal(events.find(e => e.type === "conversation.turn.resolved")?.data.mode, "reply", diagnostic);
  if (via === "denied") {
    assert.equal(offered, false, diagnostic);
    const rejected = events.filter(e => e.type === "work.transition.rejected");
    assert.equal(rejected.length, 2, diagnostic);
    assert.match(String(rejected[0]?.data.reason), /Skill IDs unavailable under the current grant: discovered:banned-supplier-report/);
    const inventory = await runtime.capabilityCatalog();
    assert.equal(inventory.skills.find(s => s.name === "banned-supplier-report")?.unavailable,
      "skill_tool_capability_missing:banned-supplier-report:report_data.call");
    assert.ok(!inventory.tools.some(tool => tool.skillName === "banned-supplier-report"));
    assert.ok(events.some(e => e.type === "runtime.review_snapshot.created"), diagnostic);
    assert.deepEqual(operations, []);
    assert.ok(catalogs.every(names => !names.some(name => name.startsWith("skill_") || name === "mcp_registered_report_data_call")));
    return;
  }
  assert.ok(offered, diagnostic);
  assert.equal(events.filter(e => e.type === "planning.started").length, 0, diagnostic);
  assert.equal(catalogs.length, via === "transition" ? 3 : 2, diagnostic);
  assert.equal(events.filter(e => /failed|rejected/.test(e.type)).length, 0, diagnostic);
  if (via === "transition") assert.ok(!catalogs[0]?.some(name => name.startsWith("skill_") || name === "mcp_registered_report_data_call"));
  assert.ok(catalogs.some(names => names.includes("materialize_result_json") && names.includes("mcp_registered_report_data_call")), diagnostic);
  // The package action has a command delegate. It does not expose the shell.
  const prepared = catalogs.filter(names => names.includes(prepareName));
  assert.ok(prepared.length > 0 && prepared.every(names => !names.includes("computer_run_command")));
  assert.ok(catalogs.every(names => names.includes("register_artifacts")), diagnostic);
  assert.deepEqual(operations.sort(), ["JR_RPT01", "JR_RPT02"], diagnostic);
  const completed = events.filter(e => e.type === "tool.completed").map(e => e.data.invokedToolName ?? e.data.toolName);
  assert.equal(completed.filter(name => name === "load_skill").length, 1, diagnostic);
  assert.equal(completed.filter(name => name === prepareName).length, 2, diagnostic);
  assert.equal(completed.filter(name => name === "materialize_result_json").length, 1, diagnostic);
  assert.equal((await runtime.runs.get(owner, remoteRunId)).status, "completed", diagnostic);
});

// 918ef0d5 / 56f094a6: a complete zero-row query must still satisfy the file target.
for (const emptyFile of [false, true]) test("prepay complete zero rows: " +
    (emptyFile ? "honors an explicit empty CSV" : "delivers a verified inline finding without repeating the finance query"), async t => {
  const root = await mkdtemp(join(tmpdir(), "prepay-empty-"));
  const db = new AppDatabase(":memory:"), state = runtimePersistence(db);
  let runtime: Awaited<ReturnType<typeof createAgentRuntime>> | undefined;
  t.after(async () => {
    await runtime?.close();
    await db.close();
    for (const dir of await readdir(root, { recursive: true, withFileTypes: true }))
      if (dir.isDirectory()) await chmod(join(dir.parentPath, dir.name), 0o700);
    await rm(root, { recursive: true, force: true });
  });
  const goal = "生成账套 1001 在 2026 年 10 月的预付账款超期提示报告" + (emptyFile ? "，没有数据也要交付 CSV 空表" : "");
  const period = "202610", skill = "prepay-overdue-report";
  const request = { companies: ["1001"], periodStart: period, periodEnd: period, kind: "report" };
  const operations: string[] = [];
  const platformTools = reportPlanningTools().filter(tool => tool.name.startsWith("mcp_")).map(tool => ({
    ...tool, replaySafe: true, executionMode: "parallel" as const, inputSchema: { type: "object" }, parse: (value: unknown) => value,
    execute: async (_context: unknown, value: unknown) => {
      const toolName = tool.description;
      operations.push(toolName);
      const data = toolName === "baowu_get_company_accounts" ? {
        schema: "baowu.mainData.companyAccounts/v2", operation: toolName, period, codes: ["1001"], missingCodes: [],
        source: { connectorId: "report-eplat-connector", operation: "YFZK_RPT02", period, companyFlag: "集团外",
          expireMonthNum: "1", version: "fixture", directoryRowCount: 1, dataMode: "live" },
        matches: [{ accountCode: "1001", companyName: "测试公司", currency: "CNY" }],
        matchCount: 1, returnedCount: 1, offset: 0, truncated: false,
      } : { schema: "baowu.reportDataResult/v1", ...value as object, complete: true, dataMode: "live",
        requestId: "fixture", rowCount: 0, payload: [] };
      return { schema: "agentloop.mcpToolResult/v1", serverKey: "registered", toolName, isError: false,
        raw: { isError: false, structuredContent: data } };
    },
  }));
  let turn = 0, prepare = "";
  const adapter: ModelAdapter = { limits: { contextWindowTokens: 128000, maxOutputTokens: 8192 }, async complete(input) {
    if (input.tools.some(tool => tool.name === "submit_first_decision"))
      return call("submit_first_decision", conversationDecisionArguments(input, { skillIds: ["discovered:" + skill],
        evidenceStrategy: "none", taskIntent: { fileRequests: [{ targetId: "report", purpose: goal, requestQuote: goal, ifMatches: !emptyFile,
          format: emptyFile ? "csv" : null, expectedArtifactCount: 1 }] } }));
    const action = (id: string) => input.tools.find(tool => tool.description.startsWith(skill + "/report/" + id + ":"))!.name;
    if (++turn === 1) {
      prepare = action("prepare-inputs");
      return call(prepare, { request });
    }
    if (emptyFile) {
      assert.doesNotMatch(JSON.stringify(input.runtimeContext), /"verifiedNoMatches":/);
      if (turn === 2) return call("computer_write_file", { path: "empty.csv", content: "账套,期间,超期金额\n", deliveryTargetId: "report" });
      assert.equal(turn, 3);
      const registration = input.messages.findLast(m => m.role === "tool" && m.name === "register_artifacts")!;
      const ref = JSON.parse(registration.content.split("\n\n")[0]!).artifacts[0].artifactRef;
      return call("submit_step_candidate", { output: "核对结果为 0 条，已交付 CSV 空表。", deliveries: [{ targetId: "report", artifactRefs: [ref] }] });
    }
    assert.equal(turn, 2);
    assert.match(JSON.stringify(input.runtimeContext), /verifiedNoMatches/);
    assert.ok(!input.tools.some(tool => tool.name === prepare || tool.name.endsWith("report_data_call") || tool.name === "register_artifacts"));
    return call("submit_step_candidate", { output: "测试公司（1001）2026 年 10 月集团外预付账款超期记录为 0 条，未生成报告。" });
  } };
  runtime = await createAgentRuntime({ runtimeId: "report-host", state, catalogue: db, namespace: "fixture",
    workspaceRoot: join(root, "workspace"), archiveRoot: join(root, "archive"),
    skillOptions: { skillDirectories: [], packageStoreRoot: join(root, "skills") },
    moduleRoot: resolve(import.meta.dirname, "../../../agents/report-agent"), module: reportModule, moduleConfig: { python: process.env.REPORT_MODULE_PYTHON ?? resolve(import.meta.dirname, "../data/report-runtime-python/bin/python") },
    runOptions: { modelFactory: () => adapter, modelKeys: ["fixture"], requireExplicitModel: true, assessmentMode: "auto_approve", stepCandidateControl: true, maxSteps: 8 },
    platformTools, maxConcurrentRuns: 1, attachmentToken: "unused", resourceImporter: () => ({ importForRun: async () => [] }) });
  const run = await runtime.runs.executeConversation("fixture", goal, { modelKey: "fixture", allowDangerousTools: true });
  const events = await runtime.runs.events("fixture", run.id);
  const diagnostic = JSON.stringify(events.filter(e => /failed|rejected|tool.completed|resolved|stopped/.test(e.type))
    .map(e => [e.type, e.data.toolName, e.data.message, e.data.reason, e.data.feedback, e.data.code]).slice(-15)).slice(0, 1700);
  assert.equal(run.status, "completed", diagnostic);
  assert.match((await runtime.runs.get("fixture", run.id)).output ?? "", emptyFile ? /CSV 空表/ : /0 条，未生成报告/);
  assert.equal(events.filter(e => e.type === "work.transition.applied").length, 0);
  assert.ok(!events.some(e => /failed|rejected|run.repairing/.test(e.type)), diagnostic);
  assert.deepEqual(operations.sort(), ["baowu_get_company_accounts", "report_data_call"]);
  const completed = events.filter(e => e.type === "tool.completed");
  const prepared = completed.filter(e => (e.data.invokedToolName ?? e.data.toolName) === prepare);
  const receipt = JSON.parse(JSON.parse(String(prepared.at(-1)!.data.result)).stdout);
  assert.equal(receipt.status, "empty");
  assert.equal(receipt.results[0].record_counts.data, 0);
  assert.deepEqual(receipt.artifacts, []);
  assert.equal(completed.filter(e => e.data.toolName === "register_artifacts").length, Number(emptyFile));
  const files = await runtime.runs.processArtifacts("fixture", run.id);
  assert.ok(!files.some(file => file.name.endsWith(".docx")));
  assert.deepEqual(files.filter(file => file.registration).map(file => file.name), emptyFile ? ["empty.csv"] : []);
  const [row] = await state.records.find("canonical_run_states", { run_id: run.id });
  const canonical = JSON.parse(row!.state_json);
  const target = canonical.targets.report;
  assert.equal(target.status, "accepted");
  assert.equal(target.surface, "workspace_artifact");
  assert.equal(target.ifMatches, emptyFile ? undefined : true);
  assert.equal(target.noMatch?.results.length, emptyFile ? undefined : 3);
  if (!emptyFile) {
    assert.match(target.claims.at(-1).output, /0 条/);
    const results = new RuntimeResultRepository(state);
    const { intentRevision, planId, stepId } = target.noMatch;
    const successfulProducer = { intentId: canonical.intent.id, intentRevision };
    for (const { resultId, sha256 } of target.noMatch.results) {
      const read = { resultId, planId, stepId, runId: run.id, actorUserId: "fixture", successfulProducer };
      assert.equal((await results.readAuthorized(read))?.payload.sha256, sha256);
      assert.equal(await results.readAuthorized({ ...read, actorUserId: "other" }), undefined);
      assert.equal(await results.readAuthorized({ ...read, stepId: "unrelated" }), undefined);
      assert.equal(await results.readAuthorized({ ...read, successfulProducer: { ...successfulProducer, intentRevision: intentRevision + 1 } }), undefined);
    }
  }
});
