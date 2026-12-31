import { conversationDecisionArguments } from "./runtime-test-helpers.ts";
import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import { conversationDecisionToolName } from "./runtime-test-helpers.ts";
import { builtinToolCapabilities } from "../src/planning/capability-catalog.ts";
import { readLoopStepFrame } from "./fixtures/prompt-context.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { AppDatabase } from "../src/storage/database.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { CanonicalRunStateRepository } from "../src/runtime/canonical-run-state-repository.ts";
import { PlanRepository } from "../src/planning/plan-repository.ts";
import { ModelRecoveryPlanner, type RecoveryPlannerInput } from "../src/runtime/recovery-planning.ts";
import type { PlanDraftV2Input } from "../src/planning/plan-draft.ts";
import { AppError } from "../src/shared/errors.ts";
import { approvingTestAssessor, singleStepTestPlanner, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

function replan(input: RecoveryPlannerInput, leaves: PlanDraftV2Input["leaves"]) {
  return new ModelRecoveryPlanner({ limits: TEST_MODEL_LIMITS, complete: async request => {
    assert.ok(request.tools.some(tool => tool.name === "submit_recovery_replan"));
    assert.equal(request.tools.some(tool => tool.name === "submit_plan_revision_assessment"), false);
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "replan", name: "submit_recovery_replan", arguments: {
      rationale: "Reconstruct remaining work from the current goal, committed Results and unresolved failure.", evidenceRefs: [],
      plan: { schema: "agentloop.planDraft/v2", leaves },
    } }] };
  } }).decide(input);
}
function delivery(input: RecoveryPlannerInput, key: string, capabilityIds: string[], results: string[] = [], objective = input.userInput) {
  return { key, objective, role: "produce" as const,
    targetIds: Object.values(input.canonicalState.targets).filter(target => target.status !== "accepted").map(target => target.targetId),
    execution: { kind: "capabilities" as const, capabilityIds },
    ...(results.length ? { inputs: results.map(id => ({ kind: "result" as const, id })) } : {}) };
}

for (const continuation of ["stop", "alternate", "alternate-with-hil"] as const) {
  test(`a blocked source follows the canonical Recovery chain with its failed Result: ${continuation}`, async t => {
    const root = await mkdtemp(join(tmpdir(), "blocked-source-recovery-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const database = new AppDatabase(":memory:");
    t.after(() => database.close());
    let primaryReads = 0, alternativeReads = 0, assessments = 0, recoveries = 0, reports = 0;
    let failureResultId = "", gapId = "";
    const capabilities = [{ id: "source.observe", category: "source_acquisition", sourceKinds: ["api"], producesEvidenceKinds: ["source_summary"] }];
    const source = { id: "authorized-source", transport: "api" as const };
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, assessmentMode: "advisory", database, workspaceRoot: root, skills: new SkillService(database), maxSteps: 16,
      compiledPlan: () => ({ plan: async task => {
        const plan = await singleStepTestPlanner().plan(task);
        return { ...plan, steps: plan.steps.map(step => ({ ...step, requiredCapabilities: ["source.observe", "conversation_delivery"],
          evidenceContract: { requiredKinds: ["source_summary" as const], caveatPolicy: "none" as const } })) };
      } }),
      tools: [{ name: "read_primary", description: "Read the primary endpoint", inputSchema: { type: "object" }, source, capabilities,
        executionMode: "parallel", replaySafe: true, parse: value => value,
        execute: async () => { primaryReads += 1; return { exitCode: 1, stdout: '{"status":"unavailable","phase":"source.read"}', stderr: "" }; } },
      ...(continuation !== "stop" ? [{ name: "read_alternate", description: "Read the authorized independent endpoint", inputSchema: { type: "object" }, source, capabilities,
        executionMode: "parallel" as const, replaySafe: true, parse: (value: unknown) => value,
        execute: async () => { alternativeReads += 1; return { total: 42,
          evidenceReceipt: { schema: "agentloop.toolEvidenceReceipt/v1", evidenceKinds: { satisfied: ["source_summary"], caveated: [], failed: [] } } }; } }] : [])],
      assessorFactory: () => ({ assess: async input => {
        assessments += 1;
        const assessment = await approvingTestAssessor().assess(input);
        if (alternativeReads > 0) return assessment;
        const failure = input.evidence.toolCalls.find(call => call.toolName === "read_primary")!;
        assert.ok(failure.resultRef, "the failed operation must be formally referenceable");
        failureResultId = failure.resultRef.resultId;
        return { ...assessment, approved: false, feedback: "The requested total is unobserved; the primary path is blocked.",
          criteria: assessment.criteria.map(criterion => ({ ...criterion, satisfied: false })),
          failedBoundary: { stepId: input.step.id, missingEvidenceKinds: ["source_summary" as const],
            violatedSkillRequirements: [], reusableEvidenceRefs: [failureResultId],
            suggestedRepairShape: "repair_leaf" as const, repairPrerequisite: "external_change" as const } };
      } }),
      recoveryPlannerFactory: () => ({ decide: async input => {
        recoveries += 1;
        assert.equal(input.failedBoundary?.repairPrerequisite, "external_change");
        assert.equal(input.canonicalGap?.repairPrerequisite, "external_change");
        gapId = input.canonicalGap!.id;
        assert.ok(input.actions?.some(action => action.resultRef === failureResultId
          && (action.metadata.toolOperationOutcome as any)?.status === "failed"));
        assert.equal(input.availableResults?.some(result => result.result.resultId === failureResultId), false);
        const stored = (await new CanonicalRunStateRepository(database).get(input.runId)).gaps.find(gap => gap.id === gapId)!;
        assert.equal(stored.repairPrerequisite, "external_change");
        const base = { actionId: input.action.id, expectedActionRevision: input.action.revision, evidenceRefs: [failureResultId] };
        if (continuation === "stop") return { ...base, decision: "fail" as const, rationale: "No authorized independent source is available; stop until conditions change." };
        return replan(input, [delivery(input, "alternate-source", ["source.observe", "conversation_delivery"])]);
      } }),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if ((request.runtimeContext?.content ?? "").includes("<runtime_failure_report>")) {
          reports += 1; assert.deepEqual(request.tools, []);
          return { content: "The requested total could not be read; the source remains unavailable.", finishReason: "stop", toolCalls: [] };
        }
        if (recoveries > 0) {
          if (continuation === "alternate-with-hil" && !JSON.stringify(request).includes("confirmed-scope")) {
            return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "ask-scope", name: "request_human_loop",
              arguments: { kind: "input", title: "Scope", prompt: "Which scope should the alternative use?",
                rationale: "The alternative endpoint needs a scope.", evidenceRefs: [], resume: { mode: "continue_step" },
                responseSchema: { type: "form", fields: [{ id: "scope", label: "Scope", valueType: "text", required: true }] } } }] };
          }
          if (alternativeReads === 0) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "alternate-read", name: "read_alternate", arguments: {} }] };
          return { content: "The total is 42 from the authorized independent endpoint.", finishReason: "stop", toolCalls: [] };
        }
        if (primaryReads === 0) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "primary-read", name: "read_primary", arguments: {} }] };
        return { content: "The source could not be read.", finishReason: "stop", toolCalls: [] };
      } }),
    });
    let run = await runs.execute("owner", "Read the total from the authorized source.");
    if (continuation === "alternate-with-hil") {
      assert.equal(run.status, "running");
      const question = await runs.currentHumanLoop("owner", run.id);
      assert.ok(question);
      const paused = await runs.events("owner", run.id);
      const waiting = paused.filter(e => e.type === "run.waiting_user");
      assert.equal(waiting.length, 1);
      assert.deepEqual(waiting[0].data.request, question);
      assert.equal(question.stepId, paused.filter(e => e.type === "plan.step.started").at(-1)!.data.stepId);
      assert.equal(paused.some(e => ["run.failed", "failure_report.started", "recovery.continuation_failed"].includes(e.type)), false);
      assert.equal(alternativeReads, 0);
      await runs.respondHumanLoop("owner", run.id, question.id, { scope: "confirmed-scope" }, question.revision);
      await runs.whenRunIdle(run.id);
      run = await runs.get("owner", run.id);
      assert.equal(await runs.currentHumanLoop("owner", run.id), undefined);
    }
    const events = await runs.events("owner", run.id);
    const diagnostic = JSON.stringify(events.filter(event => /failed|rejected/.test(event.type)).slice(-3));
    assert.equal(run.status, continuation === "stop" ? "failed" : "completed", diagnostic);
    assert.equal(events.filter(event => event.type === "recovery.proposal_attempt_started").length, 1);
    assert.equal(events.some(event => event.type === "recovery.proposal_rejected"), false);
    assert.equal(primaryReads, 1);
    assert.equal(alternativeReads, continuation === "stop" ? 0 : 1);
    assert.equal(assessments, continuation === "stop" ? 1 : 2);
    assert.equal(recoveries, 1);
    assert.equal(reports, continuation === "stop" ? 1 : 0);
    assert.ok(events.some(event => event.type === "candidate.repair_stopped"));
    const gap = (await new CanonicalRunStateRepository(database).get(run.id)).gaps.find(gap => gap.id === gapId)!;
    assert.equal(gap.status, continuation === "stop" ? "open" : "resolved");
    assert.equal(events.filter(event => event.type === "terminal.delivery_committed").length, continuation === "stop" ? 0 : 1);
    const plan = await new PlanRepository(database).getByRun(run.id);
    assert.equal(plan.steps.filter(step => !step.retiredAt).some(step => step.executionBinding.inputResultRefs?.some(ref => ref.resultId === failureResultId)), false,
      "a failed observation remains a Recovery diagnostic, not a successful data input");
  });
}

test("aa952fb7: successful repeated computations construct the file in current work without Recovery", async t => {
  const root = await mkdtemp(join(tmpdir(), "successful-receipt-recovery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const database = new AppDatabase(":memory:");
  t.after(() => database.close());
  const goal = "Compute the supplied value and deliver an HTML result document.";
  let computations = 0, recoveries = 0, wrote = false, selectedResultId = "";
  const runs = new RunService({ decisions: testDecisions, assessmentMode: "advisory", database, workspaceRoot: root, skills: new SkillService(database), maxSteps: 20,
    tools: [{ name: "computation_probe", description: "Compute a fixture value", effect: "write", executionMode: "exclusive", replaySafe: false,
      capabilities: [{ id: "computation_probe", category: "data_analysis", sourceKinds: [] }], source: { id: "fixture-computation" },
      inputSchema: { type: "object" }, parse: value => value, execute: async () => {
        computations++;
        return { exitCode: 0, signal: null, stdout: "EXACT_COMPUTED_VALUE=42", stderr: "", fileChanges: [], fileChangesTruncated: false, truncated: false,
          executionReceipt: { schema: "agentloop.commandExecutionReceipt/v1", startState: "started", completionState: "exited",
            effectScope: "unbounded", workspaceFileChanges: { coverage: "complete", count: 0 } } };
      } }], assessorFactory: approvingTestAssessor,
    recoveryPlannerFactory: () => ({ decide: async input => {
      recoveries++;
      assert.equal(computations, 2);
      assert.ok(input.failedBoundary?.reusableEvidenceRefs.length);
      const result = input.availableResults!.find(result => result.producer.toolName === "computation_probe")!;
      selectedResultId = result.result.resultId;
      return replan(input, [delivery(input, "construct-result", ["workspace_artifact_write"], [selectedResultId], goal)]);
    } }), modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      if (request.runId.startsWith("conversation-turn:")) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "resolve", name: conversationDecisionToolName(request), arguments: conversationDecisionArguments(request, {
        mode: "execute", relation: "new_goal", inputs: [], effectiveGoal: goal, evidenceStrategy: "none",
        capabilityIds: ["computation_probe"],
        userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
        taskIntent: { fileRequests: [{ targetId: "result", purpose: "Computed result document", requestQuote: goal, format: "html", kind: "html" }] },
      }) }] };
      if (request.phase === "planning") {
        assert.deepEqual(request.tools.map(tool => tool.name), ["select_methods", "request_planning_input", "request_work_graph", "report_unavailable_method"]);
        assert.match(request.runtimeContext!.content, /computation_probe/);
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "choose", name: "select_methods",
          arguments: { skillIds: [], capabilityIds: ["computation_probe"] } }] };
      }
      if (computations < 2) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `compute-${computations}`, name: "computation_probe", arguments: {} }] };
      if (!wrote) {
        assert.match(request.runtimeContext!.content, /EXACT_COMPUTED_VALUE=42/);
        assert.match(JSON.stringify(request), /EXACT_COMPUTED_VALUE=42/);
        wrote = true;
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "write-result", name: "computer_write_file", arguments: {
          path: "result.html", deliveryTargetId: "result", content: "<!doctype html><html><body><p>EXACT_COMPUTED_VALUE=42</p></body></html>",
        } }] };
      }
      return { content: "The result document reports the computed value 42.", finishReason: "stop", toolCalls: [] };
    } }),
  });
  const run = await runs.executeConversation("owner", goal, { allowDangerousTools: true });
  const events = await runs.events("owner", run.id);
  assert.equal(run.status, "completed", JSON.stringify(events.filter(event => /failed|rejected/.test(event.type)).slice(-3)));
  assert.equal(computations, 2);
  assert.equal(recoveries, 0);
  assert.equal(events.some(event => event.type === "execution.failure_observed"), false);
  assert.equal(events.some(event => event.type === "loop.limit_exceeded"), false);
  assert.equal(events.filter(event => event.type === "terminal.delivery_committed").length, 1);
  const workspace = events.find(event => event.type === "run.started")!.data.workspaceRoot as string;
  assert.match(await readFile(join(workspace, "result.html"), "utf8"), /EXACT_COMPUTED_VALUE=42/);
});

test("artifact repair stagnation creates one canonical Gap and Recovery completes a different construction plan", async t => {
  const root = await mkdtemp(join(tmpdir(), "artifact-repair-recovery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const database = new AppDatabase(":memory:");
  t.after(() => database.close());
  const goal = "Create an HTML training document from the supplied text: structured authoring preserves content.";
  const deliverables = [{ targetId: "training", purpose: "The HTML training document", expectedArtifactCount: 1,
    action: "create" as const, kind: "html" as const, surface: "workspace_artifact" as const }];
  const capabilities = ["workspace_artifact_write", "artifact_acceptance", "construction_probe"];
  let turns = 0, recoveries = 0, repaired = false, failureReports = 0;
  const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, assessmentMode: "advisory", database, workspaceRoot: root, skills: new SkillService(database), maxSteps: 64,
    tools: [{ name: "construction_probe", productionTargets: () => ["training"], effect: "write", description: "Probe artifact construction", inputSchema: { type: "object" },
      capabilities: [{ id: "construction_probe", category: "artifact_build" }], source: { id: "construction",  },
      executionMode: "exclusive", replaySafe: false, parse: value => value,
      // Model a completed, observed construction failure. A thrown post-effect transport
      // failure would instead be unknown and must never enter this local retry scenario.
      execute: async () => ({ exitCode: 1, stderr: `unrepaired construction error ${turns}`,
        executionReceipt: { schema: "agentloop.commandExecutionReceipt/v1", startState: "started", completionState: "exited",
          effectScope: "workspace", workspaceFileChanges: { coverage: "complete", changes: [] } } }) }],
    compiledPlan: () => ({ plan: async () => ({ goal, selectedSkillIds: [], steps: [{ id: "training", objective: goal,
      dependencies: [], skillIds: [], requiredCapabilities: capabilities, targetIds: ["training"],
      successCriteria: [{ id: "training-created", description: "Deliver an openable HTML document preserving the supplied text.", source: "task" }] }] }) }),
    assessorFactory: approvingTestAssessor,
    recoveryPlannerFactory: () => ({ decide: async input => {
      recoveries += 1;
      assert.ok(input.canonicalGap);
      assert.equal(input.action.metadata?.localRepairExhausted, true);
      assert.ok(input.events.some(event => event.type === "execution.failure_observed"
        && event.data.decision === "review_stalled_work"), "the ordinary failure budget still protects a repeatedly failing production route");
      assert.ok(input.events.some(event => event.type === "tool.completed" && event.data.toolName === "computer_write_file" && event.data.resultRef));
      return replan(input, [delivery(input, "direct-construction", ["workspace_artifact_write"], [], goal)]);
    } }),
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      if (request.runId.startsWith("conversation-turn:")) return { content: "", finishReason: "tool_calls", toolCalls: [{
        id: "resolve", name: conversationDecisionToolName(request), arguments: conversationDecisionArguments(request, { mode: "execute", relation: "new_goal", inputs: [],
          effectiveGoal: goal, evidenceStrategy: "none", userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
          taskIntent: { fileRequests: deliverables.map(({ targetId, purpose, kind }) => ({ targetId, purpose, requestQuote: goal, kind, format: "html" })) } }),
      }] };
      if ((request.runtimeContext?.content ?? "").includes("<runtime_failure_report>")) {
        failureReports += 1;
        return { content: "Construction failed.", finishReason: "stop", toolCalls: [] };
      }
      if (recoveries > 0) {
        if (!repaired) {
          repaired = true;
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "direct-write", name: "computer_write_file",
            arguments: { path: "training.html", deliveryTargetId: "training", content: "<!doctype html><html><meta charset='utf-8'><title>Training</title><body><h1>Training</h1><p>Structured authoring preserves content.</p></body></html>" } }] };
        }
        return { content: "The HTML training document is ready.", finishReason: "stop", toolCalls: [] };
      }
      turns += 1;
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `repair-${turns}`,
        name: turns % 3 === 1 ? "construction_probe" : "computer_write_file",
        arguments: turns % 3 === 1 ? { revision: turns } : { path: "source.json", mode: turns === 2 ? "create" : "overwrite", content: JSON.stringify({ variant: turns }) } }] };
    } }),
  });
  const run = await runs.executeConversation("owner", goal, { allowDangerousTools: true });
  const events = await runs.events("owner", run.id);
  assert.equal(run.status, "completed", JSON.stringify(events.filter(event => /failed|rejected/.test(event.type)).slice(-3)));
  assert.equal(recoveries, 1);
  assert.equal(turns, 16, "The sixth actual production failure stops the route, support files cannot reset it");
  assert.equal(failureReports, 0, "Successful Recovery must not generate a premature failure report");
  const runWorkspace = events.find(event => event.type === "run.started")!.data.workspaceRoot as string;
  assert.ok((await readFile(join(runWorkspace, "source.json"), "utf8")).includes('"variant":15'));
  const state = await new CanonicalRunStateRepository(database).get(run.id);
  assert.equal(state.gaps.filter(gap => gap.stepId !== undefined).length, 1);
  assert.ok(state.gaps.every(gap => gap.status === "resolved"));
  assert.equal(events.some(event => event.type === "loop.limit_exceeded"), false);
  assert.equal(events.filter(event => event.type === "terminal.delivery_committed").length, 1);
});

for (const finish of ["complete", "stop"] as const) {
  test(`revised prerequisites permit Assessment, semantic rejection with injected Result evidence persists the shared Gap, and recovery can ${finish}`, async () => {
    const database = new AppDatabase(":memory:");
    let gapId = "";
    let recoveries = 0;
    let observations = 0;
    let candidates = 0;
    let factCandidateReady = false;
    let dependencyResultId = "";
    let reports = 0;
    try {
      const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, assessmentMode: "advisory", database, skills: new SkillService(database), maxSteps: 6,
        compiledPlan: singleStepTestPlanner,
        tools: [{ name: "observe_total", description: "Observe an immutable total", inputSchema: { type: "object" },
          capabilities: [{ id: "totals.observe", category: "source_acquisition",
            sourceKinds: ["api"], producesEvidenceKinds: ["source_summary"] }], source: { id: "totals", transport: "api",  },
          executionMode: "parallel", replaySafe: true, parse: value => value,
          execute: async () => ({ total: 42, observation: ++observations,
            evidenceReceipt: { schema: "agentloop.toolEvidenceReceipt/v1",
              evidenceKinds: { satisfied: ["source_summary"], caveated: [], failed: [] } } }) }],
        assessorFactory: () => ({ assess: async input => {
          const approved = await approvingTestAssessor().assess(input);
          if (input.step.objective === "Explain the supplied total.") return { ...approved, approved: false,
            criteria: approved.criteria.map(criterion => ({ ...criterion, satisfied: false })),
            feedback: "The draft does not explain the supplied total=42.",
            failedBoundary: { stepId: input.step.id, suggestedRepairShape: "repair_leaf" as const,
              missingEvidenceKinds: [], violatedSkillRequirements: [], reusableEvidenceRefs: input.evidence.boundResultEvidence!.entries.map(e => e.result.resultId) } };
          if (recoveries > 0) return approved;
          return { ...approved, approved: false,
            criteria: approved.criteria.map(criterion => ({ ...criterion, satisfied: false })),
            feedback: "The observed total and final explanation are missing.",
            failedBoundary: { stepId: input.step.id, suggestedRepairShape: "revise_plan" as const,
              missingEvidenceKinds: ["explicit_caveats"], violatedSkillRequirements: [], reusableEvidenceRefs: [] } };
        } }),
        recoveryPlannerFactory: () => ({ decide: async input => {
          recoveries += 1;
          assert.ok(input.canonicalGap);
          gapId ||= input.canonicalGap.id;
          assert.equal(input.canonicalGap.id, gapId, "new rejection must retain the shared Gap identity and budget");
          const state = await new CanonicalRunStateRepository(database).get(input.canonicalState!.runId);
          const storedGap = state.gaps.find(gap => gap.id === gapId)!;
          assert.equal(storedGap.stepId, input.failedBoundary!.stepId);
          assert.equal(storedGap.status, "open");
          if (recoveries === 1) return replan(input, [
            { key: "facts", objective: "Observe and publish the total only. Do not perform downstream delivery.",
              role: "fact_acquisition", targetIds: [], execution: { kind: "capabilities", capabilityIds: ["totals.observe"] } },
            { ...delivery(input, "answer", ["conversation_delivery"], [], "Explain the supplied total."), dependsOn: ["facts"] },
          ]);
          assert.equal(recoveries, 2, "the shared recovery budget remains bounded");
          assert.equal(storedGap.repairAttempts, 1);
          assert.deepEqual(storedGap.reusableEvidenceRefs, [dependencyResultId]);
          if (finish === "stop") return { actionId: input.action.id, expectedActionRevision: input.action.revision,
            decision: "fail" as const, rationale: "Stop after the bounded dependency-consumption repair.", evidenceRefs: [dependencyResultId] };
          return replan(input, [delivery(input, "read-answer", ["conversation_delivery"], [dependencyResultId], "Read and explain the committed total.")]);
        } }),
        modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
          const context = request.runtimeContext?.content ?? "";
          if (context.includes("<runtime_failure_report>")) {
            reports += 1;
            assert.deepEqual(request.tools, []);
            assert.match(context, /agentloop.failureReportContext\/v1/);
            assert.match(context, /facts-total=42/);
            assert.match(JSON.stringify(request.messages), /observe_total/);
            return { content: "已取得总额42，最终解释尚未完成。", finishReason: "stop", toolCalls: [] };
          }
          const frame = readLoopStepFrame(context)!;
          const stepId = frame.currentDecisionView.identity.stepId;
          const step = (await new PlanRepository(database).getByRun(request.runId)).steps.find(step => step.id === stepId)!;
          if (recoveries === 0) return { content: "Initial incomplete result", finishReason: "stop", toolCalls: [] };
          if (step.role === "fact_acquisition") {
            assert.equal(Object.hasOwn(frame.currentDecisionView!, "nextAction"), false);
            assert.ok((await new CanonicalRunStateRepository(database).get(request.runId)).gaps.some(gap => gap.id === gapId && gap.status === "open"),
              "the unresolved goal Gap persists without imposing its old local criteria on the new source leaf");
            if (observations === 0) {
              assert.match(JSON.stringify(request.messages), /Continue only the current admitted Step's objective/);
              assert.doesNotMatch(JSON.stringify(request.messages), /Initial incomplete result/);
              assert.equal(observations, 0);
              return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "observe", name: "observe_total", arguments: {} }] };
            }
            assert.equal(frame.mode, "current_to_next", "receipt readiness must not force source-stage convergence");
            assert.equal(frame.currentDecisionView.candidateReadiness.readyForAssessment, true);
            factCandidateReady = true;
            return { content: "facts-total=42", finishReason: "stop", toolCalls: [] };
          }
          dependencyResultId = context.match(/"resultId":"(rr_[0-9a-f-]{36})"/)![1]!;
          if (step.objective === "Explain the supplied total.") return { content: `Unread dependency draft ${++candidates}`, finishReason: "stop", toolCalls: [] };
          assert.equal(step.objective, "Read and explain the committed total.");
          if (!request.messages.some(message => message.role === "tool" && message.name === "read_result")) {
            return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "consume", name: "read_result", arguments: { resultId: dependencyResultId } }] };
          }
          return { content: "Observed total is 42.", finishReason: "stop", toolCalls: [] };
        } }),
      });
      const run = await runs.execute("owner", "Observe the total and explain it.");
      const diagnostic = JSON.stringify((await runs.events("owner", run.id)).filter(event => /failed|rejected|recovery/.test(event.type)).slice(-4));
      assert.equal(run.status, finish === "complete" ? "completed" : "failed", diagnostic);
      assert.equal(observations, 1, diagnostic);
      assert.equal(recoveries, 2);
      assert.equal(factCandidateReady, true);
      assert.equal(reports, finish === "stop" ? 1 : 0);
      const state = await new CanonicalRunStateRepository(database).get(run.id);
      const gaps = state.gaps.filter(gap => gap.stepId !== undefined);
      assert.equal(gaps.length, 1);
      assert.equal(gaps[0].id, gapId);
      assert.equal(gaps[0].status, finish === "complete" ? "resolved" : "open");
      const plan = await new PlanRepository(database).getByRun(run.id);
      const unread = (await new PlanRepository(database).assessments(plan.id)).filter(assessment => assessment.feedback === "The draft does not explain the supplied total=42.");
      assert.ok(unread.length > 0);
      assert.ok(unread.every(assessment => assessment.boundResultAssessment?.evidence.origin === "assessment_evidence" && assessment.failedBoundary?.suggestedRepairShape === "repair_leaf"));
      const events = await runs.events("owner", run.id);
      assert.equal(events.some(event => event.type === "run.failed" && event.data.code === "CONFLICT"), false);
      assert.equal(events.filter(event => event.type === "terminal.delivery_committed").length, finish === "complete" ? 1 : 0);
    } finally { database.close(); }
  });
}

test("a recovery exception reports later committed receipts rather than the original leaf's stale draft", async () => {
  const database = new AppDatabase(":memory:");
  let observations = 0;
  let reports = 0;
  try {
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, assessmentMode: "advisory", database, skills: new SkillService(database), compiledPlan: singleStepTestPlanner,
      tools: [{ name: "observe_artifact", capabilities: builtinToolCapabilities("custom_tool_call"), description: "Observe current artifact checks", inputSchema: { type: "object" },
        executionMode: "parallel", replaySafe: true, parse: value => value,
        execute: async () => { observations += 1; return { artifact: { path: "result.png", bytes: 143656 }, verdict: "accepted", marker: "LATEST_ACCEPTED_ARTIFACT" }; } }],
      assessorFactory: () => ({ assess: async input => {
        const approved = await approvingTestAssessor().assess(input);
        return { ...approved, approved: false, criteria: approved.criteria.map(criterion => ({ ...criterion, satisfied: false })),
          feedback: "No artifact observation yet", failedBoundary: { stepId: input.step.id, missingEvidenceKinds: [],
            violatedSkillRequirements: [], reusableEvidenceRefs: [], suggestedRepairShape: "revise_plan" as const } };
      } }),
      recoveryPlannerFactory: () => ({ decide: async input => replan(input, [delivery(input, "observe-current", ["custom_tool_call", "conversation_delivery"])]) }),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        const context = request.runtimeContext?.content ?? "";
        if (context.includes("<runtime_failure_report>")) {
          reports += 1;
          assert.deepEqual(request.tools, []);
          assert.match(context, /agentloop.failureReportContext\/v1/);
          assert.match(JSON.stringify(request.messages), /LATEST_ACCEPTED_ARTIFACT/);
          assert.match(context, /recovery.continuation_failed/);
          assert.match(context, /Recovery provider failed after the committed observation/);
          assert.match(JSON.stringify(request.messages), /143656/);
          return { content: "图片已生成且检查通过，后续处理失败，尚未完成交付。", finishReason: "stop", toolCalls: [] };
        }
        const frame = readLoopStepFrame(context)!;
        const repairing = frame.currentDecisionView.currentGap.repairInProgressGapIds.length > 0;
        if (!repairing) return { content: "Old incomplete draft", finishReason: "stop", toolCalls: [] };
        if (observations === 0) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "latest", name: "observe_artifact", arguments: {} }] };
        throw new AppError("MODEL_ERROR", "Recovery provider failed after the committed observation", 502);
      } }),
    });
    const run = await runs.execute("owner", "Produce the result.");
    assert.equal(run.status, "failed");
    assert.equal(run.errorCode, "MODEL_ERROR");
    assert.equal(run.output, "图片已生成且检查通过，后续处理失败，尚未完成交付。");
    assert.equal(reports, 1);
    const events = await runs.events("owner", run.id);
    assert.equal(events.filter(event => event.type === "failure_report.generated").length, 1);
    assert.equal(events.some(event => event.type === "terminal.delivery_committed"), false);
  } finally { database.close(); }
});

test("repeated prepare rejection enters canonical Recovery with prior Results and ordered evidence", async t => {
  const root = await mkdtemp(join(tmpdir(), "prepare-rejection-recovery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const database = new AppDatabase(":memory:");
  let contextReads = 0;
  let malformedQueries = 0;
  let correctedQueries = 0;
  let recoveries = 0;
  let contextResultId = "";
  try {
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, assessmentMode: "advisory",
      database,
      workspaceRoot: root,
      skills: new SkillService(database),
      maxSteps: 12,
      compiledPlan: singleStepTestPlanner,
      assessorFactory: approvingTestAssessor,
      tools: [
        {
          name: "read_context", capabilities: builtinToolCapabilities("custom_tool_call"),
          description: "Read reusable query context",
          inputSchema: { type: "object", additionalProperties: false },
          executionMode: "parallel",
          replaySafe: true,
          parse: value => value,
          execute: async () => {
            contextReads += 1;
            return { organization: "BWSS", period: "202601-202610" };
          },
        },
        {
          name: "query_data", capabilities: builtinToolCapabilities("external_api_call"),
          description: "Run the admitted report query",
          inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["command"],
            properties: { command: { type: "string", minLength: 1 } },
          },
          executionMode: "parallel",
          replaySafe: true,
          parse: value => {
            const command = typeof value === "object" && value !== null && "command" in value
              ? (value as { command?: unknown }).command : undefined;
            if (typeof command !== "string" || command.length === 0) {
              throw new AppError("BAD_REQUEST", "Invalid arguments for query_data: command must be a string", 400);
            }
            return { command };
          },
          execute: async input => {
            correctedQueries += 1;
            assert.equal(input.command, "python3");
            return { rows: 10, status: "ok" };
          },
        },
      ],
      recoveryPlannerFactory: () => ({ decide: async input => {
        recoveries += 1;
        assert.equal(input.action.metadata?.localRepairExhausted, true);
        assert.equal(input.failedBoundary?.repairPrerequisite, "existing_evidence");
        assert.equal(input.failedBoundary?.unmetCriteria?.[0]?.criterionId, "valid_tool_invocation");
        assert.equal(input.failedBoundary?.unmetCriteria?.[0]?.contractIssue,
          "The required operation never executed because its arguments failed Tool schema validation.");
        const rejectedCallIds = input.failedBoundary?.unmetCriteria?.[0]?.evidenceRefs ?? [];
        assert.equal(rejectedCallIds.length, 2);
        const prior = input.availableResults?.find(result => result.producer.toolName === "read_context");
        assert.ok(prior, "Recovery must receive the committed pre-failure Result");
        contextResultId = prior.result.resultId;
        const timeline = input.evidenceTimeline ?? [];
        assert.deepEqual([...timeline.map(event => event.seq)].sort((a, b) => a - b), timeline.map(event => event.seq));
        assert.ok(timeline.some(event => event.toolCallId === "context-read" && event.type === "tool.completed"));
        assert.deepEqual(
          timeline.filter(event => event.type === "tool.rejected").map(event => event.toolCallId),
          rejectedCallIds,
        );
        return replan(input, [delivery(input, "query-repair", ["external_api_call", "custom_tool_call", "conversation_delivery"], [contextResultId])]);
      } }),
      modelFactory: () => ({
        limits: TEST_MODEL_LIMITS,
        complete: async request => {
          if (recoveries > 0) {
            if (!request.messages.some(message => message.role === "tool" && message.name === "read_result" && !message.isError)) {
              return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "consume-context", name: "read_result", arguments: { resultId: contextResultId } }] };
            }
            if (correctedQueries === 0) {
              return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "corrected-query", name: "query_data", arguments: { command: "python3" } }] };
            }
            return { content: "Query completed from the preserved context.", finishReason: "stop", toolCalls: [] };
          }
          if (!request.messages.some(message => message.role === "tool" && message.name === "read_context" && !message.isError)) {
            return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "context-read", name: "read_context", arguments: {} }] };
          }
          malformedQueries += 1;
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `malformed-query-${malformedQueries}`, name: "query_data", arguments: {} }] };
        },
      }),
    });

    const run = await runs.execute("owner", "Read the context and run the report query.");
    const events = await runs.events("owner", run.id);
    assert.equal(run.status, "completed", JSON.stringify(events.filter(event => /failed|rejected|recovery/.test(event.type))));
    assert.equal(contextReads, 1);
    assert.equal(malformedQueries, 2);
    assert.equal(correctedQueries, 1);
    assert.equal(recoveries, 1);
    assert.equal(events.some(event => event.type === "execution.diagnostic_recorded"), true);
    assert.equal(events.some(event => event.type === "loop.limit_exceeded"), false);
    assert.equal(events.filter(event => event.type === "terminal.delivery_committed").length, 1);
  } finally {
    database.close();
  }
});
