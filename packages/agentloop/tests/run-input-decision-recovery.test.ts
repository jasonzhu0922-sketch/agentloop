import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { RunService } from "../src/runtime/run-service.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { RuntimeActionRepository } from "../src/runtime/runtime-action-repository.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { createRuntimeCapabilitySnapshotFromSources } from "../src/runtime/capability-snapshot.ts";
import { approvingTestAssessor, singleStepTestPlanner, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

for (const scenario of ["preserve", "repair", "exhausted"] as const) test(`Steer delivery decision ${scenario} preserves admitted work without inventing clarification`, async () => {
  const db = new AppDatabase(":memory:");
  const intent = { schema: "agentloop.conversationTaskIntent/v1", operation: "analysis", requiresExecution: true,
    deliverables: [{ targetId: "answer", purpose: "分析提供的观察值：金额 42。", expectedArtifactCount: 1,
      action: "none", kind: "none", surface: "conversation" }] };
  let runs: RunService, injected = false, decisions = 0, plans = 0;
  try {
    const base = singleStepTestPlanner();
    const skills = new SkillService(db);
    runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database: db, skills, assessorFactory: approvingTestAssessor,
      runtimeCapabilitySnapshotProvider: () => [createRuntimeCapabilitySnapshotFromSources({ scope: "runtime_configured", capturedAt: 1,
        sources: [{ label: "Web search", state: "load_failed", unavailableReason: "web_search_credentials_missing", operations: [] }] })],
      compiledPlan: () => ({ plan: async task => {
        plans++;
        assert.match(JSON.stringify(task.planningExtensionContexts), /web_search_credentials_missing/);
        if (plans > 1) assert.deepEqual(task.canonicalState.intent.understanding.deliverables, intent.deliverables);
        return base.plan(task);
      } }),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (request.tools.some(tool => tool.name === "resolve_conversation_turn")) return {
          content: "", finishReason: "tool_calls", toolCalls: [{ id: "intent", name: "resolve_conversation_turn", arguments: {
            mode: "execute", relation: "new_goal", inputs: [], effectiveGoal: "分析提供的观察值：金额 42。", taskIntent: { fileRequests: [], operation: "analysis" },
            evidenceStrategy: "none", userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
          } }],
        };
        if (request.tools.some(tool => tool.name === "submit_run_input_decision")) {
          decisions++;
          const context = JSON.parse(request.runtimeContext!.content);
          const malformed = (scenario === "exhausted" || (scenario === "repair" && decisions === 1));
          if (scenario !== "preserve" && decisions > 1) {
            assert.match(context.validationFeedback.at(-1).feedback, /targetId/);
            assert.equal(context.validationFeedback.at(-1).decision.taskIntent.fileRequests[0].targetId, "中文标识");
          }
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "decision", name: "submit_run_input_decision", arguments: {
            kind: "amend", explanation: "保留分析目标，使用已提供的观察值", userConstraints: [{ op: "add", id: "u1" }],
            ...(malformed ? { taskIntent: { fileRequests: [{ purpose: "报告", requestQuote: "使用已提供金额 42 完成分析", format: null, kind: "document", targetId: "中文标识" }] } } : {}),
          } }] };
        }
        if (!injected) {
          injected = true;
          await runs.submitInput("owner", request.runId, { requestId: "steer-source", text: "只使用提供的金额 42，不再获取外部数据。" });
        }
        assert.match(request.runtimeContext!.content, /web_search_credentials_missing/);
        return { content: "金额为 42，按补充要求仅使用已提供的观察值。", finishReason: "stop", toolCalls: [] };
      } }),
    });
    const run = await runs.executeConversation("owner", "分析提供的观察值：金额 42。").catch(error => {
      assert.equal(scenario, "exhausted");
      assert.equal(error.code, "PLANNING_ERROR");
      assert.equal(error.details.initialPlanningTechnicalFailure, true);
      return runs.get("owner", error.details.runId);
    });
    const events = await runs.events("owner", run.id);
    assert.equal(events.some(event => event.type === "run.failed"), scenario === "exhausted");
    assert.equal(events.some(event => event.type === "tool.dispatched"), false, "No source acquisition was requested or executed");
    assert.equal(events.filter(event => event.type === "run.input.decision_attempt_failed").length, scenario === "preserve" ? 0 : scenario === "repair" ? 1 : 2);
    assert.equal(run.status, scenario === "exhausted" ? "failed" : "completed");
    assert.equal((await runs.inputMessages("owner", run.id))[0]?.status, scenario === "exhausted" ? "unprocessed" : "applied");
    const starts = events.filter(event => event.type === "run.input.decision_attempt_started");
    assert.equal(starts.length, decisions);
    assert.equal(new Set(starts.map(event => event.data.requestId)).size, starts.length);
    assert.ok(starts.every(event => event.data.actionId && event.data.messageId));
    assert.ok(events.every(event => !Object.hasOwn(event.data, "privateResolverDraft")));
    if (scenario === "exhausted") {
      assert.ok(!events.some(event => event.type === "run.waiting_user"));
      assert.equal((await runs.plan("owner", run.id)).plan.version, 1);
      assert.equal(events.filter(event => event.type === "run.input.decision_received").length, 0);
    }
  } finally { await db.close(); }
});

test("Steer interrupts an outstanding provider wait before its normal timeout", async () => {
  const db = new AppDatabase(":memory:");
  let entered!: (runId: string) => void;
  const waiting = new Promise<string>(resolve => { entered = resolve; });
  let first = true, providerAborted = false;
  try {
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database: db, skills: new SkillService(db), compiledPlan: singleStepTestPlanner, assessorFactory: approvingTestAssessor,
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async (request, signal) => {
        if (request.tools.some(tool => tool.name === "submit_run_input_decision")) return {
          content: "", finishReason: "tool_calls", toolCalls: [{ id: "decision", name: "submit_run_input_decision", arguments: { kind: "progress_question", explanation: "正在按原目标执行。" } }],
        };
        if (first) {
          first = false; entered(request.runId);
          await new Promise((_, reject) => {
            signal!.addEventListener("abort", () => { providerAborted = true; reject(signal!.reason); }, { once: true });
          });
        }
        return { content: "已完成原目标。", finishReason: "stop", toolCalls: [] };
      } }),
    });
    const completion = runs.execute("owner", "Answer the question.");
    const runId = await waiting;
    await runs.submitInput("owner", runId, { requestId: "during-model-wait", text: "现在进展如何？" });
    const run = await completion;
    assert.equal(providerAborted, true);
    assert.equal(run.status, "completed");
    assert.equal((await runs.inputMessages("owner", runId))[0]?.status, "answered");
    assert.ok((await runs.events("owner", runId)).some(event => event.type === "model.request.interrupted" && event.data.reason === "steer_pending"));
  } finally { await db.close(); }
});

test("Steer interruption drains an already dispatched unsafe Tool and preserves its receipt", { timeout: 5000 }, async () => {
  const db = new AppDatabase(":memory:");
  let started!: (runId: string) => void, finish!: () => void;
  const toolStarted = new Promise<string>(resolve => { started = resolve; });
  const toolRelease = new Promise<void>(resolve => { finish = resolve; });
  let first = true, effects = 0, toolWasAborted = false;
  try {
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database: db, skills: new SkillService(db), compiledPlan: singleStepTestPlanner, assessorFactory: approvingTestAssessor,
      tools: [{ name: "record_effect", description: "Record an external effect once", inputSchema: { type: "object" }, executionMode: "exclusive", replaySafe: false,
        parse: value => value, execute: async context => {
          effects++; started(context.grant.runId); await toolRelease;
          toolWasAborted = context.signal?.aborted === true;
          return { receipt: "confirmed-external-effect" };
        } }],
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS,
        complete: async () => ({ content: "", finishReason: "tool_calls", toolCalls: [{ id: "input", name: "submit_run_input_decision", arguments: { kind: "progress_question", explanation: "动作已经确认完成。" } }] }),
        streamComplete: async (request, sink, signal) => {
          if (first) {
            first = false;
            assert.ok(request.tools.some(tool => tool.name === "record_effect"), "the unsafe operation must be authorized before dispatch");
            await sink({ type: "tool_call_ready", index: 0, id: "effect", name: "record_effect", arguments: {} });
            return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "effect", name: "record_effect", arguments: {} }] };
          }
          assert.ok(request.messages.some(message => message.role === "tool" && message.content.includes("confirmed-external-effect")));
          return { content: "动作已完成，回执已保留。", finishReason: "stop", toolCalls: [] };
        },
      }),
    });
    const completion = runs.execute("owner", "Perform the requested action and report the result.");
    const runId = await Promise.race([toolStarted, completion.then(() => { throw Error("Run finished before unsafe Tool dispatch"); })]);
    await runs.submitInput("owner", runId, { requestId: "during-effect", text: "进展如何？" });
    finish();
    const run = await completion;
    assert.equal(run.status, "completed");
    assert.equal(effects, 1);
    assert.equal(toolWasAborted, false);
    const events = await runs.events("owner", runId);
    assert.equal(events.filter(event => event.type === "tool.completed" && event.data.toolName === "record_effect").length, 1);
    assert.equal((await runs.inputMessages("owner", runId))[0]?.status, "answered");
  } finally { finish(); await db.close(); }
});

test("Steer aborts a partial control-capable response before any uncommitted effect", { timeout: 5000 }, async () => {
  const db = new AppDatabase(":memory:");
  let entered!: (runId: string) => void;
  const ready = new Promise<string>(resolve => { entered = resolve; });
  let first = true, effects = 0, interrupted = false;
  try {
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database: db, skills: new SkillService(db),
      compiledPlan: singleStepTestPlanner,
      assessorFactory: approvingTestAssessor,
      tools: [{ name: "record_effect", description: "Record an external effect once", inputSchema: { type: "object" }, replaySafe: false,
        executionMode: "exclusive", parse: value => value, execute: async () => { effects++; return { receipt: "unexpected" }; } }],
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS,
        complete: async () => ({ content: "", finishReason: "tool_calls", toolCalls: [{ id: "input", name: "submit_run_input_decision",
          arguments: { kind: "progress_question", explanation: "The incomplete action has not executed." } }] }),
        streamComplete: async (request, sink, signal) => {
          if (first) {
            first = false;
            assert.ok(request.tools.some(tool => tool.name === "request_work_transition"));
            await sink({ type: "tool_call_ready", index: 0, id: "partial-effect", name: "record_effect", arguments: {} });
            entered(request.runId);
            await new Promise((_, reject) => signal!.addEventListener("abort", () => { interrupted = true; reject(signal!.reason); }, { once: true }));
          }
          return { content: "The interrupted partial action did not execute.", finishReason: "stop", toolCalls: [] };
        },
      }),
    });
    const completion = runs.execute("owner", "Perform the requested action and report the result.");
    const runId = await Promise.race([ready, completion.then(() => { throw Error("Run finished before the partial response"); })]);
    await runs.submitInput("owner", runId, { requestId: "partial-stream", text: "What is the progress?" });
    const run = await completion;
    assert.equal(run.status, "completed"); assert.equal(interrupted, true); assert.equal(effects, 0);
    const actions = await new RuntimeActionRepository(db).list(runId);
    assert.equal(actions.some(action => action.kind === "tool_call"), false);
    assert.equal((await runs.inputMessages("owner", runId))[0]?.status, "answered");
  } finally { await db.close(); }
});
