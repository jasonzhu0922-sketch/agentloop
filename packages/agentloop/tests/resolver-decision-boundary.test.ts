import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { z } from "zod";
import { AppDatabase } from "../src/storage/database.ts";
import { CanonicalRunStateRepository } from "../src/runtime/canonical-run-state-repository.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import { approvingTestAssessor, singleStepTestPlanner, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { createRuntimeClock } from "../src/runtime/runtime-clock.ts";
import { bindConversationChoice, conversationTurnTool } from "../src/runtime/resolver-binding.ts";
import { decideConversationWork } from "../src/runtime/conversation-resolution.ts";
import { applyResolverFieldEdits } from "../src/runtime/resolver-edits.ts";
import { OPEN_WORK_POLICY } from "../src/runtime/work-policy.ts";
import type { ModelResponse } from "../src/runtime/contracts.ts";

const input = "最近12个月各月的销售额分别是多少？";
const runtimeClock = createRuntimeClock(Date.parse("2026-12-29T00:22:40.874Z"), "Asia/Shanghai");
const context = { sources: [], visibleDirectories: [], runtimeClock };
const window = { kind: "calendar", unit: "month", count: 12, relation: "past", includeCurrent: true, through: "now" };
const interval = { kind: "interval", expression: "最近12个月（截至当前，按自然月）", window };
const draft = { requiredCapabilityReferences: [], taskIntent: { fileRequests: [], operation: "lookup" },
  catalogNeeds: { skills: true }, evidenceStrategy: "source_grounded", timeRequirements: [interval], mode: "execute", effectiveGoal: input };
const reply = (name: string, args: unknown): ModelResponse => ({ content: "", finishReason: "tool_calls",
  toolCalls: [{ id: "call", name, arguments: args }] });

test("e501147d: the recorded first decision binds once, preserving the exact partial month and evidence", async () => {
  let calls = 0;
  const { effectiveGoal, ...work } = draft;
  const events: any[] = [];
  const { resolution, opening } = await decideConversationWork(testDecisions, { completeWithRequestTelemetry: async request => {
    calls++;
    const schema = (request.tools[0].inputSchema as any).oneOf[0].properties.timeRequirements;
    assert.ok(z.fromJSONSchema(schema).safeParse(work.timeRequirements).success);
    assert.equal(schema.items.properties.startInclusive, undefined);
    return reply("submit_first_decision", { ...work, skillIds: [], capabilityIds: [] });
  } }, async event => { events.push(event); }, input, [], { ...context, openingPolicy: OPEN_WORK_POLICY });
  assert.equal(calls, 1);
  assert.ok(opening);
  assert.equal(resolution.effectiveGoal, effectiveGoal);
  assert.equal(resolution.evidenceDemand, "source_grounded");
  assert.equal(resolution.temporalScope?.startInclusive, "2025-12-31T16:00:00.000Z");
  assert.equal(resolution.temporalScope?.endExclusive, runtimeClock.anchorDateTimeIso);
  assert.deepEqual(resolution.temporalScope?.provenance?.specification.window, window);
  assert.ok(!events.some(event => event.type === "conversation.turn.resolution_rejected"));
});

test("an opening with extra fields repairs only those keys, preserving time, methods and delivery", async () => {
  const { effectiveGoal, ...work } = draft;
  let calls = 0;
  const { resolution, opening } = await decideConversationWork(testDecisions, { completeWithRequestTelemetry: async request => {
    if (++calls === 1) return reply("submit_first_decision", { ...work, skillIds: [], capabilityIds: [], extra: true,
      timeRequirements: [{ ...interval, window: { ...window, "old.field": 1 } }] });
    const edits = ["/extra", "/timeRequirements/0/window/old.field"].map(pointer => ({ pointer, remove: true }));
    assert.ok(z.fromJSONSchema(request.tools[0].inputSchema as any).safeParse({ edits }).success);
    return reply(request.tools[0].name, { edits });
  } }, async () => {}, input, [], { ...context, openingPolicy: OPEN_WORK_POLICY });
  assert.equal(calls, 2);
  assert.deepEqual(opening?.methods, { skillIds: [], capabilityIds: [] });
  assert.equal(resolution.effectiveGoal, effectiveGoal);
  assert.equal(resolution.taskIntent.operation, "lookup");
  assert.deepEqual(resolution.temporalScope?.provenance?.specification.window, window);
});

for (const [change, pointer, value] of [
  [{ count: "12" }, "count", 12],
  [{ relation: "current", through: "period_end" }, "relation", "past"],
  [{ includeCurrent: false }, "includeCurrent", true],
  [{ relation: "future" }, "relation", "past"],
] as const) test("only the diagnosed choice changes: " + JSON.stringify(change), async () => {
  const sibling = { ...interval, role: "下单", expression: "上月", window: { kind: "calendar", unit: "month", relation: "past" } };
  const original = { ...draft, timeRequirements: [sibling, { ...interval, role: "付款", window: { ...window, ...change } }] };
  let calls = 0;
  const { resolution } = await decideConversationWork(testDecisions, { completeWithRequestTelemetry: async request => {
    if (++calls === 1) return reply("resolve_conversation_turn", original);
    const correction = request.runtimeContext!.promptSections!.sections.find(s => s.key === "resolver.correction")!;
    const checkpoint = { ...JSON.parse(correction.content), revision: 1 };
    const path = "/timeRequirements/1/window/" + pointer;
    assert.deepEqual(checkpoint.candidate, original);
    assert.ok(checkpoint.diagnostics.some(d => d.pointer === path && d.allowedPaths.includes(d.path)));
    assert.ok(checkpoint.diagnostics.every(d => d.pointer.startsWith("/timeRequirements/1/window/") && !d.removable));
    for (const edit of [{ pointer: path, remove: true }, { pointer: "/timeRequirements/1", remove: true },
      { pointer: "/timeRequirements/1/window", value: window }, { pointer: "/timeRequirements", value: [] },
      { pointer: "/effectiveGoal", value: "changed" }])
      assert.throws(() => applyResolverFieldEdits(checkpoint, { edits: [edit] }));
    const args = { edits: [{ pointer: path, value }] };
    assert.ok(z.fromJSONSchema(request.tools[0].inputSchema as any).safeParse(args).success);
    return reply(request.tools[0].name, args);
  } }, async () => {}, input, [], context);
  assert.equal(calls, 2);
  assert.equal(resolution.effectiveGoal, input);
  assert.equal(resolution.temporalRoles?.[0]?.scope?.startInclusive, "2026-10-31T16:00:00.000Z");
  assert.equal(resolution.temporalRoles?.[1]?.scope?.startInclusive, "2025-12-31T16:00:00.000Z");
  assert.equal(resolution.temporalRoles?.[1]?.scope?.endExclusive, "through" in change ? "2026-12-31T16:00:00.000Z" : runtimeClock.anchorDateTimeIso);
});

for (const condition of [
  { ...interval, window: { ...window, count: 12001 } },
  { kind: "business_calendar", expression: "本财年" },
]) test("a capability gap cannot solicit a smaller scope, even on reopen: " + condition.expression, async () => {
  let calls = 0;
  const events: any[] = [];
  const proposal = { ...draft, timeRequirements: [condition] };
  const decide = () => decideConversationWork(testDecisions, { completeWithRequestTelemetry: async () => {
    calls++;
    return reply("resolve_conversation_turn", proposal);
  } }, async event => { events.push(event); }, input, [], context, undefined, [...events]);
  const missing = condition.kind === "business_calendar";
  const reason = missing ? "capability_unavailable" : "runtime_capacity";
  for (let i = 0; i < 2; i++) await assert.rejects(decide(), (e: any) =>
    e.details.reason === reason && e.details.planDiagnostics[0].stage === (missing ? "admission" : "compile"));
  assert.equal(calls, 1);
  const failure = events.find(e => e.type === "conversation.turn.resolution_rejected").data;
  assert.equal(failure.reason, reason);
  assert.deepEqual(failure.privateResolverDraft, proposal);
  assert.deepEqual(failure.fieldDiagnostics[0].allowedPaths, []);
});

test("a prior role retains its historical clock when only a peer changes", () => {
  const first = bindConversationChoice({ ...draft, timeRequirements: [interval, { kind: "recurring", expression: "每周一" },
    { ...interval, role: "下单" }, { ...interval, role: "付款" }] }, context, input, false);
  assert.ok(first.valid);
  const workset = { priorRuns: [{ runId: "A", position: 1, status: "completed", input }], runCount: 1,
    resolvedIntents: [{ runId: "A", resolution: first.resolution }], planCursors: [], failedBoundaries: [], resultCards: [], reusableArtifacts: [] };
  const revised = bindConversationChoice({ ...draft, relation: "correct_prior", scopeChanges: [{ dimension: "temporal" }],
    timeRequirements: [{ ...interval, expression: "本月截至现在", role: "付款", window: { ...window, count: 1 } }] },
    { ...context, conversationWorkingSet: workset as any, runtimeClock: createRuntimeClock(Date.parse("2027-01-07T01:23:45Z"), "Asia/Shanghai") },
    "付款日期改为本月截至现在", false);
  assert.ok(revised.valid);
  assert.deepEqual(revised.resolution.temporalScope, first.resolution.temporalScope);
  assert.deepEqual(revised.resolution.recurringTime, first.resolution.recurringTime);
  assert.deepEqual(revised.resolution.temporalRoles?.[0], first.resolution.temporalRoles?.[0]);
  assert.equal(revised.resolution.temporalRoles?.[1]?.scope?.endExclusive, "2027-01-07T01:23:45.000Z");
  assert.equal(revised.resolution.targetRunId, "A");
});

test("a relative decision cannot be submitted as invented fixed endpoints", () => {
  const { window: _, ...rest } = interval;
  const fabricated = [{ ...rest, startInclusive: "2026-01-01T00:00:00Z", endExclusive: "2026-12-29T00:00:00Z" }];
  const schema = (conversationTurnTool(context, input).inputSchema as any).properties.timeRequirements;
  assert.equal(z.fromJSONSchema(schema).safeParse(fabricated).success, false);
  const result = bindConversationChoice({ ...draft, timeRequirements: fabricated }, context, input, false);
  assert.ok(!result.valid && result.fieldDiagnostics?.[0]?.removable === false);
});

test("a time amendment repairs only its quantity, retaining the global window, recurrence and peer role", async t => {
  const database = new AppDatabase(":memory:");
  const workspaceRoot = await mkdtemp(join(tmpdir(), "resolver-time-amend-"));
  t.after(async () => { await database.close(); await rm(workspaceRoot, { recursive: true, force: true }); });
  let injected = false, turns = 0;
  const payment = { ...interval, role: "付款", expression: "付款改为最近两个月截至现在", window: { ...window, count: 0 } };
  const original = [interval, { kind: "recurring", expression: "每周一" }, { ...interval, role: "下单" }, { ...interval, role: "付款" }];
  const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database),
    workspaceRoot, timeZone: "Asia/Shanghai", clock: () => Date.parse(runtimeClock.anchorDateTimeIso),
    compiledPlan: singleStepTestPlanner, assessorFactory: approvingTestAssessor,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      const name = request.tools[0]?.name;
      if (name === "resolve_conversation_turn") return reply(name, { ...draft, evidenceStrategy: "none", timeRequirements: original });
      if (name === "submit_run_input_decision") {
        if (++turns === 1) return reply(name, { kind: "amend", explanation: payment.expression, timeRequirements: [payment] });
        const pointer = "/timeRequirements/0/window/count";
        assert.deepEqual((request.tools[0].inputSchema as any).properties.edits.items.properties.pointer.enum, [pointer]);
        return reply(name, { edits: [{ pointer, value: 2 }] });
      }
      if (!injected) {
        injected = true;
        await runs.submitInput("owner", request.runId, { requestId: "steer-payment", text: payment.expression });
      }
      return { content: "已更新付款范围。", finishReason: "stop", toolCalls: [] };
    } }),
  });
  const run = await runs.executeConversation("owner", input);
  const state = await new CanonicalRunStateRepository(database).get(run.id);
  const turn = state!.intent.turnResolution!;
  assert.equal(turns, 2);
  assert.equal(turn.temporalScope?.startInclusive, "2025-12-31T16:00:00.000Z");
  assert.equal(turn.recurringTime?.expression, "每周一");
  assert.deepEqual(turn.temporalRoles?.map(role => [role.role, role.scope?.startInclusive]),
    [["下单", "2025-12-31T16:00:00.000Z"], ["付款", "2026-10-31T16:00:00.000Z"]]);
});
