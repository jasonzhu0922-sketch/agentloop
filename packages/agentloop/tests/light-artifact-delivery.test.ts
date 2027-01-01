import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testPlanner } from "./fixtures/in-memory-decisions.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { ArtifactAcceptanceService } from "../src/acceptance/artifact-acceptance.ts";
import { builtinArtifactVerificationCapabilities } from "../src/acceptance/verification-capabilities.ts";
import { ComputerExecutor } from "../src/computer/computer-executor.ts";
import { compileGoalEvaluationContract, inheritTargetRequirements } from "../src/planning/evaluation-contract.ts";
import { enforceAdmittedAssessment, AutoApprovedStepAssessor } from "../src/planning/assessor.ts";
import { GraphDecisionRuntime } from "../src/planning/planner.ts";
import { PlanRepository } from "../src/planning/plan-repository.ts";
import type { SuccessCriterion, StepAssessmentInput } from "../src/planning/contracts.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { CanonicalRunStateRepository } from "../src/runtime/canonical-run-state-repository.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { deriveRuntimeStepEvidenceState, runtimeStepToolProgressPolicy } from "../src/runtime/tool-progress-policy.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { createComputerTools } from "../src/tools/computer-tools.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";
import { approvingTestAssessor, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

const html = '<!doctype html><html><head><title>Report</title></head><body>Revenue 800</body></html>';
const boundaryCapability = { id: "fixture.boundary", version: "1", profiles: ["html"],
  checks: ["html_document_boundary", "self_contained_resources"], readiness: "ready" as const };
const boundaryCapabilities = () => [...builtinArtifactVerificationCapabilities(), boundaryCapability];
const boundaryProvider = { id: "fixture-boundary", capabilities: [boundaryCapability], supports: () => true,
  verify: async (request: { requestedChecks: readonly string[] }) => ({ providerId: "fixture-boundary", checks:
    request.requestedChecks.filter(id => boundaryCapability.checks.includes(id)).map(id => ({ id,
      status: id === "self_contained_resources" ? "failed" as const : "passed" as const,
      evidence: { mode: "controlled_protocol_fixture" } })) }) };
const stateFor = (goal: string) => createCanonicalRunState({ runId: "light-delivery", userInput: goal,
  understanding: understandTask({ objective: goal }) });
const target = (id: string) => ({ id, deliveryTargetId: id, purpose: id, kind: "html", format: "html", terminalRequired: true as const });

async function workspace(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "light-artifact-delivery-"));
  try { await run(root); } finally { await rm(root, { recursive: true, force: true }); }
}

test("same-format target checks follow current Runtime bindings, including explicit shared files", () => workspace(async root => {
  const page = '<!doctype html><html><head><link rel="stylesheet" href="https://example.test/theme.css"></head><body>Online page</body></html>';
  await writeFile(join(root, "online.html"), page);
  const state = stateFor("Generate an offline report and an online page.");
  const contract = compileGoalEvaluationContract({ state, targets: [target("offline"), target("online")],
    criteria: [
      { id: "offline-resources", targetId: "offline", description: "Offline resources", source: "task", checks: ["self_contained_resources"], blocking: true },
      { id: "online-file", targetId: "online", description: "Online file", source: "task", checks: ["artifact_path"], blocking: true },
    ], capabilities: boundaryCapabilities() });
  const grant = createCapabilityGrant({ actorUserId: "owner", runId: state.runId, depth: 0,
    allowedToolNames: ["verify_artifact_acceptance"], allowedSkillIds: [], evaluationContract: contract });
  const executor = new ComputerExecutor(root);
  const inspection = await executor.inspectFile("online.html");
  const call = new ToolRegistry(createComputerTools(executor, undefined, new ArtifactAcceptanceService({ providers: [boundaryProvider] }))).materialize(grant).prepare({ id: "online-check", name: "verify_artifact_acceptance",
    arguments: { artifactPath: "./online.html", artifactKind: "html" } });
  const binding = (id: string) => ({ targetId: id, deliveryTargetId: id, path: "online.html", versionId: "v1", sha256: inspection.sha256 });
  const online = await call.execute({ grant, artifactBindings: [binding("online")] }) as any;
  assert.deepEqual(online.requestedChecks, ["artifact_path"]);
  assert.equal(online.verdict, "accepted");
  assert.equal(online.checks.some((check: any) => check.id === "self_contained_resources"), false);
  const shared = await call.execute({ grant, artifactBindings: [binding("online"), binding("offline")] }) as any;
  assert.ok(shared.requestedChecks.includes("self_contained_resources"));
  assert.equal(shared.verdict, "rejected");
  const stale = await call.execute({ grant, artifactBindings: [{ ...binding("offline"), sha256: "0".repeat(64) }] }) as any;
  assert.deepEqual(stale.requestedChecks, []);
  const unbound = await call.execute({ grant }) as any;
  assert.deepEqual(unbound.requestedChecks, []);
  assert.equal(unbound.checks.some((check: any) => check.id === "self_contained_resources"), false);
}));

for (const goal of ["生成一份有中文标题的 HTML。", "生成 HTML，必须验收通过再交付，检查中文标题。", "生成 HTML，浏览器检查通过再给我。", "Verify in a browser before delivering the HTML."]) test(`Planner preserves semantics and explicit pre-delivery checks: ${goal}`, async () => {
  const explicit = goal !== "生成一份有中文标题的 HTML。";
  const state = createCanonicalRunState({ runId: "planner-light", userInput: goal,
    understanding: understandTask({ objective: goal, resolvedTaskIntent: { schema: "agentloop.conversationTaskIntent/v1", operation: "analysis", requiresExecution: true,
      deliverables: [{ targetId: "report", purpose: goal, kind: "html", format: "html", surface: "workspace_artifact", action: "create", expectedArtifactCount: 1 }] } }) });
  const tools = createComputerTools(new ComputerExecutor(tmpdir()), undefined, new ArtifactAcceptanceService({ providers: [boundaryProvider] }));
  const result = await new GraphDecisionRuntime(testPlanner, { limits: TEST_MODEL_LIMITS, complete: async request => {
    assert.match(request.systemPrompt, /Test planner for work_graph/);
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "plan", name: "submit_outcome_plan", arguments: {
      schema: "agentloop.planDraft/v2",
      leaves: [{ key: "produce", objective: goal, role: "produce", targetIds: ["report"],
        execution: { kind: "capabilities", capabilityIds: ["workspace_artifact_write", "artifact_acceptance"] },
        resultRequirements: [{ id: "title", description: "中文标题符合请求", targetIds: ["report"], checks: ["html_document_boundary"], checksRequired: explicit, blocking: true,
          basis: { kind: "user_requirement", targetIds: ["report"], rationale: "用户要求中文标题" } }] }] } }] };
  } }).plan({ runId: state.runId, canonicalState: state, availableSkills: [], availableTools: tools, availableToolNames: tools.map(tool => tool.name) });
  const property = result.steps[0]!.successCriteria.find(c => c.id.includes("result_requirement:"))!;
  assert.equal(property.verification, "model_judged");
  assert.equal(property.checksRequired, explicit ? true : undefined);
  assert.deepEqual(property.checks, ["html_document_boundary"]);
});

test("a valid subcheck does not approve a semantic property that the candidate has not delivered", async () => {
  const state = stateFor("Create an HTML with title Requested.");
  const criterion: SuccessCriterion = { id: "title", description: "Title Requested", targetId: "report", source: "task", blocking: true,
    verification: "model_judged", checks: ["html_document_boundary"] };
  const contract = compileGoalEvaluationContract({ state, targets: [target("report")], criteria: [criterion], capabilities: boundaryCapabilities() });
  const input: StepAssessmentInput = { runId: state.runId, planId: "plan", canonicalState: { ...state, plan: { id: "plan", version: 1 }, steps: { produce: { stepId: "produce", status: "running", targetIds: [], evidenceRefs: [], updatedAt: 1, evaluationContractDigest: contract.digest } } }, attempt: 1, skills: [],
    step: { id: "produce", kind: "leaf", position: 0, status: "running", objective: state.intent.userInput, dependencies: [], skillIds: [], requiredCapabilities: [], requiredFacts: [], refinementState: "not_refinable", successCriteria: [criterion],
      executionBinding: { schema: "agentloop.stepExecutionBinding/v1", evaluationContract: contract, artifactTargets: [target("report")], requiredCapabilities: [], resolvedToolNames: [], evidenceProducers: [], sourceKinds: [], sideEffect: "none", evidenceKinds: [], targetIds: [] } },
    evidence: { candidateOutput: "The title is Wrong.", modelSteps: 1, toolCalls: [] } };
  const assessment = await new AutoApprovedStepAssessor().assess(input);
  assert.equal(assessment.approved, false);
});

test("delivery selection preserves observed file provenance and cannot create or restore a physical version", () => {
  const policy = runtimeStepToolProgressPolicy(["artifact_path", "artifact_non_empty"], {
    expectedArtifactKind: "html", artifactDeliveryRequired: true, artifactTargets: [target("report")],
  });
  const file = { path: "report.html", bytes: html.length, sha256: "original" };
  const observed = { toolCallId: "write", toolName: "computer_write_file", isError: false, result: JSON.stringify(file) };
  const selection = { toolCallId: "bind", toolName: "bind_delivery_target", isError: false,
    result: JSON.stringify({ schema: "agentloop.deliverySelection/v1", outputBindings: [{ targetId: "report", path: file.path }], outputArtifacts: [file] }) };
  const derive = (evidence: typeof observed[]) => deriveRuntimeStepEvidenceState({ policy, evidence });
  const before = derive([observed]);
  const after = derive([observed, selection]);
  assert.deepEqual(after.knownArtifacts, before.knownArtifacts);
  assert.deepEqual(after.missingToolEvidenceKinds, []);
  assert.deepEqual(derive([selection]).knownArtifacts, [], "A selection cannot fabricate a physical file");
  const changed = { ...observed, toolCallId: "change", result: JSON.stringify({ ...file, sha256: "changed" }) };
  assert.equal(derive([observed, changed, selection]).knownArtifacts[0]?.sha256, "changed");
  const deleted = { ...observed, toolCallId: "delete", result: JSON.stringify({ path: file.path, presence: "deleted" }) };
  assert.deepEqual(derive([observed, deleted, selection]).knownArtifacts, [], "A stale selection cannot resurrect a deleted file");
});

test("RunService commits delivery after production, registration and a reused check, with semantic assessment", () => workspace(async root => {
  const database = new AppDatabase(join(root, "repeated-check.db"));
  let executionTurns = 0;
  let verificationCalls = 0;
  const goal = "Create report.html and deliver it after checking its format.";
  try {
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, workspaceRoot: root,
      skills: new SkillService(database), maxSteps: 8,
      compiledPlan: () => ({ plan: async () => ({ goal, selectedSkillIds: [], steps: [{ id: "produce", objective: goal,
        dependencies: [], role: "produce", skillIds: [], targetIds: ["report"], requiredCapabilities: ["workspace_artifact_write", "artifact_acceptance"],
        successCriteria: [{ id: "content", targetId: "report", description: "Create report.html.", source: "task", verification: "model_judged" }] }] }) }),
      assessorFactory: () => approvingTestAssessor(),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (request.runId.startsWith("conversation-turn:")) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "resolve", name: "resolve_conversation_turn", arguments: {
          mode: "execute", relation: "new_goal", inputs: [], effectiveGoal: goal, evidenceStrategy: "none",
          userConstraints: [], memoryAction: "none", memoryIntents: [],
          requiredCapabilityReferences: [], taskIntent: { fileRequests: [{ targetId: "report", purpose: goal, requestQuote: goal, kind: "html", format: "html" }] },
        } }] };
        executionTurns += 1;
        if (executionTurns === 1) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "write-report", name: "computer_write_file", arguments: {
          path: "report.html", mode: "create", deliveryTargetId: "report", content: html,
        } }] };
        if (executionTurns === 2 || executionTurns === 3) {
          verificationCalls += 1;
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `check-report-${executionTurns}`, name: "verify_artifact_acceptance", arguments: {
            artifactPath: "report.html", profileId: "html",
          } }] };
        }
        return { content: "report.html was created and its current format checks passed.", finishReason: "stop", toolCalls: [] };
      } }),
    });
    const run = await runs.executeConversation("owner", goal, { allowDangerousTools: true });
    const events = await runs.events("owner", run.id);
    assert.equal(run.status, "completed", JSON.stringify(events.filter(event => /failed|rejected/.test(event.type))));
    assert.equal(verificationCalls, 2, "The model requested the verifier twice, but only the first request executed");
    assert.equal(events.filter(event => event.type === "tool.completed" && event.data.toolName === "bind_delivery_target").length, 0);
    const acceptanceResults = events.filter(event => event.type === "tool.completed" && event.data.toolName === "verify_artifact_acceptance")
      .map(event => JSON.parse(String(event.data.result)));
    assert.equal(acceptanceResults.filter(result => result.schema === "agentloop.artifactAcceptance/v1").length, 1);
    assert.equal(acceptanceResults.filter(result => result.schema === "agentloop.artifactAcceptanceReuse/v1").length, 1);
    assert.equal(events.filter(event => event.type === "runtime.artifact_acceptance.reused").length, 1);
    assert.equal(events.some(event => event.type === "loop.convergence_requested" && event.data.reason === "accepted_artifact_check_reused"), false);
    assert.equal(events.filter(event => event.type === "candidate.approved").length, 1);
    assert.equal(events.filter(event => event.type === "terminal.delivery_committed").length, 1);
  } finally { database.close(); }
}));

test("explicit pre-delivery checks survive recovery and cannot be waived by model approval", () => workspace(async root => {
  await writeFile(join(root, "report.html"), html);
  const state = stateFor("Verify in a browser before delivering report.html.");
  const criterion: SuccessCriterion = { id: "browser", description: "Verify before delivery", targetId: "report", source: "task",
    verification: "model_judged", checks: ["rendered_open"], checksRequired: true, blocking: true };
  assert.throws(() => compileGoalEvaluationContract({ state, targets: [target("report")], criteria: [criterion], capabilities: builtinArtifactVerificationCapabilities() }), /capability unavailable/);
  const capability = { id: "browser", version: "1", profiles: ["html"], checks: ["rendered_open"], readiness: "ready" as const };
  const contract = compileGoalEvaluationContract({ state, targets: [target("report")], criteria: [criterion], capabilities: [...builtinArtifactVerificationCapabilities(), capability] });
  const saved = { ...state, targets: { report: { ...state.targets.report, requirements: [criterion] } } } as typeof state;
  const revised = inheritTargetRequirements([{ ...criterion, checksRequired: false }], ["report"], saved);
  assert.ok(revised.some(c => c.checksRequired === true));
  const bytes = Buffer.from(html); const artifact = { path: "report.html", versionId: "v1", sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length, observedByToolCallId: "write" };
  const current = { ...state, targets: { report: { targetId: "report", artifactBinding: { ...artifact, targetId: "report", stepId: "produce", declarationId: "selection", boundAt: 1 } } } } as typeof state;
  const input = { runId: state.runId, planId: "plan", canonicalState: current, attempt: 1, skills: [],
    step: { id: "produce", executionBinding: { schema: "agentloop.stepExecutionBinding/v1", evaluationContract: contract, artifactTargets: [target("report")], targetIds: ["report"] }, successCriteria: [criterion] },
    evidence: { candidateOutput: "File generated; browser unavailable.", modelSteps: 1, toolCalls: [],
      deliveryCandidate: { schema: "agentloop.runtimeDeliveryCandidate/v1", output: "File generated", caveats: [], sourceToolCallIds: [], evidenceKinds: { satisfied: [], caveated: [], failed: [] }, deliveryClaims: [{ targetId: "report", artifact, evidenceRefs: [] }] } },
  } as unknown as StepAssessmentInput;
  const raw = await approvingTestAssessor().assess(input);
  const assessment = enforceAdmittedAssessment(input, raw);
  assert.equal(assessment.approved, false);
  assert.equal(assessment.criteria[0]!.satisfied, false);
  assert.equal(assessment.criteria[0]!.blocking, true);
}));

test("a passing boundary check leaves requested title semantics to request matching", () => workspace(async root => {
  await writeFile(join(root, "report.html"), html);
  const state = stateFor("Generate title Requested.");
  const criterion: SuccessCriterion = { id: "title", description: "Title Requested", source: "task", targetId: "report", blocking: true,
    checks: ["html_document_boundary"], verification: "model_judged" };
  const contract = compileGoalEvaluationContract({ state, targets: [target("report")], criteria: [criterion], capabilities: boundaryCapabilities() });
  const receipt = await new ArtifactAcceptanceService({ providers: [boundaryProvider] }).verify(new ComputerExecutor(root), { artifactPath: "report.html", checks: criterion.checks });
  assert.equal(receipt.checks.find(c => c.id === "html_document_boundary")!.status, "passed");
  const artifact = { path: "report.html", versionId: "v1", sha256: receipt.artifact.sha256, bytes: receipt.artifact.bytes, observedByToolCallId: "write" };
  const current = { ...state, targets: { report: { targetId: "report", artifactBinding: { ...artifact, targetId: "report", stepId: "produce", declarationId: "selection", boundAt: 1 } } } } as typeof state;
  const input = { runId: state.runId, planId: "plan", canonicalState: current, attempt: 1, skills: [],
    step: { id: "produce", executionBinding: { evaluationContract: contract, artifactTargets: [target("report")], targetIds: ["report"] }, successCriteria: [criterion] },
    evidence: { candidateOutput: "Title Report", modelSteps: 1, toolCalls: [{ toolCallId: "verify", toolName: "verify_artifact_acceptance", isError: false, admittedEvidenceKinds: receipt.evidenceKinds.satisfied,
      result: JSON.stringify({ ...receipt, evaluationContractDigest: contract.digest }) }],
      deliveryCandidate: { schema: "agentloop.runtimeDeliveryCandidate/v1", output: "Title Report", caveats: [], sourceToolCallIds: [], evidenceKinds: { satisfied: [], caveated: [], failed: [] }, deliveryClaims: [{ targetId: "report", artifact, evidenceRefs: ["verify"] }] } },
  } as unknown as StepAssessmentInput;
  const raw = await approvingTestAssessor().assess(input);
  const assessment = enforceAdmittedAssessment(input, { ...raw, criteria: raw.criteria.map(c => ({ ...c, satisfied: false, rationale: "The title differs from Requested." })) });
  assert.equal(assessment.approved, false);
  assert.equal(assessment.criteria[0]!.satisfied, false);
  assert.match(assessment.criteria[0]!.rationale, /title differs/);
  for (const invalid of [
    { ...input, canonicalState: state },
    { ...input, evidence: { ...input.evidence, deliveryCandidate: { ...input.evidence.deliveryCandidate!, deliveryClaims: [{ targetId: "report", artifact: { ...artifact, versionId: "old" }, evidenceRefs: [] }] } } },
  ]) {
    const claimed = enforceAdmittedAssessment(invalid, raw);
    assert.equal(claimed.approved, false, "Semantic approval cannot waive missing or stale canonical identity");
    assert.equal(claimed.criteria[0]!.satisfied, false);
  }
}));

test("an observed format defect still blocks a default advisory format check", () => workspace(async root => {
  await writeFile(join(root, "report.csv"), "a,b\n1,2,3\n");
  const state = stateFor("Generate report.csv.");
  const artifactTarget = { ...target("report"), kind: "spreadsheet", format: "csv" };
  const criterion: SuccessCriterion = { id: "format_matches_request", description: "CSV format", source: "task", targetId: "report", blocking: false };
  const contract = compileGoalEvaluationContract({ state, targets: [artifactTarget], criteria: [criterion], capabilities: [...builtinArtifactVerificationCapabilities(), { id: "fixture.csv", version: "1", profiles: ["csv"], checks: ["format_matches_request"], readiness: "ready" }] });
  const formatCapability = { id: "fixture.csv", version: "1", profiles: ["csv"], checks: ["format_matches_request"], readiness: "ready" as const };
  const provider = { id: "fixture-csv", capabilities: [formatCapability], supports: () => true,
    verify: async () => ({ providerId: "fixture-csv", checks: [{ id: "format_matches_request", status: "failed" as const, evidence: { mode: "controlled_protocol_fixture" } }] }) };
  const receipt = await new ArtifactAcceptanceService({ providers: [provider] }).verify(new ComputerExecutor(root), { artifactPath: "report.csv" });
  assert.equal(receipt.verdict, "rejected");
  const artifact = { path: "report.csv", versionId: "v1", sha256: receipt.artifact.sha256, bytes: receipt.artifact.bytes, observedByToolCallId: "write" };
  const current = { ...state, targets: { report: { targetId: "report", artifactBinding: { ...artifact, targetId: "report", stepId: "produce", declarationId: "selection", boundAt: 1 } } } } as typeof state;
  const input = { runId: state.runId, planId: "plan", canonicalState: current, attempt: 1, skills: [],
    step: { id: "produce", executionBinding: { evaluationContract: contract, artifactTargets: [artifactTarget], targetIds: ["report"] }, successCriteria: [criterion] },
    evidence: { candidateOutput: "report.csv generated", modelSteps: 1, toolCalls: [{ toolCallId: "verify", toolName: "verify_artifact_acceptance", isError: false, admittedEvidenceKinds: receipt.evidenceKinds.satisfied,
      result: JSON.stringify({ ...receipt, evaluationContractDigest: contract.digest }) }],
      deliveryCandidate: { schema: "agentloop.runtimeDeliveryCandidate/v1", output: "report.csv", caveats: [], sourceToolCallIds: [], evidenceKinds: { satisfied: [], caveated: [], failed: [] }, deliveryClaims: [{ targetId: "report", artifact, evidenceRefs: ["verify"] }] } },
  } as unknown as StepAssessmentInput;
  const assessment = enforceAdmittedAssessment(input, await approvingTestAssessor().assess(input));
  assert.equal(assessment.approved, false);
  assert.equal(assessment.criteria[0]!.blocking, true);
  assert.equal(assessment.criteria[0]!.status, "conflict");
}));

for (const rejectUnreadInput of [false, true]) test(`feedback reuses the published Result and preserves contract identity (rejectUnreadInput=${rejectUnreadInput})`, () => workspace(async root => {
  const database = new AppDatabase(join(root, "feedback.db"));
  let followup = false; let writes = 0; let reads = 0;
  const initial = "根据已提供的数值生成 HTML：销售和研发收入均为 300。";
  const feedback = "把上一份报告的收入最高结论改为销售与研发并列，保留数据和其他内容。";
  let resultId = "";
  let skippedInput = false;
  const content = (text: string) => `<!doctype html><html><head><title>收入报告</title></head><body><table><tr><td>销售</td><td>300</td></tr><tr><td>研发</td><td>300</td></tr></table><p>${text}</p></body></html>`;
  try {
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, workspaceRoot: root, skills: new SkillService(database), maxSteps: 6,
      assessorFactory: () => approvingTestAssessor(),

      compiledPlan: () => ({ plan: async task => {
        if (followup) resultId = task.canonicalState.intent.turnResolution!.inputs.flatMap(i => i.kind === "result" ? [i.result] : [])?.[0]!.resultId;
        return { goal: task.canonicalState.intent.userInput, selectedSkillIds: [], steps: [{ id: "produce", objective: task.canonicalState.intent.userInput,
          ...(followup && rejectUnreadInput ? { inputResultRefs: [task.canonicalState.intent.turnResolution!.inputs.flatMap(i => i.kind === "result" ? [i.result] : [])?.[0]!] } : {}),
          dependencies: [], role: "produce", skillIds: [], targetIds: ["report"], requiredCapabilities: ["workspace_artifact_write", "artifact_acceptance"],
          successCriteria: [{ id: "content", description: task.canonicalState.intent.userInput, source: "task", verification: "model_judged" }] }] };
      } }),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (request.runId.startsWith("conversation-turn:")) {
          const context = JSON.parse(request.runtimeContext!.content.split("\n")[1]!);
          const candidate = followup ? context.inputCandidates.filter((item: any) => item.kind === "run_reply" || item.kind === "step_result")[0] : undefined;
          if (followup) assert.ok(candidate);
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "resolve", name: "resolve_conversation_turn", arguments: {
            mode: "execute", relation: followup ? "refine_prior" : "new_goal", inputs: candidate ? [{ id: candidate.id }] : [],
            effectiveGoal: followup ? feedback : initial,
            evidenceStrategy: "none", userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
            taskIntent: { fileRequests: [{ targetId: "report", purpose: followup ? feedback : initial, requestQuote: followup ? feedback : initial, kind: "html", format: "html" }] },
          } }] };
        }
        if (followup && !request.messages.some(m => m.role === "tool" && m.name === "read_result")) {
          if (rejectUnreadInput && !request.messages.some(m => m.role === "tool" && m.name === "computer_write_file")) {
            writes++; return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "write-v2", name: "computer_write_file", arguments: {
              path: "report.html", mode: "overwrite", deliveryTargetId: "report", content: content("销售与研发收入并列最高，均为 300。"),
            } }] };
          }
          if (rejectUnreadInput && !skippedInput) { skippedInput = true; return { content: "report.html 已更新。", finishReason: "stop", toolCalls: [] }; }
          reads++; return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "read-prior", name: "read_result", arguments: { resultId } }] };
        }
        if (followup) assert.match(JSON.stringify(request.messages), /销售.*300/);
        if (!request.messages.some(m => m.role === "tool" && m.name === "computer_write_file")) {
          writes++; return { content: "", finishReason: "tool_calls", toolCalls: [{ id: followup ? "write-v2" : "write-v1", name: "computer_write_file", arguments: {
            path: "report.html", mode: followup ? "overwrite" : "create", deliveryTargetId: "report",
            content: content(followup ? "销售与研发收入并列最高，均为 300。" : "销售收入最高，为 300。"),
          } }] };
        }
        return { content: followup ? "report.html 已更新：销售与研发并列最高，均为 300。" : "report.html：销售 300，研发 300，初版报告已生成。", finishReason: "stop", toolCalls: [] };
      } }),
    });
    const first = await runs.executeConversation("owner", initial, { allowDangerousTools: true });
    assert.equal(first.status, "completed");
    const firstPlan = await new PlanRepository(database).getByRun(first.id);
    followup = true;
    const second = await runs.executeConversation("owner", feedback, { allowDangerousTools: true, conversationId: first.conversationId }).catch(async error => {
      const events = await runs.events("owner", error.details.runId);
      throw new Error(JSON.stringify(events.filter(e => /failed|rejected|assessed|plan.admitted/.test(e.type))), { cause: error });
    });
    assert.equal(second.status, "completed", JSON.stringify((await runs.events("owner", second.id)).filter(e => /failed|rejected|unread|repair|assessed/.test(e.type))));
    assert.equal(writes, 2); assert.equal(reads, rejectUnreadInput ? 0 : 1);
    const text = await readFile(join(root, "conversations", first.conversationId!, "report.html"), "utf8");
    assert.match(text, /销售与研发收入并列最高/); assert.match(text, /<td>研发<\/td><td>300/);
    assert.deepEqual(await new PlanRepository(database).getByRun(first.id), firstPlan);
    const events = await runs.events("owner", second.id);
    if (rejectUnreadInput) {
      assert.equal(events.filter(e => e.type === "candidate.dependency_results_unread").length, 0);
      const repository = new PlanRepository(database); const plan = (await repository.getByRun(second.id))!;
      const approved = (await repository.assessments(plan.id)).find(assessment => assessment.approved)!;
      assert.equal(approved.boundResultAssessment?.evidence.origin, "assessment_evidence");
      assert.equal(approved.evaluationContractDigest, plan.steps[0]!.executionBinding.evaluationContract!.digest);
    }
    assert.equal(events.some(e => e.type === "human_loop.requested"), false);
    assert.equal(events.filter(e => e.type === "tool.completed" && e.data.toolName === "read_result").length, rejectUnreadInput ? 0 : 1);
    assert.equal(events.some(e => e.type === "tool.completed" && ["websearch", "extract_source_tables"].includes(String(e.data.toolName))), false);
  } finally { await database.close(); }
}));

test("isolated invalid input spends the same repair budget without execution or assessment", () => workspace(async root => {
  const database = new AppDatabase(join(root, "repair.db"));
  let calls = 0, recoveries = 0;
  const goal = "Generate report.html for review.";
  try {
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, assessmentMode: "advisory", workspaceRoot: root, skills: new SkillService(database),
      compiledPlan: () => ({ plan: async () => ({ goal, selectedSkillIds: [], steps: [{ id: "produce", objective: goal,
        dependencies: [], role: "produce", skillIds: [], targetIds: ["report"], requiredCapabilities: ["workspace_artifact_write", "artifact_acceptance"],
        successCriteria: [{ id: "content", description: goal, source: "task", verification: "model_judged" }] }] }) }),
      assessorFactory: () => approvingTestAssessor(),

      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (request.runId.startsWith("conversation-turn:")) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "resolve", name: "resolve_conversation_turn", arguments: {
          mode: "execute", relation: "new_goal", inputs: [], effectiveGoal: goal, evidenceStrategy: "none", userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
          taskIntent: { fileRequests: [{ targetId: "report", purpose: goal, requestQuote: goal, kind: "html", format: "html" }] },
        } }] };
        if (request.tools.length === 0 && request.runtimeContext?.content.includes("<runtime_failure_report>")) return { content: "File creation did not execute because its arguments were invalid.", finishReason: "stop", toolCalls: [] };
        calls++;
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `invalid-${calls}`, name: "computer_write_file", arguments: { path: "report.html" } }] };
      } }),
    });
    const run = await runs.executeConversation("owner", goal, { allowDangerousTools: true });
    assert.equal(run.status, "failed"); assert.equal(recoveries, 0);
    const repository = new PlanRepository(database); const plan = (await repository.getByRun(run.id))!;
    assert.equal((await repository.assessments(plan.id)).length, 0, "Argument validation failure is an execution diagnostic, not a semantic assessment");
    const state = await new CanonicalRunStateRepository(database).get(run.id);
    assert.equal(state.steps[plan.steps[0]!.id]!.evaluationContractDigest, plan.steps[0]!.executionBinding.evaluationContract!.digest);
    assert.ok(state.gaps.some(gap => gap.origin === "execution_diagnostic"));
    const events = await runs.events("owner", run.id);
    assert.equal(events.filter(e => e.type === "tool.rejected").length, 7);
    assert.equal(events.filter(e => e.type === "tool.completed").length, 0);
    assert.equal(calls, 7);
    assert.equal(events.filter(e => e.type === "execution.failure_observed").length, 2);
    assert.equal(events.filter(e => e.type === "execution.failure_circuit_opened").length, 5);
    assert.equal(events.some(e => e.type === "terminal.delivery_committed"), false);
  } finally { await database.close(); }
}));

for (const scenario of [{ format: "html", failed: false }, { format: "csv", failed: false }, { format: "txt", failed: false }, { format: "html", failed: true }]) test(`first artifact publishes with honest optional observations and persists (${scenario.format}, failed=${scenario.failed})`, () => workspace(async root => {
  const { format, failed } = scenario;
  const dbPath = join(root, "state.db");
  let database = new AppDatabase(dbPath);
  const goal = `Generate report.${format} for my review.`;
  const path = `report.${format}`;
  let wrote = false;
  let writes = 0;
  let recovery = 0;
  let runId = "";
  let snapshot: unknown;
  const providers = [{ id: "browser-down", capabilities: [{ id: "browser-down", version: "1", profiles: ["html"], checks: ["rendered_open"], readiness: failed ? "ready" as const : "unavailable" as const }],
    supports: () => true, verify: async () => {
      if (!failed) throw new Error("Renderer temporarily unavailable");
      return { providerId: "browser-down", checks: [{ id: "rendered_open", status: "failed" as const, message: "Optional rendering observation failed" }] };
    } }];
  try {
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, assessmentMode: "advisory", workspaceRoot: root, skills: new SkillService(database), acceptanceProviders: providers, maxSteps: 5,
      compiledPlan: () => ({ plan: async () => ({ goal, selectedSkillIds: [], steps: [{ id: "produce", objective: goal, dependencies: [], role: "produce", skillIds: [], targetIds: ["report"],
        requiredCapabilities: ["workspace_artifact_write", "artifact_acceptance"], successCriteria: [
          { id: "content", description: goal, source: "task", verification: "model_judged", ...(failed ? { targetId: "report", checks: ["rendered_open"] } : {}) },
          { id: "browser-observation", targetId: "report", description: "Optional browser observation", source: "planner", checks: ["rendered_open"], blocking: false },
          { id: "extra-proof", targetId: "report", description: "Independent quality certificate", source: "planner", verification: "model_judged", blocking: true },
        ] }] }) }),

      assessorFactory: () => ({ assess: async input => {
        const assessment = await approvingTestAssessor().assess(input);
        return { ...assessment, criteria: assessment.criteria.map(c => c.criterionId === "extra-proof"
          ? { ...c, satisfied: false, contractIssue: "The user did not request an independent quality certificate." } : c) };
      } }),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (request.runId.startsWith("conversation-turn:")) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "resolve", name: "resolve_conversation_turn", arguments: {
          mode: "execute", relation: "new_goal", inputs: [], effectiveGoal: goal, evidenceStrategy: "none", userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
          taskIntent: { fileRequests: [{ targetId: "report", purpose: goal, requestQuote: goal, format: null, kind: format === "html" ? "html" : format === "csv" ? "spreadsheet" : "document" }] },
        } }] };
        if (!wrote) { wrote = true; writes++; return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "write", name: "computer_write_file", arguments: { path, content: format === "html" ? html : "收入,成本\n800,520\n", deliveryTargetId: "report" } }] }; }
        return { content: `Here is ${path}. ${failed ? "The optional browser rendering check failed." : "Browser rendering has not been checked."}`, finishReason: "stop", toolCalls: [] };
      } }),
    });
    const run = await runs.executeConversation("owner", goal, { allowDangerousTools: true }).catch(async error => {
      const events = await runs.events("owner", error.details.runId);
      throw new Error(JSON.stringify(events.filter(event => /failed|rejected/.test(event.type))), { cause: error });
    });
    runId = run.id;
    const events = await runs.events("owner", run.id);
    assert.equal(run.status, "completed", JSON.stringify(events.filter(e => /failed|rejected/.test(e.type))));
    assert.equal(writes, 1);
    assert.equal(recovery, 0);
    assert.equal(events.some(e => e.type === "human_loop.requested"), false);
    const repository = new PlanRepository(database);
    const plan = await repository.getByRun(run.id);
    const assessments = await repository.assessments(plan!.id);
    const assessment = assessments.at(-1)!;
    assert.equal(assessment.approved, true);
    assert.equal(assessment.criteria.find(c => c.criterionId === "extra-proof")!.blocking, false);
    assert.equal(assessment.criteria.find(c => c.criterionId === "browser-observation")!.satisfied, false);
    assert.equal(assessment.criteria.find(c => c.criterionId === "browser-observation")!.status, failed ? "conflict" : "unverified");
    if (failed) {
      assert.equal(assessment.criteria.find(c => c.criterionId === "content")!.satisfied, true);
      assert.match(assessment.criteria.find(c => c.criterionId === "content")!.rationale, /rendered_open failed/);
    }
    const receiptEvent = events.find(e => e.type === "tool.completed" && e.data.toolName === "verify_artifact_acceptance")!;
    const receipt = JSON.parse(String(receiptEvent.data.result));
    assert.equal(receipt.checks.find((c: any) => c.id === "rendered_open")?.status, failed ? "failed" : "skipped_unavailable");
    assert.equal(receipt.checks.some((c: any) => c.id === "rendered_open" && c.status === "passed"), false);
    const bytes = await readFile(join(root, "conversations", run.conversationId!, path));
    assert.equal(createHash("sha256").update(bytes).digest("hex"), receipt.artifact.sha256);
    snapshot = { plan, assessments, events };
  } finally { await database.close(); }
  database = new AppDatabase(dbPath);
  try {
    const runs = new RunService({ decisions: testDecisions, database, workspaceRoot: root, skills: new SkillService(database) });
    assert.equal((await runs.get("owner", runId)).status, "completed");
    const repository = new PlanRepository(database); const plan = await repository.getByRun(runId);
    assert.deepEqual({ plan, assessments: await repository.assessments(plan!.id), events: await runs.events("owner", runId) }, snapshot);
  } finally { await database.close(); }
}));

test("new compatible file advances work once, without choosing, registering or publishing it", () => workspace(async root => {
  const {runAgentLoop}=await import("../src/runtime/agent-loop.ts");
  const events:any[]=[];
  const registry=new ToolRegistry([...createComputerTools(new ComputerExecutor(root)), {
    name:"inspect",description:"Inspect",executionMode:"parallel",replaySafe:true,effect:"read",inputSchema:{type:"object"},
    parse:v=>v,execute:async()=>({exitCode:1})}]);
  const grant=createCapabilityGrant({runId:"file",actorUserId:"owner",workspaceRoot:root,depth:0,artifactTargetIds:["report"],
    allowedToolNames:["computer_write_file","inspect"],allowedSkillIds:[]});
  let turn=0;
  const result=await runAgentLoop({runId:"file",grant,tools:registry,systemPrompt:"Inspect and author.",input:"Create a report.",maxSteps:12,
    emit:e=>{events.push(e);},
    workProductContext:{goalId:"g",goal:"Create a report.",workspaceId:root,candidateOwnsSelection:true,
      deliveryTargets:[{targetId:"report",purpose:"report",kind:"html",format:"html"}],
      storeSnapshot:async content=>({kind:"content_addressed",path:"snapshot",bytes:Buffer.byteLength(content),characters:content.length,
        sha256:createHash("sha256").update(content).digest("hex"),format:"json"})},
    model:{limits:TEST_MODEL_LIMITS,complete:async()=>{
      turn++;
      if(turn===10)return {content:"Work in progress.",finishReason:"stop",toolCalls:[]};
      const file=turn===4?"helper.js":turn===8?"draft.html":undefined;
      return {content:"",finishReason:"tool_calls",toolCalls:[{id:"action-"+turn,name:file?"computer_write_file":"inspect",
        arguments:file?{path:file,mode:"create",content:html}:{index:turn}}]};
    }}});
  assert.equal(result.toolEvidence.length,9);
  assert.deepEqual(events.filter(e=>e.type==="execution.failure_circuit_recovered").map(e=>[e.data.toolCallId,e.data.locatedTargets]),
    [["action-8",["report"]]]);
  assert.equal(events.filter(e=>e.type==="execution.failure_observed").at(-1).data.totalFailures,1);
  assert.equal(events.some(e=>e.type==="terminal.delivery_committed"),false);
}));
