import assert from "node:assert/strict";
import test from "node:test";
import { AppDatabase } from "../src/storage/database.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { AppError } from "../src/shared/errors.ts";
import { methodGroundingDiagnostics, METHOD_CONFIRMATION_SCHEMA, RESOLVER_METHODS_SCHEMA } from "../src/runtime/resolver-methods.ts";
import { duplicateFileDiagnostics, resolveTaskIntent } from "../src/runtime/conversation-task-intent.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import type { ModelInvocation } from "../src/runtime/contracts.ts";
import { TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

const goal = "把结果生成一份分析报告文件，docx 格式";
const file = { deliverables: [{ purpose: "分析报告", kind: "document", format: "docx" }] };
const source = { kind: "tool_source", reference: "docx" } as const;
const selection = { mode: "execute", effectiveGoal: goal, evidenceStrategy: "source_grounded", taskIntent: file };

test("24493dde: repair only the mistaken provider before canonical state, leaving format and Skill choice to Plan", async t => {
  const database = new AppDatabase(":memory:");
  t.after(() => database.close());
  const skills = new SkillService(database);
  const candidate = await skills.create("owner", { name: "docx", description: "文档生成", instructions: "制作文档" });
  const requests: ModelInvocation[] = [];
  const service = new RunService({ database, skills,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      requests.push(request);
      const args = requests.length === 1 ? { ...selection, requiredCapabilityReferences: [{ ...source, instructionQuote: goal }] }
        : { edits: [{ pointer: "/requiredCapabilityReferences/0", remove: true }] };
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: String(requests.length), name: request.tools[0].name, arguments: args }] };
    } }),
    plannerFactory: () => ({ plan: async task => {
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
  assert.equal(review.taskIntent.deliverables[0].format, "docx");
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
    assert.equal("instructionQuote" in initial.properties.requiredCapabilityReferences.items.properties, false);
    assert.deepEqual(remove.properties.pointer.enum, ["/requiredCapabilityReferences/0"]);
    assert.deepEqual(remove.properties.remove.enum, [true]);
  }
});

test("normalized duplicate deliveries and the mistaken method are corrected together", async t => {
  const database = new AppDatabase(":memory:");
  t.after(() => database.close());
  let calls = 0;
  const taskIntent = { deliverables: [{ purpose: "分析报告", format: "docx" }, ...file.deliverables] };
  const service = new RunService({ database, skills: new SkillService(database),
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      calls++;
      const args = calls === 1 ? { ...selection, taskIntent, requiredCapabilityReferences: [source] }
        : { edits: ["/taskIntent/deliverables/1", "/requiredCapabilityReferences/0"].map(pointer => ({ pointer, remove: true })) };
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: String(calls), name: request.tools[0].name, arguments: args }] };
    } }),
    plannerFactory: () => ({ plan: async task => {
      assert.equal(Object.keys(task.canonicalState.targets).length, 1);
      assert.deepEqual(task.canonicalState.intent.requiredToolSourceIds, []);
      throw new AppError("PLANNING_ERROR", "verified single report", 422);
    } }),
  });
  await assert.rejects(service.executeConversation("owner", goal), /verified single report/);
  assert.equal(calls, 2);
  for (const extra of [{ purpose: "附件" }, { format: "pdf" }, { expectedArtifactCount: 2 }, { targetId: "other-period" }]) {
    const proposal = { deliverables: [...file.deliverables, { ...file.deliverables[0], ...extra }] };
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
  const service = new RunService({ database, skills, modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async () => ({
    content: "", finishReason: "tool_calls", toolCalls: [++calls === 1
      ? { id: "1", name: "resolve_conversation_turn", arguments: { ...selection, effectiveGoal: input, requiredCapabilityReferences: [{ ...source, kind: "skill" }] } }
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
  const service = new RunService({ database, skills: new SkillService(database),
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      calls++;
      const args = calls === 1 ? { ...selection, effectiveGoal: input, requiredCapabilityReferences: [source],
        taskIntent: { deliverables: [{ purpose: "分析报告" }] } }
        : { edits: [calls === 2 ? { pointer: "/requiredCapabilityReferences/0", value: { ...source, instructionQuote } }
          : { pointer: "/taskIntent/deliverables/0", value: file.deliverables[0] }] };
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: String(calls), name: request.tools[0].name, arguments: args }] };
    } }),
  });
  const run = await service.executeConversation("owner", input);
  assert.equal(calls, 3);
  const events = await service.events("owner", run.id);
  assert.deepEqual(events.find(e => e.type === "planning.capability.unavailable")?.data.missingCapabilities, [source]);
});

test("an encoding proposed only as a method can be moved back to the file in one edit", () => {
  for (const file of [{ purpose: "报告" }, { purpose: "报告", kind: "document" }]) {
    const proposal = { deliverables: [file] };
    const { intent, diagnostics } = resolveTaskIntent(proposal, "execute", goal);
    const issues = methodGroundingDiagnostics([source], intent, [goal], [], [], proposal);
    assert.deepEqual([...diagnostics, ...issues].map(d => d.pointer), ["/taskIntent/deliverables/0", "/requiredCapabilityReferences/0"]);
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
    const intent = resolveTaskIntent({ deliverables: [{ purpose: "输出", format }] }, "execute", goal).intent!;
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
