import assert from "node:assert/strict";
import test from "node:test";
import { enforceAdmittedAssessment, ProfiledRuleStepAssessor } from "../src/planning/assessor.ts";
import type { EvidenceKind, StepAssessmentInput, StepEvidenceProducerBinding } from "../src/planning/contracts.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { admittedEvidenceKindsForCommittedResult, deriveRuntimeStepEvidenceState, runtimeStepToolProgressPolicy } from "../src/runtime/tool-progress-policy.ts";

const canonicalState = createCanonicalRunState({
  runId: "run",
  userInput: "analyze source data",
  understanding: understandTask({ objective: "analyze source data", toolNames: [] }),
  now: 1,
});

function producerBindings(
  toolName: string,
  kinds: readonly EvidenceKind[],
  capabilityId = `test:${toolName}`,
): StepEvidenceProducerBinding[] {
  return kinds.map((evidenceKind) => ({ evidenceKind, capabilityId, resolvedToolNames: [toolName] }));
}

test("each required source needs its own admitted content receipt, including after a partial batch", () => {
  const policy = { ...runtimeStepToolProgressPolicy(["source_summary"], {
    evidenceProducers: ["a", "b"].flatMap(name => producerBindings(name, ["source_summary"])),
  }), requiredSourceProducers: [["a"], ["b"]] };
  const read = (toolName: string, kind: string) => ({ toolName, toolCallId: toolName + kind, isError: false,
    result: JSON.stringify({ evidenceReceipt: { schema: "agentloop.toolEvidenceReceipt/v1",
      evidenceKinds: { satisfied: [kind], failed: [], caveated: [] } } }) });
  const a = read("a", "source_summary"), b = read("b", "source_summary");
  const missing = (items: typeof a[]) => deriveRuntimeStepEvidenceState({policy, evidence: items})!.missingToolEvidenceKinds;
  assert.deepEqual(admittedEvidenceKindsForCommittedResult({policy, evidence:a}), ["source_summary"]);
  assert.deepEqual(missing([a, read("b", "source_urls")]), ["source_summary"]);
  assert.deepEqual(missing([a, { ...b, isError:true }]), ["source_summary"]);
  assert.deepEqual(missing([a, {...b, result: JSON.stringify({stdout: JSON.stringify(JSON.parse(b.result).evidenceReceipt)})}]), ["source_summary"]);
  assert.deepEqual(missing([a,b]), []);
  const optional = runtimeStepToolProgressPolicy(["artifact_path"], { evidenceProducers: [] });
  assert.deepEqual(admittedEvidenceKindsForCommittedResult({policy: optional, evidence:a}), []);
  assert.deepEqual(admittedEvidenceKindsForCommittedResult({policy: optional, evidence:a,
    capabilities: [{id:"query", category:"source", producesEvidenceKinds:["source_summary"]}]}), ["source_summary"]);
  assert.deepEqual(optional.requiredEvidenceKinds, ["artifact_path"]);
});

test("a semantic requirement without an admitted receipt producer cannot demand repeated acquisition", () => {
  const required = ["source_summary", "record_counts", "explicit_caveats"];
  const producers = producerBindings("computer_run_command", ["explicit_caveats"]);
  const policy = runtimeStepToolProgressPolicy(required, { evidenceProducers: producers });
  const state = deriveRuntimeStepEvidenceState({ policy, evidence: [{
    toolCallId: "summarize", toolName: "computer_run_command", invokedToolName: "skill_fixture", isError: false,
    result: JSON.stringify({ exitCode: 0, stdout: '{"rows":3,"total":2794}',
      skillAction: { schema: "agentloop.skillActionInvocation/v1", actionId: "summarize" } }),
  }] })!;
  assert.deepEqual(required, ["source_summary", "record_counts", "explicit_caveats"], "the Plan contract remains intact");
  assert.deepEqual(state.satisfiedEvidenceKinds, [], "stdout is never promoted to an authenticated receipt");
  assert.deepEqual(state.missingToolEvidenceKinds, []);
  assert.equal(Object.hasOwn(state!, "nextAction"), false, "Assessment judges facts in the original Result");

  const bound = runtimeStepToolProgressPolicy(required, { evidenceProducers: producerBindings("computer_run_command", ["source_summary"]) });
  const missing = deriveRuntimeStepEvidenceState({ policy: bound, evidence: [] })!;
  assert.deepEqual(missing.missingToolEvidenceKinds, ["source_summary"], "a declared producer still owns its receipt contract");
  assert.equal(Object.hasOwn(missing!, "nextAction"), false);
});

test("a command-backed source requires the bound Skill's authenticated workflow receipt", () => {
  const policy = runtimeStepToolProgressPolicy(["source_summary"], {
    evidenceProducers: [{ evidenceKind: "source_summary", capabilityId: "skill_source_provider.api.records", skillId: "records",
      resolvedToolNames: ["computer_run_command"] }],
  });
  const kinds = { satisfied: ["source_summary"], caveated: [], failed: [] };
  for (const skillId of [undefined, "unrelated", "records"]) {
    const state = deriveRuntimeStepEvidenceState({ policy, evidence: [{ toolCallId: "query", toolName: "computer_run_command", isError: false,
      result: JSON.stringify({ exitCode: 0, evidenceReceipt: { schema: "agentloop.toolEvidenceReceipt/v1", evidenceKinds: kinds },
        ...(skillId === undefined ? {} : { workflowEvidenceReceipt: { schema: "agentloop.skillWorkflowEvidenceReceipt/v1",
          skill: { skillId, skillName: skillId, executorId: "query", actionId: "read" }, evidenceKinds: kinds } }) }),
    }] });
    assert.equal(state?.satisfiedEvidenceKinds.includes("source_summary"), skillId === "records");
  }
});

test("typed Skill receipts preserve each admitted evidence status without trusting a different action", () => {
  const policy = runtimeStepToolProgressPolicy(["source_summary", "record_counts", "explicit_caveats"], {
    evidenceProducers: ["source_summary", "record_counts", "explicit_caveats"].map(evidenceKind => ({
      evidenceKind: evidenceKind as EvidenceKind, capabilityId: "skill_operation:records:records:query", skillId: "records", executorId: "records", actionId: "query",
      resolvedToolNames: ["computer_run_command"],
    })),
  });
  const receipt = { schema: "agentloop.toolEvidenceReceipt/v1",
    evidenceKinds: { satisfied: ["source_summary"], caveated: ["explicit_caveats"], failed: ["record_counts"] } };
  const typed = { toolCallId: "typed", toolName: "computer_run_command", invokedToolName: "skill_records_query",
    operationStatus: "succeeded" as const, invocationStatus: "completed" as const, exitCode: 0, isError: false,
    result: JSON.stringify({ exitCode: 0, timedOut: false, truncated: false,
      executionReceipt: { schema: "agentloop.commandExecutionReceipt/v1", startState: "started", completionState: "exited" },
      skillAction: { schema: "agentloop.skillActionInvocation/v1", tool: "skill_records_query", skillId: "records",
        packageHash: "immutable-package-hash", executorId: "records", actionId: "query" }, evidenceReceipt: receipt,
      workflowEvidenceReceipt: { schema: "agentloop.skillWorkflowEvidenceReceipt/v1",
        skill: { skillId: "records", executorId: "records", actionId: "query" }, evidenceKinds: receipt.evidenceKinds } }) };
  const state = deriveRuntimeStepEvidenceState({ policy, evidence: [typed] })!;
  assert.ok(state.satisfiedEvidenceKinds.includes("source_summary"));
  assert.ok(state.caveatedEvidenceKinds.includes("explicit_caveats"));
  assert.ok(state.failedEvidenceKinds.includes("record_counts"));
  assert.deepEqual(state.missingToolEvidenceKinds, ["record_counts"]);

  for (const result of [
    { ...typed, invokedToolName: "skill_unrelated_query" },
    { ...typed, result: JSON.stringify({ ...JSON.parse(typed.result), workflowEvidenceReceipt: undefined }) },
    { ...typed, result: JSON.stringify({ ...JSON.parse(typed.result), workflowEvidenceFailure: { kind: "input_changed" } }) },
    { ...typed, result: JSON.stringify({ ...JSON.parse(typed.result), workflowEvidenceReceipt: {
      ...JSON.parse(typed.result).workflowEvidenceReceipt, skill: { skillId: "records", executorId: "records", actionId: "another" },
    } }) },
    { ...typed, result: JSON.stringify({ ...JSON.parse(typed.result), skillAction: { ...JSON.parse(typed.result).skillAction, skillId: "other" } }) },
    { ...typed, result: JSON.stringify({ ...JSON.parse(typed.result), executionReceipt: { schema: "agentloop.commandExecutionReceipt/v1", startState: "not_started", completionState: "not_started" } }) },
  ]) {
    const rejected = deriveRuntimeStepEvidenceState({ policy, evidence: [result] })!;
    assert.ok(!rejected.satisfiedEvidenceKinds.includes("source_summary"));
    assert.ok(!rejected.failedEvidenceKinds.includes("record_counts"));
  }
});

function fixture(schema: boolean, caveats: boolean): StepAssessmentInput {
  const requiredKinds = ["source_summary", "schema_summary", "record_counts", "structured_extraction_artifact", "explicit_caveats"] as const;
  return {
    runId: "run", planId: "plan", attempt: 1, skills: [], canonicalState,
    runtimeEvidenceBundles: {
      schema: "agentloop.assessmentEvidenceBundles/v1",
      materializationAttempted: true,
      verified: [{
        toolCallId: "materialize",
        materializationResultRef: { schema: "agentloop.resultRef/v1", resultId: "rr_00000000-0000-4000-8000-000000000001" },
        sourceResultRefs: [{ schema: "agentloop.resultRef/v1", resultId: "rr_00000000-0000-4000-8000-000000000002" }],
        artifact: { path: "evidence/source.json", bytes: 128, sha256: "a".repeat(64) },
      }],
      rejected: [],
    },
    step: {
      id: "analysis", objective: "Analyze acquired source data", role: "deliver", dependencies: [], skillIds: [], requiredCapabilities: [],
      kind: "leaf", position: 0, status: "running", refinementState: "not_refinable", requiredFacts: [],
      executionBinding: { schema: "agentloop.stepExecutionBinding/v1", requiredCapabilities: [], resolvedToolNames: ["computer_run_command"], evidenceProducers: producerBindings("computer_run_command", requiredKinds), sourceKinds: ["database"], sideEffect: "none", evidenceKinds: requiredKinds, targetIds: [] },
      evidenceContract: { requiredKinds, caveatPolicy: "mark_unverified_facts" },
      successCriteria: requiredKinds.map((id) => ({ id, description: id, source: "planner" })),
    },
    evidence: {
      candidateOutput: "已取得 46 条记录，16 个日期；同日多价格，数据覆盖有限。", modelSteps: 8,
      toolCalls: [{ toolCallId: "acquire", toolName: "computer_run_command", isError: false,
        admittedEvidenceKinds: ["source_summary", "record_counts", "structured_extraction_artifact", ...(schema ? ["schema_summary"] : []), ...(caveats ? ["explicit_caveats"] : [])],
        result: JSON.stringify({
        schema: "agentloop.steelMarketData/v1",
        evidenceReceipt: { schema: "agentloop.toolEvidenceReceipt/v1",
          evidenceKinds: { satisfied: ["source_summary", "record_counts", "structured_extraction_artifact", ...(schema ? ["schema_summary"] : [])], caveated: caveats ? ["explicit_caveats"] : [], failed: [] },
        },
      }) }],
    },
  };
}

test("missing source receipts do not reject a produced result", async () => {
  const result = await new ProfiledRuleStepAssessor("evidence_gate").assess(fixture(false, true));
  assert.equal(result.approved, true);
  assert.equal(result.failedBoundary, undefined);
  assert.equal(result.criteria.find((criterion) => criterion.criterionId === "explicit_caveats")?.satisfied, true);
  assert.equal(result.feedback, "");
});

test("missing source caveat receipts do not reject a produced result", async () => {
  const result = await new ProfiledRuleStepAssessor("evidence_gate").assess(fixture(true, false));
  assert.equal(result.approved, true);
  assert.equal(result.failedBoundary, undefined);
});

test("preserved preflight and caveat evidence removes the artificial failure", async () => {
  const result = await new ProfiledRuleStepAssessor("evidence_gate").assess(fixture(true, true));
  assert.equal(result.approved, true);
  assert.equal(result.feedback, "");
});

test("admitted target criteria cannot be approved without a matching delivery claim", () => {
  const targetState = createCanonicalRunState({
    runId: "run-target-claim",
    userInput: "Analyze the data distribution.",
    understanding: understandTask({
      objective: "Analyze the data distribution.",
      resolvedTaskIntent: {
        schema: "agentloop.conversationTaskIntent/v1",
        operation: "analysis",
        requiresExecution: true,
        deliverables: [{
          targetId: "data-distribution-analysis",
          purpose: "Deliver the data distribution analysis.",
          expectedArtifactCount: 1,
          action: "create",
          kind: "none",
          surface: "conversation",
        }],
      },
    }),
    now: 1,
  });
  const input: StepAssessmentInput = {
    runId: "run-target-claim",
    planId: "plan-target-claim",
    attempt: 1,
    skills: [],
    canonicalState: targetState,
    step: {
      id: "analyze",
      objective: "Analyze the data distribution.",
      role: "deliver",
      dependencies: [],
      skillIds: [],
      requiredCapabilities: [],
      kind: "leaf",
      position: 0,
      status: "running",
      refinementState: "not_refinable",
      requiredFacts: [],
      executionBinding: {
        schema: "agentloop.stepExecutionBinding/v1",
        requiredCapabilities: [],
        resolvedToolNames: [],
        evidenceProducers: [],
        sourceKinds: [],
        sideEffect: "none",
        evidenceKinds: [],
        targetIds: ["data-distribution-analysis"],
      },
      successCriteria: [{
        id: "delivery_target:data-distribution-analysis",
        targetId: "data-distribution-analysis",
        description: "Deliver the data distribution analysis.",
        source: "task",
        verification: "model_judged",
        blocking: true,
      }],
    },
    evidence: {
      candidateOutput: "The analysis is complete.",
      deliveryCandidate: {
        schema: "agentloop.runtimeDeliveryCandidate/v1",
        output: "The analysis is complete.",
        caveats: [],
        evidenceKinds: { satisfied: [], caveated: [], failed: [] },
        sourceToolCallIds: [],
        deliveryClaims: [],
      },
      toolCalls: [],
      modelSteps: 1,
    },
  };
  const enforced = enforceAdmittedAssessment(input, {
    id: "assessment-target-claim",
    planId: input.planId,
    stepId: input.step.id,
    attempt: 1,
    approved: true,
    criteria: [{
      criterionId: "delivery_target:data-distribution-analysis",
      satisfied: true,
      rationale: "Approved without a target claim.",
      evidenceRefs: ["candidateOutput"],
    }],
    skills: [],
    evidenceDigest: "digest",
    feedback: "",
    createdAt: 1,
  });

  assert.equal(enforced.approved, false);
  assert.equal(enforced.criteria[0]?.targetId, "data-distribution-analysis");
  assert.equal(enforced.criteria[0]?.satisfied, false);
  assert.equal(enforced.criteria[0]?.status, "unverified");
  assert.deepEqual(enforced.failedBoundary?.missingEvidenceKinds, []);
  assert.equal(enforced.failedBoundary?.unmetCriteria?.[0]?.criterionId, "delivery_target:data-distribution-analysis");
  assert.equal(enforced.failedBoundary?.unmetCriteria?.[0]?.targetId, "data-distribution-analysis");
});

test("Assessment consumes a committed source fact rather than rechecking the producing Tool name", async () => {
  const input = fixture(true, true);
  const result = await new ProfiledRuleStepAssessor("evidence_gate").assess({
    ...input,
    workflowEvidenceActions: [],
  });
  assert.equal(result.approved, true);
});

test("a bound source workflow receipt remains execution provenance, not an Assessment gate", async () => {
  const input = fixture(true, true);
  const result = await new ProfiledRuleStepAssessor("evidence_gate").assess({
    ...input,
    evidence: {
      ...input.evidence,
      toolCalls: input.evidence.toolCalls.map((toolCall) => ({
        ...toolCall,
        admittedEvidenceKinds: toolCall.admittedEvidenceKinds?.filter((kind) => kind !== "source_summary"),
      })),
    },
    workflowEvidenceActions: [{
      skillName: "data-platform-query",
      executorId: "query",
      actionId: "query",
      command: "python3",
      script: "scripts/data_platform_query.py",
      args: ["--request", "{{request}}"],
      producesEvidenceKinds: ["source_summary"],
    }],
  });
  assert.equal(result.approved, true);
  assert.equal(result.failedBoundary, undefined);
});



test("tool progress accepts a neutral source receipt unless the current step explicitly binds a workflow action", () => {
  const neutralEvidence = [{
    toolCallId: "mcp-query",
    toolName: "mcp_database_query",
    isError: false,
    result: JSON.stringify({
      evidenceReceipt: {
        schema: "agentloop.toolEvidenceReceipt/v1",
        evidenceKinds: { satisfied: ["source_summary"], caveated: [], failed: [] },
      },
    }),
  }];
  const unbound = deriveRuntimeStepEvidenceState({
    policy: runtimeStepToolProgressPolicy(["source_summary"], { scope: "source" }),
    evidence: neutralEvidence,
  });
  assert.deepEqual(unbound?.missingToolEvidenceKinds, []);

  const bound = deriveRuntimeStepEvidenceState({
    policy: runtimeStepToolProgressPolicy(["source_summary"], {
      scope: "source",
      workflowEvidenceActions: [{
        skillName: "data-platform-query",
        executorId: "query",
        actionId: "query",
        command: "python3",
        script: "scripts/data_platform_query.py",
        args: ["--request", "{{request}}"],
        producesEvidenceKinds: ["source_summary"],
      }],
    }),
    evidence: neutralEvidence,
  });
  assert.deepEqual(bound?.missingToolEvidenceKinds, ["source_summary"]);
  assert.equal(bound?.requiredWorkflowAction?.actionId, "query");
});

test("structured extraction provenance is not an Assessment completion gate", async () => {
  const input = fixture(true, true);
  const result = await new ProfiledRuleStepAssessor("evidence_gate").assess({
    ...input,
    runtimeEvidenceBundles: {
      schema: "agentloop.assessmentEvidenceBundles/v1",
      materializationAttempted: false,
      verified: [],
      rejected: [],
    },
  });
  assert.equal(result.approved, true);
  assert.equal(result.failedBoundary, undefined);
});



const fourPdfTargets = [1, 2, 3, 4].map((ordinal) => ({
  id: `split-pdf-parts.${ordinal}`,
  purpose: "Deliver four independently accepted PDF parts.",
  kind: "document",
  format: "pdf",
  terminalRequired: true,
}));

function acceptedPdfEvidence(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    toolCallId: `verify-part-${index + 1}`,
    toolName: "verify_artifact_acceptance",
    isError: false,
    admittedEvidenceKinds: ["artifact_path", "artifact_non_empty", "artifact_acceptance", "artifact_openable", "format_matches_request"],
    result: JSON.stringify({
      schema: "agentloop.artifactAcceptance/v1",
      artifact: {
        path: `outputs/part-${index + 1}.pdf`,
        kind: "pdf",
        bytes: 100 + index,
        sha256: `${index + 1}`.repeat(64),
      },
      verdict: "accepted",
      evidenceKinds: {
        satisfied: ["artifact_path", "artifact_non_empty", "artifact_acceptance", "artifact_openable", "format_matches_request"],
        caveated: [],
        failed: [],
      },
    }),
  }));
}

test("four canonical artifact targets require four distinct accepted paths in Runtime progress", () => {
  const policy = runtimeStepToolProgressPolicy(
    ["artifact_acceptance", "artifact_openable", "format_matches_request"],
    { artifactTargets: fourPdfTargets },
  );
  const partial = deriveRuntimeStepEvidenceState({ policy, evidence: acceptedPdfEvidence(1) });
  assert.deepEqual(partial?.missingToolEvidenceKinds, ["artifact_acceptance", "artifact_openable", "format_matches_request"]);
  assert.notEqual(partial?.workProduct.status, "accepted");

  const complete = deriveRuntimeStepEvidenceState({ policy, evidence: acceptedPdfEvidence(4) });
  assert.deepEqual(complete?.missingToolEvidenceKinds, []);
  assert.equal(complete?.workProduct.status, "accepted");
  assert.deepEqual(complete?.workProduct.deliverableArtifacts.map((artifact) => artifact.path).sort(), [
    "outputs/part-1.pdf",
    "outputs/part-2.pdf",
    "outputs/part-3.pdf",
    "outputs/part-4.pdf",
  ]);
});





test("uncontracted artifact assessment cannot fall back to receipt shape gates", async () => {
  const input = fixture(true, true);
  const uncontracted = { ...input, step: { ...input.step,
    executionBinding: { ...input.step.executionBinding, artifactTargets: [{ id: "report", kind: "document", format: "txt", terminalRequired: true }] },
    successCriteria: [{ id: "artifact_path", description: "User requested file", source: "task" as const, blocking: true }],
  } };
  await assert.rejects(new ProfiledRuleStepAssessor("evidence_gate").assess(uncontracted),
    (error: any) => error.details?.reason === "evaluation_contract_required");
});
