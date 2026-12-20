import assert from "node:assert/strict";
import test from "node:test";
import { AppDatabase } from "../src/storage/database.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { AppError } from "../src/shared/errors.ts";
import { resolveUploadCoverage } from "../src/runtime/source-evidence.ts";
import { applyResolverFieldEdits, resolverCorrectionTool } from "../src/runtime/resolver-repair.ts";
import type { PlanDiagnostic } from "../src/planning/plan-diagnostics.ts";
import type { ModelInvocation } from "../src/runtime/contracts.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import { TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

const extent = { kind: "grouped_aggregate", quote: "每组全部记录" };
const method = { kind: "tool_source", reference: "docx" };
const goal = "把分析结果生成一份分析报告文件，docx 格式";
const proposal = { mode: "execute", effectiveGoal: goal, evidenceStrategy: "source_grounded",
  taskIntent: { deliverables: [{ purpose: "分析报告", format: "docx" }] }, requiredCapabilityReferences: [method] };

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
  const checkpoint = { candidate, diagnostics, basis: "test", revision: 1 };
  const edits = diagnostics.map(d => ({ pointer: d.pointer, remove: true }));
  assert.deepEqual(applyResolverFieldEdits(checkpoint, { edits }), { uploadCoverage: [first, last] });
  assert.throws(() => applyResolverFieldEdits(checkpoint, { edits: [{ pointer: "/uploadCoverage/0", remove: true }] }));
  assert.throws(() => applyResolverFieldEdits(checkpoint, { replacement: {} }));
  assert.deepEqual(resolveUploadCoverage([first, last], ["a","b"], texts), [first, last]);
});

test("an empty selection allows only an explicit empty coverage array", () => {
  const diagnostics: PlanDiagnostic[] = [];
  assert.equal(resolveUploadCoverage([{}], [], [], diagnostics), undefined);
  assert.equal(diagnostics[0].code, "NO_SELECTED_UPLOAD");
  const checkpoint = { candidate: { uploadCoverage: [{}] }, diagnostics, basis: "test", revision: 1 };
  const schema = resolverCorrectionTool(checkpoint).inputSchema as any;
  assert.equal(schema.properties.edits.items.properties.value.maxItems, 0);
  assert.throws(() => applyResolverFieldEdits(checkpoint, { edits: [{ pointer: "/uploadCoverage", remove: true }] }));
});

for (const selected of [false, true]) test("6ae22d1f: coverage and method repair together, selected=" + selected, async t => {
  const database = new AppDatabase(":memory:");
  t.after(() => database.close());
  const requests: ModelInvocation[] = [];
  const service = new RunService({ database, skills: new SkillService(database),
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      requests.push(request);
      const args = requests.length === 1 ? { ...proposal, uploadIds: selected ? [id] : [], uploadCoverage: [extent] }
        : { edits: [selected ? { pointer: "/uploadCoverage/0", remove: true } : { pointer: "/uploadCoverage", value: [] },
          { pointer: "/requiredCapabilityReferences/0", remove: true }] };
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "resolve", name: request.tools[0].name, arguments: args }] };
    } }),
    plannerFactory: () => ({ plan: async task => {
      const { intent } = task.canonicalState;
      assert.deepEqual(intent.requiredToolSourceIds, []);
      assert.deepEqual(intent.turnResolution?.requiredUploadedSourceIds, selected ? [id] : []);
      assert.equal(intent.turnResolution?.uploadCoverage, undefined);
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
    assert.equal(initial.properties.uploadCoverage.items.properties.sourceId, undefined);
    assert.equal(repair.properties.replacement, undefined);
    const choices = repair.properties.edits.items.anyOf;
    assert.equal(choices.length, 2);
    assert.deepEqual((choices[1].anyOf?.[0] ?? choices[1]).properties.pointer.enum,
      [selected ? "/uploadCoverage/0" : "/uploadCoverage"]);
  }
});

for (const mandated of [true, false]) test("continuation reviews an omitted ambiguous failed method once, mandatory=" + mandated, async t => {
  const database = new AppDatabase(":memory:");
  t.after(() => database.close());
  const skills = new SkillService(database);
  await skills.create("owner", { name: "docx", description: "文档生成", instructions: "制作文档" });
  const instructionQuote = mandated ? "必须通过 docx 服务" : "docx 格式";
  const input = mandated ? instructionQuote + "生成 docx 文件" : goal;
  const requests: ModelInvocation[] = [];
  const service = new RunService({ database, skills, modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
    requests.push(request);
    const args = requests.length === 1 ? { ...proposal, effectiveGoal: input }
      : requests.length === 3 ? { ...proposal, relation: "continue_prior", requiredCapabilityReferences: [] }
      : { edits: [{ pointer: "/requiredCapabilityReferences/0", ...(requests.length === 2 || mandated
        ? { value: { ...method, instructionQuote } } : { remove: true }) }] };
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "turn", name: request.tools[0].name, arguments: args }] };
  } }) , plannerFactory: () => ({ plan: async task => {
    assert.deepEqual(task.canonicalState.intent.requiredToolSourceIds, []);
    assert.equal(task.canonicalState.intent.turnResolution?.taskIntent.deliverables[0].format, "docx");
    throw new AppError("PLANNING_ERROR", "verified continuation", 422);
  } }) });
  const prior = await service.executeConversation("owner", input);
  assert.equal(prior.errorCode, "CAPABILITY_UNAVAILABLE");
  const next = service.executeConversation("owner", "继续", { conversationId: prior.conversationId });
  if (mandated) {
    const run = await next;
    assert.equal(run.errorCode, "CAPABILITY_UNAVAILABLE");
    const events = await service.events("owner", run.id);
    assert.deepEqual(events.find(e => e.type === "planning.capability.unavailable")?.data.missingCapabilities, [method]);
  } else await assert.rejects(next, /verified continuation/);
  assert.equal(requests.length, 4);
  assert.equal(requests[3].tools[0].name, "submit_conversation_turn_correction");
  assert.ok(requests[3].runtimeContext!.content.includes(input));
});
