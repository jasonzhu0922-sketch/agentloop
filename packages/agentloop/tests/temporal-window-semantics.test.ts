import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { createRuntimeClock, compileResolverTemporalScope, resolverFixedPeriodChoices, TemporalScopeFieldError } from "../src/runtime/runtime-clock.ts";
import { TEMPORAL_WINDOW_SCHEMA } from "../src/shared/temporal-window.ts";
import { conversationTurnTool } from "../src/runtime/resolver-binding.ts";
import { parseResolverTimeRequirements } from "../src/runtime/resolver-time-requirements.ts";

const clock = createRuntimeClock(Date.parse("2026-12-27T06:15:36.847Z"), "Asia/Shanghai");
const schema = z.fromJSONSchema(TEMPORAL_WINDOW_SCHEMA as any);
const scope = (window: unknown, reference = clock) => compileResolverTemporalScope({ expression: "selected condition", window }, reference);

for (const [window, start, end] of [
  [{ kind: "calendar", unit: "month", relation: "past", count: 3 }, "2026-08-31T16:00:00.000Z", "2026-11-30T16:00:00.000Z"],
  [{ kind: "calendar", unit: "month", relation: "past", count: 5, includeCurrent: true, through: "period_end" }, "2026-07-31T16:00:00.000Z", "2026-12-31T16:00:00.000Z"],
  [{ kind: "calendar", unit: "month", relation: "current", count: 5, includeCurrent: true, through: "now" }, "2026-07-31T16:00:00.000Z", clock.anchorDateTimeIso],
  [{ kind: "calendar", unit: "week", count: 2, through: "now" }, "2026-12-13T16:00:00.000Z", clock.anchorDateTimeIso],
  [{ kind: "calendar", unit: "week", relation: "past", count: 2, through: "now" }, "2026-12-13T16:00:00.000Z", clock.anchorDateTimeIso],
  [{ kind: "calendar", unit: "quarter", relation: "past", count: 2, includeCurrent: true, through: "now" }, "2026-06-30T16:00:00.000Z", clock.anchorDateTimeIso],
  [{ kind: "calendar", unit: "year", relation: "past", count: 2, through: "now" }, "2024-12-31T16:00:00.000Z", clock.anchorDateTimeIso],
  [{ kind: "duration", unit: "hour", direction: "past", count: 72 }, "2026-12-24T06:15:36.847Z", clock.anchorDateTimeIso],
  [{ kind: "calendar", unit: "day", relation: "future", count: 3, includeCurrent: true }, "2026-12-26T16:00:00.000Z", "2026-12-29T16:00:00.000Z"],
  [{ kind: "calendar", unit: "day", relation: "future", count: 3 }, "2026-12-27T16:00:00.000Z", "2026-12-30T16:00:00.000Z"],
  [{ kind: "calendar", unit: "day", relation: "past", count: 3 }, "2026-12-23T16:00:00.000Z", "2026-12-26T16:00:00.000Z"],
  [{ kind: "calendar", unit: "day", relation: "past", count: 3, includeCurrent: true }, "2026-12-24T16:00:00.000Z", "2026-12-27T16:00:00.000Z"],
  [{ kind: "calendar", unit: "month", relation: "past" }, "2026-10-31T16:00:00.000Z", "2026-11-30T16:00:00.000Z"],
  [{ kind: "calendar", unit: "year", relation: "current", through: "now" }, "2025-12-31T16:00:00.000Z", clock.anchorDateTimeIso],
  [{ kind: "calendar", unit: "year", relation: "current", through: "period_end" }, "2025-12-31T16:00:00.000Z", "2026-12-31T16:00:00.000Z"],
  [{ kind: "duration", unit: "hour", direction: "future", count: 2 }, clock.anchorDateTimeIso, "2026-12-27T08:15:36.847Z"],
  [{ kind: "duration", unit: "hour", direction: "past" }, "2026-12-27T05:15:36.847Z", clock.anchorDateTimeIso],
] as const) test("Runtime computes boundaries from semantic choices: " + JSON.stringify(window), () => {
  assert.equal(schema.safeParse(window).success, true);
  const compiled = scope(window);
  assert.equal(compiled.startInclusive, start);
  assert.equal(compiled.endExclusive, end);
  assert.deepEqual(compiled.provenance?.specification.window, window);
});

test("civil future windows preserve DST and leap-year anniversaries", () => {
  const dst = createRuntimeClock(Date.parse("2026-03-07T17:00:00Z"), "America/New_York");
  for (const window of [
    { kind: "calendar", unit: "day", relation: "future", count: 3, includeCurrent: true },
    { kind: "duration", unit: "day", direction: "future", count: 3, anchor: "today_start" },
  ]) {
    const result = scope(window, dst);
    assert.equal(result.startInclusive, "2026-03-07T05:00:00.000Z");
    assert.equal(result.endExclusive, "2026-03-10T04:00:00.000Z");
  }
  const leap = createRuntimeClock(Date.parse("2024-02-29T10:05:00Z"), "Asia/Shanghai");
  assert.equal(scope({ kind: "duration", direction: "future", unit: "year" }, leap).endExclusive, "2025-02-28T10:05:00.000Z");
});

test("model window contract removes computed operands and defaults deterministic quantities", () => {
  assert.equal("offset" in TEMPORAL_WINDOW_SCHEMA.properties, false);
  assert.equal("end" in TEMPORAL_WINDOW_SCHEMA.properties, false);
  for (const old of [
    { kind: "calendar", unit: "day", count: 3, offset: 2, end: "period_end" },
    { kind: "rolling", unit: "day", count: 3, end: "day_end" },
    { kind: "calendar", unit: "day", relation: "future", offset: 2 },
    { kind: "calendar", unit: "year", relation: "current", through: "period_end", count: 2 },
    { kind: "duration", unit: "hour", direction: "future", anchor: "today_end" },
  ]) {
    assert.equal(schema.safeParse(old).success, false);
    assert.throws(() => scope(old), TemporalScopeFieldError);
  }
});

test("semantic counts do not inherit legacy offset limits and empty civil windows never widen", () => {
  assert.equal(scope({ kind: "calendar", relation: "future", unit: "quarter", count: 1001 }).endExclusive, "2277-03-31T16:00:00.000Z");
  const midnight = createRuntimeClock(Date.parse("2026-01-01T00:00:00Z"), "UTC");
  const result = parseResolverTimeRequirements([{ kind: "interval", expression: "today",
    window: { kind: "calendar", relation: "current", unit: "day", through: "now" } }], midnight);
  assert.deepEqual(result.requirements, []);
  assert.equal(result.diagnostics[0].pointer, "/timeRequirements/0/window");
  assert.equal(result.diagnostics[0].stage, "compile");
  assert.deepEqual(result.diagnostics[0].allowedPaths, []);
});

test("fixed civil choices come from complete source literals rather than the Run clock", () => {
  assert.deepEqual(resolverFixedPeriodChoices(["未来三天，上海宝山的天气变化情况"]), []);
  assert.deepEqual(resolverFixedPeriodChoices(["查询2026 年10月、2026-Q4和2024-02-29的数据"]), ["2024-02-29", "2026-10", "2026-Q4"]);
  assert.deepEqual(resolverFixedPeriodChoices(["2026-13和2023-02-29"]), []);
  const context = { sources: [], visibleDirectories: [], submissionRunIds: {}, runtimeClock: clock };
  const relative: any = conversationTurnTool(context, "未来三天").inputSchema;
  assert.equal(relative.properties.timeRequirements.items.properties.period, undefined);
  const fixed: any = conversationTurnTool(context, "查询2026年10月").inputSchema;
  assert.deepEqual(fixed.properties.timeRequirements.items.properties.period.enum, ["2026-10"]);
  const fabricated = parseResolverTimeRequirements([{ kind: "interval", expression: "未来三天", period: "2026-12-27" }], clock, [], false, []);
  assert.deepEqual(fabricated.requirements, []);
  assert.equal(fabricated.diagnostics.length, 1);
});
