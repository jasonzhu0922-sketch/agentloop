import { registeredTestTools } from "./registered-runtime-tools.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { canonicalContextSource, currentCanonicalContext, currentCanonicalGapsForStep } from "../src/runtime/current-canonical-context.ts";
import { canonicalRunStateRef } from "../src/runtime/canonical-run-state.ts";
import { decideContextProjection } from "../src/runtime/context-projection.ts";
import { projectCanonicalDecisionBasis } from "../src/runtime/canonical-decision-basis.ts";
import { planningCanonicalView } from "../src/planning/decision-view.ts";
import { createCanonicalRunState, type CanonicalGoalGap, type CanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import type { TaskSpec } from "../src/planning/contracts.ts";

const gap = (id: string, stepId?: string, repairScopeStepIds?: readonly string[]): CanonicalGoalGap => ({
  id, stepId, repairScopeStepIds, status: "open", missingEvidenceKinds: [], violatedSkillRequirements: [], evidenceRefs: [],
  suggestedAction: "replan", openedAt: 1,
});
function state(): CanonicalRunState {
  const base = createCanonicalRunState({ runId: "run", userInput: "Use only source A; deliver in Chinese; retain zero and null.",
    understanding: understandTask({ objective: "Use the selected source and scope." }), now: 1 });
  return { ...base, plan: { id: "plan", version: 2 },
    intent: { ...base.intent, originalUserInput: base.intent.userInput, amendments: [
      { messageId: "correction", seq: 8, text: "Change only the reporting period to November.", explanation: "Period correction" },
    ] },
    steps: Object.fromEntries(["old", "replacement", "independent", "done"].map(id => [id, {
      stepId: id, status: id === "old" ? "retired" : id === "done" ? "satisfied" : "running", targetIds: [], evidenceRefs: [], updatedAt: 1,
    }])),
    gaps: [gap("inherited-failure", "old", ["replacement"]), gap("unrelated-failure", "independent"),
      { ...gap("closed", "replacement"), status: "resolved", resolvedAt: 9 }, gap("global-unresolved")],
  };
}

test("planning, assessment and recovery derive current formal facts without unifying stage selection", () => {
  const canonical = state(), before = structuredClone(canonical);
  const task = { runId: canonical.runId, canonicalState: canonical, availableSkills: [], availableToolNames: [], availableTools: registeredTestTools([]) } as TaskSpec;
  const current = currentCanonicalContext(canonical), planning = planningCanonicalView(task), assessmentOrRecovery = projectCanonicalDecisionBasis(canonical);
  assert.deepEqual(planning.gaps, current.gaps);
  assert.deepEqual(assessmentOrRecovery.gaps, current.gaps);
  assert.deepEqual(planning.targets, assessmentOrRecovery.targets);
  assert.ok(planning.steps.done, "planner retains a satisfied Step as its own selection");
  assert.equal(assessmentOrRecovery.steps.done, undefined);
  assert.equal(planning.steps.old, undefined);
  assert.deepEqual(current.intent, canonical.intent);
  assert.deepEqual(assessmentOrRecovery.intent.amendments, canonical.intent.amendments);
  assert.equal(assessmentOrRecovery.history.resolvedGapCount, 1);
  assert.deepEqual(canonical, before, "projection cannot change history, authority or the formal failure state");
});

test("a failure follows the admitted replacement scope, while unrelated and global gaps stay owned", () => {
  const canonical = state();
  assert.deepEqual(currentCanonicalGapsForStep(canonical, "replacement").map(item => item.id), ["inherited-failure"]);
  assert.deepEqual(currentCanonicalGapsForStep(canonical, "independent").map(item => item.id), ["unrelated-failure"]);
  assert.deepEqual(currentCanonicalGapsForStep(canonical, "new-unbound-step"), []);
  assert.equal(currentCanonicalContext(canonical).gaps.length, 3, "a global planner/recovery still sees unresolved failures");
  const revised = { ...canonical, revision: canonical.revision + 1, plan: { ...canonical.plan!, version: 3 } };
  assert.deepEqual(currentCanonicalGapsForStep(revised, "replacement"), currentCanonicalGapsForStep(canonical, "replacement"));
  const resolved = { ...revised, gaps: revised.gaps.map(item => item.id === "inherited-failure"
    ? { ...item, status: "resolved" as const, resolvedAt: 10 } : item) };
  assert.deepEqual(currentCanonicalGapsForStep(resolved, "replacement"), []);
  assert.equal(canonical.gaps[0]!.status, "open");
});

test("reopening old canonical records without repair scope uses only the original explicit leaf", () => {
  const canonical = state();
  const legacy = JSON.parse(JSON.stringify({ ...canonical, executionProtocol: undefined,
    gaps: [gap("old-failure", "old")] })) as CanonicalRunState;
  assert.deepEqual(currentCanonicalGapsForStep(legacy, "replacement"), []);
  assert.equal(currentCanonicalGapsForStep(legacy, "old").length, 1);
  assert.equal(currentCanonicalContext(legacy).gaps.length, 1);
});

test("canonical provenance retains real owner revisions and Run/intent scope across assessment and recovery", () => {
  const canonical = state(), source = canonicalContextSource(canonicalRunStateRef(canonical), "canonical_decision_basis");
  assert.equal(source.sourceId, canonical.stateId);
  assert.equal(source.version, String(canonical.revision));
  assert.deepEqual(JSON.parse(source.scope), { runId: canonical.runId, intentId: canonical.intent.id });
  assert.ok(!Object.hasOwn(JSON.parse(source.scope), "stepId"), "initial planning never invents a Step");
  const provision = { ...source, carrier: "inline" as const, target: "runtime" };
  const decide = (need = source) => decideContextProjection({ needs: [need], provisions: [provision], presentedTargets: new Set(["runtime"]) })[0]!;
  assert.equal(decide().satisfaction, "satisfied");
  assert.equal(decide(canonicalContextSource({ ...canonicalRunStateRef(canonical), revision: canonical.revision + 1 }, source.selection!)).satisfaction, "unsatisfied");
  assert.equal(decide(canonicalContextSource({ ...canonicalRunStateRef(canonical), runId: "another-run" }, source.selection!)).satisfaction, "unsatisfied");
  assert.equal(decide(canonicalContextSource(canonicalRunStateRef(canonical), "planning_current_facts")).satisfaction, "unsatisfied");
});
