import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunService } from "../src/runtime/run-service.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import type { ModelAdapter } from "../src/runtime/contracts.ts";
import { approvingTestAssessor, singleStepTestPlanner, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

const query = "帮我查一下乌鲁木齐后面三天的天气情况";
const interval = { startInclusive: "2026-12-19T16:00:00.000Z", endExclusive: "2026-12-22T16:00:00.000Z" };
const fixtures = [
  ["2026-12-19", "雨"], ["2026-12-20", "晴"], ["2026-12-21", "多云"], ["2026-12-22", "小雪"], ["2026-12-23", "阴"],
];

test("recorded Urumqi request uses one Resolver turn and applies the persisted range to the weather read", async t => {
  const database = new AppDatabase(":memory:");
  const root = await mkdtemp(join(tmpdir(), "resolver-weather-time-"));
  t.after(async () => { await database.close(); await rm(root, { recursive: true, force: true }); });
  let resolverCalls = 0, toolCalls = 0, deliveries = 0;
  const service = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
    database, workspaceRoot: root, skills: new SkillService(database),
    clock: () => Date.parse("2026-12-19T13:22:36.775Z"), timeZone: "Asia/Shanghai", promptLayout: "history-prefix-v1",
    tools: [{
      name: "weather_read", description: "Read local daily forecasts for Urumqi.", effect: "read", executionMode: "parallel",
      capabilities: [{ id: "weather.forecast.read", category: "read", label: "Read weather forecasts" }],
      inputSchema: { type: "object", additionalProperties: false, required: ["startInclusive", "endExclusive"],
        properties: { startInclusive: { type: "string" }, endExclusive: { type: "string" } } },
      parse: value => value,
      execute: async (context, value) => {
        toolCalls++;
        const adopted = context.temporalContext?.temporalScope;
        assert.deepEqual(value, interval);
        assert.equal(adopted?.startInclusive, interval.startInclusive);
        assert.equal(adopted?.endExclusive, interval.endExclusive);
        const rows = fixtures.filter(([date]) => {
          const time = Date.parse(date + "T00:00:00+08:00");
          return Date.parse(adopted.startInclusive) <= time && time < Date.parse(adopted.endExclusive);
        });
        return { status: "succeeded", rows, temporalCoverage: { ...interval, timeZone: adopted.timeZone, complete: true } };
      },
    }],
    compiledPlan: singleStepTestPlanner, assessmentMode: "advisory",
    assessorFactory: () => ({ assess: async evidence => {
      deliveries++;
      assert.match(evidence.evidence.candidateOutput, /20日晴、21日多云、22日小雪/);
      assert.equal(evidence.canonicalState.intent.turnResolution?.temporalScope?.endExclusive, interval.endExclusive);
      return approvingTestAssessor().assess(evidence);
    } }),
    modelFactory: (): ModelAdapter => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      if (request.runId.startsWith("conversation-turn:")) {
        resolverCalls++;
        assert.equal(request.tools[0]?.name, "resolve_conversation_turn");
        return { content: "", finishReason: "tool_calls", toolCalls: [{
          id: "interpret-weather", name: "resolve_conversation_turn", arguments: {
            mode: "execute", relation: "new_goal", inputs: [], effectiveGoal: query,
            taskIntent: { fileRequests: [], operation: "lookup" }, evidenceStrategy: "source_grounded",
            requiredCapabilityReferences: [], userConstraints: [], memoryAction: "none", memoryIntents: [],
            timeRequirements: [{ kind: "interval", expression: "从明天起连续三个本地自然日",
              window: { kind: "calendar", unit: "day", offset: 3, count: 3, end: "period_end" } }],
          },
        }] };
      }
      assert.ok(request.systemPrompt.includes(interval.startInclusive) || request.runtimeContext?.content.includes(interval.startInclusive));
      assert.ok(request.systemPrompt.includes(interval.endExclusive) || request.runtimeContext?.content.includes(interval.endExclusive));
      assert.equal(request.tools.some(tool => tool.name === "resolve_temporal_scope"), false);
      const observed = request.messages.find(message => message.role === "tool" && message.name === "weather_read");
      if (!observed) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "forecast", name: "weather_read", arguments: interval }] };
      assert.match(observed.content, /2026-12-20.*2026-12-21.*2026-12-22/s);
      assert.doesNotMatch(observed.content, /2026-12-23/);
      return { content: "乌鲁木齐12月20日晴、21日多云、22日小雪。", finishReason: "stop", toolCalls: [] };
    } }),
  });
  const run = await service.executeConversation("owner", query);
  assert.equal(run.status, "completed");
  assert.match(run.output!, /20日晴、21日多云、22日小雪/);
  assert.deepEqual([resolverCalls, toolCalls, deliveries], [1, 1, 1]);
  const events = await service.events("owner", run.id);
  assert.ok(!events.some(event => event.type === "conversation.turn.resolution_rejected"));
  const adopted = events.find(event => event.type === "conversation.turn.resolved")?.data.temporalScope as Record<string, unknown>;
  assert.equal(adopted.startInclusive, interval.startInclusive);
  assert.equal(adopted.endExclusive, interval.endExclusive);
  assert.ok(events.some(event => event.type === "tool.result_committed" && event.data.toolName === "weather_read"));
});
