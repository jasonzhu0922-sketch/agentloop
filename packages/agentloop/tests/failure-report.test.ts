import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { runAgentLoop } from "../src/runtime/agent-loop.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import type { ModelResponse, RuntimeEvent } from "../src/runtime/contracts.ts";
import { AppError } from "../src/shared/errors.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { CompletionFailure, failureSummary } from "../src/runtime/completion-failure.ts";
import { OpenAICompatibleModel } from "../src/runtime/models.ts";
import { approvingTestAssessor, singleStepTestPlanner, TEST_MODEL_LIMITS, testOwner } from "./runtime-test-helpers.ts";

test("failure attribution is independent of drafts, arbitrary error text and unverified judgments", () => {
  const failure = new AppError("STEP_NOT_COMPLETED", "SECRET", 422, {reason:"execution_failure_circuit_open",feedback:"invented condition"});
  const output = failureSummary(failure, "Complete both", { obtained:2, observations:1, unknown:1,
    pendingFiles:["second"], published:["first result"], accepted:["first"], remaining:["second"] });
  assert.match(output,/failure limit.*STEP_NOT_COMPLETED.*execution_failure_circuit_open/);
  assert.match(output,/2 successful.*1 distinct.*first result.*Undelivered: second.*1 operation outcomes/s);
  assert.doesNotMatch(output,/SECRET|invented|assessment rejected/);
  assert.match(output,/pending verification and registration: second/);
  const protocol = failureSummary(new AppError("STEP_NOT_COMPLETED","",422,{reason:"candidate_protocol_error"}),
    "Finish", {published:[],accepted:[],remaining:["reply"]});
  assert.match(protocol,/unexecuted protocol text.*candidate_protocol_error/);
});

for (const stop of ["budget", "no_progress"] as const) {
  test(`${stop} exit reports current work against the goal without a reporting turn`, async () => {
    let calls = 0;
    let executions = 0;
    let reports = 0;
    const grant = createCapabilityGrant({ runId: stop, actorUserId: "user", depth: 0, allowedToolNames: ["read"], allowedSkillIds: [] });
    const events: RuntimeEvent[] = [];
    await assert.rejects(runAgentLoop({
      runId: stop, grant, systemPrompt: "分析价格趋势", input: "分析价格趋势并说明覆盖范围",
      maxSteps: stop === "budget" ? 2 : 8,
      tools: new ToolRegistry([{ name: "read", description: "Read", inputSchema: { type: "object" }, executionMode: "parallel", replaySafe: true,
        parse: (value) => { if (!(value as { valid: boolean }).valid) throw new TypeError("valid is required"); return value; },
        execute: async () => { executions += 1; return { observedPrices: [3540, 3590], coverage: "partial" }; },
      }]),
      model: { limits: TEST_MODEL_LIMITS, complete: async (request) => {
        calls += 1;
        if ((request.runtimeContext?.content ?? "").includes("<runtime_failure_report>")) {
          reports += 1;
          assert.deepEqual(request.tools, []);
          assert.match(JSON.stringify(request.messages), /3540/);
          assert.match(request.runtimeContext?.content ?? "", /original user goal/);
          assert.match(request.runtimeContext?.content ?? "", /assessment feedback and the last draft as unverified interpretations/);
          assert.match(request.runtimeContext?.content ?? "", /configured timeout is a maximum, not an elapsed duration/);
          return { content: "当前记录从 3540 到 3590，但覆盖不完整，尚不能完成全区间走势分析。", finishReason: "stop", toolCalls: [] };
        }
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `read-${calls}`, name: "read", arguments: { valid: stop === "budget" || calls === 1 } }] };
      } },
      emit: (event) => { events.push(event); },
    }), (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, stop === "budget" ? "RUN_LIMIT_EXCEEDED" : "STEP_NOT_COMPLETED");
      assert.match(String(error.details?.partialOutput), new RegExp(error.code));
      if (stop === "no_progress") {
        assert.ok(events.some(event => event.type === "execution.failure_observed"));
        assert.equal(error.details?.reason, "execution_failure_circuit_open");
        assert.equal(error.details?.repairExhausted, true);
      }
      return true;
    });
    assert.equal(reports, 0);
    assert.equal(executions, stop === "budget" ? 2 : 1);
    assert.equal(events.filter((event) => event.type === "failure_report.started").length, 1);
    assert.equal(events.some((event) => event.type === "loop.completed"), false);
  });
}

test("recoverable leaf defers reporting until the Run owner actually chooses failure", async () => {
  let calls = 0;
  const grant = createCapabilityGrant({ runId: "deferred", actorUserId: "user", depth: 0, allowedToolNames: [], allowedSkillIds: [] });
  let failure: CompletionFailure | undefined;
  await assert.rejects(runAgentLoop({
    runId: grant.runId, grant, systemPrompt: "Test", input: "Test", maxSteps: 1, candidateRepairAssessmentLimit: 0,
    deferFailureReport: true, tools: new ToolRegistry([]),
    model: { limits: TEST_MODEL_LIMITS, complete: async () => { calls += 1; return { content: "已有部分成果，验证未完成。", finishReason: "stop", toolCalls: [] }; } },
    evaluateCandidate: async () => ({ approved: false, feedback: "Validation incomplete" }),
  }), (error: unknown) => { assert.ok(error instanceof CompletionFailure); failure = error; return true; });
  assert.equal(calls, 1);
  assert.ok(failure);
  const [first, second] = await Promise.all([failure.report(), failure.report()]);
  assert.equal(calls, 1);
  assert.equal(first, second);
  assert.match(first,/STEP_NOT_COMPLETED/);
  assert.doesNotMatch(first,/已有部分成果/);
});

for (const cancel of [false,true]) test("failure projection unavailable preserves terminal boundary, cancellation="+cancel, async () => {
  const controller = new AbortController();
  const events:RuntimeEvent[]=[];
  let calls=0;
  const grant = createCapabilityGrant({ runId:"failed",actorUserId:"owner",depth:0,allowedToolNames:[],allowedSkillIds:[] });
  await assert.rejects(runAgentLoop({runId:"failed",grant,systemPrompt:"Test", input:"Summarize",maxSteps:1,
    signal:controller.signal,tools:new ToolRegistry([]),candidateRepairAssessmentLimit:0,
    emit:e=>{events.push(e);},
    failureReportContext:async()=>{if(cancel)controller.abort();throw new Error("SECRET");},
    model:{limits:TEST_MODEL_LIMITS,complete:async()=>{calls++;return {content:"private draft",finishReason:"stop",toolCalls:[]};}},
    evaluateCandidate:async()=>({approved:false,feedback:"secret feedback"})}), (e:any)=>{
      if(cancel)return e.code==="CANCELLED" || e.name==="AbortError";
      assert.equal(e.code,"STEP_NOT_COMPLETED");
      assert.match(e.details.partialOutput,/STEP_NOT_COMPLETED/);
      assert.doesNotMatch(e.details.partialOutput,/private|secret/i);
      return true;
    });
  assert.equal(calls,1);
  assert.ok(events.some(e=>e.type==="failure_report.unavailable"));
  assert.equal(events.some(e=>e.type==="failure_report.generated"),!cancel);
});

test("failed Run persists its report in both snapshot and Outcome, never a delivery receipt", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const owner = testOwner();
    let reports = 0;
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database, skills: new SkillService(database), compiledPlan: singleStepTestPlanner,

      assessmentMode: "advisory",
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async (request) => {
        if ((request.runtimeContext?.content ?? "").includes("<runtime_failure_report>")) {
          reports += 1;
          return { content: "已取得部分资料，但缺少验证，不能给出完整结论。", finishReason: "stop", toolCalls: [] };
        }
        return { content: "尚未验证的候选", finishReason: "stop", toolCalls: [] };
      } }),
      assessorFactory: () => ({ assess: async (input) => ({
        ...await approvingTestAssessor().assess(input), approved: false,
        criteria: input.step.successCriteria.map((criterion) => ({ criterionId: criterion.id, satisfied: false, rationale: "Not verified", evidenceRefs: [] })),
        // Exercise terminal failure directly; recovery planning is outside
        // this test's report-persistence contract.
        feedback: "Not verified", failedBoundary: { stepId: input.step.id, missingEvidenceKinds: ["schema_summary"], violatedSkillRequirements: [], reusableEvidenceRefs: [], suggestedRepairShape: "fail" },
      }) }),
    });
    const run = await runs.execute(owner.user.id, "请直接给出一段简短说明");
    assert.equal(run.status, "failed");
    assert.equal(reports, 0);
    assert.match(run.output!, /STEP_NOT_COMPLETED/);
    assert.doesNotMatch(run.output!, /尚未验证的候选/);
    const refreshed = await runs.get(owner.user.id, run.id);
    assert.equal(refreshed.output, run.output);
    const outcome = await database.prepare("SELECT status, output, delivery_receipt_json, reason_code FROM run_outcomes WHERE run_id = ?").get(run.id) as Record<string, unknown>;
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.output, run.output);
    assert.equal(outcome.delivery_receipt_json, null);
    assert.equal(outcome.reason_code, "STEP_NOT_COMPLETED");
    const events = await runs.events(owner.user.id, run.id);
    assert.equal(events.find((event) => event.type === "run.failed")?.data.output, run.output);
    assert.equal(events.some((event) => event.type === "run.completed" || event.type === "terminal.delivery_committed" || event.type === "run.recovery_required"), false);
  } finally { database.close(); }
});

test("budget failure persists a goal-oriented summary without changing the original failure code", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const owner = testOwner();
    let reports = 0;
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database, skills: new SkillService(database), maxSteps: 1,
      compiledPlan: singleStepTestPlanner, assessorFactory: approvingTestAssessor,
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async (request) => {
        if ((request.runtimeContext?.content ?? "").includes("<runtime_failure_report>")) {
          reports += 1;
          assert.deepEqual(request.tools, []);
          return { content: "目标是给出简短说明；当前尚未形成可交付结果。", finishReason: "stop", toolCalls: [] };
        }
        return { content: "", finishReason: "length", toolCalls: [] };
      } }),
    });
    let runId = "";
    await assert.rejects(runs.execute(owner.user.id, "请直接给出一段简短说明"), (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, "RUN_LIMIT_EXCEEDED");
      runId = String(error.details?.runId);
      return true;
    });
    assert.equal(reports, 0);
    const run = await runs.get(owner.user.id, runId);
    assert.equal(run.status, "failed");
    assert.equal(run.errorCode, "RUN_LIMIT_EXCEEDED");
    assert.match(run.output ?? "", /RUN_LIMIT_EXCEEDED/);
    const events = await runs.events(owner.user.id, runId);
    assert.equal(events.find((event) => event.type === "run.failed")?.data.output, run.output);
  } finally { database.close(); }
});

test("terminal recovery feedback uses the latest technical boundary and retained observations instead of a stale draft", async () => {
  const database = new AppDatabase(":memory:");
  let executions = 0, reports = 0;
  try {
    const service = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database), compiledPlan: singleStepTestPlanner,
      assessmentMode: "advisory", maxSteps: 3,
      tools: [{ name: "read_memo", description: "Read a neutral fixture memo", inputSchema: { type: "object" }, executionMode: "parallel", replaySafe: true,
        parse: value => value, execute: async () => { executions++; return { memoNumber: 42, author: "Ada" }; } }],
      assessorFactory: () => ({ assess: async input => ({ ...await approvingTestAssessor().assess(input), approved: false,
        criteria: input.step.successCriteria.map(c => ({ criterionId: c.id, satisfied: false, rationale: "The candidate is a stale process statement", evidenceRefs: [] })),
        feedback: "Revise the stale candidate using the acquired memo.", failedBoundary: { stepId: input.step.id, suggestedRepairShape: "revise_plan", repairPrerequisite: "existing_evidence", missingEvidenceKinds: [], violatedSkillRequirements: [], reusableEvidenceRefs: [] } }) }),

      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if ((request.runtimeContext?.content ?? "").includes("<runtime_failure_report>")) {
          reports++;
          assert.match(request.runtimeContext!.content, /lastFailureBoundary/);
          assert.doesNotMatch(request.runtimeContext!.content, /recovery.continuation_failed/);
          assert.match(JSON.stringify(request.messages) + request.runtimeContext!.content, /memoNumber/);
          assert.match(JSON.stringify(request.messages) + request.runtimeContext!.content, /Ada/);
          return { content: "已取得第 42 号备忘录及作者 Ada，但执行未完成解释。", finishReason: "stop", toolCalls: [] };
        }
        if (!executions) return { content: "Read the memo", finishReason: "tool_calls", toolCalls: [{ id: "memo", name: "read_memo", arguments: {} }] };
        return { content: "Need to acquire the source first.", finishReason: "stop", toolCalls: [] };
      } }),
    });
    const run = await service.execute("owner", "Read the numbered memo and explain its author.");
    assert.equal(run.status, "failed"); assert.equal(executions, 1); assert.equal(reports, 0);
    assert.match(run.output ?? "", /1 successful operation/);
    assert.doesNotMatch(run.output ?? "", /Need to acquire|需要先/);
    assert.equal((await service.events("owner", run.id)).some(event => event.type === "human_loop.required"), false);
  } finally { database.close(); }
});

test("RunService prepares selected report evidence from durable Results and rechecks the owner after reopen", async t => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { defineToolOutput } = await import("../src/runtime/tool-output-protocol.ts");
  const root = await mkdtemp(join(tmpdir(), "stage-report-"));
  const file = join(root, "runtime.sqlite");
  t.after(() => rm(root, { recursive: true, force: true }));
  let database = new AppDatabase(file);
  let executions = 0, reports = 0, attempts = 0;
  const create = () => withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
    database, workspaceRoot: root, skills: new SkillService(database), compiledPlan: singleStepTestPlanner,
    maxSteps: 8, assessmentMode: "advisory",
    tools: [{ name: "read_memo", description: "Read the memo", effect: "read", executionMode: "parallel",
      replaySafe: true, inputSchema: { type: "object", properties: { valid: { type: "boolean" } }, required: ["valid"] },
      parse: input => { if ((input as { valid?: boolean }).valid !== true) throw new TypeError("valid is required"); return input; },
      observation: { selections: [{ role: "value", pointer: "/data" }, { role: "scope", pointer: "/edition" }],
        capture: async (_context, args) => ({ capability: "read_memo", recipeVersion: "1", implementationVersion: "1",
          arguments: args, dependencies: [], sourceScope: { edition: "current" } }) },
      assessmentResult: { kind: "result", selections: [{ role: "value", pointer: "/data" }, { role: "scope", pointer: "/edition" }] },
      execute: async () => {
        executions++;
        return { data: [0, false, null, 42], edition: "edition-A", executionNotes: "UNNEEDED_SEARCH_SPACE ".repeat(1200),
          toolOutput: defineToolOutput({ operation: { status: "succeeded" },
            content: { completeness: "complete", scope: { edition: "edition-A" } },
            continuation: { state: "ready", actions: [{ name: "optional_inspection", arguments: {} }] } }) };
      } }],
    assessorFactory: () => ({ assess: async input => ({ ...await approvingTestAssessor().assess(input), approved: false,
      criteria: input.step.successCriteria.map(c => ({ criterionId: c.id, satisfied: false, rationale: "Explanation incomplete", evidenceRefs: [] })),
      feedback: "Explain the acquired values and their edition.",
      failedBoundary: { stepId: input.step.id, suggestedRepairShape: "fail", missingEvidenceKinds: [],
        violatedSkillRequirements: [], reusableEvidenceRefs: [] } }) }),
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, completedExchangePolicy: "releasable", complete: async request => {
      if (request.runtimeContext?.content.includes("<runtime_failure_report>")) {
        reports++;
        assert.deepEqual(request.tools, []);
        const whole = JSON.stringify(request.messages) + request.runtimeContext.content;
        assert.match(whole, /0,false,null,42/);
        assert.match(whole, /edition-A/);
        assert.match(whole, /optional_inspection/);
        assert.equal(whole.includes("UNNEEDED_SEARCH_SPACE"), false);
        return { content: "已取得 edition-A 的记录，解释未完成。", finishReason: "stop", toolCalls: [] };
      }
      return { content: "", finishReason: "tool_calls",
        toolCalls: [{ id: "memo-" + (++attempts), name: "read_memo", arguments: { valid: executions === 0 } }] };
    } }) });
  let service = create();
  try {
    const id = (await service.execute("owner", "Read the memo and explain its values and edition.")).id;
    const run = await service.get("owner", id);
    assert.equal(run.status, "failed");
    assert.equal(executions, 1);
    assert.equal(reports, 0);
    assert.match(run.output!, /1 successful operation/);
    assert.equal((await service.events("owner", run.id)).some(e => e.type === "run.completed"), false);
    await service.closeRunEvents();
    database.close();
    database = new AppDatabase(file);
    service = create();
    const restored = await (service as any).latestFailureReportContext(run.id, "owner", true);
    const whole = JSON.stringify(restored);
    assert.equal(restored.obtained,1);
    assert.equal(restored.observations,1);
    assert.doesNotMatch(whole,/edition-A/);
    assert.equal(whole.includes("UNNEEDED_SEARCH_SPACE"), false);
    assert.equal(executions, 1, "reopening uses the committed Result without replay");
    await assert.rejects((service as any).latestFailureReportContext(run.id, "other-owner", true), /Run/);
    assert.equal((await service.get("owner", run.id)).status, "failed");
  } finally {
    await service.closeRunEvents();
    database.close();
  }
});
