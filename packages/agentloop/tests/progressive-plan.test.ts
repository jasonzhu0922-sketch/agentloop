import { conversationDecisionArguments } from "./runtime-test-helpers.ts";
import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testPlanner } from "./fixtures/in-memory-decisions.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import { registeredTestTools } from "./registered-runtime-tools.ts";
import { planningCapabilitiesFromTools } from "../src/planning/step-execution-binding.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { admitPlan } from "../src/planning/admission.ts";
import type { PlanProposal } from "../src/planning/contracts.ts";
import { createCanonicalRunState, bindCanonicalPlan, beginCanonicalRound, recordCanonicalAssessment, startCanonicalStep } from "../src/runtime/canonical-run-state.ts";
import { createRunPlanningState, type ProgressivePlanningOptions } from "../src/planning/progressive-plan.ts";
import { understandTask } from "../src/runtime/task-intent.ts";

const options: ProgressivePlanningOptions = { policy: "progressive-v1", executionIsolation: "exclusive-storage-v1", maxRounds: 4, maxPlanningCalls: 8, maxStepExecutions: 8 };
const executionLimits = { maxRounds: options.maxRounds, maxPlanningCalls: options.maxPlanningCalls, maxStepExecutions: options.maxStepExecutions };
const goal = "Investigate the supplied records and then explain the main issue.";
function state() {
  return createCanonicalRunState({ runId: "progressive-run", userInput: goal, planningState: createRunPlanningState(options), understanding: understandTask({ objective: goal, evidenceDemand: "source_grounded", resolvedTaskIntent: {
    schema: "agentloop.conversationTaskIntent/v1", operation: "analysis", requiresExecution: true,
    deliverables: [{ targetId: "answer", purpose: goal, expectedArtifactCount: 1, action: "none", kind: "none", surface: "conversation" }],
  } }) });
}
function exploration(): PlanProposal {
  return { goal, selectedSkillIds: [], roundScope: { schema: "agentloop.roundScope/v2", kind: "exploration", supportsTargetIds: ["answer"], purpose: "Identify the structure and material issue before selecting the final explanation method", completionBoundary: "Publish an assessed observation and preserve uncertainty", continuation: "Use the observation to plan the final answer", stopCondition: "Stop when the observation no longer changes the next plan" }, steps: [{ id: "observe", objective: "Inspect the records and identify material issues", dependencies: [], role: "fact_acquisition", skillIds: [], requiredCapabilities: ["web_research"], targetIds: [], evidenceContract: { requiredKinds: ["source_summary"], caveatPolicy: "mark_unverified_facts" }, successCriteria: [{ id: "observation", description: "Record an assessed observation", source: "planner" }] }] };
}
const tools = new Set(["websearch"]);
const capabilities = planningCapabilitiesFromTools(registeredTestTools([...tools]));

test("progressive admission records provisional planning obligations for an exploration scope", () => {
  const canonical = state();
  assert.throws(() => admitPlan({ runId: canonical.runId, canonicalState: canonical, proposal: exploration(), availableSkills: [], availableToolNames: tools, availableTools: registeredTestTools(tools), availableCapabilities: capabilities }), /disabled|policy/);
  const plan = admitPlan({ runId: canonical.runId, canonicalState: canonical, proposal: exploration(), admissionPolicy: "progressive-v1", availableSkills: [], availableToolNames: tools, availableTools: registeredTestTools(tools), availableCapabilities: capabilities });
  assert.equal(plan.admission?.mode, "provisional");
  assert.deepEqual(plan.steps[0]!.executionBinding.targetIds, []);
  const bound = bindCanonicalPlan(canonical, plan);
  assert.equal(bound.planningState?.currentAdmission?.mode, "provisional");
  assert.equal(bound.planningState?.obligations.length, 1);
  assert.equal(bound.targets.answer?.status, "open");
});

test("provisional assessment cannot accept a delivery target, and final re-admission resolves the obligation", () => {
  const canonical = state();
  const provisional = admitPlan({ runId: canonical.runId, canonicalState: canonical, proposal: exploration(), admissionPolicy: "progressive-v1", availableSkills: [], availableToolNames: tools, availableTools: registeredTestTools(tools), availableCapabilities: capabilities });
  let bound = bindCanonicalPlan(canonical, provisional);
  bound = startCanonicalStep(bound, provisional.steps[0]!.id);
  bound = recordCanonicalAssessment(bound, { id: "assessment-1", stepId: provisional.steps[0]!.id, approved: true, criteria: [{ criterionId: "observation", satisfied: true, blocking: true }], failedBoundary: undefined, concernResolutions: [], evaluationContractDigest: provisional.steps[0]!.executionBinding.evaluationContract?.digest }, { candidateOutput: "observation", toolCalls: [], completionCaveat: undefined });
  assert.equal(bound.targets.answer?.status, "open");
  bound = beginCanonicalRound(bound);
  const final: PlanProposal = { goal, selectedSkillIds: [], steps: [{ id: "deliver", objective: "Explain the issue using the assessed observation", dependencies: [], role: "deliver", skillIds: [], requiredCapabilities: ["web_research"], targetIds: ["answer"], evidenceContract: { requiredKinds: ["source_summary"], caveatPolicy: "mark_unverified_facts" }, successCriteria: [{ id: "answer", description: "Explain the requested issue", source: "planner" }] }] };
  const finalPlan = admitPlan({ runId: bound.runId, canonicalState: bound, proposal: final, admissionPolicy: "progressive-v1", availableSkills: [], availableToolNames: tools, availableTools: registeredTestTools(tools), availableCapabilities: capabilities });
  assert.equal(finalPlan.admission?.mode, "final");
  const finalState = bindCanonicalPlan(bound, finalPlan);
  assert.equal(finalState.planningState?.currentAdmission?.mode, "final");
  assert.equal(finalState.planningState?.obligations[0]?.status, "resolved");
});

import { AppDatabase } from "../src/storage/database.ts";
import { PlanRepository } from "../src/planning/plan-repository.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { GraphDecisionRuntime } from "../src/planning/planner.ts";
import { CanonicalRunStateRepository } from "../src/runtime/canonical-run-state-repository.ts";
import { TEST_MODEL_LIMITS, approvingTestAssessor } from "./runtime-test-helpers.ts";
import { parsePlanStorageMetadata, encodePlanStorageMetadata } from "../src/planning/plan-storage-metadata.ts";
import { RuntimeActionRepository } from "../src/runtime/runtime-action-repository.ts";

const draftGoal = "Try two proposed schedules using the supplied constraints, then deliver the selected schedule and explain the choice.";
function draftState(runId = "trial-run") {
  return createCanonicalRunState({ runId, userInput: draftGoal, planningState: createRunPlanningState(options), understanding: understandTask({ objective: draftGoal, evidenceDemand: "none", resolvedTaskIntent: {
    schema: "agentloop.conversationTaskIntent/v1", operation: "analysis", requiresExecution: true,
    deliverables: [{ targetId: "answer", purpose: draftGoal, expectedArtifactCount: 1, action: "none", kind: "none", surface: "conversation" }],
  } }) });
}
function trialProposal(): PlanProposal {
  return { goal: draftGoal, selectedSkillIds: [], roundScope: { schema: "agentloop.roundScope/v2", kind: "exploration", supportsTargetIds: ["answer"],
    purpose: "Compare two trial schedules before selecting a final schedule", completionBoundary: "Record two candidate schedules and their constraint violations", continuation: "Use the assessed trial to choose and justify the final schedule", stopCondition: "Stop if the comparison supplies no new decision evidence" },
    steps: [{ id: "trial", objective: "Calculate and compare two trial schedules", role: "produce", dependencies: [], skillIds: [], requiredCapabilities: ["conversation_delivery"], targetIds: [],
      successCriteria: [{ id: "comparison", description: "Provide two concrete candidates and compare their constraint violations", source: "planner" }] }] };
}

test("a trial production Plan is new admission capability, not a renamed research prerequisite", () => {
  const canonical = draftState();
  const invoke = (proposal: PlanProposal, policy?: "progressive-v1") => admitPlan({ runId: canonical.runId, canonicalState: canonical, proposal, admissionPolicy: policy, availableSkills: [], availableToolNames: new Set(), availableTools: registeredTestTools(new Set()) });
  assert.throws(() => invoke(trialProposal()), /disabled|policy/);
  assert.throws(() => invoke({ ...trialProposal(), roundScope: { kind: "prerequisite", targetIds: ["answer"], purpose: "trial", completionBoundary: "comparison", continuation: "select" } }), /prerequisite|source|fact_acquisition/i);
  const admitted = invoke(trialProposal(), "progressive-v1");
  assert.equal(admitted.steps[0]!.role, "produce");
  assert.equal(admitted.admission?.mode, "provisional");
  for (const proposal of [
    { ...trialProposal(), steps: trialProposal().steps.map(s => ({ ...s, requiredCapabilities: ["invented_capability"] })) },
    { ...trialProposal(), steps: trialProposal().steps.map(s => ({ ...s, targetIds: ["answer"] })) },
    { ...trialProposal(), steps: trialProposal().steps.map(s => ({ ...s, successCriteria: [] })) },
  ]) for (const policy of [undefined, "progressive-v1"] as const) assert.throws(() => invoke(proposal, policy));
});

test("GraphDecisionRuntime precheck accepts trial production without adding final delivery criteria", async () => {
  const canonical = draftState();
  const planner = new GraphDecisionRuntime(testPlanner, { limits: TEST_MODEL_LIMITS, complete: async () => ({ content: "", finishReason: "tool_calls", toolCalls: [{ id: "plan", name: "submit_outcome_plan", arguments: {
    schema: "agentloop.planDraft/v2", shape: "single_leaf", roundScope: trialProposal().roundScope,
    leaves: [{ key: "trial", objective: "Compare trial schedules", role: "produce", execution: { kind: "conversation" }, targetIds: [] }],
  } }] }) });
  const proposal = await planner.plan({ runId: canonical.runId, canonicalState: canonical, planAdmissionPolicy: "progressive-v1", availableSkills: [], availableToolNames: [], availableTools: registeredTestTools([]) });
  assert.equal(proposal.steps[0]!.role, "produce");
  assert.ok(proposal.steps[0]!.successCriteria.some(c => c.id === "local_completion"));
  assert.ok(proposal.steps[0]!.successCriteria.every(c => c.id !== "delivered"));
});

test("admission metadata survives final Plans without a round scope; legacy scope encoding is unchanged", async () => {
  const canonical = draftState();
  const provisional = admitPlan({ runId: canonical.runId, canonicalState: canonical, proposal: trialProposal(), admissionPolicy: "progressive-v1", availableSkills: [], availableToolNames: new Set(), availableTools: registeredTestTools(new Set()) });
  const bound = beginCanonicalRound(bindCanonicalPlan(canonical, provisional));
  const final = admitPlan({ runId: bound.runId, canonicalState: bound, proposal: { goal: draftGoal, selectedSkillIds: [], steps: [{ ...trialProposal().steps[0]!, id: "final", role: "deliver", targetIds: ["answer"] }] }, admissionPolicy: "progressive-v1", availableSkills: [], availableToolNames: new Set(), availableTools: registeredTestTools(new Set()) });
  const db = new AppDatabase(":memory:");
  try {
    await db.prepare("INSERT INTO runs(id, owner_user_id, depth, allow_dangerous_tools, status, input, created_at) VALUES (?, 'owner', 0, 0, 'running', ?, 1)").run(canonical.runId, draftGoal);
    const plans = new PlanRepository(db);
    await plans.create(provisional); await plans.create(final);
    assert.deepEqual((await plans.get(final.id)).admission, final.admission);
    assert.equal((await plans.get(final.id)).roundScope, undefined);
    const legacy = { kind: "prerequisite" as const, targetIds: ["answer"], purpose: "inspect", completionBoundary: "facts", continuation: "select" };
    assert.equal(encodePlanStorageMetadata({ roundScope: legacy }), JSON.stringify(legacy));
    assert.deepEqual(parsePlanStorageMetadata(JSON.stringify(legacy)).roundScope, legacy);
    assert.throws(() => parsePlanStorageMetadata('{"schema":"agentloop.planStorageMetadata/v1"}'));
  } finally { await db.close(); }
});

test("RunService executes an assessed trial then reads its published Result in a new final Plan", async () => {
  const database = new AppDatabase(":memory:");
  let planningCalls = 0, readPrior = false, priorId = "";
  try {
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, executionLimits, assessmentMode: "advisory", skills: new SkillService(database), assessorFactory: () => approvingTestAssessor(),
      compiledPlan: () => ({ plan: async task => {
        planningCalls++;
        if (planningCalls === 1) return trialProposal();
        assert.equal(task.canonicalState.targets.answer!.status, "open");
        assert.equal(task.canonicalState.planningState!.obligations[0]!.status, "open");
        assert.equal(task.priorRoundResult?.roundNumber, 1);
        priorId = task.roundResultBindings![0]!.result.resultId;
        return { goal: draftGoal, selectedSkillIds: [], steps: [{ id: "final", objective: "Select and justify the schedule using the assessed trial", role: "deliver", dependencies: [], skillIds: [], requiredCapabilities: ["conversation_delivery"], targetIds: ["answer"], successCriteria: [{ id: "selection", description: "Select a feasible schedule and explain the comparison", source: "planner" }] }] };
      } }),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (request.runId.startsWith("conversation-turn:")) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "intent", name: "resolve_conversation_turn", arguments: {
          mode: "execute", relation: "new_goal", inputs: [], effectiveGoal: draftGoal,
          taskIntent: { fileRequests: [], operation: "analysis" },
          evidenceStrategy: "none", userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
        } }] };
        if (planningCalls === 2 && !readPrior) { readPrior = true; return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "prior", name: "read_result", arguments: { resultId: priorId } }] }; }
        return { content: planningCalls === 1 ? "Candidate A: 09:00, zero violations. Candidate B: 10:00, one overlap. Choose A next." : "Use schedule A at 09:00 because it avoids the overlap found in candidate B.", finishReason: "stop", toolCalls: [] };
      } }),
    });
    const start = await runs.executeConversation("owner", draftGoal);
    for (let i = 0; i < 400 && (await runs.get("owner", start.id)).status === "running"; i++) await new Promise(resolve => setTimeout(resolve, 5));
    const finished = await runs.get("owner", start.id);
    assert.equal(finished.status, "completed", JSON.stringify((await runs.events("owner", start.id)).filter(e => /fail|waiting/.test(e.type))));
    assert.equal(planningCalls, 2); assert.equal(readPrior, true);
    const history = await runs.roundHistory("owner", start.id);
    assert.deepEqual(history.map(r => r.result?.decision.kind), ["next_round", "complete_goal"]);
    assert.deepEqual(history.map(r => r.result?.admission?.mode), ["provisional", "final"]);
    assert.equal(history[0]!.result?.planningState?.obligations[0]?.status, "open");
    const canonical = await new CanonicalRunStateRepository(database).get(start.id);
    assert.equal(canonical.planningState!.obligations[0]!.status, "resolved");
  } finally { await database.close(); }
});

import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PlanningRecoveryRepository } from "../src/runtime/planning-recovery-repository.ts";
import { assertPlanningExecution } from "../src/planning/progressive-plan.ts";
import { reviseCanonicalPlan } from "../src/runtime/canonical-run-state.ts";
import { expandPlanDraft } from "../src/planning/plan-draft.ts";

async function insertRun(db: AppDatabase, runId: string) {
  await db.prepare("INSERT INTO runs(id, owner_user_id, depth, allow_dangerous_tools, status, input, created_at) VALUES (?, 'owner', 0, 0, 'running', ?, 1)").run(runId, draftGoal);
}

test("total planning Action budget is durable before Canonical creation and survives reopen", async () => {
  const directory = await mkdtemp(join(tmpdir(), "progressive-budget-")), path = join(directory, "runtime.db");
  let db = new AppDatabase(path);
  try {
    await insertRun(db, "budget-run");
    await new PlanningRecoveryRepository(db).create("budget-run", { schema: "agentloop.planningRecoveryContext/v1", executionProtocol: { planningDraft: "v1", stepCandidateControl: false, planAdmission: "progressive-v1" }, progressivePlanning: { ...options, maxPlanningCalls: 2 } }, 1);
    const dispatch = (database: AppDatabase) => new RuntimeActionRepository(database).dispatch({ runId: "budget-run", kind: "planning",  deadlineMs: 1000, metadata: { phase: "planning", requestId: "planning" } });
    await assert.rejects(db.transaction(async () => { await dispatch(db); throw new Error("abort"); }), /abort/);
    await dispatch(db);
    await db.close(); db = new AppDatabase(path);
    const attempted = await Promise.allSettled([dispatch(db), dispatch(db)]);
    assert.equal(attempted.filter(r => r.status === "fulfilled").length, 1);
    assert.equal((await new RuntimeActionRepository(db).list("budget-run")).length, 2);
    await assert.rejects(dispatch(db), /durable planning call budget/);
  } finally { await db.close(); await rm(directory, { recursive: true, force: true }); }
});

test("Step starts across Plans cannot bypass a reopened Run execution budget", async () => {
  const directory = await mkdtemp(join(tmpdir(), "progressive-step-budget-")), path = join(directory, "runtime.db");
  let db = new AppDatabase(path);
  try {
    const canonical = { ...draftState("step-budget"), planningState: createRunPlanningState({ ...options, maxStepExecutions: 1 }) };
    await insertRun(db, canonical.runId);
    const plan = admitPlan({ runId: canonical.runId, canonicalState: canonical, proposal: trialProposal(), admissionPolicy: "progressive-v1", availableSkills: [], availableToolNames: new Set(), availableTools: registeredTestTools(new Set()) });
    const bound = bindCanonicalPlan(canonical, plan);
    await new CanonicalRunStateRepository(db).create(bound); await new PlanRepository(db).create(plan);
    await new PlanRepository(db).startStep(plan.id, "trial");
    const next = beginCanonicalRound(bound);
    const second = admitPlan({ runId: canonical.runId, canonicalState: next, proposal: trialProposal(), admissionPolicy: "progressive-v1", availableSkills: [], availableToolNames: new Set(), availableTools: registeredTestTools(new Set()) });
    await new CanonicalRunStateRepository(db).commit({ expectedRevision: bound.revision, state: next, reason: "test_next" });
    await new CanonicalRunStateRepository(db).commit({ expectedRevision: next.revision, state: bindCanonicalPlan(next, second), reason: "test_admit" });
    await new PlanRepository(db).create(second);
    await db.close(); db = new AppDatabase(path);
    await assert.rejects(new PlanRepository(db).startStep(second.id, "trial"), /durable Step start budget/);
    assert.equal((await new PlanRepository(db).get(second.id)).steps[0]!.status, "pending");
    assert.equal((await new CanonicalRunStateRepository(db).get(canonical.runId)).planningState!.obligations[0]!.status, "open");
  } finally { await db.close(); await rm(directory, { recursive: true, force: true }); }
});

test("corrupt, stale and in-place promoted admission never confers execution authority", () => {
  const canonical = draftState();
  const plan = admitPlan({ runId: canonical.runId, canonicalState: canonical, proposal: trialProposal(), admissionPolicy: "progressive-v1", availableSkills: [], availableToolNames: new Set(), availableTools: registeredTestTools(new Set()) });
  const bound = bindCanonicalPlan(canonical, plan);
  assert.throws(() => bindCanonicalPlan(bound, plan), /stale/);
  assert.throws(() => assertPlanningExecution(bound, { ...plan, admission: undefined }), /does not match/);
  assert.throws(() => assertPlanningExecution({ ...bound, planningState: undefined }, plan), /no Run planning authority/);
  const promoted = { ...plan, version: 2, admission: { ...plan.admission!, mode: "final" as const, planningStateRevision: bound.planningState!.revision + 1, obligationIds: [] } };
  assert.throws(() => reviseCanonicalPlan(bound, promoted), /new Plan/);
});

test("persisted protocol marker and immutable budget cannot be removed on recovery", async () => {
  const db = new AppDatabase(":memory:");
  try {
    const canonical = draftState("protocol-test"); await insertRun(db, canonical.runId);
    const repo = new CanonicalRunStateRepository(db); await repo.create(canonical);
    await assert.rejects(repo.commit({ expectedRevision: 1, reason: "tamper", state: { ...canonical, revision: 2, executionProtocol: undefined } }), /persisted together/);
    await assert.rejects(repo.commit({ expectedRevision: 1, reason: "tamper", state: { ...canonical, revision: 2, planningState: { ...canonical.planningState!, limits: { ...canonical.planningState!.limits, maxRounds: 99 } } } }), /revision|immutable/);
    await db.prepare("UPDATE canonical_run_states SET state_json = ? WHERE run_id = ?").run(JSON.stringify({ ...canonical, planningState: undefined }), canonical.runId);
    await assert.rejects(repo.get(canonical.runId), /persisted together/);
  } finally { await db.close(); }
});

test("v2 drafts compile targetless trial work without accepting the final goal", () => {
  {
    const canonical = draftState();
    const value = expandPlanDraft({ schema: "agentloop.planDraft/v2", shape: "single_leaf", roundScope: trialProposal().roundScope,
      leaves: [{ key: "trial", objective: "Compare two candidate schedules", role: "produce", targetIds: [], execution: { kind: "conversation" } }] }, draftGoal);
    assert.equal(value.leaves[0]!.role, "produce");
    assert.deepEqual(value.leaves[0]!.targetIds, []);
    assert.equal(canonical.targets.answer!.status, "open");
  }
});

test("the default current-work planner completes an ordinary reply without an initial model Plan", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const runs = new RunService({ decisions: testDecisions, database, executionLimits, assessmentMode: "advisory", skills: new SkillService(database), assessorFactory: () => approvingTestAssessor(),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (request.runId.startsWith("conversation-turn:")) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "intent", name: "submit_first_decision", arguments: conversationDecisionArguments(request, {
          mode: "reply", relation: "new_goal", inputs: [], effectiveGoal: "Reply with hello", taskIntent: { fileRequests: [], operation: "answer" }, evidenceStrategy: "none", userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
        }) }] };
        return { content: "hello", finishReason: "stop", toolCalls: [] };
      } }),
    });
    const started = await runs.executeConversation("owner", "Reply with hello");
    for (let i = 0; i < 400 && (await runs.get("owner", started.id)).status === "running"; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal((await runs.get("owner", started.id)).status, "completed", JSON.stringify((await runs.events("owner", started.id)).filter(e => /fail|wait|plan.admitted|round/.test(e.type))));
    assert.equal((await new CanonicalRunStateRepository(database).get(started.id)).planningState!.currentAdmission!.mode, "final");
  } finally { await database.close(); }
});

test("provisional work stops at the persisted total round cap instead of accepting the goal", async () => {
  const database = new AppDatabase(":memory:");
  let plans = 0;
  try {
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, executionLimits: { ...executionLimits, maxRounds: 1 }, assessmentMode: "advisory", skills: new SkillService(database), assessorFactory: () => approvingTestAssessor(),
      compiledPlan: () => ({ plan: async task => { plans++; const proposal = trialProposal(); return { ...proposal, roundScope: { ...proposal.roundScope!, supportsTargetIds: Object.keys(task.canonicalState.targets) } } as PlanProposal; } }),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (request.runId.startsWith("conversation-turn:")) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "intent", name: "resolve_conversation_turn", arguments: {
          mode: "execute", relation: "new_goal", inputs: [], effectiveGoal: draftGoal,
          taskIntent: { fileRequests: [], operation: "analysis" },
          evidenceStrategy: "none", userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
        } }] };
        return { content: "Candidate A=46, candidate B=34, difference=12; selection remains for the next Plan.", finishReason: "stop", toolCalls: [] };
      } }),
    });
    let id: string | undefined;
    try { id = (await runs.executeConversation("owner", draftGoal)).id; } catch (error) { id = (error as { details?: { runId: string } }).details?.runId; }
    assert.ok(id);
    for (let i = 0; i < 400 && (await runs.get("owner", id)).status === "running"; i++) await new Promise(resolve => setTimeout(resolve, 5));
    const canonical = await new CanonicalRunStateRepository(database).get(id);
    assert.equal((await runs.get("owner", id)).status, "failed");
    assert.equal(plans, 1);
    assert.ok(Object.values(canonical.targets).every(t => t.status === "open"));
    assert.equal(canonical.planningState!.obligations[0]!.status, "open");
    assert.ok((await runs.events("owner", id)).some(e => e.type === "round.next.failed" && e.data.code === "ROUND_BUDGET_EXHAUSTED"));
  } finally { await database.close(); }
});

import { amendCanonicalIntent, markCanonicalReadyForTerminal } from "../src/runtime/canonical-run-state.ts";

test("a formal user correction supersedes prior-version obligations without discarding the original request", () => {
  const canonical = draftState();
  const admit = (s: ReturnType<typeof draftState>) => admitPlan({ runId: s.runId, canonicalState: s, proposal: trialProposal(), admissionPolicy: "progressive-v1", availableSkills: [], availableToolNames: new Set(), availableTools: registeredTestTools(new Set()) });
  const bound = bindCanonicalPlan(canonical, admit(canonical));
  const amended = amendCanonicalIntent(bound, { messageId: "user-correction", seq: 1, text: "Preserve the candidates but compare afternoon schedules", explanation: "Formal change to the requested time constraints", understanding: bound.intent.understanding });
  assert.equal(amended.intent.originalUserInput, draftGoal);
  const next = beginCanonicalRound(amended);
  const rebound = bindCanonicalPlan(next, admit(next));
  assert.deepEqual(rebound.planningState!.obligations.map(o => o.status), ["superseded", "open"]);
  assert.equal(rebound.planningState!.obligations[1]!.intentRevision, 2);
  assert.equal(rebound.targets.answer!.status, "open");
  assert.throws(() => markCanonicalReadyForTerminal(rebound), /final admission/);
});

test("a crash rollback cannot consume a Step start without its canonical transition", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const canonical = draftState("atomic-start"); await insertRun(database, canonical.runId);
    const plan = admitPlan({ runId: canonical.runId, canonicalState: canonical, proposal: trialProposal(), admissionPolicy: "progressive-v1", availableSkills: [], availableToolNames: new Set(), availableTools: registeredTestTools(new Set()) });
    const repo = new PlanRepository(database); await repo.create(plan);
    const states = new CanonicalRunStateRepository(database); await states.create(bindCanonicalPlan(canonical, plan));
    await assert.rejects(database.transaction(async () => { await repo.startStep(plan.id, "trial"); throw new Error("crash before canonical start"); }), /crash before canonical/);
    assert.equal((await repo.get(plan.id)).steps[0]!.status, "pending");
    assert.equal((await repo.get(plan.id)).steps[0]!.startedAt, undefined);
    assert.equal((await states.get(canonical.runId)).steps.trial!.status, "pending");
  } finally { await database.close(); }
});

test("an exploration may support only one open target while preserving all unscheduled goals", () => {
  const canonical = createCanonicalRunState({ runId: "partial-support", userInput: draftGoal, planningState: createRunPlanningState(options), understanding: understandTask({ objective: draftGoal, evidenceDemand: "none", resolvedTaskIntent: {
    schema: "agentloop.conversationTaskIntent/v1", operation: "analysis", requiresExecution: true,
    deliverables: ["answer", "explanation"].map(targetId => ({ targetId, purpose: targetId, expectedArtifactCount: 1, action: "none", kind: "none", surface: "conversation" })),
  } }) });
  const plan = admitPlan({ runId: canonical.runId, canonicalState: canonical, proposal: trialProposal(), admissionPolicy: "progressive-v1", availableSkills: [], availableToolNames: new Set(), availableTools: registeredTestTools(new Set()) });
  const bound = bindCanonicalPlan(canonical, plan);
  assert.deepEqual(Object.keys(bound.targets).sort(), ["answer", "explanation"]);
  assert.deepEqual(bound.planningState!.obligations.map(o => o.targetId).sort(), ["answer", "explanation"]);
  assert.deepEqual(bound.planningState!.obligations[0]!.observation.supportsTargetIds, ["answer"]);
});

test("provisional criteria explicitly require useful planning progress and current obligations follow the latest Round", () => {
  const canonical = draftState();
  const first = admitPlan({ runId: canonical.runId, canonicalState: canonical, proposal: trialProposal(), admissionPolicy: "progressive-v1", availableSkills: [], availableToolNames: new Set(), availableTools: registeredTestTools(new Set()) });
  assert.ok(first.steps[0]!.successCriteria.some(c => c.id === "round_progress" && c.verification === "model_judged" && c.blocking));
  const firstBound = bindCanonicalPlan(canonical, first), next = beginCanonicalRound(firstBound);
  const second = admitPlan({ runId: canonical.runId, canonicalState: next, proposal: { ...trialProposal(), steps: trialProposal().steps.map(s => ({ ...s, id: "trial-again" })) }, admissionPolicy: "progressive-v1", availableSkills: [], availableToolNames: new Set(), availableTools: registeredTestTools(new Set()) });
  const secondBound = bindCanonicalPlan(next, second);
  assert.equal(secondBound.planningState!.obligations[0]!.id, firstBound.planningState!.obligations[0]!.id);
  assert.deepEqual(secondBound.planningState!.obligations[0]!.observation.producerStepIds, ["trial-again"]);
  assert.equal(secondBound.planningState!.obligations[0]!.status, "open", "a new candidate never resolves a planning obligation by itself");
});

test("a rejected planning-progress assessment leaves the local Step and final goal unsatisfied", () => {
  const canonical = draftState();
  const plan = admitPlan({ runId: canonical.runId, canonicalState: canonical, proposal: trialProposal(), admissionPolicy: "progressive-v1", availableSkills: [], availableToolNames: new Set(), availableTools: registeredTestTools(new Set()) });
  let bound = startCanonicalStep(bindCanonicalPlan(canonical, plan), "trial");
  bound = recordCanonicalAssessment(bound, { id: "no-progress", stepId: "trial", approved: false,
    criteria: plan.steps[0]!.successCriteria.map(c => ({ criterionId: c.id, satisfied: c.id !== "round_progress", blocking: c.blocking !== false })),
    evaluationContractDigest: plan.steps[0]!.executionBinding.evaluationContract!.digest,
    failedBoundary: { stepId: "trial", suggestedRepairShape: "fail", missingEvidenceKinds: [], violatedSkillRequirements: [], reusableEvidenceRefs: [] }, concernResolutions: [],
  }, { candidateOutput: "The same schedule with rewritten labels", toolCalls: [] });
  assert.notEqual(bound.steps.trial!.status, "satisfied");
  assert.equal(bound.targets.answer!.status, "open");
  assert.equal(bound.planningState!.obligations[0]!.status, "open");
});

test("a file goal can admit local trial work while preserving its final format, but cannot hide a known unavailable producer", () => {
  const canonical = createCanonicalRunState({ runId: "draft-before-file", userInput: "Compare trial schedules, then create the selected schedule as a text file.", planningState: createRunPlanningState(options), understanding: understandTask({ objective: "Compare trial schedules and deliver a text file", evidenceDemand: "none", resolvedTaskIntent: {
    schema: "agentloop.conversationTaskIntent/v1", operation: "analysis", requiresExecution: true,
    deliverables: [{ targetId: "answer", purpose: "The selected schedule as a text file", expectedArtifactCount: 1, action: "create", kind: "document", format: "txt", surface: "workspace_artifact" }],
  } }) });
  const invoke = (tools: string[]) => admitPlan({ runId: canonical.runId, canonicalState: canonical, proposal: trialProposal(), admissionPolicy: "progressive-v1", availableSkills: [], availableToolNames: new Set(tools), availableTools: registeredTestTools(new Set(tools)) });
  assert.throws(() => invoke([]), /known unavailable/);
  const plan = invoke(["computer_patch_file"]);
  assert.equal(plan.admission?.mode, "provisional");
  assert.deepEqual(plan.steps[0]!.executionBinding.artifactTargets ?? [], []);
  assert.equal(bindCanonicalPlan(canonical, plan).targets.answer!.surface, "workspace_artifact");
  assert.equal(bindCanonicalPlan(canonical, plan).targets.answer!.format, "txt");
});
