import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppDatabase } from "../src/storage/database.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { approvingTestAssessor, singleStepTestPlanner, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";
import type { ModelInvocation } from "../src/runtime/contracts.ts";
import { resolverCheckpointFromEvents } from "../src/runtime/resolver-repair.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";

test("an explicit calendar year is compiled once before planning", async () => {
  const directory = await mkdtemp(join(tmpdir(), "resolver-calendar-offsets-"));
  const database = new AppDatabase(":memory:");
  const goal = "查询2026年销售情况";
  let resolverCalls = 0, plannerCalls = 0;
  try {
    const service = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, workspaceRoot: directory, skills: new SkillService(database),
      timeZone: "Asia/Shanghai", clock: () => Date.parse("2026-12-07T06:21:00.095Z"),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (!request.runId.startsWith("conversation-turn:")) return { content: "已汇总。", finishReason: "stop", toolCalls: [] };
        resolverCalls++;
        if (resolverCalls === 1) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "intent", name: "resolve_conversation_turn", arguments: {
          mode: "execute", relation: "new_goal", inputs: [], effectiveGoal: goal,
          taskIntent: { fileRequests: [], operation: "lookup" },
          evidenceStrategy: "none", userConstraints: [],
          memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
          timeRequirements: [{ kind: 'interval', expression: "2026年", period: "2026" }],
        } }] };
        assert.fail("The complete civil-year decision should reach planning on the first attempt");
      } }),
      compiledPlan: () => ({ plan: async task => {
        plannerCalls++;
        const scope = task.canonicalState.intent.turnResolution!.temporalScope!;
        assert.equal(scope.startInclusive, "2025-12-31T16:00:00.000Z");
        assert.equal(scope.endExclusive, "2026-12-31T16:00:00.000Z");
        return singleStepTestPlanner().plan(task);
      } }), assessorFactory: () => approvingTestAssessor(),
    });
    const run = await service.executeConversation("owner", goal).catch(async error => { throw new Error(JSON.stringify((await service.events("owner", error.details.runId)).filter(e => /failed|rejected/.test(e.type))), { cause: error }); });
    assert.equal(run.status, "completed");
    assert.equal(resolverCalls, 1);
    assert.equal(plannerCalls, 1);
    const events = await service.events("owner", run.id);
    assert.deepEqual(events.filter(event => event.type === "conversation.turn.resolution_rejected"), []);
  } finally { await database.close(); await rm(directory, { recursive: true, force: true }); }
});

for (const reopen of [false, true]) test(`resolver field corrections preserve the candidate through execution (reopen=${reopen})`, async t => {
  const directory = await mkdtemp(join(tmpdir(), "resolver-continuity-"));
  const path = join(directory, "runtime.db");
  let database = new AppDatabase(path);
  const goal = "Summarize the supplied instrument observations for 2026年11月; preserve instrument A and source S.";
  const candidate = {
    mode: "execute", relation: "new_goal", inputs: [], effectiveGoal: goal,
    taskIntent: { fileRequests: [], operation: "analysis" },
    evidenceStrategy: "none", userConstraints: [{ op: "add", id: "u2" }], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
    timeRequirements: [{ kind: "calendar_day", expression: "2026年11月" }],
  };
  let resolverCalls = 0, plannerCalls = 0, executionCalls = 0;
  const requests: ModelInvocation[] = [];
  const createService = () => withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, workspaceRoot: directory, skills: new SkillService(database),
    timeZone: "Asia/Shanghai", clock: () => Date.parse("2026-12-06T12:00:00Z"), promptLayout: "history-prefix-v1",
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      if (request.runId.startsWith("conversation-turn:")) {
        requests.push(request); resolverCalls++;
        if (resolverCalls === 1) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "original", name: "resolve_conversation_turn", arguments: candidate }] };
        assert.equal(request.tools[0].name, "submit_conversation_turn_correction");
        const section = request.runtimeContext!.promptSections!.sections.find(s => s.key === "resolver.correction")!;
        const draft = JSON.parse(section.content);
        assert.deepEqual({ ...draft.candidate, timeRequirements: candidate.timeRequirements }, candidate);
        assert.deepEqual(draft.diagnostics.map((d: any) => d.pointer), ["/timeRequirements/0"]);
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `fix-${resolverCalls}`, name: "submit_conversation_turn_correction", arguments: {
          edits: [{ pointer: "/timeRequirements/0", value: { expression: "2026年11月", period: "2026-11", kind: reopen ? "invalid_kind_" + resolverCalls : "interval" } }],
        } }] };
      }
      executionCalls++;
      assert.match(request.runtimeContext!.content, /instrument A/);
      return { content: "Instrument A, source S: the supplied observation is 42 for 2026年11月.", finishReason: "stop", toolCalls: [] };
    } }),
    compiledPlan: () => ({ plan: async task => {
      plannerCalls++;
      const resolved = task.canonicalState.intent.turnResolution!;
      assert.equal(resolved.effectiveGoal, goal);
      assert.deepEqual(resolved.userConstraints, ["preserve instrument A and source S"]);
      assert.equal(resolved.temporalScope!.expression, "2026年11月");
      assert.equal(resolved.temporalScope!.startInclusive, "2026-10-31T16:00:00.000Z");
      assert.equal(resolved.temporalScope!.endExclusive, "2026-11-30T16:00:00.000Z");
      return singleStepTestPlanner().plan(task);
    } }), assessorFactory: () => approvingTestAssessor(),
  });
  try {
    let service = createService();
    const run = await service.executeConversation("owner", goal).catch(error => service.get("owner", error.details.runId));
    if (reopen) {
      assert.equal(run.status, "failed");
      assert.equal(await service.currentHumanLoop("owner", run.id), undefined);
      await database.close(); database = new AppDatabase(path); service = createService();
      const rows = await database.prepare("SELECT type,payload_json FROM run_events WHERE run_id=? ORDER BY seq").all(run.id) as any[];
      const events = rows.map(row => ({ type: row.type, data: JSON.parse(row.payload_json) }));
      const rejected = events.filter(e => e.type === "conversation.turn.resolution_rejected").at(-1)!;
      assert.ok(resolverCheckpointFromEvents(events, rejected.data.resolverBasis));
      assert.equal(resolverCheckpointFromEvents(events, "changed-authority"), undefined);
      assert.equal((await service.get("owner", run.id)).status, "failed");
      assert.equal(resolverCalls, 2);
      assert.equal(plannerCalls, 0);
      assert.equal(executionCalls, 0);
      return;
    }
    assert.equal(run.status, "completed", JSON.stringify((await service.events("owner", run.id)).filter(e => /failed/.test(e.type))));
    assert.match(run.output!, /42/);
    assert.equal(resolverCalls, 2); assert.equal(plannerCalls, 1); assert.equal(executionCalls, 1);
    const events = await service.events("owner", run.id);
    assert.ok(events.every(event => !Object.hasOwn(event.data, "privateResolverDraft")));
    if (!reopen) assert.equal(await service.currentHumanLoop("owner", run.id), undefined);
    const prefixes = requests.map(r => r.systemPromptSections!.sections.filter(s => s.stability === "stable"));
    for (const prefix of prefixes) assert.deepEqual(prefix, prefixes[0]);
    if (!reopen) {
      const wires: any[] = [];
      t.mock.method(globalThis, "fetch", async (url: unknown, init: RequestInit) => {
        wires.push(JSON.parse(String(init.body)));
        return Response.json(String(url).includes("responses") ? { status: "completed", output_text: "fixture" }
          : { choices: [{ finish_reason: "stop", message: { content: "fixture" } }] });
      });
      for (const layout of ["stable-prefix-v1", "history-prefix-v1"] as const) for (const Model of [OpenAICompatibleModel, ResponsesModel]) {
        const adapter = new Model({ baseUrl: "https://resolver-continuity.example.test/v1", apiKey: "fixture", model: "fixture",
          contextWindowTokens: 128000, maxOutputTokens: 4096, maxAttempts: 1, promptLayout: layout });
        for (const request of requests) await adapter.complete({ ...request, promptLayout: layout });
        const [first, second] = wires.slice(-2);
        const isResponses = Model === ResponsesModel;
        const items = second.input ?? second.messages;
        const firstHead = isResponses ? first.instructions : first.messages[0].content;
        const secondHead = isResponses ? second.instructions : second.messages[0].content;
        const stable = requests[1].systemPromptSections!.sections.filter(s => s.stability === "stable").map(s => s.content).join("\n");
        const stableEnd = firstHead.indexOf(stable) + stable.length;
        assert.ok(stableEnd >= stable.length);
        assert.equal(secondHead.slice(0, stableEnd), firstHead.slice(0, stableEnd));
        assert.doesNotMatch(firstHead.slice(0, stableEnd), /resolverDraft|candidateRevision|calendar_month alignment/);
        if (layout === "history-prefix-v1") assert.equal(secondHead, firstHead);
        assert.equal((second.tools[0].function ?? second.tools[0]).name, "submit_conversation_turn_correction");
        assert.match(JSON.stringify(second), /resolverDraft/);
        if (layout === "history-prefix-v1") {
          assert.ok(["system", "developer"].includes(items.at(-1).role));
          assert.match(JSON.stringify(items.at(-1)), /resolverDraft/);
        }
      }
    }
  } finally { await database.close(); await rm(directory, { recursive: true, force: true }); }
});
