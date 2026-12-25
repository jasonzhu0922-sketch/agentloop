import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { AppDatabase } from "../src/storage/database.ts";
import { RunRepository } from "../src/storage/repositories/run-repository.ts";
import { RunOutcomeRepository } from "../src/storage/repositories/outcome-repository.ts";
import { PlanRepository } from "../src/planning/plan-repository.ts";
import {
  bindCanonicalPlan, recordNoMatch, acceptedCanonicalDelivery, deliverySurface,
  commitCanonicalTerminal,
  createCanonicalRunState,
  markCanonicalReadyForTerminal,
  recordCanonicalAssessment,
  recordCanonicalExecutionDiagnostic,
  recordCanonicalStepResult,
  reconcileCanonicalDeliveryTargetBindings,
  reviseCanonicalPlan,
  startCanonicalStep,
} from "../src/runtime/canonical-run-state.ts";
import { CanonicalRunStateRepository } from "../src/runtime/canonical-run-state-repository.ts";
import { StepResultCommitter } from "../src/runtime/step-result-committer.ts";
import { TerminalCommitter } from "../src/runtime/terminal-committer.ts";
import { RuntimeActionRepository } from "../src/runtime/runtime-action-repository.ts";
import { freezeStepReview } from "../src/runtime/step-lifecycle.ts";
import { RunRoundRepository } from "../src/runtime/run-round-repository.ts";
import { decideRoundProgress } from "../src/runtime/round-progress.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import type { ExecutionPlan, SkillComplianceAssessment, StepEvidence } from "../src/planning/contracts.ts";

test("plural delivery tracks every accepted version and reopens when any changes", () => {
  const base = createCanonicalRunState({ runId: "plural", userInput: "split", understanding: understanding(), now: 1 });
  const target = { targetId: "pdf", purpose: "split", surface: "workspace_artifact" as const, kind: "document", format: "pdf", expectedCount: 3,
    terminalRequired: true as const, status: "open" as const, ownerStepIds: ["produce"], claims: [] };
  const state = { ...base, targets: { pdf: target }, steps: { produce: { stepId: "produce", targetIds: ["pdf"], status: "running" as const, evidenceRefs: [], updatedAt: 1 } } };
  const bindings = [1, 2, 3].map((n) => ({ targetId: `pdf.${n}`, deliveryTargetId: "pdf", path: `part${n}.pdf`, versionId: `v${n}`,
    bytes: 10, sha256: String(n).repeat(64), declarationId: `d${n}`, observedByToolCallId: "split", bindingAuthority: "runtime" as const }));
  const bound = reconcileCanonicalDeliveryTargetBindings(state, { stepId: "produce", bindings, now: 2 });
  const artifacts = bindings.map((binding, index) => ({ ...binding, acceptanceToolCallId: `verify${index}` }));
  const candidate = { schema: "agentloop.runtimeDeliveryCandidate/v1" as const, output: "done", caveats: [],
    evidenceKinds: { satisfied: [], caveated: [], failed: [] }, sourceToolCallIds: [], deliveryClaims: [{ targetId: "pdf", evidenceRefs: [], artifacts }] };
  const verdict = { id: "assessment", stepId: "produce", approved: true, criteria: [{ criterionId: "delivery_target:pdf", targetId: "pdf", satisfied: true, rationale: "ok", evidenceRefs: [] }] };
  const partial = recordCanonicalAssessment(bound, verdict, { candidateOutput: "done", toolCalls: [], modelSteps: 1,
    deliveryCandidate: { ...candidate, deliveryClaims: [{ ...candidate.deliveryClaims[0]!, artifacts: artifacts.slice(0, 2) }] } }, 3);
  assert.equal(partial.targets.pdf?.status, "open");
  const accepted = recordCanonicalAssessment(bound, verdict, { candidateOutput: "done", toolCalls: [], modelSteps: 1, deliveryCandidate: candidate }, 3);
  assert.equal(accepted.targets.pdf?.status, "accepted");
  assert.equal(accepted.targets.pdf?.claims[0]?.artifacts?.length, 3);
  const changed = reconcileCanonicalDeliveryTargetBindings(accepted, { stepId: "produce", bindings: bindings.map((binding, index) => index === 1 ? { ...binding, versionId: "v2-new" } : binding), now: 4 });
  assert.equal(changed.targets.pdf?.status, "open");
});

test("focused domain context mode is validated and preserved in persisted Run protocol", async t => {
  const database = new AppDatabase(":memory:");
  t.after(async () => { await database.close(); });
  await database.ready();
  await new RunRepository(database).insertRun({ id: "domain-context-run", ownerUserId: "user-1", allowDangerousTools: false,
    input: "query data", createdAt: 1 });
  const state = createCanonicalRunState({ runId: "domain-context-run", userInput: "query data", now: 1,
    executionProtocol: { planningDraft: "v2", stepCandidateControl: false,
      domainContext: { mode: "focused-v1", extensionId: "data-agent" } },
    understanding: understandTask({ objective: "query data" }) });
  const repository = new CanonicalRunStateRepository(database);
  await repository.create(state);
  const restored = await repository.get(state.runId);
  assert.deepEqual(restored.executionProtocol?.domainContext, { mode: "focused-v1", extensionId: "data-agent" });
  assert.equal(restored.executionProtocol?.planningDraft, "v2");
});

function understanding() {
  return understandTask({
    objective: "基于上传资料生成中文 PPTX，并保留无法核验的信息",
    userConstraints: ["中文", "不得编造"],
    toolNames: ["computer_write_file", "verify_artifact_acceptance"],
    evidenceDemand: "strict_user_source",
  });
}

function planFor(state: ReturnType<typeof createCanonicalRunState>): ExecutionPlan {
  return {
    id: "plan-1",
    runId: state.runId,
    version: 1,
    goal: "生成 PPTX",
    selectedSkillIds: [],
    canonicalStateRef: {
      stateId: state.stateId,
      runId: state.runId,
      intentId: state.intent.id,
      revision: state.revision,
    },
    resultBindings: [],
    status: "admitted",
    steps: [{
      id: "produce",
      kind: "leaf",
      position: 0,
      objective: "生成并验收产物",
      dependencies: [],
      role: "produce",
      refinementState: "not_refinable",
      requiredFacts: [],
      skillIds: [],
      requiredCapabilities: ["artifact_build"],
      executionBinding: {
        schema: "agentloop.stepExecutionBinding/v1",
        requiredCapabilities: ["artifact_build"],
        resolvedToolNames: ["computer_write_file", "verify_artifact_acceptance"],
        evidenceProducers: [],
        sourceKinds: ["generated_artifact"],
        sideEffect: "workspace_write",
        evidenceKinds: ["artifact_path", "artifact_acceptance"],
        targetIds: [],
      },
      evidenceContract: { requiredKinds: ["artifact_path", "artifact_acceptance"], caveatPolicy: "mark_unverified_facts" },
      successCriteria: [{ id: "artifact_acceptance", description: "产物通过验收", source: "task" }],
      status: "pending",
    }],
    createdAt: 1,
    updatedAt: 1,
  };
}

function evidence(): StepEvidence {
  return {
    candidateOutput: "已生成",
    toolCalls: [{
      toolCallId: "tool-1",
      toolName: "computer_write_file",
      isError: false,
      result: "ok",
      resultRef: { schema: "agentloop.resultRef/v1", resultId: "rr_00000000-0000-4000-8000-000000000001" },
    }],
    modelSteps: 2,
  };
}

test("an open repair gap retains concerns without reclassifying all provenance as reusable", () => {
  const state = createCanonicalRunState({ runId: "gap-concern", userInput: "produce result", understanding: understanding(), now: 1 });
  const active = startCanonicalStep(bindCanonicalPlan(state, planFor(state), 2), "produce", 3);
  const concern = { observation: "Observed rows conflict with the claimed filter.", evidenceRefs: ["tool-1"],
    hypothesis: "The query may have ignored the filter.", affectedEvidenceRefs: ["tool-1"] };
  const result = recordCanonicalAssessment(active, { id: "assessment-1", stepId: "produce", approved: false, criteria: [],
    failedBoundary: { stepId: "produce", missingEvidenceKinds: [], violatedSkillRequirements: [], reusableEvidenceRefs: [],
      suggestedRepairShape: "repair_leaf", evidenceConcerns: [concern] } }, evidence(), 4);
  const gap = result.gaps.find((item) => item.stepId === "produce" && item.status === "open")!;
  assert.ok(gap.evidenceRefs.includes("rr_00000000-0000-4000-8000-000000000001"));
  assert.deepEqual(gap.reusableEvidenceRefs, []);
  assert.deepEqual(gap.evidenceConcerns, [concern]);
  const accepted = recordCanonicalAssessment(result, { id: "matching-reply", stepId: "produce", approved: true, criteria: [] }, evidence(), 5);
  assert.equal(accepted.steps.produce!.status, "satisfied");
  assert.equal(accepted.gaps.find((item) => item.id === gap.id)?.status, "resolved");
  assert.deepEqual(accepted.gaps.find((item) => item.id === gap.id)?.evidenceConcerns, [concern]);
  const next = recordCanonicalAssessment(result, { id: "assessment-2", stepId: "produce", approved: false, criteria: [],
    failedBoundary: { stepId: "produce", missingEvidenceKinds: [], violatedSkillRequirements: [], reusableEvidenceRefs: [],
      suggestedRepairShape: "repair_leaf" } }, evidence(), 5);
  assert.deepEqual(next.gaps.find((item) => item.id === gap.id)?.evidenceConcerns, [concern]);
});

test("execution diagnostics retain unresolved semantic requirements and the existing repair budget", () => {
  const base = createCanonicalRunState({ runId: "diagnostic-retains-assessment", userInput: "produce result", understanding: understanding(), now: 1 });
  const active = startCanonicalStep(bindCanonicalPlan(base, planFor(base), 2), "produce", 3);
  const concern = { observation: "Source facts contradict the report", evidenceRefs: ["tool-1"] };
  const unmet = { criterionId: "report_content", status: "conflict" as const, rationale: "Required content conflicts with sources", evidenceRefs: ["tool-1"] };
  const rejected = recordCanonicalAssessment(active, { id: "rejected", stepId: "produce", approved: false, criteria: [],
    failedBoundary: { stepId: "produce", missingEvidenceKinds: ["artifact_path"], violatedSkillRequirements: ["source_grounding"],
      reusableEvidenceRefs: [], evidenceConcerns: [concern], unmetCriteria: [unmet], suggestedRepairShape: "repair_leaf" } }, evidence(), 4);
  const previous = { ...rejected, gaps: rejected.gaps.map(gap => ({ ...gap, repairAttempts: 2 })) };
  const stalled = recordCanonicalExecutionDiagnostic(previous, { stepId: "produce", missingEvidenceKinds: [],
    violatedSkillRequirements: [], reusableEvidenceRefs: ["tool-1"], evidenceConcerns: [concern], suggestedRepairShape: "repair_leaf",
    unmetCriteria: [{ criterionId: "execution_progress", status: "unverified", rationale: "Repeated same-version checks", evidenceRefs: [] }] }, 5);
  const gap = stalled.gaps.find(gap => gap.id === previous.gaps[0]!.id)!;
  assert.equal(gap.origin, "execution_diagnostic");
  assert.equal(gap.status, "open");
  assert.equal(gap.openedAt, previous.gaps[0]!.openedAt);
  assert.equal(gap.repairAttempts, 2);
  assert.deepEqual(gap.violatedSkillRequirements, ["source_grounding"]);
  assert.deepEqual(gap.evidenceConcerns, [concern]);
  assert.deepEqual(gap.unmetCriteria?.[0], unmet);
  assert.equal(gap.unmetCriteria?.length, 2);
  assert.equal(stalled.steps.produce!.assessmentId, "rejected");
  assert.equal(stalled.steps.produce!.status, "repairable");
});

test("round progress separates incomplete work, open goal gaps, and goal completion", () => {
  const state = createCanonicalRunState({ runId: "round-progress", userInput: "生成中文 PPTX", understanding: understanding(), now: 1 });
  const plan = planFor(state);
  const bound = bindCanonicalPlan(state, plan, 2);
  assert.deepEqual(decideRoundProgress(plan, bound), { kind: "continue_round", incompleteStepIds: ["produce"] });
  const completedPlan = { ...plan, steps: plan.steps.map((step) => ({ ...step, status: "completed" as const })) };
  const completedStep = { ...bound, steps: { ...bound.steps, produce: { ...bound.steps.produce!, status: "satisfied" as const } } };
  const withGap = { ...completedStep, gaps: [{ id: "gap-1", status: "open" as const, missingEvidenceKinds: [],
    violatedSkillRequirements: [], evidenceRefs: [], suggestedAction: "repair_leaf" as const, openedAt: 1 }] };
  assert.deepEqual(decideRoundProgress(completedPlan, withGap), { kind: "next_round", openGapIds: ["gap-1"], openTargetIds: [] });
  assert.deepEqual(decideRoundProgress(completedPlan, { ...completedStep, gaps: [], targets: {} }), { kind: "complete_goal" });
  assert.throws(() => decideRoundProgress(completedPlan, { ...completedStep, steps: { ...completedStep.steps,
    foreign: { ...completedStep.steps.produce!, stepId: "foreign", status: "pending" } } }), /outside the current Plan/);
  assert.throws(() => decideRoundProgress({ ...completedPlan, version: 2 }, completedStep), /current non-terminal Plan/);
});

function analysisUnderstanding() {
  return understandTask({
    objective: "查询表结构并分析数据分布",
    evidenceDemand: "source_grounded",
    resolvedTaskIntent: {
      schema: "agentloop.conversationTaskIntent/v1",
      operation: "analysis",
      requiresExecution: true,
      deliverables: [
        { targetId: "table-structure", purpose: "展示表结构", expectedArtifactCount: 1, action: "create", kind: "none", format: "text", surface: "conversation" },
        { targetId: "data-distribution-analysis", purpose: "展示数据分布分析", expectedArtifactCount: 1, action: "create", kind: "none", format: "text", surface: "conversation" },
      ],
    },
  });
}

function analysisEvidence(claimedTargetIds: readonly string[]): StepEvidence {
  return {
    candidateOutput: "已返回表结构和总行数；字段分布尚未完成。",
    deliveryCandidate: {
      schema: "agentloop.runtimeDeliveryCandidate/v1",
      output: "已返回表结构和总行数；字段分布尚未完成。",
      caveats: ["字段分布尚未完成"],
      evidenceKinds: { satisfied: ["source_summary"], caveated: ["explicit_caveats"], failed: [] },
      sourceToolCallIds: ["query-schema", "query-count"],
      deliveryClaims: claimedTargetIds.map((targetId) => ({ targetId, evidenceRefs: ["query-schema", "query-count"] })),
    },
    toolCalls: [],
    modelSteps: 2,
  };
}

function assessment(approved: boolean): SkillComplianceAssessment {
  return {
    id: approved ? "assessment-ok" : "assessment-gap",
    planId: "plan-1",
    stepId: "produce",
    attempt: approved ? 2 : 1,
    approved,
    criteria: [],
    skills: [],
    evidenceDigest: "digest",
    feedback: approved ? "ok" : "missing acceptance",
    ...(!approved ? {
      failedBoundary: {
        stepId: "produce",
        missingEvidenceKinds: ["artifact_acceptance"],
        violatedSkillRequirements: [],
        reusableEvidenceRefs: ["tool-1"],
        suggestedRepairShape: "repair_leaf" as const,
      },
    } : {}),
    createdAt: approved ? 5 : 4,
  };
}

test("canonical Run state preserves intent identity while evidence, gap, and terminal progress advance", () => {
  const initial = createCanonicalRunState({ runId: "run-1", userInput: "生成中文 PPTX", understanding: understanding(), now: 1 });
  const planned = bindCanonicalPlan(initial, planFor(initial), 2);
  const running = startCanonicalStep(planned, "produce", 3);
  const rejected = recordCanonicalAssessment(running, assessment(false), evidence(), 4);

  assert.equal(rejected.intent.id, initial.intent.id);
  assert.equal(rejected.intent.understanding, initial.intent.understanding);
  assert.equal(rejected.steps.produce?.status, "repairable");
  assert.deepEqual(rejected.gaps[0]?.missingEvidenceKinds, ["artifact_acceptance"]);
  assert.deepEqual([...(rejected.gaps[0]?.evidenceRefs ?? [])].sort(), ["rr_00000000-0000-4000-8000-000000000001", "tool-1"]);

  const approved = recordCanonicalAssessment(rejected, assessment(true), evidence(), 5);
  const published = recordCanonicalStepResult(approved, "produce", evidence(), 6);
  const ready = markCanonicalReadyForTerminal(published, 7);
  const completed = commitCanonicalTerminal(ready, { status: "completed", reasonCode: "plan_assessed_and_completed" }, 8);

  assert.equal(completed.phase, "completed");
  assert.equal(completed.intent.id, initial.intent.id);
  assert.equal(completed.intent.userInput, "生成中文 PPTX");
  assert.equal(completed.gaps[0]?.status, "resolved");
  assert.equal(completed.revision, 8);
});

test("reply deliverables initialize canonical targets and gaps from the same frozen intent", () => {
  const replyIntent = {
    schema: "agentloop.conversationTaskIntent/v1" as const,
    operation: "answer" as const,
    requiresExecution: false,
    deliverables: [{
      targetId: "greeting_reply",
      purpose: "Greet the user and ask how to help.",
      expectedArtifactCount: 1,
      action: "none" as const,
      kind: "none" as const,
      surface: "conversation" as const,
    }],
  };
  const turnResolution = {
    schema: "agentloop.conversationTurnResolution/v3" as const,
    mode: "reply" as const,
    relation: "new_goal" as const,

    effectiveGoal: "Greet the user and ask how to help.",
    taskIntent: replyIntent,
    evidenceStrategy: "none" as const,
    inputs: [],
    evidenceDemand: "none" as const,
    userConstraints: [],
    source: "model" as const,
  };
  const initial = createCanonicalRunState({
    runId: "run-reply-target",
    userInput: "你好",
    turnResolution,
    understanding: understandTask({
      objective: "Greet the user and ask how to help.",
      resolvedTaskIntent: replyIntent,
      responseOnly: true,
    }),
    now: 1,
  });

  assert.deepEqual(Object.keys(initial.targets), ["greeting_reply"]);
  assert.equal(initial.targets.greeting_reply?.surface, "conversation");
  assert.equal(initial.gaps[0]?.targetId, "greeting_reply");
  assert.deepEqual(initial.gaps[0]?.missingEvidenceKinds, []);
  assert.equal(initial.gaps[0]?.unmetCriteria?.[0]?.targetId, "greeting_reply");

  const base = planFor(initial);
  const planned = bindCanonicalPlan(initial, {
    ...base,
    steps: [{
      ...base.steps[0]!,
      executionBinding: { ...base.steps[0]!.executionBinding, targetIds: ["greeting_reply"] },
    }],
  }, 2);
  assert.deepEqual(planned.targets.greeting_reply?.ownerStepIds, ["produce"]);

  assert.throws(() => createCanonicalRunState({
    runId: "run-reply-mismatched-intent",
    userInput: "你好",
    turnResolution,
    understanding: understandTask({
      objective: "Greet the user and ask how to help.",
      responseOnly: true,
    }),
    now: 1,
  }), /resolver\/understanding mismatch greeting_reply/);
});

test("canonical Plan binding rejects an inventory that contradicts frozen intent", () => {
  const initial = createCanonicalRunState({
    runId: "run-contradictory-targets",
    userInput: "查询表结构并分析数据分布",
    understanding: analysisUnderstanding(),
    now: 1,
  });
  const contradictory = { ...initial, targets: Object.freeze({}) };

  assert.throws(
    () => bindCanonicalPlan(contradictory, planFor(contradictory), 2),
    /Canonical delivery target inventory contradicts frozen intent: missing targets/,
  );
});

test("canonical Run state repository rejects a stale writer", async () => {
  const database = new AppDatabase(":memory:");
  await database.ready();
  const runs = new RunRepository(database);
  await runs.insertRun({ id: "run-cas", ownerUserId: "user-1", allowDangerousTools: false, input: "test", createdAt: 1 });
  const states = new CanonicalRunStateRepository(database);
  const initial = await states.create(createCanonicalRunState({ runId: "run-cas", userInput: "生成中文 PPTX", understanding: understanding(), now: 1 }));
  const next = bindCanonicalPlan(initial, planFor({ ...initial, runId: "run-cas" }), 2);
  await states.commit({ expectedRevision: initial.revision, state: next, reason: "plan_admitted" });

  await assert.rejects(
    states.commit({ expectedRevision: initial.revision, state: next, reason: "stale" }),
    /revision is stale/,
  );
  await database.close();
});

test("Plan admission transaction rolls back the Plan when canonical state commit conflicts", async () => {
  const database = new AppDatabase(":memory:");
  await database.ready();
  const runs = new RunRepository(database);
  await runs.insertRun({ id: "run-plan-atomic", ownerUserId: "user-1", allowDangerousTools: false, input: "test", createdAt: 1 });
  const states = new CanonicalRunStateRepository(database);
  const plans = new PlanRepository(database);
  const initial = await states.create(createCanonicalRunState({
    runId: "run-plan-atomic",
    userInput: "生成中文 PPTX",
    understanding: understanding(),
    now: 1,
  }));
  const plan = planFor(initial);
  const planned = bindCanonicalPlan(initial, plan, 2);
  const staleAdvance = { ...planned, revision: planned.revision + 1 };

  await assert.rejects(
    database.transaction(async () => {
      await plans.create(plan);
      await states.commit({ expectedRevision: planned.revision, state: staleAdvance, reason: "plan_admitted" });
    }),
    /revision is stale/,
  );

  const planCount = await database.prepare("SELECT COUNT(*) AS count FROM plans WHERE run_id = ?")
    .get<{ count: number }>(initial.runId);
  assert.equal(planCount?.count, 0);
  assert.equal((await states.get(initial.runId)).revision, initial.revision);
  await database.close();
});

test("canonical delivery targets remain open until their own claims are accepted", () => {
  const initial = createCanonicalRunState({
    runId: "run-targets",
    userInput: "查询表结构并分析数据分布",
    understanding: analysisUnderstanding(),
    now: 1,
  });
  const base = planFor(initial);
  const plan: ExecutionPlan = {
    ...base,
    steps: [{
      ...base.steps[0]!,
      executionBinding: {
        ...base.steps[0]!.executionBinding,
        targetIds: ["table-structure", "data-distribution-analysis"],
      },
      successCriteria: [
        { id: "delivery_target:table-structure", targetId: "table-structure", description: "展示表结构", source: "task", verification: "model_judged", blocking: true },
        { id: "delivery_target:data-distribution-analysis", targetId: "data-distribution-analysis", description: "展示数据分布分析", source: "task", verification: "model_judged", blocking: true },
      ],
    }],
  };
  const planned = bindCanonicalPlan(initial, plan, 2);
  const running = startCanonicalStep(planned, "produce", 3);
  const partial = recordCanonicalAssessment(running, {
    ...assessment(false),
    criteria: [
      { criterionId: "delivery_target:table-structure", targetId: "table-structure", satisfied: true, blocking: true, rationale: "结构已交付", evidenceRefs: ["query-schema"] },
      { criterionId: "delivery_target:data-distribution-analysis", targetId: "data-distribution-analysis", satisfied: false, blocking: true, rationale: "只有总行数，没有字段分布", evidenceRefs: ["query-count"] },
    ],
    failedBoundary: {
      stepId: "produce",
      missingEvidenceKinds: [],
      unmetCriteria: [{ criterionId: "delivery_target:data-distribution-analysis", targetId: "data-distribution-analysis",
        status: "unverified", rationale: "只有总行数，没有字段分布", evidenceRefs: ["query-count"] }],
      violatedSkillRequirements: [],
      reusableEvidenceRefs: ["query-schema", "query-count"],
      suggestedRepairShape: "repair_leaf",
    },
  }, analysisEvidence(["table-structure"]), 4);

  assert.equal(partial.targets["table-structure"]?.status, "accepted");
  assert.equal(partial.targets["data-distribution-analysis"]?.status, "open");
  assert.equal(partial.gaps.find((gap) => gap.targetId === "table-structure")?.status, "resolved");
  assert.equal(partial.gaps.find((gap) => gap.targetId === "data-distribution-analysis")?.status, "open");
  assert.throws(() => markCanonicalReadyForTerminal(partial, 5), /before every Step is satisfied|open GoalGaps/);
});

test("canonical Plan revision retires the failed Step without discarding its evidence or bypassing the repair Step", () => {
  const initial = createCanonicalRunState({ runId: "run-repair", userInput: "生成中文 PPTX", understanding: understanding(), now: 1 });
  const original = planFor({ ...initial, runId: "run-repair" });
  const planned = bindCanonicalPlan(initial, original, 2);
  const running = startCanonicalStep(planned, "produce", 3);
  const rejected = recordCanonicalAssessment(running, assessment(false), evidence(), 4);
  const revisedPlan: ExecutionPlan = {
    ...original,
    version: 2,
    steps: [
      { ...original.steps[0]!, retiredAt: 5 },
      {
        ...original.steps[0]!,
        id: "produce.repair.1",
        position: 1,
        role: "repair",
        status: "pending",
      },
    ],
  };

  const gap = rejected.gaps.find((item) => item.stepId === "produce" && item.status === "open")!;
  const retiredOnly = reviseCanonicalPlan(rejected, revisedPlan, 5);
  assert.equal(retiredOnly.gaps.find((item) => item.id === gap.id)?.status, "open");
  assert.throws(() => reviseCanonicalPlan(rejected, revisedPlan, 5, [{ gapId: "unknown", replacementStepIds: ["produce.repair.1"] }]), /distinct existing gaps/);
  assert.throws(() => reviseCanonicalPlan(rejected, revisedPlan, 5, [{ gapId: gap.id, replacementStepIds: ["unknown"] }]), /admitted pending Step/);
  const rejectedAgain = recordCanonicalAssessment(rejected, { ...assessment(false), id: "rejected-again" }, evidence(), 5);
  assert.equal(rejectedAgain.gaps.filter((item) => item.stepId === "produce" && item.status === "open").length, 1);
  assert.equal(rejectedAgain.gaps.find((item) => item.stepId === "produce")?.id, gap.id);
  const revised = reviseCanonicalPlan(rejectedAgain, revisedPlan, 5, [{ gapId: gap.id, replacementStepIds: ["produce.repair.1"] }]);
  assert.equal(revised.steps.produce?.status, "retired");
  assert.deepEqual(revised.steps.produce?.evidenceRefs, rejected.steps.produce?.evidenceRefs);
  assert.equal(revised.gaps.find((item) => item.id === gap.id)?.status, "open");
  assert.equal(revised.gaps.find((item) => item.id === gap.id)?.openedAt, gap.openedAt);
  assert.deepEqual(revised.gaps.find((item) => item.id === gap.id)?.repairStepIds, ["produce", "produce.repair.1"]);
  assert.equal(revised.steps["produce.repair.1"]?.status, "pending");
  assert.throws(() => markCanonicalReadyForTerminal(revised, 6), /before every Step is satisfied/);

  const repairRunning = startCanonicalStep(revised, "produce.repair.1", 6);
  const repairAssessment = { ...assessment(true), id: "repair-assessment", stepId: "produce.repair.1" };
  const repairApproved = recordCanonicalAssessment(repairRunning, repairAssessment, evidence(), 7);
  assert.equal(repairApproved.gaps.find((item) => item.id === gap.id)?.status, "resolved");
  const repairPublished = recordCanonicalStepResult(repairApproved, "produce.repair.1", evidence(), 8);
  assert.equal(markCanonicalReadyForTerminal(repairPublished, 9).phase, "ready_for_terminal");
});

test("terminal delivery retains an approved file review after an unrelated Plan repair", async t => {
  const database = new AppDatabase(":memory:");
  t.after(async () => { await database.close(); });
  const runs = new RunRepository(database);
  await runs.insertRun({ id: "retained-review", ownerUserId: "owner", allowDangerousTools: false, input: "Create a report", createdAt: 1 });
  const states = new CanonicalRunStateRepository(database);
  const plans = new PlanRepository(database);
  let state = await states.create(createCanonicalRunState({ runId: "retained-review", userInput: "Create a report", now: 1,
    understanding: understandTask({ objective: "Create a report", resolvedTaskIntent: {
      schema: "agentloop.conversationTaskIntent/v1", operation: "create_artifact", requiresExecution: true,
      deliverables: [{ targetId: "report", purpose: "Create a report", expectedArtifactCount: 1,
        action: "create", kind: "html", format: "html", surface: "workspace_artifact" }],
    } }) }));
  const base = planFor(state);
  let plan = await plans.create({ ...base, steps: [
    { ...base.steps[0]!, executionBinding: { ...base.steps[0]!.executionBinding, targetIds: ["report"] } },
    { ...base.steps[0]!, id: "followup", position: 1 },
  ] });
  const rounds = new RunRoundRepository(database);
  await rounds.createInitial(state.runId, 1);
  await rounds.bindPlan(state.runId, plan.id, 2);
  state = await states.commit({ expectedRevision: state.revision, state: bindCanonicalPlan(state, plan, 2), reason: "plan_admitted" });
  plan = await plans.startStep(plan.id, "produce");
  state = await states.commit({ expectedRevision: state.revision, state: startCanonicalStep(state, "produce", 3), reason: "step_started" });
  const binding = { targetId: "report", deliveryTargetId: "report", path: "report.html", versionId: "v1", bytes: 42,
    sha256: "a".repeat(64), declarationId: "declaration", observedByToolCallId: "tool-1", bindingAuthority: "runtime" as const };
  state = await states.commit({ expectedRevision: state.revision,
    state: reconcileCanonicalDeliveryTargetBindings(state, { stepId: "produce", bindings: [binding], now: 4 }), reason: "artifact_bound" });
  const snapshot = freezeStepReview({ candidateReadiness: { readyForAssessment: true, blockedBy: [] },
    identity: { runId: state.runId, planId: plan.id, planVersion: plan.version, stepId: "produce", decisionBasisDigest: "basis" },
    workProducts: { deliveryTargets: [binding] }, currentGap: { receipts: { missingToolEvidenceKinds: [] } },
  } as any, "repeated_artifact_acceptance", { id: state.intent.id, revision: state.intent.revision });
  const reviewed: StepEvidence = { ...evidence(), reviewSnapshot: snapshot, deliveryCandidate: {
    schema: "agentloop.runtimeDeliveryCandidate/v1", output: "已生成", caveats: [],
    evidenceKinds: { satisfied: [], caveated: [], failed: [] }, sourceToolCallIds: [],
    deliveryClaims: [{ targetId: "report", evidenceRefs: [], artifacts: [{ ...binding, acceptanceToolCallId: "verify" }] }],
  } };
  const approved = { ...assessment(true), criteria: [{ criterionId: "delivery_target:report", targetId: "report",
    satisfied: true, rationale: "Current report matches the request", evidenceRefs: [] }], reviewBinding: { snapshot,
    candidateDigest: createHash("sha256").update(reviewed.candidateOutput).digest("hex") } };
  await plans.saveAssessment(approved);
  state = await states.commit({ expectedRevision: state.revision,
    state: recordCanonicalAssessment(state, approved, reviewed, 5), reason: "step_assessed" });
  const published = await new StepResultCommitter(plans).commit({ runId: state.runId, plan, step: plan.steps[0]!, evidence: reviewed });
  state = await states.commit({ expectedRevision: state.revision,
    state: recordCanonicalStepResult(state, "produce", { ...reviewed, publishedResult: published.result }, 6), reason: "step_published" });
  plan = published.plan;
  const action = await new RuntimeActionRepository(database).dispatch({ runId: state.runId, planId: plan.id,
    stepId: "followup", kind: "planning",  deadlineMs: 1000 });
  const replacement = { ...plan.steps[1]!, id: "followup.repair", position: 2, role: "repair" as const };
  await assert.rejects(plans.validateRevision({ planId: plan.id,
    proposal: { ...plan, steps: [{ ...plan.steps[0]!, objective: "Changed reviewed contract" }, replacement] },
    retiredStepIds: ["followup"], reason: "repair", actionId: action.id }), /cannot alter existing step produce/);
  plan = await plans.revise({ planId: plan.id, proposal: { ...plan, steps: [plan.steps[0]!, replacement] },
    retiredStepIds: ["followup"], reason: "repair", actionId: action.id });
  state = await states.commit({ expectedRevision: state.revision, state: reviseCanonicalPlan(state, plan, 7), reason: "plan_revised" });
  plan = await plans.startStep(plan.id, replacement.id);
  state = await states.commit({ expectedRevision: state.revision, state: startCanonicalStep(state, replacement.id, 8), reason: "repair_started" });
  const repairApproval = { ...assessment(true), id: "repair-approved", stepId: replacement.id };
  await plans.saveAssessment(repairApproval);
  state = await states.commit({ expectedRevision: state.revision,
    state: recordCanonicalAssessment(state, repairApproval, evidence(), 9), reason: "repair_assessed" });
  const replacementStep = plan.steps.find(step => step.id === replacement.id)!;
  const committer = new StepResultCommitter(plans);
  await assert.rejects(committer.commit({ runId: state.runId, plan: { ...plan, version: 1 }, step: replacementStep, evidence: evidence() }), /running Plan step/);
  await assert.rejects(plans.completeStep(plan.id, 1, replacement.id, "stale", evidence()), /Plan version changed/);
  assert.equal((await plans.get(plan.id)).steps.find(step => step.id === replacement.id)?.status, "running");
  const repaired = await committer.commit({ runId: state.runId, plan,
    step: plan.steps.find(step => step.id === replacement.id)!, evidence: evidence() });
  state = await states.commit({ expectedRevision: state.revision,
    state: recordCanonicalStepResult(state, replacement.id, { ...evidence(), publishedResult: repaired.result }, 10), reason: "repair_published" });
  assert.equal(repaired.plan.version, 2);
  assert.equal(repaired.plan.steps[0]!.evidence!.reviewSnapshot!.identity.planVersion, 1);
  await plans.saveAssessment({ ...approved, id: "later-unpublished-review", attempt: approved.attempt + 1, approved: false, assessmentMethod: "model" });
  const reason = await new TerminalCommitter(plans, new RunOutcomeRepository(database), undefined, states, database)
    .commitCompleted(state.runId, plan.id, "Report delivered");
  assert.equal(reason, "plan_assessed_and_completed");
  const storedRound = await database.prepare("SELECT result_json FROM run_round_results WHERE run_id = ?").get<{ result_json: string }>(state.runId);
  assert.equal(JSON.parse(storedRound!.result_json).steps[0].assessmentId, approved.id);
  assert.equal((await states.get(state.runId)).terminal?.status, "completed");
  assert.equal((await runs.get(state.runId))?.status, "completed");
});

test("terminal Outcome failure rolls back the canonical terminal mutation", async () => {
  const database = new AppDatabase(":memory:");
  await database.ready();
  const runs = new RunRepository(database);
  await runs.insertRun({ id: "run-terminal-atomic", ownerUserId: "user-1", allowDangerousTools: false, input: "test", createdAt: 1 });
  const states = new CanonicalRunStateRepository(database);
  const plans = new PlanRepository(database);
  let state = await states.create(createCanonicalRunState({ runId: "run-terminal-atomic", userInput: "生成中文 PPTX", understanding: understanding(), now: 1 }));
  let plan = await plans.create(planFor(state));
  await new RunRoundRepository(database).createInitial(state.runId, 1);
  await new RunRoundRepository(database).bindPlan(state.runId, plan.id, 2);
  state = await states.commit({
    expectedRevision: state.revision,
    state: bindCanonicalPlan(state, plan, 2),
    reason: "plan_admitted",
  });
  plan = await plans.startStep(plan.id, "produce");
  state = await states.commit({
    expectedRevision: state.revision,
    state: startCanonicalStep(state, "produce", 3),
    reason: "step_started",
  });
  const approved = assessment(true);
  await plans.saveAssessment(approved);
  state = await states.commit({
    expectedRevision: state.revision,
    state: recordCanonicalAssessment(state, approved, evidence(), 4),
    reason: "step_assessment_approved",
  });
  const publication = await new StepResultCommitter(plans).commit({
    runId: state.runId,
    plan,
    step: plan.steps[0]!,
    evidence: evidence(),
  });
  state = await states.commit({
    expectedRevision: state.revision,
    state: recordCanonicalStepResult(state, "produce", {
      ...evidence(),
      publishedResult: publication.result,
    }, 5),
    reason: "step_result_published",
  });
  await database.prepare(`
    INSERT INTO run_outcomes(run_id, plan_id, status, output, reason_code, committed_at)
    VALUES (?, ?, 'failed', NULL, 'seeded_conflict', ?)
  `).run(state.runId, plan.id, 6);

  const terminal = new TerminalCommitter(
    plans,
    new RunOutcomeRepository(database),
    undefined,
    states,
    database,
  );
  await assert.rejects(
    () => terminal.commitCompleted(state.runId, plan.id, "done"),
    /constraint|duplicate|unique/iu,
  );

  const persistedState = await states.get(state.runId);
  const persistedPlan = await plans.get(plan.id);
  const persistedRun = await runs.get(state.runId);
  assert.equal(persistedState.revision, state.revision);
  assert.equal(persistedState.terminal, undefined);
  assert.equal(persistedPlan.status, "running");
  assert.equal(persistedRun?.status, "running");
  assert.equal(await database.prepare("SELECT run_id FROM run_round_results WHERE run_id = ?").get(state.runId), undefined);
  const round = await database.prepare("SELECT status, revision FROM run_rounds WHERE run_id = ?")
    .get<{ status: string; revision: number }>(state.runId);
  assert.deepEqual({ ...round }, { status: "executing", revision: 2 });
  await database.close();
});

test("a recovery strategy with prerequisite and delivery leaves shares one Gap and one revision budget", () => {
  const initial = createCanonicalRunState({ runId: "split-recovery", userInput: "Produce a verified result", understanding: understanding(), now: 1 });
  const original = planFor(initial);
  const rejected = recordCanonicalAssessment(startCanonicalStep(bindCanonicalPlan(initial, original, 2), "produce", 3), assessment(false), evidence(), 4);
  const gap = rejected.gaps.find((item) => item.stepId === "produce")!;
  const prerequisite = { ...original.steps[0]!, id: "inspect", role: "fact_acquisition" as const, position: 1 };
  const delivery = { ...original.steps[0]!, id: "deliver", role: "produce" as const, position: 2, dependencies: ["inspect"] };
  const revision = { ...original, version: 2, steps: [{ ...original.steps[0]!, retiredAt: 5 }, prerequisite, delivery] };
  let state = reviseCanonicalPlan(rejected, revision, 5, [{ gapId: gap.id, replacementStepIds: ["inspect", "deliver"] }]);
  assert.equal(state.gaps.find((item) => item.id === gap.id)?.repairAttempts, 1);
  state = recordCanonicalAssessment(startCanonicalStep(state, "inspect", 6), { ...assessment(true), stepId: "inspect" }, evidence(), 7);
  assert.equal(state.gaps.find((item) => item.id === gap.id)?.status, "open", "a prerequisite cannot close the result gap");
  state = recordCanonicalAssessment(startCanonicalStep(state, "deliver", 8), { ...assessment(false), stepId: "deliver",
    failedBoundary: { ...assessment(false).failedBoundary!, stepId: "deliver" } }, evidence(), 9);
  assert.equal(state.gaps.filter((item) => item.targetId === undefined).length, 1);
  assert.equal(state.gaps.find((item) => item.id === gap.id)?.stepId, "deliver");
  const nextPlan = { ...revision, version: 3, steps: revision.steps.map((step) => step.id === "deliver" ? { ...step, retiredAt: 10 } : step)
    .concat([{ ...delivery, id: "correct-delivery", position: 3 }]) };
  state = reviseCanonicalPlan(state, nextPlan, 10, [{ gapId: gap.id, replacementStepIds: ["inspect", "correct-delivery"] }]);
  assert.equal(state.gaps.find((item) => item.id === gap.id)?.repairAttempts, 2, "new leaf IDs cannot restart the Gap budget");
  state = recordCanonicalAssessment(startCanonicalStep(state, "correct-delivery", 11), { ...assessment(true), stepId: "correct-delivery" }, evidence(), 12);
  assert.equal(state.gaps.find((item) => item.id === gap.id)?.status, "resolved");
});

test("a verified no-match survives reopening and replanning, without changing the original target or satisfying another one", async t => {
  const db = new AppDatabase(":memory:");
  t.after(async () => { await db.close(); });
  await db.ready();
  const runId = "conditional", objective = "核对明细";
  await new RunRepository(db).insertRun({ id: runId, ownerUserId: "user", input: objective, allowDangerousTools: false, createdAt: 1 });
  const base = createCanonicalRunState({ runId, userInput: objective, understanding: understandTask({ objective,
    resolvedTaskIntent: { schema: "agentloop.conversationTaskIntent/v1", operation: "create_artifact", requiresExecution: true,
      deliverables: ["first", "second"].map(targetId => ({ targetId, ifMatches: true, purpose: targetId,
        surface: "workspace_artifact", action: "create", expectedArtifactCount: 1 })) } }) });
  const plan = planFor(base);
  const assigned = { ...plan, steps: plan.steps.map(step => ({ ...step, executionBinding: { ...step.executionBinding, targetIds: ["first"] } })) };
  const started = startCanonicalStep(bindCanonicalPlan(base, assigned), "produce");
  const proof = { intentRevision: started.intent.revision, planId: plan.id, stepId: "produce", skillId: "skill", packageHash: "a".repeat(64),
    results: ["receipt", "source"].map(resultId => ({ resultId, sha256: "b".repeat(64), toolName: "tool" })) };
  assert.throws(() => recordNoMatch(started, "second", proof));
  assert.throws(() => recordNoMatch(started, "first", { ...proof, intentRevision: 0 }));
  assert.throws(() => recordNoMatch(started, "first", { ...proof, results: proof.results.slice(0, 1) }));
  const resolved = recordNoMatch(started, "first", proof);
  assert.equal(resolved.intent, started.intent);
  await new CanonicalRunStateRepository(db).create(resolved);
  const restored = await new CanonicalRunStateRepository(db).get(runId);
  const revised = reviseCanonicalPlan(restored, { ...assigned, version: 2 });
  assert.equal(deliverySurface(revised.targets.first!), "conversation");
  assert.equal(deliverySurface(revised.targets.second!), "workspace_artifact");
  const assess = (evidenceRefs: string[]) => recordCanonicalAssessment(revised, { id: "assessment", stepId: "produce", approved: true,
    criteria: [{ criterionId: "delivery_target:first", targetId: "first", satisfied: true, rationale: "ok", evidenceRefs }] },
    { candidateOutput: "0 条", toolCalls: [], modelSteps: 1, deliveryCandidate: {
      schema: "agentloop.runtimeDeliveryCandidate/v1", output: "0 条", caveats: [], sourceToolCallIds: [],
      evidenceKinds: { satisfied: [], caveated: [], failed: [] }, deliveryClaims: [{ targetId: "first", evidenceRefs }] } });
  assert.equal(assess(["receipt"]).targets.first?.status, "open");
  assert.equal(acceptedCanonicalDelivery(assess(["receipt", "source"]).targets.first!)?.output, "0 条");
});
