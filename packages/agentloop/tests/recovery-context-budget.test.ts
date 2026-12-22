import { registeredTestTools } from "./registered-runtime-tools.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { RecoveryContext, completeRecoveryContext } from "../src/runtime/recovery-context.ts";
import { ModelRecoveryPlanner } from "../src/runtime/recovery-planning.ts";
import { estimateModelInputTokens } from "../src/runtime/model-input-budget.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import { withPromptLayout } from "../src/runtime/prompt-configuration.ts";
import { assertModelPromptSections } from "../src/runtime/prompt-sections.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { AppError } from "../src/shared/errors.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import type { ModelAdapter, ModelInvocation } from "../src/runtime/contracts.ts";
import { compilePlanDraft } from "../src/planning/planner.ts";
import { renderPromptBlocks } from "../src/runtime/prompt-sections.ts";

const limits = { contextWindowTokens: 32000, maxOutputTokens: 4096 };
const userInput = "Keep the exact source and continue the unfinished artifact";
const state = createCanonicalRunState({ runId: "budget-recovery", userInput, understanding: understandTask({ objective: userInput }) });
const action: any = { id: "recover", revision: 1, kind: "recovery_review", state: "recovery_required",  attempt: 1, maxAttempts: 3, metadata: {} };
const decision = { decision: "fail", rationale: "The exact observation does not establish the missing prerequisite.", evidenceRefs: [] };
const response = () => ({ content: "", finishReason: "tool_calls" as const, toolCalls: [{ id: "decision", name: "submit_recovery_decision", arguments: decision }] });
const large = "exact prior source\n".repeat(15000) + "PERSISTED_END";
const event = { seq: 7, type: "tool.completed", data: { toolCallId: "failed", toolName: "produce", result: large,
  resultRef: { resultId: "rr_old" }, invocationStatus: "completed", operationStatus: "failed", exitCode: 1, isError: true } };
const recovery: any = { runId: state.runId, userInput, action, canonicalState: state,
  failedBoundary: { stepId: "leaf", missingEvidenceKinds: [], violatedSkillRequirements: [], reusableEvidenceRefs: ["rr_old"] },
  events: [event], userResponses: [] };

test("replan presents Result lineage and provenance without carrying old leaf criteria", async () => {
  const criteria = [{ id: "local-values", description: "Preserve the exact November trial values, selection, rationale and difference",
    basis: { kind: "user_requirement", targetIds: [], rationale: "Confirmed local completion boundary" } }];
  const refs = [{ resultId: "rr_existing_trial", relation: "dependency", purpose: "Reuse the committed local trial" }];
  const plan: any = { id: "plan", runId: state.runId, version: 3, goal: userInput, selectedSkillIds: [], steps: [{
    id: "leaf", status: "failed", objective: "Finish from the committed trial", dependencies: [], successCriteria: criteria,
    sourceConstraint: { requiredUploadedSourceIds: ["confirmed-source"] },
    executionBinding: { targetIds: [], inputResultRefs: refs },
  }] };
  let inspected = false;
  await new ModelRecoveryPlanner({ limits: { contextWindowTokens: 1000000, maxOutputTokens: 4096 }, async complete(invocation) {
    const replan = invocation.tools.find(tool => tool.name === "submit_recovery_replan")!;
    const leaf = (replan.inputSchema as any).properties.plan.properties.leaves.items;
    assert.ok(leaf.required.includes("key") && leaf.required.includes("targetIds") && leaf.required.includes("execution"));
    for (const retired of ["contractChanges", "criterionChanges", "additionalInputResultRefs", "parentId", "successCriteria", "retainedStepIds"]) {
      assert.equal(leaf.properties[retired], undefined);
    }
    const selected = JSON.parse(invocation.runtimeContext!.content);
    assert.ok(selected.contextOrganization.current.facts.includes("completedWork"));
    assert.deepEqual(selected.completedWork, []);
    assert.equal(selected.currentPlan, undefined);
    assert.equal(selected.availableResults[0].result.resultId, refs[0].resultId);
    assert.equal(selected.availableResults[0].producer.stepId, "leaf");
    assert.equal(selected.availableSources[0].id, "confirmed-source");
    assert.doesNotMatch(invocation.runtimeContext!.content, /local-values|Finish from the committed trial|Reuse the committed local trial/);
    inspected = true;
    return response();
  } }).decide({ ...recovery, events: [], plan, revisionFeedback: [],
    sources: [{ id: "confirmed-source", originalName: "confirmed.csv" }] as any,
    availableResults: [{ result: {resultId: refs[0].resultId}, producer: {stepId: "leaf"} }] as any });
  assert.equal(inspected, true);
});

test("a replan with a stringified plan is rejected with the actual tool field name", async () => {
  const currentPlan: any = { id: "plan", version: 1, goal: userInput, selectedSkillIds: [], steps: [{
    id: "failed-leaf", status: "failed", objective: "Finish the requested task", dependencies: [],
    successCriteria: [], requiredFacts: [], executionBinding: { targetIds: [], inputResultRefs: [] },
  }] };
  await assert.rejects(new ModelRecoveryPlanner({ limits: { contextWindowTokens: 1000000, maxOutputTokens: 4096 }, async complete(invocation) {
    assert.ok(invocation.tools.some(tool => tool.name === "submit_recovery_replan"));
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "stringified-plan", name: "submit_recovery_replan", arguments: {
      rationale: "Reconstruct the current goal from persisted progress.",
      evidenceRefs: [], plan: JSON.stringify({ goal: userInput, selectedSkillIds: [], steps: [] }),
    } }] };
  } }).decide({ ...recovery, plan: currentPlan, events: [], revisionFeedback: [],
    compilePlan: (draft: any) => compilePlanDraft(draft, { runId: state.runId, canonicalState: state, availableSkills: [], availableToolNames: [], availableTools: registeredTestTools([]) }) }), /plan must be a JSON object/);
});

test("bounded replan keeps current authority and unknown effects without replaying raw historical payloads", async () => {
  let calls = 0; const events: any[] = [];
  const original = structuredClone(recovery);
  const model: ModelAdapter = { limits, estimateInputTokens: invocation => estimateModelInputTokens({}, invocation), async complete(invocation) {
    calls++; assertModelPromptSections(invocation);
    const context = JSON.parse(invocation.runtimeContext!.content);
    assert.equal(context.unresolvedActionEffects, undefined);
    assert.equal(context.events, undefined);
    assert.ok(invocation.messages.some(message => message.role === "user" && message.content === userInput));
    assert.doesNotMatch(invocation.runtimeContext!.content, /PERSISTED_END/);
    return response();
  } };
  await new ModelRecoveryPlanner(model).decide(recovery, undefined, e => { events.push(e); });
  assert.equal(calls, 1, "no state-maintenance or failed oversized provider call");
  assert.equal(events.some(e => e.type === "model.input_budget.repair_started"), false,
    "the bounded decision view does not require a capacity-maintenance turn");
  assert.deepEqual(recovery, original);
});

test("recovery reads the exact offered tail without replay, and cannot access unoffered payloads", async () => {
  const context = new RecoveryContext("scope", "planning", { userAuthority: { exact: "protected requirement" },
    events: [event], decisionWorkingSet: { currentEvidence: [{ result: "NECESSARY_CURRENT_EVIDENCE" }] } });
  context.repair(); const snapshot = context.snapshot();
  const ref = JSON.parse(snapshot.content).events[0].data.result;
  const read = (pointer: string) => ({ id: "read", name: "read_recovery_evidence", arguments: { pointer, offset: large.length - 13, maxCharacters: 128 } });
  assert.throws(() => context.read(read("#/userAuthority/exact")), /not offered/);
  assert.throws(() => context.read(read("#/events/99/data/result")), /not offered/);
  assert.match(snapshot.content, /NECESSARY_CURRENT_EVIDENCE/);
  let calls = 0;
  const result = await completeRecoveryContext({ context,
    invocation: { runId: "scope", phase: "planning", systemPrompt: "Do not repeat effects", messages: [{ role: "user", content: userInput }],
      tools: [{ name: "submit_recovery_decision", description: "Decide", inputSchema: { type: "object" } }], toolChoice: { name: "submit_recovery_decision" } },
    purpose: "recovery_planning", actionId: "recover",
    model: { limits, async complete(request) {
      calls++;
      if (calls === 1) return { content: "", toolCalls: [read(ref.pointer)], finishReason: "tool_calls" };
      const tool = request.messages.at(-1)!;
      assert.equal(tool.role, "tool");
      const receipt = JSON.parse(tool.content);
      assert.equal(receipt.content, large.slice(large.length - 13));
      assert.equal(receipt.characters, large.length); assert.equal(receipt.complete, false);
      assert.equal(request.messages.at(-2)!.role, "assistant");
      assert.match(request.runtimeContext!.content, /NECESSARY_CURRENT_EVIDENCE/);
      return response();
    } },
  });
  assert.equal(result.toolCalls[0]!.name, "submit_recovery_decision"); assert.equal(calls, 2);
});

test("irreducible protected evidence stops after bounded representation repair without changing a contract", async () => {
  let sends = 0; let estimates = 0;
  const context = new RecoveryContext("protected", "planning", { userAuthority: { exact: large },
    decisionWorkingSet: { currentEvidence: [{ result: large }] } });
  await assert.rejects(completeRecoveryContext({ context, actionId: "a", purpose: "recovery_planning",
    invocation: { runId: "protected", phase: "planning", systemPrompt: "rules", messages: [], tools: [] },
    model: { limits, estimateInputTokens: invocation => { estimates++; return estimateModelInputTokens({}, invocation); },
      async complete() { sends++; return response(); } },
  }), (error: any) => error.details?.inputBudgetRepairExhausted === true);
  assert.equal(sends, 0); assert.equal(estimates, 4);
  assert.equal(context.data.userAuthority && (context.data.userAuthority as any).exact, large);
});

test("a final-wire overflow after a read narrows only the not-yet-delivered window and preserves its next cursor", async () => {
  const context = new RecoveryContext("read-wire", "planning", { events: [event] });
  context.repair();
  let delivered = false, reads = 0;
  await completeRecoveryContext({ context, actionId: "recover", purpose: "recovery_planning",
    invocation: { runId: "read-wire", phase: "planning", systemPrompt: "Keep evidence exact", messages: [],
      tools: [{ name: "submit_recovery_decision", description: "Decide", inputSchema: { type: "object" } }] },
    model: { limits, estimateInputTokens: () => 1, async complete(request) {
      if (!request.messages.length) {
        reads++;
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "read", name: "read_recovery_evidence",
          arguments: { pointer: "#/events/0/data/result", offset: 0, maxCharacters: 4096 } }] };
      }
      assert.equal(request.messages.length, 2, "no prior exchange is discarded or fabricated");
      const receipt = JSON.parse(request.messages[1]!.content);
      if (receipt.content.length > 200) throw new AppError("MODEL_ERROR", "Input too large at final wire", 413,
        { inputBudgetExceeded: true, stage: "provider_wire" });
      assert.equal(receipt.content, large.slice(0, 128));
      assert.equal(receipt.nextRead.arguments.offset, 128); assert.equal(receipt.complete, false);
      delivered = true; return response();
    } },
  });
  assert.equal(reads, 1); assert.equal(delivered, true);
});

for (const Model of [OpenAICompatibleModel, ResponsesModel]) test(`${Model.name}: a final-wire overflow returns to recovery; actual SDK body preserves history-prefix authority`, async t => {
  let sends = 0; let wire: any;
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    sends++; wire = JSON.parse(String(init.body));
    return Response.json(Model === ResponsesModel
      ? { status: "completed", output: [{ type: "function_call", id: "fc", call_id: "decision", name: "submit_recovery_decision", arguments: JSON.stringify(decision) }] }
      : { choices: [{ finish_reason: "tool_calls", message: { content: "", tool_calls: [{ id: "decision", type: "function", function: { name: "submit_recovery_decision", arguments: JSON.stringify(decision) } }] } }] });
  });
  const model = new Model({ baseUrl: "https://recovery-budget.example.test/v1", apiKey: "fixture", model: "fixture", ...limits });
  t.mock.method(model, "estimateInputTokens", () => 1);
  const events: any[] = [];
  const context = new RecoveryContext(state.runId, "planning", { userAuthority: { userInput }, events: [event] });
  const system = renderPromptBlocks([{ key: "system.base", content: "Preserve authorized evidence and never repeat unknown effects.", stability: "stable" }]);
  await completeRecoveryContext({ context, model: withPromptLayout(model, "history-prefix-v1"),
    invocation: { runId: state.runId, phase: "planning", systemPrompt: system.content, systemPromptSections: system.promptSections,
      messages: [{ role: "user", content: userInput }], tools: [] }, actionId: action.id, purpose: "recovery_planning",
    emit: e => { events.push(e); } });
  assert.equal(sends, 1, "oversized wire is never sent or blindly retried");
  const items = Model === ResponsesModel ? wire.input : wire.messages;
  assert.ok(["system", "developer"].includes(items.at(-1).role));
  assert.match(JSON.stringify(items.at(-1)), /Keep the exact source/);
  assert.doesNotMatch(JSON.stringify(wire), /PERSISTED_END/);
  assert.equal(wire.promptLayout, undefined);
  assert.ok(events.some(e => e.type === "model.input_budget.repair_started" && e.data.stage === "provider_wire"));
});

test("independent recovery reads share one native exchange, preserve reasoning and consume the same eight-read budget", async () => {
  const context = new RecoveryContext("batch", "planning", { events: [event, { ...event, data: { ...event.data, result: large + "second" } }] });
  context.repair();
  let requests = 0; const events: any[] = [];
  const calls = Array.from({ length: 8 }, (_, index) => ({ id: `read-${index}`, name: "read_recovery_evidence",
    arguments: { pointer: `#/events/${index % 2}/data/result`, offset: index, maxCharacters: 20 } }));
  await completeRecoveryContext({ context, actionId: "a", purpose: "recovery_planning", emit: event => { events.push(event); },
    invocation: { runId: "batch", phase: "planning", systemPrompt: "rules", messages: [],
      tools: [{ name: "submit_recovery_decision", description: "Decide", inputSchema: { type: "object" } }] },
    model: { limits, async complete(request) {
      requests++; assertModelPromptSections(request);
      if (requests === 1) {
        assert.equal(JSON.parse(request.runtimeContext!.content).recoveryEvidenceAccess.remainingReads, 8);
        return { content: "", finishReason: "tool_calls", reasoningContent: "preserve continuation", toolCalls: calls };
      }
      assert.equal(request.messages.length, 9);
      assert.equal(request.messages[0]!.reasoningContent, "preserve continuation");
      assert.deepEqual(request.messages[0]!.toolCalls, calls);
      request.messages.slice(1).forEach((message, index) => {
        assert.equal(message.toolCallId, calls[index]!.id);
        assert.equal(message.role, "tool");
        assert.equal(JSON.parse(message.content).content, large.slice(index, index + 20));
      });
      assert.equal(JSON.parse(request.runtimeContext!.content).recoveryEvidenceAccess.remainingReads, 0);
      assert.ok(!request.tools.some(tool => tool.name === "read_recovery_evidence"));
      return response();
    } },
  });
  assert.equal(requests, 2);
  assert.deepEqual(events.filter(event => event.type === "recovery.evidence_read").map(event => event.data.read), [1, 2, 3, 4, 5, 6, 7, 8]);
});

test("a bad pointer in a read batch receives its own error without losing a valid window or admitting a decision early", async () => {
  const context = new RecoveryContext("batch-errors", "planning", { events: [event] }); context.repair();
  const diagnostics: any[] = [];
  let requests = 0;
  await completeRecoveryContext({ context, actionId: "a", purpose: "recovery_planning",
    emit: event => { diagnostics.push(event); },
    invocation: { runId: "batch-errors", phase: "planning", systemPrompt: "rules", messages: [],
      tools: [{ name: "submit_recovery_decision", description: "Decide", inputSchema: { type: "object" } }] },
    model: { limits, async complete(request) {
      if (++requests === 1) return { content: "", finishReason: "tool_calls", toolCalls: [
        { id: "bad", name: "read_recovery_evidence", arguments: { pointer: "#/userAuthority", offset: 0, maxCharacters: 10 } },
        { id: "good", name: "read_recovery_evidence", arguments: { pointer: "#/events/0/data/result", offset: 0, maxCharacters: 10 } },
      ] };
      assert.equal(request.messages[1]!.isError, true);
      assert.match(request.messages[1]!.content, /not offered/);
      assert.equal(JSON.parse(request.messages[2]!.content).content, large.slice(0, 10));
      return response();
    } },
  });
  assert.equal(requests, 2);
  const failed = diagnostics.find(event => event.type === "recovery.evidence_read" && event.data.isError);
  assert.equal(failed.data.code, "FORBIDDEN");
  assert.deepEqual(failed.data.selection, { pointer: "#/userAuthority", offset: 0, maxCharacters: 10 });
  assert.ok(!JSON.stringify(failed).includes(large));
});

for (const Model of [OpenAICompatibleModel, ResponsesModel]) for (const layout of ["stable-prefix-v1", "history-prefix-v1"] as const) {
  test(`${Model.name}/${layout}: batched recovery reads reach final HTTP with complete pairs and current authority`, async t => {
    const bodies: any[] = [];
    const gap = { id: "current-gap", requirement: "CURRENT_FAILURE_REQUIRES_NOVEMBER_SOURCE; ".repeat(30),
      unknownEffect: true, allowedAction: "inspect_committed_result" };
    const context = new RecoveryContext("batch-wire", "planning", { historicalGap: gap, canonicalGap: gap,
      userAuthority: { exact: "CURRENT_USER_AUTHORITY" }, events: [event] });
    context.repair();
    const selected = JSON.parse(context.snapshot().content);
    assert.deepEqual(selected.canonicalGap, gap);
    assert.deepEqual(selected.historicalGap, { schema: "agentloop.assessmentEvidenceReference/v1", ref: "#/canonicalGap" });
    const calls = [0, 1].map(index => ({ id: `read-${index}`, name: "read_recovery_evidence",
      arguments: { pointer: "#/events/0/data/result", offset: index * 12, maxCharacters: 12 } }));
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      const selected = bodies.length === 1 ? calls : response().toolCalls;
      return Response.json(Model === ResponsesModel
        ? { status: "completed", output: selected.map(call => ({ type: "function_call", id: `fc_${call.id}`, call_id: call.id, name: call.name, arguments: JSON.stringify(call.arguments) })) }
        : { choices: [{ finish_reason: "tool_calls", message: { content: "", tool_calls: selected.map(call => ({ id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } })) } }] });
    });
    const model = withPromptLayout(new Model({ baseUrl: "https://recovery.example.test/v1", apiKey: "fixture", model: "fixture", ...limits }), layout);
    const { renderPromptBlocks } = await import("../src/runtime/prompt-sections.ts");
    const system = renderPromptBlocks([{ key: "system.base", content: "STABLE_RECOVERY_RULES", stability: "stable" }]);
    await completeRecoveryContext({ context, actionId: "a", purpose: "recovery_planning", model,
      invocation: { runId: "batch-wire", phase: "planning", systemPrompt: system.content, systemPromptSections: system.promptSections,
        messages: [{ role: "user", content: userInput }], tools: [{ name: "submit_recovery_decision", description: "Decide", inputSchema: { type: "object" } }] },
    });
    assert.equal(bodies.length, 2);
    const items = Model === ResponsesModel ? bodies[1].input : bodies[1].messages;
    if (Model === ResponsesModel) {
      assert.deepEqual(items.filter((item: any) => item.type === "function_call").map((item: any) => item.call_id), ["read-0", "read-1"]);
      assert.deepEqual(items.filter((item: any) => item.type === "function_call_output").map((item: any) => item.call_id), ["read-0", "read-1"]);
      assert.equal(bodies[0].instructions.split("<runtime_context")[0], bodies[1].instructions.split("<runtime_context")[0]);
    } else {
      assert.deepEqual(items.find((item: any) => item.tool_calls?.length)?.tool_calls.map((call: any) => call.id), ["read-0", "read-1"]);
      assert.deepEqual(items.filter((item: any) => item.role === "tool").map((item: any) => item.tool_call_id), ["read-0", "read-1"]);
      assert.equal(bodies[0].messages[0].content.split("<runtime_context")[0], bodies[1].messages[0].content.split("<runtime_context")[0]);
    }
    assert.match(JSON.stringify(bodies[1]), /CURRENT_USER_AUTHORITY/);
    assert.match(JSON.stringify(bodies[1]), /CURRENT_FAILURE_REQUIRES_NOVEMBER_SOURCE/);
    if (layout === "history-prefix-v1") assert.ok(["system", "developer"].includes(items.at(-1).role));
    assert.equal(bodies[1].promptLayout, undefined);
  });
}

test("a committed selection after a long envelope survives the first Recovery request and has controlled exact readback", () => {
  const tail = "scope: page 2/3, next=31";
  const content = "x".repeat(90000) + tail;
  const context = new RecoveryContext("selection", "planning", { availableResults: [
    { result: { resultId: "one" }, content, selections: [{ pointer: "/coverage", content: tail }, { pointer: "/rows", content: "y".repeat(80000) }] },
    { result: { resultId: "two" }, content: "0" },
  ] });
  const snapshot = context.snapshot();
  const [a, b] = JSON.parse(snapshot.content).availableResults;
  assert.equal(b.content, "0");
  assert.equal(a.selections[0].content, tail);
  assert.equal(a.content.complete, false);
  assert.equal(a.selections[1].content.complete, false);
  assert.ok(a.content.preview.length + a.selections[1].content.preview.length <= 65536);
  assert.ok(context.hasReads);
  const read = context.read({ id: "r", name: "read_recovery_evidence", arguments: { pointer: a.content.pointer, offset: 90000, maxCharacters: 1024 } });
  assert.ok(read.includes(tail));
});
