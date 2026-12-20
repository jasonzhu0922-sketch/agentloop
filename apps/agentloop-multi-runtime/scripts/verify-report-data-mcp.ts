import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify, parseEnv } from "node:util";
import { bindSkillInvocationRoots, directStepToolNames } from "../../../packages/agentloop/dist/runtime/skill-invocation-policy.js";
import { createAgentRuntime } from "../src/platform/runtime-factory.ts";
import { loadStepExecutionStrategyProfileConfig } from "../src/shared/config.ts";
import { OpenAICompatibleModel, createStepExecutionStrategyProfile, runtimePersistence, skillActionToolName, AppDatabase, ComputerExecutor, createComputerTools, createSkillActionTools, inspectSkillPackage, readSkillExecutionManifest, ToolRegistry, RuntimeActionRepository, RuntimeResultRepository, createRuntimeResult, createCapabilityGrant, LlmProviderRegistry } from "@zhujun/agentloop";
import { createResultJsonMaterializer } from "../../../packages/agentloop/dist/tools/result-materializer.js";
import { loadHostIntegrationTools, RouterIntegrations } from "../src/runtime-host/service/router-integrations.ts";
import { packageReportAgent, reportAgentSourceRoot } from "./package-report-agent.ts";

/** Business services are always local fixtures. Real model calls require an explicit --live-* flag. */
const exec = promisify(execFile);
const serviceRoot = resolve(process.env.REPORT_DATA_MCP_SOURCE_ROOT ?? join(homedir(), "coding/shared-mcp/report-data-mcp"));
const { createReportDataServer } = await import(pathToFileURL(join(serviceRoot, "src/server.mjs")).href);
const root = await realpath(await mkdtemp(join(tmpdir(), "report-data-mcp-consumption-")));
const python = resolve(process.env.REPORT_MODULE_PYTHON ?? "data/report-runtime-python/bin/python");
const fixtureProgram = `import json,sys
sys.path.insert(0,sys.argv[1])
from report_agent_runtime.mock_data import mock_call
operations={"finance-reports":["YFZK_RPT01","JR_RPT01","JR_RPT02","JR_RPT03"],"supplier-attachments":["S_BZ_OC_995","S_BZ_OC_996"],"enterprise-info":["search","detail","creditScore","entCreditRating","stockReport","investments","reportListByName","zCFZBList","zYCWZBList"]}
args={"params":{"companyCode":["DEMO001"],"updateTime":"202609","yMonEnd":"202609"},"billNos":["DEMO001-202609-1","DEMO001-202609-2"],"busiName":"模拟企业有限公司"}
print(json.dumps({source:{op:mock_call(source,op,({"billNos":args["billNos"]} if source=="supplier-attachments" else args)) for op in ops} for source,ops in operations.items()},ensure_ascii=False))`;
const fixtures = JSON.parse((await exec(python, ["-I", "-c", fixtureProgram, join(reportAgentSourceRoot, "python")])).stdout);
const config = JSON.parse(await readFile(join(serviceRoot, "config/upstream.example.json"), "utf8"));
const environment: Record<string, string> = { REPORT_DATA_MCP_TOKEN: "isolated-fixture-token-1234567890" };
for (const source of Object.values(config.sources) as any[]) {
  for (const name of [source.auth?.clientIdEnv, source.auth?.clientSecretEnv]) if (name) environment[name] = "isolated-fixture-credential";
  if (source.urlEnv) environment[source.urlEnv] = "https://fixture.invalid/hr";
}
let sourceCalls = 0, bindingActive = true, emptyFinance = false;
const service = createReportDataServer({ config, configRoot: serviceRoot, environment, fetchImpl: async (url: URL, init: RequestInit) => {
  sourceCalls++;
  const body = JSON.parse(String(init.body));
  if (String(url).endsWith("/token")) return Response.json({ success: true, code: 0, token: "fixture-enterprise-token" });
  if (body.sql) return Response.json({ __sys__: { status: 0, traceId: "hr-fixture-request" }, __blocks__: { result: { rows: [{ MONTH: "202509", ORGANIZATION_CODE: "TEST", ORGANIZATION_NAME: "测试组织", METRIC: "在岗员工人数", AMOUNT: 100 }], attr: { count: 1 } } } });
  if (body.apiCode) {
    const operation = ({ advSearchNew: "search", detailAndContactByName: "detail" } as Record<string, string>)[body.apiCode] ?? body.apiCode;
    return Response.json(fixtures["enterprise-info"][operation]);
  }
  const operation = [...Object.keys(fixtures["finance-reports"]), ...Object.keys(fixtures["supplier-attachments"])].find(operation => String(url).endsWith(operation));
  if (!operation) throw new Error("unknown_fixture_operation");
  const source = operation.startsWith("S_BZ") ? "supplier-attachments" : "finance-reports";
  if (operation === "S_BZ_OC_995") {
    assert.ok(body.billNos.length > 0);
    return Response.json({ __sys__: { status: 0, traceId: "audit-trace" }, __blocks__: {},
      result: Object.fromEntries(body.billNos.map((bill: string) => [bill, "1"])) });
  }
  if (emptyFinance && source === "finance-reports") return Response.json([]);
  return Response.json(fixtures[source][operation]);
} });
service.listen(0, "127.0.0.1"); await once(service, "listening");
const serverPort = service.address().port;
const { createMcpHttpServer } = await import(pathToFileURL(join(serviceRoot, "../baowu-main-data-mcp/src/server.mjs")).href);
const token = "fixture-directory-00000000000000000";
let directoryCalls = 0;
const directory = createMcpHttpServer({ token, source: { lookup: async (period: string) => {
  directoryCalls++;
  const rows = Array.from({ length: 189 }, (_, index) => ({
    COMPANY_CODE: "DEMO" + String(index + 1).padStart(3, "0"),
    COMPANY_CODE_CN: index === 2 ? "测试企业2有限公司" : index ? "测试企业" + index : "模拟华东公司",
    COMPANY_ACCOUNT: "CNY", SHARE_CENTER_BRANCH_CN: index ? "其他" : "华东",
  }));
  return { rows, rowCount: rows.length, period, requestId: "fixture-accounts-" + directoryCalls,
    connector: "report-eplat-connector", operation: "YFZK_RPT02", dataMode: "live" };
} } });
directory.listen(0, "127.0.0.1"); await once(directory, "listening");
const registrations = JSON.parse(await readFile("config/mcp-servers.example.json", "utf8")).servers;
const mcpServers = [["report-data", serverPort, environment.REPORT_DATA_MCP_TOKEN],
  ["baowu-main-data-mcp", directory.address().port, token]].map(([key, port, credential]) => ({
    key, operationCapabilities: registrations.find((s: any) => s.key === key).operationCapabilities,
    transport: "http", url: "http://127.0.0.1:" + port + "/mcp", trust: "trusted",
    auth: { kind: "custom_headers", headers: { Authorization: "Bearer " + credential } },
  }));
const stamp = "a".repeat(64);
const initial = { schema: "agentloop.hostIntegrations/v1", revision: 1, mcpServers,
  stamps: { "mcp:report-data": stamp, "mcp:baowu-main-data-mcp": stamp } };
const platform = new RouterIntegrations({ routerUrl: "http://fixture.invalid", runtimeId: "fixture", token: "fixture", fetchImpl: async () => Response.json({ ...initial, stamps: bindingActive ? initial.stamps : {} }) });
const { tools, mcp: integration } = await loadHostIntegrationTools({ client: platform, mcpConfigPath: "", webDisabled: true,
  webOptions: {}, warn: message => { throw Error(message); } });
assert.deepEqual(integration.failedServers, []);
assert.equal(tools.length, 5);
const database = new AppDatabase(":memory:");
const runId = "native-mcp-consumption", planId = "native-plan", stepId = "report", owner = "fixture-owner";
try {
  const now = Date.now();
  await database.prepare("INSERT INTO runs(id,owner_user_id,parent_run_id,depth,allow_dangerous_tools,status,input,created_at) VALUES (?,?,NULL,0,1,'running','fixture',?)").run(runId, owner, now);
  await database.prepare("INSERT INTO plans(id,run_id,version,goal,selected_skill_ids_json,input_bindings_json,status,created_at,updated_at) VALUES (?,?,1,'fixture','[]','[]','running',?,?)").run(planId, runId, now, now);
  const actions = new RuntimeActionRepository(database), results = new RuntimeResultRepository(database);
  let sequence = 0;
  const packaged = await packageReportAgent(join(root, "package"));
  const module = await import(pathToFileURL(packaged.entryPath).href);
  const domain = await module.default.prepare({ workspaceRoot: root, moduleConfig: { python } });
  const executor = new ComputerExecutor(root, { executableAliases: domain.runOptions.computerExecutableAliases,
    commandEnvironment: domain.runOptions.computerCommandEnvironment,
    commandSandbox: domain.runOptions.computerCommandSandbox });
  const materializer = createResultJsonMaterializer(results, executor);
  const grant = createCapabilityGrant({ actorUserId: owner, runId, planId, stepId, depth: 0, workspaceRoot: root,
    allowedToolNames: [...tools.map(tool => tool.name), materializer.name, "computer_run_command"], allowedSkillIds: [] });
  const context = { grant };
  async function commit(toolName: string, operation: () => Promise<any>) {
    let ref: any;
    const toolCallId = `fixture-${++sequence}`;
    const value = await actions.execute({ runId, planId, stepId, kind: "tool_call", deadlineMs: 120000,
      metadata: { toolCallId, toolName }, prepareResult: async (value, action) => {
        const result = createRuntimeResult({ kind: "tool", producer: { actionId: action.id, runId, planId, stepId, toolCallId, toolName }, value, publication: { status: "committed" } });
        ref = result.ref; return result;
      } }, operation);
    return { value, ref };
  }
  async function materialize(ref: any, path: string) {
    const refs = Array.isArray(ref) ? ref : [ref];
    return commit(materializer.name, () => materializer.execute(context, materializer.parse({ resultIds: refs.map(item => item.resultId), path })));
  }
  async function run(relative: string, args: string[]) {
    const result = await commit("computer_run_command", () => executor.runCommand({ command: "python3",
      args: [join(root, "package/skills", relative), ...args], cwd: ".", timeoutMs: 120000 }));
    if (result.value.exitCode !== 0) {
      await writeFile(join(root, "failed-command.json"), JSON.stringify({ relative, args, ...result.value }, null, 2));
      throw new Error(`verification_command_failed:${relative}:${result.value.stdout.slice(0, 1000)}:${result.value.stderr.slice(0, 500)}`);
    }
    return { value: JSON.parse(result.value.stdout), ref: result.ref };
  }
  async function prepareReport(relative: string, args: string[], inputFile?: string) {
    const name = relative.split("/")[0]!;
    const pkg = await inspectSkillPackage(join(root, "package/skills", name));
    const skill = { id: "discovered:" + name, name, ownerUserId: owner, version: 1, updatedAt: now,
      description: pkg.description, instructions: pkg.instructions, sourceKind: "package" as const, agentLoop: pkg.agentLoop,
      contentHash: pkg.packageHash, package: { root: pkg.root, packageHash: pkg.packageHash, entrypointPath: pkg.entrypointPath,
        fileCount: pkg.fileCount, totalBytes: pkg.totalBytes } };
    const scope = { actorUserId: owner, runId, planId, stepId };
    const command = createComputerTools(executor).find(t => t.name === "computer_run_command")!;
    const actions = createSkillActionTools({ commandTool: command, skills: [skill], scope, admittedTools: tools,
      manifests: new Map([[skill.id, await readSkillExecutionManifest(pkg.root)]]), continuation: domain.runOptions.skillActionContinuation });
    const action = actions.find(t => t.skillActionIdentity?.actionId === args[0])!;
    const roots = bindSkillInvocationRoots([skill], [{ skillId: skill.id, packageHash: pkg.packageHash, mode: "named-actions" }]);
    const names = [command.name, action.name, ...tools.map(t => t.name)];
    const scopedGrant = createCapabilityGrant({ ...scope, depth: 0, workspaceRoot: root, allowedToolNames: names,
      directToolNames: directStepToolNames(names, roots, false), allowedSkillIds: [skill.id], skillExecutionRoots: roots });
    const registry = new ToolRegistry([command, action, ...tools]).materialize(scopedGrant, { skillActivations: [{
      ...scope, activationId: "fixture-active", skillId: skill.id, contentHash: skill.contentHash, packageHash: pkg.packageHash }] });
    const parameters = {
      [name === "hr-report" ? "request-json" : "request"]: JSON.parse(args[2]!),
      ...(inputFile ? { "input-file": "@workspace/" + inputFile.slice(root.length + 1) } : {}) };
    const prepared = registry.prepare({ id: "prepare-" + sequence, name: action.name, arguments: parameters });
    const result = await commit(command.name, () => prepared.execute({ grant: scopedGrant }));
    assert.equal(result.value.exitCode, 0, result.value.stderr);
    const required = await action.requiredResultInputs!({ grant: scopedGrant, parameters, result: result.value });
    return { value: JSON.parse(result.value.stdout), suggestion: result.value.toolOutput, required };
  }
  async function acquire(label: string, relative: string, args: string[]) {
    let current: any;
    let inputFile: string | undefined;
    for (let phase = 0; phase < 20; phase++) {
      const prepared = await prepareReport(relative, args, inputFile);
      if (prepared.value.status === "ready") return inputFile!;
      assert.equal(prepared.value.status, "calls_required");
      assert.ok(prepared.value.calls.length);
      const refs = [];
      const suggestion = prepared.suggestion;
      assert.equal(suggestion.continuation.state, "ready");
      assert.deepEqual(suggestion.continuation.actions.map((c: any) => c.arguments), prepared.value.calls.map((c: any) => c.arguments));
      assert.equal(prepared.required?.parameter, "input-file", label);
      assert.deepEqual(prepared.required?.reads, suggestion.continuation.actions);
      for (const call of prepared.required!.reads) {
        const tool = tools.find(tool => tool.name === call.name);
        assert.ok(tool, "MCP tool must be selected from the native Runtime catalog");
        const result = await commit(tool.name, () => tool.execute(context, tool.parse(call.arguments)));
        assert.notEqual(result.value.isError, true, JSON.stringify(result.value));
        refs.push(result.ref);
      }
      const index = `sources/${label}/index-${phase}.json`;
      current = await materialize([...(current ? [current.ref] : []), ...refs], index);
      inputFile = join(root, index);
    }
    throw new Error("source_acquisition_did_not_converge");
  }
  async function directoryResult(operation: string, args: object) {
    const tool = tools.find(t => t.source?.toolName === "baowu_" + operation + "_company_accounts")!;
    const result = await commit(tool.name, () => tool.execute(context, tool.parse({ period: "202609", ...args })));
    assert.equal(result.value.isError, false);
    return { ref: result.ref, data: result.value.raw.structuredContent };
  }
  const search = await directoryResult("search", { company_name: "模拟华东公司" });
  assert.equal(search.data.returnedCount, 1);
  const listing = await directoryResult("list", {});
  assert.equal(listing.data.matchCount, 189);
  assert.equal(listing.data.matches.length, 189);
  assert.equal(listing.data.source.version, search.data.source.version);
  assert.equal(directoryCalls, 1);
  await materialize(search.ref, "sources/search.json");
  const exportRequest = JSON.stringify({ period: "202609" });
  const exporter = "company-accounts-export/scripts/export.py";
  const accountInput = await acquire("accounts", exporter, ["prepare-inputs", "--request-json", exportRequest]);
  const spreadsheet = await run(exporter, ["generate", "--request-json", exportRequest,
    "--input-file", accountInput, "--output", join(root, "accounts.xlsx")]);
  assert.equal(spreadsheet.value.rowCount, 189);
  assert.equal(directoryCalls, 1);
  const finance: Record<string, unknown> = {};
  for (const skill of ["prepay-overdue-report", "banned-supplier-report"]) {
    const request = JSON.stringify({ companies: ["DEMO001"], periodStart: "202609", periodEnd: "202609", kind: "report" });
    const relative = `${skill}/scripts/run_report.py`;
    const sources = await acquire(skill, relative, ["prepare-inputs", "--request-json", request]);
    const { value: receipt } = await run(relative, ["generate", "--request-json", request, "--input-file", sources, "--output", join(root, `${skill}.docx`)]);
    assert.equal(receipt.status, "success"); assert.ok(receipt.mcpCalls.length > 0); assert.equal(receipt.transport, "mcp");
    assert.ok(receipt.mcpCalls.every((call: any) => call.sourceResultRef?.resultId));
    if (skill === "prepay-overdue-report") {
      assert.deepEqual(receipt.mcpCalls.map((c: any) => c.operation), ["baowu_get_company_accounts", "YFZK_RPT01"]);
      assert.equal(directoryCalls, 1);
      const reuse = await prepareReport(relative, ["prepare-inputs", "--request-json", request], join(root, "sources/search.json"));
      assert.deepEqual(reuse.value.calls.map((c: any) => c.arguments.operation), ["YFZK_RPT01"]);
      const detail = receipt.mcpCalls[1].sourceResultRef;
      await materialize([search.ref, detail], "sources/reuse.json");
      const second = await run(relative, ["generate", "--request-json", request, "--input-file", join(root, "sources/reuse.json"), "--output", join(root, "reused.docx")]);
      assert.equal(second.value.status, "success");
      assert.equal(second.value.mcpCalls[0].sourceResultRef.resultId, search.ref.resultId);
    }
    if (skill === "banned-supplier-report") {
      const flags = receipt.mcpCalls.filter((c: any) => c.operation === "S_BZ_OC_995");
      assert.equal(flags.length, 1);
      assert.equal(flags[0].requestId, "audit-trace");
      assert.equal(flags[0].rowCount, flags[0].arguments.billNos.length);
      assert.ok(flags[0].rowCount > 0);
    }
    finance[skill] = { status: receipt.status, mcpCalls: receipt.mcpCalls.length, artifacts: receipt.artifacts.length };
  }
  const enterpriseRequest = JSON.stringify({ enterpriseName: "模拟企业有限公司", mode: "detail" });
  const enterpriseSources = await acquire("enterprise", "enterprise-info-query/scripts/run_report.py", ["prepare-inputs", "--request-json", enterpriseRequest]);
  const { value: enterprise } = await run("enterprise-info-query/scripts/run_report.py", ["query", "--request-json", enterpriseRequest, "--input-file", enterpriseSources, "--output", join(root, "enterprise.html")]);
  assert.equal(enterprise.status, "success"); assert.equal(enterprise.transport, "mcp");
  const hrRequest = JSON.stringify({ months: { start: "202509", end: "202509" }, metrics: ["在岗员工人数"], companyScope: "full_company" });
  const hrSources = await acquire("hr", "hr-report/scripts/hr_report_data.py", ["prepare-query-report", "--request-json", hrRequest]);
  const { value: hr, ref: hrRef } = await run("hr-report/scripts/hr_report_data.py", ["query-report", "--request-json", hrRequest, "--input-file", hrSources]);
  assert.equal(hr.rows[0].amount, 100); assert.equal(hr.sourceRequestId, "hr-fixture-request");
  await materialize(hrRef, "hr-source.json");
  const { ref: analysisRef } = await run("hr-report/scripts/analyze_hr_report.py", ["analyze-report", "--input-file", join(root, "hr-source.json")]);
  await materialize(analysisRef, "hr-analysis.json");
  await run("hr-report/scripts/render_hr_report.py", ["render-report", "--input-file", join(root, "hr-analysis.json"), "--output", join(root, "hr.html")]);
  assert.match(await readFile(join(root, "hr.html"), "utf8"), /100/);
  // Exercise the packaged Skill via the same Runtime transition and formal
  // tool path as the Host. All model decisions and upstream data are local fixtures.
  const strategy = await loadStepExecutionStrategyProfileConfig(resolve("config/step-execution-strategy.json"));
  const estimator = new OpenAICompatibleModel({ baseUrl: "https://fixture.invalid/v1", apiKey: "fixture-only",
    model: "fixture", contextWindowTokens: 128000, maxOutputTokens: 4096 });
  const exercise = async (profile: "full-catalog" | "action-aware", exportList = false, settlement = false) => {
    const skillName = settlement ? "banned-supplier-report" : exportList ? "company-accounts-export" : "prepay-overdue-report";
    const skillId = "discovered:" + skillName;
    const pkg = await inspectSkillPackage(join(root, "package/skills", skillName));
    const actionName = (id: string) => skillActionToolName({ id: skillId, package: pkg }, "report", id);
    const advisory = !settlement && !exportList && !emptyFinance && profile === "action-aware";
    const goal = settlement ? "生成账套 DEMO001 在 2026年9月份的供应商结算管理报告。" : exportList ? "导出2026年9月份全部企业账套清单到 Excel。" : "生成账套 DEMO001 在 2026年9月份的预付账款超期提示报告" + (advisory ? "。" : "，交付 DOCX。");
    const request = exportList ? { period: "202609" } : { companies: ["DEMO001"], periodStart: "202609", periodEnd: "202609", kind: "report" };
    const output = exportList ? "fixture-accounts.xlsx" : "fixture-prepayment.docx";
    const workRoot = join(root, profile, skillName, emptyFinance ? "empty" : "normal");
    let turns = 0;
    const metrics: { tools: number; toolBytes: number; runtimeBytes: number; messageBytes: number; estimatedInputTokens: number }[] = [];
    const fixtureDb = new AppDatabase(":memory:");
    const host = await createAgentRuntime({
      runtimeId: "report-skill-fixture", state: runtimePersistence(fixtureDb), catalogue: fixtureDb,
      namespace: "fixture", module: module.default, moduleConfig: { python },
      workspaceRoot: join(workRoot, "runtime-workspace"), archiveRoot: join(workRoot, "runtime-archive"),
      skillOptions: { skillDirectories: [], packageStoreRoot: join(workRoot, "runtime-store") },
      platformTools: tools, maxConcurrentRuns: 1, attachmentToken: "synthetic",
      resourceImporter: () => ({ importForRun: async () => [] }),
      runOptions: {
        skillInvocationBindings: [{ skillId, packageHash: pkg.packageHash, mode: "named-actions" }],
        modelKeys: ["fixture"], assessmentMode: "auto_approve", stepCandidateControl: true,
        promptLayout: "history-prefix-v1", maxSteps: 10,
        stepExecutionStrategy: createStepExecutionStrategyProfile(profile, strategy.projection),
        modelFactory: () => ({ completedExchangePolicy: "releasable", limits: { contextWindowTokens: 128000, maxOutputTokens: 4096 }, complete: async view => {
          const call = (name: string, args: unknown) => {
            assert.ok(view.tools.some(tool => tool.name === name), "Missing fixture method: " + name);
            return { content: "", finishReason: "tool_calls" as const, toolCalls: [{ id: "fixture-model-" + turns, name, arguments: args }] };
          };
          if (view.runId.startsWith("conversation-turn:")) return call("resolve_conversation_turn", {
            mode: "execute", relation: "new_goal", inputMode: "none", effectiveGoal: goal,
            taskIntent: { operation: "create_artifact",
              deliverables: [{ purpose: goal, expectedArtifactCount: settlement ? 3 : 1, kind: exportList ? "spreadsheet" : "document", format: settlement || advisory ? "html" : exportList ? "xlsx" : "docx" }] },
            evidenceStrategy: "source_grounded", sourceBinding: { mode: "none", visibleDirectoryIds: [] },
            userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [], timeRequirements: [{ kind: "interval", expression: "2026年9月份", period: "2026-09" }],
          });
          if (view.phase === "planning") {
            assert.deepEqual(view.tools.map(tool => tool.name), ["select_methods", "request_planning_input", "request_work_graph", "report_unavailable_method"]);
            assert.ok(view.runtimeContext?.content.includes(skillId));
            return call("select_methods", { skillIds: [skillId], capabilityIds: [] });
          }
          turns++;
          metrics.push({ tools: view.tools.length, toolBytes: Buffer.byteLength(JSON.stringify(view.tools)),
            runtimeBytes: Buffer.byteLength(view.runtimeContext?.content ?? ""), messageBytes: Buffer.byteLength(JSON.stringify(view.messages)),
            estimatedInputTokens: estimator.estimateInputTokens(view) });
          if (emptyFinance && turns >= 2) {
            assert.equal(turns, 2);
            assert.match(JSON.stringify(view.runtimeContext), settlement ? /JR_RPT02/ : /YFZK_RPT01/);
            assert.ok(!view.tools.some(t => t.name === actionName("generate") || t.name.endsWith("report_data_call")), "No repeated generation or acquisition after confirmed empty");
            return call("submit_step_candidate", { output: settlement ? "DEMO001 账套 2026 年 9 月两项供应商结算查询均为 0 条，未生成报告和附件。" : "DEMO001 账套 2026 年 9 月预付账款超期记录为 0 条，未生成报告。" });
          }
          if (profile === "action-aware") {
            assert.ok(view.tools.some(tool => tool.name === "request_work_transition" && JSON.stringify(tool.inputSchema).includes("select_methods")));
            assert.ok(view.runtimeContext?.content.includes("active_skill_instructions"));
            if (turns === 3) {
              const visible = view.tools.map(t => t.name);
              for (const name of ["read_result", "request_work_transition", "submit_step_candidate", actionName("generate")]) assert.ok(visible.includes(name), name);
              if (exportList) assert.ok(!visible.some(n => n.includes("report_data_call")));
              assert.ok(view.runtimeContext?.content.includes(output));
              assert.ok(!view.runtimeContext?.content.includes("eligibleEvidenceProducers"));
              assert.ok(view.messages.some(item => item.role === "tool" && item.name === actionName("generate")));
            }
          }
          const receipt = (name: string) => {
            const message = view.messages.findLast(item => item.role === "tool" && item.name === name);
            assert.ok(message, "Missing receipt: " + name);
            return JSON.parse(message.content.split("\n\n")[0]!);
          };
          if (turns === 1) {
            assert.ok(view.messages.some(item => item.role === "tool" && item.name === "load_skill"));
            assert.ok(view.runtimeContext?.content.includes("active_skill_instructions"));
            return call(actionName("prepare-inputs"), { request });
          }
          if (turns === 2) {
            const materialized = receipt("materialize_result_json");
            const file = materialized.evidenceReceipt.facts[0].path;
            assert.match(file, /^sources\/[a-f0-9-]+\.json$/);
            return call(actionName("generate"), { request, "input-file": "@workspace/" + file,
              output: "@workspace/" + output, deliveryBindings: [{ targetId: "output-1", outputId: "report" }] });
          }
          assert.equal(turns, 3);
          return call("submit_step_candidate", { output: exportList ? "已导出全部 189 条账套。" : "模拟预付账款报告已生成。", deliveries: [
            { targetId: "output-1", artifactRefs: [receipt("register_artifacts").artifacts[0].artifactRef] },
          ] });
        } }),
      },
    });
    try {
      const run = await host.runs.startConversation(owner, goal, { modelKey: "fixture", allowDangerousTools: true });
      await host.runs.whenRunIdle(run.id);
      const events = await host.runs.events(owner, run.id);
      const loads = events.filter(e => e.type === "tool.planned" && e.data.toolName === "load_skill");
      assert.equal((await host.runs.get(owner, run.id)).status, "completed", JSON.stringify(events.filter(e =>
        /failed|rejected|stopped|requested|tool.completed/.test(e.type)).map(e => [e.type, e.data.toolName, String(e.data.reason ?? e.data.message ?? "").slice(0, 120)])));
      assert.equal(events.filter(e => e.type === "work.transition.applied").length, emptyFinance ? 1 : 0);
      const intent = events.find(e => e.type === "conversation.turn.resolved")!.data.taskIntent as { deliverables: { format?: string; recommendedFormat?: string }[] };
      const [target] = intent.deliverables;
      assert.equal(target!.format, settlement || advisory ? undefined : exportList ? "xlsx" : "docx");
      assert.equal(target!.recommendedFormat, settlement || advisory ? "html" : undefined);
      if (emptyFinance) {
        const calls = events.filter(e => e.type === "tool.completed");
        assert.equal(calls.filter(e => String(e.data.toolName).endsWith("report_data_call")).length, settlement ? 2 : 1);
        assert.equal(calls.filter(e => ["register_artifacts", "verify_artifact_acceptance"].includes(String(e.data.toolName))).length, 0);
        assert.equal((await host.runs.processArtifacts(owner, run.id)).filter(file => file.registration?.status === "registered").length, 0);
        assert.equal(turns, 2);
        assert.equal(events.filter(e => /failed|rejected/.test(e.type)).length, 0);
        return metrics;
      }
      assert.deepEqual(events.find(e => e.type === "plan.proposed")?.data.selectedSkillIds, [skillId]);
      assert.equal(loads.length, 1);
      assert.equal(loads[0]!.data.runtimeOwned, true);
      const registrations = events.filter(e => e.type === "tool.planned" && e.data.toolName === "register_artifacts");
      const remote = events.filter(e => e.type === "tool.completed" && String(e.data.toolName).startsWith("mcp_"));
      const expected = exportList ? ["baowu_list_company_accounts"] : ["baowu_get_company_accounts", "report_data_call"];
      assert.deepEqual(remote.map(e => tools.find(t => t.name === e.data.toolName)?.source?.toolName), expected);
      assert.equal(registrations.length, 1);
      assert.equal(registrations[0]!.data.runtimeOwned, true);
      assert.equal(turns, 3);
      if (profile === "action-aware") {
        const decisions = events.filter(e => e.type === "step_execution.policy_applied")
          .map(e => (e.data.modelToolScope as { decision: string }).decision);
        assert.deepEqual(decisions, ["execution", "execution", "execution"]);
      }
      assert.equal(events.filter(e => e.type === "model.request.completed").length, 5);
      assert.equal(events.filter(e => e.type === "tool.failed" || e.type === "tool.rejected").length, 0);
      const registered = (await host.runs.processArtifacts(owner, run.id)).filter(file => file.registration?.status === "registered");
      assert.equal(registered.length, 1);
      assert.equal(registered[0]!.name, output);
      assert.ok(registered[0]!.bytes > 0);
    } finally {
      await host.close();
      await fixtureDb.close();
    }
    return metrics;
  };
  const full = await exercise("full-catalog");
  const focused = await exercise("action-aware");
  assert.equal(focused.length, full.length);
  const exported = await exercise("action-aware", true);
  assert.equal(exported.length, 3);
  emptyFinance = true;
  await exercise("action-aware", false, true);
  await exercise("action-aware");
  emptyFinance = false;
  // Optional real decisions on synthetic data, with no production business connection.
  const modelRuns = [];
  if (process.argv.includes("--live-model") || process.argv.includes("--live-empty") || process.argv.includes("--live-report")) {
    const { PgConnection } = await import("../../../packages/agentloop/src/storage/pg-connection.ts");
    const { AgentRegistry } = await import("../src/platform/registry.ts");
    const { ModelCatalogService } = await import("../src/router/models/model-catalog-service.ts");
    const env = { ...parseEnv(await readFile(".env", "utf8")), ...process.env };
    const sql = await PgConnection.create(env.AGENTLOOP_ROUTER_STATE_DATABASE_URL!);
    const key = "model-74da0574";
    const catalog = await new ModelCatalogService(sql, new AgentRegistry(sql), await readFile("data/private/model-catalog.key"))
      .forHost(undefined, [key]).finally(() => sql.close());
    const registry = LlmProviderRegistry.fromConfigObject(catalog.configuration, { ...env, ...catalog.credentials });
    const store = new AppDatabase(":memory:");
    const bindings = await Promise.all(packaged.skills.map(async name => ({
      skillId: "discovered:" + name, mode: "named-actions" as const,
      packageHash: (await inspectSkillPackage(join(root, "package/skills", name))).packageHash,
    })));
    const host = await createAgentRuntime({
      runtimeId: "report-accounts-live", state: runtimePersistence(store), catalogue: store,
      namespace: "verification", module: module.default, moduleConfig: { python },
      workspaceRoot: join(root, "live/workspace"), archiveRoot: join(root, "live/archive"),
      skillOptions: { skillDirectories: [], packageStoreRoot: join(root, "live/store") },
      platformTools: tools, maxConcurrentRuns: 1, attachmentToken: "isolated",
      resourceImporter: () => ({ importForRun: async () => [] }),
      runOptions: { skillInvocationBindings: bindings, modelKeys: [key], assessmentMode: "model",
        stepCandidateControl: true, promptLayout: "history-prefix-v1", maxSteps: 14,
        modelFactory: retry => registry.create(key, retry) },
    });
    try {
      for (const [extension, goal] of process.argv.includes("--live-empty") ? [
        ["empty", "生成测试企业2有限公司 2026 年 9 月份的供应商结算管理报告。"],
        ["empty", "生成测试企业2有限公司 2026 年 9 月份的预付账款超期提示报告。"],
      ] as const : process.argv.includes("--live-report") ? [
        ["docx", "生成模拟华东公司2026年9月份的预付账款超期提示报告。"],
      ] as const : [
        ["xlsx", "帮我查询并导出2026年9月所有企业账套信息到 Excel。"],
        ["docx", "生成模拟华东公司2026年9月份的预付账款超期提示报告。"],
      ] as const) {
        emptyFinance = extension === "empty";
        const started = Date.now();
        const run = await host.runs.startConversation(owner, goal, { modelKey: key, allowDangerousTools: true });
        console.log({ extension, runId: run.id, root });
        let pending = false;
        while (!["completed", "failed", "cancelled"].includes((await host.runs.get(owner, run.id)).status)) {
          pending = !!await host.runs.currentHumanLoop(owner, run.id);
          if (pending || Date.now() - started > 180000) { await host.runs.cancel(owner, run.id); break; }
          await new Promise(resolve => setTimeout(resolve, 1000));
        }
        await host.runs.whenRunIdle(run.id);
        const events = await host.runs.events(owner, run.id);
        const files = (await host.runs.processArtifacts(owner, run.id)).filter(f => f.registration?.status === "registered");
        const row = await host.runs.get(owner, run.id);
        const transitions = events.filter(e => e.type === "work.transition.applied").map(e => e.data.kind);
        const queries = events.filter(e => e.type === "tool.completed" && String(e.data.toolName).endsWith("report_data_call"));
        const summary = { runId: run.id, extension, status: row.status, pending, ms: Date.now() - started,
          contract: events.find(e => e.type === "conversation.turn.resolved")?.data.taskIntent,
          sets: events.filter(e => e.type === "assessment.result_set.prepared").map(e => e.data),
          transitions, registered: files.length, financeQueries: queries.length,
          issues: events.filter(e => /rejected|failed|repair.started/.test(e.type)).slice(-6)
            .map(e => [e.type, String(e.data.feedback ?? e.data.reason ?? e.data.message ?? "").slice(0, 300)]),
          requests: events.filter(e => e.type === "model.request.completed").length,
          operations: events.filter(e => e.type === "tool.completed").map(e => e.data.toolName),
          failures: events.filter(e => /failed|rejected|stopped/.test(e.type)).map(e => [e.type, e.data.code]),
          ...(emptyFinance ? { output: row.output?.slice(0, 400) } : {}),
          delivered: emptyFinance ? files.length === 0 && transitions.length === 1 && transitions[0] === "empty_result"
            && queries.length === (goal.includes("供应商") ? 2 : 1) && !!row.output?.includes("未生成")
            : files.length === 1 && files[0]!.bytes > 0 && files[0]!.name.endsWith("." + extension) };
        console.log(summary);
        modelRuns.push(summary);
        if (row.status !== "completed" || !summary.delivered) process.exitCode = 1;
      }
    } finally { await host.close(); await store.close(); }
  }
  bindingActive = false;
  const before = sourceCalls;
  const beforeDirectory = directoryCalls;
  for (const tool of tools) await assert.rejects(tool.execute(context, tool.parse(
    tool.source?.toolName === "baowu_search_company_accounts" ? { period: "202609", company_name: "模拟" }
    : tool.source?.toolName === "baowu_get_company_accounts" ? { period: "202609", codes: ["DEMO001"] }
    : tool.source?.toolName === "baowu_list_company_accounts" ? { period: "202609" }
    : tool.source?.toolName === "report_data_call"
    ? { source: "hr-report", operation: "latest-period", arguments: {} }
    : { resultId: "unavailable", offset: 0, length: 1 })), /integration_changed_or_revoked_restart_host/);
  assert.equal(sourceCalls, before);
  assert.equal(directoryCalls, beforeDirectory);
  const summary = { fixtureOnly: true, realBusinessApisCalled: false, realModelCalled: modelRuns.length > 0, modelRuns, nativeRuntimeMcp: true, scriptNetworkBridge: false,
    root, finance, directoryCalls, exportedAccounts: spreadsheet.value.rowCount, automaticSkillLoad: true, automaticRegistration: true, reportExecutionTurns: focused.length, decisionViews: { full, focused, exported }, enterprise: { status: enterprise.status, mcpCalls: enterprise.mcpCalls.length }, hr: { rows: hr.rows.length, html: "hr.html" }, revocationStoppedUpstream: true, sourceCalls };
  await writeFile(join(root, "summary.json"), JSON.stringify(summary, null, 2));
  process.stdout.write(JSON.stringify(summary) + "\n");
} finally {
  await database.close();
  await integration.close();
  directory.closeAllConnections(); directory.close();
  await new Promise<void>(resolve => { service.close(resolve); service.closeAllConnections(); });
}
