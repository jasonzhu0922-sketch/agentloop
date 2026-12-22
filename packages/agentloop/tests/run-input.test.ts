import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testPlanner } from "./fixtures/in-memory-decisions.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { HOST_WORK_POLICY } from "../src/runtime/work-policy.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import { runInputControl } from "../src/module-api/resolver.ts";
import { decideRunInput } from "../src/runtime/run-input-decision.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { RunInputRepository } from "../src/runtime/run-input-repository.ts";
import { RuntimeActionRepository } from "../src/runtime/runtime-action-repository.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { GraphDecisionRuntime } from "../src/planning/planner.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { TerminalCommitter } from "../src/runtime/terminal-committer.ts";
import { approvingTestAssessor, singleStepTestPlanner, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

async function seed(db: AppDatabase) {
  await db.prepare("INSERT INTO runs(id, owner_user_id, depth, allow_dangerous_tools, status, input, created_at) VALUES ('r', 'owner', 0, 0, 'running', 'Task', 1)").run();
}

test("Run input is ordered, owner scoped, idempotent across terminal retries and fenced against Tool dispatch", async () => {
  const db = new AppDatabase(":memory:");
  try {
    await seed(db);
    const queue = new RunInputRepository(db);
    await assert.rejects(queue.accept("other", "r", { requestId: "one", text: "hello" }), { code: "NOT_FOUND" });
    const [first, retry] = await Promise.all([queue.accept("owner", "r", { requestId: "one", text: "hello" }), queue.accept("owner", "r", { requestId: "one", text: "hello" })]);
    assert.equal(first.id, retry.id); assert.equal(first.seq, 1);
    await assert.rejects(queue.accept("owner", "r", { requestId: "one", text: "different" }), { code: "CONFLICT" });
    await assert.rejects(new RuntimeActionRepository(db).execute({ runId: "r", kind: "tool_call",  deadlineMs: 1000 }, async () => assert.fail("pending input must fence Tool effects")), { code: "STEER_PENDING" });
    const message = await queue.claim("r", "worker-one");
    await assert.rejects(queue.claim("r", "worker-two"), { code: "CONFLICT" });
    await assert.rejects(queue.finish(message!, "worker-two", "answered", {}), { code: "CONFLICT" });
    await queue.finish(message!, "worker-one", "answered", { explanation: "Working" });
    await queue.checkpoint("r");
    await db.transaction(async () => { await queue.assertDrained("r"); await db.prepare("UPDATE runs SET status = 'completed' WHERE id = 'r'").run(); });
    assert.equal((await queue.accept("owner", "r", { requestId: "one", text: "hello" })).status, "answered");
    await assert.rejects(queue.accept("owner", "r", { requestId: "two", text: "new" }), { code: "CONFLICT" });
  } finally { await db.close(); }
});

for (const boundary of ["before_dispatch", "tool_completed", "terminal_commit"] as const) test(`Steer at ${boundary} preserves receipts and fences stale effects`, async () => {
  const db = new AppDatabase(":memory:");
  let runs: RunService, injected = false, effects = 0, modelCalls = 0;
  const originalCommit = TerminalCommitter.prototype.commitCompleted;
  const inject = async (runId: string) => {
    if (injected) return;
    injected = true;
    await runs.submitInput("owner", runId, { requestId: "boundary-input", text: "How is it going?" });
  };
  if (boundary === "terminal_commit") TerminalCommitter.prototype.commitCompleted = async function(runId, planId, output) {
    await inject(runId);
    return originalCommit.call(this, runId, planId, output);
  };
  try {
    runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: HOST_WORK_POLICY }, database: db, skills: new SkillService(db),
      compiledPlan: singleStepTestPlanner, assessorFactory: approvingTestAssessor,
      tools: [{ name: "external_effect", description: "Record a confirmed external action", inputSchema: { type: "object" },
        executionMode: "exclusive", replaySafe: false, parse: value => value,
        execute: async context => { effects++; if (boundary === "tool_completed") await inject(context.grant.runId); return { receipt: "effect-confirmed" }; } }],
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (request.tools.some(tool => tool.name === "submit_run_input_decision")) {
          const properties = request.tools.find(tool => tool.name === "submit_run_input_decision")!.inputSchema.properties as any;
          assert.deepEqual(properties.userConstraints.anyOf, [{ type: "array", items: { type: "string", maxLength: 4000 } }, { type: "null" }]);
          assert.deepEqual(properties.effectiveGoal.type, ["string", "null"]);
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "decision", name: "submit_run_input_decision", arguments: { kind: "progress_question", explanation: "The recorded task is in progress." } }] };
        }
        modelCalls++;
        if (modelCalls === 1) {
          if (boundary === "before_dispatch") await inject(request.runId);
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "effect-one", name: "external_effect", arguments: {} }] };
        }
        if (boundary === "tool_completed") assert.ok(request.messages.some(message => message.role === "tool" && message.content.includes("effect-confirmed")), "resumed model must receive the committed receipt");
        return { content: "Task finished with the recorded evidence.", finishReason: "stop", toolCalls: [] };
      } }),
    });
    const run = await runs.execute("owner", "Answer the question using the available action.");
    assert.equal(run.status, "completed");
    assert.equal(effects, boundary === "before_dispatch" ? 0 : 1);
    assert.equal((await runs.inputMessages("owner", run.id))[0]?.status, "answered");
    const events = await runs.events("owner", run.id);
    assert.ok(events.findIndex(event => event.type === "run.input.decided") < events.findIndex(event => event.type === "run.completed"));
  } finally { TerminalCommitter.prototype.commitCompleted = originalCommit; await db.close(); }
});

test("input during initial planning pauses before admission and resumes the same Run after clarification", async () => {
  const db = new AppDatabase(":memory:");
  let runs: RunService, plans = 0, decisions = 0, executions = 0;
  const planner = singleStepTestPlanner();
  try {
    runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: HOST_WORK_POLICY }, database: db, skills: new SkillService(db), assessorFactory: approvingTestAssessor,
      compiledPlan: () => ({ plan: async task => {
        if (++plans === 1) await runs.submitInput("owner", task.runId, { requestId: "planning-input", text: "Use the other scope" });
        return planner.plan(task);
      } }),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async input => {
        if (input.tools.some(tool => tool.name === "submit_run_input_decision")) return {
          content: "", finishReason: "tool_calls", toolCalls: [{ id: "decision", name: "submit_run_input_decision", arguments: {
            kind: ++decisions === 1 ? "clarify" : "progress_question", explanation: "Which scope should be used?",
          } }],
        };
        executions++; return { content: "Completed in the confirmed scope.", finishReason: "stop", toolCalls: [] };
      } }),
    });
    let run = await runs.execute("owner", "Answer the question.");
    assert.equal(run.status, "running"); assert.equal(executions, 0);
    assert.equal((await db.prepare("SELECT id FROM plans WHERE run_id = ?").all(run.id)).length, 0);
    const request = await runs.currentHumanLoop("owner", run.id);
    assert.equal(request?.planId, undefined);
    await runs.respondHumanLoop("owner", run.id, request!.id, { clarification: "Keep the original scope" }, request!.revision);
    for (let attempt = 0; attempt < 100 && run.status === "running"; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 5)); run = await runs.get("owner", run.id);
    }
    assert.equal(run.status, "completed"); assert.equal(executions, 1);
    assert.deepEqual((await runs.inputMessages("owner", run.id)).map(message => message.status), ["needs_clarification", "answered"]);
  } finally { await db.close(); }
});

test("expired consumer can be replaced and cancellation preserves pending messages with a reason", async () => {
  const db = new AppDatabase(":memory:");
  try {
    await seed(db);
    const queue = new RunInputRepository(db);
    await queue.accept("owner", "r", { requestId: "one", text: "hello" });
    await queue.claim("r", "old", 1);
    const reclaimed = await queue.claim("r", "new");
    await assert.rejects(queue.finish(reclaimed!, "old", "applied", {}), { code: "CONFLICT" });
    await db.transaction(async () => { await queue.stop("r", "CANCELLED"); await db.prepare("UPDATE runs SET status = 'cancelled' WHERE id = 'r'").run(); });
    assert.equal((await queue.list("r"))[0]!.status, "unprocessed");
    assert.equal((await queue.list("r"))[0]!.decision?.reason, "CANCELLED");
  } finally { await db.close(); }
});

for (const kind of ["answer", "amend", "clarify"] as const) test(`active Run consumes ${kind} before assessing stale output`, async () => {
  const db = new AppDatabase(":memory:");
  let runs: RunService, injected = false, calls = 0, plans = 0, decisions = 0;
  const base = singleStepTestPlanner();
  try {
    runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: HOST_WORK_POLICY }, database: db, skills: new SkillService(db), assessorFactory: () => approvingTestAssessor(),
      compiledPlan: () => ({ plan: async task => { plans++; return await base.plan(task); } }),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (request.runId.startsWith("conversation-turn:")) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "intent", name: "resolve_conversation_turn", arguments: {
          mode: "execute", relation: "new_goal", inputs: [], effectiveGoal: "Answer the requested question.",
          taskIntent: { deliverables: [], operation: "answer" },
          evidenceStrategy: "none", userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
        } }] };
        if (request.tools.some(tool => tool.name === "submit_run_input_decision")) {
          decisions++;
          if (kind === "answer" || request.messages.at(-1)?.content === "progress while paused") {
            return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "progress", name: "submit_run_input_decision",
              arguments: { kind: "progress_question", explanation: "The task is in progress.", effectiveGoal: null, userConstraints: null, taskIntent: null } }] };
          }
          if (kind === "clarify" && decisions === 1) return { content: "", finishReason: "tool_calls",
            toolCalls: [{ id: "question", name: "submit_run_input_decision", arguments: { kind, explanation: "Which geographic scope?" } }] };
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "decision", name: "submit_run_input_decision", arguments: {
            kind: "amend", explanation: "Focus the answer on East China.",
            effectiveGoal: "Answer the requested question, focused on East China.", userConstraints: ["Focus on East China"],
            taskIntent: { deliverables: [], operation: "answer" },
          } }] };
        }
        calls++;
        if (!injected) {
          injected = true;
          await runs.submitInput("owner", request.runId, { requestId: "steer-one", text: kind === "answer" ? "How is it going?" : "Focus on East China" });
          return { content: "Stale draft", finishReason: "stop", toolCalls: [] };
        }
        return { content: "The answer focused on East China.", finishReason: "stop", toolCalls: [] };
      } }),
    });
    let run = await runs.executeConversation("owner", "Answer the requested question.");
    if (kind === "clarify") {
      assert.equal(run.status, "running");
      const request = await runs.currentHumanLoop("owner", run.id);
      assert.equal(request?.resume.mode, "run_input");
      assert.equal(calls, 1, "ambiguous input pauses the original execution");
      // Durable acceptance without an in-process wake models a lost wake/restart scan.
      await new RunInputRepository(db).accept("owner", run.id, { requestId: "paused-progress", text: "progress while paused" });
      await runs.reconcileRunInputs([run.id]);
      assert.equal((await runs.currentHumanLoop("owner", run.id))?.id, request!.id);
      assert.equal((await runs.currentHumanLoop("owner", run.id))?.revision, request!.revision);
      assert.equal((await runs.inputMessages("owner", run.id))[1]?.status, "answered");
      await runs.respondHumanLoop("owner", run.id, request!.id, { clarification: "Focus on East China" }, request!.revision);
      for (let attempt = 0; attempt < 100 && run.status === "running"; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 5)); run = await runs.get("owner", run.id);
      }
    }
    assert.equal(run.status, "completed", JSON.stringify((await runs.events("owner", run.id)).filter(e => /failed|waiting/.test(e.type))));
    assert.equal(run.output, "The answer focused on East China.");
    const messages = await runs.inputMessages("owner", run.id);
    assert.equal(messages[0]!.status, kind === "answer" ? "answered" : kind === "clarify" ? "needs_clarification" : "applied");
    if (kind === "clarify") assert.equal(messages[2]?.status, "applied");
    assert.equal(plans, kind === "answer" ? 1 : 2); assert.equal(calls, 2);
    const plan = (await runs.plan("owner", run.id)).plan;
    assert.equal(plan.version, kind === "answer" ? 1 : 2);
    assert.ok(!(await runs.events("owner", run.id)).some(e => e.type === "plan.step.completed" && e.data.output === "Stale draft"));
  } finally { await db.close(); }
});

test("Steer replans a follow-up with its existing prior Result exactly once", async () => {
  const db = new AppDatabase(":memory:");
  let runs: RunService, followup = false, injected = false, steerPlans = 0, selectedResultId: string | undefined;
  const base = singleStepTestPlanner();
  const intent = { schema: "agentloop.conversationTaskIntent/v1", operation: "answer", requiresExecution: true,
    deliverables: [{ targetId: "answer", purpose: "Answer the question", expectedArtifactCount: 1, action: "none", kind: "none", surface: "conversation" }] };
  try {
    runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: HOST_WORK_POLICY }, database: db, skills: new SkillService(db), assessorFactory: approvingTestAssessor,
      compiledPlan: model => ({ plan: async task => {
        if (task.roundResultBindings === undefined) return base.plan(task);
        steerPlans++;
        selectedResultId = task.roundResultBindings[0]?.result.resultId;
        return new GraphDecisionRuntime(testPlanner, model).plan(task);
      } }),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (request.runId.startsWith("conversation-turn:")) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "intent", name: "resolve_conversation_turn", arguments: {
          mode: "execute", relation: "refine_prior", inputs: [{ id: "result_candidate_1" }],
          effectiveGoal: "Explain the prior result.", taskIntent: { deliverables: [], operation: "answer" }, evidenceStrategy: "none", userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
        } }] };
        if (request.tools.some(tool => tool.name === "submit_run_input_decision")) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "decision", name: "submit_run_input_decision", arguments: {
          kind: "amend", explanation: "Broaden the answer.", effectiveGoal: "Explain all of the prior result.", userConstraints: ["Include all records"], taskIntent: { deliverables: [], operation: "answer" },
        } }] };
        if (request.tools.some(tool => tool.name === "submit_outcome_plan")) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "plan", name: "submit_outcome_plan", arguments: {
          schema: "agentloop.planDraft/v2",
          leaves: [{ key: "answer", objective: "Explain all of the prior result.", targetIds: ["answer"],
            inputs: [{ kind: "result", id: selectedResultId }],
            execution: { kind: "capabilities", capabilityIds: ["conversation_delivery"] } }],
        } }] };
        if (followup && !injected) {
          injected = true;
          await runs.submitInput("owner", request.runId, { requestId: "steer", text: "Include all records" });
          return { content: "Stale answer", finishReason: "stop", toolCalls: [] };
        }
        if (followup && !request.messages.some(message => message.role === "tool" && message.name === "read_result")) {
          const binding = request.runtimeContext?.resultBindings?.[0];
          assert.ok(binding, "Steer must preserve the original Result binding in the unified Context");
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "read-prior", name: "read_result", arguments: { resultId: binding.result.resultId } }] };
        }
        return { content: followup ? "All records are included." : "Prior result.", finishReason: "stop", toolCalls: [] };
      } }),
    });
    const prior = await runs.execute("owner", "Produce the prior result.");
    assert.equal(prior.status, "completed");
    followup = true;
    const run = await runs.executeConversation("owner", "Explain the prior result.", { conversationId: prior.conversationId });
    assert.equal(run.status, "completed", JSON.stringify((await runs.events("owner", run.id)).filter(event => /failed|waiting/.test(event.type))));
    assert.equal((await runs.inputMessages("owner", run.id))[0]?.status, "applied");
    const plan = (await runs.plan("owner", run.id)).plan;
    assert.equal(plan.version, 2);
    assert.equal(plan.resultBindings?.length, 1);
    assert.equal(plan.resultBindings?.[0]?.relation, "refine_prior");
    assert.equal(steerPlans, 1);
  } finally { await db.close(); }
});

for (const scenario of ["corrected", "exhausted"] as const) test(`Steer Admission ${scenario} preserves the last committed graph`, async () => {
  const db = new AppDatabase(":memory:");
  let runs: RunService, injected = false, plans = 0;
  const base = singleStepTestPlanner();
  const intent = { schema: "agentloop.conversationTaskIntent/v1", operation: "answer", requiresExecution: true,
    deliverables: [{ targetId: "answer", purpose: "Answer the question", expectedArtifactCount: 1, action: "none", kind: "none", surface: "conversation" }] };
  try {
    runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: HOST_WORK_POLICY }, database: db, skills: new SkillService(db), assessorFactory: approvingTestAssessor,
      compiledPlan: () => ({ plan: async task => {
        if (task.planningExtensionContexts?.some(context => context.kind === "steer")) {
          plans++;
          const content = task.planningExtensionContexts[0]!.content as { revisionFeedback: { feedback: string }[] };
          if (content.revisionFeedback.length) assert.match(content.revisionFeedback.at(-1)!.feedback, /canonical target|target.*unknown|unknown.*target/i);
          if ((scenario === "exhausted" || plans === 1)) {
            const invalid = await base.plan(task);
            return { ...invalid, steps: invalid.steps.map(step => ({ ...step, targetIds: ["unissued-target"] })) };
          }
        }
        return base.plan(task);
      } }),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (request.runId.startsWith("conversation-turn:")) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "intent", name: "resolve_conversation_turn", arguments: {
          mode: "execute", relation: "new_goal", inputs: [], effectiveGoal: "Answer the question.", taskIntent: { deliverables: [], operation: "answer" },
          evidenceStrategy: "none", userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
        } }] };
        if (request.tools.some(tool => tool.name === "submit_run_input_decision")) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "decision", name: "submit_run_input_decision", arguments: {
          kind: "amend", explanation: "Use the shorter answer.", effectiveGoal: "Answer briefly.", userConstraints: ["Be brief"], taskIntent: { deliverables: [], operation: "answer" },
        } }] };
        if (!injected) { injected = true; await runs.submitInput("owner", request.runId, { requestId: "steer", text: "Be brief" }); }
        return { content: "A brief answer.", finishReason: "stop", toolCalls: [] };
      } }),
    });
    const run = await runs.executeConversation("owner", "Answer the question.").catch(error => {
      assert.equal(scenario, "exhausted");
      assert.equal(error.code, "PLAN_NOT_ADMITTED");
      assert.equal(error.details.initialPlanningTechnicalFailure, true);
      return runs.get("owner", error.details.runId);
    });
    const events = await runs.events("owner", run.id);
    assert.equal(plans, 2);
    assert.equal(events.filter(event => event.type === "plan.steer_revision_attempt_failed").length, scenario === "exhausted" ? 2 : 1);
    assert.equal(events.some(event => event.type === "plan.steer_revision_assessed"), false, "Admission does not invoke model Plan QA");
    assert.equal(events.filter(event => event.type === "plan.steer_revision_admitted").length, scenario === "exhausted" ? 0 : 1);
    assert.equal((await runs.inputMessages("owner", run.id))[0]?.status, scenario === "exhausted" ? "unprocessed" : "applied");
    assert.equal(run.status, scenario === "exhausted" ? "failed" : "completed");
    const starts = events.filter(event => event.type === "run.input.decision_attempt_started");
    assert.equal(starts.length, 1);
    assert.equal(new Set(starts.map(event => event.data.requestId)).size, starts.length);
    assert.ok(starts.every(event => event.data.actionId && event.data.messageId));
    assert.ok(events.every(event => !Object.hasOwn(event.data, "privateResolverDraft")));
    if (scenario === "exhausted") {
      assert.ok(!events.some(event => event.type === "run.waiting_user"));
      assert.equal((await runs.plan("owner", run.id)).plan.version, 1);
      assert.equal(events.filter(event => event.type === "run.input.decision_received").length, 1);
    }
  } finally { await db.close(); }
});

test("steering cannot smuggle amendments or select unavailable inputs", () => {
  const { parse } = runInputControl(["issued"]);
  const change = { kind: "amend", explanation: "Use the selected input", effectiveGoal: "Review that input",
    taskIntent: null, userConstraints: [], inputs: [{id:"issued"}] };
  assert.deepEqual(parse(change), change);
  for (const kind of ["cancel", "clarify", "progress_question", ["cancel"]])
    assert.throws(() => parse({ ...change, kind }), { code: "PLANNING_ERROR" });
  for (const inputs of [[], [{id:"removed"}], [{id:"issued"}, {id:"issued"}], "current_attachments"])
    assert.throws(() => parse({ ...change, inputs }), { code: "PLANNING_ERROR" });
  assert.throws(() => parse({ ...change, replaceWithUploadIds: ["removed"] }), { code: "PLANNING_ERROR" });
  assert.throws(() => runInputControl([]).parse(change), { code: "PLANNING_ERROR" });
});

for (const Model of [OpenAICompatibleModel, ResponsesModel]) for (const layout of ["stable-prefix-v1", "history-prefix-v1"] as const)
test("steering projects only the current input contract on " + Model.name + " " + layout, async t => {
  const requests: any[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    requests.push(body);
    const tool = body.tools[0].function ?? body.tools[0];
    const args = JSON.stringify({ kind: "progress_question", explanation: "Work is in progress." });
    return Response.json(Model === ResponsesModel
      ? { id: "r", status: "completed", output: [{ type: "function_call", call_id: "s", name: tool.name, arguments: args }] }
      : { choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: "", tool_calls: [
          { id: "s", type: "function", function: { name: tool.name, arguments: args } }] } }] });
  });
  const model = new Model({ baseUrl: "https://fixture.invalid/v1", apiKey: "fixture", model: "fixture",
    contextWindowTokens: 128000, maxOutputTokens: 4096, maxAttempts: 1, promptLayout: layout });
  const file = { id: "removed-input", name: "submitted", extension: "", attachedToThisRun: true,
    status: "ready" as const, chunkCount: 1, truncated: false };
  for (const uploads of [[file], []]) {
    const decision = await decideRunInput({ decisions: testDecisions, model, uploads, evidence: {},
      message: { id: "m", runId: "r", requestId: "msg", text: "How far along?", status: "processing", seq: 1, createdAt: 1, updatedAt: 1 } });
    assert.equal(decision.kind, "answer");
  }
  const prefix = (body: any) => (body.instructions ?? body.messages[0].content).split("<runtime_context")[0];
  assert.equal(prefix(requests[0]), prefix(requests[1]));
  assert.match(prefix(requests[0]), /Test resolver for run_input/);
  for (const [index, body] of requests.entries()) {
    assert.equal(body.tools.length, 1);
    const tool = body.tools[0].function ?? body.tools[0];
    assert.equal(tool.name, "submit_run_input_decision");
    assert.equal(!!tool.parameters.properties.inputs, index === 0);
    if (!index) assert.match(JSON.stringify(tool.parameters), /removed-input/);
    else assert.doesNotMatch(JSON.stringify(body), /removed-input/);
    if (layout === "history-prefix-v1") assert.ok(["system", "developer"].includes((body.messages ?? body.input).at(-1).role));
  }
});
