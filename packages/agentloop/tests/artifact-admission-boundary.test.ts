import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { admitPlan } from "../src/planning/admission.ts";
import { ModelPlanner } from "../src/planning/planner.ts";
import { PlanRepository } from "../src/planning/plan-repository.ts";
import type { EvidenceContract, PlanProposal, SuccessCriterion } from "../src/planning/contracts.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { ComputerExecutor } from "../src/computer/computer-executor.ts";
import { createComputerTools } from "../src/tools/computer-tools.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { approvingTestAssessor, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

const goal = "Generate an HTML revenue report with a Chinese title.";
const deliverables = [{ targetId: "report", purpose: goal, expectedArtifactCount: 1,
  action: "create" as const, kind: "html" as const, format: "html", surface: "workspace_artifact" as const }];
const intent = { schema: "agentloop.conversationTaskIntent/v1" as const, operation: "analysis" as const, requiresExecution: true, deliverables };
const allTools = createComputerTools(new ComputerExecutor(tmpdir()));
const toolsFor = (verifier: boolean) => allTools.filter(tool => verifier || tool.name !== "verify_artifact_acceptance");
const stateFor = (contract = false) => createCanonicalRunState({ runId: "admission-boundary", userInput: goal,
  enableGoalEvaluationContract: contract, understanding: understandTask({ objective: goal, resolvedTaskIntent: intent }) });
const proposalFor = (contract?: EvidenceContract, criteria: SuccessCriterion[] = []): PlanProposal => ({
  goal, selectedSkillIds: [], steps: [{ id: "produce", objective: goal, dependencies: [], role: "produce", skillIds: [],
    targetIds: ["report"], requiredCapabilities: ["workspace_artifact_write"],
    ...(contract === undefined ? {} : { evidenceContract: contract }),
    successCriteria: [{ id: "requested-content", description: goal, source: "task", verification: "model_judged" }, ...criteria],
  }],
});
function admit(proposal: PlanProposal, verifier: boolean, contract = false, state = stateFor(contract)) {
  const tools = toolsFor(verifier);
  return admitPlan({ runId: state.runId, canonicalState: state, proposal, availableSkills: [], availableTools: tools,
    availableToolNames: new Set(tools.map(tool => tool.name)) });
}

for (const evaluationContract of [false, true]) test(`Admission requirements do not grow with verifier availability (contract=${evaluationContract})`, () => {
  for (const explicit of [undefined, { requiredKinds: ["artifact_path"], caveatPolicy: "none" } as EvidenceContract]) {
    const proposal = proposalFor(explicit), before = structuredClone(proposal), state = stateFor(false);
    const absent = admit(proposal, false, false, state).steps[0]!;
    const present = admit(proposal, true, false, state).steps[0]!;
    assert.deepEqual(present.evidenceContract?.requiredKinds, ["artifact_path", "artifact_non_empty"]);
    assert.deepEqual(present.evidenceContract, absent.evidenceContract);
    assert.deepEqual(present.successCriteria, absent.successCriteria);
    assert.deepEqual(present.executionBinding.artifactTargets, absent.executionBinding.artifactTargets);
    assert.equal(present.executionBinding.artifactTargets![0]!.format, "html");
    assert.equal(present.executionBinding.resolvedToolNames.includes("verify_artifact_acceptance"), true,
      "Keep the unified evidence entrypoint bound without inventing a success criterion");
    for (const kind of ["format_matches_request", "artifact_openable", "artifact_acceptance"]) {
      assert.equal(present.successCriteria.some(criterion => criterion.id === kind), false);
    }
    assert.deepEqual(proposal, before);
    if (evaluationContract) {
      const frozenState = { ...state, evaluationContractVersion: "agentloop.goalEvaluationContract/v1" as const };
      const frozen = admit(proposal, true, true, frozenState).steps[0]!;
      assert.deepEqual(frozen.successCriteria, absent.successCriteria);
      assert.deepEqual(frozen.executionBinding.evaluationContract!.requirements.map(r => r.criterion), absent.successCriteria);
      assert.throws(() => admit(proposal, false, true, frozenState), /capability unavailable/,
        "Do not change the existing unified evidence capability requirement for frozen contracts");
    }
  }
});

test("ModelPlanner guidance, normalization and Admission use the same physical delivery floor", async () => {
  const results = [];
  const state = stateFor(false);
  for (const verifier of [false, true]) {
    const tools = toolsFor(verifier);
    const proposal = await new ModelPlanner({ limits: TEST_MODEL_LIMITS, complete: async request => {
      assert.doesNotMatch(request.runtimeContext?.content ?? "", /requiredWhenAvailable/);
      assert.match(request.systemPrompt, /Tool availability never adds an acceptance or openability obligation/);
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "plan", name: "submit_outcome_plan", arguments: {
        schema: "agentloop.outcomePlan/v2", goal, shape: "single_leaf", selectedSkillRoles: [], roundScope: null,
        leaves: [{ id: "produce", objective: goal, dependsOn: [], role: "produce", skillIds: [], requiredFacts: [],
          targetIds: ["report"], requiredCapabilities: ["workspace_artifact_write"], sourceConstraint: null,
          evidenceContract: null, resultRequirements: [] }],
      } }] };
    } }).plan({ runId: state.runId, canonicalState: state, availableSkills: [], availableTools: tools,
      availableToolNames: tools.map(tool => tool.name) });
    const plan = admit(proposal, verifier, false, state);
    assert.deepEqual(plan.steps[0]!.evidenceContract?.requiredKinds, ["artifact_path", "artifact_non_empty"]);
    assert.ok(plan.steps[0]!.successCriteria.some(c => c.id === "requested_goal" && c.blocking && c.verification === "model_judged"));
    results.push({ contract: plan.steps[0]!.evidenceContract, criteria: plan.steps[0]!.successCriteria });
  }
  assert.deepEqual(results[0], results[1]);
});

test("explicit verification requirements retain their checks, blocking policy and producer", () => {
  const contract: EvidenceContract = { requiredKinds: ["format_matches_request", "artifact_acceptance"], caveatPolicy: "none" };
  const criterion: SuccessCriterion = { id: "format_matches_request", description: "Validate the HTML before delivery",
    source: "task", blocking: true, verification: "deterministic", checks: ["format_matches_request"] };
  const tools = toolsFor(true).map(tool => tool.name === "verify_artifact_acceptance"
    ? { ...tool, artifactVerification: [...(tool.artifactVerification ?? []), { id: "fixture.format", version: "1",
      profiles: ["html"], checks: ["format_matches_request"], readiness: "ready" as const }] } : tool);
  const state = stateFor(true);
  const step = admitPlan({ runId: state.runId, canonicalState: state, proposal: proposalFor(contract, [criterion]),
    availableSkills: [], availableTools: tools, availableToolNames: new Set(tools.map(tool => tool.name)) }).steps[0]!;
  assert.deepEqual(step.evidenceContract?.requiredKinds, ["format_matches_request", "artifact_acceptance", "artifact_path", "artifact_non_empty"]);
  assert.equal(step.evidenceContract?.requiredKinds.includes("artifact_openable"), false);
  assert.equal(step.successCriteria.find(c => c.id === criterion.id)!.blocking, true);
  assert.deepEqual(step.successCriteria.find(c => c.id === criterion.id)!.checks, criterion.checks);
  assert.ok(step.executionBinding.evidenceProducers.some(p => p.evidenceKind === "format_matches_request"
    && p.resolvedToolNames.includes("verify_artifact_acceptance")));
  assert.throws(() => admit(proposalFor(contract, [criterion]), true, true), /capability unavailable/i,
    "A file recorder must not advertise format verification; explicit checks remain unmet");
  assert.throws(() => admit(proposalFor(contract, [criterion]), false, true), /cannot be produced|unavailable|capabilit/i);
});

test("mandatory artifact receipts need a producer even when their generated success criterion is advisory", () => {
  for (const evaluationContract of [false, true]) {
    for (const kind of ["format_matches_request", "artifact_openable"] as const) {
      const contract: EvidenceContract = { requiredKinds: [kind], caveatPolicy: "none" };
      for (const criteria of [[], [{ id: kind, description: "Optional inspection", source: "planner" as const, blocking: false }]]) {
        assert.throws(() => admit(proposalFor(contract, criteria), true, evaluationContract),
          /cannot produce|capability unavailable/i,
          "Execution treats requiredKinds as mandatory regardless of criterion blocking or evaluation-contract version");
      }
    }
  }
});

for (const evaluationContract of [false, true]) test(`ordinary delivery records unified evidence without adding QA criteria (contract=${evaluationContract})`, async () => {
  const root = await mkdtemp(join(tmpdir(), "artifact-admission-boundary-"));
  const database = new AppDatabase(join(root, "state.db"));
  let wrote = false;
  try {
    const runs = new RunService({ database, enableGoalEvaluationContract: evaluationContract, workspaceRoot: root,
      skills: new SkillService(database), maxSteps: 5,
      plannerFactory: () => ({ plan: async () => proposalFor() }), assessorFactory: () => approvingTestAssessor(),
      recoveryPlannerFactory: () => ({ decide: async () => { throw new Error("Ordinary delivery must not enter recovery"); } }),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (request.runId.startsWith("conversation-turn:")) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "resolve", name: "resolve_conversation_turn", arguments: {
          mode: "execute", relation: "new_goal", inputMode: "none", effectiveGoal: goal, evidenceStrategy: "none",
          sourceBinding: { mode: "none", visibleDirectoryIds: [] }, userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [], taskIntent: intent,
        } }] };
        if (!wrote) { wrote = true; return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "write", name: "computer_write_file", arguments: {
          path: "report.html", deliveryTargetId: "report", content: '<!doctype html><html><head><title>收入报告</title></head><body>收入 800</body></html>',
        } }] }; }
        return { content: "report.html 已生成，标题为收入报告。", finishReason: "stop", toolCalls: [] };
      } }),
    });
    const run = await runs.executeConversation("owner", goal, { allowDangerousTools: true });
    assert.equal(run.status, "completed");
    const repository = new PlanRepository(database), plan = (await repository.getByRun(run.id))!;
    assert.deepEqual(plan.steps[0]!.evidenceContract?.requiredKinds, ["artifact_path", "artifact_non_empty"]);
    assert.equal(plan.steps[0]!.successCriteria.some(c => ["format_matches_request", "artifact_openable", "artifact_acceptance"].includes(c.id)), false);
    const events = await runs.events("owner", run.id);
    const receipts = events.filter(e => e.type === "tool.completed" && e.data.toolName === "verify_artifact_acceptance");
    assert.equal(receipts.length, 1);
    const receipt = JSON.parse(String(receipts[0]!.data.result));
    const bytes = await readFile(join(root, "conversations", run.conversationId!, "report.html"));
    assert.equal(receipt.artifact.sha256, createHash("sha256").update(bytes).digest("hex"));
    const artifact = plan.steps[0]!.evidence!.deliveryCandidate!.deliveryClaims[0]!.artifact!;
    assert.equal(artifact.sha256, receipt.artifact.sha256);
    assert.ok(artifact.versionId.length > 0);
    assert.equal(artifact.acceptanceToolCallId, receipts[0]!.data.toolCallId);
    assert.ok(events.some(e => e.type === "terminal.delivery_committed"));
  } finally { await database.close(); await rm(root, { recursive: true, force: true }); }
});
