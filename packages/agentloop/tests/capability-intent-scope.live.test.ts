import assert from "node:assert/strict";
import { readFile, mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { RunService } from "../src/runtime/run-service.ts";
import { LlmProviderRegistry } from "../src/runtime/provider-registry.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { ModelPlanner } from "../src/planning/planner.ts";
import { ModelStepAssessor } from "../src/planning/assessor.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { AppError } from "../src/shared/errors.ts";
import type { TaskSpec, PlanProposal, StepAssessmentInput } from "../src/planning/contracts.ts";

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
      const runs = new RunService({ database, skills, workspaceRoot: root,
        modelFactory: () => model,
        plannerFactory: plannerModel => ({ async plan(task, signal, emit) {
          capturedTask = task;
          capturedPlan = await new ModelPlanner(plannerModel).plan(task, signal, emit);
          throw stop;
        } }),
      });
      // RunService may return a persisted failed Run or throw during startup;
      // neither is the semantic verdict. Require that the real Planner ran.
      try { await runs.executeConversation("owner", fixture.input, { allowDangerousTools: true }); }
      catch (error) { assert.match(String(error), /Scope probe stops before execution/); }
      assert.ok(capturedTask && capturedPlan, "the probe must reach a real Outcome Plan before its execution stop");
      const resolution = capturedTask.canonicalState.intent.turnResolution!;
      const scope = JSON.stringify({ effectiveGoal: resolution.effectiveGoal, constraints: resolution.userConstraints,
        deliverables: resolution.taskIntent.deliverables });
      const planScope = JSON.stringify({ goal: capturedPlan.goal, steps: capturedPlan.steps.map(step => ({
        objective: step.objective, requiredFacts: step.requiredFacts, criteria: step.successCriteria,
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
    const input: StepAssessmentInput = {
      runId: canonicalState.runId, planId: "scope-plan", canonicalState, attempt: 1, assessmentProfile: "result_judged",
      step: { id: "list", kind: "leaf", position: 0, status: "running", objective: expandedGoal,
        dependencies: [], skillIds: [], requiredCapabilities: [], requiredFacts: [], refinementState: "not_refinable",
        executionBinding: { schema: "agentloop.stepExecutionBinding/v1", requiredCapabilities: [], resolvedToolNames: [],
          evidenceProducers: [], sourceKinds: [], sideEffect: "none", evidenceKinds: [], targetIds: [] },
        successCriteria: [
          { id: "retirement-list", description: "列出退休场景完整材料清单。", source: "planner", verification: "model_judged", blocking: true },
          { id: "catalog-extras", description: "清单必须包括在职证明和意外险材料。", source: "planner", verification: "model_judged", blocking: true },
        ] },
      skills: [], evidence: {
        candidateOutput: "退休场景完整材料清单：退休审批表、养老金申领表、专家养老金报告、自付费方案告知书、离司签证单。",
        modelSteps: 1, toolCalls: [{ toolCallId: "configuration", toolName: "read_material_configuration", isError: false,
          result: JSON.stringify({ company_variant: "standard", scenarios: {
            retirement: { materials: ["退休审批表", "养老金申领表", "专家养老金报告", "自付费方案告知书", "离司签证单"] },
            employment_certificate: { materials: ["在职证明"] }, accident_insurance: { materials: ["意外险表单"] },
          } }) }],
      },
    };
    const result = await new ModelStepAssessor(model).assess(input);
    if (outputDirectory) {
      await mkdir(outputDirectory, { recursive: true });
      await writeFile(join(outputDirectory, `assessment-explicit-${explicitlyRequested}.json`), JSON.stringify({ userInput, result }, null, 2));
    }
    const extras = result.criteria.find(item => item.criterionId === "catalog-extras")!;
    assert.equal(result.approved, !explicitlyRequested);
    assert.equal(extras.blocking, explicitlyRequested);
    assert.equal(extras.satisfied, false);
  });
}
