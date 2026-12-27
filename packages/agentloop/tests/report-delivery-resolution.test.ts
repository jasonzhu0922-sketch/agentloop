import { conversationDecisionArguments } from "./runtime-test-helpers.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { AppDatabase } from "../src/storage/database.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { conversationTurnTool, bindConversationChoice } from "../src/runtime/resolver-binding.ts";
import { resolveTaskIntent } from "../src/runtime/conversation-task-intent.ts";
import { createRuntimeClock } from "../src/runtime/runtime-clock.ts";
import { reportPdf } from "./fixtures/turn-uploads.ts";
import { CanonicalRunStateRepository } from "../src/runtime/canonical-run-state-repository.ts";
import { PlanRepository } from "../src/planning/plan-repository.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { conversationDecisionToolName, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";
import type { ModelResponse } from "../src/runtime/contracts.ts";

const call = (name: string, args: unknown): ModelResponse => ({ content: "", finishReason: "tool_calls",
  toolCalls: [{ id: crypto.randomUUID(), name, arguments: args }] });
const report = "# 本月提示报告\n共 8 条记录。\n";
const path = "outputs/report.md";
const file = { targetId: "report", purpose: "本月提示报告", format: "md" };
const correction = (request: any) => JSON.parse(request.runtimeContext.promptSections.sections.find((s: any) => s.key === "resolver.correction").content);

async function setup(t: any, complete: any) {
  const root = await mkdtemp(join(tmpdir(), "report-delivery-resolution-"));
  const database = new AppDatabase(":memory:");
  const runs = new RunService({ decisions: testDecisions, database, workspaceRoot: root,
    skills: new SkillService(database), assessmentMode: "auto_approve", stepCandidateControl: true, maxSteps: 8,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete }) });
  t.after(async () => { await runs.closeRunEvents(); await database.close(); await rm(root, { recursive: true, force: true }); });
  return runs;
}

test("0b7f3706: a file without a required type accepts the first registered PDF selection and survives reopen", async t => {
  const root = await mkdtemp(join(tmpdir(), "open-output-"));
  const db = join(root, "runtime.db");
  const goal = "请交付对应的文件";
  const path = "outputs/original.pdf";
  const bytes = reportPdf();
  let database = new AppDatabase(db);
  let resolutions = 0, actions = 0;
  const runs = new RunService({ decisions: testDecisions, database, workspaceRoot: root,
    skills: new SkillService(database), assessmentMode: "auto_approve", stepCandidateControl: true, maxSteps: 5,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      if (request.runId.startsWith("conversation-turn:")) {
        assert.equal(++resolutions, 1);
        return call(conversationDecisionToolName(request), conversationDecisionArguments(request, {
          taskIntent: { fileRequests: [{ purpose: goal, format: null }] }, evidenceStrategy: "none",
        }));
      }
      if (++actions === 1) return call("computer_write_file", { path, content: bytes.toString() });
      if (actions === 2) return call("register_artifacts", { files: [{ path }] });
      assert.equal(actions, 3);
      const result = request.messages.findLast(m => m.role === "tool" && m.name === "register_artifacts");
      assert.ok(result?.role === "tool");
      const { artifactRef } = JSON.parse(result.content).artifacts[0];
      return call("submit_step_candidate", { output: "文件已交付。", deliveries: [{ targetId: "output-1", artifactRefs: [artifactRef] }] });
    } }),
  });
  t.after(async () => { await database.close(); await rm(root, { recursive: true, force: true }); });
  const run = await runs.executeConversation("owner", goal, { allowDangerousTools: true });
  const events = await runs.events("owner", run.id);
  assert.equal(run.status, "completed", JSON.stringify(events.filter(e => /failed|rejected/.test(e.type))));
  assert.equal(actions, 3);
  assert.equal(events.filter(e => e.type === "terminal.delivery_committed").length, 1);
  assert.equal(events.some(e => e.type === "candidate.control_rejected"), false);
  await runs.closeRunEvents();
  await database.close();
  database = new AppDatabase(db);
  const reopened = new RunService({ decisions: testDecisions, database, workspaceRoot: root, skills: new SkillService(database) });
  const target = (await new CanonicalRunStateRepository(database).get(run.id)).targets["output-1"];
  assert.equal(target.status, "accepted");
  const binding = (await new PlanRepository(database).getByRun(run.id))!.steps[0].executionBinding;
  for (const item of [target, binding.artifactTargets![0], binding.evaluationContract!.targets[0]]) {
    assert.equal(Object.hasOwn(item, "kind"), false);
    assert.equal(Object.hasOwn(item, "format"), false);
  }
  for (const check of ["artifact_path", "artifact_non_empty"])
    assert.ok(binding.evaluationContract!.requirements.some(r => r.checks.includes(check)));
  const [artifact] = (await reopened.processArtifacts("owner", run.id)).filter(a => a.role === "final");
  assert.equal(artifact.mimeType, "application/pdf");
  assert.deepEqual((await reopened.readProcessArtifact("owner", run.id, artifact.id)).content, bytes);
  await reopened.closeRunEvents();
});

test("a sole new report request needs no copied authority clause and reaches registered downloadable bytes", async t => {
  const input = "生成本月提示报告";
  let resolutions = 0, executions = 0;
  const runs = await setup(t, async (request: any) => {
    if (request.runId.startsWith("conversation-turn:")) {
      assert.equal(++resolutions, 1, "Runtime must bind the sole authority without asking the model to repeat it");
      const schema = request.tools[0].inputSchema.oneOf.find((branch: any) => branch.title === "work").properties.taskIntent;
      assert.ok(z.fromJSONSchema(schema).safeParse({ fileRequests: [file] }).success);
      return call(conversationDecisionToolName(request), conversationDecisionArguments(request, { taskIntent: { fileRequests: [file] }, skillIds: [], capabilityIds: [], evidenceStrategy: "none" }));
    }
    if (request.tools.some((tool: any) => tool.name === "select_methods")) return call("select_methods", { skillIds: [], capabilityIds: [] });
    if (++executions === 1) return call("computer_write_file", { path, content: report, deliveryTargetId: "report" });
    assert.ok(request.messages.some((m: any) => m.name === "register_artifacts"), "registration must precede completion");
    return call("submit_step_candidate", { output: "报告已交付。" });
  });
  const run = await runs.executeConversation("owner", input, { allowDangerousTools: true });
  const events = await runs.events("owner", run.id);
  assert.equal(run.status, "completed", JSON.stringify(events.filter(e => /failed|rejected/.test(e.type))));
  assert.equal(resolutions, 1);
  const saved = (await runs.processArtifacts("owner", run.id)).filter(a => a.registration);
  assert.equal(saved.length, 1);
  assert.equal((await runs.readProcessArtifact("owner", run.id, saved[0].id)).content.toString(), report);
});

for (const quote of ["missing", "stale"] as const) test(`registration binds the sole original without model mapping or regeneration (${quote} quote)`, async t => {
  const original = "生成本月提示报告", followup = "你不登记产物我怎么下载";
  let later = false, resolutions = 0, writes = 0;
  const runs = await setup(t, async (request: any) => {
    if (request.runId.startsWith("conversation-turn:")) {
      if (!later) return call(conversationDecisionToolName(request), conversationDecisionArguments(request, { mode: "execute", effectiveGoal: original,
        taskIntent: { fileRequests: [] }, evidenceStrategy: "none" }));
      if (++resolutions === 1) return call(conversationDecisionToolName(request), conversationDecisionArguments(request, { mode: "execute", relation: "continue_prior",
        effectiveGoal: "登记已生成的报告供下载", inputs: [{ id: "artifact_candidate_1" }],
        taskIntent: { fileRequests: [{ ...file, ...(quote === "stale" && { requestQuote: original }) }] }, evidenceStrategy: "none" }));
      const { candidate, diagnostics } = correction(request);
      assert.equal(quote, "stale");
      assert.equal(resolutions, 2);
      assert.deepEqual(candidate.inputs, [{ id: "artifact_candidate_1" }]);
      assert.deepEqual(diagnostics.map((d: any) => d.pointer), ["/taskIntent/fileRequests/0/requestQuote"]);
      assert.match(diagnostics[0].expected, /does not match the current user/);
      return call("submit_conversation_turn_correction", { edits: [{ pointer: diagnostics[0].pointer,
        value: followup }] });
    }
    if (request.tools.some((tool: any) => tool.name === "select_methods")) return call("select_methods", { skillIds: [], capabilityIds: [] });
    if (!later && writes++ === 0) return call("computer_write_file", { path, content: report });
    if (!later) return call("submit_step_candidate", { output: "报告文件为 `" + path + "`。" });
    if (!request.messages.some((m: any) => m.name === "register_artifacts")) return call("register_artifacts", { files: [{ path }] });
    return call("submit_step_candidate", { output: "已登记原报告，可下载。" });
  });
  const prior = await runs.executeConversation("owner", original, { allowDangerousTools: true });
  assert.equal(prior.status, "completed");
  assert.equal((await runs.processArtifacts("owner", prior.id)).filter(a => a.registration).length, 0);
  later = true;
  const run = await runs.executeConversation("owner", followup, { conversationId: prior.conversationId, allowDangerousTools: true });
  const events = await runs.events("owner", run.id);
  assert.equal(run.status, "completed", JSON.stringify(events.filter(e => /failed|rejected/.test(e.type))));
  assert.equal(resolutions, quote === "missing" ? 1 : 2);
  assert.ok(!events.some(e => e.type === "tool.planned" && e.data.toolName === "computer_write_file"));
  const turn = events.find(e => e.type === "conversation.turn.resolved")!.data as any;
  assert.equal(turn.inputs.length, 1);
  assert.equal(turn.inputs[0].path, path);
  assert.equal(turn.inputs[0].runId, prior.id);
  assert.equal(turn.inputs[0].editTargets, undefined, "creation inputs require no edit mapping");
  const saved = (await runs.processArtifacts("owner", run.id)).filter(a => a.registration);
  assert.equal(saved.length, 1);
  assert.equal((await runs.readProcessArtifact("owner", run.id, saved[0].id)).content.toString(), report);
});

test("Runtime derives a single original's edit targets and retains its exact identity and version", () => {
  const input = "修改报告";
  const context: any = { runId: "now", sources: [], visibleDirectories: [], runtimeClock: createRuntimeClock(0, "UTC"),
    conversationWorkingSet: { priorRuns: [{ runId: "prior", input: "生成报告", status: "completed" }],
      planCursors: [], failedBoundaries: [], resultCards: [], reusableArtifacts: [
        { runId: "prior", path, sha256: "a".repeat(64), reusable: true, deliveryRole: "final" }] } };
  for (const outputIndexes of [undefined, [0]]) {
    const bound = bindConversationChoice({ mode: "execute", relation: "continue_prior", effectiveGoal: input,
      inputs: [{ id: "artifact_candidate_1", ...(outputIndexes && { outputIndexes }) }],
      taskIntent: { fileRequests: [{ ...file, action: "modify" }] } }, context, input, false);
    assert.ok(bound.valid, !bound.valid ? bound.feedback : "");
    assert.deepEqual(bound.resolution.inputs, [{ kind: "prior_artifact", runId: "prior", path,
      sha256: "a".repeat(64), editTargets: ["report"] }]);
  }
  const schema = conversationTurnTool(context).inputSchema as any;
  assert.ok(!schema.properties.taskIntent.properties.fileRequests.items.required.includes("requestQuote"));
  assert.ok(!Object.hasOwn(schema.properties.inputs.items.oneOf[0].properties, "outputIndexes"),
    "a sole source must not expose a redundant model mapping");
  const retired = bindConversationChoice({ mode: "execute", relation: "continue_prior", effectiveGoal: input,
    inputs: [{ id: "artifact_candidate_1", editTargets: ["report"] }],
    taskIntent: { fileRequests: [{ ...file, action: "modify" }] } }, context, input, false);
  assert.equal(retired.valid, false, "model-provided formal target IDs are retired");
});

test("the Resolver inventory inherits authority without per-file quotes, regardless of sentence or file counts", () => {
  for (const current of [["生成提示报告"], ["读取输入。生成提示报告。"], ["生成提示报告", "并提供分析结果"]]) {
    const proposal = { fileRequests: [file, { ...file, targetId: "summary", purpose: "分析结果文件" }] };
    const resolved = resolveTaskIntent(proposal, "execute", "报告与分析结果", { userTexts: current });
    assert.deepEqual(resolved.diagnostics, []);
    assert.equal(resolved.intent!.deliverables.length, 2);
    assert.ok(resolved.intent!.deliverables.every(output => output.format === undefined && output.recommendedFormat === "md"));
  }
});


test("changing an inherited encoding cannot borrow its old source exemption", () => {
  const original = "生成 DOCX 报告", change = "改成 PDF";
  const prior = resolveTaskIntent({ fileRequests: [{ ...file, format: "docx", requestQuote: original }] }, "execute", original,
    { userTexts: [original] }).intent!;
  const changed = resolveTaskIntent({ fileRequests: [{ ...file, format: "pdf", requestQuote: original }] }, "execute", change,
    { userTexts: [change], prior });
  assert.deepEqual(changed.diagnostics.map(d => d.pointer), ["/taskIntent/fileRequests/0/requestQuote"]);
  assert.equal(changed.intent!.deliverables.length, 1);
});

test("multiple original roles use output positions while Runtime owns every formal target identity", () => {
  const input = "把前两个附件合并成一个 TXT 文件，第三个附件仅作参考。";
  const sources = ["a", "b", "reference"].map((id, i) => ({ id, originalName: id + ".txt",
    status: "ready" as const, sha256: String(i + 1).repeat(64) }));
  const context: any = { runId: "mapping", sources, submissionRunIds: Object.fromEntries(sources.map(s => [s.id, ["mapping"]])), visibleDirectories: [], runtimeClock: createRuntimeClock(0, "UTC") };
  const value = { mode: "execute", effectiveGoal: input, inputs: [
    { id: "a", outputIndexes: [0] }, { id: "b", outputIndexes: [0] }, { id: "reference" },
  ], taskIntent: { fileRequests: [{ purpose: "合并文件", format: "txt", action: "transform" }] } };
  const bound = bindConversationChoice(value, context, input, false);
  assert.ok(bound.valid, !bound.valid ? bound.feedback : "");
  assert.deepEqual(bound.resolution.inputs.map(item => item.kind === "upload" ? { id: item.id, editTargets: item.editTargets } : item),
    [{ id: "a", editTargets: ["output-1"] }, { id: "b", editTargets: ["output-1"] }, { id: "reference", editTargets: undefined }]);
  assert.ok(bound.resolution.inputs.every(item => !Object.hasOwn(item, "outputIndexes")));
  const schema: any = conversationTurnTool(context).inputSchema;
  const original = schema.properties.inputs.items.oneOf[0].properties;
  assert.equal(original.editTargets, undefined);
  assert.equal(original.outputIndexes.items.type, "integer");
  assert.ok(!schema.properties.taskIntent.properties.fileRequests.items.required.includes("targetId"));
  for (const indexes of [[3], [-1], [0, 0]]) {
    const rejected = bindConversationChoice({ ...value, inputs: [{ id: "a", outputIndexes: indexes }, { id: "b" }, { id: "reference" }] }, context, input, false);
    assert.equal(rejected.valid, false);
  }
});
