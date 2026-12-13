import { readLoopStepFrame } from "./fixtures/prompt-context.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { compilePlanDraft, ModelPlanner } from "../src/planning/planner.ts";
import { expandPlanDraft } from "../src/planning/plan-draft.ts";
import { PLAN_DRAFT_TOOL, type PlanDraft } from "../src/planning/plan-draft.ts";
import { admitPlan } from "../src/planning/admission.ts";
import { buildRecoveryRevision } from "../src/planning/recovery-revision.ts";
import { parseRecoveryDecision } from "../src/runtime/recovery-planning.ts";
import { applyPlanFieldEdits, planDiagnostic, readPlanDiagnostics } from "../src/planning/plan-diagnostics.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { PlanRepository } from "../src/planning/plan-repository.ts";
import type { TaskSpec } from "../src/planning/contracts.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import type { ModelAdapter, ModelInvocation } from "../src/runtime/contracts.ts";
import { planningCheckpointFromEvents } from "../src/planning/planning-checkpoint.ts";
import { publicRunEvent } from "../src/runtime/runtime-event-query-service.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { planningCapabilitiesFromToolNames } from "../src/planning/step-execution-binding.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { approvingTestAssessor, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

function task(revision = 1): TaskSpec {
  const userInput = "Explain the supplied total.";
  const state = createCanonicalRunState({ runId: "draft-run", userInput, understanding: understandTask({ objective: userInput,
    resolvedTaskIntent: { schema: "agentloop.conversationTaskIntent/v1", operation: "analysis", requiresExecution: true,
      deliverables: [{ targetId: "answer", purpose: userInput, expectedArtifactCount: 1, action: "none", kind: "none", surface: "conversation" }] } }) });
  return { runId: state.runId, canonicalState: { ...state, revision }, availableSkills: [], availableToolNames: [],
    executionContexts: [{ schema: "agentloop.hostExecutionContext/v1", namespace: "sample-domain", key: "scope", revision: "1",
      kind: "execution_constraint", targetIds: ["answer"], content: { selection: "scope-1" } }] };
}
const draft: PlanDraft = { schema: "agentloop.planDraft/v1", leaves: [{ key: "answer-local", objective: "Explain the total.", targetIds: ["answer"] }] };

test("host and model draft compilation share goal, scoped contexts and persisted execution semantics", async () => {
  const input = task();
  const host = compilePlanDraft(draft, input);
  const model = await new ModelPlanner({ limits: { contextWindowTokens: 128000, maxOutputTokens: 8192 }, complete: async () => ({ content: "", finishReason: "tool_calls",
    toolCalls: [{ id: "draft", name: PLAN_DRAFT_TOOL.name, arguments: draft }] }) }).plan(input);
  assert.deepEqual(model, host);
  assert.equal(host.goal, input.canonicalState.intent.userInput);
  assert.equal(host.steps[0]!.id, "outcome.1");
  const admitted = admitPlan({ runId: input.runId, proposal: host, canonicalState: input.canonicalState, availableSkills: [], availableToolNames: new Set() });
  const db = new AppDatabase(":memory:");
  try {
    await db.prepare("INSERT INTO runs(id, owner_user_id, depth, allow_dangerous_tools, status, input, created_at) VALUES (?, 'owner', 0, 0, 'running', ?, 1)")
      .run(input.runId, input.canonicalState.intent.userInput);
    const plans = new PlanRepository(db); await plans.create(admitted);
    const reloaded = await plans.get(admitted.id);
    assert.deepEqual(reloaded.steps[0]!.executionBinding.executionContexts, input.executionContexts);
    const grant = createCapabilityGrant({ actorUserId: "owner", runId: input.runId, planId: reloaded.id, stepId: reloaded.steps[0]!.id, depth: 0,
      allowedToolNames: [], allowedSkillIds: [], executionContexts: reloaded.steps[0]!.executionBinding.executionContexts });
    assert.deepEqual(grant.executionContexts, input.executionContexts);
    assert.throws(() => { (grant.executionContexts![0]!.content as any).selection = "different"; }, TypeError);
    assert.equal(input.executionContexts![0]!.content.selection, "scope-1");
    assert.equal(grant.allowedToolNames.size, 0, "context does not grant tools");
    const decision = parseRecoveryDecision({ id: "repair", name: "submit_recovery_decision", arguments: {
      actionId: "review", expectedActionRevision: 1, decision: "revise_plan", rationale: "Change strategy", evidenceRefs: [],
      planRevision: { basePlanVersion: reloaded.version, retainedStepIds: [], stepReplacements: [{ stepId: "outcome.1", replacementStepId: "repair" }],
        steps: [{ contractMode: "inherit_replacement", id: "repair", objective: "Explain with the corrected strategy.", dependencies: [], skillIds: [], requiredCapabilities: [] }] },
    } }, input.canonicalState, reloaded);
    const expanded = buildRecoveryRevision(decision.planRevision!, reloaded);
    assert.deepEqual(expanded.steps[0]!.executionContexts, input.executionContexts);
    assert.deepEqual(expanded.steps[0]!.successCriteria, reloaded.steps[0]!.successCriteria.filter(c => !c.id.startsWith("delivery_target:")));
  } finally { await db.close(); }
});

test("v2 Planner instructions use current capability fields and distinguish prerequisite leaves from prerequisite rounds", async () => {
  const input = { ...task(), availableCapabilities: [{ id: "artifact_acceptance", category: "artifact_verification",
    produces: ["artifact_acceptance", "artifact_path", "artifact_non_empty"] as const, sourceKinds: [], sideEffect: "workspace_write" as const, risk: "low" as const }] };
  let invocation: ModelInvocation | undefined;
  const candidate = { schema: "agentloop.planDraft/v2", leaves: [{ key: "answer", objective: "Explain the supplied total.",
    targetIds: ["answer"], execution: { kind: "conversation" } }] };
  await new ModelPlanner({ limits: TEST_MODEL_LIMITS, complete: async request => {
    invocation = request;
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "draft-v2", name: "submit_outcome_plan", arguments: candidate }] };
  } }, { draftProtocol: "v2" }).plan(input);
  assert.equal(invocation?.plannerRequest, true);
  assert.match(invocation?.systemPrompt ?? "", /execution\.capabilityIds only when execution\.kind=capabilities/u);
  assert.doesNotMatch(invocation?.systemPrompt ?? "", /requiredCapabilities uses only availableCapabilities IDs/u);
  assert.match(invocation?.systemPrompt ?? "", /leave roundScope unset when a delivery leaf is present/u);
  assert.match(invocation?.systemPrompt ?? "", /separate source-acquisition round with no delivery leaves/u);
  const schema = invocation?.tools[0]?.inputSchema as any;
  assert.deepEqual(schema.properties.leaves.items.properties.receipts.items.enum,
    ["artifact_path", "artifact_non_empty", "artifact_acceptance"]);
  assert.ok(!schema.properties.leaves.items.properties.receipts.items.enum.includes("format_matches_request"),
    "receipt choices must have a producer in the current Run capability catalog");
});

test("draft diagnostics collect incompatible prerequisite-round and result-scope choices together", () => {
  const candidate: any = { schema: "agentloop.planDraft/v2", shape: "fact_then_produce", roundScope: {
    kind: "prerequisite", targetIds: ["answer"], purpose: "Resolve the source", completionBoundary: "Directory Result exists.", continuation: "Produce the answer." },
    leaves: [
      { key: "source", objective: "Resolve the source.", role: "fact_acquisition", targetIds: [], execution: { kind: "conversation" },
        resultRequirements: [{ id: "source-result", description: "The source result for the answer", basis: { kind: "necessary_condition",
          targetIds: ["answer"], rationale: "The source result supports the requested answer." }, blocking: true }] },
      { key: "answer", objective: "Explain the supplied total.", role: "deliver", targetIds: ["answer"], dependsOn: ["source"], execution: { kind: "conversation" } },
    ] };
  let diagnostics: NonNullable<ReturnType<typeof readPlanDiagnostics>> = [];
  try { expandPlanDraft(candidate, "same goal"); } catch (error: any) { diagnostics = readPlanDiagnostics(error.details) ?? []; }
  assert.deepEqual(diagnostics.map(item => item.pointer).sort(), ["/leaves/0/requiredFacts", "/leaves/0/resultRequirements", "/roundScope"]);
  const preservedFact = { id: "source-result", description: "The source result for the answer", evidenceKinds: ["source_summary"],
    basis: candidate.leaves[0].resultRequirements[0].basis };
  const corrected = applyPlanFieldEdits(candidate, 1, diagnostics, { expectedRevision: 1, edits: [
    { pointer: "/roundScope", remove: true }, { pointer: "/leaves/0/resultRequirements", value: [] },
    { pointer: "/leaves/0/requiredFacts", value: [preservedFact] },
  ] });
  assert.deepEqual((corrected as any).leaves[0].resultRequirements, []);
  assert.deepEqual((corrected as any).leaves[0].requiredFacts, [preservedFact]);
  assert.equal((corrected as any).roundScope, undefined);
  assert.equal((expandPlanDraft(corrected, "same goal").leaves as unknown[]).length, 2);
});

test("Planner repairs prerequisite leaf ownership in one field-correction turn and reaches Admission", async () => {
  const base = task();
  const availableToolNames = ["computer_read_file"];
  const input: TaskSpec = { ...base, availableToolNames,
    availableCapabilities: planningCapabilitiesFromToolNames(availableToolNames),
  };
  const candidate = { schema: "agentloop.planDraft/v2", shape: "fact_then_produce", roundScope: {
    kind: "prerequisite", targetIds: ["answer"], purpose: "Acquire the supplied evidence.",
    completionBoundary: "Source facts are ready.", continuation: "Use the facts to answer the user." },
    leaves: [
      { key: "source", objective: "Read the supplied evidence.", role: "fact_acquisition", targetIds: [],
        execution: { kind: "capabilities", capabilityIds: ["workspace_file_read"] },
        requiredFacts: [{ id: "supplied-total", description: "The supplied total", evidenceKinds: ["source_summary"],
          basis: { kind: "user_requirement", targetIds: ["answer"], rationale: "The requested answer depends on the supplied total." } }],
        resultRequirements: [{ id: "result-value", description: "The value required by the answer",
          basis: { kind: "necessary_condition", targetIds: ["answer"], rationale: "The source value supports the requested answer." }, blocking: true }] },
      { key: "answer", objective: "Explain the supplied total.", role: "deliver", targetIds: ["answer"], dependsOn: ["source"],
        execution: { kind: "conversation" } },
    ] };
  const requests: ModelInvocation[] = [];
  const model: ModelAdapter = { limits: TEST_MODEL_LIMITS, complete: async invocation => {
    requests.push(invocation);
    if (requests.length === 1) return { content: "", finishReason: "tool_calls", toolCalls: [
      { id: "invalid-plan", name: "submit_outcome_plan", arguments: candidate },
    ] };
    return { content: "", finishReason: "tool_calls", toolCalls: [
      { id: "field-repair", name: "submit_plan_field_correction", arguments: { expectedRevision: 1, edits: [
        { pointer: "/roundScope", remove: true },
        { pointer: "/leaves/0/resultRequirements", value: [] },
      ] } },
    ] };
  } };
  const plan = await new ModelPlanner(model, { draftProtocol: "v2", maxPlanningTurns: 2 }).plan(input);
  assert.equal(requests.length, 2);
  assert.equal(requests[1]!.tools[0]!.name, "submit_plan_field_correction");
  assert.doesNotMatch(requests[1]!.runtimeContext!.content, /<planning_context|<available_skills/u);
  assert.ok(requests[1]!.runtimeContext!.content.length < requests[0]!.runtimeContext!.content.length);
  const correction = JSON.parse(requests[1]!.runtimeContext!.promptSections!.sections.find(section => section.key === "runtime.correction")!.content);
  assert.deepEqual(correction.candidate, candidate);
  assert.equal(correction.userAuthority.originalUserInput, input.canonicalState.intent.userInput);
  assert.deepEqual(correction.currentChoices.targets.map((target: any) => target.id), ["answer"]);
  assert.deepEqual(requests[1]!.systemPromptSections, requests[0]!.systemPromptSections,
    "local correction leaves the fixed instruction prefix unchanged");
  assert.equal(plan.roundScope, undefined);
  assert.deepEqual(plan.steps.map(step => step.id), ["outcome.1", "outcome.2"]);
  assert.deepEqual(plan.steps[0]!.dependencies, []);
  assert.deepEqual(plan.steps[1]!.dependencies, ["outcome.1"]);
  assert.deepEqual(plan.steps[0]!.requiredFacts?.map(fact => fact.id), ["supplied-total"]);
});

test("scoped host context follows prerequisite support and a second technical replacement without becoming model authority", () => {
  const input = task();
  const basis = { kind: "necessary_condition" as const, targetIds: ["answer"], rationale: "The supplied observation is needed for the requested answer." };
  const proposal = compilePlanDraft({ schema: "agentloop.planDraft/v1", leaves: [
    { key: "source", objective: "Acquire the supplied input.", targetIds: [], requiredFacts: [{ id: "value", description: "The supplied total", evidenceKinds: ["source_summary"], basis }] },
    { key: "deliver", objective: "Explain the input.", targetIds: ["answer"], dependsOn: ["source"] },
  ] }, input);
  assert.equal(proposal.shape, "fact_then_produce");
  assert.deepEqual(proposal.steps.map(step => step.executionContexts), [input.executionContexts, input.executionContexts]);
  let plan = admitPlan({ runId: input.runId, canonicalState: input.canonicalState, proposal: compilePlanDraft(draft, input), availableSkills: [], availableToolNames: new Set() });
  for (const version of [1, 2]) {
    const old = plan.steps[0]!;
    const compiled = buildRecoveryRevision({ goal: plan.goal, basePlanVersion: plan.version, selectedSkillIds: [],
      stepReplacements: [{ stepId: old.id, replacementStepId: `replacement.${version}` }], steps: [{ id: `replacement.${version}`, objective: "Continue with a changed strategy.",
        dependencies: [], skillIds: [], requiredCapabilities: [], contractMode: "inherit_replacement", successCriteria: undefined as any }] }, plan);
    const next = admitPlan({ runId: input.runId, canonicalState: input.canonicalState, currentPlan: plan, proposal: compiled, availableSkills: [], availableToolNames: new Set() });
    assert.deepEqual(next.steps[0]!.executionBinding.executionContexts, input.executionContexts);
    plan = { ...next, version: plan.version + 1 };
  }
  assert.throws(() => compilePlanDraft({ ...draft, leaves: [{ ...draft.leaves[0], executionContexts: input.executionContexts }] } as any, input), /Unrecognized key/);
});

test("real Runtime passes admitted scoped context to a domain tool and preserves it through recovery", async () => {
  const database = new AppDatabase(":memory:");
  let observations = 0, replacementRan = false;
  try {
    const runs = new RunService({ database, skills: new SkillService(database), assessmentMode: "model", maxSteps: 3,
      plannerFactory: () => ({ plan: async input => compilePlanDraft({ schema: "agentloop.planDraft/v1", leaves: [{ key: "answer", objective: "Observe and explain the scoped value.",
        targetIds: ["answer"], requiredCapabilities: ["authorized_tool_use", "conversation_delivery"] }] }, { ...input, executionContexts: [{
          schema: "agentloop.hostExecutionContext/v1", namespace: "fixture", key: "scope", revision: "1", kind: "execution_constraint", targetIds: ["answer"], content: { selection: "scope-a" },
        }] }) }),
      tools: [{ name: "observe_scoped_value", description: "Read the supplied scoped value.", inputSchema: { type: "object" }, replaySafe: true, executionMode: "parallel",
        parse: input => input, execute: async (context, _input) => {
          assert.equal(context.grant.executionContexts![0]!.content.selection, "scope-a");
          assert.ok(Object.isFrozen(context.grant.executionContexts![0]!.content));
          return { value: 42, observations: ++observations };
        } }],
      assessorFactory: () => ({ assess: async input => {
        const assessment = await approvingTestAssessor().assess(input);
        if (input.step.id !== "outcome.1") return assessment;
        return { ...assessment, approved: false, criteria: assessment.criteria.map(criterion => ({ ...criterion, satisfied: false })), feedback: "Correct the explanation using the existing input.",
          failedBoundary: { stepId: input.step.id, suggestedRepairShape: "revise_plan" as const, missingEvidenceKinds: [], violatedSkillRequirements: [], reusableEvidenceRefs: [] } };
      } }),
      recoveryPlannerFactory: () => ({ decide: async input => ({ actionId: input.action.id, expectedActionRevision: input.action.revision, decision: "revise_plan",
        rationale: "Change explanation while keeping scoped input.", evidenceRefs: [], planRevision: { basePlanVersion: input.plan!.version, goal: input.plan!.goal, selectedSkillIds: [], retainedStepIds: [],
          stepReplacements: [{ stepId: "outcome.1", replacementStepId: "repair" }], steps: [{ id: "repair", objective: "Explain the same scoped input correctly.", dependencies: [], skillIds: [],
            requiredCapabilities: ["conversation_delivery"], contractMode: "inherit_replacement", successCriteria: undefined as any,
            additionalInputResultRefs: [input.availableResults!.find(result => result.producer.toolName === "observe_scoped_value")!.result] }] } }) }),
      planRevisionAssessorFactory: () => ({ assess: async input => {
        assert.equal(input.proposal.steps.find(step => step.id === "repair")!.executionContexts![0]!.content.selection, "scope-a");
        return { approved: true, feedback: "", evidenceRefs: [] };
      } }),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (request.tools.some(tool => tool.name === "resolve_conversation_turn")) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "resolve", name: "resolve_conversation_turn", arguments: {
          mode: "execute", relation: "new_goal", inputMode: "none", effectiveGoal: "Explain the supplied scoped value.", evidenceDemand: "none", evidenceStrategy: "none",
          sourceBinding: { mode: "none", visibleDirectoryIds: [] }, userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
          taskIntent: { schema: "agentloop.conversationTaskIntent/v1", operation: "analysis", requiresExecution: true, deliverables: [{ targetId: "answer", purpose: "Explain the scoped value.", expectedArtifactCount: 1, action: "none", kind: "none", surface: "conversation" }] },
        } }] };
        if (!observations) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "observe", name: "observe_scoped_value", arguments: {} }] };
        const context = request.runtimeContext!.content;
        if (context.includes('"id":"repair"')) {
          replacementRan = true;
          assert.match(context, /bound_result_inputs/);
          assert.match(context, /scope-a/);
          return { content: "The supplied scoped value is 42.", finishReason: "stop", toolCalls: [] };
        }
        return { content: "Incomplete answer.", finishReason: "stop", toolCalls: [] };
      } }),
    });
    const run = await runs.executeConversation("owner", "Explain the supplied scoped value.");
    assert.equal(run.status, "completed", JSON.stringify((await runs.events("owner", run.id)).filter(event => /failed|rejected/u.test(event.type))));
    assert.equal(observations, 1); assert.equal(replacementRan, true);
    const plan = await new PlanRepository(database).getByRun(run.id);
    assert.equal(plan.steps.find(step => step.id === "repair")!.executionBinding.executionContexts![0]!.content.selection, "scope-a");
  } finally { await database.close(); }
});

test("draft parser collects independent errors and field correction retains unrelated decisions", async () => {
  const candidate = { ...draft, leaves: [{ ...draft.leaves[0], targetIds: "answer", requiredCapabilities: "conversation_delivery" }] };
  const events: any[] = []; let calls = 0;
  const result = await new ModelPlanner({ limits: { contextWindowTokens: 128000, maxOutputTokens: 8192 }, complete: async request => {
    calls++;
    if (calls === 1) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "invalid", name: PLAN_DRAFT_TOOL.name, arguments: candidate }] };
    assert.equal(request.tools[0]!.name, "submit_plan_field_correction");
    const correction = JSON.parse(request.runtimeContext!.promptSections!.sections.find(s => s.key === "runtime.correction")!.content);
    assert.equal(correction.revision, 1);
    assert.equal(correction.diagnostics.length, 2);
    assert.equal(correction.candidate.leaves[0].objective, candidate.leaves[0].objective);
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "corrected", name: "submit_plan_field_correction", arguments: {
      expectedRevision: 1, edits: [{ pointer: "/leaves/0/targetIds", value: ["answer"] }, { pointer: "/leaves/0/requiredCapabilities", value: ["conversation_delivery"] }],
    } }] };
  } }).plan(task(), undefined, async event => { events.push(event); });
  assert.equal(calls, 2);
  assert.equal(result.steps[0]!.objective, candidate.leaves[0]!.objective);
  assert.equal(events.filter(e => e.type === "planning.draft.received").length, 2);
  assert.equal(events.find(e => e.type === "planning.draft.rejected").data.diagnostics.length, 2);
  const diagnostic = planDiagnostic("leaves[0].targetIds", "answer", "array");
  assert.throws(() => applyPlanFieldEdits(candidate, 2, [diagnostic], { expectedRevision: 1, edits: [] }), /stale/);
  assert.throws(() => applyPlanFieldEdits(candidate, 1, [diagnostic], { expectedRevision: 1, edits: [{ pointer: "/leaves/0/objective", value: "changed" }] }), /undeclared/);
});

test("future Result repair can clear one wholly invalid input array while preserving sibling decisions", async () => {
  const input = task();
  const candidate = { ...draft, leaves: [{ ...draft.leaves[0], inputs: [{ kind: "result", id: "rr_future-leaf-output" }] }] };
  const events: any[] = [];
  let calls = 0;
  const proposal = await new ModelPlanner({ limits: { contextWindowTokens: 128000, maxOutputTokens: 8192 }, complete: async request => {
    calls++;
    if (calls === 1) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "invalid-input", name: PLAN_DRAFT_TOOL.name, arguments: candidate }] };
    assert.equal(request.tools[0]!.name, "submit_plan_field_correction");
    const correction = JSON.parse(request.runtimeContext!.promptSections!.sections.find(section => section.key === "runtime.correction")!.content);
    assert.deepEqual(correction.diagnostics[0].allowedPaths, ["leaves[0].inputs[0]"]);
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "clear-invalid-input", name: "submit_plan_field_correction", arguments: {
      expectedRevision: 1, edits: [{ pointer: "/leaves/0/inputs", remove: true }],
    } }] };
  } }).plan(input, undefined, async event => { events.push(event); });
  assert.equal(calls, 2);
  assert.equal(proposal.steps[0]!.inputResultRefs, undefined);
  assert.equal(events.filter(event => event.type === "planning.draft.rejected").length, 1);
  assert.equal(events.some(event => event.type === "planning.outcome_plan.admitted"), true);

  const mixed = { ...candidate, leaves: [{ ...candidate.leaves[0], inputs: [
    { kind: "result", id: "rr_future-leaf-output" }, { kind: "uploaded_source", id: "valid-source" },
  ] }] };
  const invalidInputDiagnostic = planDiagnostic("leaves[0].inputs[0]", mixed.leaves[0]!.inputs[0], "existing Result", ["leaves[0].inputs[0]"]);
  const withPointer = { ...invalidInputDiagnostic, pointer: "/leaves/0/inputs/0", removable: true };
  assert.throws(() => applyPlanFieldEdits(mixed, 1, [withPointer], {
    expectedRevision: 1, edits: [{ pointer: "/leaves/0/inputs", value: [] }],
  }), /undiagnosed members/);
});

test("draft schema rejects execution methods as facts and does not invent source/input authority", () => {
  const input = task();
  assert.throws(() => compilePlanDraft({ ...draft, goal: "forged" } as any, input), /Unrecognized key/);
  assert.throws(() => compilePlanDraft({ ...draft, leaves: [{ ...draft.leaves[0], requiredFacts: [{ id: "method", description: "run tool", evidenceKinds: ["source_summary"], basis: { kind: "execution_method", targetIds: ["answer"], rationale: "method" } }] }] } as any, input), /user_requirement|necessary_condition/);
  const forged = compilePlanDraft({ ...draft, leaves: [{ ...draft.leaves[0], inputs: [{ kind: "result", id: "rr_00000000-0000-0000-0000-000000000001" }] }] }, input);
  assert.throws(() => admitPlan({ runId: input.runId, proposal: forged, canonicalState: input.canonicalState, availableSkills: [], availableToolNames: new Set() }), /unavailable Runtime Result/);
  assert.throws(() => compilePlanDraft({ ...draft, leaves: [{ ...draft.leaves[0], dependsOn: ["absent"] }] }, input), /unknown dependency/);
});

test("empty input/receipt selections add no obligations and unknown fields are removed only at diagnosed paths", () => {
  const input = task();
  assert.deepEqual(compilePlanDraft({ ...draft, leaves: [{ ...draft.leaves[0], inputs: [], receipts: [] }] }, input), compilePlanDraft(draft, input));
  const candidate = { ...draft, leaves: [{ ...draft.leaves[0], "unknown.field/~": { unexpected: true } }] };
  let diagnostics: ReturnType<typeof readPlanDiagnostics>;
  try { compilePlanDraft(candidate as any, input); } catch (error: any) { diagnostics = readPlanDiagnostics(error.details); }
  assert.equal(diagnostics![0]!.pointer, "/leaves/0/unknown.field~1~0");
  const corrected = applyPlanFieldEdits(candidate, 1, diagnostics!, { expectedRevision: 1, edits: [{ pointer: diagnostics![0]!.pointer, remove: true }] });
  assert.deepEqual(corrected, draft);
  assert.deepEqual(candidate.leaves[0]!["unknown.field/~"], { unexpected: true });
});

test("interrupted planning restores the exact rejected candidate without resetting its budget or publishing it", async () => {
  const journal: any[] = [];
  const input = task();
  const invalid = { ...draft, leaves: [{ ...draft.leaves[0], targetIds: "answer" }] };
  await assert.rejects(new ModelPlanner({ limits: { contextWindowTokens: 128000, maxOutputTokens: 8192 }, complete: async () => ({ content: "", finishReason: "tool_calls",
    toolCalls: [{ id: "draft", name: PLAN_DRAFT_TOOL.name, arguments: invalid }] }) }).plan(input, undefined, async event => {
      journal.push(JSON.parse(JSON.stringify(event)));
      if (event.type === "planning.draft.rejected") throw new Error("simulated process interruption after durable write");
    }), /simulated process interruption/);
  const checkpoint = planningCheckpointFromEvents(JSON.parse(JSON.stringify(journal)));
  assert.ok(checkpoint);
  assert.deepEqual(checkpoint.candidate, invalid);
  const publicEvent = publicRunEvent({ ...journal.find(event => event.type === "planning.draft.rejected"), seq: 3, createdAt: 1 });
  assert.equal(Object.hasOwn(publicEvent.data, "privatePlanDraft"), false);
  let calls = 0;
  const model = { limits: { contextWindowTokens: 128000, maxOutputTokens: 8192 }, complete: async (request: ModelInvocation) => {
    calls++;
    assert.equal(request.tools[0]!.name, "submit_plan_field_correction");
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "correct", name: "submit_plan_field_correction", arguments: {
      expectedRevision: 1, edits: [{ pointer: "/leaves/0/targetIds", value: ["answer"] }],
    } }] };
  } };
  await new ModelPlanner(model, { maxPlanningTurns: 2 }).plan({ ...input, planningCheckpoint: checkpoint });
  assert.equal(calls, 1);
  await assert.rejects(new ModelPlanner(model, { maxPlanningTurns: 1 }).plan({ ...input, planningCheckpoint: checkpoint }), /targetIds/);
  assert.equal(calls, 1, "an exhausted checkpoint cannot obtain an extra request after restart");
  let differentCalls = 0;
  await new ModelPlanner({ ...model, complete: async request => {
    differentCalls++;
    assert.equal(request.tools[0]!.name, "submit_outcome_plan");
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "new", name: "submit_outcome_plan", arguments: draft }] };
  } }).plan({ ...task(2), planningCheckpoint: checkpoint });
  assert.equal(differentCalls, 1, "a changed authority revision cannot inherit an old correction");
});

for (const Model of [OpenAICompatibleModel, ResponsesModel]) for (const layout of ["stable-prefix-v1", "history-prefix-v1"] as const) {
  test(`Planner final HTTP preserves stable rules and dynamic authority: ${Model.name}/${layout}`, async t => {
    const bodies: any[] = [];
    const capture: ModelInvocation[] = [];
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify(Model === ResponsesModel
        ? { id: "response", status: "completed", output: [{ type: "function_call", call_id: "plan", name: PLAN_DRAFT_TOOL.name, arguments: JSON.stringify(draft) }] }
        : { choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: "", tool_calls: [{ id: "plan", type: "function", function: { name: PLAN_DRAFT_TOOL.name, arguments: JSON.stringify(draft) } }] } }] }), { headers: { "content-type": "application/json" } });
    });
    const model = new Model({ baseUrl: "https://draft.example.test/v1", apiKey: "test-key", model: "test", contextWindowTokens: 128000, maxOutputTokens: 8192, maxAttempts: 1, promptLayout: layout });
    const wrapped = { limits: model.limits, complete: async (request: ModelInvocation) => { capture.push(request); return model.complete(request); } };
    await new ModelPlanner(wrapped).plan(task(1)); await new ModelPlanner(wrapped).plan(task(2));
    assert.equal(capture[0]!.systemPromptSections!.sections.filter(s => s.stability === "stable").map(s => s.content).join(""),
      capture[1]!.systemPromptSections!.sections.filter(s => s.stability === "stable").map(s => s.content).join(""));
    assert.deepEqual(bodies[0].tools, bodies[1].tools);
    assert.equal(bodies[0].promptLayout, undefined);
    assert.match(JSON.stringify(bodies[1]), /agentloop.planDraft\/v1/);
    const native = bodies[1].messages ?? bodies[1].input;
    const nativeText = [bodies[1].instructions ?? "", ...native.map((message: any) => typeof message.content === "string" ? message.content : message.content?.map((part: any) => part.text ?? "").join(""))].join("\n");
    const encodedContext = nativeText.match(/<runtime_context[^>]*>\n([^\n]+)\n<\/runtime_context>/u);
    assert.ok(encodedContext);
    const runtimeContent = JSON.parse(encodedContext[1]!).content;
    const planningView = JSON.parse(runtimeContent.match(/<planning_context[^>]*>\n([^\n]+)\n<\/planning_context>/u)![1]);
    assert.equal(planningView.canonicalRunState.revision, 2, "latest canonical revision reaches the native request");
    if (layout === "history-prefix-v1") {
      const tail = (bodies[1].messages ?? bodies[1].input).at(-1);
      assert.ok(["system", "developer"].includes(tail.role));
      assert.match(JSON.stringify(tail), /planningDecisionView/);
    }
  });
}

for (const Model of [OpenAICompatibleModel, ResponsesModel]) {
  for (const layout of ["stable-prefix-v1", "history-prefix-v1"] as const) test(`compact Plan correction reaches final HTTP with current authority: ${Model.name}/${layout}`, async t => {
    const bodies: any[] = [];
    const invalid = { ...draft, leaves: [{ ...draft.leaves[0], targetIds: "answer" }] };
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      const first = bodies.length === 1;
      const name = first ? PLAN_DRAFT_TOOL.name : "submit_plan_field_correction";
      const args = first ? invalid : { expectedRevision: 1, edits: [{ pointer: "/leaves/0/targetIds", value: ["answer"] }] };
      return new Response(JSON.stringify(Model === ResponsesModel
        ? { id: "response", status: "completed", output: [{ type: "function_call", call_id: "call", name, arguments: JSON.stringify(args) }] }
        : { choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: "", tool_calls: [{ id: "call", type: "function", function: { name, arguments: JSON.stringify(args) } }] } }] }),
      { headers: { "content-type": "application/json" } });
    });
    const model = new Model({ baseUrl: "https://correction.example.test/v1", apiKey: "test-key", model: "test",
      contextWindowTokens: 128000, maxOutputTokens: 8192, maxAttempts: 1, promptLayout: layout });
    const proposal = await new ModelPlanner(model, { maxPlanningTurns: 2 }).plan(task());
    assert.equal(bodies.length, 2);
    assert.equal(proposal.steps[0]!.objective, draft.leaves[0]!.objective);
    const textOf = (body: any) => [body.instructions ?? "", ...((body.messages ?? body.input) as any[])
      .map(message => typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? ""))].join("\n");
    assert.match(textOf(bodies[0]), /planningDecisionView/u);
    assert.doesNotMatch(textOf(bodies[1]), /planningDecisionView|<available_skills/u);
    assert.match(textOf(bodies[1]), /planDraftCorrection/u);
    assert.match(textOf(bodies[1]), /Explain the supplied total/u);
    const native = bodies[1].messages ?? bodies[1].input;
    if (Model === ResponsesModel && layout === "stable-prefix-v1") {
      assert.match(bodies[1].instructions, /planDraftCorrection/u);
    } else {
      const current = layout === "history-prefix-v1" ? native.at(-1)
        : native.find((message: any) => /planDraftCorrection/u.test(JSON.stringify(message)));
      assert.ok(["system", "developer"].includes(current.role));
    }
    assert.equal(bodies[1].promptLayout, undefined);
  });
}

test("invalid future Result selections can be removed by original index without changing dependencies or valid inputs", () => {
  const candidate: any = { ...draft, leaves: [{ ...draft.leaves[0], inputs: [
    { kind: "result", id: "future-first" }, { kind: "uploaded_source", id: "src_current" },
    { kind: "result", id: "future-second" }, { kind: "visible_directory", id: "visible_current" },
  ] }] };
  let diagnostics: NonNullable<ReturnType<typeof readPlanDiagnostics>> = [];
  try { compilePlanDraft(candidate, task()); } catch (error: any) { diagnostics = readPlanDiagnostics(error.details)!; }
  assert.equal(diagnostics.length, 2);
  assert.ok(diagnostics.every(diagnostic => diagnostic.removable));
  const edits = diagnostics.map(diagnostic => ({ pointer: diagnostic.pointer, remove: true }));
  const corrected: any = applyPlanFieldEdits(candidate, 1, diagnostics, { expectedRevision: 1, edits });
  assert.deepEqual(corrected.leaves[0].inputs, [candidate.leaves[0].inputs[1], candidate.leaves[0].inputs[3]]);
  assert.equal(candidate.leaves[0].inputs.length, 4, "the persisted candidate is immutable");
  assert.equal((expandPlanDraft(corrected, "same goal").leaves as unknown[]).length, 1);
  assert.throws(() => applyPlanFieldEdits(candidate, 1, diagnostics, { expectedRevision: 1,
    edits: [{ pointer: "/leaves/0/inputs/1", remove: true }] }), /undeclared/);
  assert.throws(() => applyPlanFieldEdits(candidate, 1, [planDiagnostic("leaves[0]", {}, "object")], {
    expectedRevision: 1, edits: [{ pointer: "/leaves/0", remove: true }],
  }), /cannot remove/);
  const replacement: any = applyPlanFieldEdits(candidate, 1, diagnostics, { expectedRevision: 1,
    edits: [{ pointer: diagnostics[0]!.pointer, value: { kind: "result", id: "rr_00000000-0000-0000-0000-000000000001" } }, edits[1]] });
  replacement.leaves[0].inputs = [replacement.leaves[0].inputs[0]];
  assert.throws(() => admitPlan({ runId: task().runId, proposal: compilePlanDraft(replacement, task()), canonicalState: task().canonicalState,
    availableSkills: [], availableToolNames: new Set() }), /unavailable Runtime Result/);
});

test("Planner repairs an invalid selection and reopens old field-only diagnostics using current semantics", async () => {
  const input = task();
  const invalid: any = { ...draft, leaves: [{ ...draft.leaves[0], inputs: [{ kind: "result", id: "future-output" }] }] };
  let calls = 0;
  const model = { limits: TEST_MODEL_LIMITS, complete: async (request: ModelInvocation) => {
    calls++;
    if (calls === 1) {
      assert.match(JSON.stringify(request.tools), /future output|Future outputs/);
      assert.match(request.systemPrompt, /local leaf key belongs only in dependsOn/);
      return { content: "", finishReason: "tool_calls" as const, toolCalls: [{ id: "bad", name: PLAN_DRAFT_TOOL.name, arguments: invalid }] };
    }
    const correction = JSON.parse(request.runtimeContext!.promptSections!.sections.find(s => s.key === "runtime.correction")!.content);
    assert.equal(correction.diagnostics[0].pointer, "/leaves/0/inputs/0");
    assert.equal(correction.diagnostics[0].removable, true);
    return { content: "", finishReason: "tool_calls" as const, toolCalls: [{ id: "fixed", name: "submit_plan_field_correction", arguments: {
      expectedRevision: correction.revision, edits: [{ pointer: "/leaves/0/inputs/0", remove: true }],
    } }] };
  } };
  const journal: any[] = [];
  const plan = await new ModelPlanner(model).plan(input, undefined, event => { journal.push(event); });
  assert.equal(calls, 2); assert.equal(plan.steps[0]!.objective, draft.leaves[0]!.objective);
  const checkpoint = planningCheckpointFromEvents(journal)!;
  // Use the real rejected event with a legacy exact-id diagnostic, as saved by old Runtimes.
  const rejected = journal.find(e => e.type === "planning.draft.rejected");
  const old = planningCheckpointFromEvents([{ ...rejected, data: { ...rejected.data,
    diagnostics: [planDiagnostic("leaves[0].inputs[0].id", "future-output", "rr_* identity")] } }])!;
  assert.equal(checkpoint, undefined, "an admitted plan has no pending correction");
  const resumed = await new ModelPlanner(model, { maxPlanningTurns: 2 }).plan({ ...input, planningCheckpoint: old });
  assert.equal(calls, 3); assert.deepEqual(resumed, plan);
});

test("root parent format correction preserves the exact recovery strategy and reaches admission", async () => {
  const { ModelRecoveryPlanner, recoveryRevisionCorrection } = await import("../src/runtime/recovery-planning.ts");
  const input = task();
  const plan = admitPlan({ runId: input.runId, proposal: compilePlanDraft(draft, input), canonicalState: input.canonicalState,
    availableSkills: [], availableToolNames: new Set() });
  const action: any = { id: "review", revision: 1, state: "recovery_required", kind: "recovery_review", replayPolicy: "safe", attempt: 1, maxAttempts: 3 };
  const original: any = { actionId: action.id, expectedActionRevision: 1, decision: "revise_plan", rationale: "Continue from the same observations with a changed explanation.", evidenceRefs: [],
    planRevision: { basePlanVersion: plan.version, retainedStepIds: [], stepReplacements: [{ stepId: "outcome.1", replacementStepId: "repair" }],
      steps: [{ id: "repair", parentId: null, contractMode: "inherit_replacement", objective: "Explain the same value more clearly.", dependencies: [], skillIds: [], requiredCapabilities: [] }] } };
  let rejected: any;
  try { parseRecoveryDecision({ id: "bad-parent", name: "submit_recovery_decision", arguments: original }, input.canonicalState, plan); }
  catch (error) { rejected = error; }
  assert.equal(rejected.details.planDiagnostics[0].path, "planRevision.steps[0].parentId");
  const feedback: any = { attempt: 1, stage: "parse", code: rejected.code, feedback: rejected.message, proposal: original,
    correction: recoveryRevisionCorrection(plan, undefined, rejected.message, input.canonicalState, rejected.details.planDiagnostics) };
  let calls = 0;
  const repaired = await new ModelRecoveryPlanner({ limits: TEST_MODEL_LIMITS, complete: async request => {
    calls++;
    assert.equal(request.tools[0]!.name, "submit_recovery_field_correction");
    const context = JSON.parse(request.runtimeContext!.content);
    assert.equal(context.contractCorrection.allowedEdits.length, 1);
    assert.equal(context.contractCorrection.allowedEdits[0].path, "planRevision.steps[0].parentId");
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "fix", name: "submit_recovery_field_correction",
      arguments: { expectedProposalAttempt: 1, edits: [{ path: "planRevision.steps[0].parentId", value: null }] } }] };
  } }).decide({ runId: input.runId, userInput: input.canonicalState.intent.userInput, action, plan, canonicalState: input.canonicalState,
    events: [], userResponses: [], revisionFeedback: [feedback] });
  assert.equal(calls, 1);
  assert.equal(repaired.rationale, original.rationale);
  assert.equal(repaired.planRevision!.steps[0]!.objective, original.planRevision.steps[0].objective);
  assert.equal(repaired.planRevision!.steps[0]!.parentId, undefined);
  const revised = buildRecoveryRevision(repaired.planRevision!, plan);
  const admitted = admitPlan({ runId: input.runId, proposal: revised, currentPlan: plan, canonicalState: input.canonicalState,
    availableSkills: [], availableToolNames: new Set() });
  assert.equal(admitted.steps.find(step => step.id === "repair")!.executionBinding.targetIds[0], "answer");
});

test("corrected dependency plan executes once and delivers from the prerequisite Result through RunService", async () => {
  const database = new AppDatabase(":memory:");
  let planningCalls = 0, observations = 0, delivered = false;
  const question = "Observe the supplied value and explain it.";
  try {
    const runs = new RunService({ database, skills: new SkillService(database), maxSteps: 3,
      plannerFactory: () => ({ plan: async task => {
        const targets = Object.keys(task.canonicalState.targets);
        return new ModelPlanner({ limits: TEST_MODEL_LIMITS, complete: async request => {
          if (++planningCalls === 1) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "plan", name: "submit_outcome_plan", arguments: {
            schema: "agentloop.planDraft/v1", leaves: [
              { key: "acquire", objective: "Acquire the supplied value once.", role: "fact_acquisition", targetIds: [], requiredCapabilities: ["source.observe"],
                requiredFacts: [{ id: "value", description: "The supplied value", evidenceKinds: ["source_summary"],
                  basis: { kind: "necessary_condition", targetIds: targets, rationale: "The requested explanation needs this source value." } }] },
              { key: "explain", objective: "Explain the supplied value.", targetIds: targets, dependsOn: ["acquire"],
                requiredCapabilities: ["conversation_delivery"], inputs: [{ kind: "result", id: "acquire" }] },
            ],
          } }] };
          const correction = JSON.parse(request.runtimeContext!.promptSections!.sections.find(s => s.key === "runtime.correction")!.content);
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "fix", name: "submit_plan_field_correction", arguments: {
            expectedRevision: correction.revision, edits: [{ pointer: "/leaves/1/inputs/0", remove: true }],
          } }] };
        } }).plan(task);
      } }),
      tools: [{ name: "observe_source", description: "Observe the supplied value", inputSchema: { type: "object" }, replaySafe: true, executionMode: "parallel",
        source: { id: "source", transport: "api", capabilities: [{ id: "source.observe", category: "source_acquisition", sourceKinds: ["api"], producesEvidenceKinds: ["source_summary"] }] },
        parse: value => value, execute: async () => ({ value: 42, observations: ++observations,
          evidenceReceipt: { schema: "agentloop.toolEvidenceReceipt/v1", evidenceKinds: { satisfied: ["source_summary"], caveated: [], failed: [] } } }) }],
      assessorFactory: () => approvingTestAssessor(),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (request.tools.some(tool => tool.name === "resolve_conversation_turn")) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "resolve", name: "resolve_conversation_turn", arguments: {
          mode: "execute", relation: "new_goal", inputMode: "none", effectiveGoal: question, evidenceDemand: "none", evidenceStrategy: "none",
          sourceBinding: { mode: "none", visibleDirectoryIds: [] }, userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
          taskIntent: { schema: "agentloop.conversationTaskIntent/v1", operation: "analysis", requiresExecution: true,
            deliverables: [{ targetId: "answer", purpose: question, expectedArtifactCount: 1, action: "none", kind: "none", surface: "conversation" }] },
        } }] };
        const content = request.runtimeContext!.content;
        const frame = readLoopStepFrame(content)!;
        if (frame.currentDecisionView.identity.stepId === "outcome.1") {
          if (!observations) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "observe", name: "observe_source", arguments: {} }] };
          return { content: "Observed source value 42.", finishReason: "stop", toolCalls: [] };
        }
        assert.match(content, /stepDependencyContexts/); assert.match(content, /42/);
        delivered = true;
        return { content: "The supplied value is 42.", finishReason: "stop", toolCalls: [] };
      } }),
    });
    const result = await runs.executeConversation("owner", question);
    assert.equal(result.status, "completed", JSON.stringify((await runs.events("owner", result.id)).filter(event => /failed|rejected/.test(event.type))));
    assert.equal(planningCalls, 2); assert.equal(observations, 1); assert.equal(delivered, true);
    const persisted = await new PlanRepository(database).getByRun(result.id);
    assert.deepEqual(persisted.steps[1]!.dependencies, ["outcome.1"]);
    assert.equal(persisted.steps[1]!.inputResultRefs?.length ?? 0, 0, "no fake future Result was installed");
  } finally { await database.close(); }
});

test("requirement scope compiles from its explicit basis without a duplicate target list or inferred user scope", () => {
  const input = task();
  const requirement = { id: "property", description: "Explain the supplied total accurately.", blocking: true,
    basis: { kind: "necessary_condition" as const, targetIds: ["answer"], rationale: "Accuracy is necessary for the requested explanation." } };
  const omitted = compilePlanDraft({ ...draft, leaves: [{ ...draft.leaves[0], resultRequirements: [requirement] }] }, input);
  const repeated = compilePlanDraft({ ...draft, leaves: [{ ...draft.leaves[0], resultRequirements: [{ ...requirement, targetIds: ["answer"] }] }] }, input);
  assert.deepEqual(omitted, repeated, "one explicit target decision generates the same execution contract");
  assert.throws(() => compilePlanDraft({ ...draft, leaves: [{ ...draft.leaves[0], resultRequirements: [{ ...requirement,
    basis: { ...requirement.basis, targetIds: ["unowned"] } }] }] }, input), /target|scope|owned/i);
  assert.throws(() => compilePlanDraft({ ...draft, leaves: [{ ...draft.leaves[0], resultRequirements: [{ ...requirement,
    targetIds: ["unowned"] }] }] }, input), /target|scope|owned/i);
  assert.throws(() => compilePlanDraft({ ...draft, leaves: [{ ...draft.leaves[0], resultRequirements: [{ ...requirement,
    basis: { ...requirement.basis, targetIds: [] } }] }] }, input), /target|scope|empty|at least/i);
});

test('duplicate delivery ownership repairs original draft target fields once without rebuilding siblings', async () => {
 const base=task(),availableToolNames=['computer_read_file'];
 const input:TaskSpec={...base,availableToolNames,availableCapabilities:planningCapabilitiesFromToolNames(availableToolNames)};
 const candidate={schema:'agentloop.planDraft/v2',shape:'fact_then_produce',leaves:[
  {key:'source',objective:'Read supplied total',role:'fact_acquisition',targetIds:['answer'],
   execution:{kind:'capabilities',capabilityIds:['workspace_file_read']},requiredFacts:[{id:'total',description:'Observed source total',evidenceKinds:['source_summary'],
    basis:{kind:'necessary_condition',targetIds:['answer'],rationale:'Source supports the answer'}}]},
  {key:'answer',objective:'Explain supplied total',role:'deliver',targetIds:['answer'],dependsOn:['source'],execution:{kind:'conversation'}}]};
 const requests:ModelInvocation[]=[],events:any[]=[];
 const plan=await new ModelPlanner({limits:TEST_MODEL_LIMITS,complete:async request=>{
  requests.push(request);
  if(requests.length===1)return{content:'',finishReason:'tool_calls',toolCalls:[{id:'duplicate',name:'submit_outcome_plan',arguments:candidate}]};
  assert.equal(request.tools[0].name,'submit_plan_field_correction');
  assert.match(request.runtimeContext!.content,/exactly one producer/);
  return{content:'',finishReason:'tool_calls',toolCalls:[{id:'correct-owner',name:'submit_plan_field_correction',arguments:{expectedRevision:1,
   edits:[{pointer:'/leaves/0/targetIds',value:[]}]}}]};
 }},{draftProtocol:'v2',maxPlanningTurns:2}).plan(input,undefined,event=>{events.push(event);});
 assert.equal(requests.length,2);
 assert.deepEqual(plan.steps[0].targetIds,undefined);
 assert.deepEqual(plan.steps[1].targetIds,['answer']);
 assert.deepEqual(plan.steps[1].dependencies,[plan.steps[0].id]);
 assert.deepEqual(plan.steps[0].requiredFacts?.[0].basis?.targetIds,['answer']);
 assert.equal(events.filter(e=>e.type==='planning.draft.rejected').length,1);
 assert.deepEqual(requests[0].systemPromptSections,requests[1].systemPromptSections);
});

test('source-grounding Admission diagnostic corrects only method and facts after target ownership repair', async()=>{
 const base=task(),availableToolNames=['computer_read_file'];
 const understanding=understandTask({objective:base.canonicalState.intent.userInput,evidenceDemand:'source_grounded',resolvedTaskIntent:{schema:'agentloop.conversationTaskIntent/v1',
  operation:'analysis',requiresExecution:true,deliverables:[{targetId:'answer',purpose:base.canonicalState.intent.userInput,expectedArtifactCount:1,action:'none',kind:'none',surface:'conversation'}]}});
 const input:TaskSpec={...base,canonicalState:{...base.canonicalState,intent:{...base.canonicalState.intent,understanding}},availableToolNames,
  availableCapabilities:planningCapabilitiesFromToolNames(availableToolNames)};
 const candidate={schema:'agentloop.planDraft/v2',shape:'fact_then_produce',leaves:[
  {key:'source',objective:'Read the source',role:'fact_acquisition',targetIds:['answer'],execution:{kind:'conversation'}},
  {key:'answer',objective:'Explain the total',role:'deliver',targetIds:['answer'],dependsOn:['source'],execution:{kind:'conversation'}}]};
 const requests:ModelInvocation[]=[];
 const result=await new ModelPlanner({limits:TEST_MODEL_LIMITS,complete:async request=>{
  requests.push(request);const turn=requests.length;
  if(turn===1)return{content:'',finishReason:'tool_calls',toolCalls:[{id:'draft',name:'submit_outcome_plan',arguments:candidate}]};
  assert.equal(request.tools[0].name,'submit_plan_field_correction');
  const context=JSON.parse(request.runtimeContext!.promptSections!.sections.find(s=>s.key==='runtime.correction')!.content);
  if(turn===3){assert.deepEqual(context.candidate.leaves[0].targetIds,[]);assert.match(JSON.stringify(context.currentChoices),/workspace_file_read/);}
  return{content:'',finishReason:'tool_calls',toolCalls:[{id:'repair-'+turn,name:'submit_plan_field_correction',arguments:{expectedRevision:turn-1,
   edits:turn===2?[{pointer:'/leaves/0/targetIds',value:[]}]:[
    {pointer:'/leaves/0/execution',value:{kind:'capabilities',capabilityIds:['workspace_file_read']}},
    {pointer:'/leaves/0/requiredFacts',value:[{id:'source',description:'Observed total',evidenceKinds:['source_summary'],basis:{kind:'necessary_condition',targetIds:['answer'],rationale:'The answer needs the source total'}}]}]}}]};
 }},{draftProtocol:'v2',maxPlanningTurns:3}).plan(input);
 assert.equal(requests.length,3);assert.deepEqual(result.steps[0].targetIds,undefined);
 assert.ok(result.steps[0].requiredCapabilities.includes('workspace_file_read'));assert.deepEqual(result.steps[1].targetIds,['answer']);
});
