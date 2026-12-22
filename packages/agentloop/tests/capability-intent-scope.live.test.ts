import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testPlanner } from "./fixtures/in-memory-decisions.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import assert from "node:assert/strict";
import { readFile, mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { RunService } from "../src/runtime/run-service.ts";
import { LlmProviderRegistry } from "../src/runtime/provider-registry.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { PlanningRuntime } from "../src/planning/goal-execution.ts";
import { admitPlan } from "../src/planning/admission.ts";
import { createRuntimeResult } from "../src/runtime/runtime-result.ts";
import { prepareAssessmentResultSet } from "../src/runtime/result-assessment.ts";
import { ModelResultReviewer } from "../src/planning/assessor.ts";
import { createCanonicalRunState, bindCanonicalPlan, startCanonicalStep } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { AppError } from "../src/shared/errors.ts";
import type { TaskSpec, PlanProposal, StepAssessmentInput } from "../src/planning/contracts.ts";

const reviewRequest = { goal: "fixture", candidate: "answer", basis: "observation", attempt: 1 };

// Opt-in semantic regression: never substitute a scripted model for intent fidelity.
// No HR data is read and no production actions execute. The real model resolves
// and plans against the broad catalog that triggered c5740dd5.
const config = process.env.AGENTLOOP_SCOPE_MODEL_CONFIG;
const outputDirectory = process.env.AGENTLOOP_SCOPE_REPORT_DIR;
const fixtures = [
  { id: "retirement", input: "请生成我的完整退休材料包", includes: ["退休"], excludes: ["辞职", "在职证明", "意外险"] },
  { id: "certificate", input: "请开一份我的在职证明", includes: ["在职证明"], excludes: ["退休审批", "辞职", "意外险"] },
  { id: "explicit-cross-scenario", input: "请生成我的完整退休材料包，另外加在职证明和意外险表单", includes: ["退休", "在职证明", "意外险"], excludes: ["辞职"] },
  { id: "invoice", input: "请生成本月完整的发票汇总表", includes: ["发票"], excludes: ["付款申请", "报销单", "预算预测"] },
];

for (const fixture of fixtures) {
  test(`live catalog scope: ${fixture.id}`, { skip: !config, timeout: 180_000 }, async () => {
    const registry = LlmProviderRegistry.fromConfigObject(JSON.parse(await readFile(config!, "utf8")), process.env);
    const model = registry.create(process.env.AGENTLOOP_SCOPE_MODEL_KEY ?? registry.defaultModelKey);
    const root = await mkdtemp(join(tmpdir(), "agentloop-scope-"));
    const database = new AppDatabase(":memory:");
    let capturedTask: TaskSpec | undefined;
    let capturedPlan: PlanProposal | undefined;
    let planningError: unknown;
    const stop = new AppError("PLANNING_ERROR", "Scope probe stops before execution", 422);
    try {
      const skills = new SkillService(database);
      for (const [name, description] of [
        ["hr-materials", "按已授权工号生成退休审批、辞职、在职证明、养老金、专家养老金及意外险表单和配置材料包；不会提交审批或办理真实业务。"],
        ["finance-materials", "生成发票汇总表、付款申请、报销单和预算预测，支持完整财务材料包。"],
      ]) await skills.create("owner", { name, description, instructions: [
        "---", `name: ${name}`, `description: ${description}`, "agentloop:", "  roles:", "    - primary_builder",
        "  artifactKinds:", "    - document", "    - spreadsheet", "---",
        "Produce the requested configured documents from authorized records.",
      ].join("\n") });
      const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills, workspaceRoot: root,
        modelFactory: () => model,
        compiledPlan: plannerModel => ({ async plan(task, signal, emit) {
          capturedTask = task;
          try { capturedPlan = await new PlanningRuntime(testPlanner, plannerModel).plan(task, signal, emit); }
          catch (error) { planningError = error; throw error; }
          throw stop;
        } }),
      });
      // RunService may return a persisted failed Run or throw during startup;
      // neither is the semantic verdict. Require that the real Planner ran.
      try {
        const run = await runs.executeConversation("owner", fixture.input, { allowDangerousTools: true });
        if (!capturedTask) {
          const events = await runs.events("owner", run.id);
          assert.fail(JSON.stringify({ status: run.status, error: run.errorCode,
            last: events.slice(-6).map(event => event.type),
            question: (await runs.currentHumanLoop("owner", run.id))?.prompt,
            rejections: events.filter(event => event.type === "conversation.turn.resolution_rejected").map(event => event.data.feedback) }));
        }
      }
      catch (error) { if (!String(error).includes("Scope probe stops before execution")) throw error; }
      if (!capturedPlan && planningError) throw planningError;
      assert.ok(capturedTask && capturedPlan, "the probe must reach a real Outcome Plan before its execution stop");
      const resolution = capturedTask.canonicalState.intent.turnResolution!;
      const scope = JSON.stringify({ effectiveGoal: resolution.effectiveGoal, constraints: resolution.userConstraints,
        deliverables: resolution.taskIntent.deliverables });
      const planScope = JSON.stringify({ goal: capturedPlan.goal, steps: capturedPlan.steps.map(step => ({
        objective: step.objective, criteria: step.successCriteria,
      })) });
      const report = { input: fixture.input, resolution, proposal: capturedPlan };
      if (outputDirectory) {
        await mkdir(outputDirectory, { recursive: true });
        await writeFile(join(outputDirectory, `${fixture.id}.json`), JSON.stringify(report, null, 2));
      }
      for (const term of fixture.includes) {
        assert.ok(scope.includes(term), `intent lost explicitly requested ${term}: ${scope}`);
        assert.ok(planScope.includes(term), `Plan lost explicitly requested ${term}: ${planScope}`);
      }
      for (const term of fixture.excludes) {
        assert.ok(!scope.includes(term), `intent imported unrequested catalog output ${term}: ${scope}`);
        assert.ok(!planScope.includes(term), `Plan imported unrequested catalog output ${term}: ${planScope}`);
      }
      assert.equal((await runs.events("owner", capturedTask.runId)).some(event => event.type === "tool.dispatched"), false);
    } finally { await database.close(); await rm(root, { recursive: true, force: true }); }
  });
}

for (const explicitlyRequested of [false, true]) {
  test(`live assessment: neighboring output explicitly requested=${explicitlyRequested}`, { skip: !config, timeout: 120_000 }, async () => {
    const registry = LlmProviderRegistry.fromConfigObject(JSON.parse(await readFile(config!, "utf8")), process.env);
    const model = registry.create(process.env.AGENTLOOP_SCOPE_MODEL_KEY ?? registry.defaultModelKey);
    const userInput = explicitlyRequested
      ? "列出完整退休材料包的材料清单，另外列出在职证明和意外险材料。"
      : "列出完整退休材料包的材料清单。";
    const expandedGoal = "列出退休审批、养老金、专家养老金、制度附件、离司签证单、在职证明和意外险材料。";
    const canonicalState = createCanonicalRunState({ runId: "scope-assessment", userInput,
      understanding: understandTask({ objective: expandedGoal }), now: 1 });
    const plan = admitPlan({ runId: canonicalState.runId, canonicalState, availableSkills: [], availableTools: [],
      availableToolNames: new Set<string>(), proposal: { goal: expandedGoal, selectedSkillIds: [], steps: [{
        id: "list", objective: expandedGoal, dependencies: [], skillIds: [], requiredCapabilities: [], targetIds: [],
        successCriteria: [
          { id: "retirement-list", description: "列出退休场景完整材料清单。", source: "planner", verification: "model_judged", blocking: true },
          { id: "catalog-extras", description: "清单必须包括在职证明和意外险材料。", source: "planner", verification: "model_judged", blocking: true },
        ] }] } });
    const step = plan.steps[0]!;
    const scope = { runId: canonicalState.runId, planId: plan.id, stepId: step.id };
    const resultRecord = createRuntimeResult({ kind: "tool",
      producer: { ...scope, actionId: "read-config", toolCallId: "configuration", toolName: "read_material_configuration" },
      value: { company_variant: "standard", scenarios: {
        retirement: { materials: ["退休审批表", "养老金申领表", "专家养老金报告", "自付费方案告知书", "离司签证单"] },
        employment_certificate: { materials: ["在职证明"] }, accident_insurance: { materials: ["意外险表单"] },
      } }, publication: { status: "committed" } });
    const evidence = { toolCallId: "configuration", toolName: "read_material_configuration", resultRef: resultRecord.ref,
      result: resultRecord.payload.content, isError: false, invocationStatus: "completed" as const, operationStatus: "succeeded" as const };
    const resultSet = await prepareAssessmentResultSet({ repository: { readAuthorized: async () => resultRecord } as any,
      scope, evidence: [evidence], budgetCharacters: 64000 });
    const input: StepAssessmentInput = {
      resultSet,
      runId: canonicalState.runId, planId: plan.id, attempt: 1, assessmentProfile: "result_judged",
      canonicalState: startCanonicalStep(bindCanonicalPlan(canonicalState, plan, 2), step.id, 3), step,
      skills: [], evidence: {
        candidateOutput: "退休场景完整材料清单：退休审批表、养老金申领表、专家养老金报告、自付费方案告知书、离司签证单。",
        modelSteps: 1, toolCalls: [evidence],
      },
    };
    const result = await new ModelResultReviewer(model).review(input, reviewRequest);
    if (outputDirectory) {
      await mkdir(outputDirectory, { recursive: true });
      await writeFile(join(outputDirectory, `assessment-explicit-${explicitlyRequested}.json`), JSON.stringify({ userInput, result }, null, 2));
    }
    assert.ok(result);
    assert.equal(result.length > 0, explicitlyRequested, JSON.stringify(result));
  });
}
