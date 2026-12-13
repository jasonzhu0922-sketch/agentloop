import assert from "node:assert/strict";
import test from "node:test";
import { buildRecoveryRevision } from "../src/planning/recovery-revision.ts";
import { parseRecoveryDecision } from "../src/runtime/recovery-planning.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";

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
