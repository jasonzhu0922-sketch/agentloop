import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AppDatabase } from "../src/storage/database.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import { approvingTestAssessor, singleStepTestPlanner, TEST_MODEL_LIMITS, conversationDecisionResponse, conversationDecisionToolName } from "./runtime-test-helpers.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { createRuntimeClock } from "../src/runtime/runtime-clock.ts";
import { parseResolverTimeRequirements, prepareResolverTimeRequirements, RESOLVER_TIME_REQUIREMENTS_SCHEMA } from "../src/runtime/resolver-time-requirements.ts";
import { applyResolverFieldEdits, resolverCheckpointFromEvents, resolverCorrectionTool } from "../src/runtime/resolver-repair.ts";

const clock = createRuntimeClock(Date.parse("2026-12-27T06:15:36.847Z"), "Asia/Shanghai");
const future = { kind: "interval", expression: "未来三天", window: {
  kind: "calendar", unit: "day", count: 3, relation: "future", includeCurrent: true,
} };

// Sanitized 83d3c2b6: both attempts retained an empty optional target selection.
// Runtime must point at that operand, rather than invite replacing the period.
for (const spec of [
  { period: "2026-12-27" },
  { window: { kind: "duration", direction: "past", unit: "day", count: 3, anchor: "today_end" } },
  { window: future.window },
]) test("empty temporal targets diagnose only the target selection: " + JSON.stringify(spec), () => {
  const condition = { kind: "interval", expression: "未来三天，即2026年12月27日至29日", role: "天气查询", targetIds: [], ...spec };
  const candidate = { effectiveGoal: "查询上海宝山区未来三天的天气变化情况。", timeRequirements: [condition] };
  const parsed = parseResolverTimeRequirements(candidate.timeRequirements, clock, []);
  assert.deepEqual(parsed.requirements, []);
  assert.deepEqual(parsed.diagnostics.map(d => d.pointer), ["/timeRequirements/0/targetIds"]);
  const draft = { revision: 1, basis: "current-user", candidate, diagnostics: parsed.diagnostics };
  const restored = resolverCheckpointFromEvents([{ type: "conversation.turn.resolution_rejected",
    data: { privateResolverDraft: candidate, candidateRevision: 1, resolverBasis: draft.basis, fieldDiagnostics: parsed.diagnostics },
  }], draft.basis)!;
  const correction = { edits: [{ pointer: parsed.diagnostics[0].pointer, remove: true }] };
  const schema = resolverCorrectionTool(restored, { type: "object", properties: { timeRequirements: RESOLVER_TIME_REQUIREMENTS_SCHEMA } }).inputSchema;
  assert.equal(z.fromJSONSchema(schema as any).safeParse(correction).success, true);
  const repaired = applyResolverFieldEdits(restored, correction) as typeof candidate;
  const { targetIds, ...retained } = condition;
  assert.deepEqual(repaired, { ...candidate, timeRequirements: [retained] });
  assert.deepEqual(parseResolverTimeRequirements(repaired.timeRequirements, clock, []).diagnostics, []);
  assert.throws(() => applyResolverFieldEdits(draft, { edits: [{ pointer: "/timeRequirements/0", remove: true }] }), /undeclared/);
});

test("future interval survives target repair and compiles from the frozen Run clock", () => {
  const condition = { ...future, targetIds: [] };
  const parsed = parseResolverTimeRequirements([condition], clock);
  const draft = { revision: 1, basis: "user", candidate: { timeRequirements: [condition] }, diagnostics: parsed.diagnostics };
  const repaired = applyResolverFieldEdits(draft, { edits: [{ pointer: "/timeRequirements/0/targetIds", remove: true }] }) as { timeRequirements: unknown[] };
  const next = parseResolverTimeRequirements(repaired.timeRequirements, clock);
  assert.deepEqual(next.diagnostics, []);
  const prepared = prepareResolverTimeRequirements(next.requirements);
  assert.equal(prepared.temporalScope?.startInclusive, "2026-12-26T16:00:00.000Z");
  assert.equal(prepared.temporalScope?.endExclusive, "2026-12-29T16:00:00.000Z");
});

test("repairing temporal targets still checks the interval before accepting it", () => {
  const candidate = { timeRequirements: [{ ...future, targetIds: [], window: {} }] };
  const parsed = parseResolverTimeRequirements(candidate.timeRequirements, clock);
  assert.deepEqual(parsed.requirements, []);
  assert.deepEqual(parsed.diagnostics.map(d => d.pointer), ["/timeRequirements/0/targetIds"]);
  const repaired = applyResolverFieldEdits({ revision: 1, basis: "user", candidate, diagnostics: parsed.diagnostics },
    { edits: [{ pointer: "/timeRequirements/0/targetIds", remove: true }] }) as typeof candidate;
  const next = parseResolverTimeRequirements(repaired.timeRequirements, clock);
  assert.deepEqual(next.requirements, []);
  assert.deepEqual(next.diagnostics.map(d => d.pointer), ["/timeRequirements/0"]);
});

test("output selections bind Runtime identities and preserve valid sibling time conditions", () => {
  for (const outputIndexes of [[], [2], [0, 0], ["a"], [-1]]) {
    const parsed = parseResolverTimeRequirements([{ ...future, outputIndexes }, { kind: "recurring", expression: "每周一", role: "通知" }], clock, ["a", "b"]);
    assert.deepEqual(parsed.diagnostics.map(d => d.pointer), ["/timeRequirements/0/outputIndexes"]);
    assert.equal(parsed.requirements.length, 1);
    assert.equal(parsed.requirements[0].kind, "recurring");
  }
  const selected = parseResolverTimeRequirements([{ ...future, outputIndexes: [0] }], clock, ["a", "b"]);
  assert.deepEqual(selected.diagnostics, []);
  assert.deepEqual(prepareResolverTimeRequirements(selected.requirements).temporalScope?.targetIds, ["a"]);
  const retired = parseResolverTimeRequirements([{ ...future, targetIds: ["a"] }], clock, ["a", "b"]);
  assert.deepEqual(retired.requirements, []);
  assert.equal(retired.diagnostics[0].code, "UNKNOWN_TIME_FIELD");
});

for (const repair of [false, true]) test("RunService binds the future interval once" + (repair ? " after a selector edit" : " on first decision"), async t => {
  const workspace = await mkdtemp(join(tmpdir(), "forecast-targets-"));
  const database = new AppDatabase(":memory:");
  t.after(async () => { await database.close(); await rm(workspace, { recursive: true, force: true }); });
  let calls = 0, plans = 0;
  const input = "未来三天，上海宝山的天气变化情况";
  const candidate = { mode: "execute", relation: "new_goal", inputs: [], effectiveGoal: input,
    taskIntent: { fileRequests: [], operation: "lookup" }, evidenceStrategy: "source_grounded",
    memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
    timeRequirements: [{ ...future, ...(repair ? { targetIds: [] } : {}) }],
  };
  const runs = withPlanFixture({ database, skills: new SkillService(database), workspaceRoot: workspace,
    decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
    promptLayout: "history-prefix-v2", timeZone: "Asia/Shanghai", clock: () => Date.parse(clock.anchorDateTimeIso),
    assessorFactory: approvingTestAssessor,
    compiledPlan: () => ({ plan: async task => {
      plans++;
      const resolution = task.canonicalState.intent.turnResolution!;
      assert.equal(resolution.effectiveGoal, input);
      assert.equal(resolution.temporalScope?.startInclusive, "2026-12-26T16:00:00.000Z");
      assert.equal(resolution.temporalScope?.endExclusive, "2026-12-29T16:00:00.000Z");
      assert.deepEqual(resolution.taskIntent.deliverables.map(item => item.surface), ["conversation"]);
      return singleStepTestPlanner().plan(task);
    } }),
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      if (!request.runId.startsWith("conversation-turn:")) return { content: "fixture result", finishReason: "stop", toolCalls: [] };
      calls++;
      const response = (arguments_: unknown, name: string) => ({
        content: "", finishReason: "tool_calls" as const, toolCalls: [{ id: "resolver", name, arguments: arguments_ }],
      });
      if (calls === 1) return conversationDecisionResponse(request, response(candidate, conversationDecisionToolName(request)));
      const draft = JSON.parse(request.runtimeContext!.promptSections!.sections.find(section => section.key === "resolver.correction")!.content);
      assert.deepEqual(draft.diagnostics.map((d: any) => d.pointer), ["/timeRequirements/0/targetIds"]);
      const correction = { edits: [{ pointer: "/timeRequirements/0/targetIds", remove: true }] };
      assert.equal(z.fromJSONSchema(request.tools[0].inputSchema as any).safeParse(correction).success, true);
      return response(correction, request.tools[0].name);
    } }),
  });
  const run = await runs.executeConversation("owner", input).catch(async error => {
    const events = await runs.events("owner", error.details.runId);
    assert.fail(JSON.stringify(events.filter(event => event.type === "run.failed").map(event => event.data)));
  });
  assert.equal(run.status, "completed");
  assert.equal(calls, repair ? 2 : 1);
  assert.equal(plans, 1);
  assert.equal(await runs.currentHumanLoop("owner", run.id), undefined);
});
