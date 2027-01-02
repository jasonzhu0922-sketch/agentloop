import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PlanRepository } from "../src/planning/plan-repository.ts";
import { CanonicalRunStateRepository } from "../src/runtime/canonical-run-state-repository.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { bindHistory, priorGoalView, resolverInputs } from "../src/runtime/resolver-history.ts";
import { z } from "zod";
import { applyResolverFieldEdits, resolverCorrectionTool } from "../src/runtime/resolver-edits.ts";
import { conversationTurnTool, bindConversationChoice, conversationTurnResolutionFromEvents } from "../src/runtime/resolver-binding.ts";
import { createRuntimeClock } from "../src/runtime/runtime-clock.ts";
import { AppError } from "../src/shared/errors.ts";
import { reportPdf } from "./fixtures/turn-uploads.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import type { ModelInvocation, ModelResponse } from "../src/runtime/contracts.ts";
import { singleStepTestPlanner, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

const call = (name: string, args: unknown): ModelResponse => ({
  content: "", finishReason: "tool_calls", toolCalls: [{ id: "resolver", name, arguments: args }],
});

const splitRequest = "把 pdf 拆成三份";
const splitDecision = {
  relation: "continue_prior", mode: "execute", effectiveGoal: "将上传的 PDF 拆成三份 PDF 文件。",
  taskIntent: { operation: "composite", fileRequests: [{ purpose: "将上传的 PDF 拆成三份 PDF 文件",
    kind: "document", format: "pdf", expectedArtifactCount: 3, requestQuote: splitRequest }] },
};

test("a failed first Resolver leaves the original request available for a single continuation decision", async t => {
  const database = new AppDatabase(":memory:");
  const requests: ModelInvocation[] = [];
  let upload = "";
  const service = withPlanFixture({ database, skills: new SkillService(database),
    decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      requests.push(request);
      if (requests.length === 1) throw new AppError("MODEL_ERROR", "provider unavailable", 502);
      return call("resolve_conversation_turn", { ...splitDecision, inputs: [{ id: upload }] });
    } }),
    compiledPlan: () => ({ plan: async task => {
      const turn = task.canonicalState.intent.turnResolution!;
      assert.equal(turn.targetRunId, first.id);
      assert.equal(turn.relation, "continue_prior");
      assert.equal(turn.inputs[0].kind, "upload");
      assert.equal(turn.inputs[0].id, upload);
      assert.equal(turn.taskIntent.deliverables[0].format, "pdf");
      assert.equal(turn.taskIntent.deliverables[0].expectedArtifactCount, 3);
      throw new AppError("PLANNING_ERROR", "verified continuation handoff", 422);
    } }),
  });
  t.after(async () => { await service.closeRunEvents(); await database.close(); });
  const file = await service.uploadSource("owner", { originalName: "sample.pdf", content: reportPdf() });
  upload = file.id;
  const first = await service.startConversation("owner", splitRequest, { sourceIds: [upload] });
  await service.whenRunIdle(first.id);
  assert.equal((await service.get("owner", first.id)).errorCode, "MODEL_ERROR");
  await assert.rejects(service.executeConversation("owner", "继续", { conversationId: first.conversationId }),
    /verified continuation handoff/);
  assert.equal(requests.length, 2);
  const view = JSON.parse(requests[1].runtimeContext!.content.split("\n")[1]);
  assert.deepEqual(view.priorGoalCandidates[0].resumeClauses, [{ id: "r-goal_candidate_1-1", text: splitRequest }]);
  assert.deepEqual(view.currentUserClauses, [{ id: "u1", text: "继续" }]);
});

test("resume grounds one undecided goal, its methods, clauses and original upload only", () => {
  const original = splitRequest + "。必须使用分页助手。保留页码。读取全文。仅限2026年10月。";
  const prior = { runId: "original", position: 1, status: "failed", input: original, unresolvedRequest: true };
  const other = { ...prior, runId: "other", position: 2, input: "请生成演示文稿" };
  const workset = { priorRuns: [prior, other], goalCandidateRunIds: [prior.runId, other.runId],
    runCount: 2, planCursors: [], failedBoundaries: [],
    resultCards: [], reusableArtifacts: [] };
  const context: any = { runId: "now", visibleDirectories: [], runtimeClock: createRuntimeClock(0, "UTC"),
    submissionRunIds: { a: ["original"], b: ["other"] }, conversationWorkingSet: workset,
    sources: ["a", "b"].map(id => ({ id, status: "ready", originalName: id + ".pdf", sha256: id.repeat(64) })) };
  const [first, second] = priorGoalView(context.conversationWorkingSet, [], {}, [], true);
  const timeSchema = (conversationTurnTool(context, "继续").inputSchema as any).properties.timeRequirements;
  assert.deepEqual(timeSchema.items.properties.period.enum, ["2026-10"]);
  const incomplete = { ...context, conversationWorkingSet: { ...workset, runCount: 3 } };
  assert.equal((conversationTurnTool(incomplete, "继续").inputSchema as any).properties.timeRequirements.items.properties.period, undefined);
  const clause = first.resumeClauses!.find(c => c.text === "保留页码")!;
  const scopes = [{ kind: "all_text", quote: "读取全文" }];
  const choice = { ...splitDecision, targetGoalCandidateId: first.candidateId,
    inputs: [{ id: "a", scopes }], userConstraints: [{ op: "add", id: clause.id }],
    requiredCapabilityReferences: [{ kind: "skill", reference: "分页助手" }],
    timeRequirements: [{ kind: "interval", expression: "2026年10月", period: "2026-10" }] };
  const bind = (changes: Record<string, unknown> = {}, override = {}) =>
    bindConversationChoice({ ...choice, ...changes }, { ...context, ...override }, "继续", false);
  const accepted = bind();
  assert.ok(accepted.valid, !accepted.valid ? accepted.feedback : "");
  assert.equal(accepted.resolution.targetRunId, prior.runId);
  assert.deepEqual(accepted.resolution.userConstraints, ["保留页码"]);
  assert.deepEqual(accepted.resolution.requiredCapabilityReferences, choice.requiredCapabilityReferences);
  assert.equal(accepted.resolution.temporalScope?.expression, "2026年10月");
  assert.deepEqual(accepted.resolution.inputs, [{ kind: "upload", id: "a", sha256: "a".repeat(64), scopes }]);
  const rejects = (changes: Record<string, unknown>, code: string, override = {}) => {
    const result = bind(changes, override);
    assert.ok(!result.valid && result.fieldDiagnostics?.some(d => d.code === code), JSON.stringify(result));
  };
  rejects({ targetGoalCandidateId: second.candidateId }, "INVALID_OUTPUT_SOURCE");
  rejects({ userConstraints: [{ op: "add", id: second.resumeClauses![0].id }] }, "UNSUPPORTED_USER_CONSTRAINT");
  rejects({ inputs: [{ id: "b", scopes }] }, "UNGROUNDED_UPLOAD_COVERAGE");
  rejects({ inputs: [{ id: "a", quote: "读取全文" }] }, "INPUT_COMBINATION",
    { submissionRunIds: { a: ["original"], b: ["now"] } });
  assert.equal(bind({}, { sources: [] }).valid, false);
  for (const relation of ["new_goal", "correct_prior", "refine_prior", "challenge_prior"])
    rejects({ relation }, "INVALID_OUTPUT_SOURCE");
  for (const changes of [
    { priorRuns: [{ ...prior, unresolvedRequest: undefined }, other] },
    { runCount: 3 },
    { outcomeRelations: [{ targetRunId: prior.runId, state: "superseded" }] },
    { outcomeRelations: [{ targetRunId: prior.runId, state: "disputed" }] },
    { resolvedIntents: [{ runId: other.runId, resolution: accepted.resolution }] },
    { resolvedIntents: [{ runId: prior.runId, resolution: { ...accepted.resolution,
      taskIntent: { ...accepted.resolution.taskIntent, deliverables: [] } } }] },
  ]) rejects({}, "INVALID_OUTPUT_SOURCE", { conversationWorkingSet: { ...workset, ...changes } });
});

test("failed work can supply an explicit draft without confusing registration with verification or delivery", () => {
  const file = { runId: "failed", path: "draft.html", deliveryRole: "process", reusable: true };
  const workset: any = { goalCandidateRunIds: ["failed"], planCursors: [], failedBoundaries: [],
    priorRuns: [{ runId: "failed", status: "failed", input: "create a page" }],
    reusableArtifacts: [
      { ...file, sha256: "1".repeat(64), registered: true, verification: { file: "verified", result: "unverified" } },
      { ...file, sha256: "2".repeat(64), registered: false, verification: { file: "unverified", result: "unverified" } },
      { ...file, path: "old.html" }, { ...file, path: "revoked.html", reusable: false },
    ] };
  const files = resolverInputs(workset, [], []) as any[];
  assert.deepEqual(files.map(f => [f.kind, f.version, f.registered, f.verification?.file, f.verification?.result]), [
    ["process_file", "1".repeat(64), true, "verified", "unverified"],
    ["process_file", "2".repeat(64), false, "unverified", "unverified"],
    ["process_file", undefined, undefined, undefined, undefined],
  ]);
  const [goal] = priorGoalView(workset, [], {}, []);
  assert.deepEqual(goal.outputs.delivered, []);
  assert.deepEqual(goal.outputs.process, files.map(f => f.id));
});

test("goal aliases remain stable while the actual order, failures, materials and outputs stay distinct", () => {
  const sha256 = "1".repeat(64);
  const runId = "delivered";
  const workset: any = { goalCandidateRunIds: [runId, "failed"], planCursors: [{ runId, goal: "report" }],
    priorRuns: [{ runId, position: 8, status: "completed" }, { runId: "failed", position: 7, status: "failed", input: "earlier" }],
    failedBoundaries: [{ runId: "failed", code: "PLANNING_ERROR" }],
    resolvedIntents: [{ runId, resolution: { inputs: [{ kind: "upload", id: "prior", sha256 }] } }],
    resultCards: ["step", "run"].map(kind => ({ kind, producer: { runId }, result: { resultId: kind } })),
    artifactCounts: { [runId]: 1, failed: 0 },
    reusableArtifacts: ["intermediate", "final"].map(deliveryRole => ({ runId, deliveryRole, reusable: true })) };
  const uploads: any = [{ id: "submitted", sha256 }, { id: "prior", sha256 }];
  const project = () => priorGoalView(workset, uploads, { submitted: [runId] }, []);
  const [failed, success] = project();
  assert.equal(failed.candidateId, "goal_candidate_2");
  assert.equal(failed.failedBoundary?.code, "PLANNING_ERROR");
  assert.equal(failed.goal, "earlier");
  assert.deepEqual(failed.outputs.delivered, []);
  assert.equal(success.candidateId, "goal_candidate_1");
  assert.deepEqual(success.submittedUploadIds, ["submitted"]);
  assert.deepEqual(success.priorIntent?.selectedInputIds, ["prior"]);
  assert.deepEqual(success.outputs, { replies: ["result_candidate_2"], steps: ["result_candidate_1"],
    delivered: ["artifact_candidate_2"], process: ["artifact_candidate_1"], directories: [],
    resultCatalog: "partial_or_unknown", deliveredCount: 1 });
  uploads[1].sha256 = "2".repeat(64);
  assert.deepEqual(project()[1].priorIntent?.selectedInputIds, []);
});

test("one committed use per mixed input preserves quotes, versions, edit members and scopes across event recovery", () => {
  const input = "Update the old file in Markdown with the earlier answer and all text of this upload.";
  const sha256 = "a".repeat(64), payloadSha256 = "b".repeat(64);
  const result = { schema: "agentloop.resultRef/v1", resultId: "rr_2a24dead-6f66-49be-bc38-c29cc65d488c" };
  const context: any = { runId: "now", submissionRunIds: { u: ["now"] }, visibleDirectories: [],
    sources: [{ id: "u", originalName: "text.txt", status: "ready", sha256 }],
    runtimeClock: createRuntimeClock(1700000000000, "UTC"), conversationWorkingSet: {
      priorRuns: [{ runId: "before", input: "write", status: "completed" }], planCursors: [], failedBoundaries: [],
      resultCards: [{ producer: { runId: "before" }, result, payloadSha256, kind: "run" }],
      reusableArtifacts: [{ runId: "before", path: "draft.md", sha256, reusable: true, deliveryRole: "final" }] } };
  const scopes = [{ kind: "all_text", quote: "all text" }];
  const decision = bindConversationChoice({ mode: "execute", relation: "refine_prior", effectiveGoal: input,
    taskIntent: { fileRequests: [{ targetId: "edited", action: "modify", kind: "document", format: "md", purpose: input, requestQuote: input }] },
    inputs: [{ id: "result_candidate_1", quote: "earlier answer" }, { id: "u", scopes },
      { id: "artifact_candidate_1", quote: "old file", outputIndexes: [0] }] }, context, input, false);
  assert.ok(decision.valid, !decision.valid ? decision.feedback : "");
  const turn = decision.resolution;
  assert.deepEqual(turn.inputs, [{ kind: "result", result, quote: "earlier answer", payloadSha256 },
    { kind: "upload", id: "u", sha256, scopes }, { kind: "prior_artifact", runId: "before", path: "draft.md",
      sha256, quote: "old file", editTargets: ["edited"] }]);
  const reopen = (data: unknown) => conversationTurnResolutionFromEvents(JSON.parse(JSON.stringify([
    { type: "conversation.turn.resolved", data }])));
  assert.deepEqual(reopen(turn)?.inputs, turn.inputs);
  assert.equal(reopen({ ...turn, schema: "agentloop.conversationTurnResolution/v2" }), undefined);
  assert.equal(reopen({ ...turn, inputs: [...turn.inputs, turn.inputs[0]] }), undefined);
  assert.equal(reopen({ ...turn, inputs: [{ ...turn.inputs[0], scopes }] }), undefined);
});

test("selection distinguishes peer Results, goal-only work, and ambiguous file versions", () => {
  const workset: any = { goalCandidateRunIds: ["a", "b"], reusableArtifacts: ["a", "b"].map(runId =>
    ({ runId, path: "same.md", reusable: true })), resultCards: ["b", "a"].map(runId =>
    ({ producer: { runId }, result: { resultId: runId } })) };
  const choose = (input: unknown, goal?: string) => bindHistory(workset, "refine_prior", goal, Array.isArray(input) ? input : [input], [], [], [], () => ({ targets: [], fileTargets: [] }));
  const source = { id: "result_candidate_1" };
  assert.equal(choose(source).targetRunId, "b");
  assert.equal(choose(source, "goal_candidate_1").targetRunId, "a");
  assert.equal(choose(source, "goal_candidate_1").inputs.flatMap(i => i.kind === "result" ? [i.result] : [])[0]?.resultId, "b");
  assert.ok(choose([source, source]).diagnostics.length);
  assert.ok(choose([source, { id: "unknown" }]).diagnostics.length);
  assert.ok(choose({ path: "same.md" }).diagnostics.length);
  assert.equal(choose({ id: "artifact_candidate_2" }, "goal_candidate_2").inputs.find(i => i.kind === "prior_artifact")?.runId, "b");
  assert.equal(choose([], "goal_candidate_2").inputs.flatMap(i => i.kind === "result" ? [i.result] : []).length, 0);
  assert.equal(choose([]).targetRunId, undefined);
  assert.equal(choose({ id: "artifact_candidate_2" }, "goal_candidate_1").inputs.find(i => i.kind === "prior_artifact")?.runId, "b");
  assert.equal(choose(source).diagnostics.length, 0);
  assert.equal(bindHistory(workset, "new_goal", undefined, [], [], [], [], () => ({ targets: [], fileTargets: [] })).diagnostics.length, 0);
});

for (const scenario of ["repair", "repeated", "compare", "single-leaf"]) test("historical inputs across a long conversation: " + scenario, async t => {
  const root = await mkdtemp(join(tmpdir(), "history-selection-"));
  const dbPath = join(root, "test.db");
  let database = new AppDatabase(dbPath);
  t.after(async () => { await database.close(); await rm(root, { recursive: true, force: true }); });
  const base = { database, workspaceRoot: root, assessmentMode: "auto_approve" as const, skills: new SkillService(database) };
  let answer = "";
  const seed = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, ...base, compiledPlan: singleStepTestPlanner,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async () => ({ content: answer, finishReason: "stop", toolCalls: [] }) }) });
  const conversationId = "history";
  await seed.ensureConversation("owner", conversationId, "Measurements");
  const prior: string[] = [];
  for (const value of ["north 3172", "south 4263", "No observations were supplied"]) {
    answer = value;
    prior.push((await seed.execute("owner", "Summarize the observations", { conversationId })).id);
  }
  await seed.closeRunEvents();
  const comparing = scenario === "compare" || scenario === "single-leaf";
  const goal = comparing ? "Compare north and south" : "Restate the north result";
  const requests: ModelInvocation[] = [];
  let execution = "";
  const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, ...base, ...(scenario === "single-leaf" ? { compiledPlan: singleStepTestPlanner } : {}), modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
    if (request.runId.startsWith("conversation-turn:")) {
      requests.push(request);
      const view = JSON.parse(request.runtimeContext!.content.split("\n")[1]);
      const select = (term: string) => ({ id: view.inputCandidates.find((item: any) => item.summary?.includes(term)).id });
      if (requests.length === 1) return call("resolve_conversation_turn", {
        mode: "reply", relation: comparing ? "new_goal" : "refine_prior", ...(!comparing && { targetGoalCandidateId: view.priorGoalCandidates.find((g: any) => g.candidateId === view.inputCandidates.find((i: any) => i.id === select("north").id).goal).candidateId }), effectiveGoal: goal, evidenceStrategy: "none",
        taskIntent: { fileRequests: [] }, requiredCapabilityReferences: [],
        inputs: comparing ? [select("south"), select("north")] : [{ id: "invented" }],
      });
      assert.equal(request.tools[0].name, "submit_conversation_turn_correction");
      return call(request.tools[0].name, { edits: [{ pointer: "/inputs", value: scenario === "repeated" ? [{ id: "unissued" }] : [select("north")] }] });
    }
    execution = request.runtimeContext?.content ?? "";
    return { content: scenario === "compare" ? "4263 - 3172 = 1091" : "north 3172", finishReason: "stop", toolCalls: [] };
  } }) });
  const run = await runs.startConversation("owner", goal, { conversationId });
  await runs.whenRunIdle(run.id);
  const events = await runs.events("owner", run.id);
  const final = await runs.get("owner", run.id);
  assert.equal(requests.length, comparing ? 1 : 2);
  assert.equal(events.some(e => e.type.startsWith("conversation.turn.reconstruction_")), false);
  if (scenario === "repeated") {
    assert.equal(final.status, "failed");
    assert.equal(execution, "");
    assert.equal(events.some(e => e.type === "plan.admitted" || e.type === "run.waiting_user"), false);
    return;
  }
  assert.equal(final.status, "completed", JSON.stringify(events.filter(e => /failed|rejected/.test(e.type)).map(e => e.data.feedback ?? e.data.message)));
  const turn = conversationTurnResolutionFromEvents(events)!;
  const refs = turn.inputs.flatMap(i => i.kind === "result" ? [i.result] : []);
  assert.equal(refs.length, comparing ? 2 : 1);
  assert.equal(turn.targetRunId, comparing ? undefined : prior[0]);
  const { plan } = await runs.plan("owner", run.id);
  assert.deepEqual(plan.steps[0].executionBinding.inputResultRefs, refs);
  assert.deepEqual(plan.resultBindings?.map(binding => binding.result), refs);
  for (const ref of refs) assert.ok(execution.includes(ref.resultId));
  assert.match(execution, /north 3172/);
  if (comparing) {
    assert.match(execution, /south 4263/);
    await runs.closeRunEvents();
    await database.close();
    database = new AppDatabase(dbPath);
    const restored = await new CanonicalRunStateRepository(database).get(run.id);
    assert.deepEqual(restored.intent.turnResolution?.inputs.flatMap(i => i.kind === "result" ? [i.result] : []), refs);
    assert.deepEqual((await new PlanRepository(database).getByRun(run.id)).steps[0].executionBinding.inputResultRefs, refs);
    return;
  }
  const bodies: any[] = [];
  t.mock.method(globalThis, "fetch", async (url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return Response.json(String(url).includes("responses") ? { status: "completed", output_text: "ok" }
      : { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }] });
  });
  for (const Model of [OpenAICompatibleModel, ResponsesModel]) {
    const adapter = new Model({ baseUrl: "https://fixture.example.test/v1", apiKey: "test", model: "test", ...TEST_MODEL_LIMITS, maxAttempts: 1 });
    for (const request of requests) await adapter.complete({ ...request, promptLayout: "history-prefix-v1" });
    const [initial, repair] = bodies.slice(-2).map(body => (body.tools[0].function ?? body.tools[0]).parameters);
    assert.ok(initial.required.includes("inputs"));
    assert.equal(initial.properties.inputs.type, "array");
    assert.equal(repair.properties.replacement, undefined);
    assert.match(JSON.stringify(repair), /result_candidate_/);
    assert.doesNotMatch(JSON.stringify(repair), /taskIntent|effectiveGoal/);
  }
});

test("a file-source correction cannot downgrade the output or silently reuse a reply", () => {
  const input = "Render the previous file differently and preserve the content.";
  const source = { id: "result_candidate_1" };
  const file = { id: "artifact_candidate_1" };
  const context: any = { runId: "now", submissionRunIds: {}, sources: [], visibleDirectories: [],
    runtimeClock: createRuntimeClock(1700000000000, "UTC"), conversationWorkingSet: {
      priorRuns: [{ runId: "source", input: "initial", status: "completed" }], planCursors: [], failedBoundaries: [],
      resultCards: [{ producer: { runId: "source" }, result: { resultId: "rr_text" } }],
      reusableArtifacts: [{ runId: "source", path: "draft", sha256: "a".repeat(64), reusable: true, deliveryRole: "final" }],
    } };
  const control = conversationTurnTool(context);
  for (const action of ["transform", "modify"]) for (const malformed of [true, false]) {
    const output = { action, purpose: input, requestQuote: input, kind: "document", format: "md" };
    const candidate = { mode: "execute", relation: "refine_prior", requiredCapabilityReferences: [], effectiveGoal: input,
      inputs: [source], evidenceStrategy: "none",
      taskIntent: { fileRequests: [malformed ? { action, purpose: input, kind: "document" } : output] } };
    const rejected = bindConversationChoice(candidate, context, input, false);
    assert.ok(!rejected.valid && rejected.fieldDiagnostics);
    const checkpoint = { revision: 1, basis: "test", candidate, diagnostics: rejected.fieldDiagnostics };
    const repair = z.fromJSONSchema(resolverCorrectionTool(checkpoint, control.inputSchema).inputSchema as any);
    const edits = [{ pointer: "/inputs", value: [file] },
      ...(malformed ? [{ pointer: "/taskIntent/fileRequests/0", value: output }] : [])];
    assert.ok(repair.safeParse({ edits }).success);
    for (const edit of [{ pointer: "/taskIntent/fileRequests/0/action", value: "create" },
        { pointer: "/taskIntent/fileRequests/0", value: { ...output, action: "create" } },
        { pointer: "/taskIntent/operation", value: "create_artifact" }, { pointer: "/inputs", value: [source] }]) {
      assert.ok(!repair.safeParse({ edits: [edit] }).success);
      if (edit.pointer === "/inputs") {
        const proposed = applyResolverFieldEdits(checkpoint, { edits: [edit] });
        assert.equal(bindConversationChoice(proposed as typeof candidate, context, input, true).valid, false);
      } else assert.throws(() => applyResolverFieldEdits(checkpoint, { edits: [edit] }));
    }
    const merged = applyResolverFieldEdits(checkpoint, { edits }) as typeof candidate;
    const accepted = bindConversationChoice(merged, context, input, true);
    assert.ok(accepted.valid);
    assert.equal(accepted.resolution.taskIntent.operation, "transform_artifact");
    assert.equal(accepted.resolution.inputs.filter(i => i.kind === "prior_artifact" || i.kind === "workspace_file")?.[0]?.sha256, "a".repeat(64));
    assert.equal(accepted.resolution.taskIntent.deliverables[0].action, action);
  }
  const textOnly = bindConversationChoice({ relation: "refine_prior", effectiveGoal: input, inputs: [source],
    taskIntent: { fileRequests: [{ purpose: input, requestQuote: input, format: "md", action: "transform" }] } },
    { ...context, conversationWorkingSet: { ...context.conversationWorkingSet, reusableArtifacts: [] } }, input, false);
  assert.ok(!textOnly.valid && textOnly.fieldDiagnostics?.some(issue => issue.pointer.endsWith("/action")));
});

test("a disputed inherited edit and an unsupported creation can return to the goal decision together", () => {
  const context: any = { runId: "now", submissionRunIds: {}, sources: [], visibleDirectories: [],
    runtimeClock: createRuntimeClock(1700000000000, "UTC"), conversationWorkingSet: {
      priorRuns: ["p","q"].map(runId => ({ runId, input: "prior", status: "completed" })),
      planCursors: [], failedBoundaries: [], reusableArtifacts: [
        { runId: "p", path: "notes", sha256: "b".repeat(64), reusable: true, deliveryRole: "final" }] } };
  const input = "Write a new astronomy primer in PDF";
  const candidate = { relation: "refine_prior", targetGoalCandidateId: "goal_candidate_1",
    effectiveGoal: "Update earlier work", inputs: [], taskIntent: { fileRequests: [
      { purpose: "Prior work", requestQuote: "Update earlier work", format: "html", action: "transform" },
      { purpose: "Separate example", requestQuote: "Update earlier work", format: "html" }] } };
  const rejected = bindConversationChoice(candidate, context, input, false);
  assert.ok(!rejected.valid && rejected.fieldDiagnostics?.some(d => d.code === "DISPUTED_GOAL"));
  const checkpoint = { candidate, revision: 1, basis: "test", diagnostics: rejected.fieldDiagnostics! };
  const repair = resolverCorrectionTool(checkpoint, conversationTurnTool(context).inputSchema);
  const edits = [{ pointer: "/targetGoalCandidateId", remove: true }, { pointer: "/relation", value: "new_goal" },
    { pointer: "/taskIntent", value: { fileRequests: [{ purpose: "astronomy primer", requestQuote: input, format: "pdf" }] } },
    { pointer: "/effectiveGoal", value: input }];
  assert.ok(z.fromJSONSchema(repair.inputSchema as any).safeParse({ edits }).success);
  assert.throws(() => applyResolverFieldEdits(checkpoint, { edits: [{ pointer: "/timeRequirements", value: [] }] }));
  const merged = applyResolverFieldEdits(checkpoint, { edits }) as Record<string, unknown>;
  const fixed = bindConversationChoice(merged, context, input, true);
  assert.ok(fixed.valid);
  assert.equal(fixed.resolution.targetRunId, undefined);
  assert.equal(fixed.resolution.taskIntent.deliverables[0].format, "pdf");
  const missing = bindConversationChoice({ ...merged, taskIntent: { fileRequests: [candidate.taskIntent.fileRequests[0]] } }, context, input, true);
  assert.equal(missing.valid, false);
});
