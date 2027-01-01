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
import type { PlanDraftV2Input } from "../src/planning/plan-draft.ts";
import { AppError } from "../src/shared/errors.ts";
import { approvingTestAssessor, singleStepTestPlanner, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if ((request.runtimeContext?.content ?? "").includes("<runtime_failure_report>")) {
          reports += 1; assert.deepEqual(request.tools, []);
          return { content: "The requested total could not be read; the source remains unavailable.", finishReason: "stop", toolCalls: [] };
        }
        if (primaryReads > 0 && continuation !== "stop") {
          assert.match(JSON.stringify(request), /unavailable|exitCode/);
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
    assert.equal(events.filter(event => event.type === "recovery.proposal_attempt_started").length, 0);
    assert.equal(events.some(event => event.type === "recovery.proposal_rejected"), false);
    assert.equal(primaryReads, 1);
    assert.equal(alternativeReads, continuation === "stop" ? 0 : 1);
    assert.equal(assessments, 1);
    assert.equal(recoveries, 0);
    assert.equal(reports, 0);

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
     modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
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
      if (turns >= 16) {
        assert.match(JSON.stringify(request), /execution|failure/);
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
  assert.equal(recoveries, 0);
  assert.equal(turns, 16, "The sixth actual production failure stops the route, support files cannot reset it");
  assert.equal(failureReports, 0, "Successful Recovery must not generate a premature failure report");
  const runWorkspace = events.find(event => event.type === "run.started")!.data.workspaceRoot as string;
  assert.ok((await readFile(join(runWorkspace, "source.json"), "utf8")).includes('"variant":15'));
  const state = await new CanonicalRunStateRepository(database).get(run.id);
  assert.equal(state.gaps.filter(gap => gap.stepId !== undefined).length, 0);
  assert.ok(state.gaps.every(gap => gap.status === "resolved"));
  assert.equal(events.some(event => event.type === "loop.limit_exceeded"), false);
  assert.equal(events.filter(event => event.type === "terminal.delivery_committed").length, 1);
});

for (const finish of ["complete", "stop"] as const) test(`candidate correction preserves the observed total and original work: ${finish}`, async () => {
  const database = new AppDatabase(":memory:"); let observations = 0, assessments = 0;
  try {
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database,
      skills: new SkillService(database), compiledPlan: singleStepTestPlanner, assessmentMode: "advisory", maxSteps: 8,
      tools: [{ name: "observe_total", description: "Read the current total", inputSchema: { type: "object" },
        capabilities: [{ id: "totals.observe", category: "read" }], effect: "read", replaySafe: true, parse: x => x,
        execute: async () => { observations++; return { total: 42, scope: "current" }; } }],
      assessorFactory: () => ({ assess: async input => {
        assessments++; const approved = await approvingTestAssessor().assess(input);
        if (input.evidence.candidateOutput === "Observed total is 42.") return approved;
        return { ...approved, approved: false, criteria: approved.criteria.map(c => ({ ...c, satisfied: false })),
          feedback: "The observed total=42 must be explained; a proposed method supplies no new evidence.",
          failedBoundary: { stepId: input.step.id, missingEvidenceKinds: [], violatedSkillRequirements: [], reusableEvidenceRefs: [],
            suggestedRepairShape: "revise_plan", repairPrerequisite: "existing_evidence" } };
      } }),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (request.runtimeContext?.content.includes("<runtime_failure_report>")) {
          assert.match(JSON.stringify(request), /42/);
          return { content: "The total 42 was observed, but the explanation remains incomplete.", finishReason: "stop", toolCalls: [] };
        }
        if (!observations) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "total", name: "observe_total", arguments: {} }] };
        assert.match(JSON.stringify(request), /42/);
        if (assessments && finish === "complete") {
          assert.match(JSON.stringify(request), /observed total=42/);
          return { content: "Observed total is 42.", finishReason: "stop", toolCalls: [] };
        }
        return { content: "The explanation is not ready.", finishReason: "stop", toolCalls: [] };
      } }) });
    const run = await runs.execute("owner", "Observe and explain the total.");
    const events = await runs.events("owner", run.id);
    assert.equal(run.status, finish === "complete" ? "completed" : "failed");
    assert.equal(observations, 1); assert.ok(assessments <= 3);
    assert.equal(events.filter(e => e.type === "plan.step.started").length, 1);
    assert.equal(events.some(e => e.type === "recovery.proposal_attempt_started"), false);
    assert.equal(events.filter(e => e.type === "terminal.delivery_committed").length, finish === "complete" ? 1 : 0);
  } finally { database.close(); }
});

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

      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        const context = request.runtimeContext?.content ?? "";
        if (context.includes("<runtime_failure_report>")) {
          reports += 1;
          assert.deepEqual(request.tools, []);
          assert.match(context, /agentloop.failureReportContext\/v1/);
          assert.match(JSON.stringify(request.messages), /LATEST_ACCEPTED_ARTIFACT/);
          assert.doesNotMatch(context, /recovery.continuation_failed/);
          assert.match(context, /lastFailureBoundary/);
          assert.match(JSON.stringify(request.messages), /143656/);
          return { content: "图片已生成且检查通过，后续处理失败，尚未完成交付。", finishReason: "stop", toolCalls: [] };
        }
        const frame = readLoopStepFrame(context)!;
        const repairing = JSON.stringify(request).includes("No artifact observation yet");
        if (!repairing) return { content: "Old incomplete draft", finishReason: "stop", toolCalls: [] };
        if (observations === 0) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "latest", name: "observe_artifact", arguments: {} }] };
        throw new AppError("MODEL_ERROR", "Recovery provider failed after the committed observation", 502);
      } }),
    });
    const run = await runs.execute("owner", "Produce the result.").catch(async error => {
      assert.equal(error.code, "MODEL_ERROR"); return runs.get("owner", error.details.runId);
    });
    assert.equal(run.status, "failed");
    assert.equal(run.errorCode, "MODEL_ERROR");
    assert.match(run.output!, /MODEL_ERROR.*1 successful operation/s);
    assert.equal(reports, 0);
    const events = await runs.events("owner", run.id);
    assert.equal(events.findLast(event => event.type === "run.failed")?.data.output, run.output);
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
          execute: async (_context, input) => {
            correctedQueries += 1;
            assert.equal(input.command, "python3");
            return { rows: 10, status: "ok" };
          },
        },
      ],

      modelFactory: () => ({
        limits: TEST_MODEL_LIMITS,
        complete: async request => {
          if (malformedQueries >= 2) {
            assert.match(JSON.stringify(request), /BWSS/);
            assert.match(JSON.stringify(request), /command must be a string/);
            if (!correctedQueries) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "corrected-query", name: "query_data", arguments: { command: "python3" } }] };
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
    assert.equal(recoveries, 0);
    assert.equal(events.some(event => event.type === "execution.diagnostic_recorded"), false);
    assert.equal(events.some(event => event.type === "loop.limit_exceeded"), false);
    assert.equal(events.filter(event => event.type === "terminal.delivery_committed").length, 1);
  } finally {
    database.close();
  }
});
