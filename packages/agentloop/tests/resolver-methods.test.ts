import { conversationDecisionArguments } from "./runtime-test-helpers.ts";
import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import assert from "node:assert/strict";
import { conversationDecisionToolName } from "./runtime-test-helpers.ts";
import test from "node:test";
import { AppDatabase } from "../src/storage/database.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { bindConversationChoice, conversationTurnTool } from "../src/runtime/resolver-binding.ts";
import { applyResolverFieldEdits, resolverCorrectionTool } from "../src/runtime/resolver-edits.ts";
import { decideConversationWork } from "../src/runtime/conversation-resolution.ts";
import { catalogContext } from "./fixtures/resolver-catalog.ts";
import { AppError } from "../src/shared/errors.ts";
import { methodGroundingDiagnostics, METHOD_CONFIRMATION_SCHEMA, RESOLVER_METHODS_SCHEMA } from "../src/runtime/resolver-methods.ts";
import { duplicateFileDiagnostics, resolveTaskIntent } from "../src/runtime/conversation-task-intent.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import type { ModelInvocation } from "../src/runtime/contracts.ts";
import { TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

const goal = "把结果生成一份分析报告文件，docx 格式";
const file = { fileRequests: [{ purpose: "分析报告", requestQuote: goal, kind: "document", format: "docx" }] };
const source = { kind: "tool_source", reference: "docx" } as const;
const selection = { mode: "execute", effectiveGoal: goal, evidenceStrategy: "source_grounded", taskIntent: file };

for (const explicit of [false, true]) test("8ffeda78: a catalog method and its optional outputs share no user authority, explicit files survive (" + explicit + ")", async t => {
  const database = new AppDatabase(":memory:");
  t.after(() => database.close());
  const skills = new SkillService(database);
  await skills.create("owner", { name: "itinerary", description: "行程规划，可提供手册和矢量图", instructions: "规划行程" });
  const input = "我想从上海去甘肃兰州自驾，你帮我规划路线" + (explicit ? "，另交付 PDF 路书" : "");
  const requests: ModelInvocation[] = [];
  const service = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      requests.push(request);
      const args = { ...selection, effectiveGoal: input,
        requiredCapabilityReferences: [{ kind: "skill", reference: "itinerary" }],
        taskIntent: { operation: "composite", fileRequests: explicit
          ? [{ purpose: "路书", requestQuote: "另交付 PDF 路书", format: "pdf" }] : [] } };
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: String(requests.length), name: request.tools[0].name, arguments: args }] };
    } }),
    compiledPlan: () => ({ plan: async task => {
      assert.equal(task.canonicalState.intent.turnResolution?.effectiveGoal, input);
      assert.deepEqual(task.canonicalState.intent.turnResolution?.requiredCapabilityReferences, []);
      assert.ok(task.availableSkills.some(s => s.name === "itinerary"));
      assert.deepEqual(task.explicitlyRequiredSkillIds, []);
      assert.deepEqual(Object.values(task.canonicalState.targets).map(t => t.format ?? t.surface), explicit ? ["pdf"] : ["conversation"]);
      throw new AppError("PLANNING_ERROR", "verified inventory", 422);
    } }),
  });
  t.after(() => service.closeRunEvents());
  await assert.rejects(service.executeConversation("owner", input), /verified inventory/);
  assert.equal(requests.length, 1, "no second decision for an unsupported catalog claim");
  assert.doesNotMatch(requests[0].runtimeContext!.content, /itinerary/);
});

test("24493dde: repair only the mistaken provider before canonical state, leaving format and Skill choice to Plan", async t => {
  const database = new AppDatabase(":memory:");
  t.after(() => database.close());
  const skills = new SkillService(database);
  const candidate = await skills.create("owner", { name: "docx", description: "文档生成", instructions: "制作文档" });
  const requests: ModelInvocation[] = [];
  const service = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      requests.push(request);
      const args = requests.length === 1 ? { ...selection, requiredCapabilityReferences: [source] }
        : { edits: [{ pointer: "/requiredCapabilityReferences/0", remove: true }] };
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: String(requests.length), name: request.tools[0].name, arguments: args }] };
    } }),
    compiledPlan: () => ({ plan: async task => {
      const { intent } = task.canonicalState;
      assert.deepEqual(intent.requiredToolSourceIds, []);
      assert.deepEqual(intent.turnResolution?.requiredCapabilityReferences, []);
      assert.equal(intent.turnResolution?.taskIntent.deliverables[0].format, "docx");
      assert.equal(intent.turnResolution?.evidenceStrategy, "source_grounded");
      assert.deepEqual(task.explicitlyRequiredSkillIds, []);
      assert.ok(task.availableSkills.some(skill => skill.id === candidate.id));
      throw new AppError("PLANNING_ERROR", "verified method selection boundary", 422);
    } }),
  });
  await assert.rejects(service.executeConversation("owner", goal), /verified method selection boundary/);
  assert.deepEqual(requests.map(view => view.tools[0].name), ["resolve_conversation_turn", "submit_conversation_turn_correction"]);
  assert.match(requests[0].runtimeContext!.content, /"availableSkills"/);
  assert.doesNotMatch(requests[1].runtimeContext!.content, /"availableSkills"|"availableTools"|"runtimeCapabilityInventories"/);
  const correction = requests[1].runtimeContext!.promptSections!.sections.find(s => s.key === "resolver.correction")!;
  const { candidate: review } = JSON.parse(correction.content);
  assert.deepEqual(review.requiredCapabilityReferences, [{ reference: "docx" }]);
  assert.equal(review.taskIntent.fileRequests[0].format, "docx");
  assert.equal(review.effectiveGoal, undefined);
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
    assert.deepEqual(initial.properties.requiredCapabilityReferences, RESOLVER_METHODS_SCHEMA);
    assert.equal(repair.properties.replacement, undefined);
    const [replace, remove] = repair.properties.edits.items.anyOf;
    assert.deepEqual(replace.properties.value, METHOD_CONFIRMATION_SCHEMA);
    assert.equal("instructionQuote" in initial.properties.requiredCapabilityReferences.items.properties, true);
    assert.deepEqual(remove.properties.pointer.enum, ["/requiredCapabilityReferences/0"]);
    assert.deepEqual(remove.properties.remove.enum, [true]);
  }
});

test("normalized duplicate deliveries and the mistaken method are corrected together", async t => {
  const database = new AppDatabase(":memory:");
  t.after(() => database.close());
  let calls = 0;
  const taskIntent = { fileRequests: [{ purpose: "分析报告", requestQuote: goal, format: "docx" }, ...file.fileRequests] };
  const service = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database),
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      calls++;
      const args = calls === 1 ? { ...selection, taskIntent, requiredCapabilityReferences: [source] }
        : { edits: ["/taskIntent/fileRequests/1", "/requiredCapabilityReferences/0"].map(pointer => ({ pointer, remove: true })) };
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: String(calls), name: request.tools[0].name, arguments: conversationDecisionArguments(request, args) }] };
    } }),
    compiledPlan: () => ({ plan: async task => {
      assert.equal(Object.keys(task.canonicalState.targets).length, 1);
      assert.deepEqual(task.canonicalState.intent.requiredToolSourceIds, []);
      throw new AppError("PLANNING_ERROR", "verified single report", 422);
    } }),
  });
  await assert.rejects(service.executeConversation("owner", goal), /verified single report/);
  assert.equal(calls, 2);
  for (const extra of [{ purpose: "附件" }, { format: "pdf" }, { expectedArtifactCount: 2 }, { targetId: "other-period" }]) {
    const proposal = { fileRequests: [...file.fileRequests, { ...file.fileRequests[0], ...extra }] };
    const task = resolveTaskIntent(proposal, "execute", goal).intent!;
    assert.deepEqual(duplicateFileDiagnostics(task, proposal), []);
  }
});

test("a user-mandated unavailable source remains mandatory even when a namesake Skill exists", async t => {
  const database = new AppDatabase(":memory:");
  t.after(() => database.close());
  const skills = new SkillService(database);
  await skills.create("owner", { name: "docx", description: "文档生成", instructions: "制作文档" });
  const instructionQuote = "必须通过 docx 服务";
  const input = instructionQuote + "生成 docx 文件";
  let calls = 0;
  const service = new RunService({ decisions: testDecisions, database, skills, modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => ({
    content: "", finishReason: "tool_calls", toolCalls: [++calls === 1
      ? { id: "1", name: conversationDecisionToolName(request), arguments: conversationDecisionArguments(request, { ...selection, effectiveGoal: input, taskIntent: { fileRequests: [{ ...file.fileRequests[0], requestQuote: "生成 docx 文件" }] }, requiredCapabilityReferences: [{ ...source, kind: "skill" }] }) }
      : { id: "2", name: "submit_conversation_turn_correction", arguments: {
          edits: [{ pointer: "/requiredCapabilityReferences/0", value: { ...source, instructionQuote } }],
        } }],
  }) }) });
  const run = await service.executeConversation("owner", input);
  assert.equal(calls, 2);
  const events = await service.events("owner", run.id);
  assert.deepEqual(events.find(e => e.type === "planning.capability.unavailable")?.data.missingCapabilities, [source]);
  assert.equal(run.status, "failed");
});

test("a confirmed method survives a later repair of the file entry", async t => {
  const database = new AppDatabase(":memory:");
  t.after(() => database.close());
  const instructionQuote = "使用 docx 服务";
  const input = instructionQuote + "创建 docx 文件";
  let calls = 0;
  const service = new RunService({ decisions: testDecisions, database, skills: new SkillService(database),
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      calls++;
      const args = calls === 1 ? { ...selection, effectiveGoal: input, requiredCapabilityReferences: [source],
        taskIntent: { fileRequests: [{ purpose: "分析报告" }] } }
        : { edits: [calls === 2 ? { pointer: "/requiredCapabilityReferences/0", value: { ...source, instructionQuote } }
          : { pointer: "/taskIntent/fileRequests/0", value: { ...file.fileRequests[0], requestQuote: "创建 docx 文件" } }] };
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: String(calls), name: request.tools[0].name, arguments: conversationDecisionArguments(request, args) }] };
    } }),
  });
  const run = await service.executeConversation("owner", input);
  assert.equal(calls, 3);
  const events = await service.events("owner", run.id);
  assert.deepEqual(events.find(e => e.type === "planning.capability.unavailable")?.data.missingCapabilities, [source]);
});

test("92b4f475: repeating the only format mention cannot establish a separate workflow instruction", () => {
  const intent = resolveTaskIntent(file, "execute", goal).intent!;
  const ref = { kind: "skill", reference: "docx" } as const;
  for (const instructionQuote of ["docx 格式", goal, "文件，docx"]) {
    assert.ok(methodGroundingDiagnostics([ref], intent, [goal], [], [{ ...ref, instructionQuote }])
      .some(d => d.code === "METHOD_ROLE_CONFLICT"));
  }
  const instructionQuote = "必须使用 docx Skill";
  assert.deepEqual(methodGroundingDiagnostics([ref], intent, [instructionQuote + " 生成 docx 格式"], [], [{ ...ref, instructionQuote }]), []);
});

test("one occurrence cannot authorize two decisions, regardless of name, language or role words", () => {
  for (const [format, instructionQuote] of [["docx", "必须使用 docx Skill"], ["svg", "Employer svg"], ["md", "Use the md service"]]) {
    const ref = { kind: "skill", reference: format } as const;
    const proposal = { fileRequests: [{ purpose: "report", format }] };
    const intent = resolveTaskIntent(proposal, "execute", instructionQuote).intent!;
    const confirmation = [{ ...ref, instructionQuote }];
    const issues = methodGroundingDiagnostics([ref], intent, [instructionQuote], [], confirmation, proposal);
    assert.deepEqual(issues.map(d => d.pointer), ["/taskIntent/fileRequests/0", "/requiredCapabilityReferences/0"]);
    const open = { fileRequests: [{ purpose: "report", kind: intent.deliverables[0].kind, format: null }] };
    const revised = resolveTaskIntent(open, "execute", instructionQuote).intent!;
    assert.ok(revised);
    assert.deepEqual(methodGroundingDiagnostics([ref], revised, [instructionQuote], [], confirmation, open), []);
    assert.deepEqual(methodGroundingDiagnostics([ref], intent, [instructionQuote + " / " + format], [], confirmation, proposal), []);
  }
});

test("an encoding proposed only as a method can be moved back to the file in one edit", () => {
  for (const file of [{ purpose: "报告" }, { purpose: "报告", kind: "document" }]) {
    const proposal = { fileRequests: [file] };
    const { intent, diagnostics } = resolveTaskIntent(proposal, "execute", goal);
    const issues = methodGroundingDiagnostics([source], intent, [goal], [], [], proposal);
    assert.deepEqual([...diagnostics, ...issues].map(d => d.pointer), ["/taskIntent/fileRequests/0", "/requiredCapabilityReferences/0"]);
    const other = { kind: "skill", reference: "writer-service" } as const;
    assert.deepEqual(methodGroundingDiagnostics([other], intent, ["Use writer-service"], [], [], proposal), []);
  }
});

test("a name in multiple method categories needs disambiguation even without a declared encoding", () => {
  const provider = { kind: "tool_source", reference: "archive" } as const;
  const skill = { kind: "skill", reference: "archive" } as const;
  const quote = "Use the archive service";
  const entries = [provider, skill];
  const errors = methodGroundingDiagnostics(entries, undefined, [quote], [], [{ ...provider, instructionQuote: quote }]);
  assert.deepEqual(errors.map(issue => issue.pointer), ["/requiredCapabilityReferences/1"]);
  assert.equal(errors[0].code, "METHOD_ROLE_CONFLICT");
});

test("grounding uses canonical format families, the selected goal and exact accepted user text, retaining raw indices", () => {
  for (const [format, reference] of [[".md", "Markdown"], ["svg", "SVG"], ["docx", "Word"]]) {
    const intent = resolveTaskIntent({ fileRequests: [{ purpose: "输出", format }] }, "execute", goal).intent!;
    assert.ok(intent);
    for (const kind of ["tool_source", "skill", "tool"] as const) {
      const ref = { kind, reference };
      const input = "输出 " + reference;
      const directive = "必须使用 " + reference + " 服务";
      const prior = { kind: "skill", reference: "chosen" } as const;
      for (const instructionQuote of [undefined, reference, directive, input + directive]) {
        const diagnostics = methodGroundingDiagnostics([prior, prior, ref], intent, [input], [prior], [{ ...ref, instructionQuote }]);
        assert.deepEqual(diagnostics.map(d => d.pointer), ["/requiredCapabilityReferences/2"]);
      }
      assert.equal(methodGroundingDiagnostics([ref], intent, [input], [])[0].code, "METHOD_ROLE_CONFLICT");
      assert.deepEqual(methodGroundingDiagnostics([ref], intent, [input, directive], [], [{ ...ref, instructionQuote: directive }]), []);
      assert.deepEqual(methodGroundingDiagnostics([ref], intent, ["继续"], [ref]), []);
    }
  }
});

for (const [subject, repair] of [["季度检测报告", false], ["月度设备报告", true]] as const) {
  test("An open-format family is one user obligation, independent of workflow members: " + subject, async t => {
    const database = new AppDatabase(":memory:");
    t.after(() => database.close());
    const input = "生成甲机构的" + subject;
    const goal = input + "（汇总）";
    const file = { purpose: subject, requestQuote: input, kind: "document", format: null };
    let calls = 0;
    const service = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        calls++;
        if (calls === 2) assert.doesNotMatch(JSON.stringify(request.tools), /\/effectiveGoal/);
        const args = calls === 1 ? { mode: "execute", effectiveGoal: goal, taskIntent: { fileRequests: [
          repair ? { ...file, requestQuote: goal } : file] } }
          : { edits: [{ pointer: "/taskIntent/fileRequests/0/requestQuote", value: input }] };
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: String(calls), name: request.tools[0].name, arguments: args }] };
      } }),
      compiledPlan: () => ({ plan: async task => {
        const targets = Object.values(task.canonicalState.targets);
        assert.deepEqual(targets.map(t => [t.expectedCount, t.format]), [[1, undefined]]);
        assert.equal(task.canonicalState.intent.turnResolution?.effectiveGoal, goal);
        throw new AppError("PLANNING_ERROR", "verified family", 422);
      } }),
    });
    t.after(() => service.closeRunEvents());
    await assert.rejects(service.executeConversation("owner", input), /verified family/);
    assert.equal(calls, repair ? 2 : 1);
  });
}

test("567bfcbc: both recorded method claims bind in one turn and the catalog stays a planning choice", async t => {
  const input = "帮我规划从上海到台州临海紫阳街的行车路线";
  const history = [{ role: "user" as const, content: "拆分后重新合并文件" }];
  const context = catalogContext();
  context.availableSkills = [{ ...context.availableSkills![0], id: "discovered:drive-planner",
    name: "drive-planner", description: "规划自驾行程，可绘制路线图" }];
  const requests: ModelInvocation[] = [];
  const reference = { kind: "skill", reference: "drive-planner" };
  for (const claim of [{ ...reference, instructionQuote: input }, reference]) {
    const submitted = { catalogNeeds: { skills: true }, effectiveGoal: input, evidenceStrategy: "source_grounded",
      mode: "execute", relation: "new_goal", inputs: [], taskIntent: { operation: "composite", fileRequests: [] },
      requiredCapabilityReferences: [claim] };
    const decision = await decideConversationWork(testDecisions, { completeWithRequestTelemetry: async request => {
      requests.push(request);
      assert.equal(request.tools[0].name, "resolve_conversation_turn");
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "turn", name: request.tools[0].name, arguments: submitted }] };
    } }, async event => { assert.notEqual(event.type, "conversation.turn.resolution_rejected"); }, input, history, context);
    assert.deepEqual(decision.resolution.requiredCapabilityReferences, []);
    assert.equal(decision.resolution.source, "model_guarded");
    assert.equal(decision.resolution.mode, "execute");
    assert.deepEqual(decision.resolution.catalogNeeds, submitted.catalogNeeds);
    assert.deepEqual(submitted.requiredCapabilityReferences, [claim]);
    assert.deepEqual(decision.resolution.taskIntent.deliverables.map(item => item.surface), ["conversation"]);
  }
  assert.equal(requests.length, 2);
  const bodies: any[] = [];
  t.mock.method(globalThis, "fetch", async (url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return Response.json(String(url).includes("responses") ? { status: "completed", output_text: "ok" }
      : { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }] });
  });
  for (const Model of [OpenAICompatibleModel, ResponsesModel]) {
    const adapter = new Model({ baseUrl: "https://fixture.example.test/v1", apiKey: "test", model: "test",
      ...TEST_MODEL_LIMITS, maxAttempts: 1, promptLayout: "history-prefix-v2" });
    await adapter.complete(requests[0]);
    const wire = JSON.stringify(bodies.at(-1));
    assert.match(wire, /规划自驾行程/);
    assert.doesNotMatch(wire, /drive-planner/);
  }
});

test("binding keeps user-named unavailable and accepted methods, excluding other catalog claims by index", () => {
  const context = catalogContext();
  context.humanLoopAnswers = [{ responseId: "r", requestId: "q", requestRevision: 1, createdAt: 2, eventSeq: 1,
    origin: "planner", resumeMode: "replan_step", question: { kind: "selection", title: "选择", prompt: "Use unselected?", responseType: "select" },
    value: "chosen", selectedOptions: [{ id: "chosen", label: "Use selected-tool" }] }];
  const retained = [{ kind: "tool_source", reference: "absent-provider" }, { kind: "tool", reference: "selected-tool" }];
  const submitted = { mode: "reply", effectiveGoal: "说明", taskIntent: { operation: "answer", fileRequests: [] },
    requiredCapabilityReferences: [{ kind: "skill", reference: "fixture-0" }, retained[0],
      { kind: "tool_source", reference: "unselected" }, retained[1]] };
  const result = bindConversationChoice(submitted, context, "Use absent-provider", false);
  assert.ok(result.valid);
  assert.deepEqual(result.resolution.requiredCapabilityReferences, retained);
  assert.equal(result.resolution.mode, "reply");
  assert.equal(result.resolution.taskIntent.requiresExecution, false);
  assert.equal(submitted.requiredCapabilityReferences.length, 4);
});

test("mixed conflicts expose removal only for an ungrounded name and retain genuine role choices", () => {
  const context = catalogContext();
  const candidate = { ...selection, requiredCapabilityReferences: [{ kind: "skill", reference: "fixture-0" }, source] };
  const result = bindConversationChoice(candidate, context, goal, false);
  assert.ok(!result.valid && result.fieldDiagnostics);
  const checkpoint = { revision: 1, basis: "test", candidate, diagnostics: result.fieldDiagnostics };
  assert.deepEqual(checkpoint.diagnostics.map(item => item.code), ["UNGROUNDED_METHOD", "METHOD_ROLE_CONFLICT"]);
  const tool = resolverCorrectionTool(checkpoint, conversationTurnTool(context).inputSchema);
  const [remove, role] = (tool.inputSchema as any).properties.edits.items.anyOf;
  assert.deepEqual(remove.required, ["pointer", "remove"]);
  assert.equal(remove.properties.value, undefined);
  assert.deepEqual(role.anyOf[0].properties.value, METHOD_CONFIRMATION_SCHEMA);
  const pointer = "/requiredCapabilityReferences/0";
  for (const edit of [{ pointer, value: candidate.requiredCapabilityReferences[0] },
    { pointer: "/requiredCapabilityReferences", value: [source] }]) {
    assert.throws(() => applyResolverFieldEdits(checkpoint, { edits: [edit] }), /Remove/);
  }
  const edited = applyResolverFieldEdits(checkpoint, { edits: [{ pointer, remove: true },
    { pointer: "/requiredCapabilityReferences/1", remove: true }] });
  assert.deepEqual(edited, { ...selection, requiredCapabilityReferences: [] });
});

test("opening work derives execution from retained mandates or an independent method choice", async () => {
  for (const choice of ["none", "selected", "required"]) {
    const context = catalogContext();
    const selected = choice === "selected" ? ["archive.lookup"] : [];
    const claim = { kind: "tool_source", reference: "archive" };
    const result = await decideConversationWork(testDecisions, { completeWithRequestTelemetry: async request => {
      assert.equal(request.tools[0].name, "submit_first_decision");
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "work", name: request.tools[0].name, arguments: {
        taskIntent: { operation: "answer", fileRequests: [] }, requiredCapabilityReferences: [{ ...claim, instructionQuote: "Use archive" }],
        skillIds: [], capabilityIds: selected,
      } }] };
    } }, async () => {}, choice === "required" ? "Use archive" : "Explain the results", [], context);
    assert.equal(result.resolution.mode, choice === "none" ? "reply" : "execute");
    assert.deepEqual(result.resolution.requiredCapabilityReferences, choice === "required" ? [claim] : []);
    assert.deepEqual(result.opening?.methods?.capabilityIds, selected);
  }
});
