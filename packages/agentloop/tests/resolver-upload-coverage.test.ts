import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { AppDatabase } from "../src/storage/database.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { AppError } from "../src/shared/errors.ts";
import { conversationTurnTool } from "../src/runtime/resolver-binding.ts";
import { createRuntimeClock } from "../src/runtime/runtime-clock.ts";
import { bindHistory } from "../src/runtime/resolver-history.ts";
import { resolveUploadCoverage } from "../src/runtime/source-evidence.ts";
import { applyResolverFieldEdits } from "../src/runtime/resolver-repair.ts";
import type { PlanDiagnostic } from "../src/planning/plan-diagnostics.ts";
import type { ModelInvocation } from "../src/runtime/contracts.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import { TEST_MODEL_LIMITS, singleStepTestPlanner } from "./runtime-test-helpers.ts";

const extent = { kind: "grouped_aggregate", quote: "每组全部记录" };
const method = { kind: "tool_source", reference: "docx" };
const goal = "把分析结果生成一份分析报告文件，docx 格式";
const proposal = { mode: "execute", effectiveGoal: goal, evidenceStrategy: "none",
  taskIntent: { fileRequests: [{ purpose: "分析报告", requestQuote: goal, format: "docx" }] }, requiredCapabilityReferences: [method] };

for (const scenario of ["optional", "mandatory", "quoted_none", "uploads_only"] as const)
test("92b4f475: decide history, uploads and same-name method together / " + scenario, async t => {
  const mandatory = scenario === "mandatory";
  const conflict = scenario === "quoted_none" || scenario === "uploads_only";
  const onlyUpload = scenario === "uploads_only";
  const database = new AppDatabase(":memory:");
  const skills = new SkillService(database);
  const seed = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills, assessmentMode: "auto_approve", compiledPlan: singleStepTestPlanner,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async () => ({ content: "甲组 3 人，乙组 7 人。", finishReason: "stop", toolCalls: [] }) }) });
  t.after(async () => { await seed.closeRunEvents(); await database.close(); });
  const file = await seed.uploadSource("owner", { originalName: "counts.csv", content: Buffer.from("group,count\nA,3\nB,7\n") });
  const prior = await seed.execute("owner", "分析分组人数", { sourceIds: [file.id] });
  assert.equal(prior.status, "completed");
  const skill = await skills.create("owner", { name: "docx", description: "文档生成", instructions: "制作文档" });
  const instructionQuote = "必须使用 docx Skill";
  const input = mandatory ? instructionQuote + "，" + goal : goal;
  const ref = { kind: "skill", reference: "docx" };
  let calls = 0;
  const service = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills, modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
    const schema = request.tools[0].inputSchema as any;
    if (++calls === 1) assert.ok(schema.required.includes("inputs"));
    else {
      assert.equal(request.tools[0].name, "submit_conversation_turn_correction");
      assert.doesNotMatch(request.runtimeContext!.content, /"availableSkills"|"availableTools"/);
    }
    const args = calls === 1 ? { ...proposal, effectiveGoal: input, relation: "continue_prior",
      inputs: conflict ? [{ id: "unissued" }] : [{ id: file.id }, { id: "result_candidate_1" }], requiredCapabilityReferences: [ref] }
      : { edits: [{ pointer: "/inputs", value: [{ id: onlyUpload ? file.id : "result_candidate_1" }] },
        { pointer: "/requiredCapabilityReferences/0", ...(mandatory ? { value: { ...ref, instructionQuote } } : { remove: true }) }] };
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "turn", name: request.tools[0].name, arguments: args }] };
  } }), compiledPlan: () => ({ plan: async task => {
    const turn = task.canonicalState.intent.turnResolution!;
    assert.equal(turn.targetRunId, prior.id);
    assert.equal(Boolean(turn.inputs.flatMap(i => i.kind === "result" ? [i.result] : [])?.length), !onlyUpload);
    assert.deepEqual(turn.inputs.flatMap(i => i.kind === "upload" ? [i.id] : []), onlyUpload ? [file.id] : []);
    assert.equal(turn.evidenceDemand, onlyUpload ? "source_grounded" : "none");
    assert.deepEqual(task.explicitlyRequiredSkillIds, mandatory ? [skill.id] : []);
    throw new AppError("PLANNING_ERROR", "verified history handoff", 422);
  } }) });
  await assert.rejects(service.executeConversation("owner", input, { conversationId: prior.conversationId }), /verified history handoff/);
  assert.equal(calls, 2);
  await service.closeRunEvents();
});

test("coverage binds a unique selection, diagnoses each invalid member and preserves siblings", () => {
  const texts = ["比较每组全部记录"];
  const first = { ...extent, sourceId: "a" };
  const last = { ...extent, sourceId: "b" };
  assert.deepEqual(resolveUploadCoverage([], [], texts), []);
  assert.deepEqual(resolveUploadCoverage([extent], ["a"], texts), [first]);
  const diagnostics: PlanDiagnostic[] = [];
  const candidate = { uploadCoverage: [first, extent, { ...last, sourceId: "foreign" }, first,
    { ...last, kind: "partial" }, { ...last, quote: "上一轮分组统计" }, last] };
  assert.equal(resolveUploadCoverage(candidate.uploadCoverage, ["a", "b"], texts, diagnostics), undefined);
  assert.deepEqual(diagnostics.map(d => d.code), ["UNSELECTED_UPLOAD", "UNSELECTED_UPLOAD", "DUPLICATE_UPLOAD_COVERAGE",
    "INVALID_COVERAGE_KIND", "UNGROUNDED_UPLOAD_COVERAGE"]);
  assert.deepEqual(diagnostics.map(d => d.pointer), [1,2,3,4,5].map(i => "/uploadCoverage/" + i));
  assert.deepEqual(resolveUploadCoverage([first, last], ["a","b"], texts), [first, last]);
  assert.equal(resolveUploadCoverage([{}], [], []), undefined);
});

test("only the ungrounded inherited role can change from original to published product", () => {
  const context: any = { goalCandidateRunIds: ["prior"], resolvedIntents: [{ runId: "prior", resolution: { inputs: [{ kind: "upload", id: "a" }] } }],
    resultCards: [{ producer: { runId: "prior" }, result: { resultId: "verified" } }] };
  const catalog = [{ id: "a", name: "table", extension: ".csv", attachedToThisRun: false, status: "ready" as const, chunkCount: 1, truncated: false }];
  const candidate = { inputs: [{ id: "a", scopes: [extent] }] };
  const bind = (draft: unknown) => bindHistory(context, "refine_prior", undefined, draft, catalog, [], ["Publish the analysis"], () => ({ targets: [], fileTargets: [] }));
  const diagnostics = bind(candidate.inputs).diagnostics;
  assert.deepEqual(diagnostics.map(d => d.pointer), ["/inputs/0"]);
  const checkpoint = { candidate, diagnostics, basis: "test", revision: 1 };
  assert.throws(() => applyResolverFieldEdits(checkpoint, { edits: [{ pointer: "/inputs", value: [] }] }));
  for (const value of [{ id: "result_candidate_1" }, { id: "a" }]) {
    const edited = applyResolverFieldEdits(checkpoint, { edits: [{ pointer: "/inputs/0", value }] }) as { inputs: unknown };
    const result = bind(edited.inputs);
    assert.deepEqual(result.diagnostics, []);
    assert.deepEqual(result.inputs.flatMap(i => i.kind === "result" ? [i.result] : []).map(r => r.resultId), value.id === "a" ? [] : ["verified"]);
  }
});

for (const selected of [false, true]) test("6ae22d1f: coverage and method repair together, selected=" + selected, async t => {
  const database = new AppDatabase(":memory:");
  t.after(() => database.close());
  const requests: ModelInvocation[] = [];
  const service = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database),
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      requests.push(request);
      const args = requests.length === 1 ? { ...proposal, inputs: [{ id: selected ? id : "unissued", scopes: [extent] }] }
        : { edits: [selected ? { pointer: "/inputs/0/scopes/0", remove: true } : { pointer: "/inputs", value: [] },
          { pointer: "/requiredCapabilityReferences/0", remove: true }] };
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "resolve", name: request.tools[0].name, arguments: args }] };
    } }),
    compiledPlan: () => ({ plan: async task => {
      const { intent } = task.canonicalState;
      assert.deepEqual(intent.requiredToolSourceIds, []);
      assert.deepEqual(intent.turnResolution.inputs.flatMap(i => i.kind === "upload" ? [i.id] : []), selected ? [id] : []);
      assert.equal(intent.turnResolution?.inputs.find(i => i.kind === "upload" && i.scopes?.length), undefined);
      assert.equal(intent.turnResolution?.taskIntent.deliverables[0].format, "docx");
      throw new AppError("PLANNING_ERROR", "verified coverage boundary", 422);
    } }),
  });
  const { id } = await service.uploadSource("owner", { originalName: "scores.csv", content: Buffer.from("group,count\nA,10\n") });
  await assert.rejects(service.executeConversation("owner", goal, { sourceIds: [id] }), /verified coverage boundary/);
  assert.deepEqual(requests.map(view => view.tools[0].name), ["resolve_conversation_turn", "submit_conversation_turn_correction"]);
  const bodies: any[] = [];
  t.mock.method(globalThis, "fetch", async (url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return Response.json(String(url).includes("responses") ? { status: "completed", output_text: "ok" }
      : { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }] });
  });
  for (const Model of [OpenAICompatibleModel, ResponsesModel]) {
    const adapter = new Model({ baseUrl: "https://fixture.example.test/v1", apiKey: "test", model: "test", ...TEST_MODEL_LIMITS, maxAttempts: 1 });
    for (const view of requests) await adapter.complete({ ...view, promptLayout: "history-prefix-v1" });
    const [initial, repair] = bodies.slice(-2).map(body => (body.tools[0].function ?? body.tools[0]).parameters);
    const fields = initial.properties.inputs.items.oneOf[0].properties.scopes.items.properties;
    assert.equal(fields.sourceId, undefined);
    assert.deepEqual(fields.kind.oneOf.map((branch: any) => branch.enum[0]),
      ["all_text", "all_tables", "aggregate", "grouped_aggregate"]);
    assert.ok(fields.kind.oneOf.every((branch: any) => branch.description));
    assert.equal(repair.properties.replacement, undefined);
    const choices = repair.properties.edits.items.anyOf;
    assert.equal(choices.length, 2);
    assert.deepEqual((choices[1].anyOf?.[0] ?? choices[1]).properties.pointer.enum,
      [selected ? "/inputs/0/scopes/0" : "/inputs"]);
    if (selected) assert.deepEqual(choices[1].anyOf[0].properties.value.properties.kind, fields.kind);
  }
});

for (const mandated of [true, false]) test("continuation reviews an omitted ambiguous failed method once, mandatory=" + mandated, async t => {
  const database = new AppDatabase(":memory:");
  t.after(() => database.close());
  const skills = new SkillService(database);
  await skills.create("owner", { name: "docx", description: "文档生成", instructions: "制作文档" });
  const instructionQuote = "必须通过 docx 服务";
  const input = instructionQuote + "生成 docx 文件";
  const requests: ModelInvocation[] = [];
  const service = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills, modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
    requests.push(request);
    const args = requests.length === 1 ? { ...proposal, effectiveGoal: input, taskIntent: { fileRequests: [{ ...proposal.taskIntent.fileRequests[0], requestQuote: "生成 docx 文件" }] } }
      : requests.length === 3 ? { ...proposal, relation: "continue_prior", requiredCapabilityReferences: [] }
      : { edits: [{ pointer: "/requiredCapabilityReferences/0", ...(requests.length === 2 || mandated
        ? { value: { ...method, instructionQuote } } : { remove: true }) }] };
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "turn", name: request.tools[0].name, arguments: args }] };
  } }) , compiledPlan: () => ({ plan: async task => {
    assert.deepEqual(task.canonicalState.intent.requiredToolSourceIds, []);
    assert.equal(task.canonicalState.intent.turnResolution?.taskIntent.deliverables[0].format, "docx");
    throw new AppError("PLANNING_ERROR", "verified continuation", 422);
  } }) });
  const prior = await service.executeConversation("owner", input);
  assert.equal(prior.errorCode, "CAPABILITY_UNAVAILABLE");
  // Seed the pre-fix history in this in-memory database. A new Run can no
  // longer acquire a mandatory provider from the format alone.
  if (!mandated) await database.prepare("UPDATE runs SET input=? WHERE id=?").run(goal, prior.id);
  const next = service.executeConversation("owner", "继续", { conversationId: prior.conversationId });
  if (mandated) {
    const run = await next;
    assert.equal(run.errorCode, "CAPABILITY_UNAVAILABLE");
    const events = await service.events("owner", run.id);
    assert.deepEqual(events.find(e => e.type === "planning.capability.unavailable")?.data.missingCapabilities, [method]);
  } else await assert.rejects(next, /verified continuation/);
  assert.equal(requests.length, 4);
  assert.equal(requests[3].tools[0].name, "submit_conversation_turn_correction");
  assert.ok(requests[3].runtimeContext!.content.includes(mandated ? input : goal));
});

test("renaming or re-encoding an upload never changes the Resolver control contract", () => {
  const schema = (extension: string, mimeType: string) => conversationTurnTool({
    runId: "now", submissionRunIds: { input: ["now"] }, runtimeClock: createRuntimeClock(Date.UTC(2026, 0, 1), "UTC"),
    visibleDirectories: [], sources: [{ id: "input", originalName: "data" + extension, extension, mimeType, status: "ready",
      byteSize: 90, sha256: "1".repeat(64), chunkCount: 1, truncated: false }],
  }).inputSchema;
  const contract = schema(".csv", "text/csv");
  assert.deepEqual(schema(".txt", "text/plain"), contract);
  assert.deepEqual(schema(".unknown", "application/octet-stream"), contract);
});

for (const [domain, current, earlier] of [
  ["field notes", "Read the entire notebook I uploaded", "Extract the anomalies"],
  ["实验记录", "请通读之前上传的那份记录", "上次的实验结果"],
] as const) for (const reverse of [false, true]) test("A scope dispute preserves the selected upload / " + domain + " / " + reverse, async t => {
  const database = new AppDatabase(":memory:");
  const skills = new SkillService(database);
  t.after(() => database.close());
  const seed = withPlanFixture({ decisions: testDecisions, database, skills, compiledPlan: singleStepTestPlanner,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async () => ({ content: "Prior answer", finishReason: "stop", toolCalls: [] }) }) });
  const files = await Promise.all(["a", "b"].map(content => seed.uploadSource("owner", { originalName: "log.txt", content: Buffer.from(content) })));
  const prior = await seed.execute("owner", earlier, { sourceIds: files.map(f => f.id) });
  await seed.closeRunEvents();
  const source = files[reverse ? 1 : 0]!;
  const requests: ModelInvocation[] = [];
  const service = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      requests.push(request);
      if (requests.length === 1) {
        assert.ok(request.tools.some(tool => tool.name === "read_conversation_history"));
        const branches = (request.tools[0].inputSchema as any).properties.inputs.items.oneOf;
        assert.ok(branches.some((b: any) => b.properties.id.enum.includes(source.id) && !b.properties.quote));
      } else {
        assert.equal(request.tools[0].name, "submit_conversation_turn_correction");
        assert.ok(!request.tools.some(tool => ["read_conversation_history", "search_history"].includes(tool.name)));
        assert.ok(!request.messages.some(m => m.content === earlier));
        assert.ok(!request.runtimeContext!.content.includes(files[reverse ? 0 : 1]!.id));
      }
      const args = requests.length === 1 ? { mode: "execute", relation: "new_goal", effectiveGoal: current, taskIntent: { fileRequests: [] },
        inputs: [{ id: source.id, scopes: [{ kind: "all_text", quote: earlier }] }] }
        : { edits: [{ pointer: "/inputs/0/scopes/0", value: { kind: "all_text", quote: current } }] };
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "resolution", name: request.tools[0].name, arguments: args }] };
    } }), compiledPlan: () => ({ plan: async task => {
      const turn = task.canonicalState.intent.turnResolution!;
      assert.deepEqual(turn.inputs.flatMap(i => i.kind === "upload" ? [i.id] : []), [source.id]);
      assert.deepEqual(turn.inputs.find(i => i.kind === "upload" && i.id === source.id)?.scopes, [{ kind: "all_text", quote: current }]);
      throw new AppError("PLANNING_ERROR", "verified scope correction", 422);
    } }) });
  await assert.rejects(service.executeConversation("owner", current, { conversationId: prior.conversationId }), /verified scope correction/);
  assert.equal(requests.length, 2);
  await service.closeRunEvents();
});
