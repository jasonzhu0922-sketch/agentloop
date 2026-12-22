import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppDatabase } from "../src/storage/database.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { RuntimeActionRepository } from "../src/runtime/runtime-action-repository.ts";
import { ModelRecoveryPlanner } from "../src/runtime/recovery-planning.ts";
import { approvingTestAssessor, singleStepTestPlanner, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

const cases = JSON.parse(await readFile(new URL("./fixtures/calculation-recovery-cases.json", import.meta.url), "utf8"));
for (const sample of cases) {
  test(`${sample.runPrefix}: recorded operation failure retains the executor's actual effect boundary`, () => {
    assert.equal(sample.executionReceipt.effectScope, "unbounded");
    assert.deepEqual(sample.fileChanges, []);
    assert.equal(sample.executionReceipt.workspaceFileChanges.count, 0);
    assert.equal(sample.exitCode, 1);
    assert.match(sample.stderr, sample.runPrefix === "f737f253" ? /ZeroDivisionError/ : /ValueError: min/);
  });
  for (const boundary of ["recorded-unbounded", "accounted-workspace", "not-started"] as const) {
    test(`${sample.runPrefix}: ${boundary} calculation failure preserves Results through independent business assessment and formal delivery`, async t => {
      const root = await mkdtemp(join(tmpdir(), "calculation-recovery-"));
      t.after(() => rm(root, { recursive: true, force: true }));
      const database = new AppDatabase(":memory:");
      t.after(() => database.close());
      let reads = 0, calculations = 0, recoveries = 0, assessments = 0, selectedResultId = "";
      const unbounded = boundary === "recorded-unbounded";
      const goal = "Compare the supplied group totals and explain their difference using the existing observation.";
      const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, workspaceRoot: root, skills: new SkillService(database), assessmentMode: "advisory", maxSteps: 16,
        compiledPlan: () => ({ plan: async task => {
          const plan = await singleStepTestPlanner().plan(task);
          return { ...plan, steps: plan.steps.map(step => ({ ...step, requiredCapabilities: ["comparison", "conversation_delivery"] })) };
        } }),
        tools: [
          { name: "observe_totals", description: "Read the supplied totals", inputSchema: { type: "object" }, replaySafe: true,
            executionMode: "parallel", capabilities: [{ id: "comparison", category: "data_analysis" }], parse: value => value,
            execute: async () => { reads++; return { first: 80, second: 60, difference: 20 }; } },
          { name: "calculate_probe", description: "Calculate a comparison", effect: "write", inputSchema: { type: "object" },
            replaySafe: false, executionMode: "exclusive", capabilities: [{ id: "comparison", category: "data_analysis" }], parse: value => value,
            execute: async () => { calculations++; return { exitCode: sample.exitCode, stderr: sample.stderr, fileChanges: sample.fileChanges,
              executionReceipt: boundary === "not-started" ? { ...sample.executionReceipt, startState: "not_started", completionState: "not_started", effectScope: "none" }
                : { ...sample.executionReceipt, effectScope: unbounded ? "unbounded" : "workspace" } }; } },
        ],
        assessorFactory: () => ({ assess: async input => {
          assessments++;
          const accepted = await approvingTestAssessor().assess(input);
          if (recoveries) {
            assert.equal(reads, 1);
            assert.equal(calculations, 1);
            assert.ok(JSON.stringify(input).includes(selectedResultId));
            assert.match(JSON.stringify(input), /difference[\\"\s:]+20/);
            return accepted;
          }
          return { ...accepted, approved: false, feedback: "The observation is available, but the candidate does not explain the group difference.",
            criteria: accepted.criteria.map(criterion => ({ ...criterion, satisfied: false })),
            failedBoundary: { stepId: input.step.id, missingEvidenceKinds: [], violatedSkillRequirements: [], reusableEvidenceRefs: [],
              suggestedRepairShape: "repair_leaf" as const } };
        } }),
        recoveryPlannerFactory: () => ({ decide: async input => {
          recoveries++;
          const result = input.availableResults!.find(result => result.producer.toolName === "observe_totals")!;
          assert.ok(result);
          assert.equal(input.availableResults!.some(result => result.producer.toolName === "calculate_probe"), false);
          const failed = input.actions!.find(action => action.metadata.toolName === "calculate_probe")!;
          assert.equal(failed.state, "failed");
          assert.equal((failed.metadata.toolOperationOutcome as any).status, "failed");
          selectedResultId = result.result.resultId;
          return new ModelRecoveryPlanner({ limits: TEST_MODEL_LIMITS, complete: async () => ({ content: "", finishReason: "tool_calls", toolCalls: [{
            id: "replan", name: "submit_recovery_replan", arguments: { rationale: "Use the committed observation to explain the difference without repeating the failed calculation.", evidenceRefs: [selectedResultId],
              plan: { schema: "agentloop.planDraft/v2", leaves: [{ key: "explain", objective: goal, role: "produce",
                targetIds: Object.values(input.canonicalState.targets).map(target => target.targetId), execution: { kind: "conversation" },
                inputs: [{ kind: "result", id: selectedResultId }] }] } },
          }] }) }).decide(input);
        } }),
        modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
          if ((request.runtimeContext?.content ?? "").includes("<runtime_failure_report>")) return { content: "Calculation failed.", finishReason: "stop", toolCalls: [] };
          if (!reads) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "read", name: "observe_totals", arguments: {} }] };
          if (!calculations) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "calc", name: "calculate_probe", arguments: {} }] };
          if (recoveries) {
            assert.ok(request.runtimeContext?.resultBindings?.some(binding => binding.result.resultId === selectedResultId));
            assert.match(request.runtimeContext!.content, /difference[\\"\s:]+20/);
          }
          return { content: recoveries ? "Group A is 80 and group B is 60; the difference is 20." : "The calculation failed; no comparison yet.", finishReason: "stop", toolCalls: [] };
        } }),
      });
      const run = await runs.execute("owner", goal, { allowDangerousTools: true });
      const events = await runs.events("owner", run.id);
      assert.equal(run.status, "completed", JSON.stringify(events.filter(event => /failed|rejected/.test(event.type)).slice(-4)));
      assert.equal(reads, 1); assert.equal(calculations, 1);
      assert.equal(recoveries, 1);
      assert.equal(assessments, 2);
      assert.equal(events.filter(event => event.type === "terminal.delivery_committed").length, 1);
      const action = (await new RuntimeActionRepository(database).list(run.id)).find(action => action.metadata.toolName === "calculate_probe")!;
      assert.equal(action.state, "failed");
      assert.equal((action.metadata.toolOperationOutcome as any)?.status, "failed", "a failed calculation is never successful business evidence");
      assert.equal(events.filter(event => event.type === "recovery.proposal_attempt_started").length, 1);
      assert.equal(events.some(event => event.type === "recovery.proposal_rejected"), false);

    });
  }
}

for (const sample of cases) test(`${sample.runPrefix}: missing business inputs stop Recovery once with an actionable gap`, async t => {
  const root = await mkdtemp(join(tmpdir(), "calculation-gap-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const database = new AppDatabase(":memory:"); t.after(() => database.close());
  let calculations = 0, recoveries = 0, assessments = 0;
  const missing = "Cannot calculate the requested subgroup minimum: no numeric observations are available for that subgroup. Supply subgroup records or change the requested comparison scope.";
  const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, workspaceRoot: root, skills: new SkillService(database), assessmentMode: "advisory", maxSteps: 12,
    compiledPlan: () => ({ plan: async task => {
      const plan = await singleStepTestPlanner().plan(task);
      return { ...plan, steps: plan.steps.map(step => ({ ...step, requiredCapabilities: ["subgroup_calculation", "conversation_delivery"] })) };
    } }),
    tools: [{ name: "subgroup_calculation", description: "Calculate the selected subgroup", inputSchema: { type: "object" }, executionMode: "exclusive",
      capabilities: [{ id: "subgroup_calculation", category: "data_analysis" }], parse: value => value,
      execute: async () => { calculations++; return { exitCode: sample.exitCode, stderr: sample.stderr, executionReceipt: sample.executionReceipt, fileChanges: [] }; } }],
    assessorFactory: () => ({ assess: async input => {
      assessments++;
      const assessment = await approvingTestAssessor().assess(input);
      return { ...assessment, approved: false, feedback: missing,
        criteria: assessment.criteria.map(criterion => ({ ...criterion, satisfied: false })),
        failedBoundary: { stepId: input.step.id, missingEvidenceKinds: [], violatedSkillRequirements: [], reusableEvidenceRefs: [], suggestedRepairShape: "repair_leaf" as const } };
    } }),
    recoveryPlannerFactory: () => ({ decide: async input => {
      recoveries++;
      assert.equal(input.availableResults!.some(result => result.producer.toolName === "subgroup_calculation"), false);
      assert.ok(input.actions!.some(action => action.metadata.toolName === "subgroup_calculation" && action.state === "failed"));
      return { actionId: input.action.id, expectedActionRevision: input.action.revision, decision: "fail", rationale: missing, evidenceRefs: [] };
    } }),
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async () => calculations === 0
      ? { content: "", finishReason: "tool_calls", toolCalls: [{ id: "calculate", name: "subgroup_calculation", arguments: {} }] }
      : { content: missing, finishReason: "stop", toolCalls: [] } }),
  });
  const run = await runs.execute("owner", "Report the exact minimum for the requested subgroup; report missing observations instead of inventing values.", { allowDangerousTools: true });
  const events = await runs.events("owner", run.id);
  assert.equal(run.status, "failed");
  assert.equal(calculations, 1); assert.equal(assessments, 1); assert.equal(recoveries, 1);
  assert.equal(events.filter(event => event.type === "recovery.proposal_attempt_started").length, 1);
  assert.equal(events.filter(event => event.type === "recovery.decision_submitted" && event.data.decision === "revise_plan").length, 0);
  assert.equal(events.filter(event => event.type === "terminal.delivery_committed").length, 0);
  assert.ok(events.some(event => event.type === "run.failed" && event.data.message === missing));
});
