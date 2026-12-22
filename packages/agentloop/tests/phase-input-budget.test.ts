import assert from "node:assert/strict";
import test from "node:test";
import { admitModelInput, assertInputTokens, estimateProviderInputTokens, inputBudget } from "../src/runtime/model-input-budget.ts";
import { OpenAICompatibleModel, ResponsesModel, InMemoryResponsesReasoningContinuationStore } from "../src/runtime/models.ts";
import { ModelRecoveryPlanner } from "../src/runtime/recovery-planning.ts";
import { createRuntimeResult } from "../src/runtime/runtime-result.ts";
import { prepareAssessmentResultSet } from "../src/runtime/result-assessment.ts";
import { ModelResultReviewer } from "../src/planning/assessor.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { renderPromptBlocks, assertModelPromptSections } from "../src/runtime/prompt-sections.ts";
import { withPromptLayout } from "../src/runtime/prompt-configuration.ts";
import { buildUserAuthorityContext } from "../src/runtime/user-authority.ts";
import { AppError } from "../src/shared/errors.ts";
import type { ModelAdapter, ModelInvocation } from "../src/runtime/contracts.ts";
import { contextSourcesForSections } from "../src/runtime/context-presentation.ts";

const reviewRequest = { goal: "fixture", candidate: "answer", basis: "observation", attempt: 1 };

const limits = { contextWindowTokens: 128000, maxOutputTokens: 16384 };
const request: ModelInvocation = { runId: "capacity", phase: "planning", systemPrompt: "fixed rules", messages: [{ role: "user", content: "Use exact evidence" }], tools: [] };
const tooLarge = (error: unknown) => error instanceof AppError && error.details?.inputBudgetExceeded === true;
const options = { baseUrl: "https://phase-budget.example.test/v1", apiKey: "fixture-only", model: "custom", ...limits, maxAttempts: 3, retryDelayMs: 0 };
const state = createCanonicalRunState({ runId: "phase-run", userInput: "Explain the observed value", understanding: understandTask({ objective: "Explain the observed value" }) });
const step: any = { id: "leaf", objective: "Explain the observed value", status: "failed", dependencies: [], requiredFacts: [], successCriteria: [{ id: "answer", description: "Explain the observed value", source: "task" }],
  executionBinding: { skillIds: [], targetIds: [], requiredCapabilities: [] } };
const plan: any = { id: "plan", version: 1, runId: state.runId, goal: state.intent.userInput, steps: [step], selectedSkillIds: [] };
const action: any = { id: "recovery", revision: 1, stepId: step.id, state: "recovery_required", kind: "model_turn",  attempt: 1, maxAttempts: 3 };
const recovery: any = { runId: state.runId, userInput: state.intent.userInput, action, plan, canonicalState: state, events: [], userResponses: [] };
const currentState:any={...state,phase:'executing',plan:{id:plan.id,version:1},steps:{leaf:{stepId:'leaf',status:'running',targetIds:[],evidenceRefs:[],updatedAt:1}}};
const observed=createRuntimeResult({kind:'tool',producer:{runId:state.runId,planId:plan.id,stepId:step.id,actionId:'observation',toolCallId:'observed',toolName:'observe'},
  value:{amount:42,note:'EXACT_RESULT_BODY'},publication:{status:'committed'}});
const observedEvidence:any={toolCallId:'observed',toolName:'observe',result:observed.payload.content,resultRef:observed.ref,isError:false,invocationStatus:'completed',operationStatus:'succeeded'};
const resultSet=await prepareAssessmentResultSet({repository:{readAuthorized:async()=>observed} as any,scope:{runId:state.runId,planId:plan.id,stepId:step.id},evidence:[observedEvidence],budgetCharacters:64000});
const assessment:any={runId:state.runId,planId:plan.id,attempt:1,step,canonicalState:currentState,skills:[],resultSet,
  evidence:{candidateOutput:'Observed value: 42',toolCalls:[observedEvidence]}};
const resultJudgment={findings:[]};

function failDecision() { return { content: "", finishReason: "tool_calls" as const, toolCalls: [{ id: "decision", name: "submit_recovery_decision", arguments: { decision: "fail", rationale: "The requested prerequisite cannot be changed by the authorized actions.", evidenceRefs: [] } }] }; }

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

for (const phase of ["recovery", "assessment"] as const) test(`${phase}: sections and admission run on the real phase entry point without telemetry too`, async () => {
  const seen: ModelInvocation[] = []; let estimate = 100;
  const model = withPromptLayout({ limits, estimateInputTokens(invocation) { assertModelPromptSections(invocation); assert.equal(invocation.promptLayout, "history-prefix-v1"); return estimate; }, async complete(invocation) {
    seen.push(invocation); assertModelPromptSections(invocation); assert.ok(invocation.systemPromptSections); assert.ok(invocation.runtimeContext?.promptSections);
    if (phase === "recovery") return failDecision();
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "assessment", name: "submit_review", arguments: resultJudgment }] };
  } } as ModelAdapter, "history-prefix-v1");
  const invoke = () => phase === "recovery" ? new ModelRecoveryPlanner(model).decide(recovery) : new ModelResultReviewer(model).review(assessment, reviewRequest);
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
  for (const phase of ["recovery", "assessment"] as const) test(`${Model.name} ${layout} ${phase}: actual phase → SDK body keeps current state privileged and selected result content once`, async t => {
    let wire: any; const isResponses = Model === ResponsesModel;
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
      wire = JSON.parse(String(init.body));
      const name = phase === "recovery" ? "submit_recovery_decision" : "submit_review";
      const args = phase === "recovery" ? failDecision().toolCalls[0].arguments : resultJudgment;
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
    else response = await new ModelResultReviewer(adapter).review({ ...assessment, evidence: { ...assessment.evidence, toolCalls: [{ toolCallId: "skill-load", toolName: "load_skill", arguments: { name: "current" }, result: "EXACT_CURRENT_SKILL_BODY", isError: false, invocationStatus: "completed", operationStatus: "succeeded" }] }, userAuthority: buildUserAuthorityContext({ userInput: state.intent.userInput, humanLoopAnswers: [{ responseId: "scope-response", requestId: "scope", requestRevision: 1, createdAt: 1, eventSeq: 1, origin: "tool", resumeMode: "continue_step", question: { kind: "input", title: "Scope", prompt: "What access is allowed?", responseType: "form" }, value: "CURRENT_PERMISSION_READ_ONLY" }] }), skills: [{ id: "skill", name: "current", instructions: "EXACT_CURRENT_SKILL_BODY", contentHash: "hash", version: 1, sourceKind: "inline", description: "Current", updatedAt: 1, ownerUserId: "owner" }] }, reviewRequest);
    assert.ok(response); assert.equal(wire.promptLayout, undefined);
    assert.ok(declarations.length > 0 && declarations.every(count => count > 0), "real phase producer supplies typed source declarations");
    const head = isResponses ? wire.instructions : wire.messages[0].content;
    const items = isResponses ? wire.input : wire.messages;
    const all = JSON.stringify(wire);
    assert.ok(all.includes("CURRENT_PERMISSION_READ_ONLY"));
    assert.match(JSON.stringify(items.filter((item: any) => item.role === "user")), /Explain the observed value/);
    assert.doesNotMatch(all, /originalUserInput|currentUserInput/);
    const controls = wire.tools.map((tool: any) => tool.function?.name ?? tool.name);
    if (phase === "assessment") assert.deepEqual(controls, ["submit_review"]);
    else assert.ok(controls.length && controls.every((name: string) => name.startsWith("submit_recovery_")));
    if (layout === "history-prefix-v1") {
      assert.doesNotMatch(head, /CURRENT_PERMISSION_READ_ONLY|phase-run:|capacity:/);
      assert.ok(["system", "developer"].includes(items.at(-1).role));
      assert.match(JSON.stringify(items.at(-1)), /CURRENT_PERMISSION_READ_ONLY/);
    }
    if (phase === "assessment") {
      assert.equal(all.split("EXACT_RESULT_BODY").length - 1, 1);
      assert.equal(all.includes("EXACT_CURRENT_SKILL_BODY"),false);
      // Production workflow bodies do not enter result assessment.
    }
  });
}

test("assessment: incomplete selected evidence cannot open another model or read turn", async () => {
  let calls = 0; let readContent: string | undefined;

  const incompleteResultSet = await prepareAssessmentResultSet({
    repository: { readAuthorized: async () => observed } as any,
    scope: { runId: state.runId, planId: plan.id, stepId: step.id },
    evidence: [observedEvidence], budgetCharacters: 1,
  });
  assert.equal(incompleteResultSet.entries[0].availability, "read_required");
  const model: ModelAdapter = { limits, estimateInputTokens(invocation) {
    const tool = invocation.messages.find(m => m.role === "tool");
    if (tool) { readContent = tool.content; return 129554; }
    return 100;
  }, async complete() { calls++; return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "read", name: "read_result", arguments: { resultId: observed.ref.resultId, pointer: "" } }] }; } };
  const review = await new ModelResultReviewer(model).review({ ...assessment, resultSet: incompleteResultSet,
    contextReads: { definitions: [{ name: "read_result", description: "Selected result", inputSchema: { type: "object" } }], execute: async () => assert.fail("review cannot execute readers") } }, reviewRequest);
  assert.equal(review, undefined);
  assert.equal(calls, 1); assert.equal(readContent, undefined);
});

test("recovery v2 feedback stays dynamic and is budgeted before the next complete replan", async () => {
  const feedback = { attempt: 1, stage: "parse", code: "PLANNING_ERROR", feedback: "Duplicate local keys: repair", evidenceRefs: [],
    proposal: { plan: { schema: "agentloop.planDraft/v2", leaves: [{ key: "repair" }, { key: "repair" }] } },
    correction: { invalidField: "plan.leaves[].key" } };
  const seen: ModelInvocation[] = [];
  let estimateCalls = 0;
  const model = withPromptLayout({ limits, estimateInputTokens(invocation) {
    estimateCalls++; assertModelPromptSections(invocation);
    if (estimateCalls > 1) {
      assert.match(invocation.runtimeContext!.content, /Duplicate local keys: repair/);
      assert.match(invocation.runtimeContext!.content, /plan\.leaves\[\]\.key/);
    }
    return estimateCalls > 2 ? 129554 : 100;
  }, async complete(invocation) {
    assert.deepEqual(invocation.tools.map(tool => tool.name), ["submit_recovery_decision", "submit_recovery_replan"]);
    seen.push(invocation);
    return failDecision();
  } } as ModelAdapter, "history-prefix-v1");
  await new ModelRecoveryPlanner(model).decide(recovery);
  await new ModelRecoveryPlanner(model).decide({ ...recovery, revisionFeedback: [feedback] });
  assert.equal(seen[0].systemPrompt, seen[1].systemPrompt, "rejected-candidate feedback cannot rewrite the stable recovery prefix");
  assert.deepEqual(seen[0].systemPromptSections, seen[1].systemPromptSections);
  assert.doesNotMatch(seen[1].systemPrompt!, /Duplicate local keys/);
  await assert.rejects(new ModelRecoveryPlanner(model).decide({ ...recovery, revisionFeedback: [feedback] }), tooLarge);
  assert.equal(estimateCalls, 6, "capacity repair remains bounded while retaining protected feedback");
  assert.equal(seen.length, 2, "over-limit replan feedback cannot reach the provider");
});
