import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reportPdf, scores } from "./fixtures/turn-uploads.ts";
import test from "node:test";
import { resolveTurnUploads, turnUploadCatalog } from "../src/runtime/turn-uploads.ts";
import { AppError } from "../src/shared/errors.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { TEST_MODEL_LIMITS, approvingTestAssessor } from "./runtime-test-helpers.ts";
import { CanonicalRunStateRepository } from "../src/runtime/canonical-run-state-repository.ts";

function call(name: string, args: Record<string, unknown>) {
  return { content: "", finishReason: "tool_calls" as const, toolCalls: [{ id: name, name, arguments: args }] };
}
function answer(content: string) { return { content, finishReason: "stop" as const, toolCalls: [] }; }

for (const scenario of ["implicit", "repair", "steer", "steer-only", "explicit", "missing", "foreign"] as const) {
  test("f8bd9e0d: upload vs earlier Result / " + scenario, async () => {
    const database = new AppDatabase(":memory:");
    const workspaceRoot = await mkdtemp(join(tmpdir(), "turn-uploads-"));
    let runs: RunService, old = "", current = "", resolving = 0, decisions = 0, injected = false;
    let readOld = false, readNew = false, observedCatalog = false, steerCatalog = false;
    const steering = scenario === "steer" || scenario === "steer-only";
    const explicit = scenario === "explicit" || steering;
    const requestText = explicit ? "总结上一轮的绩效分析" : "总结一下这份材料";
    try {
      runs = new RunService({ database, workspaceRoot, skills: new SkillService(database), assessmentMode: "auto_approve", assessorFactory: approvingTestAssessor,
        modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
          const context = request.runtimeContext?.content ?? "";
          if (request.runId.startsWith("conversation-turn:")) {
            if (current) resolving++;
            const submission = request.messages.find(message => message.role === "user" && message.content.includes(current))?.content;
            if (current && submission) {
              const { currentUserAttachments, userText } = JSON.parse(submission);
              assert.ok(context.includes('"submittedUploadIds":["' + old + '"]'));
              assert.ok(context.includes('"selectedUploadIds":["' + old + '"]'));
              observedCatalog = context.includes(old) && context.includes('"earlierUploads"')
                && currentUserAttachments[0].id === current && userText === requestText;
            }
            const prior = !!current && (explicit || (scenario === "repair" && resolving === 1));
            const goal = !current ? "分析绩效" : prior ? "总结绩效分析" : "总结述职报告";
            const resolution = {
              mode: "reply", relation: prior ? "refine_prior" : "new_goal", inputMode: prior ? { resultCandidateId: "result_candidate_1" } : "none",
              ...(scenario === "foreign" && current && resolving === 1 ? { uploadIds: ["not_granted"] } : {}),
              ...(prior ? { targetGoalCandidateId: "goal_candidate_1" } : {}),
              ...(current && explicit ? { uploadIds: [], priorInputQuote: "上一轮的绩效分析" } : {}), effectiveGoal: goal,
              taskIntent: { deliverables: [], operation: "answer" },
              evidenceStrategy: prior ? "none" : "source_grounded", sourceBinding: { mode: "none", visibleDirectoryIds: [] },
              userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
            };
            if (scenario === "repair" && resolving === 2) {
              assert.ok(request.tools.some(tool => tool.name === "resolve_conversation_turn"));
              assert.ok(!request.tools.some(tool => tool.name === "submit_conversation_turn_correction"));
            }
            if (scenario === "foreign" && resolving === 2) {
              assert.ok(request.tools.some(tool => tool.name === "submit_conversation_turn_correction"));
              return call("submit_conversation_turn_correction", { replacement: resolution });
            }
            return call("resolve_conversation_turn", resolution);
          }
          if (request.tools.some(tool => tool.name === "submit_run_input_decision")) {
            steerCatalog = context.includes(current) && context.includes("report.pdf");
            decisions++;
            if (scenario === "steer-only") {
              if (decisions > 1) assert.match(context, /previous goal still describes the old input/);
              return call("submit_run_input_decision", {
                kind: "amend", explanation: "更换输入。", inputSelection: [current],
                effectiveGoal: decisions === 1 ? "总结绩效分析" : "总结 report.pdf", userConstraints: [], taskIntent: null,
              });
            }
            if (decisions === 1) return call("submit_run_input_decision", { kind: "progress_question", explanation: "收到，继续。", taskIntent: null, effectiveGoal: "总结绩效分析", userConstraints: null, inputSelection: "keep" });
            assert.ok(context.includes('"previousInterpretation"') && context.includes('"priorUserMessages"'));
            if (decisions === 2) return call("submit_run_input_decision", { kind: "amend", explanation: "保持原任务。",
              inputSelection: "keep", effectiveGoal: "总结绩效分析", userConstraints: [], taskIntent: null });
            assert.match(context, /amendment changes nothing/);
            return call("submit_run_input_decision", { kind: "amend", explanation: "改为总结述职报告。",
              inputSelection: "current_attachments", effectiveGoal: "总结 report.pdf", userConstraints: [],
              taskIntent: { deliverables: [], operation: "answer" } });
          }
          if (current && !explicit && request.tools.some(tool => tool.name === "read_source")) {
            const submitted = request.messages.findLast(message => message.role === "user" && message.content.includes(current));
            assert.deepEqual(JSON.parse(submitted!.content), {
              userText: requestText, currentUserAttachments: [{ id: current, name: "report.pdf" }],
            });
          }
          if (!current) {
            if (readOld) return answer("绩效 89 分。");
            readOld = true;
            return call("read_source", {});
          }
          if (steering && !injected) {
            injected = true;
            await runs.submitInput("owner", request.runId, { requestId: "correction", text: "是这份 pdf 啊" });
            return answer("stale");
          }
          if (scenario === "explicit" || scenario === "missing") return answer("绩效 89 分。");
          if (readNew) return answer("述职报告列出 42 个新项目。");
          readNew = true;
          return call("read_source", {});
        } }) });
      old = (await runs.uploadSource("owner", { originalName: "scores.xlsx", content: await scores() })).id;
      const prior = await runs.executeConversation("owner", "分析绩效", { sourceIds: [old] });
      assert.equal(prior.status, "completed", prior.errorCode);
      current = (await runs.uploadSource("owner", { originalName: "report.pdf", content: reportPdf() })).id;
      const run = await runs.executeConversation("owner", requestText, {
        conversationId: prior.conversationId, sourceIds: [current],
      }).catch((error: unknown) => {
        if (scenario !== "missing" || !(error instanceof AppError)) throw error;
        assert.equal(error.code, "STEP_NOT_COMPLETED");
        assert.equal(error.details?.decisionBasisUnchanged, true);
        assert.ok(String(error.details?.feedback).includes(current));
        const runId = error.details?.runId;
        assert.ok(typeof runId === "string");
        return runs.get("owner", runId);
      });
      const events = await runs.events("owner", run.id);
      const diagnostics = JSON.stringify(events.filter(e => /failed|rejected|waiting|attempt_failed/.test(e.type))
        .map(e => [e.type, e.data.message ?? e.data.feedback ?? e.data.code])).slice(-1200);
      assert.ok(observedCatalog, diagnostics);
      if (scenario === "repair") {
        assert.ok(events.some(event => event.type === "conversation.turn.reconstruction_started"));
      }
      if (scenario === "missing") {
        assert.equal(run.status, "failed", diagnostics);
        assert.ok(events.some(e => e.type === "run.failed" && e.data.code === "STEP_NOT_COMPLETED"), diagnostics);
        assert.ok(events.some(e => e.type === "plan.admitted"), diagnostics);
        assert.ok(!events.some(e => e.type === "candidate.approved" || e.type === "terminal.delivery_committed"), diagnostics);
        return;
      }
      assert.equal(run.status, "completed", diagnostics);
      const plan = (await runs.plan("owner", run.id)).plan;
      const state = await new CanonicalRunStateRepository(database).get(run.id);
      const turn = state.intent.turnResolution!;
      if (scenario === "explicit") {
        assert.equal(turn.inputMode, "prior_result");
        assert.equal(plan.resultBindings?.length, 1);
        assert.equal(readNew, false);
        return;
      }
      if (steering) {
        assert.ok(steerCatalog);
        assert.equal(decisions, scenario === "steer-only" ? 2 : 3);
        assert.equal(state.intent.revision, 2);
        assert.match(turn.effectiveGoal, /report.pdf/);
        assert.match(state.intent.userInput, /是这份 pdf 啊/);
        assert.match(turn.taskIntent.deliverables[0].purpose, /report.pdf/);
        assert.equal(plan.version, 2);
        assert.equal((await runs.inputMessages("owner", run.id))[0].status, "applied");
      }
      assert.equal(resolving, scenario === "repair" || scenario === "foreign" ? 2 : 1);
      assert.deepEqual(turn.requiredUploadedSourceIds, [current]);
      assert.equal(turn.targetResult, undefined);
      assert.equal(turn.targetRunId, undefined);
      assert.equal(plan.resultBindings?.length ?? 0, 0);
      assert.deepEqual(plan.steps.find(step => !step.retiredAt)?.executionBinding.requiredUploadedSourceIds, [current]);
      assert.ok(!events.some(e => e.type === "conversation.outcome.superseded"));
      assert.ok(events.some(e => e.type === "tool.completed" && String(e.data.result).includes("42 new projects")));
      assert.match(run.output ?? "", /42/);
    } finally { await database.close(); await rm(workspaceRoot, { recursive: true, force: true }); }
  });
}

test("selection keeps submitted inputs, prior references, corrections and exclusions distinct", () => {
  const catalog = turnUploadCatalog(["earlier", "one", "two"].map(id => ({
    id, originalName: id, mimeType: "text/plain", status: "ready" as const, sha256: "a".repeat(64),
    byteSize: 20, chunkCount: 1, truncated: false, extension: ".txt" })), ["one", "two"]);
  const input = { uploadIds: undefined, priorInputQuote: null, userTexts: ["Compare these with last week's findings."],
    inputMode: "none", usesSources: true };
  assert.deepEqual(resolveTurnUploads(catalog, input).ids, ["one", "two"]);
  assert.deepEqual(resolveTurnUploads(catalog, { ...input, priorInputQuote: "irrelevant" }), { ids: ["one", "two"] },
    "a quote alone cannot create a historical binding or block the current submission");
  assert.deepEqual(resolveTurnUploads(catalog, { ...input, uploadIds: ["two"] }).ids, ["two"]);
  assert.deepEqual(resolveTurnUploads(catalog, { ...input, usesSources: false }).ids, []);
  assert.equal(resolveTurnUploads(catalog, { ...input, uploadIds: ["earlier"] }).field, "priorInputQuote");
  for (const inputMode of ["prior_result", "prior_artifact"]) {
    const prior = { ...input, inputMode, uploadIds: [] };
    assert.equal(resolveTurnUploads(catalog, prior).field, "priorInputQuote");
    assert.equal(resolveTurnUploads(catalog, { ...prior, priorInputQuote: "model interpretation" }).field, "priorInputQuote");
    const quote = "last week's findings";
    assert.deepEqual(resolveTurnUploads(catalog, { ...prior, priorInputQuote: quote }), { ids: [], priorInputQuote: quote });
    assert.deepEqual(resolveTurnUploads(catalog, { ...input, inputMode, priorInputQuote: quote }).ids, []);
    assert.deepEqual(resolveTurnUploads(catalog, { ...input, inputMode, uploadIds: ["one", "two"], priorInputQuote: quote }).ids, ["one", "two"]);
  }
  const earlier = catalog.map(item => ({ ...item, attachedToThisRun: false }));
  assert.deepEqual(resolveTurnUploads(earlier, { ...input, uploadIds: ["earlier"] }).ids, ["earlier"]);
  assert.equal(resolveTurnUploads(earlier, { ...input, uploadIds: ["earlier"], inputMode: "prior_artifact" }).field, "priorInputQuote");
  assert.equal(resolveTurnUploads(earlier, { ...input, uploadIds: ["one", "one"] }).field, "uploadIds");
});

test("refreshing the same source retains and validates its formally selected uploads", () => {
  const files = ["bound", "alternative", "new"].map(id => ({
    id, originalName: id, mimeType: "text/plain", status: "ready" as const, sha256: "a".repeat(64),
    byteSize: 20, chunkCount: 1, truncated: false, extension: ".txt" }));
  const input = { uploadIds: undefined, priorInputQuote: undefined, userTexts: ["Refresh the same source."],
    inputMode: "refresh_sources", usesSources: true, refreshSourceUploadIds: ["bound"] };
  const earlier = turnUploadCatalog(files.slice(0, 2), []);
  assert.deepEqual(resolveTurnUploads(earlier, input).ids, ["bound"]);
  assert.deepEqual(resolveTurnUploads(earlier, { ...input, uploadIds: [] }).ids, ["bound"]);
  assert.deepEqual(resolveTurnUploads(earlier, { ...input, uploadIds: ["alternative"] }).ids, ["alternative"]);
  assert.deepEqual(resolveTurnUploads(earlier, { ...input, usesSources: false }).ids, []);
  assert.deepEqual(resolveTurnUploads(earlier, { ...input, inputMode: "none" }).ids, []);
  assert.deepEqual(resolveTurnUploads(turnUploadCatalog(files, ["new"]), input).ids, ["new"]);
  assert.equal(resolveTurnUploads(earlier.filter(f => f.id !== "bound"), input).field, "uploadIds");
});
