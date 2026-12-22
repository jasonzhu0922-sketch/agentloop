import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import assert from "node:assert/strict";
import test from "node:test";
import type { ModelAdapter, ModelInvocation, ModelResponse } from "../src/runtime/contracts.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { CanonicalRunStateRepository } from "../src/runtime/canonical-run-state-repository.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { AppError } from "../src/shared/errors.ts";
import { approvingTestAssessor, singleStepTestPlanner, TEST_MODEL_LIMITS, testOwner } from "./runtime-test-helpers.ts";

test("RunService cancels an active async model turn", async () => {
  const database = new AppDatabase(":memory:");
  try {

    const skills = new SkillService(database);
    const owner = testOwner();
    const model = new AbortAwareBlockingModel();
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database,
      skills,
      modelFactory: () => model,
      compiledPlan: () => singleStepTestPlanner(),
      assessorFactory: () => approvingTestAssessor(),
    });

    const execution = runs.execute(owner.user.id, "cancel me").catch((error) => error);
    const runId = await model.started;
    const run = await runs.get(owner.user.id, runId);
    await waitForEvent(runs, owner.user.id, run.id, "action.dispatched");

    const cancelled = await runs.cancel(owner.user.id, run.id);
    const error = await execution;

    assert.equal(cancelled.status, "cancelled");
    assert.equal(cancelled.errorCode, "user_cancelled");
    assert.equal(error instanceof AppError, true);
    assert.equal((error as AppError).code, "CANCELLED");
    assert.equal(model.abortObserved, true);
    const events = (await runs.events(owner.user.id, run.id)).map((event) => event.type);
    assert.equal(events.includes("run.cancellation_requested"), true);
    assert.equal(events.includes("run.cancelled"), true);
    const latestAction = (await database.prepare(`
      SELECT state FROM runtime_actions WHERE run_id = ? ORDER BY created_at DESC LIMIT 1
    `).get(run.id)) as { state: string };
    assert.equal(latestAction.state, "failed");
  } finally {
    await database.close();
  }
});

for (const source of ["button", "steer", "failed commit", "failed event"] as const) test(`HIL continuation cancellation follows the committed outcome: ${source}`, { timeout: 5000 }, async () => {
  const database = new AppDatabase(":memory:");
  let release!: () => void;
  let started!: () => void;
  let finished!: () => void;
  const resumed = new Promise<void>(resolve => { started = resolve; });
  const done = new Promise<void>(resolve => { finished = resolve; });
  let calls = 0, abortObserved = false;
  const owner = testOwner();
  try {
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database),
      compiledPlan: singleStepTestPlanner, assessorFactory: approvingTestAssessor,
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async (invocation, signal) => {
        if (invocation.tools.some(tool => tool.name === "submit_run_input_decision")) {
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "stop", name: "submit_run_input_decision",
            arguments: { kind: "cancel", explanation: "用户要求提前结束。" } }] };
        }
        if (++calls === 1) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "ask", name: "request_human_loop", arguments: {
          kind: "confirmation", title: "Confirm scope", prompt: "Continue this scope?", rationale: "User choice required", evidenceRefs: [],
          responseSchema: { type: "confirm", acceptLabel: "Continue", rejectLabel: "Stop" }, resume: { mode: "continue_step" },
        } }] };
        return await new Promise<ModelResponse>(resolve => {
          const complete = () => { signal?.removeEventListener("abort", onAbort); resolve({ content: "late resumed candidate", finishReason: "stop", toolCalls: [] }); finished(); };
          const onAbort = () => { abortObserved = true; complete(); };
          release = complete;
          signal?.addEventListener("abort", onAbort, { once: true });
          started();
        });
      } }),
    });
    const run = await runs.execute(owner.user.id, "Confirm the scope and answer the question.");
    const request = await runs.currentHumanLoop(owner.user.id, run.id);
    assert.ok(request);
    await runs.respondHumanLoop(owner.user.id, run.id, request.id, true, request.revision);
    await resumed;
    if (source === "failed commit") {
      await database.exec("CREATE TRIGGER deny_cancel BEFORE INSERT ON run_outcomes BEGIN SELECT RAISE(ABORT, 'test write failure'); END");
    }
    if (source === "failed event") {
      await database.exec("CREATE TRIGGER deny_cancel_event BEFORE INSERT ON run_events WHEN NEW.type = 'run.cancelled' BEGIN SELECT RAISE(ABORT, 'test event write failure'); END");
    }
    if (source !== "button") {
      await runs.submitInput(owner.user.id, run.id, { requestId: "stop-once", text: "那算了，你提前结束吧" });
    } else {
      await runs.cancel(owner.user.id, run.id);
    }
    // Release even a broken, unregistered continuation so the assertion cannot hang.
    release();
    await done;
    await runs.whenRunIdle(run.id);
    const cancelled = await runs.get(owner.user.id, run.id);
    const events = await runs.events(owner.user.id, run.id);
    const state = await new CanonicalRunStateRepository(database).get(run.id);
    if (source === "failed commit" || source === "failed event") {
      assert.equal(cancelled.status, "running");
      assert.equal(state.terminal, undefined);
      assert.equal((await runs.inputMessages(owner.user.id, run.id))[0].status, "accepted");
      assert.equal((await runs.recoveryForRun(owner.user.id, run.id)).state?.state, "waiting_recovery");
      assert.ok(events.some(event => event.type === "human_loop.resume_failed"));
      assert.ok(!events.some(event => ["run.cancelled", "run.cancellation_requested", "run.input.decided"].includes(event.type)));
      assert.equal(await database.prepare("SELECT status FROM run_outcomes WHERE run_id = ?").get(run.id), undefined);
      return;
    }
    assert.equal(state.terminal?.status, "cancelled");
    assert.equal(cancelled.status, "cancelled");
    assert.equal(cancelled.errorCode, "user_cancelled");
    assert.equal(abortObserved, true);
    assert.equal(calls, 2);
    assert.equal((await runs.recoveryForRun(owner.user.id, run.id)).state, undefined);
    assert.equal(await runs.currentHumanLoop(owner.user.id, run.id), undefined);
    const outcomes = await database.prepare("SELECT status, reason_code FROM run_outcomes WHERE run_id = ?").all<{status: string; reason_code: string}>(run.id);
    assert.deepEqual(outcomes.map(row => ({ ...row })), [{ status: "cancelled", reason_code: "user_cancelled" }]);
    assert.equal(events.find(event => event.type === "run.cancellation_requested")?.data.abortedActiveExecution, true);
    assert.equal(events.filter(event => event.type === "run.cancelled").length, 1);
    assert.deepEqual(events.filter(event => ["human_loop.resume_failed", "recovery.resume_interrupted", "run.failed", "run.completed"].includes(event.type)), []);
    if (source === "steer") {
      const [message] = await runs.inputMessages(owner.user.id, run.id);
      assert.equal(message.status, "applied");
      assert.equal(message.decision?.kind, "cancel");
      assert.ok(events.find(event => event.type === "run.input.decided")!.seq < events.find(event => event.type === "run.cancelled")!.seq);
    } else {
      assert.ok(events.some(event => event.type === "model.request.failed"));
    }
  } finally { release?.(); await database.close(); }
});

for (const resumed of [false, true]) test(`Steer during a tool batch preserves the in-flight receipt and stops the remaining work (resumed=${resumed})`, { timeout: 5000 }, async () => {
  const database = new AppDatabase(":memory:");
  let executions = 0, turns = 0;
  const observed: string[] = [];
  try {
    const runs: RunService = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database, skills: new SkillService(database), compiledPlan: singleStepTestPlanner, assessorFactory: approvingTestAssessor,
      planningExtensions: [{ name: "observer", beforePlanning: async () => ({ kind: "none" }),
        afterOutcome: async outcome => { observed.push(outcome.status); } }],
      tools: [{ name: "lookup", description: "Look up one record", inputSchema: { type: "object" },
        executionMode: "exclusive", replaySafe: true, parse: value => value, execute: async context => {
          executions++;
          await runs.submitInput("owner", context.grant.runId, { requestId: "stop-batch", text: "那算了，你提前结束吧" });
          return { receipt: "one-record" };
        } }],
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (request.tools.some(tool => tool.name === "submit_run_input_decision")) return {
          content: "", finishReason: "tool_calls", toolCalls: [{ id: "stop", name: "submit_run_input_decision",
            arguments: { kind: "cancel", explanation: "用户要求结束查询。" } }],
        };
        turns++;
        if (resumed && turns === 1) return { content: "", finishReason: "tool_calls", toolCalls: [{
          id: "confirm", name: "request_human_loop", arguments: {
            kind: "confirmation", title: "Confirm", prompt: "Query this scope?", rationale: "Choose scope", evidenceRefs: [],
            responseSchema: { type: "confirm", acceptLabel: "Yes", rejectLabel: "No" }, resume: { mode: "continue_step" },
          },
        }] };
        return { content: "", finishReason: "tool_calls", toolCalls: ["first", "second"].map(id => ({ id, name: "lookup", arguments: {} })) };
      } }),
    });
    const run = await runs.start("owner", "Look up the selected records.");
    await runs.whenRunIdle(run.id);
    if (resumed) {
      const request = await runs.currentHumanLoop("owner", run.id);
      assert.ok(request);
      await runs.respondHumanLoop("owner", run.id, request.id, true, request.revision);
      await runs.whenRunIdle(run.id);
    } else {
      assert.deepEqual(observed, ["cancelled"]);
    }
    assert.equal((await runs.get("owner", run.id)).status, "cancelled");
    assert.equal(executions, 1);
    assert.equal(turns, resumed ? 2 : 1);
    const events = await runs.events("owner", run.id);
    assert.ok(events.some(event => event.type === "tool.result_committed" && event.data.toolCallId === "first"));
    assert.equal(events.filter(event => event.type === "run.cancelled").length, 1);
    assert.ok(!events.some(event => event.type === "human_loop.resume_failed" || event.type === "recovery.resume_interrupted"));
  } finally { await database.close(); }
});

class AbortAwareBlockingModel implements ModelAdapter {
  readonly limits = TEST_MODEL_LIMITS;
  abortObserved = false;
  readonly started: Promise<string>;
  private resolveStarted!: (runId: string) => void;

  constructor() {
    this.started = new Promise((resolve) => {
      this.resolveStarted = resolve;
    });
  }

  async complete(request: ModelInvocation, signal?: AbortSignal): Promise<ModelResponse> {
    this.resolveStarted(request.runId);
    if (signal?.aborted === true) {
      this.abortObserved = true;
      throw new AppError("CANCELLED", "Model request was cancelled", 409);
    }
    return await new Promise<ModelResponse>((resolve) => {
      const onAbort = (): void => {
        this.abortObserved = true;
        signal?.removeEventListener("abort", onAbort);
        resolve({ content: "late response after cancellation", finishReason: "stop", toolCalls: [] });
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

async function waitForEvent(
  runs: RunService,
  ownerUserId: string,
  runId: string,
  type: string,
): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if ((await runs.events(ownerUserId, runId)).some((event) => event.type === type)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${type}`);
}
