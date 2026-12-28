import { conversationDecisionResponse } from "./runtime-test-helpers.ts";
import { currentUserClauses } from "../src/runtime/resolver-constraints.ts";
import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import assert from "node:assert/strict";
import { conversationDecisionToolName } from "./runtime-test-helpers.ts";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { RunService } from "../src/runtime/run-service.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { createRuntimeClock } from "../src/runtime/runtime-clock.ts";
import { parseResolverTimeRequirements, prepareResolverTimeRequirements, RESOLVER_TIME_REQUIREMENTS_SCHEMA } from "../src/runtime/resolver-time-requirements.ts";
import { applyResolverFieldEdits, resolverCheckpointFromEvents, resolverCorrectionTool } from "../src/runtime/resolver-repair.ts";
import { approvingTestAssessor, singleStepTestPlanner, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

const input = "分析一下附件的绩效评价情况。要注意分组打分差异";
const clock = createRuntimeClock(Date.parse("2026-12-18T11:54:38Z"), "Asia/Shanghai");
const calendar = (unit: "day" | "month", offset: number) => offset === 0
  ? { kind: "calendar", unit, relation: "current", through: "period_end" }
  : { kind: "calendar", unit, relation: "past" };
const quote = (expression: string, kind = "interval") => ({ kind, expression, ...(kind !== "interval" ? {} :
  expression === "昨天" ? { window: calendar("day", -1) } : expression === "今天" ? { window: calendar("day", 0) }
    : expression === "上月" ? { window: calendar("month", -1) } : { period: "2026-10" }) });
const candidate = (extra = {}) => ({
  mode: "execute", relation: "new_goal", inputs: [], effectiveGoal: input,
  taskIntent: { fileRequests: [], operation: "analysis" },
  evidenceStrategy: "none", userConstraints: [{ op: "add", id: "u2" }],
  memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [], ...extra,
});
const response = (arguments_: unknown, name = "resolve_conversation_turn") => ({
  content: "", finishReason: "tool_calls" as const, toolCalls: [{ id: "resolver", name, arguments: arguments_ }],
});

test("time schema exposes complete interval choices", () => {
  const validate = z.fromJSONSchema(RESOLVER_TIME_REQUIREMENTS_SCHEMA as any);
  assert.equal(validate.safeParse([]).success, true);
  assert.equal(validate.safeParse([quote("昨天")]).success, true);
  for (const value of [null, {}, [{ kind: "none" }], [{ ...quote("昨天"), startInclusive: "2026-01-01" }]]) {
    assert.equal(validate.safeParse(value).success, false);
  }
});

test("5ffac75d: no date preference cannot enter execution as an unresolved requirement", () => {
  const mistake = { kind: "pending", expression: "出行日期未指定，路线规划不按具体日期过滤" };
  const original = candidate({ effectiveGoal: "我想从上海去甘肃兰州自驾，你帮我规划路线", timeRequirements: [mistake] });
  const parsed = parseResolverTimeRequirements(original.timeRequirements, clock);
  assert.deepEqual(parsed.requirements, []);
  assert.equal(parsed.diagnostics[0]?.pointer, "/timeRequirements/0");
  assert.ok(!z.fromJSONSchema(RESOLVER_TIME_REQUIREMENTS_SCHEMA as any).safeParse([mistake]).success);
  const repaired = applyResolverFieldEdits({ revision: 1, basis: "user", candidate: original, diagnostics: parsed.diagnostics },
    { edits: [{ pointer: "/timeRequirements/0", remove: true }] });
  assert.deepEqual(repaired, { ...original, timeRequirements: [] });
  assert.equal(parseResolverTimeRequirements([{ kind: "business_calendar", expression: "本财年" }], clock).diagnostics.length, 1);
  assert.equal(parseResolverTimeRequirements([mistake], clock, undefined, true).diagnostics.length, 1);
});

test("independent malformed time decisions are diagnosed together", () => {
  const result = parseResolverTimeRequirements([quote("2026年7月至11月", "invalid"), { kind: "recurring", expression: "" }], clock);
  assert.deepEqual(result.requirements, []);
  assert.deepEqual(result.diagnostics.map(item => item.pointer), ["/timeRequirements/0", "/timeRequirements/1"]);
  assert.ok(result.diagnostics.every(item => item.removable));
  const draft = { revision: 1, basis: "authority", candidate: candidate({ timeRequirements: [quote("2026年7月至11月", "invalid"), {}] }), diagnostics: result.diagnostics };
  const correction = { edits: result.diagnostics.map(item => ({ pointer: item.pointer, remove: true })) };
  assert.equal(z.fromJSONSchema(resolverCorrectionTool(draft).inputSchema as any).safeParse(correction).success, true);
  const reopened = resolverCheckpointFromEvents([{ type: "conversation.turn.resolution_rejected",
    data: { privateResolverDraft: draft.candidate, candidateRevision: draft.revision, resolverBasis: draft.basis, fieldDiagnostics: draft.diagnostics } }], draft.basis)!;
  assert.deepEqual(applyResolverFieldEdits(reopened, correction), candidate({ timeRequirements: [] }));
  assert.throws(() => applyResolverFieldEdits(reopened, { ...correction, expectedRevision: 0 }), /only edits/);
});

test("removing a malformed time decision preserves confirmed sibling requirements", () => {
  const original = candidate({ timeRequirements: [quote("昨天"), quote("2026年7月至11月", "invalid")] });
  const parsed = parseResolverTimeRequirements(original.timeRequirements, clock);
  const draft = { revision: 1, basis: "authority", candidate: original, diagnostics: parsed.diagnostics };
  const next = applyResolverFieldEdits(draft, { edits: [{ pointer: "/timeRequirements/1", remove: true }] });
  assert.deepEqual(next, candidate({ timeRequirements: [quote("昨天")] }));
  assert.throws(() => applyResolverFieldEdits(draft, { edits: [{ pointer: "/timeRequirements/0", remove: true }] }), /undeclared/);
});

test("Runtime derives only known intervals, preserves recurrence and keeps local requirements out of global filtering", () => {
  const parsed = parseResolverTimeRequirements([quote("2026年10月"), quote("每周一", "recurring"), { kind: "interval", expression: "订单日期为9月", period: "2026-09", role: "订单日期" }], clock);
  assert.deepEqual(parsed.diagnostics, []);
  const prepared = prepareResolverTimeRequirements(parsed.requirements);
  assert.equal(prepared.temporalScope?.startInclusive, "2026-09-30T16:00:00.000Z");
  assert.equal(prepared.temporalScope?.endExclusive, "2026-10-31T16:00:00.000Z");
  assert.deepEqual(prepared.recurringTime, { kind: "recurring", expression: "每周一" });
  assert.deepEqual(prepared.temporalRoles.map(item => item.expression), ["订单日期为9月"]);
  assert.deepEqual(prepared.pendingTemporalRequirements, []);
  const fiscal = parseResolverTimeRequirements([quote("本财年", "business_calendar")], clock, undefined, true);
  assert.deepEqual(prepareResolverTimeRequirements(fiscal.requirements).pendingTemporalRequirements, [{ expression: "本财年" }]);
});

for (const layout of ["stable-prefix-v1", "history-prefix-v1"] as const) for (const invalid of [false, true]) {
  test(`RunService retains valid intent with ${invalid ? "one atomic correction" : "one first decision"} (${layout})`, async t => {
    const workspace = await mkdtemp(join(tmpdir(), "quoted-time-resolver-"));
    const database = new AppDatabase(":memory:");
    t.after(async () => { await database.close(); await rm(workspace, { recursive: true, force: true }); });
    let calls = 0, plans = 0;
    const original = candidate({ effectiveGoal: '分析附件《2026年7月至11月绩效清单.xlsx》，比较分组打分差异',
      timeRequirements: invalid ? [quote("2026年7月至11月", "invalid"), {}] : [] });
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database), workspaceRoot: workspace, promptLayout: layout,
      timeZone: "Asia/Shanghai", clock: () => Date.parse(clock.anchorDateTimeIso), assessorFactory: approvingTestAssessor,
      compiledPlan: () => ({ plan: async task => {
        plans++;
        assert.equal(task.canonicalState.intent.turnResolution?.temporalScope, undefined);
        assert.equal(task.canonicalState.intent.turnResolution?.recurringTime, undefined);
        assert.deepEqual(task.canonicalState.intent.turnResolution?.userConstraints, ["要注意分组打分差异"]);
        return singleStepTestPlanner().plan(task);
      } }),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (!request.runId.startsWith("conversation-turn:")) return { content: "分析完成。", finishReason: "stop", toolCalls: [] };
        calls++;
        const schema = request.tools[0].inputSchema as any;
        if (calls === 1) {
          assert.match(schema.properties.timeRequirements.items.properties.expression.description, /selecting a dated file does not request filtering/i);
          const intent = schema.properties.taskIntent;
          assert.deepEqual(intent.required, ["fileRequests"]);
          assert.equal(intent.properties.schema, undefined);
          assert.equal(intent.properties.requiresExecution, undefined);
          for (const field of ["temporalScope", "recurringTime", "pendingTemporalRequirements"]) assert.equal(schema.properties[field], undefined);
          return conversationDecisionResponse(request, response(original, conversationDecisionToolName(request)));
        }
        assert.equal(request.tools[0].name, "submit_conversation_turn_correction");
        const draft = JSON.parse(request.runtimeContext!.promptSections!.sections.find(item => item.key === "resolver.correction")!.content);
        assert.deepEqual(draft.diagnostics.map((item: any) => item.pointer), ["/timeRequirements/0", "/timeRequirements/1"]);
        return response({ edits: draft.diagnostics.map((item: any) => ({ pointer: item.pointer, remove: true })) }, request.tools[0].name);
      } }),
    });
    const run = await runs.executeConversation("owner", input);
    assert.equal(run.status, "completed");
    assert.equal(calls, invalid ? 2 : 1);
    assert.equal(plans, 1);
    assert.equal(await runs.currentHumanLoop("owner", run.id), undefined);
  });
}

test("retired resolver fields are diagnosed together and can be withdrawn without replay", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "retired-time-resolver-"));
  const database = new AppDatabase(":memory:");
  t.after(async () => { await database.close(); await rm(workspace, { recursive: true, force: true }); });
  let calls = 0;
  const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database), workspaceRoot: workspace,
    compiledPlan: singleStepTestPlanner, assessorFactory: approvingTestAssessor,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      if (!request.runId.startsWith("conversation-turn:")) return { content: "完成", finishReason: "stop", toolCalls: [] };
      if (++calls === 1) return conversationDecisionResponse(request, response(candidate({ temporalScope: { expression: "2026年7月至11月" }, recurringTime: {} }), conversationDecisionToolName(request)));
      const draft = JSON.parse(request.runtimeContext!.promptSections!.sections.find(item => item.key === "resolver.correction")!.content);
      assert.deepEqual(draft.diagnostics.map((item: any) => item.pointer), ["/temporalScope", "/recurringTime"]);
      return response({ edits: draft.diagnostics.map((item: any) => ({ pointer: item.pointer, remove: true })) }, request.tools[0].name);
    } }),
  });
  assert.equal((await runs.executeConversation("owner", input)).status, "completed");
  assert.equal(calls, 2);
});

test("an unchanged field correction stops after the first ineffective edit", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "no-progress-time-resolver-"));
  const database = new AppDatabase(":memory:");
  t.after(async () => { await database.close(); await rm(workspace, { recursive: true, force: true }); });
  let calls = 0, plans = 0;
  const original = candidate({ timeRequirements: [quote("invented date", "invalid")] });
  const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database), workspaceRoot: workspace,
    compiledPlan: () => ({ plan: async task => { plans++; return singleStepTestPlanner().plan(task); } }), assessorFactory: approvingTestAssessor,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      calls++;
      if (calls === 1) return conversationDecisionResponse(request, response(original, conversationDecisionToolName(request)));
      const draft = JSON.parse(request.runtimeContext!.promptSections!.sections.find(item => item.key === "resolver.correction")!.content);
      return response({ edits: [{ pointer: "/timeRequirements/0", value: original.timeRequirements[0] }] }, request.tools[0].name);
    } }),
  });
  const paused = await runs.executeConversation("owner", input).catch(error => runs.get("owner", error.details.runId));
  assert.equal(paused.status, "failed");
  assert.equal(await runs.currentHumanLoop("owner", paused.id), undefined);
  assert.equal(calls, 2);
  assert.equal(plans, 0);
});

// Sanitized 62397ef8. Source dates and presentation do not imply filters or files.
for (const scenario of ["direct", "repair", "stalled"]) test("inline transformation with dates: " + scenario, async t => {
  const workspace = await mkdtemp(join(tmpdir(), "itinerary-source-dates-"));
  const database = new AppDatabase(":memory:");
  t.after(async () => { await database.close(); await rm(workspace, { recursive: true, force: true }); });
  const narrative = "2026年12月1日从甲城赴乙城，12月3日晚离开乙城，12月4日返回甲城";
  const conditions = "未提供的信息置空，不抄模板，不用工具，直接交付";
  const source = '模板为{"departDate":"示例","leaveDate":"示例","returnDate":"示例","amount":"999"}。将以下事实提取为JSON：'
    + narrative + "。" + conditions + "。";
  const expected = { departDate: "2026-12-01", leaveDate: "2026-12-03", returnDate: "2026-12-04", amount: "" };
  let assessed = 0, resolverCalls = 0;
  const runs = new RunService({ decisions: testDecisions, database, skills: new SkillService(database), workspaceRoot: workspace,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      if (request.runId.startsWith("conversation-turn:")) {
        resolverCalls++;
        if (scenario === "direct") {
          assert.ok(request.tools.some(t => t.name === "submit_first_decision"));
          return response({ output: JSON.stringify(expected) }, "submit_first_decision");
        }
        if (resolverCalls === 1) return conversationDecisionResponse(request, response(candidate({ mode: "reply", effectiveGoal: "按模板提取已给定事实",
          taskIntent: { fileRequests: [], operation: "transform_artifact", conversationOutputs: ["在对话中返回提取结果"] },
          userConstraints: [{ op: "add", id: currentUserClauses([source]).find(clause => clause.text === conditions)!.id }],
          timeRequirements: [{ kind: "interval", expression: narrative, role: "行程" }],
        }), conversationDecisionToolName(request)));
        const tool = request.tools[0];
        assert.equal(tool.name, "submit_conversation_turn_correction");
        const schema = z.fromJSONSchema(tool.inputSchema as any);
        const edits = [{ pointer: "/taskIntent/operation", remove: true }, { pointer: "/timeRequirements/0", remove: true }];
        assert.ok(schema.safeParse({ edits }).success);
        for (const pointer of ["/taskIntent/fileRequests", "/userConstraints", "/effectiveGoal"]) {
          assert.equal(schema.safeParse({ edits: [{ pointer, remove: true }] }).success, false);
        }
        return response({ edits: scenario === "repair" ? edits : [
          { pointer: "/taskIntent/operation", value: "transform_artifact" },
        ] }, tool.name);
      }
      return { content: JSON.stringify(expected), finishReason: "stop", toolCalls: [] };
    } }),
    assessorFactory: () => ({ assess: async input => {
      assessed++;
      const intent = input.canonicalState.intent.turnResolution!;
      assert.equal(intent.taskIntent.operation, "answer");
      assert.equal(intent.taskIntent.requiresExecution, false);
      assert.deepEqual(intent.taskIntent.deliverables.map(item => item.surface), ["conversation"]);
      if (scenario === "repair") assert.deepEqual(intent.userConstraints, [conditions]);
      assert.ok(input.canonicalState.intent.userInput.includes(narrative));
      assert.equal(input.canonicalState.intent.turnResolution.temporalScope, undefined);
      assert.deepEqual(JSON.parse(input.evidence.candidateOutput), expected);
      assert.deepEqual(input.evidence.toolCalls, []);
      return approvingTestAssessor().assess(input);
    } }),
  });
  if (scenario === "stalled") {
    const failed = await runs.executeConversation("owner", source).catch(error => runs.get("owner", error.details.runId));
    assert.equal(failed.status, "failed");
    assert.equal(resolverCalls, 2);
    assert.equal(assessed, 0);
    assert.equal(await runs.currentHumanLoop("owner", failed.id), undefined);
    return;
  }
  const run = await runs.executeConversation("owner", source);
  assert.deepEqual(await runs.processArtifacts("owner", run.id), []);
  assert.equal(run.status, "completed");
  assert.deepEqual(JSON.parse(run.output!), expected);
  assert.equal(resolverCalls, scenario === "direct" ? 1 : 2); assert.equal(assessed, 1);
  const events = await runs.events("owner", run.id);
  assert.equal(events.filter(event => event.type === "candidate.rejected").length, 0);
  assert.equal(events.filter(event => event.type === "tool.planned").length, 0);
});


test("a fully diagnosed array can be replaced while an undiagnosed sibling remains protected", () => {
  const original = candidate({ timeRequirements: [quote("invented date", "invalid")] });
  const draft = { revision: 1, basis: "authority", candidate: original,
    diagnostics: parseResolverTimeRequirements(original.timeRequirements, clock).diagnostics };
  assert.deepEqual(applyResolverFieldEdits(draft, { edits: [{ pointer: "/timeRequirements", value: [quote("2026 年10月")] }] }),
  candidate({ timeRequirements: [quote("2026 年10月")] }));
  const mixed = candidate({ timeRequirements: [quote("昨天"), quote("invented date", "invalid")] });
  const partial = { ...draft, candidate: mixed,
    diagnostics: parseResolverTimeRequirements(mixed.timeRequirements, clock).diagnostics };
  assert.throws(() => applyResolverFieldEdits(partial, { edits: [{ pointer: "/timeRequirements", value: [] }] }), /undiagnosed members/);
  assert.deepEqual(applyResolverFieldEdits(partial, { edits: [{ pointer: "/timeRequirements", value: [quote("昨天")] }] }),
    candidate({ timeRequirements: [quote("昨天")] }));
  assert.throws(() => applyResolverFieldEdits(partial, { edits: [{ pointer: "/timeRequirements", value: [quote("今天")] }] }), /undiagnosed members/);
  const parentDiagnosed = { ...draft, diagnostics: [
    ...draft.diagnostics,
    { ...draft.diagnostics[0], path: "timeRequirements", pointer: "/timeRequirements", allowedPaths: ["timeRequirements"] },
  ] };
  assert.deepEqual(applyResolverFieldEdits(parentDiagnosed, { edits: [{ pointer: "/timeRequirements", value: [quote("2026 年10月")] }] }),
  candidate({ timeRequirements: [quote("2026 年10月")] }));
});

for (const layout of ["stable-prefix-v1", "history-prefix-v1"] as const) {
  test(`method grounding and time quotation failures are repairable together (${layout})`, async t => {
    const goal = "查询宝武资源 2026 年10月的账套名称";
    const workspace = await mkdtemp(join(tmpdir(), "resolver-method-time-"));
    const database = new AppDatabase(":memory:");
    t.after(async () => { await database.close(); await rm(workspace, { recursive: true, force: true }); });
    let calls = 0, plans = 0;
    const original = candidate({ effectiveGoal: goal, userConstraints: [{ op: "add", id: "u1" }],
      timeRequirements: [quote("宝武资源 2026年10月", "invalid")],
      requiredCapabilityReferences: [{ kind: "tool_source", reference: "宝武帐套查询" }] });
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database), workspaceRoot: workspace,
      promptLayout: layout, timeZone: "Asia/Shanghai", clock: () => Date.parse(clock.anchorDateTimeIso),
      compiledPlan: () => ({ plan: async task => {
        plans++;
        const resolved = task.canonicalState.intent.turnResolution!;
        assert.deepEqual(resolved.requiredCapabilityReferences, []);
        assert.equal(resolved.temporalScope?.expression, "2026 年10月");
        assert.equal(resolved.temporalScope?.startInclusive, "2026-09-30T16:00:00.000Z");
        assert.equal(resolved.temporalScope?.endExclusive, "2026-10-31T16:00:00.000Z");
        assert.deepEqual(resolved.userConstraints, [goal]);
        return singleStepTestPlanner().plan(task);
      } }), assessorFactory: approvingTestAssessor,
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (!request.runId.startsWith("conversation-turn:")) return { content: "测试查询结果", finishReason: "stop", toolCalls: [] };
        if (++calls === 1) return conversationDecisionResponse(request, response(original, conversationDecisionToolName(request)));
        const draft = JSON.parse(request.runtimeContext!.promptSections!.sections.find(item => item.key === "resolver.correction")!.content);
        assert.deepEqual(draft.diagnostics.map((item: any) => item.pointer),
          ["/requiredCapabilityReferences/0", "/timeRequirements/0"]);
        return response({ edits: [
          { pointer: "/requiredCapabilityReferences/0", remove: true },
          { pointer: "/timeRequirements", value: [quote("2026 年10月")] },
        ] }, request.tools[0].name);
      } }),
    });
    const run = await runs.executeConversation("owner", goal);
    assert.equal(run.status, "completed");
    assert.equal(calls, 2);
    assert.equal(plans, 1);
    const events = await runs.events("owner", run.id);
    assert.equal(events.filter(event => event.type === "conversation.turn.resolution_rejected").length, 1);
    assert.equal(await runs.currentHumanLoop("owner", run.id), undefined);
  });
}


for (const layout of ["stable-prefix-v1", "history-prefix-v1"] as const) {
  test(`the recorded rephrased time reaches planning on the first decision (${layout})`, async t => {
    const goal = "查询宝武资源 2026 年10月的账套名称";
    const expression = "宝武资源 2026年10月的账套名称";
    const workspace = await mkdtemp(join(tmpdir(), "resolver-rephrased-time-"));
    const database = new AppDatabase(":memory:");
    t.after(async () => { await database.close(); await rm(workspace, { recursive: true, force: true }); });
    let calls = 0, plans = 0;
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database), workspaceRoot: workspace,
      promptLayout: layout, timeZone: "Asia/Shanghai", clock: () => Date.parse(clock.anchorDateTimeIso),
      compiledPlan: () => ({ plan: async task => {
        plans++;
        assert.equal(task.canonicalState.intent.userInput, goal);
        assert.ok(task.canonicalState.intent.turnResolution!.temporalRoles?.some(role => role.expression === expression));
        return singleStepTestPlanner().plan(task);
      } }), assessorFactory: approvingTestAssessor,
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (!request.runId.startsWith("conversation-turn:")) return { content: "测试结果", finishReason: "stop", toolCalls: [] };
        calls++;
        return conversationDecisionResponse(request, response(candidate({ effectiveGoal: goal, userConstraints: [], timeRequirements: [{ kind: "interval", expression, period: "2026-10", role: "账套" }] }), conversationDecisionToolName(request)));
      } }),
    });
    const run = await runs.executeConversation("owner", goal);
    assert.equal(run.status, "completed");
    assert.equal(calls, 1);
    assert.equal(plans, 1);
    assert.equal((await runs.events("owner", run.id)).filter(event => event.type === "conversation.turn.resolution_rejected").length, 0);
  });
}

test("distinct role and deliverable intervals compile without quoting or comparing the display text", () => {
  const parsed = parseResolverTimeRequirements([
    { kind: "interval", expression: "上个月（上海时区）", window: calendar("month", -1), role: "下单" },
    { kind: "interval", expression: "这个月", window: calendar("month", 0), role: "付款" },
    { kind: "interval", expression: "November total", period: "2026-11", outputIndexes: [0] },
  ], clock, ["volume", "orders"]);
  assert.deepEqual(parsed.diagnostics, []);
  const prepared = prepareResolverTimeRequirements(parsed.requirements);
  assert.equal(prepared.temporalScope?.expression, "November total");
  assert.deepEqual(prepared.temporalScope?.targetIds, ["volume"]);
  assert.deepEqual(prepared.temporalRoles.map(item => [item.role, item.scope?.expression, item.scope?.startInclusive]),
    [["下单", "上个月（上海时区）", "2026-10-31T16:00:00.000Z"], ["付款", "这个月", "2026-11-30T16:00:00.000Z"]]);
  assert.equal(parseResolverTimeRequirements([{ ...quote("上月"), outputIndexes: [9] }], clock, ["volume"]).diagnostics.length, 1);
  assert.equal(parseResolverTimeRequirements([{ ...quote("上月"), window: {} }], clock).diagnostics[0]?.pointer, "/timeRequirements/0");
});
