import { readDecisionWorkingSet } from "./fixtures/prompt-context.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ComputerExecutor } from "../src/computer/computer-executor.ts";
import { createComputerTools } from "../src/tools/computer-tools.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { runAgentLoop } from "../src/runtime/agent-loop.ts";
import { committedDecisionRecords } from "../src/runtime/committed-decision-records.ts";
import { deriveJsonReadSelections, deriveJsonReadCoverage, jsonQueryReadState } from "../src/runtime/json-read-state.ts";
import { deriveDecisionWorkingSet } from "../src/runtime/decision-working-set.ts";
import { reconstructRecoveryTranscript } from "../src/runtime/recovery-transcript.ts";
import { ContextAssembler } from "../src/runtime/context-assembler.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import { ModelRecoveryPlanner } from "../src/runtime/recovery-planning.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

const parseReceipt = (content: string) => JSON.parse(content.split("\n\n")[0]!);
const stateFrom = (request: any) => readDecisionWorkingSet(request.runtimeContext?.content)?.jsonReadState;

for (const layout of ["stable-prefix-v1", "history-prefix-v1"] as const) test(`real reads preserve omission, negative facts and property continuation in next inputs/recovery: ${layout}`, async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "read-frontier-"));
  try {
    const definition = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`attribute${i}`, "exact " + "x".repeat(410)]));
    const source = { available: 9, definitions: [definition, definition, definition, definition], nil: null, empty: [], mode: [1, 2] };
    await fs.writeFile(join(root, "neutral.json"), JSON.stringify(source));
    const grant = createCapabilityGrant({ actorUserId: "neutral-owner", runId: "neutral-run", planId: "plan", stepId: "facts", depth: 0,
      workspaceRoot: root, allowedToolNames: ["computer_read_file"], allowedSkillIds: [] });
    const events: any[] = [{ seq: 1, type: "plan.step.started", data: { stepId: "facts" } }];
    let turn = 0, firstSha: string, next: any;
    const read = (id: string, queries: unknown[]) => ({ id, name: "computer_read_file", arguments: { path: "neutral.json", select: { kind: "json", queries } } });
    const result = await runAgentLoop({ runId: grant.runId, grant, promptLayout: layout, maxSteps: 6, systemPrompt: "Retain exact evidence and unresolved task conditions.",
      input: "Inspect the saved definitions and preserve missing content, without claiming the task is ready.",
      tools: new ToolRegistry(createComputerTools(new ComputerExecutor(root))), emit: event => { events.push({ ...event, seq: events.length + 1 }); },
      model: { limits: TEST_MODEL_LIMITS, complete: async request => {
        turn++;
        if (turn === 1) return { content: "", finishReason: "tool_calls", toolCalls: [read("arrays", [{ pointer: "/definitions" }, { pointer: "/available" }, { pointer: "/nil" }, { pointer: "/empty" }])] };
        const receipt = parseReceipt(request.messages.filter(m => m.role === "tool").at(-1)!.content);
        const frontier = stateFrom(request).flatMap((s: any) => s.selections);
        if (turn === 2) {
          firstSha = receipt.sha256;
          assert.equal(receipt.queries[0].totalItems, 4);
          assert.equal(receipt.queries[0].valueOmitted, true);
          assert.equal(receipt.queries[0].sourceComplete, false);
          assert.equal(frontier.find((s: any) => s.sourcePointer === "/definitions").status, "values_omitted");
          assert.equal(frontier.find((s: any) => s.sourcePointer === "/nil").status, "selection_available");
          assert.equal(frontier.find((s: any) => s.sourcePointer === "/empty").status, "selection_available");
          next = receipt.queries[0].nextRead;
          assert.equal(next.arguments.select.queries[0].pointer, "/definitions/0");
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "properties", ...next }] };
        }
        if (turn === 3) {
          const q = receipt.queries[0];
          assert.equal(q.selectionKind, "properties"); assert.equal(q.totalItems, 33);
          assert.equal(q.complete, false); assert.equal(q.nextRead.arguments.select.queries[0].propertyOffset, 16);
          next = q.nextRead;
          const state = frontier.find((s: any) => s.sourcePointer === "/definitions/0");
          assert.deepEqual(state.propertyRange, { start: 0, end: 16 }); assert.equal(state.itemRange, undefined);
          return { content: "", finishReason: "tool_calls", toolCalls: [read("negative-first", [{ pointer: "/definitions/4" }, { pointer: "/mode", itemOffset: 0, itemCount: 1 }])] };
        }
        if (turn === 4) {
          assert.equal(receipt.queries[0].found, false);
          return { content: "", finishReason: "tool_calls", toolCalls: [read("mixed-repeat", [{ pointer: "/definitions/4" }, { pointer: "/mode", itemOffset: 1, itemCount: 1 }])] };
        }
        if (turn === 5) {
          const missing = frontier.find((s: any) => s.sourcePointer === "/definitions/4");
          assert.equal(missing.status, "absent_in_version"); assert.equal(missing.repeatedWithoutNewContent, 1);
          assert.equal(missing.previousToolCallId, "negative-first"); assert.equal(stateFrom(request).flatMap((s: any) => s.sources).find((s: any) => s.id === missing.sourceId).sha256, firstSha);
          assert.equal(frontier.filter((s: any) => s.sourcePointer === "/mode").length, 2, "new window in mixed read is retained");
          assert.deepEqual(frontier.find((s: any) => s.sourcePointer === "/definitions/0").nextRead, next, "negative facts do not erase the last useful property continuation");
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "continue-properties", ...next }] };
        }
        assert.ok(receipt.queries[0].offset >= 16);
        return { content: "Partial definitions retained; task prerequisites remain unresolved.", finishReason: "stop", toolCalls: [] };
      } },
    });
    assert.match(result.output, /unresolved/);
    const transcript = reconstructRecoveryTranscript({ userInput: "Retain unresolved conditions", stepId: "facts", events: JSON.parse(JSON.stringify(events)) });
    const raw = JSON.parse(events.find(e => e.type === "tool.completed" && e.data.toolCallId === "arrays").data.result);
    assert.deepEqual(raw.queries[0].value, [definition], "formal event keeps original acquired values even when model projection omits them");
    const records = committedDecisionRecords(transcript.workProductEvents!);
    const frontier = deriveJsonReadSelections(records.observations);
    assert.equal(frontier.selections.find(s => s.sourcePointer === "/definitions/4")?.repeatedWithoutNewContent, 1);
    assert.ok(!deriveJsonReadCoverage(records.observations).some(s => s.sourcePointer === "/definitions"), "omitted array values never become consumed item coverage");
    const assembler = new ContextAssembler({ runId: grant.runId, systemPrompt: "Retain evidence", model: { limits: TEST_MODEL_LIMITS, complete: async () => { throw Error("unused"); } },
      runtimeContext: { phase: "execution", content: "Current state" }, decisionEvents: () => transcript.workProductEvents! });
    const assembled = await assembler.assemble(transcript.messages, []);
    assert.ok(assembled.runtimeContext!.content.includes("absent_in_version"));
    for (const Adapter of [OpenAICompatibleModel, ResponsesModel]) {
      const adapter = new Adapter({ baseUrl: "https://fixture.example.test/v1", apiKey: "fixture-only", model: "neutral", contextWindowTokens: 1_000_000,
        maxOutputTokens: 4096, maxAttempts: 1, promptLayout: layout });
      let wire: any;
      const priorFetch = globalThis.fetch;
      globalThis.fetch = async (_url, init) => {
        wire = JSON.parse(String(init!.body));
        return new Response(JSON.stringify(Adapter === ResponsesModel ? { status: "completed", output_text: "fixture" }
          : { choices: [{ finish_reason: "stop", message: { content: "fixture" } }] }), { headers: { "content-type": "application/json" } });
      };
      try { await adapter.complete({ runId: grant.runId, phase: "execution", systemPrompt: "Retain evidence", runtimeContext: assembled.runtimeContext,
        messages: assembled.messages, tools: [] }); } finally { globalThis.fetch = priorFetch; }
      const sent = JSON.stringify(wire);
      assert.ok(sent.includes("absent_in_version")); assert.ok(sent.includes("values_omitted")); assert.ok(sent.includes("propertyOffset"));
      assert.equal(wire.promptLayout, undefined);
      if (layout === "history-prefix-v1") assert.ok(["system", "developer"].includes((wire.messages ?? wire.input).at(-1).role));
    }

    const state = createCanonicalRunState({ runId: grant.runId, userInput: "Read exact evidence", understanding: understandTask({ objective: "Read exact evidence" }) });
    let sawRecovery = false;
    await new ModelRecoveryPlanner({ limits: TEST_MODEL_LIMITS, complete: async request => {
      const context = JSON.parse(request.runtimeContext!.content);
      assert.equal(context.decisionWorkingSet, undefined, "Recovery does not duplicate the execution read frontier");
      assert.equal(context.currentGoal.originalUserInput, undefined);
      assert.ok(request.messages.some(message => message.role === "user" && message.content === state.intent.userInput));
      assert.match(context.instruction, /No admitted Plan/);
      sawRecovery = true;
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "stop", name: "submit_recovery_decision", arguments: { decision: "fail", rationale: "Missing task prerequisites remain unresolved; preparation is not evidence sufficiency.", evidenceRefs: [] } }] };
    } }).decide({ runId: grant.runId, userInput: state.intent.userInput, canonicalState: state, events, userResponses: [], action: { id: "recovery", revision: 1, stepId: "facts", metadata: {} } as any });
    assert.equal(sawRecovery, true);
    await fs.writeFile(join(root, "neutral.json"), JSON.stringify({ definitions: [1, 2, 3, 4, 5] }));
    const changed = deriveJsonReadSelections(records.observations, [{ path: "neutral.json", sha256: "b".repeat(64), presence: "present" }]);
    assert.equal(changed.selections.find(s => s.sourcePointer === "/definitions/4")?.sourceVersionStatus, "superseded");
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("read state respects explicit completeness, NULL, empty, missing and pagination units", () => {
  for (const sourceComplete of [false, true]) for (const complete of [false, true]) {
    for (const value of [null, [], "", 0, false]) {
      assert.equal(jsonQueryReadState({ found: true, value, complete, sourceComplete }).valuesComplete, true);
      assert.equal(jsonQueryReadState({ found: true, value, complete, sourceComplete }).sourceComplete, sourceComplete);
      assert.equal(jsonQueryReadState({ found: true, value, complete, sourceComplete, valueOmitted: true }).valuesComplete, false);
    }
  }
  assert.equal(jsonQueryReadState({ found: false }).valuesComplete, false);
  assert.equal(jsonQueryReadState({ found: true, value: [], valuesComplete: false }).valuesComplete, false);
  assert.equal(jsonQueryReadState({ value: { a: 1 }, selectionKind: "properties", offset: 0, returned: 1 }).itemRange, undefined);
});

test("explicit Result handoff preserves negative navigation through second reconstruction without promoting old scope or granting source access", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "read-handoff-"));
  try {
    await fs.writeFile(join(root, "neutral.json"), '{"items":[],"text":"preserved"}');
    const grant = createCapabilityGrant({ actorUserId: "owner", runId: "handoff-run", planId: "plan", stepId: "original", depth: 0,
      workspaceRoot: root, allowedToolNames: ["computer_read_file"], allowedSkillIds: [] });
    const tools = new ToolRegistry(createComputerTools(new ComputerExecutor(root))).materialize(grant);
    const args = { path: "neutral.json", select: { kind: "json", queries: [{ pointer: "/items/0" }, { pointer: "/text" }] } };
    const receipt: any = await tools.prepare({ id: "read", name: "computer_read_file", arguments: args }).execute({ grant });
    const ref = { schema: "agentloop.resultRef/v1" as const, resultId: "rr_00000000-0000-0000-0000-000000000321" };
    const basis = { identity: { runId: grant.runId, planId: "plan", stepId: "original" }, toolEffects: { computer_read_file: "read" } };
    const original: any[] = [
      { type: "assistant.committed", data: { content: "", finishReason: "tool_calls", executionHistoryBasis: basis, toolCalls: [{ id: "read", name: "computer_read_file", arguments: args }] } },
      { type: "tool.completed", data: { toolCallId: "read", toolName: "computer_read_file", result: JSON.stringify(receipt), resultRef: ref,
        runtimeObservation: receipt.runtimeObservation, invocationStatus: "completed", operationStatus: "succeeded" } },
    ];
    const records = committedDecisionRecords(original);
    const baseView: any = { identity: { runId: grant.runId, planId: "plan", stepId: "replacement", planVersion: 2 },
      contract: { resultBindings: [] }, workProducts: { objects: [] }, currentGap: { assessmentGaps: [], repairInProgressGapIds: [],
        unreadResultRefs: [], receipts: { missingRequiredEvidenceKinds: [], missingToolEvidenceKinds: [] } },
      candidateReadiness: { blockedBy: [], readyForAssessment: false } };
    const derive = (view: any, r = records) => deriveDecisionWorkingSet({ runId: grant.runId, messages: [], records: r, currentView: view });
    assert.equal(derive(baseView).view.jsonReadState, undefined);
    baseView.contract.resultBindings = [{ schema: "agentloop.resultBinding/v1", result: ref, relation: "continue_prior" }];
    const handed = derive(baseView).view.jsonReadState![0]!;
    assert.equal(handed.selections[0].status, "absent_in_version");
    assert.equal(handed.scopes[0].sourceScope.actorUserId, "owner");
    assert.equal(handed.authorizationScope!.stepId, "replacement");
    for (let revision = 2; revision <= 3; revision++) {
      const events: any[] = [{ seq: 1, type: "plan.step.started", data: { stepId: "replacement" } },
        { seq: 2, type: "recovery.work_products_carried", data: { stepId: "replacement", events: original, messages: [], toolEvidence: [] } }];
      const rebuilt = reconstructRecoveryTranscript({ userInput: "Keep conditions and negative facts", stepId: "replacement", events: JSON.parse(JSON.stringify(events)) });
      const projected = derive({ ...baseView, identity: { ...baseView.identity, planVersion: revision } }, committedDecisionRecords(rebuilt.workProductEvents!));
      assert.equal(projected.view.jsonReadState![0]!.selections[0].status, "absent_in_version");
    }
    const other = { ...grant, stepId: "other", actorUserId: "foreign" };
    const foreignTools = new ToolRegistry(createComputerTools(new ComputerExecutor(root))).materialize(other);
    const foreign: any = await foreignTools.prepare({ id: "other", name: "computer_read_file", arguments: args }).execute({ grant: other });
    assert.notEqual(foreign.runtimeObservation.signature, receipt.runtimeObservation.signature);
    const same: any = await tools.prepare({ id: "again", name: "computer_read_file", arguments: args }).execute({ grant });
    assert.notEqual(same.revisionId, receipt.revisionId);
    assert.equal(same.runtimeObservation.signature, receipt.runtimeObservation.signature);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("unchanged negative reads enter the real stall review with missing-pointer facts and original task gap", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "read-stall-"));
  try {
    await fs.writeFile(join(root, "neutral.json"), '{"definitions":[]}');
    const grant = createCapabilityGrant({ actorUserId: "owner", runId: "stall-run", planId: "plan", stepId: "facts", depth: 0,
      workspaceRoot: root, allowedToolNames: ["computer_read_file"], allowedSkillIds: [] });
    let turns = 0, reads = 0;
    await assert.rejects(() => runAgentLoop({ runId: grant.runId, grant, maxSteps: 6, systemPrompt: "Preserve exact missing observations and task requirements.",
      input: "Resolve the required evidence before answering.", tools: new ToolRegistry(createComputerTools(new ComputerExecutor(root))),
      model: { limits: TEST_MODEL_LIMITS, complete: async request => {
        if (++turns > 1) assert.equal(stateFrom(request)[0].selections[0].status, "absent_in_version");
        if (request.toolChoice === "none" || request.tools.length === 0) return { content: "Required evidence remains unresolved.", finishReason: "stop", toolCalls: [] };
        reads++;
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `read-${turns}`, name: "computer_read_file",
          arguments: { path: "neutral.json", select: { kind: "json", queries: [{ pointer: "/definitions/0" }] } } }] };
      } },
    }), (error: any) => {
      assert.equal(error.details.reason, "unchanged_observation_after_synthesis_request");
      const selection = error.details.reviewSnapshot.jsonReadState[0].selections[0];
      assert.equal(selection.status, "absent_in_version"); assert.equal(selection.repeatedWithoutNewContent, 2);
      assert.equal(selection.noProgressReason, "same_authorized_source_version_and_missing_selector");
      assert.equal(error.details.failedBoundary.unmetCriteria[0].status, "unverified");
      return true;
    });
    assert.equal(reads, 3);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("bounded negative frontier keeps a useful continuation without merging changed scopes or treating old absence as current", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "read-bounds-"));
  try {
    await fs.writeFile(join(root, "neutral.json"), JSON.stringify({ object: { a: 1, b: 2 } }));
    const grant = createCapabilityGrant({ actorUserId: "owner", runId: "bounds-run", planId: "plan", stepId: "facts", depth: 0,
      workspaceRoot: root, allowedToolNames: ["computer_read_file"], allowedSkillIds: [] });
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const observations: any[] = [];
    const acquire = async (id: string, queries: unknown[], scope = grant) => {
      const receipt: any = await registry.materialize(scope).prepare({ id, name: "computer_read_file", arguments: { path: "neutral.json", select: { kind: "json", queries } } }).execute({ grant: scope });
      observations.push({ position: observations.length, toolCallId: id, name: "computer_read_file", content: JSON.stringify(receipt), isError: false,
        runtimeObservation: receipt.runtimeObservation, executionOutcome: { invocationStatus: "completed", operationStatus: "succeeded" } });
      return receipt;
    };
    const first = await acquire("properties", [{ pointer: "/object", propertyCount: 1 }]);
    for (let batch = 0; batch < 3; batch++) await acquire(`missing-${batch}`, Array.from({ length: 20 }, (_, i) => ({ pointer: `/absent${batch * 20 + i}` })));
    const frontier = deriveJsonReadSelections(observations);
    assert.equal(frontier.selections.length, 32); assert.equal(frontier.historicalSelectionCount, 29);
    assert.deepEqual(frontier.selections.find(s => s.propertyRange)?.nextRead, first.queries[0].nextRead);
    await acquire("foreign-scope", [{ pointer: "/absent59" }], { ...grant, actorUserId: "another-owner", runId: "another-run" });
    const latest = deriveJsonReadSelections(observations);
    assert.equal(latest.selections.at(-1)!.repeatedWithoutNewContent, 0);
    assert.equal(latest.scopes.length, 2);
    await fs.writeFile(join(root, "neutral.json"), '{"absent59":42}');
    await acquire("changed-version", [{ pointer: "/absent59" }]);
    const changed = deriveJsonReadSelections(observations);
    assert.equal(changed.selections.find(s => s.toolCallId === "missing-2" && s.sourcePointer === "/absent59")?.sourceVersionStatus, "superseded");
    assert.equal(changed.selections.at(-1)!.status, "selection_available");
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("navigation prompt can be disabled for controlled comparison without changing retained evidence", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "read-switch-"));
  try {
    await fs.writeFile(join(root, "neutral.json"), '{"value":42}');
    const grant = createCapabilityGrant({ actorUserId: "owner", runId: "switch-run", planId: "plan", stepId: "step", depth: 0,
      workspaceRoot: root, allowedToolNames: ["computer_read_file"], allowedSkillIds: [] });
    let turn = 0;
    const result = await runAgentLoop({ runId: grant.runId, grant, maxSteps: 2, contextPolicy: { jsonReadState: false },
      systemPrompt: "Use exact retained values", input: "Read value", tools: new ToolRegistry(createComputerTools(new ComputerExecutor(root))),
      model: { limits: TEST_MODEL_LIMITS, complete: async request => {
        if (++turn === 1) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "read", name: "computer_read_file", arguments: { path: "neutral.json", select: { kind: "json", queries: [{ pointer: "/value" }] } } }] };
        assert.equal(stateFrom(request), undefined);
        assert.equal(parseReceipt(request.messages.find(m => m.role === "tool")!.content).queries[0].value, 42);
        return { content: "42", finishReason: "stop", toolCalls: [] };
      } },
    });
    assert.equal(result.output, "42");
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
