import { conversationDecisionArguments } from "./runtime-test-helpers.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import { z } from "zod";
import { runInputControl } from "../src/runtime/run-input-control.ts";
import { parseConversationTaskIntent, resolveTaskIntent } from "../src/runtime/conversation-task-intent.ts";
import { readSkillExecutionManifest } from "../src/skills/skill-execution-manifest.ts";
import { planningCapabilitiesFromSkills, planningCapabilitiesFromTools, skillOperationCapabilityId } from "../src/planning/step-execution-binding.ts";
import { admitPlan } from "../src/planning/admission.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { builtinToolCapabilities } from "../src/planning/capability-catalog.ts";
import type { PrivateSkill } from "../src/skills/skill-service.ts";

const control = runInputControl([]);
test("15b1ab03: a briefness amendment writes no goal or delivery inventory and never uses null inheritance", () => {
  const patch = { kind: "amend", explanation: "简略说明，沿用已有路线。", userConstraints: [{ op: "add", id: "u1" }] };
  assert.deepEqual(control.parse(patch), patch);
  assert.ok(z.fromJSONSchema(control.tool.inputSchema as any).safeParse(patch).success);
  assert.deepEqual(control.parse({ ...patch, userConstraints: [] }), { ...patch, userConstraints: [] });
  for (const bad of [{ kind: "amend", explanation: "无变化" }, { ...patch, taskIntent: null }, { ...patch, effectiveGoal: null }])
    assert.throws(() => control.parse(bad), { code: "PLANNING_ERROR" });
});
test("canonical conversation entries cannot become file requests or a request for a file format", () => {
  const { diagnostics } = resolveTaskIntent({ fileRequests: [{ surface: "conversation", action: "none", kind: "none", purpose: "路线" }] }, "execute", "路线");
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0]!.pointer, "/taskIntent/fileRequests/0");
  assert.match(diagnostics[0]!.expected, /files only.*unchanged/);
  assert.equal(diagnostics.some(item => item.code === "MISSING_OUTPUT_FIELD"), false);
  assert.equal(resolveTaskIntent({ deliverables: [], schema: "retired-proposal" }, "execute", "路线").intent, undefined);
});
test("delivery changes retain unique output identities independent of proposal order", () => {
  const prior = resolveTaskIntent({ fileRequests: [{ purpose: "旧报告", format: "docx" }, { purpose: "工作簿", format: "xlsx" }],
    conversationOutputs: ["说明"] }, "execute", "报告").intent!;
  const userText = "保留工作簿，旧报告改为 Word 摘要";
  const proposal = { fileRequests: [{ purpose: "工作簿", format: "xlsx" }, { purpose: "摘要", format: "docx", requestQuote: "Word 摘要" }],
    deliveryChangeQuote: "旧报告改为 Word 摘要", conversationOutputs: ["说明"] };
  const { intent, diagnostics } = resolveTaskIntent(proposal, "execute", "报告", { prior, userTexts: [userText], inheritOmitted: true });
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(intent!.deliverables.map(item => item.targetId), ["output-2", "output-3", "answer"]);
  assert.deepEqual(parseConversationTaskIntent(intent), intent);
  assert.ok(resolveTaskIntent({ fileRequests: [] }, "execute", "报告", { prior, userTexts: ["写简单一点"], inheritOmitted: true })
    .diagnostics.some(issue => issue.pointer === "/taskIntent/deliveryChangeQuote"));
});
test("9dcddc41: aggregate consumption metadata creates no independent source operation", () => {
  const skill = { id: "export", name: "export", agentLoop: { sourceKinds: ["api"], producesEvidenceKinds: ["source_summary"] } } as unknown as PrivateSkill;
  assert.deepEqual(planningCapabilitiesFromSkills([skill]), []);
});
test("account export evidence belongs to generate and requires an admitted XLSX output", async () => {
  const executionEntrypoints = await readSkillExecutionManifest(resolve(import.meta.dirname, "../../../apps/agentloop-multi-runtime/agents/report-agent/skills/company-accounts-export"));
  const skill = { id: "export", name: "export", executionEntrypoints, agentLoop: { roles: ["primary_builder"], artifactKinds: ["spreadsheet"], sourceKinds: ["api"], qaKinds: [], executionProfiles: ["local_script"] } } as PrivateSkill;
  const operations = planningCapabilitiesFromSkills([skill]);
  assert.equal(operations.some(operation => operation.label?.startsWith("Read ")), false);
  assert.ok(operations.every(operation => operation.sourceKinds.length === 0));
  const generate = operations.find(operation => operation.id === skillOperationCapabilityId(skill.id, "report", "generate"))!;
  assert.deepEqual(generate.produces, ["source_summary", "record_counts"]);
  assert.ok(generate.constraints?.includes("required_output:spreadsheet:xlsx"));
  const goal = "查询账套名称，在聊天里回答";
  const intent = resolveTaskIntent({ fileRequests: [] }, "execute", goal).intent!;
  const state = createCanonicalRunState({ runId: "query", userInput: goal,
    understanding: understandTask({ objective: goal, evidenceDemand: "none", resolvedTaskIntent: intent }) });
  const tools = [{ name: "load_skill", description: "Load", capabilities: builtinToolCapabilities("skill_instruction_load") },
    { name: "computer_run_command", description: "Command", capabilities: builtinToolCapabilities("skill_local_script_execution") }];
  assert.throws(() => admitPlan({ runId: "query", canonicalState: state, availableSkills: [skill], availableTools: tools,
    availableToolNames: new Set(tools.map(tool => tool.name)), availableCapabilities: [...planningCapabilitiesFromTools(tools), ...operations],
    proposal: { goal, selectedSkillIds: [skill.id], steps: [{ id: "query", objective: goal, dependencies: [], role: "deliver", skillIds: [skill.id],
      targetIds: ["answer"], requiredCapabilities: [generate.id], successCriteria: [{ id: "answer", description: goal, source: "planner" }] }] } }), /requires an admitted xlsx output/);
});

test("a constraint-only steer preserves current work, route Result and chosen method through reopen", async t => {
  const { AppDatabase } = await import("../src/storage/database.ts");
  const { RunService } = await import("../src/runtime/run-service.ts");
  const { SkillService } = await import("../src/skills/skill-service.ts");
  const { testDecisions } = await import("./fixtures/in-memory-decisions.ts");
  const { TEST_MODEL_LIMITS } = await import("./runtime-test-helpers.ts");
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = await mkdtemp(join(tmpdir(), "goal-steer-"));
  const path = join(root, "run.sqlite");
  let database = new AppDatabase(path);
  t.after(async () => { await database.close(); await rm(root, { recursive: true, force: true }); });
  let sourceCalls = 0, firstDecisions = 0, steerDecisions = 0;
  const tools = [{ name: "route_source", description: "Read the requested route", effect: "read" as const, replaySafe: true,
    capabilities: [{ id: "route.observe", category: "lookup", sourceKinds: ["api"], producesEvidenceKinds: ["source_summary"] }],
    source: { id: "route-source", transport: "api" as const }, inputSchema: { type: "object" }, parse: (value: unknown) => value,
    execute: async (context: any) => {
      sourceCalls++;
      await runs.submitInput("owner", context.grant.runId, { requestId: "brief", text: "改成一句话，只列总里程和纯驾驶时间。仍然用原来的数据，不要文件。" });
      return { distance: 1997000, duration: 72060, evidenceReceipt: { schema: "agentloop.toolEvidenceReceipt/v1", evidenceKinds: { satisfied: ["source_summary"], caveated: [], failed: [] } } };
    } }];
  const runs = new RunService({ decisions: testDecisions, database, workspaceRoot: root, tools,
    assessmentMode: "auto_approve", skills: new SkillService(database),
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      if (request.tools.some(tool => tool.name === "submit_first_decision")) {
        firstDecisions++;
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "first", name: "submit_first_decision", arguments: conversationDecisionArguments(request, {
          mode: "execute", taskIntent: { fileRequests: [] }, evidenceStrategy: "source_grounded",
          requiredCapabilityReferences: [{ kind: "tool_source", reference: "route-source", instructionQuote: "用 route-source 查询" }],
          userConstraints: [{ op: "add", id: "u2" }, { op: "add", id: "u3" }],
        }) }] };
      }
      if (request.tools.some(tool => tool.name === "submit_run_input_decision")) {
        steerDecisions++;
        assert.match(request.runtimeContext!.content, /p-current-1/);
        assert.match(request.runtimeContext!.content, /p-current-2/);
        if (steerDecisions === 2) assert.match(request.runtimeContext!.content, /omit goalChange/);
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "steer", name: "submit_run_input_decision", arguments: {
          kind: "amend", explanation: "简略说明并沿用路线",
          userConstraints: [{ op: "remove", id: "p-current-1" }, { op: "add", id: "u1" }, { op: "add", id: "u2" }],
          ...(steerDecisions === 1 ? { goalChange: { outcome: "用 route-source 查询上海到兰州的路线，一句话说明。", clauseIds: ["u1"] } } : {}),
        } }] };
      }
      assert.equal(request.phase, "execution");
      if (!sourceCalls) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "source", name: "route_source", arguments: {} }] };
      assert.match(JSON.stringify(request), /1997000/);
      assert.match(JSON.stringify(request), /改成一句话，只列总里程和纯驾驶时间/);
      return { content: "全程约 1997 公里，纯驾驶约 20 小时 1 分钟。", finishReason: "stop", toolCalls: [] };
    } }),
  });
  const goal = "用 route-source 查询上海到兰州的路线。详细说明。不要文件。";
  const conversationId = (await import("node:crypto")).randomUUID();
  await runs.ensureConversation("owner", conversationId, goal);
  const run = await runs.executeConversation("owner", goal, { conversationId });
  assert.equal(run.status, "completed");
  assert.equal(sourceCalls, 1); assert.equal(firstDecisions, 1); assert.equal(steerDecisions, 2);
  const events = await runs.events("owner", run.id);
  assert.equal(events.some(event => event.type === "plan.steer_revision_attempt_failed" || event.type === "recovery.decision_received"), false);
  const { CanonicalRunStateRepository } = await import("../src/runtime/canonical-run-state-repository.ts");
  assert.deepEqual((await new CanonicalRunStateRepository(database).get(run.id)).intent.turnResolution?.userConstraints,
    ["不要文件", "改成一句话，只列总里程和纯驾驶时间", "仍然用原来的数据，不要文件"]);
  assert.equal(events.filter(event => event.type === "run.input.decision_attempt_failed").length, 1);
  const revisionRows = await database.prepare("SELECT reason FROM canonical_run_state_revisions WHERE run_id = ? AND reason LIKE 'steer%'").all(run.id);
  assert.equal(revisionRows.length, 1);
  const before = (await runs.plan("owner", run.id)).plan;
  assert.equal(before.steps.filter(step => step.retiredAt === undefined).length, 1);
  assert.equal(before.steps.some(step => step.retiredAt !== undefined), false);
  await runs.closeRunEvents(); await database.close(); database = new AppDatabase(path);
  const { PlanRepository } = await import("../src/planning/plan-repository.ts");
  const after = await new PlanRepository(database).getByRun(run.id);
  assert.equal(after.steps[0]!.id, before.steps[0]!.id);
  assert.deepEqual(after.steps[0]!.executionBinding.requiredCapabilities, before.steps[0]!.executionBinding.requiredCapabilities);
  assert.ok(after.steps[0]!.evidence?.toolCalls.some(call => call.result.includes("1997000")));
});


test("the isolated account query preserves the exact empty search and confirms the directory before asking for identity", async t => {
  const { AppDatabase } = await import("../src/storage/database.ts");
  const { RunService } = await import("../src/runtime/run-service.ts");
  const { SkillService } = await import("../src/skills/skill-service.ts");
  const { loadMcpToolsFromConfigWithFactory } = await import("../src/mcp/mcp-loader.ts");
  const { testDecisions } = await import("./fixtures/in-memory-decisions.ts");
  const { TEST_MODEL_LIMITS } = await import("./runtime-test-helpers.ts");
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = await mkdtemp(join(tmpdir(), "goal-account-fixture-"));
  const db = new AppDatabase(":memory:");
  const period = "202610", version = "fixture-directory-v1";
  const matches = [{ accountCode: "001", companyName: "合成样例资源有限公司" }];
  const operations = ["search", "list"] as const;
  const calls: unknown[] = [];
  const cap = (op: string) => "fixture.accounts." + op;
  const integration = await loadMcpToolsFromConfigWithFactory({ servers: [{
    key: "fixture", url: "http://127.0.0.1", transport: "http", trust: "trusted",
    operationCapabilities: operations.map(op => ({ toolName: op, capabilities: [{ id: cap(op), category: "company_directory",
      sourceKinds: ["api"], producesEvidenceKinds: ["source_summary"] }] })),
  }] }, { async create() {
    return { async close() {}, async request(method, params) {
      if (method === "tools/list") return { tools: operations.map(op => ({ name: op, description: "Fixture " + op,
        annotations: { readOnlyHint: true }, inputSchema: { type: "object" } })) };
      calls.push(params);
      const search = params?.name === "search";
      const structuredContent = { schema: "test.accountDirectory/v1", source: { version }, period, status: search ? "not_found" : "records",
        offset: 0, truncated: false, matchCount: search ? 0 : matches.length, matches: search ? [] : matches };
      return { isError: false, structuredContent, content: [{ type: "text", text: JSON.stringify(structuredContent) }] };
    } };
  } });
  assert.deepEqual(integration.failedServers, []);
  let planningCalls = 0;
  const call = (name: string, args: unknown) => ({ content: "", finishReason: "tool_calls" as const,
    toolCalls: [{ id: name, name, arguments: args }] });
  const runs = new RunService({ decisions: testDecisions, database: db, workspaceRoot: root, tools: integration.tools,
    assessmentMode: "auto_approve", skills: new SkillService(db),
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      if (request.phase === "planning") {
        planningCalls++;
        assert.ok(request.tools.some(tool => tool.name === "submit_first_decision"));
        return call("submit_first_decision", conversationDecisionArguments(request, { taskIntent: { fileRequests: [] }, skillIds: [], capabilityIds: operations.map(cap),
          evidenceStrategy: "source_grounded" }));
      }
      if (!calls.length) return call("mcp_fixture_search", { period, company_name: "宝武资源" });
      const body = JSON.stringify(request);
      assert.match(body, /not_found/);
      assert.match(body, /fixture-directory-v1/);
      if (calls.length === 1) return call("mcp_fixture_list", { period });
      assert.match(body, /合成样例资源有限公司/);
      return call("request_human_loop", { kind: "input", title: "确认账套主体", prompt: "请提供正式公司名称或账套代码。",
        rationale: "同月搜索无匹配，目录未能确认主体。", evidenceRefs: [], responseSchema: { type: "form",
          fields: [{ id: "company", label: "正式名称或代码", valueType: "text", required: true }] },
        resume: { mode: "continue_step" } });
    } }),
  });
  t.after(async () => { await runs.closeRunEvents(); await db.close(); await integration.close?.(); await rm(root, { recursive: true, force: true }); });
  const run = await runs.executeConversation("owner", "查询宝武资源 2026 年10月的账套名称。");
  const events = await runs.events("owner", run.id);
  assert.equal(planningCalls, 1);
  assert.deepEqual(calls, [{ name: "search", arguments: { period, company_name: "宝武资源" } }, { name: "list", arguments: { period } }]);
  assert.ok(await runs.currentHumanLoop("owner", run.id));
  assert.equal(events.some(event => event.type === "recovery.decision_received" || event.type === "terminal.delivery_committed"), false);
});
