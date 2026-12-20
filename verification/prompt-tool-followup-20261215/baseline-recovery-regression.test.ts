import assert from "node:assert/strict";
import test from "node:test";
import { buildRecoveryRevision } from "/Users/zhujun/coding/agentloop/verification/prompt-tool-optimization-20261215/candidate/package/dist/planning/recovery-revision.js";
import { parseRecoveryDecision } from "/Users/zhujun/coding/agentloop/verification/prompt-tool-optimization-20261215/candidate/package/dist/runtime/recovery-planning.js";
import { createCanonicalRunState } from "/Users/zhujun/coding/agentloop/verification/prompt-tool-optimization-20261215/candidate/package/dist/runtime/canonical-run-state.js";
import { understandTask } from "/Users/zhujun/coding/agentloop/verification/prompt-tool-optimization-20261215/candidate/package/dist/runtime/task-intent.js";

const oldRef = { schema: "agentloop.resultRef/v1", resultId: "rr_00000000-0000-4000-8000-000000000001" } as const;
const selectedRef = { schema: "agentloop.resultRef/v1", resultId: "rr_00000000-0000-4000-8000-000000000002" } as const;
const oldCriterion = { id: "answer", description: "Execute the previous investigation strategy", source: "planner", blocking: true };
const newCriterion = { id: "answer", description: "Explain the requested conclusion using the selected established result", source: "task" };
const history: any = { id: "plan", version: 3, goal: "Explain the requested conclusion", selectedSkillIds: [], steps: [
  { id: "earlier-source", status: "completed", dependencies: [], successCriteria: [], executionBinding: { targetIds: [] } },
  { id: "useful-source", status: "completed", dependencies: [], successCriteria: [], executionBinding: { targetIds: [] } },
  { id: "failed-leaf", status: "failed", dependencies: ["earlier-source"], successCriteria: [oldCriterion],
    executionBinding: { targetIds: ["answer"], inputResultRefs: [oldRef] } },
] };
const proposed: any = { goal: history.goal, shape: "recovery_patch", replan: true, selectedSkillIds: [], steps: [
  { id: "new-conclusion", objective: history.goal, dependencies: [], skillIds: [], requiredCapabilities: [],
    targetIds: ["answer"], inputResultRefs: [selectedRef], successCriteria: [newCriterion] },
] };

test("goal-based replan selects progress and defines a new graph without implicit old-leaf contracts", () => {
  const before = structuredClone(history);
  const results: any = [{ ref: oldRef, producer: { stepId: "earlier-source" } }, { ref: selectedRef, producer: { stepId: "useful-source" } }];
  const compiled = buildRecoveryRevision(proposed, history, results);
  assert.deepEqual(compiled.retainedStepIds, ["earlier-source", "useful-source"], "completed progress remains recorded");
  assert.deepEqual(compiled.steps[0]!.dependencies, ["useful-source"], "only the selected Result creates a new dependency");
  assert.deepEqual(compiled.steps[0]!.inputResultRefs, [selectedRef]);
  assert.deepEqual(compiled.steps[0]!.successCriteria, [newCriterion], "old criterion identity is not a global immutable goal definition");
  assert.deepEqual(history, before);
  assert.throws(() => buildRecoveryRevision({ ...proposed, replan: false, basePlanVersion: 3,
    retainedStepIds: ["earlier-source", "useful-source"] }, history, results), /contractChanges|criterionChanges/,
  "the existing explicit local-revision contract still applies to its own protocol");
});

test("model replan parsing uses the current goal instead of inferring replacement contracts from target equality", () => {
  const state = createCanonicalRunState({ runId: "replan-run", userInput: history.goal,
    understanding: understandTask({ objective: history.goal }) });
  const targetIds = Object.keys(state.targets);
  const current = { ...history, steps: history.steps.map((step: any) => step.id !== "failed-leaf" ? step : {
    ...step, executionBinding: { ...step.executionBinding, targetIds },
  }) };
  const decision = parseRecoveryDecision({ id: "decision", name: "submit_recovery_decision", arguments: {
    actionId: "recovery", expectedActionRevision: 1, decision: "replan", rationale: "Use the established progress to reconstruct remaining work", evidenceRefs: [],
    planRevision: { goal: history.goal, selectedSkillIds: [], steps: [{ ...proposed.steps[0], targetIds }] },
  } }, state, current);
  assert.equal(decision.planRevision?.replan, true);
  assert.deepEqual(decision.planRevision?.steps[0]!.inputResultRefs, [selectedRef]);
  assert.equal(decision.planRevision?.steps[0]!.successCriteria[0]!.description, newCriterion.description);
});

test("a host replan with a stale declared basis cannot silently adopt a later Plan version", () => {
  assert.throws(() => buildRecoveryRevision({ ...proposed, basePlanVersion: 2 }, history), /stale/);
});

for (const legacy of [false, true]) test(`Recovery keeps Runtime delivery checks observable outside model criteria (legacy=${legacy})`, async () => {
  const { ModelRecoveryPlanner } = await import('/Users/zhujun/coding/agentloop/verification/prompt-tool-optimization-20261215/candidate/package/dist/runtime/recovery-planning.js');
  const { admitPlan } = await import('/Users/zhujun/coding/agentloop/verification/prompt-tool-optimization-20261215/candidate/package/dist/planning/admission.js');
  const { goalCriterionBasis } = await import('/Users/zhujun/coding/agentloop/verification/prompt-tool-optimization-20261215/candidate/package/dist/planning/criterion-basis.js');
  const { TEST_MODEL_LIMITS } = await import('/Users/zhujun/coding/agentloop/packages/agentloop/tests/runtime-test-helpers.ts');
  const userInput = 'Compare 80 and 60 and state their difference.';
  const state = createCanonicalRunState({ runId: 'projection-followup', userInput,
    understanding: { ...understandTask({ objective: userInput }), deliverables: [{ targetId: 'answer', purpose: userInput,
      surface: 'conversation', kind: 'none', action: 'none', expectedArtifactCount: 1 }] } });
  const plan = admitPlan({ runId: state.runId, canonicalState: state, availableSkills: [], availableToolNames: new Set(),
    proposal: { goal: userInput, selectedSkillIds: [], steps: [{ id: 'old-answer', objective: userInput, targetIds: ['answer'],
      dependencies: [], skillIds: [], requiredCapabilities: ['conversation_delivery'], successCriteria: [{ id: 'difference',
        description: 'State the difference', source: 'task', blocking: true,
        basis: goalCriterionBasis(state, ['answer'], 'user_requirement', 'Explicit comparison request') }] }] } });
  const before = JSON.stringify(plan);
  const decision = await new ModelRecoveryPlanner({ limits: TEST_MODEL_LIMITS, complete: async request => {
    const context = JSON.parse(request.runtimeContext!.content);
    const step = context.currentPlan.steps[0];
    assert.deepEqual(step.successCriteria.map((item: any) => item.id), ['difference']);
    assert.deepEqual(step.runtimeDerivedSuccessCriteria.map((item: any) => item.id), ['delivery_target:answer']);
    assert.equal(step.successCriteria[0].basis.intentId, undefined);
    assert.equal(step.successCriteria[0].basis.requirement, undefined);
    if (legacy) return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'fail', name: 'submit_recovery_decision', arguments: {
      actionId: 'recover', expectedActionRevision: 1, decision: 'fail', rationale: 'No authorized new work in this compatibility fixture', evidenceRefs: [] } }] };
    return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'replan', name: 'submit_recovery_replan', arguments: {
      actionId: 'recover', expectedActionRevision: 1, rationale: 'Answer from supplied values', evidenceRefs: [], plan: {
        goal: userInput, selectedSkillIds: [], steps: [{ id: 'new-answer', kind: 'leaf', refinementState: 'not_refinable',
          objective: userInput, dependencies: [], skillIds: [], requiredCapabilities: ['conversation_delivery'],
          targetIds: ['answer'], successCriteria: step.successCriteria }] } } }] };
  } }).decide({ runId: state.runId, userInput, canonicalState: state, plan, events: [], userResponses: [],
    ...(legacy ? { revisionFeedback: [{ attempt: 1, stage: 'parse' as const, code: 'PLANNING_ERROR', feedback: 'Legacy revision retry',
      proposal: { decision: 'revise_plan', planRevision: { steps: [] } } }] } : {}),
    action: { id: 'recover', runId: state.runId, kind: 'recovery_review', state: 'recovery_required', attempt: 1, maxAttempts: 3,
      replayPolicy: 'safe', fence: 1, revision: 1, metadata: {}, effectState: 'not_started', createdAt: 1, updatedAt: 1 } });
  assert.equal(JSON.stringify(plan), before, 'projection cannot mutate the persisted Plan or provenance');
  if (!legacy) {
    assert.equal(decision.planRevision!.replan, true);
    const admitted = admitPlan({ runId: state.runId, canonicalState: state, currentPlan: plan, proposal: decision.planRevision!, availableSkills: [], availableToolNames: new Set() });
    assert.equal(admitted.steps[0]!.successCriteria.filter(item => item.id === 'delivery_target:answer').length, 1);
    assert.equal(decision.planRevision!.steps[0]!.successCriteria[0]!.basis!.intentId, state.intent.id);
  }
});
