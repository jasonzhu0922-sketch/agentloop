import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { PlanRepository } from "../src/planning/plan-repository.ts";
import type { ModelInvocation, ModelResponse } from "../src/runtime/contracts.ts";
import { approvingTestAssessor, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";
import type { RuntimeTool } from "../src/tools/tool-registry.ts";
import type { AgentLoopMemoryPlugin } from "../src/runtime/memory-plugin.ts";
import { AppError } from "../src/shared/errors.ts";

import { openingCheckpoint, resumeOpening, resumeOpeningCorrection } from "../src/runtime/first-decision-checkpoint.ts";
import { publicRunEvent } from "../src/runtime/runtime-event-query-service.ts";
import { bindConversationChoice, conversationTurnResolutionFromEvents, conversationTurnTool } from "../src/runtime/resolver-binding.ts";
import { applyResolverFieldEdits, resolverCorrectionTool } from "../src/runtime/resolver-repair.ts";
import { decideConversationWork } from "../src/runtime/conversation-resolution.ts";
import { createRuntimeClock } from "../src/runtime/runtime-clock.ts";
import { firstDecisionOptions } from "../src/runtime/first-decision.ts";
import { bindResolver, prepareResolver } from "../src/runtime/resolver-module.ts";
import { decideRunInput } from "../src/runtime/run-input-decision.ts";
import { OPEN_WORK_POLICY, freezeWorkPolicy } from "../src/runtime/work-policy.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";

test("work policy and planner support are validated before a run starts", async t => {
  const database = new AppDatabase(":memory:");
  t.after(() => database.close());
  const options = { database, skills: new SkillService(database), modelFactory: () => { throw Error("unused"); } };
  assert.throws(() => new RunService({ ...options, decisions: { ...testDecisions, workPolicy: undefined } } as any), /work policy/);
  assert.throws(() => new RunService({ ...options, decisions: { ...testDecisions, planner: undefined } } as any), /explicit Planner/);
  const planner = { ...testDecisions.planner, descriptor: { ...testDecisions.planner.descriptor, purposes: ["work_graph"] as const } };
  assert.throws(() => new RunService({ ...options, decisions: { ...testDecisions, planner } }), /explicit Planner/);
  const runs = new RunService({ ...options, decisions: { ...testDecisions, planner, workPolicy: RESOLVER_ONLY_TEST_POLICY } });
  await runs.closeRunEvents();
});

test("Resolver registration fails closed for missing or unsupported decision purposes", async t => {
  const database = new AppDatabase(":memory:");
  t.after(() => database.close());
  const options = { database, skills: new SkillService(database), modelFactory: () => { throw Error("unused"); } };
  assert.throws(() => new RunService({ ...options, decisions: { ...testDecisions, resolver: undefined } } as any), /resolver\/v4/);
  for (const change of [{ contract: "resolver/unknown" }, { purposes: ["conversation"] }, { kind: "deterministic" }]) {
    const resolver = { ...testDecisions.resolver, descriptor: { ...testDecisions.resolver.descriptor, ...change } };
    assert.throws(() => new RunService({ ...options, decisions: { ...testDecisions, resolver } } as any), /resolver\/v4/);
  }
});

test("Resolver sees immutable copies and can only return a preparation for its own purpose", () => {
  const facts = { catalog: [{ id: "known" }] };
  const correction = { candidate: { value: [1] } };
  const view = { purpose: "conversation" as const, facts, userText: "request",
    historyReviewOnly: false, reconstructing: false, hasHistory: false };
  const base = testDecisions.resolver;
  let checked = false;
  prepareResolver({ ...base, prepare(input, retry) {
    assert.notEqual(input.facts, facts);
    assert.ok(Object.isFrozen((input.facts.catalog as any)[0]));
    assert.ok(Object.isFrozen((retry?.candidate as any).value));
    checked = true;
    return base.prepare(input);
  } }, view, correction);
  assert.ok(checked);
  assert.ok(!Object.isFrozen(facts.catalog[0]));
  for (const value of [{ kind: "model", prompt: { instructions: "ok", tools: [] } },
    { kind: "model", prompt: { instructions: "ok" }, authorization: true },
    { kind: "proposal", proposal: { control: "clarify_goal", arguments: {} } }]) {
    assert.throws(() => prepareResolver({ ...base, prepare: () => value as any }, view), /preparation is invalid/);
  }
});

test("model and deterministic Resolver share binding without manufacturing a model request", async () => {
  const context = { submissionRunIds: {}, sources: [], visibleDirectories: [] };
  const args = { mode: "reply", effectiveGoal: "Explain the relation", taskIntent: { fileRequests: [] },
    evidenceStrategy: "none", requiredCapabilityReferences: [] };
  const events: string[] = [];
  const emit = async event => { events.push(event.type); };
  let calls = 0;
  const model = { completeWithRequestTelemetry: async request => {
    calls++;
    assert.match(request.systemPrompt, /Test resolver for conversation/);
    return call("resolve_conversation_turn", args);
  } };
  const resolve = decisions => decideConversationWork(decisions, model, emit, args.effectiveGoal, [], context);
  const reference = await resolve(bindResolver(testDecisions, RESOLVER_ONLY_TEST_POLICY));
  assert.ok(events.includes("conversation.turn.attempt_started"));
  events.length = 0;
  const direct = proposal => bindResolver({ resolver: {
    descriptor: { id: "test.direct", version: "1", kind: "deterministic", contract: "resolver/v4",
      purposes: ["conversation", "run_input"] },
    prepare: () => ({ kind: "proposal", proposal }),
  } }, RESOLVER_ONLY_TEST_POLICY);
  const submit = value => resolve(direct({ control: "resolve_conversation_turn", arguments: value }));
  const result = await submit(args);
  assert.equal(result.opening, undefined);
  assert.deepEqual(result.resolution, { ...reference.resolution, source: "deterministic" });
  assert.equal(conversationTurnResolutionFromEvents([{ type: "conversation.turn.resolved",
    data: { ...result.resolution } }])?.source, "deterministic");
  await assert.rejects(submit({ ...args, grant: true }), /current control/);
  await assert.rejects(submit({ ...args, taskIntent: { fileRequests: [], operation: "transform_artifact" } }), { code: "PLANNING_ERROR" });
  const steer = value => decideRunInput({ decisions: direct({ control: "submit_run_input_decision", arguments: value }),
    message: { id: "message", runId: "run", seq: 1, text: "progress?" } as any, evidence: {}, emit, model: model as any });
  assert.deepEqual(await steer({ kind: "progress_question", explanation: "pending" }), { kind: "answer", explanation: "pending" });
  await assert.rejects(steer({ kind: "amend", explanation: "pending" }), { code: "PLANNING_ERROR" });
  assert.deepEqual(events, []);
  assert.equal(calls, 1);
});

test("host work policy restricts both the first control and rejected out-of-policy responses", () => {
  const resolver = conversationTurnTool({ sources: [], visibleDirectories: [] });
  const catalog = { skillIds: ["skill"], capabilityIds: [] };
  for (const allowFirstMethods of [true, false]) {
    const policy = freezeWorkPolicy({ ...OPEN_WORK_POLICY, allowFirstMethods, allowFirstAnswer: !allowFirstMethods });
    const first = firstDecisionOptions(catalog, resolver, undefined, policy);
    assert.deepEqual(first.controls.map(t => t.name), ["submit_first_decision"]);
    const titles = (first.controls[0].inputSchema as any).oneOf.map(branch => branch.title);
    assert.deepEqual(titles, allowFirstMethods ? ["work", "clarification"] : ["work", "answer", "clarification"]);
    const forbidden = allowFirstMethods ? { output: "answer" } : { taskIntent: {}, skillIds: [], evidenceStrategy: "none" };
    const result = first.read(call("submit_first_decision", forbidden), "request", { id: "r", phase: "planning", content: "" });
    assert.ok("feedback" in result && result.feedback.includes("unavailable"));
  }
  assert.throws(() => freezeWorkPolicy({ ...OPEN_WORK_POLICY, allowReplan: null as any }), /Invalid work policy/);
});

const call = (name: string, args: unknown): ModelResponse => ({
  content: "", finishReason: "tool_calls", toolCalls: [{ id: "first", name, arguments: args }],
});
const amount: RuntimeTool = {
  name: "read_amount", description: "Read amount", source: { id: "books", transport: "mcp" },
  effect: "read", executionMode: "parallel", replaySafe: true, parse: value => value,
  execute: async () => ({ amount: 42, evidenceReceipt: { schema: "agentloop.toolEvidenceReceipt/v1",
    evidenceKinds: { satisfied: ["source_summary"], caveated: [], failed: [] } } }),
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  capabilities: [{ id: "books.amount", category: "business", description: "Read amount" }],
};

async function exercise(input: string, tools: RuntimeTool[], respond: (request: ModelInvocation, index: number) => ModelResponse, allowDangerousTools = false, memory?: AgentLoopMemoryPlugin) {
  const db = new AppDatabase(":memory:");
  const requests: ModelInvocation[] = [];
  try {
    const runs = new RunService({ decisions: testDecisions, database: db, assessmentMode: "auto_approve", skills: new SkillService(db), tools, memory,
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        requests.push(request);
        return respond(request, requests.length);
      } }) });
    const run = await runs.executeConversation("owner", input, { allowDangerousTools });
    await runs.whenRunIdle(run.id);
    const events = await runs.events("owner", run.id);
    const plans = await new PlanRepository(db).listByRun(run.id).catch(error => {
      if (error instanceof AppError && error.code === "NOT_FOUND") return [];
      throw error;
    });
    return { requests, events, finished: await runs.get("owner", run.id), plans };
  } finally { await db.close(); }
}

test("opening checkpoints retain rejected method scope and never expose provider data", () => {
  const resolver = conversationTurnTool({ sources: [], visibleDirectories: [] });
  const catalog = { skillIds: ["keep"], capabilityIds: ["allowed"] };
  const first = firstDecisionOptions(catalog, resolver);
  const context = { id: "r", phase: "planning" as const, content: "" };
  const decision = first.read(call("submit_first_decision", { taskIntent: { fileRequests: [] }, evidenceStrategy: "none",
    skillIds: ["keep"], capabilityIds: ["unavailable"] }), "request", context);
  assert.ok("repair" in decision && decision.repair);
  const rejected = { type: "conversation.turn.resolution_rejected", data: {
    resolverBasis: "basis", requestId: "first", privatePlanDraft: { correction: decision.repair } } };
  const saved = JSON.parse(JSON.stringify([rejected]));
  assert.deepEqual(resumeOpeningCorrection(saved, "changed", catalog), {});
  const restored = resumeOpeningCorrection(saved, "basis", catalog);
  assert.ok(restored.correction);
  const correction = firstDecisionOptions(catalog, resolver, restored.correction);
  assert.deepEqual(Object.keys((correction.controls[0].inputSchema as any).properties), ["capabilityIds"]);
  const result = correction.read(call("submit_first_decision", { capabilityIds: ["allowed"] }), "request", context);
  assert.ok("methods" in result);
  assert.deepEqual(result.methods, { skillIds: ["keep"], capabilityIds: ["allowed"] });

  const completed = { type: "model.request.completed", data: { requestId: "second", purpose: "first_decision" } };
  const resolved = { type: "conversation.turn.resolved", data: {
    privatePlanDraft: openingCheckpoint({ ...result, requestId: "second" }, "scope") } };
  assert.deepEqual(resumeOpening([completed, resolved], "scope", OPEN_WORK_POLICY)?.methods, result.methods);
  assert.equal(resumeOpening([completed, resolved], "changed", OPEN_WORK_POLICY), undefined);
  assert.equal(resumeOpening([resolved], "scope", OPEN_WORK_POLICY), undefined);
  const candidate = openingCheckpoint({ requestId: "second", resolutionInput: {},
    candidate: { content: "candidate", reasoningContent: "sensitive", finishReason: "stop", toolCalls: [] } }, "scope");
  assert.doesNotMatch(JSON.stringify(candidate), /sensitive/);
  assert.deepEqual(publicRunEvent({ ...resolved, seq: 1, createdAt: 1 }).data, {});
  const answer = { ...resolved, data: { privatePlanDraft: candidate } };
  assert.equal(resumeOpening([completed, answer], "scope", OPEN_WORK_POLICY)?.candidate?.content, "candidate");
  assert.equal(resumeOpening([completed, answer, { type: "plan.admitted", data: {} }], "scope", OPEN_WORK_POLICY), undefined);
  assert.throws(() => resumeOpening([completed, { ...answer, data: { privatePlanDraft: { ...candidate, schema: "agentloop.firstDecision/v1" } } }],
    "scope", OPEN_WORK_POLICY), (error: any) => error.details.reason === "retired_first_decision");
  assert.throws(() => resumeOpeningCorrection([{ type: "conversation.turn.resolution_rejected", data: {
    resolverBasis: "old-basis", privatePlanDraft: { correction: { candidate: {}, taskIntent: {}, evidenceStrategy: "none" } },
  } }], "new-basis", catalog), (error: any) => error.details.reason === "retired_first_decision");
});

test("first candidate reaches formal delivery once without a second model response", async () => {
  const answer = "A triangle has three sides.";
  const result = await exercise("How many sides does a triangle have?", [], () => call("submit_first_decision", { output: answer }));
  assert.deepEqual(result.requests[0].tools.map(t => t.name), ["submit_first_decision"]);
  assert.equal(result.requests.length, 1);
  assert.equal(result.finished.status, "completed");
  assert.equal(result.events.filter(e => e.type === "conversation.turn.resolved").length, 1);
  assert.equal(result.plans.length, 1);
  assert.ok(JSON.stringify(result.finished).includes(answer));
});

for (const [input, output] of [
  ["你好", "你好！有什么我可以帮你的吗？"],
  ["把‘会议改到周五’改得礼貌一点", "会议调整至周五，感谢您的理解与配合。"],
  ["17 加 25 等于多少？", "42。"],
  ["解释一下什么是递归", "递归是一个过程在求解时调用自身，并在满足终止条件时停止。"],
]) test(`a complete first answer is inherited and formally delivered: ${input}`, async () => {
  // Verify the decision boundary independently of RunService completion.
  const decision = await decideConversationWork(testDecisions, { completeWithRequestTelemetry: async () =>
    call("submit_first_decision", { output }) }, async () => {}, input, [], {
    submissionRunIds: {}, sources: [], visibleDirectories: [], openingPolicy: OPEN_WORK_POLICY,
    runtimeClock: createRuntimeClock(Date.UTC(2026, 11, 22), "UTC"),
  });
  assert.equal(decision.resolution.mode, "reply");
  assert.equal(decision.opening?.candidate?.content, output);
  assert.deepEqual(decision.opening?.candidate?.toolCalls, []);
  assert.equal(decision.opening?.methods, undefined);

  const result = await exercise(input, [amount], (_, index) => {
    assert.equal(index, 1, "Execution must consume the submitted answer instead of generating it again");
    return call("submit_first_decision", { output });
  });
  assert.equal(result.requests.length, 1);
  assert.equal(result.finished.status, "completed");
  assert.equal(result.finished.output, output);
  assert.equal(result.plans.length, 1);
  assert.equal(result.events.filter(e => e.type === "model.request.completed" && e.data.purpose === "first_decision").length, 1);
  assert.equal(result.events.filter(e => e.type === "assistant.committed" && e.data.content === output).length, 1);
  assert.equal(result.events.filter(e => e.type === "candidate.approved").length, 1);
  assert.equal(result.events.filter(e => e.type === "plan.step.completed").length, 1);
  assert.equal(result.events.filter(e => e.type === "run.completed" && e.data.output === output).length, 1);
});

test("run 2a7832c4 classification has no answer candidate and still requires execution", async () => {
  const args = { taskIntent: { fileRequests: [] }, evidenceStrategy: "none",
    requiredCapabilityReferences: [], memoryIntents: [] };
  const decision = await decideConversationWork(testDecisions, { completeWithRequestTelemetry: async () =>
    call("submit_first_decision", args) }, async () => {}, "你好", [], {
    submissionRunIds: {}, sources: [], visibleDirectories: [], openingPolicy: OPEN_WORK_POLICY,
  });
  assert.equal(decision.resolution.mode, "reply");
  assert.equal(decision.opening?.candidate, undefined);
  const result = await exercise("你好", [], (_, index) => index === 1
    ? call("submit_first_decision", args) : { content: "你好！", finishReason: "stop", toolCalls: [] });
  assert.equal(result.requests.length, 2);
  assert.equal(result.requests[1].phase, "execution");
  assert.equal(result.finished.output, "你好！");
  assert.equal(result.finished.status, "completed");
});

test("an inherited first answer still passes the application's formal delivery check", async t => {
  const database = new AppDatabase(":memory:");
  const checked: string[] = [];
  let calls = 0;
  const base = approvingTestAssessor();
  const runs = new RunService({ decisions: testDecisions, database, skills: new SkillService(database), assessmentMode: "auto_approve",
    assessorFactory: () => ({ assess: async input => {
      const output = input.evidence.candidateOutput;
      checked.push(output);
      const result = await base.assess(input);
      const approved = output === "42";
      return { ...result, approved, feedback: approved ? "" : "The requested amount is missing from the candidate.",
        criteria: result.criteria.map(criterion => ({ ...criterion, satisfied: approved })) };
    } }),
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async () => ++calls === 1
      ? call("submit_first_decision", { output: "A number." }) : { content: "42", finishReason: "stop", toolCalls: [] } }),
  });
  t.after(async () => { await runs.closeRunEvents(); await database.close(); });
  const run = await runs.executeConversation("owner", "Reply with the amount 42.");
  assert.deepEqual(checked, ["A number.", "42"]);
  assert.equal(calls, 2, "A real rejection, rather than a routine handoff, requires another generation");
  assert.equal(run.status, "completed");
  assert.equal(run.output, "42");
  const events = await runs.events("owner", run.id);
  assert.ok(events.some(e => e.type === "candidate.rejected" && e.data.output === "A number."));
  assert.equal(events.filter(e => e.type === "run.completed").length, 1);
});

test("first methods perform required retrieval once before delivering the observed answer", async () => {
  let reads = 0;
  const reader = { ...amount, execute: async context => { reads++; return amount.execute(context); } };
  const result = await exercise("检索当前账目金额，并根据来源回答。", [reader], (_, index) => index === 1
    ? call("submit_first_decision", { taskIntent: { fileRequests: [] }, capabilityIds: ["books.amount"], evidenceStrategy: "source_grounded" })
    : index === 2 ? call("read_amount", {}) : { content: "账目来源显示当前金额为 42。", finishReason: "stop", toolCalls: [] });
  const resolution = result.events.find(e => e.type === "conversation.turn.resolved")!.data;
  assert.equal(resolution.evidenceDemand, "source_grounded");
  assert.equal(reads, 1);
  assert.equal(result.requests.length, 3);
  assert.equal(result.finished.status, "completed");
  assert.equal(result.finished.output, "账目来源显示当前金额为 42。");
});

test("first constraints retain strict source and time requirements instead of supplying an answer", async () => {
  const result = await decideConversationWork(testDecisions, { completeWithRequestTelemetry: async () =>
    call("submit_first_decision", { taskIntent: { fileRequests: [] }, capabilityIds: ["books.amount"], evidenceStrategy: "strict_user_source",
      requiredCapabilityReferences: [{ kind: "tool_source", reference: "books", instructionQuote: "只从 books 查询" }],
      timeRequirements: [{ kind: "interval", expression: "2026年", period: "2026" }] }) }, async () => {},
  "只从 books 查询2026年的账目，并核实来源。", [], {
    submissionRunIds: {}, sources: [], visibleDirectories: [], openingPolicy: OPEN_WORK_POLICY, availableTools: [amount],
    runtimeClock: createRuntimeClock(Date.UTC(2026, 11, 22), "UTC"),
  });
  assert.equal(result.opening?.candidate, undefined);
  assert.equal(result.resolution.evidenceDemand, "strict_user_source");
  assert.equal(result.resolution.requiredCapabilityReferences[0].reference, "books");
  assert.equal(result.resolution.temporalScope?.startInclusive, "2026-01-01T00:00:00.000Z");
  assert.equal(result.resolution.temporalScope?.endExclusive, "2027-01-01T00:00:00.000Z");
});

test("a functional requirement misclassified as a provider reopens only the name and keeps the selected capability", async () => {
  const result = await exercise("请使用查账工具。按实际记录回答金额。", [amount], (request, index) => {
    if (index === 1) return call("submit_first_decision", {
      taskIntent: { operation: "lookup", fileRequests: [] }, evidenceStrategy: "source_grounded",
      userConstraints: [{ op: "add", id: "u1" }], capabilityIds: ["books.amount"],
      requiredCapabilityReferences: [{ kind: "tool_source", reference: "查账工具" }],
    });
    if (index === 2) {
      assert.equal(request.tools[0].name, "submit_conversation_turn_correction");
      const schema = request.tools[0].inputSchema as any;
      assert.deepEqual(schema.properties.edits.items.anyOf.map((s: any) => s.properties.pointer.enum),
        [["/requiredCapabilityReferences/0"], ["/requiredCapabilityReferences/0"]]);
      assert.doesNotMatch(request.runtimeContext!.content, /"availableTools"|"availableSkills"/);
      return call(request.tools[0].name, { edits: [{ pointer: "/requiredCapabilityReferences/0", remove: true }] });
    }
    if (index === 3) return call("read_amount", {});
    return { content: "账目金额为 42。", finishReason: "stop", toolCalls: [] };
  });
  assert.equal(result.finished.status, "completed");
  const resolved = result.events.find(e => e.type === "conversation.turn.resolved")!.data;
  assert.deepEqual(resolved.requiredCapabilityReferences, []);
  assert.deepEqual(resolved.userConstraints, ["请使用查账工具"]);
  assert.ok(!Object.hasOwn(resolved, "privatePlanDraft"));
  assert.ok(result.plans[0].steps[0].executionBinding.requiredCapabilities.includes("books.amount"));
  assert.equal(result.events.filter(e => e.type === "tool.completed" && e.data.toolName === "read_amount").length, 1);
  assert.equal(result.requests.length, 4);
});

test("reopening identity repair keeps the named provider, operating restriction and independent selection", async () => {
  const input = "只用 books 的查账工具查询。";
  const events: any[] = [];
  const context = { sources: [], visibleDirectories: [], submissionRunIds: {}, availableTools: [amount],
    openingPolicy: OPEN_WORK_POLICY, runtimeClock: createRuntimeClock(Date.UTC(2026, 11, 22), "UTC") };
  const run = (interrupt: boolean) => decideConversationWork(testDecisions, { completeWithRequestTelemetry: async request => {
    if (interrupt) return call("submit_first_decision", {
      taskIntent: { fileRequests: [] }, capabilityIds: ["books.amount"], userConstraints: [{ op: "add", id: "u1" }],
      requiredCapabilityReferences: [
        { kind: "tool_source", reference: "books", instructionQuote: "只用 books" },
        { kind: "tool", reference: "查账工具", instructionQuote: "查账工具" },
      ],
    });
    assert.equal(request.tools[0].name, "submit_conversation_turn_correction");
    const options = (request.tools[0].inputSchema as any).properties.edits.items.anyOf;
    for (const option of options) assert.deepEqual(option.properties.pointer.enum, ["/requiredCapabilityReferences/1"]);
    return call(request.tools[0].name, { edits: [{ pointer: "/requiredCapabilityReferences/1", remove: true }] });
  } }, async event => {
    events.push(structuredClone(event));
    if (interrupt && event.type === "conversation.turn.resolution_rejected") throw Error("interrupted");
  }, input, [], context, undefined, [...events]);
  await assert.rejects(run(true), /interrupted/);
  const result = await run(false);
  assert.deepEqual(result.resolution.requiredCapabilityReferences, [{ kind: "tool_source", reference: "books" }]);
  assert.deepEqual(result.resolution.userConstraints, ["只用 books 的查账工具查询"]);
  assert.deepEqual(result.opening?.methods?.capabilityIds, ["books.amount"]);
});

test("choosing a capable service cannot discharge an explicit unavailable provider", async () => {
  const reference = { kind: "tool_source", reference: "Northwind" };
  const confirmed = { ...reference, instructionQuote: "Use only Northwind" };
  for (const preconfirmed of [false, true]) {
    const result = await exercise("Use only Northwind to check the amount.", [amount], (request, index) => {
      if (index === 1) return call("submit_first_decision", {
        taskIntent: { fileRequests: [] }, evidenceStrategy: "strict_user_source", capabilityIds: ["books.amount"],
        requiredCapabilityReferences: [preconfirmed ? confirmed : reference],
      });
      assert.equal(request.tools[0].name, "submit_conversation_turn_correction");
      return call(request.tools[0].name, { edits: [{ pointer: "/requiredCapabilityReferences/0", value: confirmed }] });
    });
    assert.equal(result.requests.length, preconfirmed ? 1 : 2);
    assert.deepEqual(result.events.find(e => e.type === "planning.capability.unavailable")?.data.missingCapabilities, [reference]);
    assert.ok(!result.events.some(e => e.type === "tool.planned"));
  }
});

test("a first answer observes supplied memory preferences and retains the candidate", async () => {
  const preferences = [{ memoryRevisionId: "address-v1", subtype: "interaction.address",
    value: { preferredAddress: "俊爷" }, contentMarkdown: "回复时称呼用户为俊爷" }];
  const memory: AgentLoopMemoryPlugin = {
    name: "first-answer-memory", commitExplicit: async () => ({ kind: "not_applicable" }),
    recall: async () => ({ schema: "agentloop.memoryProjection/v1", id: "address", runId: "test", target: "response",
      memoryEpoch: 1, memoryRevisionIds: ["address-v1"], retrievalReasons: [], contentHash: "address-v1",
      createdAt: 1, expiresAt: Number.MAX_SAFE_INTEGER, preferences,
      guidance: { preferredAddress: "俊爷" }, promptMarkdown: "回复时称呼用户为俊爷" }),
    enqueueSettlement: async () => ({ kind: "enqueued", settlementJobId: "settlement", enqueuedAt: 1 }),
  };
  const result = await exercise("你好", [], request => {
    assert.match(request.runtimeContext!.content, /俊爷/);
    return call("submit_first_decision", { output: "俊爷，你好！" });
  }, false, memory);
  assert.equal(result.requests.length, 1);
  assert.equal(result.finished.output, "俊爷，你好！");
  assert.equal(result.finished.status, "completed");
  assert.ok(result.events.some(e => e.type === "memory.recalled" && e.data.phase === "intent"));
});

test("durable memory uses constraints and waits for its actual persistence outcome", async () => {
  const input = "以后回复我请称呼我为俊爷";
  let proposals: unknown;
  const memory: AgentLoopMemoryPlugin = {
    name: "first-memory-commit", recall: async () => undefined,
    commitExplicit: async request => { proposals = request.memoryIntents; return { kind: "not_applicable" }; },
    enqueueSettlement: async () => ({ kind: "enqueued", settlementJobId: "settlement", enqueuedAt: 1 }),
  };
  const memoryIntents = [{ kind: "preference",
    subtype: "interaction.address", value: { preferredAddress: "俊爷" },
    sourceQuote: input, persistenceIntent: "explicit", sensitivity: "normal", applicationTargets: ["response", "human_loop"], confidence: 1 }];
  const result = await exercise(input, [], (request, index) => {
    if (index === 1) return call("submit_first_decision", { taskIntent: { fileRequests: [] },
      evidenceStrategy: "none", memoryIntents });
    assert.match(request.runtimeContext!.content, /status: not_saved/);
    return { content: "俊爷，这次偏好未能保存。", finishReason: "stop", toolCalls: [] };
  }, false, memory);
  assert.deepEqual(proposals, memoryIntents.map(value => ({ ...value,
    schema: "agentloop.memoryIntentCandidate/v1", canonicalKey: value.subtype })));
  assert.equal(result.requests.length, 2);
  assert.equal(result.finished.status, "completed");
  assert.equal(result.finished.output, "俊爷，这次偏好未能保存。");
  assert.ok(result.events.some(e => e.type === "memory.explicit_commit_outcome" && e.data.status === "not_saved"));
});

test("a text-only first response is retained as an unexecuted proposal and corrected by its owner", async () => {
  const rejected = "Hello! What can I help with?";
  const result = await exercise("Hello", [], (_, index) => index === 1
    ? { content: rejected, finishReason: "stop", toolCalls: [] }
    : call("submit_first_decision", { output: "Hello!" }));
  assert.equal(result.finished.status, "completed");
  assert.equal(result.finished.output, "Hello!");
  assert.equal(result.requests.length, 2);
  const diagnostic = result.requests[1].messages.filter(message => message.role === "user")
    .map(message => { try { return JSON.parse(message.content); } catch { return undefined; } })
    .find(value => value?.schema === "agentloop.resolverRejection/v1");
  assert.equal(diagnostic.operationExecuted, false);
  assert.equal(diagnostic.rejectedResponse.content, rejected);
  assert.deepEqual(diagnostic.rejectedResponse.toolCalls, []);
  assert.match(diagnostic.feedback, /No control decision was submitted/);
  assert.equal(result.events.filter(e => e.type === "conversation.turn.resolved").length, 1);
  assert.equal(result.events.filter(e => e.type === "assistant.committed").length, 1);
  assert.equal(result.plans.length, 1);
});

test("text-only replies cannot bypass requested files, external evidence or user-mandated methods", async () => {
  for (const input of ["Create and deliver a DOCX report.", "Read the current account amount.", "Use the books service to answer."]) {
    await assert.rejects(exercise(input, [amount], () => ({ content: "Done.", finishReason: "stop", toolCalls: [] })),
      { code: "PLANNING_ERROR" });
  }
});

test("a rejected text answer can become source-grounded work without a duplicated lookup", async () => {
  const result = await exercise("Read the current amount.", [amount], (_, index) => index === 1
    ? { content: "The amount is 99.", finishReason: "stop", toolCalls: [] }
    : index === 2 ? call("submit_first_decision", { taskIntent: { fileRequests: [] }, capabilityIds: ["books.amount"], evidenceStrategy: "source_grounded" })
      : index === 3 ? call("read_amount", {}) : { content: "The amount is 42.", finishReason: "stop", toolCalls: [] });
  assert.equal(result.finished.status, "completed");
  assert.equal(result.finished.output, "The amount is 42.");
  assert.equal(result.requests.length, 4);
  assert.equal(result.plans.length, 1);
  assert.ok(result.plans[0].steps[0].executionBinding.requiredCapabilities.includes("books.amount"));
});

test("methods and strict source/time constraints reach execution in one first decision", async () => {
  const result = await exercise("Read the amount for 2026 in UTC.", [amount], (_, index) => index === 1
    ? call("submit_first_decision", { taskIntent: { fileRequests: [] },
      evidenceStrategy: "source_grounded", requiredCapabilityReferences: [], capabilityIds: ["books.amount"],
      timeRequirements: [{ kind: "interval", expression: "2026", period: "2026", timeZone: "UTC" }] })
    : index === 2 ? call("read_amount", {}) : { content: "42", finishReason: "stop", toolCalls: [] });
  assert.equal(result.finished.status, "completed");
  assert.equal(result.requests.length, 3);
  const rejected = result.events.filter(event => event.type === "conversation.turn.resolution_rejected");
  assert.equal(rejected.length, 0);
  assert.equal(result.events.find(e => e.type === "conversation.turn.resolved")!.data.temporalScope.startInclusive, "2026-01-01T00:00:00.000Z");
  assert.ok(result.plans[0].steps[0].executionBinding.requiredCapabilities.includes("books.amount"));
});

test("the single first decision can request a real user clarification without admitting work", async () => {
  const result = await exercise("Compare those two options.", [], () => call("submit_first_decision", {
    subject: "the two options", question: "Which two options should I compare?", rationale: "Neither option is identified.",
    responseFormat: { choices: ["A and B", "C and D"] },
  }));
  // Run.status remains running while the formal HIL request owns waiting.
  assert.equal(result.finished.status, "running");
  assert.equal(result.requests.length, 1);
  assert.equal(result.plans.length, 0);
  const waiting = result.events.find(e => e.type === "run.waiting_user");
  assert.ok(waiting?.data.request);
  assert.deepEqual((waiting.data.request as any).responseSchema.options.map((option: any) => option.label), ["A and B", "C and D"]);
});

test("first decision rejects mixed clarification, legacy answer and unoffered controls", async () => {
  await assert.rejects(exercise("Compare the options.", [], () => call("submit_first_decision", {
    taskIntent: { fileRequests: [] }, subject: "Options", question: "Which options?", rationale: "No options were supplied.",
  })), { code: "PLANNING_ERROR" });
  for (const name of ["submit_first_answer", "resolve_conversation_turn", "submit_step_candidate", "select_methods", "clarify_goal"]) {
    await assert.rejects(exercise("Hello", [], () => call(name, { output: "Hello!" })), { code: "PLANNING_ERROR" });
  }
});

test("an old resolver call cannot bypass the renamed first-decision entry", async () => {
  const result = await exercise("Hello", [], (_, index) => index === 1
    ? call("resolve_conversation_turn", { mode: "reply", evidenceStrategy: "none",
      taskIntent: { fileRequests: [] }, requiredCapabilityReferences: [] })
    : call("submit_first_decision", { output: "Hello!" }));
  assert.equal(result.finished.status, "completed");
  assert.equal(result.requests.length, 2);
  const rejected = result.events.filter(event => event.type === "conversation.turn.resolution_rejected");
  assert.equal(rejected.length, 1);
  assert.match(String(rejected[0].data.feedback), /current first-decision control is submit_first_decision/);
});

test("an unavailable mandatory method preserves the file obligation before reporting capability failure", async () => {
  const database = new AppDatabase(":memory:");
  let modelCalls = 0;
  const runs = new RunService({ decisions: testDecisions, database, assessmentMode: "auto_approve", skills: new SkillService(database),
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      modelCalls++;
      assert.deepEqual(request.tools.map(tool => tool.name), ["submit_first_decision"]);
      const schema = (request.tools[0].inputSchema as any).oneOf.find(b => b.title === "work");
      assert.ok(schema.properties.mode);
      assert.match(schema.properties.taskIntent.description, /mandatory method are unavailable/);
      return call("submit_first_decision", { evidenceStrategy: "none",
        requiredCapabilityReferences: [{ kind: "tool_source", reference: "required-service", instructionQuote: "Use required-service" }],
        taskIntent: { fileRequests: [{ purpose: "Report", requestQuote: "create a DOCX report", format: "docx" }] } });
    } }) });
  try {
    const run = await runs.startConversation("owner", "Use required-service to create a DOCX report.");
    await runs.whenRunIdle(run.id);
    const events = await runs.events("owner", run.id);
    const resolution = events.find(event => event.type === "conversation.turn.resolved")?.data;
    assert.equal(modelCalls, 1);
    assert.equal((await runs.get("owner", run.id)).status, "failed");
    assert.equal(resolution?.mode, "execute");
    assert.ok((resolution?.taskIntent as any).deliverables.some((file: any) => file.format === "docx"));
    assert.ok(events.some(event => event.type === "run.failed" && event.data.code === "CAPABILITY_UNAVAILABLE"));
    assert.ok(!events.some(event => event.type === "assistant.committed"));
  } finally { await runs.closeRunEvents(); await database.close(); }
});

test("method correction preserves file delivery and does not reopen evidence or other methods", async () => {
  const result = await exercise("Read the amount and deliver it in a Markdown file.", [amount], (request, index) => {
    if (index === 1) return call("submit_first_decision", { taskIntent: { fileRequests: [
      { purpose: "Report", requestQuote: "deliver it in a Markdown file", format: "md", targetId: "report" }] }, capabilityIds: ["wrong"], evidenceStrategy: "source_grounded" });
    if (index === 2) {
      assert.deepEqual((request.tools[0].inputSchema as any).required, ["capabilityIds"]);
      return call("submit_first_decision", { capabilityIds: ["books.amount"] });
    }
    if (index === 3) return call("read_amount", {});
    if (index === 4) return { content: "", finishReason: "tool_calls", toolCalls: [
      { id: "write-report", name: "computer_write_file", arguments: { path: "amount.md", content: "# Amount\n42", deliveryTargetId: "report" } },
    ] };
    return { content: "Amount 42 in amount.md.", finishReason: "stop", toolCalls: [] };
  }, true);
  assert.equal(result.finished.status, "completed");
  assert.ok(result.events.some(e => e.type === "tool.completed" && e.data.toolName === "register_artifacts"));
  assert.equal(result.requests.filter(request => request.tools.some(t => t.name === "select_methods")).length, 0);
});

test("first method selection reaches an admitted operation without a second selection", async () => {
  const result = await exercise("Find the current amount.", [amount], (_, i) =>
    i === 1 ? call("submit_first_decision", { taskIntent: { fileRequests: [] }, capabilityIds: ["books.amount"], evidenceStrategy: "source_grounded" })
      : i === 2 ? call("read_amount", {}) : { content: "The amount is 42.", finishReason: "stop", toolCalls: [] });
  assert.deepEqual(result.requests[0].tools.map(t => t.name), ["submit_first_decision"]);
  assert.ok(!result.requests[0].tools.some(t => t.name === amount.name));
  assert.ok(result.requests[1]?.tools.some(t => t.name === amount.name));
  assert.equal(result.requests.length, 3);
  assert.equal(result.finished.status, "completed");
  assert.ok(result.plans[0].steps[0].executionBinding.requiredCapabilities.includes("books.amount"));
});

test("omitted method and unknown IDs are repaired at the specific selection, never admitted as empty", async () => {
  for (const initial of [{}, { capabilityIds: ["not.offered"] }]) {
    const result = await exercise("Read the amount.", [amount], (request, index) => {
      if (index === 1) return call("submit_first_decision", { ...initial, taskIntent: { fileRequests: [] }, evidenceStrategy: "source_grounded" });
      if (index === 2) {
        assert.deepEqual(Object.keys((request.tools[0].inputSchema as any).properties), ["capabilityIds"]);
        return call("submit_first_decision", { capabilityIds: ["books.amount"] });
      }
      if (index === 3) return call("read_amount", {});
      return { content: "42", finishReason: "stop", toolCalls: [] };
    });
    assert.equal(result.finished.status, "completed");
    const denied = result.events.filter(e => e.type === "conversation.turn.resolution_rejected");
    assert.equal(denied.length, 1);
    assert.match(String(denied[0].data.feedback), /submit_first_decision\/capabilityIds/);
    assert.equal(result.plans.length, 1);
    assert.equal(result.requests.length, 4);
  }
});

test("a mixed proposal or a forged delivery cannot become a direct answer", async () => {
  for (const response of [call("submit_first_decision", { output: "done", deliveries: [{}] }),
    { ...call("submit_first_decision", { output: "done" }), toolCalls: [
      ...call("submit_first_decision", { output: "done" }).toolCalls, ...call("read_amount", {}).toolCalls] }]) {
    await assert.rejects(exercise("Get the amount.", [amount], () => response), { code: "PLANNING_ERROR" });
  }
});

test("replace a business method after observation without losing the Result or asking for a graph", async () => {
  let reads = 0;
  const second: RuntimeTool = { ...amount, name: "check_amount", source: { id: "validation", transport: "mcp" },
    capabilities: [{ id: "checks.amount", category: "business", description: "Confirm the amount" }] };
  const result = await exercise("Find and confirm the amount.", [{ ...amount, execute: async () => {
    reads++;
    return { amount: 42, evidenceReceipt: { schema: "agentloop.toolEvidenceReceipt/v1",
      evidenceKinds: { satisfied: ["source_summary"], caveated: [], failed: [] } } };
  } }, second], (_, turn) => {
    if (turn === 1) return call("submit_first_decision", { taskIntent: { fileRequests: [] }, capabilityIds: ["books.amount"], evidenceStrategy: "source_grounded" });
    if (turn === 2) return { ...call("read_amount", {}), toolCalls: [{ id: "read-amount", name: "read_amount", arguments: {} }] };
    if (turn === 3) return call("request_work_transition", { kind: "select_methods", capabilityIds: ["checks.amount"] });
    if (turn === 4) return { ...call("check_amount", {}), toolCalls: [{ id: "check-amount", name: "check_amount", arguments: {} }] };
    return { content: "Confirmed amount: 42.", finishReason: "stop", toolCalls: [] };
  });
  assert.equal(result.events.filter(e => e.type === "work.transition.applied").length, 1,
    JSON.stringify(result.events.filter(e => e.type === "work.transition.rejected")));
  assert.equal(result.finished.status, "completed");
  assert.equal(reads, 1);
  assert.equal(result.requests.length, 5);
  assert.ok(!result.requests[1].tools.some(t => t.name === second.name));
  assert.ok(result.requests[3].tools.some(t => t.name === second.name));
  assert.ok(!result.requests[3].tools.some(t => t.name === amount.name));
  assert.ok(!result.requests.some(r => r.tools.some(t => t.name === "submit_outcome_plan")));
  assert.ok(JSON.stringify(result.requests[3].messages).includes("42") || result.requests[3].runtimeContext?.content.includes("42"));
});

for (const protocol of ["chat", "responses"] as const) for (const promptLayout of ["stable-prefix-v1", "history-prefix-v1", "history-prefix-v2"] as const)
for (const textFirst of [false, true])
test((textFirst ? "text-only response is corrected once" : "first response is the delivered candidate") + " at the " + protocol + "/" + promptLayout + " HTTP boundary", async t => {
  const database = new AppDatabase(":memory:");
  const bodies: any[] = [];
  const Model = protocol === 'chat' ? OpenAICompatibleModel : ResponsesModel;
  const model = new Model({ model: 'fixture', baseUrl: 'https://first.example.test/v1', apiKey: 'fixture', contextWindowTokens: 128000, maxOutputTokens: 4096, promptLayout, maxAttempts: 3 });
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body)); bodies.push(body);
    if (textFirst && bodies.length === 1) return new Response(JSON.stringify(protocol === 'responses'
      ? { id: 'unsubmitted', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Three sides.' }] }] }
      : { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Three sides.' } }] }),
      { headers: { 'content-type': 'application/json' } });
    const name = "submit_first_decision", args = { output: "Three." };
    return new Response(JSON.stringify(protocol === 'responses'
      ? { id: 'response', status: 'completed', output: [{ type: 'function_call', call_id: `call-${bodies.length}`, name, arguments: JSON.stringify(args) }] }
      : { choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: '', tool_calls: [{ id: `call-${bodies.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] }), { headers: { 'content-type': 'application/json' } });
  });
  const service = new RunService({ decisions: testDecisions, database, skills: new SkillService(database), tools: [amount],
    promptLayout, assessmentMode: "auto_approve", modelFactory: () => model });
  try {
    const started = await service.executeConversation("owner", "How many sides does a triangle have?");
    await service.whenRunIdle(started.id);
    const result = await service.get("owner", started.id);
    assert.equal(result.status, "completed");
    assert.equal(result.output, "Three.");
    assert.equal(bodies.length, textFirst ? 2 : 1);
    const [body] = bodies;
    const definitions = body.tools.map((t: any) => t.function ?? t);
    assert.deepEqual(definitions.map((t: any) => t.name), ["submit_first_decision"]);
    const alternatives = definitions[0].parameters.oneOf;
    assert.deepEqual(alternatives.map(b => b.title), ["work", "answer", "clarification"]);
    assert.ok(alternatives.every(b => b.type === "object" && b.additionalProperties === false));
    const [fields, answer, clarification] = alternatives;
    const properties = fields.properties;
    assert.deepEqual(properties.requiredCapabilityReferences.items.required, ["kind", "reference", "instructionQuote"]);
    assert.ok(!fields.required.includes("requiredCapabilityReferences"));
    assert.equal(fields.oneOf, undefined);
    assert.deepEqual(Object.keys(answer.properties), ["output"]);
    assert.deepEqual(answer.required, ["output"]);
    assert.match(JSON.stringify(clarification.properties.responseFormat), /"date_range"/);
    assert.ok(!("output" in clarification.properties));
    for (const key of Object.keys(clarification.properties).concat("output")) assert.ok(!(key in properties));
    assert.deepEqual(properties.timeRequirements.items.properties.kind.enum, ["interval", "recurring"]);
    assert.ok(fields.required.includes("capabilityIds"));
    assert.ok(fields.required.includes("taskIntent"));
    assert.deepEqual(properties.taskIntent.required, ["fileRequests"]);
    assert.ok(!Object.hasOwn(properties.capabilityIds, "default"));
    assert.ok(!definitions.some((t: any) => t.name === amount.name));
    assert.ok(properties.capabilityIds.items.enum.includes("books.amount"));
    const messages = body.messages ?? body.input;
    if (promptLayout === "history-prefix-v1") assert.ok(["system", "developer"].includes(messages.at(-1).role));
    assert.ok(!JSON.stringify(body).includes("proposedMethods"));
    assert.match(JSON.stringify(body), /Submit exactly one next-step decision by calling a provided control tool/);
    if (textFirst) {
      const repaired = JSON.stringify(bodies[1]);
      assert.match(repaired, /Three sides/);
      assert.match(repaired, /resolverRejection/);
      assert.match(repaired, /No control decision was submitted/);
      if (promptLayout === "history-prefix-v1") assert.deepEqual(bodies[1].instructions, body.instructions);
    }
    const events = await service.events("owner", started.id);
    assert.equal(events.filter(e => e.type === "model.request.completed" && e.data.purpose === "first_decision").length, textFirst ? 2 : 1);
    assert.equal(events.filter(e => e.type === "assistant.committed").length, 1);
  } finally { await service.closeRunEvents(); await database.close(); }
});

test("interrupted Resolver resumes the original field correction and never repeats a stopped decision", async () => {
  const events: any[] = [];
  const context = { submissionRunIds: {}, sources: [], visibleDirectories: [], openingPolicy: OPEN_WORK_POLICY,
    runtimeClock: createRuntimeClock(Date.UTC(2026, 11, 21), "UTC") };
  let requests = 0;
  const candidate = { evidenceStrategy: "none", userConstraints: [],
    memoryIntents: [], requiredCapabilityReferences: [], taskIntent: { operation: "create_artifact", fileRequests: [] } };
  const run = (interrupt: boolean) => decideConversationWork(testDecisions, { completeWithRequestTelemetry: async request => {
    if (++requests === 1) return call("submit_first_decision", candidate);
    assert.equal(request.tools[0].name, "submit_conversation_turn_correction");
    return call(request.tools[0].name, { edits: [{ pointer: "/taskIntent/operation", value: "create_artifact" }] });
  } }, async event => {
    events.push(structuredClone(event));
    if (interrupt && event.type === "conversation.turn.resolution_rejected") throw Error("interrupted");
  }, "Summarize in one line", [], context, undefined, [...events]);
  await assert.rejects(run(true), /interrupted/);
  await assert.rejects(run(false), /after 2 attempts/);
  const stopped = events.at(-1);
  assert.equal(stopped.data.reason, "no_progress");
  assert.ok(stopped.data.failureKey);
  assert.equal(publicRunEvent(stopped).data.failureKey, undefined);
  await assert.rejects(run(false), (error: any) => error.details.reason === "no_progress");
  assert.equal(requests, 2);
  assert.deepEqual(events.filter(e => e.type === "conversation.turn.attempt_started").map(e => e.data.attempt), [1, 2]);
});

test("request starts survive a crash and multi-read responses release only one semantic attempt", async () => {
  const context = { submissionRunIds: {}, sources: [], visibleDirectories: [], openingPolicy: OPEN_WORK_POLICY,
    runtimeClock: createRuntimeClock(Date.UTC(2026, 11, 21), "UTC") };
  const started = ["a", "b", "c"].map(requestId => ({ type: "conversation.turn.attempt_started", data: { requestId } }));
  const attempts: unknown[] = [];
  const run = (events: any[]) => decideConversationWork(testDecisions, { completeWithRequestTelemetry: async request =>
    request.tools[0].name === "submit_first_decision" ? call("submit_first_decision", { output: "Ready" })
      : call("resolve_conversation_turn", { mode: "reply", relation: "new_goal", inputs: [],
        effectiveGoal: "Ready?", taskIntent: { fileRequests: [] }, evidenceStrategy: "none",
        requiredCapabilityReferences: [], userConstraints: [],
        memoryAction: "none", memoryIntents: [] }) }, async event => {
    if (event.type === "conversation.turn.attempt_started") attempts.push(event.data.attempt);
  }, "Ready?", [], context, undefined, events);
  await assert.rejects(run(started), /after 3 attempts/);
  assert.deepEqual(attempts, []);
  const reads = [1, 2].map(readNumber => ({ type: "conversation.history.read", data: { requestId: "b", readNumber, batchAdvanced: readNumber === 2 } }));
  assert.equal((await run([...started, ...reads])).resolution.mode, "reply");
  assert.deepEqual(attempts, [3]);
  const decision = await run([...started, { type: "human_loop.answered", data: {} }]);
  assert.equal(decision.opening?.candidate?.content, "Ready");
  assert.deepEqual(attempts, [3, 1]);
});

test("combined conflicts repair semantics before method selection, including across both checkpoints", async () => {
  const events: any[] = [];
  const context = { submissionRunIds: {}, sources: [], visibleDirectories: [], openingPolicy: OPEN_WORK_POLICY,
    availableTools: [amount], runtimeClock: createRuntimeClock(Date.UTC(2026, 0, 1), "UTC") };
  const tools: string[] = [];
  const decide = () => decideConversationWork(testDecisions, { completeWithRequestTelemetry: async request => {
    const control = request.tools[0];
    tools.push(control.name);
    if (tools.length === 1) return call(control.name, { taskIntent: {}, capabilityIds: ["missing"], evidenceStrategy: "source_grounded" });
    if (tools.length === 2) {
      assert.match(JSON.stringify(control.inputSchema), /taskIntent.*fileRequests/);
      return call(control.name, { edits: [{ pointer: "/taskIntent/fileRequests", value: [] }] });
    }
    assert.deepEqual((control.inputSchema as any).required, ["capabilityIds"]);
    return call(control.name, { capabilityIds: ["books.amount"] });
  } }, async event => {
    events.push(JSON.parse(JSON.stringify(event)));
    if (event.type === "conversation.turn.resolution_rejected") throw Error("interrupted");
  }, "Read the amount", [], context, undefined, [...events]);
  await assert.rejects(decide(), /interrupted/);
  await assert.rejects(decide(), /interrupted/);
  const result = await decide();
  assert.deepEqual(tools, ["submit_first_decision", "submit_conversation_turn_correction", "submit_first_decision"]);
  assert.deepEqual(result.opening?.methods?.capabilityIds, ["books.amount"]);
  assert.equal(result.resolution.taskIntent.deliverables[0].surface, "conversation");
  assert.equal(result.resolution.evidenceStrategy, "source_grounded");
});

for (const length of [1999, 2001]) test(`first decision semantics are independent of input length (${length})`, async () => {
  const database = new AppDatabase(":memory:");
  let calls = 0;
  try {
    const runs = new RunService({ database, skills: new SkillService(database), decisions: testDecisions, assessmentMode: "auto_approve",
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        calls++;
        assert.ok(request.tools.some(tool => tool.name === "submit_first_decision"));
        const schema = request.tools[0].inputSchema as any;
        assert.deepEqual(Object.keys(schema.properties ?? {}), length > 2000 ? ["effectiveGoal"] : []);
        for (const branch of schema.oneOf) {
          assert.equal(Object.hasOwn(branch.properties, "effectiveGoal"), false);
          const needsSummary = length > 2000 && branch.title !== "clarification";
          assert.equal(branch.required.includes("effectiveGoal"), needsSummary);
          if (needsSummary) assert.deepEqual(branch.propertyNames.enum.slice().sort(),
            [...Object.keys(branch.properties), "effectiveGoal"].sort());
          else assert.equal(branch.additionalProperties, false);
        }
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "answer", name: "submit_first_decision", arguments: { output: "95", ...(length > 2000 ? { effectiveGoal: "Return the requested answer." } : {}) } }] };
      } }) });
    const result = await runs.executeConversation("owner", "x".repeat(length));
    assert.equal(result.status, "completed");
    assert.equal(result.output, "95");
    assert.equal(calls, 1);
    await runs.closeRunEvents();
  } finally { await database.close(); }
});


test("opening shape repairs collect memory errors and retain the corrected delivery draft", async () => {
  const goal = "你好";
  const result = await exercise(goal, [], (request, index) => {
    if (index === 1) return call("submit_first_decision", {
      taskIntent: '{"fileRequests":[]}',
      evidenceStrategy: "none", memoryIntents: "[]",
    });
    if (index <= 3) {
      assert.equal(request.tools[0].name, "submit_conversation_turn_correction");
      const section = request.runtimeContext!.promptSections!.sections.find(s => s.key === "resolver.correction")!;
      const { candidate, diagnostics } = JSON.parse(section.content);
      assert.equal(candidate.effectiveGoal, goal);
      if (index === 2) {
        assert.deepEqual(diagnostics.map((d: any) => d.pointer).sort(), ["/memoryIntents", "/taskIntent"]);
        return call("submit_conversation_turn_correction", {
          edits: [{ pointer: "/taskIntent", value: { fileRequests: [] } }],
        });
      }
      assert.deepEqual(candidate.taskIntent, { fileRequests: [] });
      assert.deepEqual(diagnostics.map((d: any) => d.pointer), ["/memoryIntents"]);
      assert.equal(Object.hasOwn((request.tools[0].inputSchema as any).properties, "replacement"), false);
      return call("submit_conversation_turn_correction", { edits: [{ pointer: "/memoryIntents", value: [] }] });
    }
    return { content: "你好！", finishReason: "stop", toolCalls: [] };
  });
  assert.equal(result.finished.status, "completed");
  assert.equal(result.requests.length, 4);
  const rejected = result.events.filter(event => event.type === "conversation.turn.resolution_rejected");
  assert.equal(rejected.length, 2);
  assert.equal(result.events.filter(event => event.type === "conversation.turn.resolved").length, 1);
});


test("an inconsistent memory decision repairs only its two fields and preserves the goal", () => {
  const candidate = { effectiveGoal: "你好", taskIntent: { fileRequests: [] }, memoryAction: "commit", memoryIntents: [] };
  const context = { sources: [], visibleDirectories: [], submissionRunIds: {}, runtimeClock: createRuntimeClock(Date.UTC(2026, 11, 22), "UTC") };
  const parsed = bindConversationChoice(candidate, context, "你好", false);
  assert.equal(parsed.valid, false);
  if (parsed.valid) return;
  assert.deepEqual(parsed.fieldDiagnostics!.map(d => d.pointer), ["/memoryAction", "/memoryIntents"]);
  const checkpoint = { candidate, basis: "memory-conflict", revision: 1, diagnostics: parsed.fieldDiagnostics! };
  assert.equal(Object.hasOwn((resolverCorrectionTool(checkpoint).inputSchema as any).properties, "replacement"), false);
  assert.throws(() => applyResolverFieldEdits(checkpoint, { replacement: { ...candidate, memoryAction: "none" } }), /only edits/);
  const corrected = applyResolverFieldEdits(checkpoint, { edits: [{ pointer: "/memoryAction", value: "none" }] }) as Record<string, unknown>;
  assert.deepEqual(corrected, { ...candidate, memoryAction: "none" });
  assert.equal(bindConversationChoice(corrected, context, "你好", true).valid, true);
});

test("first control defines work fields once and removes Runtime-owned declarations", () => {
  const resolver = conversationTurnTool({ sources: [], visibleDirectories: [] });
  const first = firstDecisionOptions({ skillIds: ["workflow"], capabilityIds: ["books.amount"] }, resolver, undefined, OPEN_WORK_POLICY, "Read the amount");
  const root = first.controls[0].inputSchema as any;
  assert.deepEqual(root.oneOf.map(b => b.title), ["work", "answer", "clarification"]);
  const schema = root.oneOf.find(b => b.title === "work");
  for (const key of ["taskIntent", "catalogNeeds", "timeRequirements", "memoryIntents"])
    assert.equal(JSON.stringify(root).match(new RegExp('"' + key + '":', "g"))?.length, 1);
  for (const key of ["effectiveGoal", "memoryAction"]) assert.ok(!Object.hasOwn(schema.properties, key));
  for (const key of ["schema", "canonicalKey"]) assert.ok(!Object.hasOwn(schema.properties.memoryIntents.items.properties, key));
  assert.deepEqual(schema.properties.requiredCapabilityReferences.items.required, ["kind", "reference", "instructionQuote"]);
  assert.ok(Object.keys(schema.properties).indexOf("requiredCapabilityReferences") < Object.keys(schema.properties).indexOf("capabilityIds"));
  const context = { id: "test", phase: "planning" as const, content: "" };
  for (const args of [{ memoryAction: "none", taskIntent: { fileRequests: [] } },
    { output: "answer", timeRequirements: [] }, { subject: "which?", taskIntent: { fileRequests: [] } }])
    assert.ok("feedback" in first.read(call("submit_first_decision", args), "Read the amount", context));
});

test("reopened method correction inherits mandatory source and time choices", async () => {
  const events: any[] = [];
  const input = "Only use books for the 2026 amount";
  const context = { sources: [], visibleDirectories: [], submissionRunIds: {}, availableTools: [amount], openingPolicy: OPEN_WORK_POLICY,
    runtimeClock: createRuntimeClock(Date.UTC(2026, 11, 22), "UTC") };
  let requests = 0;
  const invoke = (interrupt: boolean) => decideConversationWork(testDecisions, { completeWithRequestTelemetry: async request => {
    if (++requests === 1) return call("submit_first_decision", { taskIntent: { fileRequests: [] }, capabilityIds: ["invalid"],
      requiredCapabilityReferences: [{ kind: "tool_source", reference: "books", instructionQuote: "Only use books" }], evidenceStrategy: "strict_user_source",
      timeRequirements: [{ kind: "interval", expression: "2026", period: "2026" }] });
    assert.deepEqual(Object.keys((request.tools[0].inputSchema as any).properties), ["capabilityIds"]);
    return call("submit_first_decision", { capabilityIds: ["books.amount"] });
  } }, async event => { events.push(structuredClone(event));
    if (interrupt && event.type === "conversation.turn.resolution_rejected") throw Error("interrupted");
  }, input, [], context, undefined, [...events]);
  await assert.rejects(invoke(true), /interrupted/);
  const result = await invoke(false);
  assert.equal(requests, 2);
  assert.equal(result.resolution.evidenceStrategy, "strict_user_source");
  assert.equal(result.resolution.requiredCapabilityReferences[0].reference, "books");
  assert.equal(result.resolution.temporalScope?.startInclusive, "2026-01-01T00:00:00.000Z");
  assert.deepEqual(result.opening?.methods?.capabilityIds, ["books.amount"]);
});

test("an explicit invalid mode is not replaced with a derived default", async () => {
  const events: any[] = [];
  await assert.rejects(decideConversationWork(testDecisions, { completeWithRequestTelemetry: async () =>
    call("submit_first_decision", { mode: null, taskIntent: { fileRequests: [] } }) }, async event => { events.push(event); },
    "Explain the supplied concept", [], { sources: [], visibleDirectories: [], openingPolicy: OPEN_WORK_POLICY }),
    { code: "PLANNING_ERROR" });
  assert.ok(!events.some(event => event.type === "conversation.turn.resolved"));
});
