import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { WorkProductContext } from "../../../packages/agentloop/src/runtime/work-product-context.ts";
import { buildRuntimeDeliveryCandidate } from "../../../packages/agentloop/src/runtime/delivery-candidate.ts";
import { acceptedCanonicalDelivery, reconcileCanonicalDeliveryTargetBindings, recordCanonicalAssessment, recordCanonicalStepResult } from "../../../packages/agentloop/src/runtime/canonical-run-state.ts";
import { decideRoundProgress } from "../../../packages/agentloop/src/runtime/round-progress.ts";

// Read-only replay of persisted first-round facts; no provider request, Tool
// execution, changes to the original Run, or fabricated business assessment.
const root = resolve(process.argv[2] ?? "apps/agentloop-multi-runtime/data/runtime-archives/8c73d14c8ba7b021356699af84c16b429ae277088fd7612d162fefcd2f241f5e/a46d5d4d5dfc6a277303befdef163f0198c7e13bd3fd12b5779974565ca8bbdc");
const snapshot = JSON.parse(await readFile(resolve(root, "snapshots", (await readdir(resolve(root, "snapshots")))[0]), "utf8"));
const events = (await Promise.all((await readdir(resolve(root, "events"))).map(async path => JSON.parse(await readFile(resolve(root, "events", path), "utf8"))))).flat()
  .sort((a, b) => a.seq - b.seq).map(row => ({ seq: row.seq, type: row.type, data: JSON.parse(row.payload_json) }));
const tables = snapshot.tables;
const admittedEvent = events.find(e => e.type === "plan.admitted")!;
const admitted = admittedEvent.data;
const firstRoundEnd = events.find(e => e.type === "round.completed")!.seq;
const plan = { ...admitted, runId: tables.runs[0].id, status: "completed", selectedSkillIds: [], steps: admitted.steps.map(step => ({ ...step, status: "completed" })) };
const step = plan.steps[0];
const source = tables.plan_steps.find(row => row.plan_id === plan.planId);
const evidence = JSON.parse(source.evidence_json);
plan.id = plan.planId;
let state = JSON.parse(tables.canonical_run_state_revisions.find(row => row.revision === 3).state_json);
const targets = step.executionBinding.artifactTargets.map(target => ({ ...target, targetId: target.id }));
const products = new WorkProductContext(state.runId, { goalId: `${plan.id}:v1:${step.id}`, goal: step.objective,
  workspaceId: events[0].data.workspaceRoot, deliveryTargets: targets, storeSnapshot: async () => { throw new Error("Unused by replay"); } });
for (const event of events.filter(e => e.seq > admittedEvent.seq && e.seq < firstRoundEnd)) products.capture(event);
const facts = products.derive();
assert.equal(facts.semantics.deliveryTargets.length, 3);
state = reconcileCanonicalDeliveryTargetBindings(state, { stepId: step.id, bindings: facts.semantics.deliveryTargets, observations: facts.observations });
const candidate = buildRuntimeDeliveryCandidate({ output: evidence.candidateOutput, toolEvidence: evidence.toolCalls,
  deliveryTargets: Object.values(state.targets), artifactTargets: targets, artifactBindings: facts.semantics.deliveryTargets, artifactObservations: facts.observations });
assert.equal(candidate.deliveryClaims[0].artifacts.length, 3);
evidence.deliveryCandidate = candidate;
const row = tables.skill_compliance_assessments.find(row => row.plan_id === plan.id);
const assessment = { id: row.id, planId: row.plan_id, stepId: row.step_id, attempt: row.attempt, approved: row.approved === 1,
  assessmentProfile: row.assessment_profile, assessmentMethod: row.assessment_method, criteria: JSON.parse(row.criteria_json), skills: JSON.parse(row.skills_json),
  claimDependencies: JSON.parse(row.claim_dependencies_json), evidenceDigest: row.evidence_digest, feedback: row.feedback, createdAt: row.created_at };
state = recordCanonicalAssessment(state, assessment, evidence);
state = recordCanonicalStepResult(state, step.id, evidence);
assert.ok(acceptedCanonicalDelivery(state.targets[candidate.deliveryClaims[0].targetId]));
const decision = decideRoundProgress(plan, state);
assert.equal(decision.kind, "complete_goal");
console.log(JSON.stringify({ runId: state.runId, firstRoundToolCalls: evidence.toolCalls.length, deliveryClaims: candidate.deliveryClaims.map(c => ({ targetId: c.targetId,
  artifacts: c.artifacts.map(a => ({ path: a.path, sha256: a.sha256, bytes: a.bytes })) })), decision,
  originalDecision: events.find(e => e.type === "round.completed").data.decision, boundary: "Original first-round Tool facts and original approval; current projection/reducers only; no original Run mutation or provider execution" }, null, 2));
