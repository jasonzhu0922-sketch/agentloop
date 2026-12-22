import { testPlanner } from "./fixtures/in-memory-decisions.ts";
import { builtinToolCapabilities } from "../src/planning/capability-catalog.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { GraphDecisionRuntime } from "../src/planning/planner.ts";
import type { ModelAdapter, ModelResponse } from "../src/runtime/contracts.ts";
import { beginCanonicalRound, bindCanonicalPlan, createCanonicalRunState, startCanonicalStep } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { compileGoalEvaluationContract, evaluateArtifactRequirement } from "../src/planning/evaluation-contract.ts";
import { admitPlan } from "../src/planning/admission.ts";
import { PlanRepository } from "../src/planning/plan-repository.ts";
import { assessmentView, ModelResultReviewer } from "../src/planning/assessor.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { buildStepRuntimeContextSnapshot } from "../src/runtime/execution-context-policy.ts";
import { buildTaskProfile } from "../src/runtime/dynamic-prompt.ts";

const reviewRequest = { goal: "fixture", candidate: "answer", basis: "observation", attempt: 1 };

function lookupFixture() {
  const runId = "run-fact-contract-repair";
  const objective = "示例公司的现任董事长是谁？";
  const tools = [{ capabilities: builtinToolCapabilities("web_research"),  name: "webfetch", description: "Read a current public source" }];
  const canonicalState = createCanonicalRunState({ runId, userInput: objective, now: 1,
    understanding: understandTask({ objective, toolNames: ["webfetch"], resolvedTaskIntent: {
      schema: "agentloop.conversationTaskIntent/v1", operation: "lookup", requiresExecution: true,
      deliverables: [{ targetId: "answer", purpose: objective, expectedArtifactCount: 1,
        action: "none", kind: "none", surface: "conversation" }],
    } }),
  });
  const fact = { id: "current-chairman", description: "示例公司现任董事长的姓名",
    basis: { kind: "user_requirement", targetIds: ["answer"],
      rationale: "The user explicitly requests the current holder of this role." } };
  return {
    fact,
    task: { runId, canonicalState, availableSkills: [], availableTools: tools, availableToolNames: ["webfetch"] },
    response(requirement: Record<string, unknown>): ModelResponse {
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "fact-plan", name: "submit_outcome_plan", arguments: {
        schema: "agentloop.planDraft/v2",
        leaves: [{ key: "answer", objective, resultRequirements: [{ targetIds: ["answer"], checks: [], blocking: true, ...requirement }], role: "produce",
          execution: { kind: "capabilities", capabilityIds: ["web_research", "conversation_delivery"] }, targetIds: ["answer"] }],
      } }] };
    },
  };
}

test("next Round binds result criterion provenance to the existing canonical intent without asking the model to copy its ID", async () => {
  const fixture = lookupFixture();
  const firstProposal = await new GraphDecisionRuntime(testPlanner, { limits: { contextWindowTokens: 40_000, maxOutputTokens: 2_048 },
    complete: async () => fixture.response(fixture.fact) }).plan(fixture.task);
  const firstPlan = admitPlan({ ...fixture.task, proposal: firstProposal, availableToolNames: new Set(fixture.task.availableToolNames) });
  const canonicalState = beginCanonicalRound(bindCanonicalPlan(fixture.task.canonicalState, firstPlan, 2), 3);
  let calls = 0;
  const planned = await new GraphDecisionRuntime(testPlanner, {
    limits: { contextWindowTokens: 40_000, maxOutputTokens: 2_048 },
    async complete(request) {
      calls++;
      const schema = (request.tools[0]!.inputSchema as any).properties.leaves.items.properties.resultRequirements.items.properties.basis;
      assert.equal(Object.hasOwn(schema.properties, "intentId"), false);
      assert.equal(Object.hasOwn(schema.properties, "requirement"), false);
      return fixture.response(fixture.fact);
    },
  }).plan({ ...fixture.task, canonicalState, targetScopeIds: ["answer"] });
  assert.equal(calls, 1);
  const admitted = admitPlan({ ...fixture.task, canonicalState, proposal: planned,
    availableToolNames: new Set(fixture.task.availableToolNames), targetScopeIds: ["answer"] });
  assert.equal(admitted.steps[0]!.successCriteria.find(c => c.id.endsWith(":current-chairman"))!.basis!.intentId, canonicalState.intent.id);
  assert.equal(admitted.steps[0]!.successCriteria.find(c => c.id.endsWith(":current-chairman"))!.basis!.requirement, canonicalState.intent.userInput);
  assert.throws(() => admitPlan({ ...fixture.task, canonicalState, availableToolNames: new Set(fixture.task.availableToolNames),
    proposal: { ...planned, steps: planned.steps.map(step => ({ ...step, successCriteria: step.successCriteria.map(fact => ({ ...fact,
      basis: { ...fact.basis!, targetIds: ["foreign-target"] } })) })) } }), /canonical targets/i);
});

test("an artifact edit with no factual lookup keeps its exact output requirements in goal acceptance", async () => {
  const runId = "run-artifact-edit-goal";
  const objective = "在 daz 这个 sheet 顶部增加表头行，一共三列：姓名 工号 年龄";
  const tools = [{ capabilities: builtinToolCapabilities("workspace_artifact_write"),  name: "computer_write_file", description: "Write a workspace file" }, { capabilities: builtinToolCapabilities("artifact_acceptance"),  name: "verify_artifact_acceptance", description: "Verify artifact structure" }];
  const canonicalState = createCanonicalRunState({ runId, userInput: objective, now: 1,
    understanding: understandTask({ objective, toolNames: ["computer_write_file"], resolvedTaskIntent: {
      schema: "agentloop.conversationTaskIntent/v1", operation: "transform_artifact", requiresExecution: true,
      deliverables: [{ targetId: "updated-workbook", purpose: objective, expectedArtifactCount: 1,
        action: "modify", kind: "spreadsheet", format: "xlsx", surface: "workspace_artifact" }],
    } }),
  });
  const proposal = await new GraphDecisionRuntime(testPlanner, {
    limits: { contextWindowTokens: 40_000, maxOutputTokens: 2_048 },
    async complete(request) {
      assert.doesNotMatch(request.systemPrompt, /requiredFacts/);
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "edit-workbook", name: "submit_outcome_plan", arguments: {
        schema: "agentloop.planDraft/v2",
        leaves: [{ key: "edit", objective, role: "produce",
          execution: { kind: "capabilities", capabilityIds: ["workspace_artifact_write"] },
          targetIds: ["updated-workbook"] }],
      } }] };
    },
  }).plan({ runId, canonicalState, availableSkills: [], availableTools: tools, availableToolNames: tools.map(tool => tool.name) });
  const step = proposal.steps[0]!;
  assert.equal(Object.hasOwn(step, "requiredFacts"), false);
  const goal = step.successCriteria.find((criterion) => criterion.id === "requested_goal");
  assert.ok(goal?.blocking);
  assert.ok(goal.description.includes(objective));
  assert.equal(goal.verification, "model_judged");
  assert.equal(goal.basis?.requirement, objective);
  assert.deepEqual(goal.basis?.targetIds, ["updated-workbook"]);
});

test("Planner does not turn an enumeration method into a blocking result criterion", async () => {
  const runId = "run-enumeration-contract";
  const objective = "宝武共享的公司领导有哪些人？请列出姓名和职务。";
  const tools = [
    { capabilities: builtinToolCapabilities("web_research"),  name: "websearch", description: "Search public sources." },
    { capabilities: builtinToolCapabilities("web_research"),  name: "webfetch", description: "Read a public source." },
  ];
  const model: ModelAdapter = {
    limits: { contextWindowTokens: 40_000, maxOutputTokens: 2_048 },
    async complete(): Promise<ModelResponse> {
      return {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{
          id: "enumerated-answer",
          name: "submit_outcome_plan",
          arguments: {
            schema: "agentloop.planDraft/v2",
            leaves: [{
              key: "leadership-answer",
              objective: "Answer the company leadership question.",
              role: "produce",
              execution: { kind: "capabilities", capabilityIds: ["web_research", "conversation_delivery"] },
              targetIds: ["answer"],
            }],
          },
        }],
      };
    },
  };

  const proposal = await new GraphDecisionRuntime(testPlanner, model).plan({
    runId,
    canonicalState: createCanonicalRunState({
      runId,
      userInput: objective,
      understanding: understandTask({ objective, toolNames: tools.map((tool) => tool.name), resolvedTaskIntent: {
        schema: "agentloop.conversationTaskIntent/v1", operation: "lookup", requiresExecution: true,
        deliverables: [{ targetId: "answer", purpose: objective, expectedArtifactCount: 1, action: "none", kind: "none", surface: "conversation" }] } }),
      now: 1,
    }),
    availableSkills: [],
    availableToolNames: tools.map((tool) => tool.name),
    availableTools: tools,
  });

  assert.equal(proposal.steps[0]?.successCriteria.some((entry) => entry.id === "requested_enumeration"), false);
  assert.ok(proposal.steps[0]?.successCriteria.find(entry => entry.id === "requested_goal")?.description.includes(objective));
});

test("a narrowed Plan objective cannot replace the original requested facts in conversation acceptance", async () => {
  const runId = "run-original-goal-preservation";
  const objective = "示例公司的董事长是谁，总裁是谁？";
  const tools = [{ capabilities: builtinToolCapabilities("web_research"),  name: "webfetch", description: "Read a current public source" }];
  const proposal = await new GraphDecisionRuntime(testPlanner, {
    limits: { contextWindowTokens: 40_000, maxOutputTokens: 2_048 },
    complete: async () => ({ content: "", finishReason: "tool_calls", toolCalls: [{
      id: "narrowed-source-plan", name: "submit_outcome_plan", arguments: {
        schema: "agentloop.planDraft/v2",
        leaves: [{ key: "answer", objective: "列出登记董事长和总经理，加未核实说明", role: "produce", execution: { kind: "capabilities", capabilityIds: ["web_research", "conversation_delivery"] },
          targetIds: ["requested-answer"] }],
      },
    }] }),
  }).plan({
    runId, availableSkills: [], availableTools: tools, availableToolNames: tools.map((tool) => tool.name),
    canonicalState: createCanonicalRunState({ runId, userInput: objective, now: 1,
      understanding: understandTask({ objective: "查询登记董事长和总经理", toolNames: tools.map((tool) => tool.name),
        resolvedTaskIntent: { schema: "agentloop.conversationTaskIntent/v1", operation: "lookup", requiresExecution: true,
          deliverables: [{ targetId: "requested-answer", purpose: "查询登记人员", expectedArtifactCount: 1,
            action: "none", kind: "none", surface: "conversation" }] } }),
    }),
  });
  const criterion = proposal.steps[0]?.successCriteria.find((entry) => entry.id === "requested_goal");
  assert.ok(criterion);
  assert.equal(criterion.source, "task");
  assert.equal(criterion.blocking, true);
  assert.ok(criterion.description.includes(objective));
});

test("requested facts survive model planning, persisted admission, execution and assessment independently of source fields", async () => {
  const runId = "requested-fact-chain";
  const objective = "示例公司的现任董事长是谁，总裁是谁？";
  const tools = [{ capabilities: builtinToolCapabilities("web_research"),  name: "webfetch", description: "Read a current public source" }];
  const canonicalState = createCanonicalRunState({ runId, userInput: objective, now: 1,
    understanding: understandTask({ objective, toolNames: ["webfetch"], resolvedTaskIntent: {
      schema: "agentloop.conversationTaskIntent/v1", operation: "lookup", requiresExecution: true,
      deliverables: [{ targetId: "answer", purpose: objective, expectedArtifactCount: 1,
        action: "none", kind: "none", surface: "conversation" }],
    } }),
  });
  const facts = [
    { id: "chairman", description: "示例公司现任董事长的姓名" },
    { id: "president", description: "示例公司现任总裁的姓名，不能以登记总经理代替" },
  ].map((fact) => ({ ...fact, basis: {
    kind: "user_requirement" as const, targetIds: ["answer"],
    rationale: "The user explicitly requests the current holder of this role.",
  } }));
  const proposal = await new GraphDecisionRuntime(testPlanner, {
    limits: { contextWindowTokens: 40_000, maxOutputTokens: 2_048 },
    complete: async (request) => {
      const schema = JSON.stringify(request.tools[0]?.inputSchema);
      assert.doesNotMatch(schema, /requiredFacts/);
      assert.ok(request.runtimeContext?.content.includes(objective));
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "fact-plan", name: "submit_outcome_plan", arguments: {
        schema: "agentloop.planDraft/v2",
        leaves: [{ key: "answer", objective, resultRequirements: facts.map(fact => ({ ...fact, targetIds: ["answer"], checks: [], blocking: true })), role: "produce",
          execution: { kind: "capabilities", capabilityIds: ["web_research", "conversation_delivery"] }, targetIds: ["answer"] }],
      } }] };
    },
  }).plan({ runId, canonicalState, availableSkills: [], availableTools: tools, availableToolNames: ["webfetch"] });
  const database = new AppDatabase(":memory:");
  try {
    await database.prepare(`INSERT INTO runs(id, owner_user_id, parent_run_id, depth, allow_dangerous_tools, status, input, created_at)
      VALUES (?, 'owner', NULL, 0, 0, 'running', ?, 1)`).run(runId, objective);
    const repository = new PlanRepository(database);
    await repository.create(admitPlan({ runId, canonicalState, proposal, availableSkills: [],
      availableToolNames: new Set(["webfetch"]), availableTools: tools }));
    const plan = await repository.getByRun(runId);
    assert.ok(plan);
    const step = plan.steps[0]!;
    for (const fact of facts) {
      const criterion = step.successCriteria.find((item) => item.id.endsWith(`:${fact.id}`));
      assert.ok(criterion?.blocking);
      assert.equal(criterion.verification, "model_judged");
      assert.ok(criterion.description.includes(fact.description));
    }
    const context = buildStepRuntimeContextSnapshot({ step, plan, skills: [], workspaceRoot: "/workspace",
      taskProfile: buildTaskProfile({ phase: "execution", intent: "execute", sourceNeed: "source_grounded" }),
      operationProfile: { id: "web_research" }, requiresFileOutput: false });
    assert.doesNotMatch(context.content, /"requiredFacts":/);
    for (const fact of facts) assert.ok(context.content.includes(fact.description));
    let assessed = false;
    const assessmentInput = { runId, planId: plan.id, canonicalState: startCanonicalStep(bindCanonicalPlan(canonicalState, plan, 2), step.id, 3), step, skills: [], attempt: 1,
      evidence: { candidateOutput: "董事长张甲；登记总经理李乙，总裁尚未核实。", modelSteps: 1, toolCalls: [] } };
    const assessment = await new ModelResultReviewer({
      limits: { contextWindowTokens: 40_000, maxOutputTokens: 2_048 },
      complete: async (request) => {
        for (const fact of facts) assert.ok(request.runtimeContext?.content.includes(fact.description));
        assessed = true;
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "assess", name: "submit_review", arguments: {
          findings: [{ location: "总裁", observation: "登记总经理不能证明现任总裁", evidence: "登记信息", suggestion: "补查任免信息" }],
        } }] };
      },
    }).review(assessmentInput, reviewRequest);
    assert.equal(assessed, true);
    assert.equal(assessment?.[0]?.location, "总裁");
  } finally {
    await database.close();
  }
});

test("conversation criteria keep their semantic obligation without inventing a missing file verifier", async () => {
  const { task, response, fact } = lookupFixture();
  const checks = ["核对来源", "披露覆盖范围"];
  const proposal = await new GraphDecisionRuntime(testPlanner, { limits: { contextWindowTokens: 40_000, maxOutputTokens: 2048 },
    complete: async () => response({ ...fact, checks }) }).plan(task);
  const plan = admitPlan({ ...task, proposal, availableToolNames: new Set(task.availableToolNames) });
  const step = plan.steps[0]!;
  const contract = step.executionBinding.evaluationContract!;
  const requirement = contract.requirements.find(r => r.criterion.id.endsWith(":" + fact.id))!;
  assert.equal(requirement.method, "model_judged");
  assert.equal(requirement.criterion.description, fact.description);
  assert.equal(requirement.criterion.blocking, true);
  assert.deepEqual(requirement.criterion.checks, checks);
  assert.deepEqual(requirement.checks, []);
  assert.equal(evaluateArtifactRequirement(contract, requirement.criterion.id, {} as never, task.canonicalState), undefined);
  const physical = compileGoalEvaluationContract({ state: task.canonicalState, targets: [], capabilities: [],
    criteria: [{ ...requirement.criterion, id: "artifact_path" }] });
  assert.equal(evaluateArtifactRequirement(physical, "artifact_path", {} as never, task.canonicalState)?.reason, "verifier_unavailable");
  for (const strict of [{ checksRequired: true }, { verification: "deterministic" as const }]) {
    assert.throws(() => compileGoalEvaluationContract({ state: task.canonicalState, targets: [], capabilities: [],
      criteria: [{ ...requirement.criterion, ...strict }] }), /Evaluation capability unavailable/);
  }
});
