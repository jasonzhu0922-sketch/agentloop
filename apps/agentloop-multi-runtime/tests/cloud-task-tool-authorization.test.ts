import assert from "node:assert/strict";
import { conversationDecisionArguments } from "../../../packages/agentloop/tests/fixtures/conversation-decision.ts";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AppDatabase, runtimePersistence, type ModelAdapter, type ModelResponse } from "@zhujun/agentloop";
import { createAgentRuntime } from "../src/platform/runtime-factory.ts";
import { taskFromRequest } from "../src/router/api/task-submission.ts";
import { ControlPlaneStore } from "../src/router/persistence/control-plane-store.ts";
import { RouterService } from "../src/router/service/router-service.ts";

for (const scenario of ["ordinary", "on-demand planning", "on-demand receipt repair"] as const) test(`default cloud tools reach artifact delivery (${scenario})`, async () => {
  const onDemandPlanning = scenario !== "ordinary";
  const unsupportedReceipt = scenario === "on-demand receipt repair";
  const root = await mkdtemp(join(tmpdir(), "cloud-task-tools-"));
  const database = new AppDatabase(":memory:");
  const routerDatabase = new AppDatabase(":memory:");
  const goal = "帮我写一份清晰的项目周报";
  const content = "# 项目周报\n\n## 本周进展\n- [填写实际进展]\n\n## 问题与风险\n- [填写风险]\n\n## 下周计划\n- [填写计划]\n";
  const call = (id: string, name: string, args: unknown): ModelResponse => ({ content: "", finishReason: "tool_calls", toolCalls: [{ id, name, arguments: args }] });
  let planningCalls = 0, executionCalls = 0, transitionRequested = false;
  const model: ModelAdapter = {
    limits: { contextWindowTokens: 128000, maxOutputTokens: 8192 },
    async complete(request) {
      const control = request.tools.find(tool => tool.name === "submit_first_decision" || tool.name === "resolve_conversation_turn");
      if (control) return call("intent", control.name, conversationDecisionArguments(request, {
        mode: "execute", relation: "new_goal", inputs: [], effectiveGoal: goal,
        taskIntent: { fileRequests: [{ targetId: "weekly-report", purpose: goal, requestQuote: goal, kind: "document", format: "md" }] },
        evidenceStrategy: "none", userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
      }));
      if (request.tools.some(tool => tool.name === "submit_outcome_plan" || tool.name === "submit_plan_field_correction")) {
        assert.equal(onDemandPlanning, true, "ordinary work must not force a Planner request");
        planningCalls++;
        if (request.tools.some(tool => tool.name === "submit_plan_field_correction")) {
          assert.equal(unsupportedReceipt, true);
          assert.match(request.runtimeContext?.content ?? "", /format_matches_request/);
          return call("repair", "submit_plan_field_correction", { expectedRevision: 1, edits: [{ pointer: "/leaves/0/receipts/2", remove: true }] });
        }
        return call("plan", "submit_outcome_plan", {
          schema: "agentloop.planDraft/v2",
          leaves: [{ key: "write-report", objective: goal, targetIds: ["weekly-report"],
            execution: { kind: "capabilities", capabilityIds: ["workspace_artifact_write", "workspace_command_computation"] },
            receipts: ["artifact_path", "artifact_non_empty", ...(unsupportedReceipt && planningCalls === 1 ? ["format_matches_request"] : [])] }],
        });
      }
      if (onDemandPlanning && !transitionRequested) {
        assert.ok(request.tools.some(tool => tool.name === "request_work_transition"));
        transitionRequested = true;
        return call("organize-report-work", "request_work_transition", {
          kind: "replan", reason: "Organize report construction and its output checks before continuing production.",
        });
      }
      for (const name of ["computer_write_file", "computer_run_command"]) {
        assert.ok(request.tools.some(tool => tool.name === name), `${name} must reach execution`);
      }
      executionCalls++;
      if (executionCalls === 1) return call("write-report", "computer_write_file", { path: "weekly-report.md", content, deliveryTargetId: "weekly-report" });
      if (executionCalls === 2) return call("command", "computer_run_command", { command: "node", args: ["--version"], cwd: ".", outputBindings: [] });
      return { content: "已生成 weekly-report.md，包含本周进展、问题与风险和下周计划。请填写实际项目情况。", finishReason: "stop", toolCalls: [] };
    },
  };
  const runtime = await createAgentRuntime({ runtimeId: "host", state: runtimePersistence(database), catalogue: database,
    namespace: "cloud-tools-fixture", workspaceRoot: join(root, "workspace"), archiveRoot: join(root, "archive"),
    skillOptions: { skillDirectories: [], packageStoreRoot: join(root, "skills") },
    runOptions: { modelFactory: () => model, modelKeys: ["fixture"], requireExplicitModel: true, assessmentMode: "auto_approve" },
    maxConcurrentRuns: 1, attachmentToken: "unused", resourceImporter: () => ({ importForRun: async () => [] }),
  });
  try {
    const store = new ControlPlaneStore(routerDatabase); await store.ready();
    await store.seedRuntimes([{ id: "host", endpoint: "http://fixture", profile: "general", capabilities: ["document"], maxConcurrentRuns: 1, activeRunCount: 0, status: "ready" }]);
    await store.heartbeat({ runtimeId: "host", status: "ready", activeRunCount: 0, queuedRunCount: 0, observedAt: Date.now() });
    const router = new RouterService({ store, endpointFactory: () => runtime.host });
    const task = await taskFromRequest({ conversationId: "weekly", clientMessageId: "message", input: goal, requestedModelKey: "fixture" },
      { tenantId: "tenant", userId: "owner", email: "owner@example.test" }, undefined);
    const assignment = await router.submit(task);
    assert.ok(assignment.remoteRunId);
    let run = await runtime.host.getRun(assignment.remoteRunId);
    for (let i = 0; i < 300 && run.status === "running"; i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
      run = await runtime.host.getRun(assignment.remoteRunId);
    }
    const events = await runtime.runs.events("owner", assignment.remoteRunId);
    assert.equal(run.status, "completed", JSON.stringify(events.filter(event => /failed|error/.test(event.type))));
    assert.equal(planningCalls, onDemandPlanning ? unsupportedReceipt ? 2 : 1 : 0,
      "only an explicit work transition plans; unsupported receipts must be repaired before executing the producer");
    assert.equal(events.some(event => event.type === "run.repairing"), false, "an unavailable optional verifier must not trap execution in recovery");
    const row = (await runtimePersistence(database).records.find("runs", { id: assignment.remoteRunId }))[0]!;
    assert.equal(row.allow_dangerous_tools, 1);
    assert.equal(await readFile(join(root, "workspace", "conversations", "weekly", "weekly-report.md"), "utf8"), content);
    for (const name of ["computer_write_file", "computer_run_command"]) {
      assert.ok(events.some(event => event.type === "tool.completed" && event.data.toolName === name && event.data.isError !== true), `${name} must execute`);
    }
    assert.ok(events.some(event => event.type === "terminal.delivery_committed"));
    const artifacts = await runtime.host.artifacts(assignment.remoteRunId);
    assert.ok(artifacts.some(artifact => artifact.path === "weekly-report.md" && artifact.bytes > 0));
  } finally {
    await runtime.close(); await database.close(); await routerDatabase.close(); await rm(root, { recursive: true, force: true });
  }
});

test("Host follow-up transforms a prior file into three targets in one leaf and commits every output", async () => {
  const root = await mkdtemp(join(tmpdir(), "cloud-native-multi-output-")), db = new AppDatabase(":memory:");
  const call = (id: string, name: string, args: unknown): ModelResponse => ({ content: "", finishReason: "tool_calls", toolCalls: [{ id, name, arguments: args }] });
  const content = "one\ntwo\nthree\nfour\n";
  let splitting = false, turn = 0;
  const parts = ["part-1", "part-2", "part-3"];
  const targets = () => (splitting ? parts : ["source"]).map(targetId => ({ targetId, purpose: splitting ? "Split part " + targetId : "Source text file", expectedArtifactCount: 1, action: splitting ? "transform" : "create", kind: "document", format: "txt", surface: "workspace_artifact" }));
  const runtime = await createAgentRuntime({ runtimeId: "host", state: runtimePersistence(db), catalogue: db, namespace: "multi-output",
    workspaceRoot: join(root, "workspace"), archiveRoot: join(root, "archive"), skillOptions: { skillDirectories: [] },
    runOptions: { assessmentMode: "auto_approve", maxSteps: 12, modelFactory: () => ({ limits: { contextWindowTokens: 128000, maxOutputTokens: 4096 }, complete: async request => {
      const control = request.tools.find(tool => tool.name === "submit_first_decision" || tool.name === "resolve_conversation_turn");
      if (control) return call("resolve", control.name, conversationDecisionArguments(request, {
        mode: "execute", relation: splitting ? "refine_prior" : "new_goal", inputs: splitting ? [{ id: "artifact_candidate_1", editTargets: parts }] : [],
        effectiveGoal: splitting ? "Split the prior merged.txt into three balanced contiguous text files, preserving all lines and their order." : "Create merged.txt with four lines.",
        taskIntent: { fileRequests: targets().map(({ surface: _surface, ...file }) => ({ ...file, requestQuote: splitting ? "把合并好的文件平均拆成三份" : "Create merged.txt with four lines." })) },
        evidenceStrategy: "none", userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
      }));
      if (request.tools.some(tool => tool.name === "submit_outcome_plan")) {
        return call("plan", "submit_outcome_plan", { schema: "agentloop.planDraft/v2", shape: splitting ? "multi_deliverable" : "single_leaf",
          leaves: [{ key: "produce", objective: splitting ? "Read merged.txt, split all lines into three contiguous nonempty files as 2/1/1 lines, check and deliver all paths." : "Create merged.txt.", targetIds: splitting ? parts : ["source"],
            execution: { kind: "capabilities", capabilityIds: ["workspace_artifact_write", "workspace_command_computation", "workspace_file_read"] }, receipts: ["artifact_path", "artifact_non_empty"] }] });
      }
      if (!splitting) return ++turn === 1 ? call("source-write", "computer_write_file", { path: "merged.txt", content, deliveryTargetId: "source" }) : { content: "merged.txt 已生成。", finishReason: "stop", toolCalls: [] };
      if (++turn === 1) return call("split-script", "computer_write_file", { path: "split.mjs", content: "import{readFileSync,writeFileSync}from'node:fs';const lines=readFileSync('merged.txt','utf8').trimEnd().split('\\n');for(const[i,rows]of[lines.slice(0,2),lines.slice(2,3),lines.slice(3,4)].entries())writeFileSync('part-'+(i+1)+'.txt',rows.join('\\n')+'\\n');" });
      if (turn === 2) return call("split-command", "computer_run_command", { command: "node", args: ["split.mjs"], cwd: ".", outputBindings: parts.map(targetId => ({ path: targetId + ".txt", targetId })) });
      return { content: "已拆分为 part-1.txt、part-2.txt、part-3.txt，行数分别为 2、1、1，内容连续且无遗漏。", finishReason: "stop", toolCalls: [] };
    } }) }, maxConcurrentRuns: 1, attachmentToken: "unused", resourceImporter: () => ({ importForRun: async () => [] }),
  });
  try {
    await runtime.runs.ensureConversation("owner", "split-conversation", "Split a merged file");
    const first = await runtime.runs.executeConversation("owner", "Create merged.txt with four lines.", { conversationId: "split-conversation", allowDangerousTools: true });
    assert.equal(first.status, "completed"); splitting = true; turn = 0;
    const followup = await runtime.runs.executeConversation("owner", "把合并好的文件平均拆成三份", { conversationId: first.conversationId, allowDangerousTools: true });
    const events = await runtime.runs.events("owner", followup.id);
    assert.equal(followup.status, "completed", JSON.stringify(events.filter(event => /failed|rejected/.test(event.type))));
    const admitted = events.find(event => event.type === "plan.admitted")!;
    assert.equal((admitted.data.steps as any[]).length, 1);
    assert.deepEqual((admitted.data.steps as any[])[0].executionBinding.targetIds, parts);
    const directory = join(root, "workspace", "conversations", "split-conversation");
    const outputs = await Promise.all(parts.map(part => readFile(join(directory, part + ".txt"), "utf8")));
    assert.deepEqual(outputs, ["one\ntwo\n", "three\n", "four\n"]);
    assert.equal(outputs.join(""), content);
    assert.ok(events.some(event => event.type === "terminal.delivery_committed"));
    const artifacts = await runtime.runs.processArtifacts("owner", followup.id);
    for (const part of parts) assert.ok(artifacts.some(artifact => artifact.path === part + ".txt" && artifact.bytes > 0));
  } finally { await runtime.close(); await db.close(); await rm(root, { recursive: true, force: true }); }
});
