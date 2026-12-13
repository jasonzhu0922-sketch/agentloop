import { fixtureObservation } from "./runtime-test-helpers.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { deriveCurrentDecisionView, projectCurrentDecisionView } from "../src/runtime/current-decision-view.ts";
import { createCanonicalRunState, type CanonicalGoalGap } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { deriveRuntimeStepEvidenceState, runtimeStepToolProgressPolicy } from "../src/runtime/tool-progress-policy.ts";
import type { AgentLoopToolEvidence } from "../src/runtime/contracts.ts";
import type { RuntimeResultBinding } from "../src/runtime/runtime-result.ts";

test("bound Result consumption drives the same current decision before and after rejection or recovery", () => {
  const data = input();
  data.evidence = { ...data.evidence, nextAction: "submit_completion_candidate", missingToolEvidenceKinds: [] };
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
        turnResolution: { mode: "reply", targetResult: binding.result } };
    }
    for (const toolEvidence of [[], [observe(other)], [observe(binding.result, true)]]) {
      const view = deriveCurrentDecisionView({ ...data, resultBindings, toolEvidence });
      assert.equal(view.nextAction, "read_bound_results");
      assert.deepEqual(view.currentGap.unreadResultRefs, [binding.result]);
      assert.deepEqual(projectCurrentDecisionView(view).contract.resultBindings, resultBindings);
    }
    const read = deriveCurrentDecisionView({ ...data, resultBindings, toolEvidence: [observe()] });
    assert.deepEqual(read.currentGap.unreadResultRefs, []);
    assert.equal(read.nextAction, "revise_completion_candidate", "consumption does not close a semantic assessment gap");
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
  const view = deriveCurrentDecisionView({ ...data, resultBindings });
  assert.deepEqual(view.contract.resultBindings, resultBindings);
  assert.deepEqual(view.currentGap.unreadResultRefs, []);
  assert.equal(view.nextAction, "produce_artifact");
});

function evidence(nextAction: string): any {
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
    nextAction, evidenceProducingToolNames: ["computer_run_command"], exploratoryToolNames: [], instruction: "execute current source",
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
    evidence: evidence("produce_artifact"),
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
  assert.equal(view.nextAction, "produce_artifact");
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
  assert.equal(view.nextAction, "resolve_evidence_gap");
  assert.equal(view.currentGap.assessmentGaps[0].status, "open");
  assert.deepEqual(view.currentGap.assessmentGaps[0].missingEvidenceKinds, ["source_summary"]);
  assert.equal(projection.evidence?.pendingComputation, undefined);
  for (const [suggestedAction, expected] of [["fail", "stop"], ["ask_user", "request_input"], ["revise_plan", "revise_plan"]] as const) {
    data.context.canonicalState.gaps = [gap({ suggestedAction })];
    assert.equal(deriveCurrentDecisionView(data).nextAction, expected);
  }
});

test("canonical assessment gaps remain visible after receipt prerequisites are satisfied and after new observations", () => {
  const data = input();
  data.evidence = { ...data.evidence, missingRequiredEvidenceKinds: [], missingToolEvidenceKinds: [], nextAction: "submit_completion_candidate" };
  data.context.canonicalState.gaps = [gap()];
  const before = deriveCurrentDecisionView(data);
  assert.deepEqual(before.currentGap.receipts.missingRequiredEvidenceKinds, []);
  assert.equal(before.currentGap.assessmentGaps[0].unmetCriteria?.[0].criterionId, "requested_fact");
  assert.equal(before.nextAction, "resolve_evidence_gap");
  const after = deriveCurrentDecisionView({ ...data, toolEvidence: [{ toolCallId: "new-read", toolName: "read_source", result: "new observation", isError: false }] });
  assert.equal(after.nextAction, "resolve_evidence_gap", "new observations require assessment before closing a goal gap");
  const projection = projectCurrentDecisionView(after);
  assert.equal(projection.evidence?.receiptNextAction, "submit_completion_candidate");
  assert.equal(projection.nextAction, "resolve_evidence_gap");
  data.context.canonicalState.gaps = [gap({ status: "resolved", resolvedAt: 3 })];
  assert.equal(deriveCurrentDecisionView(data).nextAction, "submit_completion_candidate");
});

test("canonical gap direction distinguishes evidence, synthesis, plan revision and input without borrowing other steps' gaps", () => {
  const data = input();
  data.context.canonicalState.gaps = [gap({ stepId: "other-step" }), gap({ status: "resolved" })];
  assert.equal(deriveCurrentDecisionView(data).nextAction, "produce_artifact");
  for (const [overrides, expected] of [
    [{ stepId: "retired-step", repairScopeStepIds: ["build"] }, "resolve_evidence_gap"],
    [{ missingEvidenceKinds: [] }, "revise_completion_candidate"],
    [{ suggestedAction: "revise_plan" }, "revise_plan"],
    [{ suggestedAction: "ask_user" }, "request_input"],
    [{ suggestedAction: "fail" }, "stop"],
  ] as const) {
    data.context.canonicalState.gaps = [gap(overrides)];
    assert.equal(deriveCurrentDecisionView(data).nextAction, expected);
  }
});

test("an admitted repair follows its current stage while the shared Gap stays open", () => {
  const data = input();
  data.context.canonicalState.steps = {
    build: { stepId: "build", status: "running", targetIds: [], evidenceRefs: [], updatedAt: 4 },
  };
  data.context.canonicalState.gaps = [gap({ stepId: "facts", suggestedAction: "revise_plan", missingEvidenceKinds: ["source_summary"],
    repairAttempts: 1, repairStepIds: ["original", "facts", "build"], repairScopeStepIds: ["facts", "build"] })];
  const producing = deriveCurrentDecisionView(data);
  assert.equal(producing.nextAction, "produce_artifact");
  assert.deepEqual(producing.currentGap.repairInProgressGapIds, ["gap"]);
  assert.equal(producing.currentGap.assessmentGaps[0].status, "open");
  assert.deepEqual(producing.currentGap.assessmentGaps[0].missingEvidenceKinds, ["source_summary"]);
  data.evidence = { ...data.evidence, nextAction: "submit_completion_candidate", missingToolEvidenceKinds: [] };
  const ready = deriveCurrentDecisionView(data);
  assert.equal(ready.nextAction, "submit_completion_candidate");
  assert.deepEqual(ready.candidateReadiness, { readyForAssessment: true, blockedBy: [] });
  assert.equal(ready.currentGap.assessmentGaps[0].status, "open", "readiness never closes the assessed GoalGap");
  for (const suggestedAction of ["ask_user", "fail", "repair_leaf"] as const) {
    data.context.canonicalState.gaps = [{ ...data.context.canonicalState.gaps[0], suggestedAction }];
    assert.equal(deriveCurrentDecisionView(data).nextAction, "submit_completion_candidate");
  }
  data.context.canonicalState.gaps = [{ ...data.context.canonicalState.gaps[0], suggestedAction: "revise_plan" }];
  // A rejection during this repair requires a new decision, not permanent
  // exemption from the same canonical Gap.
  data.context.canonicalState.steps.build.status = "repairable";
  assert.equal(deriveCurrentDecisionView(data).nextAction, "revise_plan");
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
