import { requiresArtifactCheck } from "../src/runtime/tool-progress-policy.ts";
import { activeTestAssessmentInput } from "./runtime-test-helpers.ts";
import { compileGoalEvaluationContract } from "../src/planning/evaluation-contract.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { deriveRuntimeStepEvidenceState, runtimeStepToolProgressPolicy } from "../src/runtime/tool-progress-policy.ts";
import { deriveCurrentDecisionView, projectCurrentDecisionView } from "../src/runtime/current-decision-view.ts";
import { projectAssessmentContext } from "../src/planning/assessment-context-projection.ts";
import type { AgentLoopToolEvidence } from "../src/runtime/contracts.ts";
import { projectDecisionEvidence } from "../src/runtime/decision-evidence-projection.ts";
import { DefaultStepExecutionStrategy } from "../src/runtime/step-execution-strategy.ts";
import { ModelResultReviewer } from "../src/planning/assessor.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import type { StepAssessmentInput } from "../src/planning/contracts.ts";

const reviewRequest = { goal: "fixture", candidate: "answer", basis: "observation", attempt: 1 };

const fixture = JSON.parse(readFileSync(new URL("./fixtures/runtime-evidence/chart-first-accepted.json", import.meta.url), "utf8"));
const binding = fixture.executionBinding;
const policy = runtimeStepToolProgressPolicy(binding.evidenceKinds, { scope: "artifact", targetIds: binding.targetIds,
  artifactTargets: binding.artifactTargets, artifactDeliveryRequired: true, evidenceProducers: binding.evidenceProducers });
const evidenceAt = (seq: number): AgentLoopToolEvidence[] => fixture.events.filter((e: any) => e.seq <= seq).map((e: any) => ({
  toolCallId: e.data.toolCallId, toolName: e.data.toolName, result: e.data.result, isError: false,
  invocationStatus: e.data.invocationStatus, operationStatus: e.data.operationStatus,
  resultRef: e.data.resultRef,
}));

test("historical file checks remain evidence without adding a new assessment prerequisite", () => {
  for (const seq of [128, 157]) {
    const evidence = evidenceAt(seq), before = structuredClone(evidence);
    const state = deriveRuntimeStepEvidenceState({ policy, evidence })!;
    assert.equal(requiresArtifactCheck(state), false);
    assert.equal(state.pendingComputation, undefined);
    assert.equal(state.recentActionableDiagnostic, false, "an unauthenticated declaration does not diagnose bad file bytes");
    const view = projectCurrentDecisionView(deriveCurrentDecisionView({ runId: fixture.sourceRunId, evidence: state, toolEvidence: evidence }));
    assert.equal(Object.hasOwn(view, "nextAction"), false);
    assert.equal(view.candidateReadiness.readyForAssessment, true);
    assert.doesNotMatch(state.instruction, /verification is outstanding/i);
    assert.doesNotMatch(state.instruction, /rerun the same command|prefer patching/i);
    assert.match(JSON.stringify(view), /missing_inputs/);
    assert.match(JSON.stringify(view), /unverified/);
    const projected = projectAssessmentContext({ currentDecisionView: view, evidence: { toolCalls: evidence } });
    assert.match(JSON.stringify(projected.view), /missing_inputs/);
    assert.deepEqual(evidence, before, "replay must not rewrite historical execution or authentication");
    const command = JSON.parse(evidence.find(e => e.toolName === "computer_run_command")!.result);
    assert.equal(command.exitCode, 0); assert.equal(command.computationObservation.binding.status, "unverified");
  }
});

test("accepted file cannot discharge a required source obligation, including after unrelated invalid declarations", () => {
  const required = { ...policy, requiredEvidenceKinds: [...policy.requiredEvidenceKinds, "source_summary"], evidenceProducers: undefined };
  const state = deriveRuntimeStepEvidenceState({ policy: required, evidence: evidenceAt(157) })!;
  assert.equal(state.workProduct.status, "accepted");
  assert.ok(state.missingToolEvidenceKinds.includes("source_summary"));
  assert.equal(Object.hasOwn(state!, "nextAction"), false);
  assert.equal(deriveCurrentDecisionView({ runId: "required", evidence: state }).candidateReadiness.readyForAssessment, false);
});

test("physical acceptance cannot close a declared computation repair even without a later source edit", () => {
  const failed: AgentLoopToolEvidence = { toolCallId: "required-compute", toolName: "computer_run_command", isError: false,
    result: JSON.stringify({ exitCode: 0, computationEvidenceError: "Invalid computation output", computationEvidenceFailure: { kind: "invalid_output", remedy: "repair_computation" } }) };
  const state = deriveRuntimeStepEvidenceState({ policy, evidence: [...evidenceAt(128), failed, ...evidenceAt(157).slice(-1)] })!;
  assert.ok(state.pendingComputation);
  assert.ok(state.evidenceDecision?.assessmentBlockers.some(b => b.kind === "pending_computation"));
  const view = deriveCurrentDecisionView({ runId: "required", evidence: state });
  assert.equal(view.candidateReadiness.readyForAssessment, false);
  assert.equal(view.candidateReadiness.blockedBy.includes("pending_computation"), true);
});

test("additional goals, newer versions and partial evidence keep their own unmet obligations", () => {
  const two = { ...policy, targetIds: [...policy.targetIds, "second"], artifactTargets: [...policy.artifactTargets!,
    { ...policy.artifactTargets![0]!, id: "second", deliveryTargetId: "second" }] };
  const partial = deriveRuntimeStepEvidenceState({ policy: two, evidence: evidenceAt(157) })!;
  assert.ok(partial.missingToolEvidenceKinds.includes("artifact_path"));
  assert.equal(deriveCurrentDecisionView({ runId: "two", evidence: partial }).candidateReadiness.readyForAssessment, false);
  const before = evidenceAt(157);
  const command = JSON.parse(before.find(e => e.toolName === "computer_run_command")!.result);
  const changed = { ...command, fileChanges: command.fileChanges.map((file: any) => ({ ...file, changeType: "modified", sha256: "f".repeat(64) })),
    outputArtifacts: command.outputArtifacts.map((file: any) => ({ ...file, sha256: "f".repeat(64) })) };
  const newer = deriveRuntimeStepEvidenceState({ policy, evidence: [...before, { toolCallId: "new-version", toolName: "computer_run_command",
    isError: false, result: JSON.stringify(changed) }] })!;
  assert.notEqual(newer.workProduct.status, "accepted");
  assert.equal(requiresArtifactCheck(newer), false);
  const checkedPolicy = { ...policy, requiredEvidenceKinds: [...policy.requiredEvidenceKinds, "artifact_acceptance"] };
  assert.equal(requiresArtifactCheck(deriveRuntimeStepEvidenceState({ policy: checkedPolicy, evidence: before })!), false);
  const pendingCheck = deriveRuntimeStepEvidenceState({ policy: checkedPolicy, evidence: [...before, {
    toolCallId: "new-version", toolName: "computer_run_command", isError: false, result: JSON.stringify(changed),
  }] })!;
  assert.equal(requiresArtifactCheck(pendingCheck), true, "a declared check still needs evidence for the new version");
  assert.equal(newer.evidenceDecision?.diagnostics.length, 2, "old diagnostic remains an audit fact, never a new obligation");
  const otherStep = deriveRuntimeStepEvidenceState({ policy, evidence: [] })!;
  assert.equal(otherStep.evidenceDecision, undefined);
});

test("readiness, stage advice and original diagnostic survive historical reconciliation without certifying unknown effects", () => {
  const evidence = evidenceAt(157);
  const unknown: AgentLoopToolEvidence = { toolCallId: "unknown", toolName: "computer_run_command", invocationStatus: "failed",
    operationStatus: "unknown", isError: true, result: JSON.stringify({ exitCode: null, signal: "SIGTERM", fileChanges: [] }) };
  const state = deriveRuntimeStepEvidenceState({ policy, evidence: [...evidence, unknown] })!;
  const view = deriveCurrentDecisionView({ runId: fixture.sourceRunId, evidence: state, toolEvidence: [...evidence, unknown] });
  assert.equal(Object.hasOwn(view!, "nextAction"), false, "unknown effect does not invalidate an independently checked file");
  assert.equal(view.candidateReadiness.readyForAssessment, true);
  const decision = new DefaultStepExecutionStrategy().prepareModelStep({ modelStep: 4, maxSteps: 10, hardLimit: 10,
    convergenceOnly: false, availableTools: [], priorToolEvidence: evidence, stepEvidenceState: state });
  assert.equal(Object.hasOwn(decision.loopStepFrame.currentEvidenceState!, "nextAction"), false);
  assert.deepEqual(decision.loopStepFrame.currentEvidenceState?.evidenceDecision, state.evidenceDecision);
  const projected = projectDecisionEvidence({ evidence: [...evidence, unknown], currentView: view,
    workingSet: { semanticSource: "committed_events", history: { anchor: { resultId: "history" } } } as any,
    reconciledToolCallIds: new Set(evidence.map(e => e.toolCallId)), historicalToolCallIds: new Set(evidence.map(e => e.toolCallId)) });
  const command = projected.find(e => e.toolName === "computer_run_command" && !e.isError)!;
  assert.ok(command, "the original computation diagnostic stays visible to independent assessment");
  assert.equal(JSON.parse(command.result).computationObservation.binding.status, "unverified");
  assert.ok(projected.includes(unknown)); assert.equal(unknown.operationStatus, "unknown");
});

test("nonzero or cancelled computation remains failed and cannot be certified by an accepted file", () => {
  for (const receipt of [{ exitCode: 1 }, { exitCode: null, signal: "SIGTERM", cancelled: true }, { exitCode: null, timedOut: true }]) {
    const failure: AgentLoopToolEvidence = { toolCallId: "failed-compute", toolName: "computer_run_command", isError: true,
      operationStatus: "failed", result: JSON.stringify({ ...receipt, computationEvidenceFailure: { kind: "command_failed", remedy: "repair_computation" },
        computationEvidenceError: "Command did not succeed, so computation provenance cannot be verified." }) };
    const state = deriveRuntimeStepEvidenceState({ policy, evidence: [...evidenceAt(128), failure, ...evidenceAt(157).slice(-1)] })!;
    assert.ok(state.pendingComputation); assert.ok(state.evidenceDecision?.assessmentBlockers.some(b => b.kind === "pending_computation"));
    assert.equal(deriveCurrentDecisionView({ runId: "failed", evidence: state }).candidateReadiness.readyForAssessment, false);
    assert.equal(failure.operationStatus, "failed");
  }
});

for (const correct of [true, false]) test(`independent semantic assessment receives the unverified claim and can reject physically valid wrong numbers: correct=${correct}`, async () => {
  const toolCalls = evidenceAt(157);
  const question = "Plot the authorized Orders=7200 source as one bar and deliver the PNG.";
  const state = deriveRuntimeStepEvidenceState({ policy, evidence: toolCalls })!;
  const sourceInput: StepAssessmentInput = { runId: "semantic", planId: "plan", attempt: 1, assessmentProfile: "result_judged", skills: [],
    canonicalState: createCanonicalRunState({ runId: "semantic", userInput: question, understanding: understandTask({ objective: question, resolvedTaskIntent: { schema: "agentloop.conversationTaskIntent/v1", operation: "create_artifact", requiresExecution: true,
      deliverables: binding.targetIds.map((targetId: string) => ({ targetId, purpose: question, expectedArtifactCount: 1, action: "create", kind: "image", format: "png", surface: "workspace_artifact" })) } }), now: 1 }),
    currentDecisionView: projectCurrentDecisionView(deriveCurrentDecisionView({ runId: "semantic", evidence: state, toolEvidence: toolCalls })),
    step: { id: "chart", kind: "leaf", position: 0, status: "running", objective: question, dependencies: [], skillIds: [], requiredCapabilities: [],
      requiredFacts: [], refinementState: "not_refinable", executionBinding: binding,
      successCriteria: [{ id: "correct-value", description: question, source: "task", verification: "model_judged", blocking: true }] },
    evidence: { candidateOutput: `Orders=${correct ? 7200 : 99999}. PNG ready.`, modelSteps: 3, toolCalls } };
  const input: StepAssessmentInput = { ...sourceInput, step: { ...sourceInput.step, executionBinding: {
    ...binding, evaluationContract: compileGoalEvaluationContract({ state: sourceInput.canonicalState,
      criteria: sourceInput.step.successCriteria, targets: binding.artifactTargets ?? [], capabilities: [] }),
  } } };
  const result = await new ModelResultReviewer({ limits: { contextWindowTokens: 1000000, maxOutputTokens: 8192 }, async complete(request) {
    assert.match(request.runtimeContext!.content, /Orders=7200/);
    assert.doesNotMatch(request.runtimeContext!.content, /evidenceTimeline/);
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "semantic", name: "submit_review", arguments: {
      findings: correct ? [] : [{location: "chart", observation: "99999 contradicts 7200", evidence: "Orders", suggestion: "Correct the chart"}],
    } }] };
  } }).review(activeTestAssessmentInput(input), reviewRequest);
  assert.equal(result?.length, correct ? 0 : 1);
  assert.equal(Object.hasOwn(result!, "approved"),false);
});
