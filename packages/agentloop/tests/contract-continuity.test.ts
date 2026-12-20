import { deriveDecisionWorkingSet } from "../src/runtime/decision-working-set.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { TemporalScopeFieldError, createRuntimeClock, resolveTemporalScope, reviseTemporalScope, parseResolvedTemporalScope, withRuntimeClock } from "../src/runtime/runtime-clock.ts";
import { resolverRepairMessages } from "../src/runtime/resolver-repair.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import { createRuntimeObservation } from "../src/runtime/observation-identity.ts";
import { jsonQueryReadState, deriveJsonReadCoverage } from "../src/runtime/json-read-state.ts";

const clock = createRuntimeClock(Date.parse("2026-12-04T10:00:00Z"), "Asia/Shanghai");
const scope = (expression: string, alignment: string, rest: object, reference = clock) => resolveTemporalScope({ expression, basis: "runtime_clock", alignment, ...rest }, reference, [expression]);

test("calendar years, quarters and rolling years are distinct at leap/year boundaries", () => {
  assert.equal(scope("今年", "calendar_year", { startPeriodOffset: 0, endAtReferenceInstant: true }).startInclusive, "2025-12-31T16:00:00.000Z");
  assert.throws(() => scope("今年", "calendar_month", { startMonthOffset: 0, endAtReferenceInstant: true }), /requires calendar_year/);
  assert.throws(() => scope("this year", "calendar_day", { startDayOffset: 0, endDayOffset: 1 }), /requires calendar_year/);
  const leap = createRuntimeClock(Date.parse("2024-02-29T12:00:00Z"), "Asia/Shanghai");
  assert.equal(scope("rolling year", "rolling_year", {}, leap).startInclusive, "2023-02-28T12:00:00.000Z");
  const natural = scope("current year", "calendar_year", { startPeriodOffset: 0, endPeriodOffset: 1 }, leap);
  assert.equal(natural.startInclusive, "2023-12-31T16:00:00.000Z");
  assert.equal(natural.endExclusive, "2024-12-31T16:00:00.000Z");
  const rollingGap = scope("rolling year", "rolling_year", {}, createRuntimeClock(Date.parse("2027-03-08T07:30:00Z"), "America/New_York"));
  assert.equal(rollingGap.startInclusive, "2026-03-08T07:30:00.000Z", "missing 02:30 local anniversary shifts forward through the DST gap");
  const rollingFold = scope("rolling year", "rolling_year", {}, createRuntimeClock(Date.parse("2027-11-01T05:30:00Z"), "America/New_York"));
  assert.equal(rollingFold.startInclusive, "2026-11-01T05:30:00.000Z", "ambiguous 01:30 local anniversary selects the earlier fold");
  assert.equal(scope("previous quarter", "calendar_quarter", { startPeriodOffset: -1, endPeriodOffset: 0 }, createRuntimeClock(Date.parse("2026-01-01T01:00:00Z"), "Asia/Shanghai")).startInclusive, "2025-09-30T16:00:00.000Z");
  assert.equal(scope("next quarter", "calendar_quarter", { startPeriodOffset: 1, endPeriodOffset: 2 }).startInclusive, "2026-12-31T16:00:00.000Z");
});

test("day/month compatibility preserves DST, month end and explicit historical/domain intervals", () => {
  const dst = createRuntimeClock(Date.parse("2026-03-08T16:00:00Z"), "America/New_York");
  const day = scope("today", "calendar_day", { startDayOffset: 0, endDayOffset: 1 }, dst);
  assert.equal(Date.parse(day.endExclusive) - Date.parse(day.startInclusive), 23 * 3600000);
  const fall = scope("today", "calendar_day", { startDayOffset: 0, endDayOffset: 1 }, createRuntimeClock(Date.parse("2026-11-01T17:00:00Z"), "America/New_York"));
  assert.equal(Date.parse(fall.endExclusive) - Date.parse(fall.startInclusive), 25 * 3600000);
  const month = scope("month", "calendar_month", { startMonthOffset: -1, endMonthOffset: 0 }, createRuntimeClock(Date.parse("2024-03-31T10:00:00Z"), "Asia/Kathmandu"));
  assert.equal(month.startInclusive, "2024-01-31T18:15:00.000Z");
  assert.equal(month.endExclusive, "2024-02-29T18:15:00.000Z");
  const explicit = resolveTemporalScope({ expression: "fiscal interval", basis: "user_explicit", timeZone: "UTC", startInclusive: "2024-04-01T00:00:00Z", endExclusive: "2025-04-01T00:00:00Z" }, clock, ["Use the authorized fiscal interval"]);
  assert.equal(explicit.provenance?.authority, "derived_interpretation");
  assert.equal(explicit.startInclusive, "2024-04-01T00:00:00.000Z");
  assert.throws(() => resolveTemporalScope({ expression: "dated interval", basis: "user_explicit", startInclusive: "2024-02-30T00:00:00Z", endExclusive: "2025-01-01T00:00:00Z" }, clock, ["dated interval"]), (error: unknown) => {
    assert.ok(error instanceof TemporalScopeFieldError);
    assert.deepEqual(error.diagnostics.map(diagnostic => diagnostic.path), ["temporalScope.startInclusive"]);
    return true;
  });
});

test("scope corrections preserve immutable clock and prior interpretations across reconstruction", () => {
  const old = { expression: "今年", basis: "runtime_clock" as const, timeZone: clock.timeZone, anchorDateTimeIso: clock.anchorDateTimeIso, alignment: "calendar_month" as const, startInclusive: "2026-11-30T16:00:00.000Z", endExclusive: clock.anchorDateTimeIso };
  const saved = JSON.stringify(old);
  const revision = { expectedVersion: 1, reason: "The derived unit conflicts with the quoted calendar unit", evidenceRefs: ["user-quote"], scope: { expression: "今年", basis: "runtime_clock", alignment: "calendar_year", startPeriodOffset: 0, endAtReferenceInstant: true } };
  const corrected = reviseTemporalScope(parseResolvedTemporalScope(JSON.parse(saved)), revision, clock, ["今年"]);
  assert.equal(corrected.anchorDateTimeIso, old.anchorDateTimeIso);
  assert.equal(corrected.interpretationVersion, 2);
  assert.equal(corrected.corrections?.[0]?.rangeChanged, true);
  assert.deepEqual(corrected.corrections?.[0]?.previous, old);
  assert.equal(JSON.stringify(old), saved);
  assert.throws(() => reviseTemporalScope(corrected, revision, clock, ["今年"]), /stale/);
  const equivalent = reviseTemporalScope(corrected, { ...revision, expectedVersion: 2, reason: "Clarify the same interval" }, clock, ["今年"]);
  assert.equal(equivalent.corrections?.at(-1)?.rangeChanged, false);
  assert.equal(parseResolvedTemporalScope(JSON.parse(JSON.stringify(equivalent)))?.interpretationVersion, 3);
  assert.match(withRuntimeClock({ runId: "fixture", phase: "planning", systemPrompt: "Plan", tools: [], messages: [] }, clock, equivalent).systemPrompt, /semantics="derived-not-user-quote"/);
});

test("paged read state distinguishes final-window values from whole-source coverage", () => {
  const observation = (offset: number, count: number, version = "a".repeat(64), permission = "scope-a") => {
    const body = { schema: "agentloop.jsonRead/v1", path: "neutral.json", sha256: version, queries: [{ found: true, sourcePointer: "/items", resultPointer: "/queries/0/value", offset, returned: count, totalItems: 12, nextOffset: offset + count === 12 ? null : offset + count, complete: false, value: Array.from({ length: count }, (_, i) => offset + i) }] };
    const runtimeObservation = createRuntimeObservation({ capability: "file.read", recipeVersion: "v1", implementationVersion: "v1", arguments: { offset, count }, dependencies: [{ path: "neutral.json", sha256: version, bytes: 100 }], sourceScope: { permission } }, body, [{ role: "value", pointer: "/queries" }]);
    return { position: offset, toolCallId: `page-${offset}-${version}`, name: "computer_read_file", content: JSON.stringify(body), isError: false, runtimeObservation,
      executionOutcome: { invocationStatus: "completed" as const, operationStatus: "succeeded" as const } };
  };
  const last = JSON.parse(observation(8, 4).content).queries[0];
  assert.deepEqual(jsonQueryReadState(last), { schema: "agentloop.jsonQueryReadState/v1", valuesComplete: true, itemRange: { start: 8, end: 12 }, hasMore: false, sourceComplete: false });
  assert.equal(jsonQueryReadState({ ...last, valueOmitted: true }).valuesComplete, false);
  const pages = [observation(0, 8), observation(8, 4)];
  const merged = deriveJsonReadCoverage(pages);
  assert.deepEqual(merged[0]!.ranges, [{ start: 0, end: 12 }]); assert.equal(merged[0]!.sourceCovered, true);
  const repeated = deriveJsonReadCoverage([...pages, ...Array.from({ length: 160 }, (_, index) => ({ ...pages[0]!, toolCallId: `repeat-${index}` }))]);
  assert.equal(repeated[0]!.toolCallIds.length, 2, "repeated identical observations do not expand the coverage view");
  const workingSet = deriveDecisionWorkingSet({ runId: "coverage", messages: [], records: { observations: pages,
    checkpoints: pages.map((page, index) => ({ position: index * 2, content: "", toolCalls: [{ id: page.toolCallId, name: page.name, arguments: {} }], basis: { identity: { runId: "coverage", planId: "plan", stepId: "step" }, toolEffects: { computer_read_file: "read" } } as any })) } });
  assert.equal(workingSet.view.jsonReadCoverage?.[0]?.sourceCovered, true, "the ordinary execution/recovery projection receives the same derived coverage");
  const splitScopes = deriveDecisionWorkingSet({ runId: "coverage", messages: [], records: { observations: pages,
    checkpoints: pages.map((page, index) => ({ position: index * 2, content: "", toolCalls: [{ id: page.toolCallId, name: page.name, arguments: {} }], basis: { identity: { runId: "coverage", planId: "plan", stepId: `leaf-${index}` }, toolEffects: { computer_read_file: "read" } } as any })) } });
  assert.equal(splitScopes.view.jsonReadCoverage?.length, 2);
  assert.ok(splitScopes.view.jsonReadCoverage?.every(coverage => !coverage.sourceCovered), "legacy transcripts never merge windows across leaves");
  assert.equal(deriveJsonReadCoverage([pages[0]!, observation(8, 4, "b".repeat(64))]).length, 2);
  assert.equal(deriveJsonReadCoverage(pages, [{ path: "neutral.json", sha256: "b".repeat(64), presence: "present" }])[0]!.sourceVersionStatus, "superseded");
  assert.equal(deriveJsonReadCoverage([pages[0]!, observation(8, 4, undefined, "scope-b")]).length, 2);
  assert.deepEqual(deriveJsonReadCoverage([{ ...pages[0]!, runtimeObservation: undefined }]), []);
});

test("unexecuted resolver rejections reach real HTTP wire as diagnostics, never invalid tool arguments", async t => {
  const requests: any[] = [];
  const server = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.setHeader("content-type", "application/json"); res.end(JSON.stringify(req.url?.includes("responses")
      ? { id: "resp_fixture", object: "response", status: "completed", model: "neutral", output: [{ id: "msg_fixture", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "Correction received", annotations: [] }] }] }
      : { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Correction received" } }] }));
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening"); t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  for (const Adapter of [OpenAICompatibleModel, ResponsesModel]) for (const promptLayout of ["legacy", "stable-prefix-v1", "history-prefix-v1"] as const) {
  const model = new Adapter({ baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "local-fixture", model: "neutral", contextWindowTokens: 32000, maxOutputTokens: 2000, maxAttempts: 1, promptLayout });
  for (const arguments_ of [{ mode: "invalid" }, '{"mode":"invalid"}', JSON.stringify('{"mode":"invalid"}'), "not JSON", [1], null]) {
    const response = { content: "unexecuted proposal", finishReason: "tool_calls" as const, toolCalls: [{ id: "invalid", name: "resolve", arguments: arguments_ }] };
    const messages = resolverRepairMessages(response, "mode must be valid");
    assert.equal(JSON.parse(messages[0]!.content).operationExecuted, false);
    assert.deepEqual(JSON.parse(messages[0]!.content).rejectedResponse.toolCalls[0].arguments, arguments_);
    await model.complete({ runId: "wire-fixture", phase: "planning", systemPrompt: "Correct the resolver", messages, tools: [{ name: "resolve", description: "Resolve", inputSchema: { type: "object" } }] });
    const body = requests.at(-1);
    const wireMessages = body.messages ?? body.input;
    assert.equal(wireMessages.some((m: any) => m.tool_calls || m.role === "tool" || m.type === "function_call" || m.type === "function_call_output"), false);
    assert.ok(JSON.stringify(body).includes('operationExecuted'));
    assert.equal(body.promptLayout, undefined);
  }
  }
  assert.equal(requests.length, 36);
});
