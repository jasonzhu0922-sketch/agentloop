import { conversationDecisionArguments } from "./runtime-test-helpers.ts";
import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import { conversationDecisionToolName } from "./runtime-test-helpers.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scores } from "./fixtures/turn-uploads.ts";
import { z } from "zod";
import { AppDatabase } from "../src/storage/database.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { AppError } from "../src/shared/errors.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import type { ModelInvocation } from "../src/runtime/contracts.ts";
import { groundDeliveryFormats, CONVERSATION_TASK_INTENT_SCHEMA, RESOLVER_TASK_INTENT_SCHEMA, resolveTaskIntent, parseConversationTaskIntent } from "../src/runtime/conversation-task-intent.ts";
import { applyResolverFieldEdits, resolverCorrectionTool } from "../src/runtime/resolver-repair.ts";
import { understandTask, requestedArtifactTargets } from "../src/runtime/task-intent.ts";
import { approvingTestAssessor, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

const goal = "把所选期间的 189 条记录全部导出到一个工作簿";
const spreadsheet = { purpose: goal, requestQuote: goal, kind: "spreadsheet", format: "xlsx", expectedArtifactCount: 1 };
const file = { fileRequests: [spreadsheet] };
const schema = z.fromJSONSchema(RESOLVER_TASK_INTENT_SCHEMA as any);

for (const operation of ["answer", "lookup", "analysis"]) test(operation + " derives conversational delivery without file metadata", () => {
  const proposal = { operation, fileRequests: [] };
  assert.ok(schema.safeParse(proposal).success);
  for (const mode of ["reply", "execute"]) {
    const { intent, diagnostics } = resolveTaskIntent(proposal, mode, "用 Markdown 列出答案");
    assert.deepEqual(diagnostics, []);
    assert.equal(intent!.requiresExecution, mode === "execute");
    assert.deepEqual(intent!.deliverables, [{
      targetId: "answer", purpose: "用 Markdown 列出答案", expectedArtifactCount: 1, action: "none", kind: "none", surface: "conversation",
    }]);
    assert.deepEqual(requestedArtifactTargets(intent!.deliverables), []);
  }
});

for (const [kind, format] of [["spreadsheet", "xlsx"], ["document", "docx"], ["document", "pdf"], ["html", "html"]]) {
  test("one terminal " + format + " is bound once and round trips as a canonical target", () => {
    const output = { kind, format, purpose: kind === "spreadsheet" ? goal : "完整的分析报告" };
    const proposal = { fileRequests: [output] };
    assert.ok(schema.safeParse(proposal).success);
    const { intent } = resolveTaskIntent(proposal, "execute", goal);
    assert.ok(intent);
    assert.equal(intent?.operation, "create_artifact");
    assert.ok(z.fromJSONSchema(CONVERSATION_TASK_INTENT_SCHEMA as any).safeParse(intent).success);
    assert.deepEqual(parseConversationTaskIntent(JSON.parse(JSON.stringify(intent))), intent);
    assert.deepEqual(intent.deliverables, [{ ...output, expectedArtifactCount: 1, targetId: "output-1", surface: "workspace_artifact", action: "create" }]);
    assert.equal(requestedArtifactTargets(intent.deliverables).length, 1);
  });
}

test("independent file families preserve target-specific identities, conversion, edits and multiplicity", () => {
  const selection = { operation: "composite", fileRequests: [
    { ...spreadsheet, action: "modify", targetId: "source" },
    { purpose: "把上传材料分两册转换", action: "transform", kind: "document", format: "pdf", expectedArtifactCount: 2 },
    { ...spreadsheet, purpose: "生成附表" },
  ] };
  const { intent } = resolveTaskIntent(selection, "execute", goal);
  assert.deepEqual(requestedArtifactTargets(intent!.deliverables).map(t => [t.id, t.action]),
    [["source", "modify"], ["output-2.1", "transform"], ["output-2.2", "transform"], ["output-3", "create"]]);
});

for (const [problem, proposal, code, pointer] of [
  ["absent", {}, "MISSING_OUTPUT_FIELD", ""],
  ["null", { ...file, fileRequests: null }, "INVALID_OUTPUT_TYPE", ""],
  ["object", { ...file, fileRequests: spreadsheet }, "INVALID_OUTPUT_TYPE", ""],
  ["oversized", { ...file, fileRequests: Array(9).fill(spreadsheet) }, "OUTPUT_COUNT_OUT_OF_RANGE", ""],
  ["count is rows", { ...file, fileRequests: [{ ...spreadsheet, expectedArtifactCount: 189 }] }, "OUTPUT_COUNT_OUT_OF_RANGE", "/0/expectedArtifactCount"],
  ["missing purpose", { ...file, fileRequests: [{ kind: "spreadsheet", format: null }] }, "MISSING_OUTPUT_FIELD", "/0/purpose"],
  ["string count", { ...file, fileRequests: [{ ...spreadsheet, expectedArtifactCount: "1" }] }, "INVALID_OUTPUT_TYPE", "/0/expectedArtifactCount"],
  ["wrong family", { ...file, fileRequests: [{ ...spreadsheet, kind: "image" }] }, "OUTPUT_CONFLICT", "/0/kind"],
] as const) test("diagnosed delivery boundary: " + problem, () => {
  if (code !== "OUTPUT_CONFLICT" && problem !== "absent") assert.equal(schema.safeParse(proposal).success, false);
  const { intent, diagnostics } = resolveTaskIntent(proposal, "execute", goal);
  assert.equal(intent, undefined);
  assert.equal(diagnostics[0].code, code);
  assert.equal(diagnostics[0].pointer, "/taskIntent/fileRequests" + pointer);
  const candidate = { taskIntent: proposal, effectiveGoal: goal, userConstraints: [{ op: "add", id: "u1" }], timeRequirements: [{ kind: "interval", expression: "上个月", window: { kind: "calendar", unit: "month", count: 1, offset: -1, end: "period_end" } }] };
  const draft = { revision: 1, basis: "input", candidate, diagnostics };
  assert.throws(() => applyResolverFieldEdits(draft, { replacement: { ...candidate, taskIntent: file } }));
  assert.throws(() => applyResolverFieldEdits(draft, { edits: [{ pointer: "/effectiveGoal", value: "其他" }] }));
  const value = pointer === "" ? file.fileRequests : pointer.endsWith("/kind") ? "spreadsheet" : pointer.endsWith("/purpose") ? goal : 1;
  const edits = [{ pointer: diagnostics[0].pointer, value }];
  const merged = applyResolverFieldEdits(draft, { edits }) as typeof candidate;
  assert.deepEqual(merged, { ...candidate, taskIntent: merged.taskIntent });
  assert.ok(resolveTaskIntent(merged.taskIntent, "execute", goal).intent);
  assert.equal("replacement" in resolverCorrectionTool(draft).inputSchema.properties, false);
});

test("work categories preserve requested files independently of conversational presentation", () => {
  for (const [operation, format, kind] of [["lookup", ".txt", "document"], ["analysis", "xlsx", "spreadsheet"]]) {
    const taskIntent = { operation, fileRequests: [{ purpose: goal, kind, format }], conversationOutputs: ["在对话中解释结果"] };
    assert.ok(schema.safeParse(taskIntent).success);
    const { intent, diagnostics } = resolveTaskIntent(taskIntent, "execute", goal);
    assert.deepEqual(diagnostics, []);
    assert.equal(intent?.operation, operation);
    assert.deepEqual(intent?.deliverables.map(d => d.surface), ["workspace_artifact", "conversation"]);
    assert.equal(requestedArtifactTargets(intent!.deliverables).length, 1);
  }
});

for (const operation of ["answer", "lookup", "analysis", "composite"]) test(`${operation} cannot silently default a missing file inventory to conversation`, () => {
  const { intent, diagnostics } = resolveTaskIntent({ operation }, "execute", "按用户确认生成 SVG 路线图");
  assert.equal(intent, undefined);
  assert.deepEqual(diagnostics.map(d => [d.pointer, d.code]), [["/taskIntent/fileRequests", "MISSING_OUTPUT_FIELD"]]);
  assert.equal(schema.safeParse({ operation }).success, false);
  const declared = resolveTaskIntent({ operation, fileRequests: [{ purpose: "已确认的路线图", format: "svg" }] }, "execute", "生成路线图");
  assert.deepEqual(declared.diagnostics, []);
  assert.equal(declared.intent?.operation, operation);
  assert.equal(requestedArtifactTargets(declared.intent!.deliverables)[0]?.format, "svg");
});

test("an independent chat answer can accompany a file without file metadata", () => {
  const candidate = { fileRequests: [spreadsheet], conversationOutputs: ["在聊天中说明数据范围"] };
  const { intent, diagnostics } = resolveTaskIntent(candidate, "execute", goal);
  assert.deepEqual(diagnostics, []);
  assert.equal(intent?.operation, "composite");
  assert.deepEqual(intent?.deliverables.map(d => [d.targetId, d.surface]), [
    ["output-1", "workspace_artifact"], ["answer", "conversation"],
  ]);
});

test("a missing inventory keeps the candidate and exposes the same contract on Chat and Responses", async t => {
  const database = new AppDatabase(":memory:");
  t.after(() => database.close());
  const requests: ModelInvocation[] = [];
  const turns = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database),
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async view => {
      requests.push(view);
      const args = requests.length === 1
        ? { mode: "execute", effectiveGoal: goal, evidenceStrategy: "source_grounded",
            userConstraints: [{ op: "add", id: "u1" }], requiredCapabilityReferences: [], taskIntent: {} }
        : { edits: [{ pointer: "/taskIntent/fileRequests", value: file.fileRequests }] };
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "id-" + requests.length, name: view.tools[0].name, arguments: args }] };
    } }),
    compiledPlan: () => ({ plan: async task => {
      const intent = task.canonicalState.intent.turnResolution!;
      assert.equal(intent.relation, "new_goal");
      assert.deepEqual(intent.userConstraints, [goal]);
      assert.equal(intent.effectiveGoal, goal);
      assert.equal(intent.taskIntent.deliverables[0].format, "xlsx");
      assert.equal(intent.evidenceStrategy, "source_grounded");
      throw new AppError("PLANNING_ERROR", "verified before planning", 422);
    } }),
  });
  await assert.rejects(turns.executeConversation("owner", goal), /verified before planning/);
  assert.equal(requests.length, 2);
  const bodies: any[] = [];
  t.mock.method(globalThis, "fetch", async (url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return Response.json(String(url).includes("responses") ? { status: "completed", output_text: "ok" }
      : { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }] });
  });
  for (const Model of [OpenAICompatibleModel, ResponsesModel]) {
    const adapter = new Model({ baseUrl: "https://fixture.example.test/v1", apiKey: "test", model: "test", ...TEST_MODEL_LIMITS, maxAttempts: 1 });
    for (const view of requests) await adapter.complete({ ...view, promptLayout: "history-prefix-v1" });
    const [initial, correction] = bodies.slice(-2).map(body => (body.tools[0].function ?? body.tools[0]).parameters);
    assert.equal(initial.required.includes("relation"), false);
    assert.deepEqual(initial.properties.taskIntent, RESOLVER_TASK_INTENT_SCHEMA);
    assert.deepEqual(initial.properties.taskIntent.required, ["fileRequests"]);
    assert.equal(initial.properties.taskIntent.properties.fileRequests.minItems, 0);
    assert.equal(initial.properties.taskIntent.anyOf, undefined);
    const fileItem = initial.properties.taskIntent.properties.fileRequests.items;
    assert.deepEqual(fileItem.required, ["purpose", "format"]);
    assert.equal(fileItem.properties.kind.enum.includes("generic_file"), false);
    assert.ok(schema.safeParse({ fileRequests: [{ purpose: "交付文件", format: null }] }).success);
    assert.ok(schema.safeParse({ fileRequests: [{ format: "zip", purpose: "项目压缩包" }] }).success);
    assert.ok(!schema.safeParse({ fileRequests: [{ purpose: "报告", kind: "document" }] }).success);
    assert.ok(schema.safeParse({ fileRequests: [{ purpose: "报告", kind: "document", format: null }] }).success);
    const unspecified = resolveTaskIntent({ fileRequests: [{ purpose: "报告", kind: "document", format: null }] }, "execute", "报告");
    assert.equal(unspecified.intent?.deliverables[0].kind, "document");
    assert.ok(!Object.hasOwn(unspecified.intent!.deliverables[0], "format"));
    const fields = correction.properties.edits.items.properties;
    assert.deepEqual(fields.pointer.enum, ["/taskIntent/fileRequests"]);
    assert.deepEqual(fields.value, initial.properties.taskIntent.properties.fileRequests);
    assert.equal(correction.properties.replacement, undefined);
    assert.equal(correction.properties.expectedRevision, undefined);
    assert.match(JSON.stringify(bodies.at(-1)), /MISSING_OUTPUT_FIELD/);
  }
});


test("a repeated missing inventory is a model contract failure and never requests user confirmation", async t => {
  const database = new AppDatabase(":memory:");
  t.after(() => database.close());
  let calls = 0;
  const turns = new RunService({ decisions: testDecisions, database, skills: new SkillService(database),
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      if (request.tools[0].name === "submit_conversation_turn_correction") {
        calls++;
        const section = request.runtimeContext!.promptSections!.sections.find(section => section.key === "resolver.correction")!;
        const { diagnostics } = JSON.parse(section.content);
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "same-missing-inventory", name: request.tools[0].name,
          arguments: { edits: [{ pointer: diagnostics[0].pointer, value: undefined }] } }] };
      }
      return {
      content: "", finishReason: "tool_calls", toolCalls: [{
        id: "different-" + (++calls), name: conversationDecisionToolName(request),
        arguments: conversationDecisionArguments(request, { relation: "new_goal", mode: "execute", effectiveGoal: goal, evidenceStrategy: "source_grounded",
          taskIntent: {}, requiredCapabilityReferences: [] }),
      }],
      };
    } }),
  });
  const run = await turns.executeConversation("owner", goal).catch(error => turns.get("owner", error.details.runId));
  assert.equal(run.status, "failed");
  assert.equal(calls, 2);
  assert.equal(await turns.currentHumanLoop("owner", run.id), undefined);
  const events = await turns.events("owner", run.id);
  assert.equal(events.some(e => e.type === "planning.started" || e.type === "run.waiting_user"), false);
  assert.deepEqual(events.filter(e => e.type === "conversation.turn.resolution_rejected").map(e => e.data.category),
    ["shape_contract", "shape_contract"]);
});

test("524c52e2: no inferred format enters the admitted targets, even if present in model prose", () => {
  const user = "生成某公司 2026 年 10 月份的供应商结算管理报告";
  for (const item of [{kind:"document", format:"html"}, {kind:"html", format:"html"}, {kind:"html", format:null}, {format:"html"}]) {
    const intent = resolveTaskIntent({ fileRequests: [{ ...item, purpose: user }] }, "execute", goal, { userTexts: [user] }).intent!;
    assert.deepEqual(parseConversationTaskIntent(intent), intent);
    assert.equal(intent.deliverables[0].recommendedFormat, "html");
    const task = understandTask({objective: user + "，生成 HTML", resolvedTaskIntent: intent});
    assert.equal(task.format, undefined);
    assert.equal(task.artifactTargets![0].format, undefined);
    assert.equal(task.artifactTargets![0].kind, item.kind === "document" ? "document" : undefined);
  }
});

test("open file instances preserve identity, action and quantity without inheriting a suggested or input type", () => {
  const purpose = "整理为两个独立文件";
  for (const format of [null, "pdf", "xlsx", "zip"]) {
    const proposal = { fileRequests: [{ purpose, format, action: "transform", expectedArtifactCount: 2 }] };
    const { intent, diagnostics } = resolveTaskIntent(proposal, "execute", purpose, { userTexts: [purpose] });
    assert.deepEqual(diagnostics, []);
    assert.deepEqual(parseConversationTaskIntent(JSON.parse(JSON.stringify(intent))), intent);
    const task = understandTask({ objective: "将 input.docx 转成 PDF", sourceArtifactKind: "document", resolvedTaskIntent: intent });
    assert.equal(task.intent.wantsArtifact, true);
    assert.equal(task.deliverable.kind, undefined);
    assert.equal(task.format, undefined);
    assert.deepEqual(task.artifactTargets, [1, 2].map(i => ({
      id: "output-1." + i, deliveryTargetId: "output-1", purpose, action: "transform",
      surface: "workspace_artifact", terminalRequired: true,
    })));
  }
  const invented = { fileRequests: [{ purpose, format: null, kind: "generic_file" }] };
  assert.equal(schema.safeParse(invented).success, false);
  const rejected = resolveTaskIntent(invented, "execute", purpose);
  assert.equal(rejected.intent, undefined);
  assert.equal(rejected.diagnostics[0].pointer, "/taskIntent/fileRequests/0/kind");
  const draft = { revision: 1, basis: "test", candidate: { taskIntent: invented }, diagnostics: rejected.diagnostics };
  const corrected = applyResolverFieldEdits(draft, { edits: [{ pointer: rejected.diagnostics[0].pointer, remove: true }] });
  assert.deepEqual(corrected, { taskIntent: { fileRequests: [{ purpose, format: null }] } });
});

test("explicit encoding, accepted answer and same-target prior requirement stay binding", () => {
  const proposal = resolveTaskIntent({ fileRequests: [{kind:"document", format:"docx", purpose:"报告", expectedArtifactCount:1}] }, "execute", goal).intent!;
  for (const user of [["请导出 DOCX"], ["生成报告","Word"], ["请提供.docx文件"]]) {
    const intent = groundDeliveryFormats(proposal,user,undefined,{ fileRequests: [{requestQuote: user.at(-1)}] });
    assert.equal(intent.deliverables[0].format,"docx");
    assert.equal(groundDeliveryFormats(proposal,["改期间"],intent).deliverables[0].format,"docx");
  }
  const soft = groundDeliveryFormats(proposal,["生成报告"]);
  assert.equal(groundDeliveryFormats(proposal,["改期间"],soft).deliverables[0].format,undefined);
});

test("resolver schema does not solicit suggested encodings and repairs an unsolicited one by removing only it", () => {
  const taskIntent = { fileRequests: [{ kind: "document", format: "docx", purpose: "报告", recommendedFormat: "html" }] };
  const item = RESOLVER_TASK_INTENT_SCHEMA.properties.fileRequests.items;
  assert.equal(item.additionalProperties, false);
  assert.equal(Object.hasOwn(item.properties, "recommendedFormat"), false);
  assert.equal(z.fromJSONSchema(item as any).safeParse(taskIntent.fileRequests[0]).success, false);
  const { diagnostics } = resolveTaskIntent(taskIntent, "execute", goal);
  assert.deepEqual(diagnostics.map(d => [d.pointer, d.code]), [["/taskIntent/fileRequests/0/recommendedFormat", "UNKNOWN_OUTPUT_FIELD"]]);
  const corrected = applyResolverFieldEdits({ revision: 1, basis: "test", candidate: { taskIntent }, diagnostics },
    { edits: [{ pointer: diagnostics[0].pointer, remove: true }] }) as { taskIntent: unknown };
  const { intent } = resolveTaskIntent(corrected.taskIntent, "execute", goal);
  const explicit = groundDeliveryFormats(intent!, ["交付 Word 报告"], undefined, { fileRequests: [{requestQuote: "交付 Word 报告"}] }).deliverables[0];
  assert.equal(explicit.format, "docx");
  assert.equal(explicit.recommendedFormat, undefined);
  const advisory = groundDeliveryFormats(intent!, ["生成报告"]).deliverables[0];
  assert.equal(advisory.format, undefined);
  assert.equal(advisory.recommendedFormat, "docx");
});


test("a failed prior request stays historical; a workbook analysis reads its submitted source and replies in chat", async t => {
  const root = await mkdtemp(join(tmpdir(), "resolver-workbook-contract-"));
  const db = new AppDatabase(":memory:");
  t.after(async () => { await db.close(); await rm(root, { recursive: true, force: true }); });
  const old = "Read the example.com page";
  const current = "分析附件中的绩效评分，直接回复。";
  let resolverCalls = 0;
  let analysisLookedUp = false;
  const runs = new RunService({ decisions: testDecisions, database: db, workspaceRoot: root, skills: new SkillService(db),
    assessorFactory: approvingTestAssessor,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      const call = (name: string, args: unknown) => ({ content: "", finishReason: "tool_calls" as const,
        toolCalls: [{ id: name, name, arguments: args }] });
      if (request.runId.startsWith("conversation-turn:")) {
        const latest = request.messages.findLast(m => m.role === "user")!.content;
        if (latest === old) return call(conversationDecisionToolName(request), conversationDecisionArguments(request, { mode: "execute", effectiveGoal: old,
          evidenceStrategy: "source_grounded", requiredCapabilityReferences: [], taskIntent: {} }));
        if (request.tools[0].name === "submit_conversation_turn_correction" && latest.includes(old)) {
          return call(conversationDecisionToolName(request), conversationDecisionArguments(request, { mode: "execute", effectiveGoal: old,
            evidenceStrategy: "source_grounded", requiredCapabilityReferences: [], taskIntent: {} }));
        }
        resolverCalls += 1;
        const history = request.messages.find(m => m.content.includes(old));
        assert.match(history?.content ?? "", /Historical request, Run status: failed/);
        assert.match(latest, /绩效评分/);
        return call(conversationDecisionToolName(request), conversationDecisionArguments(request, { mode: "reply", relation: "new_goal", inputs: [{ id: upload.id }], effectiveGoal: current,
          evidenceStrategy: "source_grounded", requiredCapabilityReferences: [], taskIntent: { fileRequests: [], operation: "analysis" } }));
      }
      if (request.tools.some(tool => tool.name === "read_source") && !analysisLookedUp) {
        analysisLookedUp = true;
        return call("read_source", {});
      }
      assert.ok(request.messages.some(m => m.role === "tool" && m.content.includes("89")));
      return { content: "附件中可核对的评分为 89 分。", finishReason: "stop", toolCalls: [] };
    } }),
  });
  const prior = await runs.executeConversation("owner", old).catch(error => runs.get("owner", error.details.runId));
  assert.equal(prior.status, "failed");
  const upload = await runs.uploadSource("owner", { originalName: "scores.xlsx", content: await scores() });
  const result = await runs.executeConversation("owner", current, { conversationId: prior.conversationId, sourceIds: [upload.id] });
  assert.equal(result.status, "completed");
  assert.match(result.output ?? "", /89/);
  assert.equal(resolverCalls, 1);
  assert.equal(analysisLookedUp, true);
  const events = await runs.events("owner", result.id);
  const resolution = events.find(e => e.type === "conversation.turn.resolved")?.data;
  assert.equal(resolution?.effectiveGoal, current);
  assert.equal((resolution?.taskIntent as { deliverables: { surface: string }[] }).deliverables[0].surface, "conversation");
  assert.equal(events.some(e => e.type === "conversation.turn.resolution_rejected"), false);
});

test("file actions derive the operation while preserving explicit files and inline outputs", () => {
  for (const action of ["create", "transform"] as const) {
    const item = { action, format: "json", purpose: "交付要求的数据文件" };
    const { intent } = resolveTaskIntent({ fileRequests: [item] }, "execute", item.purpose);
    assert.equal(intent?.operation, action + "_artifact");
    assert.equal(intent?.deliverables[0].surface, "workspace_artifact");
    assert.equal(intent?.deliverables[0].action, action);
    assert.equal(resolveTaskIntent({ fileRequests: [item] }, "reply", item.purpose).intent, undefined);
    const inline = { operation: action + "_artifact", fileRequests: [], conversationOutputs: ["列出摘要"] };
    const { diagnostics } = resolveTaskIntent(inline, "reply", "列出摘要");
    assert.deepEqual(diagnostics.map(d => d.pointer), ["/taskIntent/operation"]);
    const corrected = applyResolverFieldEdits({ revision: 1, basis: "current", candidate: { taskIntent: inline }, diagnostics },
      { edits: [{ pointer: "/taskIntent/operation", remove: true }] }) as { taskIntent: unknown };
    assert.equal(resolveTaskIntent(corrected.taskIntent, "reply", "列出摘要").intent?.operation, "answer");
  }
});

test("Resolver declares file actions only once; persisted file operations stay readable", () => {
  for (const [action, operation] of [["create", "create_artifact"], ["transform", "transform_artifact"], ["modify", "transform_artifact"]]) {
    const task = { fileRequests: [{ ...spreadsheet, action }], conversationOutputs: [] };
    assert.ok(schema.safeParse(task).success);
    assert.equal(schema.safeParse({ ...task, operation }).success, false);
    const { intent, diagnostics } = resolveTaskIntent(task, "execute", goal);
    assert.deepEqual(diagnostics, []);
    assert.equal(intent?.operation, operation);
    assert.deepEqual(parseConversationTaskIntent(intent), intent);
    assert.equal(intent?.deliverables.length, 1);
    assert.equal(intent?.deliverables[0].action, action);
    assert.equal(resolveTaskIntent({ ...task, operation }, "execute", goal).intent, undefined);
  }
  assert.equal(resolveTaskIntent({ fileRequests: [], conversationOutputs: [] }, "reply", goal)
    .intent?.deliverables[0].surface, "conversation");
});

test("conditional delivery is host-scoped, explicit, and cannot weaken a fixed output", () => {
  const purpose = "交付核对报告";
  const resolve = (fields: object, conditionalDelivery = true, prior?: ReturnType<typeof resolveTaskIntent>["intent"]) =>
    resolveTaskIntent({ fileRequests: [{ purpose, format: null, ...fields }] }, "execute", purpose, { userTexts: [purpose], conditionalDelivery, prior });
  const conditional = resolve({ ifMatches: true });
  assert.deepEqual(conditional.diagnostics, []);
  assert.equal(conditional.intent?.deliverables[0]?.ifMatches, true);
  const unconditional = resolve({ ifMatches: false });
  assert.deepEqual(unconditional.diagnostics, []);
  assert.equal(unconditional.intent?.deliverables[0]?.ifMatches, undefined);
  assert.deepEqual(resolve({}, false).intent, unconditional.intent);
  assert.ok(resolve({ ifMatches: true }, false).diagnostics.length);
  assert.ok(resolve({}).diagnostics.length);
  assert.ok(resolve({ ifMatches: true }, true, unconditional.intent).diagnostics.length);
  for (const fixed of [{ format: "xlsx" }, { kind: "document" }, { expectedArtifactCount: 2 }, { action: "modify" }, { action: "transform" }])
    assert.ok(resolve({ ifMatches: true, ...fixed }).diagnostics.length);
});
