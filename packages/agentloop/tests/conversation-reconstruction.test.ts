import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import { createRuntimeClock, compileResolverTemporalScope } from "../src/runtime/runtime-clock.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunService } from "../src/runtime/run-service.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { AppError } from "../src/shared/errors.ts";
import type { ModelResponse } from "../src/runtime/contracts.ts";
import type { TaskSpec } from "../src/planning/contracts.ts";
import { approvingTestAssessor, singleStepTestPlanner, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

function resolve(args: Record<string, unknown>): ModelResponse {
  return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "resolve", name: "resolve_conversation_turn", arguments: args }] };
}

function intent(goal: string, mode = "execute", kind = "none") {
  return {
    mode, relation: "new_goal", inputs: [], effectiveGoal: goal,
    evidenceStrategy: "none", userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
    taskIntent: kind === "html" ? { fileRequests: [{ targetId: "summary", purpose: goal, requestQuote: goal, kind: "html", format: "html" }] } : { fileRequests: [], operation: "analysis" },
  };
}

for (const goal of [
  "分析提供的数据，分析结果进入最终生成的 html 格式报告。",
  "分析提供的数据，把分析结果生成一份 HTML 报告。",
  "Analyze the uploaded data and create an HTML report with this analysis.",
  "分析文本中“上一轮的分析结果”这个短语的含义，生成 HTML 报告。",
]) for (const hasPriorResult of [false, true]) {
  test(`a resolved new goal keeps its execution contract without history reconstruction (history=${hasPriorResult}): ${goal}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "agentloop-new-goal-"));
    const database = new AppDatabase(":memory:");
    const seedGoal = "Summarize the supplied reference data.";
    let resolverAttempts = 0;
    let plannerCalls = 0;
    try {
      const skills = new SkillService(database);
      const skill = await skills.create("owner", {
        name: "analysis-workflow", description: "Analyze supplied data and produce an HTML report.",
        instructions: [
          "---", "name: analysis-workflow", "description: Analyze supplied data and produce an HTML report.",
          "agentloop:", "  roles:", "    - primary_builder", "  artifactKinds:", "    - html",
          "  sourceKinds:", "    - database", "  producesEvidenceKinds:", "    - source_summary",
          "---", "Analyze supplied data and produce the requested report.",
        ].join("\n"),
      });
      const service = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
        database, skills, workspaceRoot: root,
        modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
          if (request.runId.startsWith("conversation-turn:")) {
            resolverAttempts += 1;
            const context = JSON.parse(request.runtimeContext!.content.split("\n")[1]);
            assert.equal(context.inputCandidates.filter((item: any) => item.kind === "run_reply" || item.kind === "step_result").length > 0, hasPriorResult);
            const contract = request.tools[0]!.inputSchema as any;
            assert.equal(contract.required.includes("inputMode"), false);
            assert.equal(JSON.stringify(contract.properties.inputs).includes("result_candidate_"), hasPriorResult);
            assert.equal(contract.properties.resultCandidateId, undefined);
            return resolve({ ...intent(goal, "execute", "html"), evidenceStrategy: "source_grounded" });
          }
          return { content: "Historical reference data summary.", finishReason: "stop", toolCalls: [] };
        } }),
        compiledPlan: () => ({ plan: async task => {
          if (task.canonicalState.intent.userInput === seedGoal) return singleStepTestPlanner().plan(task);
          plannerCalls += 1;
          const resolution = task.canonicalState.intent.turnResolution!;
          assert.equal(resolution.mode, "execute");
          assert.equal(resolution.relation, "new_goal");
          assert.equal(resolution.inputs.filter(i => i.kind === "prior_artifact" || i.kind === "workspace_file").length, 0);
          assert.equal(resolution.targetRunId, undefined);
          assert.equal(resolution.inputs.flatMap(i => i.kind === "result" ? [i.result] : [])?.[0], undefined);
          assert.equal(resolution.evidenceDemand, "source_grounded");
          assert.equal(resolution.taskIntent.deliverables[0].kind, "html");
          assert.ok(task.availableSkills.some(candidate => candidate.id === skill.id));
          assert.ok(task.availableToolNames.includes("load_skill"));
          throw new AppError("PLANNING_ERROR", "new-goal boundary verified", 422);
        } }),
        assessorFactory: () => approvingTestAssessor(),
      });
      const seed = hasPriorResult ? await service.execute("owner", seedGoal) : undefined;
      let runId: string | undefined;
      await assert.rejects(() => service.executeConversation("owner", goal,
        seed === undefined ? {} : { conversationId: seed.conversationId }), (error: unknown) => {
        assert.ok(error instanceof AppError);
        assert.match(error.message, /new-goal boundary verified/);
        runId = String(error.details?.runId);
        return true;
      });
      assert.equal(resolverAttempts, 1);
      assert.equal(plannerCalls, 1);
      assert.ok(runId);
      const events = await service.events("owner", runId);
      assert.equal(events.some(event => event.type.startsWith("conversation.turn.reconstruction_")), false);
      assert.equal(events.some(event => event.type === "conversation.turn.resolution_rejected"), false);
      assert.equal(events.find(event => event.type === "conversation.turn.resolved")?.data.mode, "execute");
    } finally {
      database.close();
      await rm(root, { recursive: true, force: true });
    }
  });
}

for (const format of ["chart", "dashboard", "pdf"]) test(`unsatisfiable image format is repaired before canonical target admission (${format})`, async () => {
  const database = new AppDatabase(":memory:");
  let attempts = 0;
  let planned = false;
  const goal = "绘制折线图，缺失值留空。";
  try {
    const service = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async (request) => {
        attempts += 1;
        if (attempts > 1) {
          const correction = request.runtimeContext!.promptSections!.sections.find(item => item.key === "resolver.correction")!;
          assert.match(correction.content, /cannot be satisfied by a physical image artifact/);
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "format", name: "submit_conversation_turn_correction",
            arguments: { edits: [{ pointer: "/taskIntent/fileRequests/0/format", value: null }] } }] };
        }
        const args = intent(goal);
        return resolve({ ...args, taskIntent: { ...args.taskIntent, fileRequests: [{ targetId: "trend", purpose: goal, requestQuote: goal, kind: "image", format }] } });
      } }),
      compiledPlan: () => ({ plan: async (task) => {
        planned = true;
        assert.equal(attempts, 2);
        assert.equal(task.canonicalState.targets.trend.kind, "image");
        assert.equal(task.canonicalState.targets.trend.format, undefined);
        assert.equal(task.canonicalState.targets.trend.purpose, goal);
        throw new AppError("PLANNING_ERROR", "format contract verified before execution", 422);
      } }),
    });
    await assert.rejects(service.executeConversation("owner", goal), /format contract verified before execution/);
    assert.equal(planned, true);
  } finally { database.close(); }
});

test("one calendar-month scope survives resolver admission, planning, execution and persistence", async () => {
  const root = await mkdtemp(join(tmpdir(), "agentloop-month-scope-"));
  const database = new AppDatabase(":memory:");
  const goal = "统计2026年各月销售额，缺失月份留空。";
  let planned = false;
  let executed = false;
  const bounds = { startInclusive: "2025-12-31T16:00:00.000Z", endExclusive: "2026-12-31T16:00:00.000Z" };
  try {
    const service = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database), workspaceRoot: root,
      clock: () => Date.parse(bounds.endExclusive), timeZone: "Asia/Shanghai",
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (request.runId.startsWith("conversation-turn:")) return resolve({ ...intent(goal),
          timeRequirements: [{ kind: 'interval', expression: "2026年", period: "2026" }] });
        executed = true;
        assert.match(request.systemPrompt, /resolved_temporal_scope/);
        assert.ok(request.systemPrompt.includes(bounds.startInclusive));
        assert.ok(request.systemPrompt.includes(bounds.endExclusive));
        return { content: "统计范围覆盖所选自然年的十二个自然月。", finishReason: "stop", toolCalls: [] };
      } }),
      compiledPlan: () => ({ plan: async task => {
        planned = true;
        assert.deepEqual(task.canonicalState.intent.turnResolution?.temporalScope, compileResolverTemporalScope({ expression: "2026年", period: "2026" }, createRuntimeClock(Date.parse(bounds.endExclusive), "Asia/Shanghai")));
        return singleStepTestPlanner().plan(task);
      } }), assessorFactory: () => approvingTestAssessor(),
    });
    const run = await service.executeConversation("owner", goal);
    assert.equal(run.status, "completed");
    assert.equal(planned && executed, true);
    const resolved = (await service.events("owner", run.id)).find(event => event.type === "conversation.turn.resolved");
    assert.deepEqual(resolved?.data.temporalScope, compileResolverTemporalScope({ expression: "2026年", period: "2026" }, createRuntimeClock(Date.parse(bounds.endExclusive), "Asia/Shanghai")));
  } finally { database.close(); await rm(root, { recursive: true, force: true }); }
});

for (const kind of ["none", "html"]) test(`history selection carries the latest output and exact prior Result to a new Plan (${kind})`, async () => {
  const root = await mkdtemp(join(tmpdir(), "agentloop-history-reconstruction-"));
  const database = new AppDatabase(":memory:");
  const priorInput = "整理我2026年10月收到的邮件，邮件内容已提供。保留邮件编号。";
  const latest = kind === "html" ? "根据邮件内容生成一份 html 格式的信息汇总" : priorInput;
  const priorContent = "已提供邮件列表。" + "这是历史邮件的正文内容。".repeat(180) + "最后一封邮件编号 INV-38。";
  let phase: "failed" | "seed" | "followup" = "failed";
  let now = Date.parse("2026-11-04T10:44:45Z");
  let attempts = 0;
  let resultId: string | undefined;
  let captured: TaskSpec | undefined;
  try {
    const service = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database), workspaceRoot: root,
      clock: () => now, timeZone: "Asia/Shanghai",
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async (request) => {
        if (phase === "failed") throw new AppError("MODEL_ERROR", "fixture provider outage before planning", 502);
        if (request.runId.startsWith("conversation-turn:")) {
          if (phase === "seed") return resolve({ ...intent(priorInput), userConstraints: [{ op: "add", id: "u2" }],
            timeRequirements: [{ kind: 'interval', expression: "2026年10月", period: "2026-10" }] });
          attempts++;
          const context = JSON.parse(request.runtimeContext!.content.split("\n")[1]);
          if (attempts === 1) {
            assert.equal(context.historyReconstruction, undefined);
            const schema = request.tools[0]!.inputSchema as any;
            assert.equal(schema.required.includes("inputMode"), false);
            assert.match(JSON.stringify(schema.properties.inputs), /result_candidate_/);
            if (kind === "none") {
              const result = context.inputCandidates.filter((item: any) => item.kind === "run_reply" || item.kind === "step_result")[0];
              return resolve({ ...intent(latest), relation: "new_goal", inputs: [{ id: result.id }], userConstraints: [{ op: "add", id: "u2" }] });
            }
            return resolve({ ...intent(latest, "execute", kind), relation: "refine_prior", inputs: [{ id: "not-issued" }], targetGoalCandidateId: context.inputCandidates.find((i: any) => i.kind === "run_reply").goal,
            });
          }
          assert.equal(kind, "html");
          assert.equal(request.tools[0].name, "submit_conversation_turn_correction");
          assert.equal(context.historyReconstruction, undefined);
          assert.equal(context.availableTools, undefined);
          assert.equal(context.availableSkills, undefined);
          assert.equal(context.runtimeCapabilityInventories, undefined);
          assert.equal(request.messages.some(message => message.role === "tool"), false);
          assert.ok(context.priorGoalCandidates.some((goal: { failedBoundary?: unknown }) => goal.failedBoundary));
          const result = context.inputCandidates.filter((item: any) => item.kind === "run_reply" || item.kind === "step_result")[0];
          assert.equal(result.summaryTruncated, true);
          const edits = (request.tools[0].inputSchema as any).properties.edits;
          assert.equal((request.tools[0].inputSchema as any).properties.replacement, undefined);
          assert.match(JSON.stringify(edits), /result_candidate_/);
          assert.doesNotMatch(JSON.stringify(edits), /taskIntent|effectiveGoal/);
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "correct", name: request.tools[0].name,
            arguments: { edits: [{ pointer: "/inputs", value: [{ id: result.id }] }] } }] };
        }
        if (phase === "seed") return { content: priorContent, finishReason: "stop", toolCalls: [] };
        const read = request.messages.findLast((message) => message.role === "tool" && message.name === "read_result");
        if (read === undefined) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "read-history", name: "read_result", arguments: { resultId } }] };
        assert.match(read.content, /INV-38/, "execution reads exact data beyond the history summary");
        return { content: "邮件汇总已包含最后一封邮件 INV-38。", finishReason: "stop", toolCalls: [] };
      } }),
      compiledPlan: () => ({ plan: async (task) => {
        if (phase === "followup") {
          captured = task;
          resultId = task.canonicalState.intent.turnResolution?.inputs.flatMap(i => i.kind === "result" ? [i.result] : [])?.[0]?.resultId;
          assert.ok(resultId);
          if (kind === "html") throw new AppError("PLANNING_ERROR", "HTML task corrected and handed to Planner", 422);
        }
        return singleStepTestPlanner().plan(task);
      } }),
      assessorFactory: () => approvingTestAssessor(),
    });
    await service.ensureConversation("owner", "history", priorInput);
    await assert.rejects(() => service.executeConversation("owner", priorInput, { conversationId: "history" }), /fixture provider outage/);
    phase = "seed"; now++;
    const seed = await service.executeConversation("owner", priorInput, { conversationId: "history" });
    assert.equal(seed.status, "completed", seed.output);
    const oldPlan = await service.plan("owner", seed.id);
    const oldResolution = (await service.events("owner", seed.id)).find((event) => event.type === "conversation.turn.resolved")!.data;
    phase = "followup"; now += 86_400_000;
    let followupId: string;
    if (kind === "html") {
      followupId = "";
      await assert.rejects(() => service.executeConversation("owner", latest, { conversationId: "history" }), (error: unknown) => {
        assert.ok(error instanceof AppError);
        assert.match(error.message, /HTML task corrected and handed to Planner/);
        followupId = String(error.details?.runId);
        return true;
      });
    } else {
      const followup = await service.executeConversation("owner", latest, { conversationId: "history" }).catch(async error => {
        throw new Error(JSON.stringify((await service.events("owner", String(error.details?.runId))).filter(e => /rejected|failed/.test(e.type)).map(e => ({ type: e.type, data: e.data }))), { cause: error });
      });
      followupId = followup.id;
      assert.equal(followup.status, "completed", followup.output);
      assert.match(followup.output!, /INV-38/);
      const newPlan = await service.plan("owner", followup.id);
      assert.notEqual(newPlan.plan.id, oldPlan.plan.id);
      assert.equal(newPlan.plan.goal, latest);
      assert.equal(newPlan.plan.resultBindings?.[0]?.result.resultId, resultId);
    }
    assert.equal(attempts, kind === "html" ? 2 : 1);
    const resolution = captured?.canonicalState.intent.turnResolution;
    assert.equal(resolution?.effectiveGoal, latest);
    assert.equal(resolution?.relation, kind === "html" ? "refine_prior" : "new_goal");
    assert.equal(resolution?.targetRunId, kind === "html" ? seed.id : undefined);
    assert.equal(resolution?.taskIntent.deliverables[0]?.kind, kind);
    assert.deepEqual(resolution?.temporalScope, oldResolution.temporalScope, "format changes keep the historical interval across midnight");
    assert.deepEqual(resolution?.userConstraints, ["保留邮件编号"]);
    assert.deepEqual(await service.plan("owner", seed.id), oldPlan, "correction never edits the historical Plan");
    const events = await service.events("owner", followupId);
    assert.equal(events.some(event => event.type.startsWith("conversation.turn.reconstruction_")), false);
    assert.equal(events.some(event => event.type === "model.request.started" && event.data.purpose === "conversation_history_reconstruction"), false);
    assert.equal(events.filter(event => event.type === "conversation.turn.resolution_rejected").length, kind === "html" ? 1 : 0);
  } finally { database.close(); await rm(root, { recursive: true, force: true }); }
});

for (const outcome of ["model_clarifies", "binding_unresolved", "invalid_shape"]) test(`unresolved history preserves boundaries (${outcome})`, async () => {
  const root = await mkdtemp(join(tmpdir(), "agentloop-history-unresolved-"));
  const database = new AppDatabase(":memory:");
  let attempts = 0;
  let plannerCalls = 0;
  try {
    const service = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database), workspaceRoot: root,
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async (request) => {
        if (request.runId.startsWith("conversation-turn:")) {
          attempts++;
          if (attempts > 1 && outcome === "model_clarifies") return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "missing-source", name: "clarify_goal", arguments: {
            subject: "分析结果", question: "你希望使用哪一份分析结果？", rationale: "会话中没有可识别的历史结果。",
          } }] };
          if (outcome === "invalid_shape") return resolve({ ...intent("生成 HTML 汇总"),
            relation: "refine_prior", targetGoalCandidateId: "invented-candidate", memoryAction: "invalid" });
          return resolve({ ...intent("生成 HTML 汇总"), relation: "refine_prior", targetGoalCandidateId: "invented-candidate" });
        }
        assert.deepEqual(request.tools, []);
        return { content: "你希望使用哪一份分析结果？请提供名称或内容。", finishReason: "stop", toolCalls: [] };
      } }),
      compiledPlan: () => ({ plan: async (task) => {
        plannerCalls++;
        assert.equal(task.canonicalState.intent.turnResolution?.mode, "clarify");
        assert.equal(task.canonicalState.intent.turnResolution?.targetRunId, undefined);
        assert.deepEqual(task.availableToolNames, []);
        return singleStepTestPlanner().plan(task);
      } }), assessorFactory: () => approvingTestAssessor(),
    });
    const execute = () => service.executeConversation("owner", "把上一轮的分析结果生成 HTML 汇总");
    const paused = await execute().catch(async error => service.get("owner", String(error.details?.runId)));
    const needsUser = outcome === "model_clarifies";
    assert.equal(paused.status, needsUser ? "running" : "failed");
    assert.equal((await service.currentHumanLoop("owner", paused.id))?.origin, needsUser ? "planner" : undefined);
    assert.equal(plannerCalls, 0);
    assert.equal(paused.input, "把上一轮的分析结果生成 HTML 汇总");
    const events = await service.events("owner", paused.id);
    assert.equal(events.some(event => event.type === "run.completed"), false);
    assert.ok(events.some(event => event.type === "run.failed" || event.type === "run.waiting_user"));
    if (outcome === "binding_unresolved") {
      assert.equal((events.find(event => event.type === "run.failed")?.data.details as any)?.reason, "history_source_binding_unresolved");
      assert.ok(!events.some(event => event.type === "run.waiting_user"));
    }
    if (outcome === "invalid_shape") assert.match(String(events.filter(event => event.type === "conversation.turn.resolution_rejected")[0]?.data.feedback), /memoryAction must be/);
    assert.equal(attempts, 2);
  } finally { database.close(); await rm(root, { recursive: true, force: true }); }
});

for (const change of ["reuse", "period", "period-implicit", "subject", "definition", "refresh"] as const)
for (const promptLayout of ["legacy", "stable-prefix-v1", "history-prefix-v1"] as const)
for (const repeatScope of (change === "reuse" ? [false, true, "unselected"] as const : [false] as const)) test(`query → failed export → redo preserves only unchanged scope (${change}, ${promptLayout}, repeatScope=${repeatScope})`, async t => {
  const root = await mkdtemp(join(tmpdir(), "agentloop-result-lineage-"));
  const database = new AppDatabase(":memory:");
  t.after(async () => { database.close(); await rm(root, { recursive: true, force: true }); });
  const query = "统计2026年10月的已提供记录。";
  const exportInput = "帮我生成 Excel";
  const latest = { reuse: "重做，帮我生成 Excel", period: "改成2026年9月，重新统计", "period-implicit": "昨天呢？", subject: "改为另一个主体，重新统计", definition: "改用净额口径，重新统计", refresh: "刷新来源，重新统计2026年10月" }[change];
  let phase = "query", attempts = 0, now = Date.parse("2026-11-04T10:00:00Z");
  let seedScope: unknown, seedResult: unknown, captured: TaskSpec | undefined;
  const service = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database), workspaceRoot: root, promptLayout,
    clock: () => now, timeZone: "Asia/Shanghai",
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      if (!request.runId.startsWith("conversation-turn:")) return { content: "Total: 37.", finishReason: "stop", toolCalls: [] };
      if (phase === "query") return resolve({ ...intent(query), timeRequirements: [{ kind: 'interval', expression: "2026年10月", period: "2026-10" }] });
      const context = JSON.parse(request.runtimeContext!.content.split("\n")[1]);
      const goals = context.priorGoalCandidates;
      if (phase === "export") return resolve({ ...intent(exportInput), taskIntent: { fileRequests: [{ purpose: exportInput, requestQuote: exportInput, kind: "spreadsheet", format: "xlsx" }] }, relation: "refine_prior", inputs: [{ id: context.inputCandidates.filter((item: any) => item.kind === "run_reply" || item.kind === "step_result")[0].id }] });
      if (phase === "retry-change") {
        const failed = goals.find((goal: any) => goal.input === latest);
        return resolve({ ...intent("重做本轮任务"), relation: "continue_prior", targetGoalCandidateId: failed.candidateId });
      }
      attempts++;
      const failed = goals.find((goal: any) => goal.input === exportInput);
      assert.ok(failed);
      const selectedResult = change === "reuse" && repeatScope !== "unselected"
        ? { inputs: [{ id: context.inputCandidates.filter((item: any) => item.kind === "run_reply" || item.kind === "step_result")[0].id }] }
        : {};
      const unchangedScope = change === "reuse" && repeatScope === true
        // The same bounds may be expressed differently when reusing the formal Result.
        ? { timeRequirements: [{ kind: 'interval', expression: "2026 年第四季度的首月", period: "2026-10" }] }
        : {};
      const changedScope = change === "reuse" ? {} : change === "period-implicit" ? { timeRequirements: [{ kind: 'interval', expression: "前一自然日", window: { kind: "calendar", unit: "day", count: 1, offset: -1, end: "period_end" } }] } : {
        inputs: [],
        scopeChanges: [change === "period" ? { dimension: "temporal" } : { dimension: change, sourceQuote: latest }],
        ...(change === "period" || change === "refresh" ? { timeRequirements: [{ kind: 'interval', expression: change === "period" ? "2026年9月" : "2026年10月", period: change === "period" ? "2026-09" : "2026-10" }] } : {}),
      };
      return resolve({ ...intent(latest), ...(change === "reuse" ? { taskIntent: { fileRequests: [{ purpose: latest, requestQuote: latest, kind: "spreadsheet", format: "xlsx" }] } } : {}), relation: "refine_prior", targetGoalCandidateId: failed.candidateId,
        ...selectedResult, ...unchangedScope, ...changedScope });
    } }),
    compiledPlan: () => ({ plan: async task => {
      if (phase === "query") { seedScope = task.canonicalState.intent.turnResolution?.temporalScope; return singleStepTestPlanner().plan(task); }
      if (phase === "export") { seedResult = task.canonicalState.intent.turnResolution?.inputs.flatMap(i => i.kind === "result" ? [i.result] : [])?.[0]; throw new AppError("PLANNING_ERROR", "fixture export failed", 422); }
      captured = task;
      throw new AppError("PLANNING_ERROR", "redo reached planning", 422);
    } }), assessorFactory: () => approvingTestAssessor(),
  });
  const seed = await service.executeConversation("owner", query);
  assert.equal(seed.status, "completed");
  phase = "export"; now += 86400000;
  await assert.rejects(service.executeConversation("owner", exportInput, { conversationId: seed.conversationId }), /fixture export failed/);
  phase = "redo"; now += 86400000;
  await assert.rejects(service.executeConversation("owner", latest, { conversationId: seed.conversationId }), /redo reached planning/);
  assert.equal(attempts, 1);
  const resolution = captured!.canonicalState.intent.turnResolution!;
  if (change === "reuse" && repeatScope !== "unselected") {
    assert.deepEqual(resolution.inputs.flatMap(i => i.kind === "result" ? [i.result] : [])?.[0], seedResult);
    assert.deepEqual(resolution.temporalScope, seedScope);
    assert.ok(resolution.temporalScopeInheritance?.sourceRunId === seed.id);
  } else if (change === "reuse") {
    assert.equal(resolution.inputs.flatMap(i => i.kind === "result" ? [i.result] : [])?.[0], undefined, "a unique historical candidate is not bound without model selection");
    assert.equal(resolution.inputs.filter(i => i.kind === "prior_artifact" || i.kind === "workspace_file").length, 0);
    assert.deepEqual(resolution.temporalScope, seedScope, "goal lineage may preserve its period without binding its Result");
  } else {
    assert.equal(resolution.inputs.flatMap(i => i.kind === "result" ? [i.result] : [])?.[0], undefined);
    if (change === "refresh") {
      assert.deepEqual(resolution.temporalScope, seedScope);
      assert.equal(resolution.temporalScopeInheritance, undefined);
    } else assert.notDeepEqual(resolution.temporalScope, seedScope);
    assert.equal(resolution.effectiveGoal, latest);
    if (change === "period-implicit") {
      assert.equal(resolution.inputs.filter(i => i.kind === "prior_artifact" || i.kind === "workspace_file").length, 0);
      assert.equal(resolution.temporalScopeInheritance, undefined);
      assert.deepEqual(resolution.scopeChanges, [{ dimension: "temporal" }]);
      assert.equal(resolution.temporalScope?.startInclusive, "2026-11-04T16:00:00.000Z");
    }
    phase = "retry-change";
    await assert.rejects(service.executeConversation("owner", "重做本轮任务", { conversationId: seed.conversationId }), /redo reached planning/);
    assert.equal(captured!.canonicalState.intent.turnResolution!.inputs.flatMap(i => i.kind === "result" ? [i.result] : [])?.[0], undefined, "retry of a refresh/change cannot walk back into the superseded input Result");
    assert.deepEqual(captured!.canonicalState.intent.turnResolution!.temporalScope, resolution.temporalScope);
  }
});

// A filename-constrained data file must retain its physical encoding before admission.
test('JSON target correction preserves encoding instead of changing the requested file', async () => {
  const { parseConversationTaskIntent } = await import('../src/runtime/conversation-task-intent.ts');
  const { artifactMatchesExpectedTarget } = await import('../src/runtime/tool-progress-policy.ts');
  const value = { schema: 'agentloop.conversationTaskIntent/v1', operation: 'create_artifact', requiresExecution: true,
    deliverables: [{ targetId: 'result', purpose: 'Requested structured data file', expectedArtifactCount: 1,
      action: 'create', kind: 'document', format: 'json', surface: 'workspace_artifact' }] };
  let diagnostic = '';
  assert.equal(parseConversationTaskIntent(value, message => { diagnostic = message; }), undefined);
  assert.match(diagnostic, /physical document artifact/);
  const corrected = parseConversationTaskIntent({ ...value, deliverables: [{ ...value.deliverables[0], kind: 'code' }] })!;
  assert.equal(corrected.deliverables[0]!.format, 'json');
  assert.equal(artifactMatchesExpectedTarget({ path: 'result.json' }, corrected.deliverables[0]!.kind, corrected.deliverables[0]!.format), true);
  assert.equal(artifactMatchesExpectedTarget({ path: 'result.txt' }, corrected.deliverables[0]!.kind, corrected.deliverables[0]!.format), false);
});

for (const relation of ["refine_prior", "new_goal"] as const) {
  test("a wider query inherits a directly requested period only for a selected goal: " + relation, async t => {
    const root = await mkdtemp(join(tmpdir(), "agentloop-wider-scope-"));
    const database = new AppDatabase(":memory:");
    t.after(async () => { await database.close(); await rm(root, { recursive: true, force: true }); });
    const seed = "统计 2026 年 10 月甲站点的记录";
    const latest = "再把所有站点的记录导出到一个工作簿";
    let attempts = 0, captured: TaskSpec | undefined;
    const service = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database), workspaceRoot: root,
      timeZone: "Asia/Shanghai", modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (!request.runId.startsWith("conversation-turn:")) return { content: "甲站点 12 条", finishReason: "stop", toolCalls: [] };
        if (++attempts === 1) return resolve({ ...intent(seed), timeRequirements: [{ kind: "interval", expression: "2026-10", period: "2026-10" }] });
        const fields = (request.tools[0].inputSchema as any).properties;
        assert.equal(fields.targetGoalCandidateId, undefined);
        const context = JSON.parse(request.runtimeContext!.content.split("\n")[1]);
        assert.ok(context.contextOrganization.current.input.includes("priorGoalCandidates"));
        assert.equal(context.priorGoalCandidates[0].input, seed);
        assert.equal(context.conversationWorkingSet.priorGoalCandidates, undefined);
        assert.ok(fields.relation.oneOf.some((branch: any) => branch.enum.includes(relation)));
        assert.ok(fields.timeRequirements.items.properties.window);
        return resolve({ mode: "execute", relation, effectiveGoal: latest, inputs: [],
          evidenceStrategy: "source_grounded", requiredCapabilityReferences: [],
          scopeChanges: [{ dimension: "subject", sourceQuote: "所有站点" }],
          taskIntent: { fileRequests: [{ purpose: latest, requestQuote: latest, kind: "spreadsheet", format: "xlsx", expectedArtifactCount: 1 }] } });
      } }), compiledPlan: () => ({ plan: async task => {
        if (task.canonicalState.intent.userInput === seed) return singleStepTestPlanner().plan(task);
        captured = task;
        throw new AppError("PLANNING_ERROR", "captured before admission", 422);
      } }), assessorFactory: () => approvingTestAssessor() });
    const prior = await service.executeConversation("owner", seed);
    assert.equal(prior.status, "completed");
    await assert.rejects(service.executeConversation("owner", latest, { conversationId: prior.conversationId }), /captured before admission/);
    const turn = captured!.canonicalState.intent.turnResolution!;
    assert.equal(attempts, 2);
    assert.equal(turn.targetRunId, relation === "refine_prior" ? prior.id : undefined);
    assert.equal(turn.temporalScope?.expression, relation === "refine_prior" ? "2026-10" : undefined);
    assert.equal(turn.temporalScopeInheritance, undefined);
    assert.equal(turn.inputs.flatMap(i => i.kind === "result" ? [i.result] : [])?.[0], undefined);
    assert.equal(turn.taskIntent.operation, "create_artifact");
    assert.equal(turn.taskIntent.deliverables[0].expectedArtifactCount, 1);
  });
}
