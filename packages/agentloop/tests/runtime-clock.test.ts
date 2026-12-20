import { applyPlanFieldEdits } from "../src/planning/plan-diagnostics.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntimeClock, parseRecurringTimeCondition, resolveTemporalScope, TemporalScopeFieldError, withRuntimeClock } from "../src/runtime/runtime-clock.ts";
import { temporalEvidenceGap } from "../src/runtime/temporal-evidence.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { approvingTestAssessor, singleStepTestPlanner, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";
import type { ModelInvocation } from "../src/runtime/contracts.ts";
import { AppError } from "../src/shared/errors.ts";

test("explicit month stays fixed across reference months and rejects mixed relative fields", () => {
  const expression = "2026年12月";
  const fixed = { expression, basis: "user_explicit", startInclusive: "2026-12-01T00:00:00+08:00", endExclusive: "2027-01-01T00:00:00+08:00" };
  for (const date of ["2026-12-12", "2027-01-12"]) {
    const clock = createRuntimeClock(Date.parse(date), "Asia/Shanghai");
    const scope = resolveTemporalScope(fixed, clock, [expression]);
    assert.equal(scope.startInclusive, "2026-11-30T16:00:00.000Z");
    assert.equal(scope.endExclusive, "2026-12-31T16:00:00.000Z");
    assert.throws(() => resolveTemporalScope({ ...fixed, startMonthOffset: 0 }, clock, [expression]), TemporalScopeFieldError);
    const literal = resolveTemporalScope({ expression, basis: "user_explicit", periodShape: "single" }, clock, [expression]);
    assert.equal(literal.startInclusive, scope.startInclusive);
    assert.equal(literal.endExclusive, scope.endExclusive);
    assert.throws(() => resolveTemporalScope({ ...fixed, periodShape: "single", endExclusive: fixed.startInclusive }, clock, [expression]));
    assert.throws(() => resolveTemporalScope({ expression: "2026-02-30", basis: "user_explicit", periodShape: "single" }, clock, ["2026-02-30"]));
    const relative = resolveTemporalScope({ expression: "本月", basis: "runtime_clock", periodShape: "single", alignment: "calendar_month", startMonthOffset: 0 }, clock, ["本月"]);
    assert.equal(relative.startInclusive === scope.startInclusive, date === "2026-12-12");
  }
});

test("all diagnosed explicit fields can be corrected together without changing unrelated intent", () => {
  const clock = createRuntimeClock(Date.UTC(2027, 1, 1), "Asia/Shanghai");
  for (const { expression, fields, edits } of [
    { expression: "2026年12月", fields: { basis: "user_explicit", startMonthOffset: 0, endMonthOffset: 1 },
      edits: { startMonthOffset: null, endMonthOffset: null } },
    { expression: "2026年12月", fields: { basis: "runtime_clock", alignment: "calendar_month", startMonthOffset: 0 },
      edits: { basis: "user_explicit", startMonthOffset: null } },
    { expression: "2026年12月", fields: { basis: "user_explicit", startInclusive: "bad", endExclusive: "bad" },
      edits: { startInclusive: null, endExclusive: null } },
    { expression: "12月3日至5日", fields: { basis: "user_explicit", endMonthOffset: 1 },
      edits: { endMonthOffset: null, periodShape: null, startInclusive: "2026-12-03T00:00:00+08:00", endExclusive: "2026-12-06T00:00:00+08:00" } },
  ]) {
    const candidate = { goal: "preserve", temporalScope: { expression, periodShape: "single", ...fields } };
    const patch = Object.entries(edits).map(([key, value]) => ({
      pointer: "/temporalScope/" + key, ...(value === null ? { remove: true } : { value }),
    }));
    assert.throws(() => resolveTemporalScope(candidate.temporalScope, clock, [expression]), (error: unknown) => {
      assert.ok(error instanceof TemporalScopeFieldError);
      assert.deepEqual(error.diagnostics.map(d => d.pointer).sort(), patch.map(e => e.pointer).sort());
      const apply = (expectedRevision: number, edits: unknown[]) => applyPlanFieldEdits(candidate, 2, error.diagnostics, { expectedRevision, edits });
      assert.throws(() => apply(1, patch));
      assert.throws(() => apply(2, [...patch, { pointer: "/goal", value: "changed" }]));
      const corrected = apply(2, patch) as typeof candidate;
      assert.equal(corrected.goal, candidate.goal);
      assert.equal(resolveTemporalScope(corrected.temporalScope, clock, [expression]).expression, expression);
      return true;
    });
  }
});

test("natural calendar periods report the exact missing offset field and accept a complete year", () => {
  const clock = createRuntimeClock(Date.parse("2026-12-07T06:21:00.095Z"), "Asia/Shanghai");
  const input = "查询今年销售情况，以及2026年销售情况";
  for (const [spec, pointer] of [
    [{ expression: "今年", basis: "runtime_clock", alignment: "calendar_year" }, "/temporalScope/startPeriodOffset"],
    [{ expression: "今年", basis: "runtime_clock", alignment: "calendar_year", startPeriodOffset: 0 }, "/temporalScope/endPeriodOffset"],
  ] as const) {
    assert.throws(() => resolveTemporalScope(spec, clock, [input]), (error: unknown) => {
      assert.ok(error instanceof TemporalScopeFieldError);
      assert.equal(error.diagnostics[0]?.pointer, pointer);
      return true;
    });
  }
  const resolved = resolveTemporalScope({ expression: "2026年", basis: "runtime_clock", alignment: "calendar_year",
    startPeriodOffset: 0, endPeriodOffset: 1 }, clock, [input]);
  assert.equal(resolved.startInclusive, "2025-12-31T16:00:00.000Z");
  assert.equal(resolved.endExclusive, "2026-12-31T16:00:00.000Z");
});

for (const fixture of [
  ...["continue_prior", "correct_prior", "refine_prior", "challenge_prior"].map((relation) => ({ relation, priorStatus: "completed", invalidQuote: false })),
  { relation: "continue_prior", priorStatus: "failed", invalidQuote: false },
  { relation: "refine_prior", priorStatus: "completed", invalidQuote: true },
]) {
  const { relation, priorStatus, invalidQuote } = fixture;
  test(`prior time provenance repairs binding (${relation}, prior=${priorStatus}, invalidQuote=${invalidQuote})`, async () => {
    const root = await mkdtemp(join(tmpdir(), "agentloop-prior-clock-repair-"));
    const database = new AppDatabase(":memory:");
    const priorInput = "我昨天收到了哪些邮件？";
    const followup = "根据邮件内容生成一份 html 格式的信息汇总";
    let attempts = 0;
    let reachedPlanner = false;
    let priorRunId: string | undefined;
    try {
      const service = new RunService({ database, skills: new SkillService(database), workspaceRoot: root,
        timeZone: "Asia/Shanghai", clock: () => Date.parse("2026-11-04T10:46:08Z"),
        modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async (request) => {
          if (!request.runId.startsWith("conversation-turn:")) return { content: "已有邮件内容。", finishReason: "stop", toolCalls: [] };
          attempts += 1;
          const context = JSON.parse(request.runtimeContext!.content.split("\n")[1]);
          const candidate = context.priorGoalCandidates.find((item: { input?: string; status?: string }) => item.input === priorInput && item.status === priorStatus);
          assert.ok(candidate);
          if (attempts > 1) {
            const draftSection = request.runtimeContext?.promptSections?.sections.find(section => section.key === "resolver.correction");
            const draft = JSON.parse(draftSection!.content);
            if (attempts === 2) {
              assert.equal(draft.candidate.inputMode, "refresh_sources");
              assert.equal(draft.candidate.relation, relation);
              assert.deepEqual(draft.diagnostics.map((d: any) => d.pointer), ["/targetGoalCandidateId"]);
              assert.doesNotMatch(request.systemPrompt, /Rejected expression/);
              return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "repair-goal", name: "submit_conversation_turn_correction",
                arguments: { edits: [{ pointer: "/targetGoalCandidateId", value: candidate.candidateId }] } }] };
            }
            assert.ok(invalidQuote);
            assert.equal(draft.candidate.targetGoalCandidateId, candidate.candidateId);
            assert.equal(draft.diagnostics[0].pointer, "/timeRequirements/0");
            return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "repair-time", name: "submit_conversation_turn_correction",
              arguments: { edits: [{ pointer: "/timeRequirements/0", value: { kind: "interval", expression: "昨天", window: { kind: "calendar", unit: "day", count: 1, offset: -1, end: "period_end" } } }] } }] };
          }
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `intent-${attempts}`, name: "resolve_conversation_turn", arguments: {
            mode: "execute", relation, inputMode: "refresh_sources", effectiveGoal: followup,
            taskIntent: { operation: "create_artifact", deliverables: [{ targetId: "mail-summary", purpose: followup, kind: "html", format: "html" }] },
            evidenceStrategy: "source_grounded", sourceBinding: { mode: "none", visibleDirectoryIds: [] }, userConstraints: [],
            memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
            timeRequirements: [{ kind: 'interval', expression: "昨天", window: { kind: "calendar", unit: "day", count: invalidQuote ? 0 : 1, offset: -1, end: "period_end" } }],
          } }] };
        } }),
        plannerFactory: () => ({ plan: async (task) => {
          if (task.canonicalState.intent.userInput !== followup) return singleStepTestPlanner().plan(task);
          const resolution = task.canonicalState.intent.turnResolution!;
          assert.equal(resolution.targetRunId, priorRunId);
          {
            assert.equal(resolution.temporalScope?.expression, "昨天");
            assert.equal(resolution.temporalScope?.startInclusive, "2026-11-02T16:00:00.000Z");
            assert.equal(resolution.temporalScope?.endExclusive, "2026-11-03T16:00:00.000Z");
          }
          assert.equal(resolution.taskIntent?.deliverables[0]?.kind, "html");
          reachedPlanner = true;
          throw new AppError("PLANNING_ERROR", "verified follow-up reached Planner", 422);
        } }),
        assessorFactory: () => approvingTestAssessor(),
      });
      // Durable history from the incident: one pre-plan failure, then a
      // completed mail query. No live mailbox or provider is used by this test.
      await service.ensureConversation("owner", "mail-conversation", priorInput);
      for (const [id, status, time] of [["failed-mail", "failed", 1], ["completed-mail", "completed", 2]] as const) {
        await database.prepare("INSERT INTO runs (id, owner_user_id, conversation_id, depth, status, input, created_at) VALUES (?, 'owner', 'mail-conversation', 0, ?, ?, ?)")
          .run(id, status, priorInput, time);
      }
      await database.prepare("INSERT INTO plans (id, run_id, version, goal, selected_skill_ids_json, canonical_state_ref_json, status, created_at, updated_at) VALUES ('mail-plan', 'completed-mail', 1, ?, '[]', ?, 'completed', 2, 2)")
        .run(priorInput, JSON.stringify({ stateId: "mail-state", runId: "completed-mail", intentId: "mail-intent", revision: 1 }));
      // A different turn's time expression is visible but must not become
      // provenance for the selected mail query.
      await database.prepare("INSERT INTO runs (id, owner_user_id, conversation_id, depth, status, input, created_at) VALUES ('unrelated', 'owner', 'mail-conversation', 0, 'completed', '解释上个月这个时间范围', 3)").run();
      priorRunId = priorStatus === "failed" ? "failed-mail" : "completed-mail";
      await assert.rejects(() => service.executeConversation("owner", followup, { conversationId: "mail-conversation" }), (error: unknown) => {
        assert.ok(error instanceof AppError);
        assert.match(error.message, /verified follow-up reached Planner/);
        return true;
      });
      assert.equal(attempts, invalidQuote ? 3 : 2);
      assert.equal(reachedPlanner, true);
    } finally { database.close(); await rm(root, { recursive: true, force: true }); }
  });
}

test("relative calendar bounds use the Run's local date, not UTC or the model's guessed year", () => {
  const clock = createRuntimeClock(Date.parse("2026-10-31T16:15:00Z"), "Asia/Shanghai");
  assert.equal(clock.localDate, "2026-11-01");
  assert.ok(Object.isFrozen(clock));
  const scope = resolveTemporalScope({ expression: "最近 5 天", basis: "runtime_clock", startDayOffset: -4, endDayOffset: 1 }, clock, ["统计最近 5 天"]);
  assert.equal(scope.startInclusive, "2026-10-27T16:00:00.000Z");
  assert.equal(scope.endExclusive, "2026-11-01T16:00:00.000Z");
  assert.equal(scope.anchorDateTimeIso, clock.anchorDateTimeIso);
  assert.throws(() => resolveTemporalScope({ expression: "最近 5 天", basis: "runtime_clock", startDayOffset: -4, endDayOffset: 1, startInclusive: "2025-07-05" }, clock, ["最近 5 天"]), /not model-invented/);
  assert.throws(() => resolveTemporalScope({ expression: "invented", basis: "runtime_clock", startDayOffset: -4, endDayOffset: 1 }, clock, ["最近 5 天"]), /quote/);
  assert.equal(resolveTemporalScope({ expression: "最近5天", basis: "runtime_clock", startDayOffset: -4, endDayOffset: 1 }, clock, ["统计最近 5 天"]).expression, "最近 5 天");
  assert.throws(() => resolveTemporalScope({ expression: "notable", basis: "runtime_clock", startDayOffset: -4, endDayOffset: 1 }, clock, ["not able"]), /quote/);
});

test("calendar-month scopes preserve exact month buckets across year, leap day and DST boundaries", () => {
  const clock = createRuntimeClock(Date.parse("2026-11-11T13:30:26.475Z"), "Asia/Shanghai");
  const current = resolveTemporalScope({ expression: "最近12个月", basis: "runtime_clock", alignment: "calendar_month",
    startMonthOffset: -11, endAtReferenceInstant: true }, clock, ["查询最近12个月各月销售额"]);
  assert.equal(current.startInclusive, "2025-11-30T16:00:00.000Z");
  assert.equal(current.endExclusive, clock.anchorDateTimeIso);
  assert.equal(current.alignment, "calendar_month");
  const completed = resolveTemporalScope({ expression: "最近12个月", basis: "runtime_clock", alignment: "calendar_month",
    startMonthOffset: -12, endMonthOffset: 0 }, clock, ["查询最近12个月各月销售额"]);
  assert.equal(completed.startInclusive, "2025-10-31T16:00:00.000Z");
  assert.equal(completed.endExclusive, "2026-10-31T16:00:00.000Z");
  const leap = createRuntimeClock(Date.parse("2024-03-31T12:00:00Z"), "America/New_York");
  const previous = resolveTemporalScope({ expression: "上个月", basis: "runtime_clock", alignment: "calendar_month",
    startMonthOffset: -1, endMonthOffset: 0 }, leap, ["统计上个月"]);
  assert.equal(previous.startInclusive, "2024-02-01T05:00:00.000Z");
  assert.equal(previous.endExclusive, "2024-03-01T05:00:00.000Z");
  assert.throws(() => resolveTemporalScope({ expression: "上个月", basis: "runtime_clock", alignment: "calendar_month",
    startMonthOffset: -1, endMonthOffset: 0, startDayOffset: -30 }, leap, ["上个月"]), /month offsets only/);
  assert.throws(() => resolveTemporalScope({ expression: "上个月", basis: "runtime_clock", startMonthOffset: -1, endMonthOffset: 0 }, leap, ["上个月"]), /calendar_month alignment/);
  assert.throws(() => resolveTemporalScope({ expression: "上个月", basis: "runtime_clock", alignment: "elapsed_seconds",
    startMonthOffset: -1, startSecondOffset: -3600, endSecondOffset: 0 }, leap, ["上个月"]), /calendar_month alignment/);
  const invocation = withRuntimeClock({ runId: "months", phase: "execution", systemPrompt: "Test", messages: [], tools: [] }, clock, current);
  assert.match(invocation.systemPrompt, /actual query filters and returned coverage/);
  assert.match(invocation.systemPrompt, /2025-11-30T16:00:00.000Z/);
});

test("single calendar periods derive one exclusive boundary across years and time zones", () => {
  const clock = createRuntimeClock(Date.parse("2026-12-09T04:00:00Z"), "Asia/Shanghai");
  const month = resolveTemporalScope({ expression: "7月份", basis: "runtime_clock", alignment: "calendar_month",
    periodShape: "single", startMonthOffset: -5 }, clock, ["7月份销量最大的产品"]);
  assert.equal(month.startInclusive, "2026-06-30T16:00:00.000Z");
  assert.equal(month.endExclusive, "2026-07-31T16:00:00.000Z");
  assert.equal(month.provenance?.authority, "derived_interpretation");
  assert.equal(month.provenance?.specification.periodShape, "single");
  const previousYear = resolveTemporalScope({ expression: "上季度", basis: "runtime_clock", alignment: "calendar_quarter",
    periodShape: "single", startPeriodOffset: -1 }, createRuntimeClock(Date.parse("2026-01-01T12:00:00Z"), "America/New_York"), ["上季度"]);
  assert.equal(previousYear.startInclusive, "2025-10-01T04:00:00.000Z");
  assert.equal(previousYear.endExclusive, "2026-01-01T05:00:00.000Z");
  assert.throws(() => resolveTemporalScope({ expression: "7月份", basis: "runtime_clock", alignment: "calendar_month",
    periodShape: "single", startMonthOffset: -5, endMonthOffset: 0 }, clock, ["7月份"]), /derives its exclusive end/);
});

test("calendar days preserve DST boundaries and historical references do not mutate the clock", () => {
  const clock = createRuntimeClock(Date.parse("2026-11-01T16:00:00Z"), "America/New_York");
  const scope = resolveTemporalScope({ expression: "today", basis: "runtime_clock", startDayOffset: 0, endDayOffset: 1 }, clock, ["today"]);
  assert.equal(scope.startInclusive, "2026-11-01T04:00:00.000Z");
  assert.equal(scope.endExclusive, "2026-11-02T05:00:00.000Z");
  const historical = resolveTemporalScope({ expression: "2024-02-29", basis: "user_explicit", timeZone: "UTC", startInclusive: "2024-02-29T00:00:00Z", endExclusive: "2024-03-01T00:00:00Z" }, clock, ["请查询 2024-02-29"]);
  assert.equal(historical.basis, "user_explicit");
  assert.equal(clock.localDate, "2026-11-01");
  const wrongZone = { expression: "today", basis: "runtime_clock", timeZone: "Asia/Shanghai", startDayOffset: 0, endDayOffset: 1 };
  assert.throws(() => resolveTemporalScope(wrongZone, clock, ["today"]), /explicitly requested/);
});

test("Planner receives a whole local date derived from the adopted interval, including across DST and Result reuse", () => {
  const origin = createRuntimeClock(Date.parse("2026-11-02T17:00:00Z"), "America/New_York");
  const current = createRuntimeClock(Date.parse("2026-12-15T01:00:00Z"), "Asia/Shanghai");
  const interval = resolveTemporalScope({ expression: "yesterday" }, origin, ["Get yesterday's cost"]);
  const original = { runId: "followup", phase: "planning" as const, systemPrompt: "Planner", messages: [], tools: [] };
  const scopeFrom = (prompt: string) => JSON.parse(prompt.split('<resolved_temporal_scope source="server" semantics="derived-not-user-quote">\n')[1]!.split("\n")[0]!);
  assert.equal(Date.parse(interval.endExclusive) - Date.parse(interval.startInclusive), 25 * 3_600_000);
  assert.deepEqual(scopeFrom(withRuntimeClock(original, current, interval).systemPrompt), {
    ...interval, localCalendarDate: "2026-11-01",
  });
  const partialInterval = { ...interval, endExclusive: "2026-11-01T12:00:00Z" };
  assert.deepEqual(scopeFrom(withRuntimeClock(original, current, partialInterval).systemPrompt), partialInterval);
  assert.deepEqual(scopeFrom(withRuntimeClock({ ...original, phase: "execution" }, current, interval).systemPrompt), interval);
});

test("calendar windows through now include the current partial day without guessed exclusive-midnight offsets", () => {
  const clock = createRuntimeClock(Date.parse("2026-11-01T05:01:56.649Z"), "Asia/Shanghai");
  const spec = { expression: "最近5天要包含今天", basis: "runtime_clock", startDayOffset: -4, endAtReferenceInstant: true };
  const scope = resolveTemporalScope(spec, clock, ["最近5天要包含今天，按北京时间重新统计"]);
  assert.equal(scope.startInclusive, "2026-10-27T16:00:00.000Z");
  assert.equal(scope.endExclusive, clock.anchorDateTimeIso);
  assert.throws(() => resolveTemporalScope({ ...spec, endDayOffset: 0 }, clock, [spec.expression]), /not both/);
});

test("coverage is interval-based for arbitrary ranges and unions; text-only and truncated receipts cannot prove zero", () => {
  const clock = createRuntimeClock(Date.parse("2026-11-01T04:20:00Z"), "Asia/Shanghai");
  const scope = resolveTemporalScope({ expression: "最近 13 天", basis: "runtime_clock", startDayOffset: -12, endDayOffset: 1 }, clock, ["最近 13 天"]);
  const receipt = (start: string, end: string, complete = true) => JSON.stringify({ data: { temporalCoverage: { startInclusive: start, endExclusive: end, timeZone: "Asia/Shanghai", complete } } });
  assert.equal(temporalEvidenceGap(scope, [receipt(scope.startInclusive, scope.endExclusive)]), undefined);
  assert.match(temporalEvidenceGap(scope, [receipt(scope.startInclusive, scope.endExclusive, false)])!, /complete coverage/);
  assert.match(temporalEvidenceGap(scope, [JSON.stringify({ data: { messages: [], temporalCoverage: { complete: false } } })])!, /Literal date keyword/);
  const midpoint = "2026-10-26T16:00:00Z";
  assert.equal(temporalEvidenceGap(scope, [receipt(scope.startInclusive, midpoint), receipt(midpoint, scope.endExclusive)]), undefined);
  assert.match(temporalEvidenceGap(scope, [receipt("2025-07-05T00:00:00Z", "2025-07-10T00:00:00Z")])!, /complete coverage/);
  const shortScope = { ...scope, endExclusive: "2026-11-01T04:20:00.313Z" };
  const gap = temporalEvidenceGap(shortScope, [receipt(scope.startInclusive, "2026-11-01T04:20:00.000Z")])!;
  assert.match(gap, /"startInclusive":"2026-11-01T04:20:00.000Z","endExclusive":"2026-11-01T04:20:00.313Z"/);
  const split = temporalEvidenceGap(scope, [receipt(scope.startInclusive, midpoint), receipt("2026-10-27T16:00:00Z", scope.endExclusive)])!;
  assert.match(split, /2026-10-26T16:00:00.000Z.*2026-10-27T16:00:00.000Z/);
});

test("all model phases use one persisted clock across midnight; derived bounds remain separate from user constraints", async () => {
  const root = await mkdtemp(join(tmpdir(), "agentloop-runtime-clock-"));
  const database = new AppDatabase(":memory:");
  const anchor = Date.parse("2026-10-31T15:59:59Z");
  let now = anchor;
  const calls: ModelInvocation[] = [];
  const goal = "解释昨天这个时间范围";
  try {
    const service = new RunService({ database, skills: new SkillService(database), workspaceRoot: root,
      clock: () => now, timeZone: "Asia/Shanghai", assessmentMode: "model",
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async (request) => {
        calls.push(request);
        if (request.runId.startsWith("conversation-turn:")) {
          const context = JSON.parse(request.runtimeContext!.content.split("\n")[1]);
          assert.equal(context.runtimeClock.localDate, "2026-10-31");
          now = anchor + 120_000; // cross midnight before planning/execution
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "intent", name: "resolve_conversation_turn", arguments: {
            mode: "execute", relation: "new_goal", inputMode: "none", effectiveGoal: goal,
            taskIntent: { deliverables: [], operation: "answer" },
            evidenceStrategy: "none", sourceBinding: { mode: "none", visibleDirectoryIds: [] }, userConstraints: ["昨天"],
            memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
            timeRequirements: [{ kind: 'interval', expression: "昨天", window: { kind: "calendar", unit: "day", count: 1, offset: -1, end: "period_end" } }],
          } }] };
        }
        return { content: "按本轮开始时的日期解释，范围包含今天这个尚未结束的自然日。", finishReason: "stop", toolCalls: [] };
      } }),
      plannerFactory: (model) => ({ plan: async (task) => {
        assert.deepEqual(task.canonicalState.intent.turnResolution?.userConstraints, ["昨天"]);
        assert.equal(task.canonicalState.intent.turnResolution?.temporalScope?.startInclusive, "2026-10-29T16:00:00.000Z");
        await model.complete({ runId: "clock-planner-probe", phase: "planning", systemPrompt: "planner", messages: [], tools: [] });
        return singleStepTestPlanner().plan(task);
      } }),
      assessorFactory: (model) => ({ assess: async (input) => {
        await model.complete({ runId: "clock-assessor-probe", phase: "assessment", systemPrompt: "assessor", messages: [], tools: [] });
        return approvingTestAssessor().assess(input);
      } }),
    });
    const run = await service.executeConversation("owner", goal, { allowDangerousTools: false });
    assert.equal(run.status, "completed", run.output);
    assert.ok(calls.some((request) => request.phase === "execution"));
    assert.ok(calls.some((request) => request.phase === "assessment"));
    for (const request of calls) {
      const clock = JSON.parse(request.systemPrompt.split('<runtime_time_context source="server">\n')[1].split("\n")[0]);
      assert.equal(clock.anchorDateTimeIso, new Date(anchor).toISOString());
      assert.equal(clock.localDate, "2026-10-31");
      if (!request.runId.startsWith("conversation-turn:")) assert.match(request.systemPrompt, /resolved_temporal_scope/);
    }
    const events = await service.events("owner", run.id);
    assert.equal((events.find((event) => event.type === "run.started")!.data.runtimeClock as { localDate: string }).localDate, "2026-10-31");
    const state = await database.prepare("SELECT state_json FROM canonical_run_states WHERE run_id=?").get(run.id) as { state_json: string };
    assert.equal(JSON.parse(state.state_json).intent.runtimeClock.anchorDateTimeIso, new Date(anchor).toISOString());
  } finally { database.close(); await rm(root, { recursive: true, force: true }); }
});

test("the frozen clock is also projected into compaction invocations", () => {
  const clock = createRuntimeClock(Date.parse("2026-11-01T04:00:00Z"), "Asia/Shanghai");
  const request = withRuntimeClock({ runId: "compact", phase: "compaction", systemPrompt: "summarize", messages: [], tools: [] }, clock);
  assert.match(request.systemPrompt, /2026-11-01T04:00:00.000Z/);
});

test("recurring time condition round-trips the adopted meaning and rejects extra fields", () => {
  assert.deepEqual(parseRecurringTimeCondition({ kind: "recurring", expression: "每天23:00到次日05:00" }),
    { kind: "recurring", expression: "每天23:00到次日05:00" });
  assert.equal(parseRecurringTimeCondition({ kind: "recurring", expression: "半夜", startLocalTime: "23:00" }), undefined);
});

for (const withDateRange of [false, true]) test(`recurring condition survives resolver repair, persistence and model phases (date range=${withDateRange})`, async () => {
  const root = await mkdtemp(join(tmpdir(), "agentloop-recurring-time-"));
  const database = new AppDatabase(":memory:");
  const goal = withDateRange ? "查询2026年10月半夜打车记录" : "查询半夜打车记录";
  let attempts = 0;
  const calls: ModelInvocation[] = [];
  try {
    const service = new RunService({ database, skills: new SkillService(database), workspaceRoot: root,
      clock: () => Date.parse("2026-11-01T04:00:00Z"), timeZone: "Asia/Shanghai",
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async (request) => {
        calls.push(request);
        if (!request.runId.startsWith("conversation-turn:")) return { content: "结果。", finishReason: "stop", toolCalls: [] };
        attempts++;
        if (attempts === 2) {
          const draft = JSON.parse(request.runtimeContext!.promptSections!.sections.find(item => item.key === "resolver.correction")!.content);
          assert.deepEqual(draft.diagnostics.map((item: any) => item.pointer), ["/timeRequirements/0"]);
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "fix", name: request.tools[0].name,
            arguments: { edits: [{ pointer: "/timeRequirements/0", value: { kind: "recurring", expression: "半夜" } }] } }] };
        }
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `intent-${attempts}`, name: "resolve_conversation_turn", arguments: {
          mode: "execute", relation: "new_goal", inputMode: "none", effectiveGoal: goal,
          taskIntent: { deliverables: [], operation: "lookup" },
          evidenceStrategy: "none", sourceBinding: { mode: "none", visibleDirectoryIds: [] }, userConstraints: [],
          memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
          timeRequirements: [{ kind: "none", expression: "半夜" },
            ...(withDateRange ? [{ kind: "interval", expression: "2026年10月", period: "2026-10" }] : [])],
        } }] };
      } }),
      plannerFactory: (model) => ({ plan: async (task) => {
        assert.deepEqual(task.canonicalState.intent.turnResolution?.recurringTime, { kind: "recurring", expression: "半夜" });
        assert.equal(task.canonicalState.intent.turnResolution?.temporalScope !== undefined, withDateRange);
        await model.complete({ runId: "recurring-planner-probe", phase: "planning", systemPrompt: "planner", messages: [], tools: [] });
        return singleStepTestPlanner().plan(task);
      } }), assessorFactory: () => approvingTestAssessor(),
    });
    const run = await service.executeConversation("owner", goal);
    assert.equal(run.status, "completed");
    assert.equal(attempts, 2);
    const events = await service.events("owner", run.id);
    const rejection = events.find((event) => event.type === "conversation.turn.resolution_rejected")!;
    assert.deepEqual(rejection.data.timeRequirementKinds, withDateRange ? ["invalid", "interval"] : ["invalid"]);
    assert.equal(rejection.data.capabilityReferenceShape, "array");
    assert.equal(rejection.data.capabilityReferenceCount, 0);
    
    const state = await database.prepare("SELECT state_json FROM canonical_run_states WHERE run_id=?").get(run.id) as { state_json: string };
    assert.deepEqual(JSON.parse(state.state_json).intent.turnResolution.recurringTime, { kind: "recurring", expression: "半夜" });
    const projected = calls.filter((request) => !request.runId.startsWith("conversation-turn:"));
    assert.ok(projected.some((request) => request.phase === "execution"));
    assert.ok(projected.every((request) => request.systemPrompt.includes('<recurring_time_condition source="interpretation">')));
  } finally { database.close(); await rm(root, { recursive: true, force: true }); }
});

for (const simultaneous of [false, true]) test(`bounded resolver repair preserves validation context (simultaneous=${simultaneous})`, async () => {
  const root = await mkdtemp(join(tmpdir(), "agentloop-clock-repair-"));
  const database = new AppDatabase(":memory:");
  let attempts = 0;
  const goal = "解释昨天这个时间范围";
  const value = (validCapabilities: boolean, validTime: boolean, validConstraints = true) => ({
    mode: "execute", relation: "new_goal", inputMode: "none", effectiveGoal: goal,
    taskIntent: { deliverables: [], operation: "answer" },
    evidenceStrategy: "none", sourceBinding: { mode: "none", visibleDirectoryIds: [] },
    userConstraints: [validConstraints ? "昨天" : "昨天是2026-11-09"], memoryAction: "none", memoryIntents: [],
    requiredCapabilityReferences: validCapabilities ? [] : [{ kind: "tool", reference: "invented-tool" }],
    timeRequirements: [{ kind: validTime ? "interval" : "invalid", expression: "昨天", window: { kind: "calendar", unit: "day", count: 1, offset: -1, end: "period_end" } }],
  });
  try {
    const service = new RunService({ database, skills: new SkillService(database), workspaceRoot: root,
      timeZone: "Asia/Shanghai", clock: () => Date.parse("2026-11-01T04:00:00Z"),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (!request.runId.startsWith("conversation-turn:")) return { content: "已解释昨天的自然日范围。", finishReason: "stop", toolCalls: [] };
        attempts++;
        if (attempts === 1) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "first", name: "resolve_conversation_turn",
          arguments: value(false, !simultaneous) }] };
        if (request.tools[0].name === "submit_conversation_turn_correction") {
          const draft = JSON.parse(request.runtimeContext!.promptSections!.sections.find(section => section.key === "resolver.correction")!.content);
          assert.ok(draft.diagnostics.some((item: any) => item.pointer === "/requiredCapabilityReferences/0"));
          assert.equal(draft.diagnostics.some((item: any) => item.pointer === "/timeRequirements/0"), simultaneous);
          assert.equal(draft.candidate.effectiveGoal, goal);
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "fix", name: request.tools[0].name,
            arguments: { edits: [
              { pointer: "/requiredCapabilityReferences/0", remove: true },
              ...(simultaneous ? [{ pointer: "/timeRequirements/0", value: value(true, true).timeRequirements[0] }] : []),
            ] } }] };
        }
        const rejections = request.messages.filter(message => message.role === "user" && message.content.includes("agentloop.resolverRejection/v1"));
        assert.equal(rejections.length, 1);
        assert.equal(JSON.parse(rejections[0].content).operationExecuted, false);
        assert.equal(request.messages.filter(message => message.role === "assistant" && message.toolCalls?.length).length, 0);
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "second", name: request.tools[0].name, arguments: value(true, false) }] };
      } }), plannerFactory: singleStepTestPlanner, assessorFactory: approvingTestAssessor,
    });
    const run = await service.executeConversation("owner", goal);
    assert.equal(run.status, "completed");
    assert.equal(attempts, 2);
    const events = await service.events("owner", run.id);
    assert.equal(events.filter(event => event.type === "conversation.turn.resolution_rejected").length, 1);
  } finally { await database.close(); await rm(root, { recursive: true, force: true }); }
});
