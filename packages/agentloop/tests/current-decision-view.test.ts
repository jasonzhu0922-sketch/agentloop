import { fixtureObservation } from "./runtime-test-helpers.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { deriveDecisionWorkingSet } from "../src/runtime/decision-working-set.ts";
import { deriveCurrentDecisionView, projectCurrentDecisionView } from "../src/runtime/current-decision-view.ts";
import { createCanonicalRunState, type CanonicalGoalGap } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { deriveRuntimeStepEvidenceState, runtimeStepToolProgressPolicy } from "../src/runtime/tool-progress-policy.ts";
import type { AgentLoopToolEvidence } from "../src/runtime/contracts.ts";
import { runtimeResultBindingsForStep, type RuntimeResultBinding } from "../src/runtime/runtime-result.ts";

test("bound Result consumption drives the same current decision before and after rejection or recovery", () => {
  const data = input();
  data.evidence = { ...data.evidence, missingToolEvidenceKinds: [] };
  data.context.canonicalState.gaps = [gap({ missingEvidenceKinds: [] })];
  const binding: RuntimeResultBinding = { schema: "agentloop.resultBinding/v1", relation: "dependency",
    result: { schema: "agentloop.resultRef/v1", resultId: "rr_11111111-1111-4111-8111-111111111111" } };
  const other = { ...binding.result, resultId: "rr_22222222-2222-4222-8222-222222222222" };
  const observe = (ref = binding.result, isError = false): AgentLoopToolEvidence => ({ toolCallId: "read", toolName: "read_result", isError,
    result: JSON.stringify({ schema: "agentloop.resultRead/v1", sourceResultRef: ref, source: { view: "result", characters: "published facts with explicit caveats".length }, characterOffset: 0, returnedCharacters: "published facts with explicit caveats".length, nextCharacterOffset: null, content: "published facts with explicit caveats" }) });
  for (const relation of ["dependency", "continue_prior", "refine_prior"] as const) {
    const resultBindings = [{ ...binding, relation }];
    if (relation !== "dependency") {
      data.context.canonicalState.intent = { ...data.context.canonicalState.intent,
        turnResolution: { mode: "reply", inputs: [{ kind: "result" as const, result: binding.result }] } };
    }
    for (const toolEvidence of [[], [observe(other)], [observe(binding.result, true)]]) {
      const view = deriveCurrentDecisionView({ ...data, resultBindings, toolEvidence });
      assert.equal(view.candidateReadiness.blockedBy.includes("unread_results"), true);
      assert.deepEqual(view.currentGap.unreadResultRefs, [binding.result]);
      assert.deepEqual(projectCurrentDecisionView(view).contract.resultBindings, resultBindings);
    }
    const read = deriveCurrentDecisionView({ ...data, resultBindings, toolEvidence: [observe()] });
    assert.deepEqual(read.currentGap.unreadResultRefs, []);
    assert.equal(read.currentGap.assessmentGaps.length, 1, "consumption does not close a semantic assessment gap");
    assert.equal(read.currentGap.assessmentGaps[0].status, "open");
    data.context.canonicalState.revision++;
    const resumed = deriveCurrentDecisionView({ ...data, resultBindings, toolEvidence: [observe()] });
    assert.deepEqual(resumed.currentGap.unreadResultRefs, []);
    assert.equal(resumed.identity.decisionBasisDigest, read.identity.decisionBasisDigest);
  }
});

test("available prior Plan Results do not manufacture a dependency for an independent Step", () => {
  const data = input();
  const resultBindings: readonly RuntimeResultBinding[] = [{ schema: "agentloop.resultBinding/v1", relation: "continue_prior",
    result: { schema: "agentloop.resultRef/v1", resultId: "rr_11111111-1111-4111-8111-111111111111" } }];
  data.context.canonicalState.intent = { ...data.context.canonicalState.intent,
    turnResolution: { mode: "reply", inputs: [{ kind: "result" as const, result: resultBindings[0].result }] } };
  const current = runtimeResultBindingsForStep({ resultBindings, steps: [] }, { dependencies: [] });
  const view = deriveCurrentDecisionView({ ...data, resultBindings: current });
  assert.deepEqual(view.contract.resultBindings, []);
  assert.deepEqual(view.currentGap.unreadResultRefs, []);
  assert.equal(view.currentGap.assessmentGaps.length, 0);
});

function evidence(): any {
  return {
    schema: "agentloop.runtimeStepEvidenceState/v1",
    requiredEvidenceKinds: ["artifact_path", "artifact_acceptance"],
    satisfiedEvidenceKinds: [], caveatedEvidenceKinds: [], failedEvidenceKinds: [],
    missingRequiredEvidenceKinds: ["artifact_path", "artifact_acceptance"],
    pendingCandidateEvidenceKinds: [], missingToolEvidenceKinds: ["artifact_path", "artifact_acceptance"],
    workProduct: { schema: "agentloop.runtimeStepWorkProductState/v1", status: "process_artifact_available", acceptanceRequired: true,
      deliverableArtifacts: [], processArtifacts: [] },
    knownArtifacts: [], processArtifacts: [], recentActionableDiagnostic: false,
    recentComputationBindingMismatch: false, recentPatchPreconditionFailure: false,
    evidenceProducingToolNames: ["computer_run_command"], instruction: "execute current source",
  };
}

function input(revision = 1): any {
  const v1 = { id: "v1", presence: "present", sha256: "a".repeat(64), observationIds: ["obs-v1"] };
  const v2 = { id: "v2", presence: "present", sha256: "b".repeat(64), observationIds: ["obs-v2"] };
  return {
    runId: "run-1",
    context: { canonicalState: { ...createCanonicalRunState({ runId: "run-1", userInput: "Build the requested result",
      understanding: understandTask({ objective: "Build the requested result" }), now: 1 }),
      stateId: "state", revision, plan: { id: "plan", version: 1 } }, stepId: "build" },
    stepSemanticFrame: { stepId: "build", phaseRole: "artifact_production", evidenceMode: "produce_without_external_evidence", completionBoundary: ["artifact_path", "artifact_acceptance"] },
    evidence: evidence(),
    workProducts: {
      observations: {
        schema: "agentloop.workProductObservations/v1", runId: "run-1", workspaceId: "workspace", throughSeq: 4,
        operations: [],
        observations: [
          { id: "obs-v1", objectId: "spec", path: "deck-spec.json", kind: "created", basis: "file_metadata", operationStatus: "succeeded", source: { runId: "run-1", workspaceId: "workspace", seq: 1, toolCallId: "write-v1", toolName: "computer_write_file", resultSha256: "x", pointer: "" }, checks: [] },
          { id: "obs-v2", objectId: "spec", path: "deck-spec.json", kind: "modified", basis: "file_metadata", operationStatus: "succeeded", source: { runId: "run-1", workspaceId: "workspace", seq: 3, toolCallId: "write-v2", toolName: "computer_write_file", resultSha256: "y", pointer: "" }, checks: [] },
        ],
        objects: [{ id: "spec", path: "deck-spec.json", presence: "present", currentVersionId: "v2", versions: [v1, v2], observationIds: ["obs-v1", "obs-v2"], checks: [] }],
        issues: [],
      },
      semantics: {
        schema: "agentloop.workProductSemantics/v1", goalId: "goal", declarations: [], rejected: [], roles: [],
        issues: [{ id: "issue-1", kind: "issue", issueId: "bad-font", path: "deck-spec.json", versionId: "v1", source: { runId: "run-1", workspaceId: "workspace", goalId: "goal", modelStep: 2, throughSeq: 2, contentSha256: "z", authority: "model", index: 0 }, symptom: "invalid font", evidenceToolCallIds: ["build-v1"], attemptedToolCallIds: [], pendingActions: ["repair source"], claimedStatus: "open", resolutionToolCallIds: [], applicability: "historical", resolutionSupport: "none" }],
      },
      diagnostics: [{ toolCallId: "build-v1", toolName: "computer_run_command", diagnosticPreview: "fontSize: thirty" }],
    },
  };
}

test("file work respects the admitted surface and current authorization without dropping obligations", () => {
  const data = input();
  const state = data.context.canonicalState;
  const file = { targetId: "report", kind: "document", purpose: "Findings", surface: "workspace_artifact" };
  const chat = { targetId: "summary", kind: "none", purpose: "Brief conclusion", surface: "conversation" };
  state.targets = { summary: chat, report: file };
  state.steps = { build: { targetIds: ["summary", "report"] } };
  const view = (available: boolean) => projectCurrentDecisionView(deriveCurrentDecisionView({
    ...data, artifactRegistrationAvailable: available,
  }));
  assert.deepEqual(view(true).workProducts.deliveryTargets.map(t => t.targetId), ["report"]);
  data.workProducts.admittedDeliveryTargets = [file];
  assert.deepEqual(view(true).currentGap.fileWork, [{ targetId: "report", action: "locate_or_produce_file" }]);
  assert.equal(view(false).currentGap.fileWork, undefined);
  assert.deepEqual(view(false).currentGap.unboundDeliveryTargetIds, ["report"]);
  assert.equal(view(false).candidateReadiness.readyForAssessment, false);
});

test("only the current bound version exposes its registration for completion", () => {
  const data = input();
  const facts = data.workProducts;
  const object = facts.observations.objects[0];
  const current = object.versions[1];
  const target = { targetId: "spec", purpose: "Deliver spec", kind: "code", format: "json" };
  facts.admittedDeliveryTargets = [target];
  facts.semantics.deliveryTargets = [{ ...target, path: object.path, versionId: current.id, bytes: 50,
    sha256: current.sha256, observedByToolCallId: "write-v2" }];
  const receipt = { ...facts.observations.observations[1], id: "registration", bytes: 50, sha256: current.sha256,
    source: { ...facts.observations.observations[1].source, toolName: "register_artifacts" }, artifactRef: "ar_registered" };
  facts.observations.observations.push(receipt);
  const ref = () => deriveCurrentDecisionView(data).workProducts.deliveryTargets[0]?.registeredArtifactRef;
  assert.equal(ref(), undefined);
  current.observationIds.push(receipt.id);
  assert.equal(ref(), receipt.artifactRef);
  object.currentVersionId = "superseding-version";
  assert.equal(ref(), undefined);
});

test("a diagnostic bound to a superseded version is historical and cannot replace current nextAction", () => {
  const view = deriveCurrentDecisionView(input());
  assert.equal(view.currentGap.assessmentGaps.length, 0);
  assert.equal(view.workProducts.diagnostics[0].applicability, "historical");
  assert.equal(view.workProducts.diagnostics[0].binding, "declared_version");
  assert.equal(view.workProducts.objects[0].currentVersionId, "v2");
  assert.equal(projectCurrentDecisionView(view).workProducts.diagnostics.length, 0);
});

test("assessment bookkeeping changes audit identity but not the current decision basis", () => {
  const before = deriveCurrentDecisionView(input(1));
  const after = deriveCurrentDecisionView(input(2));
  assert.equal(after.identity.decisionBasisDigest, before.identity.decisionBasisDigest);
  assert.notEqual(after.identity.viewId, before.identity.viewId);
});

test("a newly committed generic tool fact changes the decision basis without counting duplicate calls", () => {
  const before = deriveCurrentDecisionView(input());
  const afterRead = deriveCurrentDecisionView({
    ...input(),
    toolEvidence: [{ toolCallId: "read-1", toolName: "read_evidence", result: '{"source":"current"}', invocationStatus: "completed", operationStatus: "succeeded", isError: false, runtimeObservation: fixtureObservation({ source: "current" }) }],
  });
  const afterDuplicateRead = deriveCurrentDecisionView({
    ...input(),
    toolEvidence: [
      { toolCallId: "read-1", toolName: "read_evidence", result: '{"source":"current"}', invocationStatus: "completed", operationStatus: "succeeded", isError: false, runtimeObservation: fixtureObservation({ source: "current" }) },
      { toolCallId: "read-2", toolName: "read_evidence", result: '{"source":"current"}', invocationStatus: "completed", operationStatus: "succeeded", isError: false, runtimeObservation: fixtureObservation({ source: "current" }) },
    ],
  });
  assert.notEqual(afterRead.identity.decisionBasisDigest, before.identity.decisionBasisDigest);
  assert.equal(afterDuplicateRead.identity.decisionBasisDigest, afterRead.identity.decisionBasisDigest);
});

test("unknown Result-reading envelopes cannot create source facts from publication IDs or claimed content", () => {
  const originalRef = { schema: "agentloop.resultRef/v1", resultId: "rr_11111111-1111-4111-8111-111111111111" };
  const freshRef = { ...originalRef, resultId: "rr_22222222-2222-4222-8222-222222222222" };
  const digest = (resultRef: unknown, content: string, sourceResultRef = originalRef) => deriveCurrentDecisionView({
    ...input(),
    toolEvidence: [{ toolCallId: "read", toolName: "read_result", resultRef,
      result: JSON.stringify({ resultRef, sourceResultRef, content }), isError: false }],
  }).identity.decisionBasisDigest;
  assert.equal(digest(originalRef, "observed"), digest(freshRef, "observed"));
  assert.equal(digest(originalRef, "observed"), digest(freshRef, "changed"));
  assert.equal(digest(originalRef, "observed"), digest(freshRef, "observed", freshRef));
});

function gap(overrides: Partial<CanonicalGoalGap> = {}): CanonicalGoalGap {
  return { id: "gap", stepId: "build", status: "open", missingEvidenceKinds: ["source_summary"],
    violatedSkillRequirements: [], evidenceRefs: ["source"], suggestedAction: "repair_leaf", openedAt: 2,
    unmetCriteria: [{ criterionId: "requested_fact", status: "unverified", rationale: "The source does not establish the requested fact.", evidenceRefs: ["source"] }],
    ...overrides };
}

test("writing auxiliary source preserves the assessed evidence gap without inventing a computation", () => {
  const data = input();
  data.context.canonicalState.gaps = [gap()];
  data.evidence = deriveRuntimeStepEvidenceState({ policy: runtimeStepToolProgressPolicy(["source_summary"]), evidence: [{
    toolCallId: "author", toolName: "computer_write_file", isError: false,
    result: JSON.stringify({ path: "compute.py", bytes: 100, sha256: "a".repeat(64) }),
  }] });
  const view = deriveCurrentDecisionView(data);
  const projection = projectCurrentDecisionView(view);
  assert.equal(view.candidateReadiness.blockedBy.includes("recovery_decision"), true);
  assert.equal(view.currentGap.assessmentGaps[0].status, "open");
  assert.deepEqual(view.currentGap.assessmentGaps[0].missingEvidenceKinds, ["source_summary"]);
  assert.equal(projection.evidence?.pendingComputation, undefined);
  for (const suggestedAction of ["fail", "ask_user", "revise_plan"] as const) {
    data.context.canonicalState.gaps = [gap({ suggestedAction })];
    assert.equal(Object.hasOwn(projectCurrentDecisionView(deriveCurrentDecisionView(data)).currentGap.assessmentGaps[0], "suggestedAction"), false);
  }
});

test("canonical assessment gaps remain visible after receipt prerequisites are satisfied and after new observations", () => {
  const data = input();
  data.evidence = { ...data.evidence, missingRequiredEvidenceKinds: [], missingToolEvidenceKinds: [], nextAction: "submit_completion_candidate" };
  data.context.canonicalState.gaps = [gap()];
  const before = deriveCurrentDecisionView(data);
  assert.deepEqual(before.currentGap.receipts.missingRequiredEvidenceKinds, []);
  assert.equal(before.currentGap.assessmentGaps[0].unmetCriteria?.[0].criterionId, "requested_fact");
  assert.equal(before.currentGap.assessmentGaps.length, 1);
  const after = deriveCurrentDecisionView({ ...data, toolEvidence: [{ toolCallId: "new-read", toolName: "read_source", result: "new observation", isError: false }] });
  assert.equal(after.currentGap.assessmentGaps.length, 1, "new observations require assessment before closing a goal gap");
  const projection = projectCurrentDecisionView(after);
  assert.ok(!Object.hasOwn(projection.evidence!, "receiptNextAction"));
  assert.equal(Object.hasOwn(projection, "nextAction"), false);
  data.context.canonicalState.gaps = [gap({ status: "resolved", resolvedAt: 3 })];
  assert.equal(deriveCurrentDecisionView(data).currentGap.assessmentGaps.length, 0);
});

test("canonical gap direction distinguishes evidence, synthesis, plan revision and input without borrowing other steps' gaps", () => {
  const data = input();
  data.context.canonicalState.gaps = [gap({ stepId: "other-step" }), gap({ status: "resolved" })];
  assert.equal(deriveCurrentDecisionView(data).currentGap.assessmentGaps.length, 0);
  for (const overrides of [{ stepId: "retired-step", repairScopeStepIds: ["build"] },
      { missingEvidenceKinds: [] }, { suggestedAction: "revise_plan" }, { suggestedAction: "ask_user" }, { suggestedAction: "fail" }]) {
    data.context.canonicalState.gaps = [gap(overrides)];
    const frame = projectCurrentDecisionView(deriveCurrentDecisionView(data));
    assert.equal(frame.currentGap.assessmentGaps.length, 1);
    assert.equal(Object.hasOwn(frame, "nextAction"), false);
  }
});

test("an admitted repair follows its current stage while the shared Gap stays open", () => {
  const data = input();
  data.context.canonicalState.steps = {
    build: { stepId: "build", status: "running", targetIds: [], evidenceRefs: [], updatedAt: 4 },
  };
  data.context.canonicalState.gaps = [gap({ stepId: "facts", suggestedAction: "revise_plan", missingEvidenceKinds: ["source_summary"],
    repairAttempts: 1, repairStepIds: ["original", "facts", "build"], repairScopeStepIds: ["facts", "build"] })];
  const progress = () => deriveDecisionWorkingSet({ runId: data.runId, currentView: deriveCurrentDecisionView(data), messages: [] }).view.progress!;
  const producing = deriveCurrentDecisionView(data);
  assert.equal(progress().state, "continue");
  assert.equal(producing.candidateReadiness.readyForAssessment, false);
  assert.deepEqual(producing.currentGap.repairInProgressGapIds, ["gap"]);
  assert.equal(producing.currentGap.assessmentGaps[0].status, "open");
  assert.deepEqual(producing.currentGap.assessmentGaps[0].missingEvidenceKinds, ["source_summary"]);
  data.evidence = { ...data.evidence, missingToolEvidenceKinds: [] };
  const ready = deriveCurrentDecisionView(data);
  assert.equal(Object.hasOwn(projectCurrentDecisionView(ready).currentGap.assessmentGaps[0], "suggestedAction"), false);
  assert.deepEqual(ready.candidateReadiness, { readyForAssessment: true, blockedBy: [] });
  assert.equal(progress().state, "ready_for_assessment");
  assert.equal(ready.currentGap.assessmentGaps[0].status, "open", "readiness never closes the assessed GoalGap");
  for (const suggestedAction of ["ask_user", "fail", "repair_leaf"] as const) {
    data.context.canonicalState.gaps = [{ ...data.context.canonicalState.gaps[0], suggestedAction }];
    assert.equal(deriveCurrentDecisionView(data).candidateReadiness.readyForAssessment, true);
  }
  data.context.canonicalState.gaps = [{ ...data.context.canonicalState.gaps[0], suggestedAction: "revise_plan" }];
  // A rejection during this repair requires a new decision, not permanent
  // exemption from the same canonical Gap.
  data.context.canonicalState.steps.build.status = "repairable";
  assert.equal(progress().state, "recovery_required");
  assert.equal(deriveCurrentDecisionView(data).candidateReadiness.blockedBy.includes("recovery_decision"), true);
  assert.deepEqual(deriveCurrentDecisionView(data).currentGap.repairInProgressGapIds, []);
});


test("large rejected computations remain readable without becoming fixed prompt bodies", () => {
  const data = input();
  const observation = { schema: "agentloop.commandComputationObservation/v1", inputRefs: ["source.json"],
    binding: { status: "unverified", declaredInputPaths: ["source.json"] },
    facts: { rows: Array.from({ length: 5000 }, (_, i) => ({ i, value: "exact source evidence ".repeat(5) })) },
    caveats: ["input binding is unverified"] };
  const diagnostic = { toolCallId: "compute", resultRef: { schema: "agentloop.resultRef/v1", resultId: "rr_11111111-1111-4111-8111-111111111111" },
    kind: "missing_inputs", error: "missing computationInputs", authentication: "unverified", applicability: "unknown", outputs: [], observation };
  data.evidence.evidenceDecision = { diagnostics: [diagnostic], assessmentBlockers: [] };
  const view = deriveCurrentDecisionView(data);
  const before = JSON.stringify(view);
  const projected: any = projectCurrentDecisionView(view);
  const shown = projected.evidence.evidenceDecision.diagnostics[0];
  assert.equal(shown.authentication, "unverified");
  assert.equal(shown.error, diagnostic.error);
  assert.deepEqual(shown.resultRef, diagnostic.resultRef);
  assert.equal(shown.observation.sourceSchema, "agentloop.commandComputationObservation/v1");
  assert.deepEqual(shown.observation.contentReference.resultRef, diagnostic.resultRef);
  assert.equal(shown.observation.contentReference.pointer, "/computationObservation");
  assert.equal(shown.observation.complete, false);
  assert.ok(JSON.stringify(projected).length < 15000);
  assert.equal(JSON.stringify(view), before, "projection must preserve canonical evidence and decision identity");
  assert.deepEqual(view.evidence!.evidenceDecision!.diagnostics[0].observation, observation);
});
