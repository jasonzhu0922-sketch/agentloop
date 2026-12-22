import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { observeDecisionInputs } from "../src/runtime/decision-input-observation.ts";
import { HumanLoopRepository, type HumanLoopRequest } from "../src/runtime/human-loop.ts";
import type { RuntimeHumanLoopAnswer } from "../src/runtime/user-authority.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

const request = (overrides: Partial<HumanLoopRequest> = {}): HumanLoopRequest => ({
  schema: "agentloop.humanLoopRequest/v1", id: "private-question", runId: "run", origin: "planner",
  kind: "input", title: "private-title", prompt: "private-prompt", rationale: "private-rationale", evidenceRefs: [],
  responseSchema: { type: "form", fields: [{ id: "private-field", label: "private-label", valueType: "source_files", required: true }] },
  resume: { mode: "recovery_review" }, status: "answered", revision: 2, createdAt: 1, ...overrides,
});
const answer = (overrides: Partial<RuntimeHumanLoopAnswer> = {}): RuntimeHumanLoopAnswer => ({
  responseId: "private-response", requestId: "private-question", requestRevision: 1, createdAt: 2, eventSeq: 15,
  origin: "planner", resumeMode: "recovery_review",
  question: { kind: "input", title: "private-title", prompt: "private-prompt", responseType: "form" },
  value: { "private-field": ["private-source"] }, ...overrides,
});
const source = { id: "private-source", sha256: "private-hash", status: "ready" as const };
const observe = (overrides: Partial<Parameters<typeof observeDecisionInputs>[0]> = {}) => observeDecisionInputs({
  runId: "run", requests: [request()], answers: [answer()], stageSources: [source], currentSources: [source], ...overrides,
});

test("accepted HIL metadata never proves a read, transport, grant or recoverability", () => {
  const observed = observe();
  assert.equal(observed.counts.openRequests, 0);
  assert.equal(observed.counts.answersWithEvidence, 1);
  assert.equal(observed.counts.acceptedFileFields, 1);
  assert.equal(observed.counts.readyMetadata, 1);
  assert.equal(observed.counts.contentNotObserved, 1);
  assert.equal(observed.counts.recoveryUnknown, 1);
  assert.equal(observed.boundary, "prepared");
  assert.equal(observed.readBoundary, "independent_owner_reads");
  assert.equal(observed.presentation, "unknown");
  assert.equal(observed.transport, "not_observed");
  assert.equal(observed.authorization, "not_observed");
  assert.ok(!JSON.stringify(observed).includes("private-"));
});

test("an upload and another accepted answer cannot close a distinct open request", () => {
  const observed = observe({ requests: [request(), request({ id: "second-file", status: "open", revision: 1 })] });
  assert.equal(observed.counts.openRequests, 1);
  assert.equal(observed.counts.answeredRequests, 1);
  assert.equal(observed.counts.acceptedFileFields, 1);
  assert.equal(observed.counts.unknownFileFields, 1);
  assert.equal(observed.counts.sourceBindings, 1);
});

test("revision, scope and ambiguous answer evidence remain unknown, including legacy gaps", () => {
  for (const answers of [[], [answer({ requestRevision: 0 })], [answer({ planId: "other-plan" })],
    [answer({ stepId: "other-step" })], [answer(), answer({ responseId: "duplicate-response" })]]) {
    const observed = observe({ answers });
    assert.equal(observed.counts.answeredRequests, 1);
    assert.equal(observed.counts.answersUnknown, 1);
    assert.equal(observed.counts.sourceBindings, 0);
  }
  for (const status of ["open", "cancelled", "superseded", "expired"] as const) {
    assert.equal(observe({ requests: [request({ status })] }).counts.answersWithEvidence, 0);
  }
  assert.equal(observe({ requests: [request({ runId: "other-run" })] }).counts.requests, 0);
});

test("source availability compares identity and version without inferring rights from catalog presence", () => {
  assert.equal(observe({ currentSources: [] }).counts.availabilityUnknown, 1);
  assert.equal(observe({ stageSources: [] }).counts.availabilityUnknown, 1);
  assert.equal(observe({ currentSources: [{ ...source, id: "different-source" }] }).counts.availabilityUnknown, 1);
  assert.equal(observe({ currentSources: [{ ...source, sha256: "replacement-version" }] }).counts.versionMismatch, 1);
  assert.equal(observe({ currentSources: [{ ...source, status: "deleted" }] }).counts.notReady, 1);
});

test("equal bytes and repeated source selections preserve separate binding edges", () => {
  const observed = observe({ requests: [request(), request({ id: "other-question" })],
    answers: [answer(), answer({ requestId: "other-question", value: { "private-field": ["other-source"] } })],
    stageSources: [source, { ...source, id: "other-source" }], currentSources: [source, { ...source, id: "other-source" }],
  });
  assert.equal(observed.counts.answersWithEvidence, 2);
  assert.equal(observed.counts.sourceBindings, 2);
  assert.equal(observed.counts.readyMetadata, 2);
  assert.equal(observe({ requests: [request(), request({ id: "other-question" })],
    answers: [answer(), answer({ requestId: "other-question" })] }).counts.sourceBindings, 2);
});

test("malformed file values and legacy file_ref cannot become proven source bindings", () => {
  for (const value of [null, false, 0, [], {}, { "private-field": [] }, { "private-field": [""] },
    { "private-field": ["private-source", "private-source"] }, { "private-field": "private-source" }]) {
    assert.equal(observe({ answers: [answer({ value })] }).counts.unknownFileFields, 1);
  }
  const observed = observe({ requests: [request({ responseSchema: { type: "form", fields: [
    { id: "old-file", label: "Old file", valueType: "file_ref", required: true },
  ] } })], answers: [answer({ value: { "old-file": "private-source" } })] });
  assert.equal(observed.counts.legacyFileFields, 1);
  assert.equal(observed.counts.sourceBindings, 0);
});

test("repeated or reordered observations derive from formal records without accumulating state", () => {
  const requests = [request(), request({ id: "second-file", status: "open", revision: 1 })];
  const before = JSON.stringify(requests);
  const expected = observe({ requests });
  assert.deepEqual(observe({ requests: [...requests].reverse() }), expected);
  assert.deepEqual(observe({ requests }), expected);
  assert.equal(JSON.stringify(requests), before);
  // A prior read/version cannot outlive the current catalog: recompute on every boundary.
  assert.equal(observe({ requests, currentSources: [] }).counts.readyMetadata, 0);
  assert.equal(observe({ requests }).counts.readyMetadata, 1);
});

test("unavailable shadow reads preserve the actual resolver/HIL control outcome", async t => {
  const database = new AppDatabase(":memory:");
  t.mock.method(HumanLoopRepository.prototype, "list", async () => { throw new Error("private-database-failure"); });
  let modelCalls = 0;
  const runs = new RunService({ decisions: testDecisions, database, skills: new SkillService(database), modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async invocation => {
      modelCalls++;
      assert.ok(!JSON.stringify(invocation).includes("decisionInputObservation"));
      assert.deepEqual(invocation.tools.map(tool => tool.name), ["submit_first_decision"]);
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "input", name: invocation.tools[0]!.name, arguments: {
        subject: "Required source", question: "Upload the specified original.",
        rationale: "The requested transformation needs the original.", responseFormat: { originalFiles: "unspecified" },
      } }] };
    } }) });
  t.after(async () => { await runs.closeRunEvents(); await database.close(); });
  const run = await runs.executeConversation("owner", "Transform the specified original document.");
  assert.equal(modelCalls, 1);
  assert.equal((await runs.currentHumanLoop("owner", run.id))?.status, "open");
  const events = await runs.events("owner", run.id);
  const unavailable = events.filter(event => event.type === "context.decision_inputs.unavailable");
  assert.equal(unavailable.length, 1);
  assert.equal(unavailable[0]!.data.purpose, "intent");
  assert.equal(unavailable[0]!.data.boundary, "prepared");
  assert.ok(!JSON.stringify(unavailable).includes("private-database-failure"));
  assert.ok(!events.some(event => event.type === "run.failed"));
});
