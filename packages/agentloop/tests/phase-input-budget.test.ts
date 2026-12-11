import assert from "node:assert/strict";
import test from "node:test";
import { admitModelInput, assertInputTokens, estimateProviderInputTokens, inputBudget } from "../src/runtime/model-input-budget.ts";
import { OpenAICompatibleModel, ResponsesModel, InMemoryResponsesReasoningContinuationStore } from "../src/runtime/models.ts";
import { ModelRecoveryPlanner, ModelPlanRevisionAssessor } from "../src/runtime/recovery-planning.ts";
import { ModelStepAssessor } from "../src/planning/assessor.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { renderPromptBlocks, assertModelPromptSections } from "../src/runtime/prompt-sections.ts";
import { withPromptLayout } from "../src/runtime/prompt-configuration.ts";
import { AppError } from "../src/shared/errors.ts";
import type { ModelAdapter, ModelInvocation } from "../src/runtime/contracts.ts";
import { contextSourcesForSections } from "../src/runtime/context-presentation.ts";

const limits = { contextWindowTokens: 128000, maxOutputTokens: 16384 };
const request: ModelInvocation = { runId: "capacity", phase: "planning", systemPrompt: "fixed rules", messages: [{ role: "user", content: "Use exact evidence" }], tools: [] };
const tooLarge = (error: unknown) => error instanceof AppError && error.details?.inputBudgetExceeded === true;
const options = { baseUrl: "https://phase-budget.example.test/v1", apiKey: "fixture-only", model: "custom", ...limits, maxAttempts: 3, retryDelayMs: 0 };
const state = createCanonicalRunState({ runId: "phase-run", userInput: "Explain the observed value", understanding: understandTask({ objective: "Explain the observed value" }) });
const step: any = { id: "leaf", objective: "Explain the observed value", status: "failed", dependencies: [], requiredFacts: [], successCriteria: [{ id: "answer", description: "Explain the observed value", source: "task" }],
  executionBinding: { skillIds: [], targetIds: [], requiredCapabilities: [] } };
const plan: any = { id: "plan", version: 1, runId: state.runId, goal: state.intent.userInput, steps: [step], selectedSkillIds: [] };
const action: any = { id: "recovery", revision: 1, stepId: step.id, state: "recovery_required", kind: "model_turn", replayPolicy: "safe", attempt: 1, maxAttempts: 3 };
const recovery: any = { runId: state.runId, userInput: state.intent.userInput, action, plan, canonicalState: state, events: [], userResponses: [] };
const assessment: any = { runId: state.runId, planId: plan.id, step, canonicalState: state, skills: [], evidence: { candidateOutput: "Observed value: 42", toolCalls: [] } };
const revision: any = { runId: state.runId, userInput: state.intent.userInput, currentPlan: plan, canonicalState: state, proposal: { goal: plan.goal, selectedSkillIds: [], retainedStepIds: [], steps: [] }, retiredStepIds: [], recoveryAction: action };

function failDecision() { return { content: "", finishReason: "tool_calls" as const, toolCalls: [{ id: "decision", name: "submit_recovery_decision", arguments: { actionId: action.id, expectedActionRevision: 1, decision: "fail", rationale: "The requested prerequisite cannot be changed by the authorized actions.", evidenceRefs: [] } }] }; }

test("cd3246ea: 129554 full input tokens cannot fit a declared 128000 window; output and safety also reserve capacity", () => {
  const budget = inputBudget(limits, request);
  assert.deepEqual(budget, { contextWindowTokens: 128000, outputReserveTokens: 16384, safetyMarginTokens: 4096, usableInputTokens: 107520 });
  assert.throws(() => assertInputTokens(129554, limits, request, "recovery"), tooLarge);
  assert.equal(assertInputTokens(107520, limits, request, "recovery").estimatedInputTokens, 107520);
  assert.throws(() => assertInputTokens(107521, limits, request, "recovery"), tooLarge);
  assert.equal(inputBudget(limits, { ...request, maxOutputTokens: 4096 }).usableInputTokens, 119808);
});

test("phase admission uses adapter estimate, includes protected inputs and never modifies evidence or subtracts cache", async () => {
  const snapshot = structuredClone(request); let calls = 0; const events: any[] = [];
  await assert.rejects(admitModelInput({ limits, estimateInputTokens: invocation => { calls++; assert.deepEqual(invocation, request); return 129554; }, complete: async () => { throw Error("must not send"); } }, request, event => { events.push(event); }), tooLarge);
  assert.equal(calls, 1); assert.deepEqual(request, snapshot);
  assert.equal(events[0].type, "model.input_budget.rejected");
  assert.equal(events[0].data.estimatedInputTokens, 129554);
  assert.doesNotMatch(JSON.stringify(events), /Use exact evidence|fixed rules/);
});

for (const phase of ["recovery", "revision", "assessment"] as const) test(`${phase}: sections and admission run on the real phase entry point without telemetry too`, async () => {
  const seen: ModelInvocation[] = []; let estimate = 100;
  const model = withPromptLayout({ limits, estimateInputTokens(invocation) { assertModelPromptSections(invocation); assert.equal(invocation.promptLayout, "history-prefix-v1"); return estimate; }, async complete(invocation) {
    seen.push(invocation); assertModelPromptSections(invocation); assert.ok(invocation.systemPromptSections); assert.ok(invocation.runtimeContext?.promptSections);
    if (phase === "recovery") return failDecision();
    if (phase === "revision") return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "revision", name: "submit_plan_revision_assessment", arguments: { approved: false, feedback: "Current user obligation has no continuation", evidenceRefs: [] } }] };
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "assessment", name: "submit_assessment", arguments: { criteria: [{ criterionId: "answer", satisfied: true, rationale: "Supplied value answers the request", evidenceRefs: ["candidateOutput"], contractCheck: { status: "valid", rationale: "The user requested this value" } }], skills: [], claimDependencies: [], feedback: "", failedBoundary: null, concernResolutions: [] } }] };
  } } as ModelAdapter, "history-prefix-v1");
  const invoke = () => phase === "recovery" ? new ModelRecoveryPlanner(model).decide(recovery) : phase === "revision" ? new ModelPlanRevisionAssessor(model).assess(revision) : new ModelStepAssessor(model).assess(assessment);
  await invoke(); assert.equal(seen.length, 1);
  estimate = 129554; await assert.rejects(invoke(), tooLarge); assert.equal(seen.length, 1, "over-limit phase cannot reach the model");
});

for (const Model of [OpenAICompatibleModel, ResponsesModel]) test(`${Model.name}: final SDK wire rejects oversized input before HTTP and does not retry`, async t => {
  let sends = 0; t.mock.method(globalThis, "fetch", async () => { sends++; throw Error("HTTP must not start"); });
  const model = new Model(options);
  // Force phase/adapter estimates to undercount, as an old proxy or estimator
  // can. The independent post-SDK guard still owns admission to HTTP.
  t.mock.method(model, "estimateInputTokens", () => 10);
  const huge = { ...request, runtimeContext: { id: "large", phase: "planning" as const, ...renderPromptBlocks([{ key: "runtime.base", content: "精确证据".repeat(40000) }]) } };
  const original = structuredClone(huge);
  await assert.rejects(model.complete(huge), error => tooLarge(error) && (error as AppError).details!.stage === "provider_wire");
  assert.equal(sends, 0); assert.deepEqual(huge, original);
});

for (const layout of ["legacy", "stable-prefix-v1", "history-prefix-v1"] as const) test(`Responses ${layout}: encrypted continuation is part of admission`, async t => {
  let sends = 0; t.mock.method(globalThis, "fetch", async () => { sends++; throw Error("must not send"); });
  const store = new InMemoryResponsesReasoningContinuationStore();
  const model = new ResponsesModel({ ...options, promptLayout: layout, reasoningEncryptedContent: true, reasoningContinuationStore: store, reasoningContinuationScope: "scope" });
  const invocation = { ...request, runtimeContext: { id: "current", phase: "planning" as const, ...renderPromptBlocks([{ key: "runtime.base", content: "Current permission is read-only" }]) } };
  const initial = model.estimateInputTokens(invocation);
  const initialItems = model.requestLogContext(invocation, false).providerInputItemCount!;
  store.set("scope", request.runId, [{ type: "reasoning", id: "reasoning", encrypted_content: "x".repeat(480000) }]);
  assert.ok(model.estimateInputTokens(invocation) > initial + 119000);
  assert.equal(model.requestLogContext(invocation, false).providerInputItemCount, initialItems + 1);
  await assert.rejects(model.complete(invocation), tooLarge); assert.equal(sends, 0);
});

test("final wire accounting includes native tail, tools, instructions and opaque continuation", () => {
  const wire = { instructions: "static", input: [{ role: "developer", content: [{ type: "input_text", text: "Current state" }] }, { type: "reasoning", encrypted_content: "opaque" }], tools: [{ type: "function", name: "read", parameters: { type: "object" } }] };
  const total = estimateProviderInputTokens(wire, "responses");
  for (const field of ["instructions", "tools", "input"]) assert.ok(total > estimateProviderInputTokens({ ...wire, [field]: field === "instructions" ? "" : [] }, "responses"));
});

for (const Model of [OpenAICompatibleModel, ResponsesModel]) for (const layout of ["stable-prefix-v1", "history-prefix-v1"] as const) {
  for (const phase of ["recovery", "revision", "assessment"] as const) test(`${Model.name} ${layout} ${phase}: actual phase → SDK body keeps current state privileged and supplied Skill evidence once`, async t => {
    let wire: any; const isResponses = Model === ResponsesModel;
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
      wire = JSON.parse(String(init.body));
      const name = phase === "recovery" ? "submit_recovery_decision" : phase === "revision" ? "submit_plan_revision_assessment" : "submit_assessment";
      const args = phase === "recovery" ? failDecision().toolCalls[0].arguments : phase === "revision" ? { approved: false, feedback: "No useful authorized continuation", evidenceRefs: [] }
        : { criteria: [{ criterionId: "answer", satisfied: true, rationale: "Observed value answers the request", evidenceRefs: ["candidateOutput"], contractCheck: { status: "valid", rationale: "Requested value" } }], skills: [{ skillId: "skill", status: "not_assessed", followed: false, rationale: "QA is advisory", evidenceRefs: [] }], claimDependencies: [], feedback: "", failedBoundary: null, concernResolutions: [] };
      return Response.json(isResponses ? { status: "completed", output: [{ type: "function_call", id: "fc", call_id: "call", name, arguments: JSON.stringify(args) }] }
        : { choices: [{ finish_reason: "tool_calls", message: { content: "", tool_calls: [{ id: "call", type: "function", function: { name, arguments: JSON.stringify(args) } }] } }] });
    });
    const underlying = new Model(options);
    const declarations: number[] = [];
    const complete = underlying.complete.bind(underlying);
    t.mock.method(underlying, "complete", async (invocation, signal) => {
      declarations.push(contextSourcesForSections(invocation.runtimeContext?.promptSections?.sections).length);
      const response = await complete(invocation, signal);
      assert.equal((response.promptDiagnostics!.attempts[0].contextPresentation as any).wireVerified, true);
      return response;
    });
    const adapter = withPromptLayout(underlying, layout);
    let response: any;
    if (phase === "recovery") response = await new ModelRecoveryPlanner(adapter).decide({ ...recovery, userResponses: [{ actionId: "amendment", response: "CURRENT_PERMISSION_READ_ONLY", createdAt: 1 }] });
    else if (phase === "revision") response = await new ModelPlanRevisionAssessor(adapter).assess({ ...revision, recoveryAction: { ...action, metadata: { permission: "CURRENT_PERMISSION_READ_ONLY" } } });
    else response = await new ModelStepAssessor(adapter).assess({ ...assessment, evidence: { ...assessment.evidence, toolCalls: [{ toolCallId: "skill-load", toolName: "load_skill", arguments: { name: "current" }, result: "EXACT_CURRENT_SKILL_BODY", isError: false, invocationStatus: "completed", operationStatus: "succeeded" }] }, contextSummary: "CURRENT_PERMISSION_READ_ONLY", skills: [{ id: "skill", name: "current", instructions: "EXACT_CURRENT_SKILL_BODY", contentHash: "hash", version: 1, sourceKind: "inline", description: "Current", updatedAt: 1, ownerUserId: "owner" }] });
    assert.ok(response); assert.equal(wire.promptLayout, undefined);
    assert.ok(declarations.length > 0 && declarations.every(count => count > 0), "real phase producer supplies typed source declarations");
    const head = isResponses ? wire.instructions : wire.messages[0].content;
    const items = isResponses ? wire.input : wire.messages;
    const all = JSON.stringify(wire);
    assert.ok(all.includes("CURRENT_PERMISSION_READ_ONLY"));
    if (layout === "history-prefix-v1") {
      assert.doesNotMatch(head, /CURRENT_PERMISSION_READ_ONLY|phase-run:|capacity:/);
      assert.ok(["system", "developer"].includes(items.at(-1).role));
      assert.match(JSON.stringify(items.at(-1)), /CURRENT_PERMISSION_READ_ONLY/);
    }
    if (phase === "assessment") {
      assert.equal(all.split("EXACT_CURRENT_SKILL_BODY").length - 1, 1);
      // Historical Skill evidence keeps its existing semantics; it is not
      // promoted into a new active Skill or duplicated as stable authority.
    }
  });
}

test("assessment: a successful authorized history read is budgeted on the very next attempt, with its complete receipt", async () => {
  let calls = 0; let readContent: string | undefined;
  const payload = JSON.stringify({ schema: "fixture/v1", evidence: "exact evidence, no truncation" });
  const model: ModelAdapter = { limits, estimateInputTokens(invocation) {
    const tool = invocation.messages.find(m => m.role === "tool");
    if (tool) { readContent = tool.content; return 129554; }
    return 100;
  }, async complete() { calls++; return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "read", name: "read_result", arguments: { resultId: "rr_11111111-1111-4111-8111-111111111111" } }] }; } };
  await assert.rejects(new ModelStepAssessor(model).assess({ ...assessment, contextReads: { definitions: [{ name: "read_result", description: "Authorized history", inputSchema: { type: "object" } }], execute: async () => payload } }), tooLarge);
  assert.equal(calls, 1); assert.equal(readContent, payload, "budget rejection preserves the complete newly read evidence");
});

test("recovery graph repair retains paired sections and performs admission before the correction call", async () => {
  const feedback = { attempt: 1, stage: "parse", code: "PLANNING_ERROR", feedback: "Duplicate step IDs: repair", evidenceRefs: [],
    proposal: { ...failDecision().toolCalls[0].arguments, decision: "revise_plan", planRevision: { goal: plan.goal, retainedStepIds: [], steps: [{ id: "repair" }, { id: "repair" }] } },
    correction: { invalidField: "planRevision.steps[].id" } };
  let estimateCalls = 0;
  const stop = Error("Captured only; no decision submitted");
  const model: ModelAdapter = { limits, estimateInputTokens(invocation) { estimateCalls++; assertModelPromptSections(invocation); assert.match(invocation.runtimeContext!.content, /contractCorrection/); return 100; }, async complete(invocation) {
    assert.equal(invocation.tools[0].name, "submit_recovery_graph_correction");
    assert.ok(invocation.systemPromptSections!.sections.some(s => s.key === "system.correction" && s.stability === "dynamic"));
    throw stop;
  } };
  await assert.rejects(new ModelRecoveryPlanner(model).decide({ ...recovery, revisionFeedback: [feedback] }), error => error === stop);
  assert.equal(estimateCalls, 1);
});
