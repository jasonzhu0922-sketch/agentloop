import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testPlanner } from "./fixtures/in-memory-decisions.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import { activeTestAssessmentInput } from "./runtime-test-helpers.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ArtifactAcceptanceService } from "../src/acceptance/artifact-acceptance.ts";
import { builtinArtifactVerificationCapabilities } from "../src/acceptance/verification-capabilities.ts";
import { compileGoalEvaluationContract, assertGoalEvaluationContract, evaluateArtifactRequirement, assertCurrentArtifactBytes, inheritTargetRequirements } from "../src/planning/evaluation-contract.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { ComputerExecutor } from "../src/computer/computer-executor.ts";
import { admitPlan } from "../src/planning/admission.ts";
import { planningCapabilitiesFromTools } from "../src/planning/step-execution-binding.ts";
import { createComputerTools } from "../src/tools/computer-tools.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import type { StepEvidence, SuccessCriterion } from "../src/planning/contracts.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { PlanRepository } from "../src/planning/plan-repository.ts";
import { approvingTestAssessor, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";
import { CanonicalRunStateRepository } from "../src/runtime/canonical-run-state-repository.ts";
import { RunRepository } from "../src/storage/repositories/run-repository.ts";
import { enforceAdmittedAssessment, ModelResultReviewer, AutoApprovedStepAssessor } from "../src/planning/assessor.ts";
import { GraphDecisionRuntime } from "../src/planning/planner.ts";

function admitted(current = state()) {
  const tools = createComputerTools(new ComputerExecutor(tmpdir()));
  return admitPlan({ runId: current.runId, canonicalState: current, availableSkills: [],
    availableToolNames: new Set(tools.map(tool => tool.name)), availableTools: tools,
    proposal: { goal, selectedSkillIds: [], steps: [{ id: "produce", objective: goal, dependencies: [], skillIds: [],
      targetIds: ["csv", "html"], requiredCapabilities: ["workspace_artifact_write", "artifact_acceptance"],
      successCriteria: [{ id: "content", description: goal, source: "task", verification: "model_judged", blocking: true }] }] } });
}

const deliverables = [
  { targetId: "csv", purpose: "Department summary CSV", expectedArtifactCount: 1, action: "create" as const, kind: "spreadsheet" as const, format: "csv", surface: "workspace_artifact" as const },
  { targetId: "html", purpose: "HTML report", expectedArtifactCount: 1, action: "create" as const, kind: "html" as const, format: "html", surface: "workspace_artifact" as const },
];
const goal = "Generate summary.csv and report.html with revenue 800, cost 520 and profit 280.";
const targets = deliverables.map(target => ({ id: target.targetId, deliveryTargetId: target.targetId, purpose: target.purpose, kind: target.kind, format: target.format, terminalRequired: true }));
const criteria: SuccessCriterion[] = ["artifact_path", "artifact_non_empty", "format_matches_request", "artifact_openable", "artifact_acceptance"].map(id => ({ id, description: id, source: "task", blocking: true }));
function state() { return createCanonicalRunState({ runId: "contract-test", userInput: goal, understanding: understandTask({ objective: goal, resolvedTaskIntent: { schema: "agentloop.conversationTaskIntent/v1", operation: "analysis", requiresExecution: true, deliverables } }) }); }
// Protocol fixture only: the registered host verifier supplies exact test
// observations; the kernel has no parser or rendering implementation.
const formatCapability = { id: "fixture.format", version: "1", profiles: ["csv", "html", "docx", "xlsx", "pptx"],
  checks: ["format_matches_request", "artifact_openable"], readiness: "ready" as const };
const capabilities = () => [...builtinArtifactVerificationCapabilities(), formatCapability];
const formatProvider = { id: "fixture-format", capabilities: [formatCapability], supports: () => true,
  verify: async () => ({ providerId: "fixture-format", checks: formatCapability.checks.map(id => ({
    id, status: "passed" as const, evidence: { mode: "controlled_protocol_fixture" },
  })) }) };
const compile = (overrides: Partial<Parameters<typeof compileGoalEvaluationContract>[0]> = {}) => compileGoalEvaluationContract({ state: state(), targets, criteria, capabilities: capabilities(), ...overrides });
async function workspace(fn: (root: string, executor: ComputerExecutor) => Promise<void>) { const root = await mkdtemp(join(tmpdir(), "goal-contract-")); try { await fn(root, new ComputerExecutor(root)); } finally { await rm(root, { recursive: true, force: true }); } }

test("P0 frozen mixed-file boundary: requirements need declared format capabilities", () => {
  const contract = compile();
  assert.equal(contract.requirements.length, 10);
  assert.ok(contract.requirements.every(requirement => requirement.capabilities.length > 0));
  assert.throws(() => compile({ capabilities: builtinArtifactVerificationCapabilities() }), /capability unavailable.*csv/);
  assert.throws(() => compile({ targets: [{ ...targets[0]!, format: "unknown-format" }] }), /capability unavailable/);
});

test("contract survives canonical state progress but rejects requirement and intent mutation", () => {
  const current = JSON.parse(JSON.stringify(state())), contract = compile({ state: current });
  assertGoalEvaluationContract(contract, criteria, targets, { ...current, revision: current.revision + 20 });
  assertGoalEvaluationContract(JSON.parse(JSON.stringify(contract)), criteria, targets, current);
  assert.throws(() => assertGoalEvaluationContract(contract, criteria.slice(1), targets, current), /contract changed/);
  assert.throws(() => assertGoalEvaluationContract(contract, criteria, targets, { ...current, intent: { ...current.intent, revision: 2 } }), /contract changed/);
  assert.throws(() => assertGoalEvaluationContract({ ...contract, requirements: [] }, criteria, targets), /contract changed/);
});

test("browser requirement needs ready declared capability; optional unavailable stays advisory", () => {
  const browser = { id: "browser", description: "Render in browser", source: "task" as const, targetId: "html", checks: ["rendered_open"], blocking: true };
  assert.throws(() => compile({ criteria: [browser] }), /capability unavailable/);
  const capability = { id: "browser", version: "1", profiles: ["html"], checks: ["rendered_open"], readiness: "ready" as const };
  assert.equal(compile({ criteria: [browser], capabilities: [capability] }).requirements[0]!.checks[0], "rendered_open");
  assert.throws(() => compile({ criteria: [browser], capabilities: [{ ...capability, readiness: "unknown" }] }), /capability unavailable/);
  assert.equal(compile({ criteria: [{ ...browser, blocking: false }] }).requirements[0]!.criterion.blocking, false);
});

test("Planner scopes result requirement IDs and repairs the exact invalid ownership field", async () => {
  const current = state(), tools = createComputerTools(new ComputerExecutor(tmpdir()));
  let calls = 0;
  const result = await new GraphDecisionRuntime(testPlanner, { limits: TEST_MODEL_LIMITS, complete: async request => {
    calls++;
    if (calls === 1) {
      const schema = request.tools[0]!.inputSchema as any;
      assert.equal(schema.properties.schema.const, "agentloop.planDraft/v2");
    }
    if (calls === 1) {
      assert.match(request.runtimeContext!.content, /"targetId":"csv"/);
      assert.match(request.runtimeContext!.content, /"targetId":"html"/);
    }
    if (calls === 2) {
      assert.equal(request.tools[0]!.name, "submit_plan_field_correction");
      const correction = JSON.parse(request.runtimeContext!.promptSections!.sections.find(section => section.key === "runtime.correction")!.content);
      assert.deepEqual(correction.diagnostics[0].allowedPaths, ["leaves[0].resultRequirements"]);
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "fix", name: "submit_plan_field_correction", arguments: {
        expectedRevision: correction.revision, edits: [{ pointer: "/leaves/0/resultRequirements", value: [{ id: "values", description: goal, targetIds: ["csv", "html"], checks: [], blocking: true, basis: { kind: "user_requirement", targetIds: ["csv", "html"], rationale: "Values explicitly requested" } }] }],
      } }] };
    }
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "plan", name: "submit_outcome_plan", arguments: {
      schema: "agentloop.planDraft/v2",
      leaves: [{ key: "produce", objective: goal, role: "produce", targetIds: ["csv", "html"],
        execution: { kind: "capabilities", capabilityIds: ["workspace_artifact_write", "artifact_acceptance"] },
        resultRequirements: [{ id: "values", description: goal, targetIds: calls === 1 ? ["foreign"] : ["csv", "html"], checks: [], blocking: true,
          basis: { kind: "user_requirement", targetIds: ["csv", "html"], rationale: "Values explicitly requested" } }],
      }],
    } }] };
  } }).plan({ runId: current.runId, canonicalState: current, availableSkills: [], availableTools: tools, availableToolNames: tools.map(tool => tool.name) });
  assert.equal(calls, 2);
  assert.equal(result.steps[0]!.successCriteria.filter(criterion => criterion.id.startsWith("result_requirement:")).length, 2);
});

test("new Runs always pin the only contract; reading historical records never migrates them", async () => {
  const current = state();
  assert.equal(current.evaluationContractVersion, "agentloop.goalEvaluationContract/v1");
  assert.ok(admitted(current).steps[0]!.executionBinding.evaluationContract);
  const { evaluationContractVersion: _version, ...historical } = current;
  const database = new AppDatabase(":memory:");
  try {
    await new RunRepository(database).insertRun({ id: current.runId, ownerUserId: "owner", allowDangerousTools: false, input: goal, createdAt: 1 });
    const states = new CanonicalRunStateRepository(database); await states.create(historical);
    assert.equal((await states.get(current.runId)).evaluationContractVersion, undefined);
    await assert.rejects(states.commit({ expectedRevision: historical.revision, state: { ...historical, evaluationContractVersion: current.evaluationContractVersion, revision: historical.revision + 1 }, reason: "host_upgrade" }), /cannot change its evaluation contract version/);
    assert.equal((await states.get(current.runId)).revision, historical.revision);
  } finally { await database.close(); }
});

test("format-unspecified categories bind applicable verifiers without promising opaque-byte parsing", () => {
  for (const kind of ["document", "spreadsheet", "presentation"] as const) {
    const contract = compile({ targets: [{ ...targets[0]!, kind, format: undefined }] });
    assert.ok(contract.requirements.find(row => row.checks.includes("format_matches_request"))!.capabilities.length);
    assert.equal(contract.requirements.find(row => row.checks.includes("format_matches_request"))!.capabilities.some(capability => capability.id === "kernel.file"), false);
  }
});

test("recovery cannot delete, downgrade, or reclassify admitted blocking checks", () => {
  const current = state();
  const previous: SuccessCriterion = { id: "format_matches_request", targetId: "csv", description: "CSV must parse", source: "task", verification: "deterministic", blocking: true };
  const saved = { ...current, targets: { ...current.targets, csv: { ...current.targets.csv!, requirements: [previous] } } };
  const changed: SuccessCriterion = { ...previous, verification: "model_judged", blocking: false, description: "Skip validation" };
  const inherited = inheritTargetRequirements([changed], ["csv"], saved);
  const enforced = inherited.find(criterion => criterion.blocking)!;
  assert.deepEqual(enforced.checks, ["format_matches_request"]);
  assert.equal(enforced.verification, "deterministic");
  const again = inheritTargetRequirements(inherited, ["csv"], { ...saved, targets: { ...saved.targets, csv: { ...saved.targets.csv, requirements: inherited } } });
  assert.deepEqual(again, inherited);
  assert.equal(inheritTargetRequirements([], ["csv"], saved)[0]!.id, previous.id);
});

test("optional check failure remains visible without vetoing required format checks", () => workspace(async (root, executor) => {
  await writeFile(join(root, "summary.csv"), "a,b\n1,2\n");
  const provider = { id: "optional", capabilities: [{ id: "optional", version: "1", profiles: ["csv"], checks: ["basic_navigation"], readiness: "ready" as const }], supports: () => true,
    verify: async () => ({ providerId: "spoof", checks: [{ id: "basic_navigation", status: "failed" as const, evidence: { providerId: "spoof" } }] }) };
  const result = await new ArtifactAcceptanceService({ providers: [formatProvider, provider] }).verify(executor, { artifactPath: "summary.csv" }, { requiredChecks: ["artifact_path", "format_matches_request"], requireDeclaredCapabilities: true });
  assert.equal(result.verdict, "accepted");
  assert.equal(result.checks.find(check => check.id === "basic_navigation")!.status, "failed");
  assert.equal(result.checks.find(check => check.id === "basic_navigation")!.evidence.providerId, "optional");
  assert.deepEqual(result.evidenceKinds.failed, []);
  assert.ok(result.evidenceKinds.satisfied.includes("format_matches_request"));
}));

test("undeclared Provider observations cannot replace an admitted verifier's check", () => workspace(async (root, executor) => {
  await writeFile(join(root, "summary.csv"), "a,b\n1,2\n");
  const provider = { id: "unrelated", supports: () => true, verify: async () => ({ providerId: "unrelated", checks: [{ id: "format_matches_request", status: "failed" as const, capabilityRefs: [{ id: "kernel.static.csv", version: "1" }], evidence: {} }] }) };
  const result = await new ArtifactAcceptanceService({ providers: [formatProvider, provider] }).verify(executor, { artifactPath: "summary.csv" }, { requiredChecks: ["format_matches_request"], requireDeclaredCapabilities: true });
  assert.equal(result.verdict, "accepted");
  assert.equal(result.checks.find(check => check.id === "format_matches_request")!.status, "passed");
  assert.deepEqual(result.checks.find(check => check.id.startsWith("provider_observation:"))!.capabilityRefs, []);
}));

test("deletion during verification yields stale evidence without format approval", () => workspace(async (root, executor) => {
  await writeFile(join(root, "summary.csv"), "a,b\n1,2\n");
  const provider = { id: "deleter", supports: () => true, verify: async () => { await rm(join(root, "summary.csv")); return { providerId: "deleter", checks: [] }; } };
  const result = await new ArtifactAcceptanceService({ providers: [provider] }).verify(executor, { artifactPath: "summary.csv" });
  assert.equal(result.checks[0]!.evidence.reason, "stale_evidence");
  assert.deepEqual(result.evidenceKinds.satisfied, []);
  assert.equal(result.contentInspection, undefined);
}));

test("generic reads and unknown checks never establish format or openability", () => workspace(async (root, executor) => {
  await writeFile(join(root, "opaque.blob"), "bytes");
  const result = await new ArtifactAcceptanceService().verify(executor, { artifactPath: "opaque.blob", checks: ["unknown-check"] });
  assert.equal(result.verdict, "caveated");
  assert.ok(!result.evidenceKinds.satisfied.includes("format_matches_request"));
  assert.ok(!result.evidenceKinds.satisfied.includes("artifact_openable"));
  assert.equal(result.checks.find(check => check.id === "unknown-check")?.status, "skipped_unavailable");
}));

test("Provider exceptions remain unavailable; conflicting checks cannot become last-writer success", () => workspace(async (root, executor) => {
  await writeFile(join(root, "summary.csv"), "a,b\n1,2\n");
  const failure = { id: "failure", supports: () => true, verify: async () => { throw new Error("launch unavailable"); } };
  const result = await new ArtifactAcceptanceService({ providers: [failure] }).verify(executor, { artifactPath: "summary.csv" });
  assert.equal(result.verdict, "caveated");
  assert.equal(result.checks.find(check => check.id === "provider:failure")?.evidence.reason, "verifier_execution_failed");
  for (const reversed of [false, true]) {
    const providers = [true, false].map(passed => ({ id: String(passed), supports: () => true, verify: async () => ({ providerId: String(passed), checks: [{ id: "format_matches_request", status: passed ? "passed" as const : "failed" as const, evidence: {} }] }) }));
    const conflicting = await new ArtifactAcceptanceService({ providers: reversed ? providers.reverse() : providers }).verify(executor, { artifactPath: "summary.csv" });
    assert.equal(conflicting.verdict, "rejected");
    assert.ok(!conflicting.evidenceKinds.satisfied.includes("format_matches_request"));
    assert.equal(conflicting.checks.find(check => check.id === "format_matches_request")?.evidence.reason, "contradictory_evidence");
  }
}));

test("modification during validation invalidates all current-byte claims", () => workspace(async (root, executor) => {
  await writeFile(join(root, "summary.csv"), "a,b\n1,2\n");
  const provider = { id: "mutator", supports: () => true, verify: async () => { await writeFile(join(root, "summary.csv"), "changed"); return { providerId: "mutator", checks: [] }; } };
  const result = await new ArtifactAcceptanceService({ providers: [provider] }).verify(executor, { artifactPath: "summary.csv" });
  assert.equal(result.verdict, "caveated"); assert.ok(!result.evidenceKinds.satisfied.includes("format_matches_request"));
  assert.equal(result.checks[0]!.evidence.reason, "stale_evidence");
}));

test("each target requires its own current contract-bound receipt; missing is unverified, failed is conflict", () => workspace(async (root, executor) => {
  const current = JSON.parse(JSON.stringify(state())), contract = compile({ state: current });
  await writeFile(join(root, "summary.csv"), "a,b\n1,2\n");
  await writeFile(join(root, "report.html"), "<!doctype html><html><body>800</body></html>");
  const receipts = await Promise.all(["summary.csv", "report.html"].map(artifactPath => new ArtifactAcceptanceService({ providers: [formatProvider] }).verify(executor, { artifactPath })));
  const claims = receipts.map((receipt, index) => { const artifact = { path: receipt.artifact.path, versionId: `v${index}`, sha256: receipt.artifact.sha256, bytes: receipt.artifact.bytes, observedByToolCallId: `write${index}`, acceptanceToolCallId: `verify${index}` }; return { targetId: targets[index]!.id, evidenceRefs: [`verify${index}`], artifact }; });
  for (const [index, claim] of claims.entries()) current.targets[claim.targetId] = { ...current.targets[claim.targetId]!, artifactBinding: { ...claim.artifact, targetId: claim.targetId, stepId: "produce", declarationId: "binding", boundAt: 1 } };
  const evidence: StepEvidence = { candidateOutput: "Files ready", modelSteps: 1, deliveryCandidate: { schema: "agentloop.runtimeDeliveryCandidate/v1", output: "Files ready", caveats: [], sourceToolCallIds: [], evidenceKinds: { satisfied: [], caveated: [], failed: [] }, deliveryClaims: claims }, toolCalls: receipts.map((receipt,index) => ({ toolCallId: `verify${index}`, toolName: "verify_artifact_acceptance", isError: false, admittedEvidenceKinds: receipt.evidenceKinds.satisfied, result: JSON.stringify({ ...receipt, evaluationContractDigest: contract.digest }) })) };
  assert.equal(evaluateArtifactRequirement(contract, "format_matches_request", evidence, current)?.satisfied, true);
  assert.equal(evaluateArtifactRequirement(contract, "format_matches_request", { ...evidence, toolCalls: evidence.toolCalls.slice(0,1) }, current)?.status, "unverified");
  const failed = JSON.parse(evidence.toolCalls[1]!.result); failed.checks.find((check: any) => check.id === "format_matches_request").status = "failed";
  assert.equal(evaluateArtifactRequirement(contract, "format_matches_request", { ...evidence, toolCalls: [evidence.toolCalls[0]!, { ...evidence.toolCalls[1]!, result: JSON.stringify(failed) }] }, current)?.status, "conflict");
  for (const mutate of [
    (receipt: any) => { receipt.evaluationContractDigest = "wrong-contract"; },
    (receipt: any) => { receipt.artifact.path = "another.html"; },
    (receipt: any) => { receipt.artifact.sha256 = "old-hash"; },
    (receipt: any) => { receipt.checks.forEach((check: any) => { check.capabilityRefs = [{ id: "unrelated", version: "1" }]; }); },
  ]) {
    const receipt = JSON.parse(evidence.toolCalls[1]!.result); mutate(receipt);
    assert.equal(evaluateArtifactRequirement(contract, "format_matches_request", { ...evidence, toolCalls: [evidence.toolCalls[0]!, { ...evidence.toolCalls[1]!, result: JSON.stringify(receipt) }] }, current)?.status, "unverified");
  }
  const failedCall = { ...evidence.toolCalls[1]!, toolCallId: "contradiction", result: JSON.stringify(failed) };
  for (const calls of [[...evidence.toolCalls, failedCall], [failedCall, ...evidence.toolCalls]]) {
    assert.equal(evaluateArtifactRequirement(contract, "format_matches_request", { ...evidence, toolCalls: calls }, current)?.reason, "contradictory_evidence");
  }
  await assertCurrentArtifactBytes(contract, evidence, executor); await writeFile(join(root, "summary.csv"), "changed");
  await assert.rejects(assertCurrentArtifactBytes(contract, evidence, executor), /changed after assessment/);
}));

test("file evidence cannot approve wrong requested values or waive a frozen content requirement", () => workspace(async (root, executor) => {
  await writeFile(join(root, "summary.csv"), "收入,成本,利润\n800,520,999\n");
  const receipt = await new ArtifactAcceptanceService().verify(executor, { artifactPath: "summary.csv" });
  assert.equal(receipt.checks.some(check => check.id === "format_matches_request"), false);
  assert.match(receipt.contentInspection!.text, /800,520,999/);
  const current = state(), plan = admitted(current), step = plan.steps[0]!;
  const input = activeTestAssessmentInput({ runId: current.runId, planId: plan.id, canonicalState: current, step, skills: [], attempt: 1,
    resultContents: [{ path: "summary.csv", sha256: receipt.artifact.sha256, content: await readFile(join(root, "summary.csv"), "utf8"), truncated: false }],
    evidence: { candidateOutput: "Revenue 800, cost 520, profit 280; files ready", modelSteps: 1,
      toolCalls: [{ toolCallId: "verify-wrong-content", toolName: "verify_artifact_acceptance", isError: false, admittedEvidenceKinds: receipt.evidenceKinds.satisfied,
        result: JSON.stringify({ ...receipt, evaluationContractDigest: step.executionBinding.evaluationContract!.digest }) }] } });
  const findings = await new ModelResultReviewer({ limits: TEST_MODEL_LIMITS, complete: async request => {
    assert.match(request.runtimeContext!.content, /800,520,999/);
    assert.doesNotMatch(request.runtimeContext!.content, /evidenceTimeline/);
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "review", name: "submit_review", arguments: {
      findings: [{ location: "summary.csv", observation: "Profit 999 violates requested 280", evidence: "row 2", suggestion: "Recalculate" }],
    } }] };
  } }).review(input, { goal: "goal", candidate: "csv", basis: "receipt", attempt: 1 });
  assert.match(findings![0].observation, /999/);
  const submitted = await new AutoApprovedStepAssessor().assess(input);
  const assessment = { ...submitted, criteria: submitted.criteria.map(row => row.criterionId === "content"
    ? { ...row, satisfied: false, rationale: "Independent application calculation found wrong profit." } : row) };
  const attemptedWaiver = enforceAdmittedAssessment(input, { ...assessment, criteria: assessment.criteria.map(criterion =>
    criterion.criterionId === "content" ? { ...criterion, contractIssue: "Attempted deletion after admission", blocking: false } : criterion) });
  assert.equal(attemptedWaiver.criteria.find(row => row.criterionId === "content")!.blocking, true);
  assert.equal(attemptedWaiver.approved, false);
}));

test("full Run persists the same contract through execution, assessment and final mixed-file delivery", async () => {
  await workspace(async (root) => {
    const database = new AppDatabase(":memory:"); let wrote = false;
    try {
      const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, workspaceRoot: root, skills: new SkillService(database), maxSteps: 8,
        compiledPlan: () => ({ plan: async () => ({ goal, selectedSkillIds: [], steps: [{ id: "produce", objective: goal, dependencies: [], skillIds: [], targetIds: ["csv", "html"], requiredCapabilities: ["workspace_artifact_write", "artifact_acceptance"], successCriteria: [{ id: "content", description: goal, source: "task", verification: "model_judged" }] }] }) }),
        assessorFactory: () => approvingTestAssessor(), modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
          if (request.runId.startsWith("conversation-turn:")) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "resolve", name: "resolve_conversation_turn", arguments: { mode: "execute", relation: "new_goal", inputs: [], effectiveGoal: goal, evidenceStrategy: "none", userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [], taskIntent: { fileRequests: deliverables.map(({targetId, purpose, kind, format}) => ({targetId, purpose, requestQuote: goal, kind, format})) } } }] };
          if (!wrote) { wrote = true; return { content: "", finishReason: "tool_calls", toolCalls: [
            { id: "write-csv", name: "computer_write_file", arguments: { path: "summary.csv", content: "收入,成本,利润\n800,520,280\n", deliveryTargetId: "csv" } },
            { id: "write-html", name: "computer_write_file", arguments: { path: "report.html", content: "<!doctype html><html><body><table><tr><td>800</td><td>520</td><td>280</td></tr></table></body></html>", deliveryTargetId: "html" } },
          ] }; }
          return { content: "summary.csv and report.html ready. Revenue 800, cost 520, profit 280.", finishReason: "stop", toolCalls: [] };
        } }),
      });
      const run = await runs.executeConversation("owner", goal, { allowDangerousTools: true });
      const events = await runs.events("owner", run.id);
      assert.equal(run.status, "completed", JSON.stringify(events.filter(event => /failed|rejected/.test(event.type))));
      const repository = new PlanRepository(database); const plan = await repository.getByRun(run.id);
      assert.ok(plan); const contract = plan.steps[0]!.executionBinding.evaluationContract; assert.ok(contract);
      const assessments = await repository.assessments(plan.id); assert.equal(assessments.at(-1)!.evaluationContractDigest, contract.digest);
      assert.ok(assessments.at(-1)!.criteria.every(criterion => criterion.satisfied), JSON.stringify(assessments.at(-1)!.criteria));
      assert.equal((await readFile(join(root, "conversations", run.conversationId!, "summary.csv"), "utf8")).includes("800,520,280"), true);
      const actualTools = createComputerTools(new ComputerExecutor(root));
      const capabilities = planningCapabilitiesFromTools(actualTools); assert.deepEqual(capabilities.find(capability => capability.id === "artifact_acceptance")!.artifactVerification, builtinArtifactVerificationCapabilities());
    } finally { await database.close(); }
  });
});
