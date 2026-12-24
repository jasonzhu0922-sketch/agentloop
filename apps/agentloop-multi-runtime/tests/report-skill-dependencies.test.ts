import assert from "node:assert/strict";
import { conversationDecisionArguments } from "../../../packages/agentloop/tests/fixtures/conversation-decision.ts";
import { chmod, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { AppDatabase, runtimePersistence, type ModelAdapter, type ModelResponse } from "@zhujun/agentloop";
import { createAgentRuntime } from "../src/platform/runtime-factory.ts";
import reportModule from "../agents/report-agent/module.mjs";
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
    module: reportModule, moduleConfig: { python: process.env.REPORT_MODULE_PYTHON ?? resolve(import.meta.dirname, "../data/report-runtime-python/bin/python") },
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
    assert.match(String(rejected[0]?.data.reason), /report_data\.call/);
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
