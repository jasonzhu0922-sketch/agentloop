import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reportPdf, scores } from "./fixtures/turn-uploads.ts";
import test from "node:test";
import { bindHistory } from "../src/runtime/resolver-history.ts";
import { turnUploadCatalog } from "../src/runtime/turn-uploads.ts";
import { AppError } from "../src/shared/errors.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { conversationTurnResolutionFromEvents } from "../src/runtime/resolver-binding.ts";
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
      runs = new RunService({ decisions: testDecisions, database, workspaceRoot, skills: new SkillService(database), assessmentMode: "auto_approve", assessorFactory: approvingTestAssessor,
        modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
          const context = request.runtimeContext?.content ?? "";
          if (request.runId.startsWith("conversation-turn:")) {
            if (current) resolving++;
            const submission = request.messages.find(message => message.role === "user" && message.content.includes(current))?.content;
            if (current && submission) {
              const { currentUserAttachments, userText } = JSON.parse(submission);
              assert.ok(context.includes('"submittedUploadIds":["' + old + '"]'));
              assert.ok(context.includes('"selectedInputIds":["' + old + '"]'));
              observedCatalog = context.includes(old) && context.includes('"earlier_upload"')
                && currentUserAttachments[0].id === current && userText === requestText;
            }
            const prior = !!current && (explicit || (scenario === "repair" && resolving === 1));
            const goal = !current ? "分析绩效" : explicit ? "总结绩效分析" : "总结述职报告";
            const resolution = {
              mode: "reply", relation: explicit && current ? "refine_prior" : "new_goal",
              inputs: prior ? [{ id: "result_candidate_1", ...(explicit && { quote: "上一轮的绩效分析" }) }]
                : [{ id: scenario === "foreign" && current && resolving === 1 ? "not_granted" : current || old }],
              effectiveGoal: goal, taskIntent: { fileRequests: [], operation: "answer" }, evidenceStrategy: "none",
              userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
            };
            if ((scenario === "repair" || scenario === "foreign") && resolving === 2)
              return call("submit_conversation_turn_correction", { edits: [{ pointer: "/inputs", value: resolution.inputs }] });
            return call("resolve_conversation_turn", resolution);
          }
          if (request.tools.some(tool => tool.name === "submit_run_input_decision")) {
            steerCatalog = context.includes(current) && context.includes("report.pdf");
            decisions++;
            if (scenario === "steer-only") {
              if (decisions > 1) assert.match(context, /previous goal still describes the old input/);
              return call("submit_run_input_decision", {
                kind: "amend", explanation: "更换输入。", detachPriorGoal: true, inputs: [{id:current}],
                goalChange: { outcome: "总结选定材料", clauseIds: ["u1"] }, userConstraints: [],
              });
            }
            if (decisions === 1) return call("submit_run_input_decision", { kind: "progress_question", explanation: "收到，继续。", effectiveGoal: "总结绩效分析", inputs: "keep" });
            assert.ok(context.includes('"currentTask"') && context.includes('"priorUserMessages"'));
            if (decisions === 2) return call("submit_run_input_decision", { kind: "amend", explanation: "保持原任务。",
              inputs: "keep", userConstraints: [],  });
            assert.match(context, /amendment changes nothing/);
            return call("submit_run_input_decision", { kind: "amend", explanation: "改为总结述职报告。",
              detachPriorGoal: true, inputs: [{id:current}], goalChange: { outcome: "总结 report.pdf", clauseIds: ["u1"] }, userConstraints: [],
              taskIntent: { fileRequests: [], operation: "answer" } });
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
        assert.ok(events.some(event => event.type === "conversation.turn.resolution_rejected"));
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
        assert.equal(turn.inputs.flatMap(i => i.kind === "result" ? [i.result] : []).length, 1);
        assert.equal(plan.resultBindings?.length, 1);
        assert.equal(readNew, false);
        return;
      }
      if (steering) {
        assert.ok(steerCatalog);
        assert.equal(decisions, scenario === "steer-only" ? 1 : 3);
        assert.equal(state.intent.revision, 2);
        assert.match(turn.effectiveGoal, scenario === "steer-only" ? /选定材料/ : /report.pdf/);
        assert.match(state.intent.userInput, /是这份 pdf 啊/);
        assert.match(turn.taskIntent.deliverables[0].purpose, scenario === "steer-only" ? /选定材料/ : /report.pdf/);
        assert.equal(plan.version, 2);
        assert.equal((await runs.inputMessages("owner", run.id))[0].status, "applied");
      }
      assert.equal(resolving, scenario === "repair" || scenario === "foreign" ? 2 : 1);
      assert.deepEqual(turn.inputs.flatMap(i => i.kind === "upload" ? [i.id] : []), [current]);
      assert.equal(turn.inputs.flatMap(i => i.kind === "result" ? [i.result] : []).length, 0);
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
  const quote = "last week's findings";
  const bind = (inputs: unknown, available = catalog) =>
    bindHistory(undefined, "new_goal", undefined, inputs, available, [], ["Compare these with " + quote], () => ({ targets: [], fileTargets: [] }));
  assert.deepEqual(bind([{id:"one"}, {id:"two"}]).inputs.flatMap(i => i.kind === "upload" ? [i.id] : []), ["one","two"]);
  assert.deepEqual(bind([]).inputs.flatMap(i => i.kind === "upload" ? [i.id] : []), []);
  assert.ok(bind([{id:"earlier"}]).diagnostics.length);
  assert.ok(bind([{id:"earlier", quote:"fabricated"}]).diagnostics.length);
  assert.ok(bind([{id:"one", quote}, {id:"earlier"}]).diagnostics.length);
  assert.deepEqual(bind([{id:"earlier", quote}, {id:"one"}]).inputs.flatMap(i => i.kind === "upload" ? [i.id] : []), ["earlier","one"]);
  assert.equal(bind([{id:"earlier", quote}]).diagnostics.length, 0);
  assert.ok(bind([{id:"one"},{id:"one"}]).diagnostics.length);
  assert.ok(bind([{id:"earlier", quote}], catalog.slice(1)).diagnostics.length);
  assert.equal(bind([{id:"earlier"}], catalog.slice(0,1)).diagnostics.length, 0);
});

for (const [mode, proposedMode] of [["auto_approve", "execute"], ["advisory", "execute"], ["auto_approve", "reply"]] as const)
test("whole-table calculation and bounded follow-up / " + mode + " / " + proposedMode, async () => {
  const database = new AppDatabase(":memory:");
  const workspaceRoot = await mkdtemp(join(tmpdir(), "review-aggregation-"));
  const goal = "按仓库统计所有记录的平均库存和总数";
  let turn = 0, reviews = 0;
  try {
    const runs = new RunService({ decisions: testDecisions, database, workspaceRoot, skills: new SkillService(database), assessmentMode: mode,
      stepCandidateControl: true, modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (request.runId.startsWith("conversation-turn:")) return call("resolve_conversation_turn", {
          mode: proposedMode, relation: "new_goal", effectiveGoal: goal, taskIntent: { fileRequests: [], operation: "analysis" },
          inputs: [{ id: upload.id, scopes: [{ kind: "grouped_aggregate", quote: goal }] }],
          userConstraints:[],memoryAction:"none",memoryIntents:[],requiredCapabilityReferences:[],
        });
        if (request.phase === "assessment") {
          reviews++;
          return call("submit_review", { findings: [{ location: "A", observation: "Check sum", evidence: "A", suggestion: "recompute" }] });
        }
        turn++;
        const candidate = request.tools.find(tool => tool.name === "submit_step_candidate");
        const followup = (candidate?.inputSchema as any)?.properties.requestFollowupReview;
        if (turn === 1) {
          assert.match(request.runtimeContext!.content, /"scopes":\s*\[\s*\{\s*"kind":\s*"grouped_aggregate"/);
          return call("extract_source_tables", {});
        }
        if (turn === 2) return answer("No verified statistic yet.");
        if (turn === 3) {
          assert.match(request.runtimeContext!.content, /successful computation/);
          assert.ok(request.tools.some(t => t.name === "computer_compute_table"));
          return call("computer_compute_table", {queries:[{operation:"average",field:"quantity",groupBy:"store"}]});
        }
        if (turn === 4) {
          assert.equal(followup, undefined);
          return answer("A 平均 3，合计 6。B 平均 8，合计 8。");
        }
        if (turn === 5) {
          assert.equal(followup, undefined);
          const response = call("computer_compute_table", {queries:[{operation:"sum",field:"quantity",groupBy:"store"}]});
          response.toolCalls[0].id = "recheck";
          return response;
        }
        if (turn === 6) {
          assert.ok(followup);
          return call("submit_step_candidate", {output:"A 合计 6，平均 3。B 合计 8，平均 8。",requestFollowupReview:true});
        }
        assert.equal(turn,7);
        assert.equal(followup,undefined);
        return call("keep_reviewed_candidate",{});
      } }) });
    const upload = await runs.uploadSource("owner", { originalName:"inventory.csv",content:Buffer.from("store,quantity\nA,2\nA,4\nB,8\n") });
    const run = await runs.executeConversation("owner",goal,{sourceIds:[upload.id]});
    const events = await runs.events("owner",run.id);
    assert.equal(run.status,"completed",JSON.stringify(events.filter(e => /failed|rejected/.test(e.type)).map(e=>[e.type,e.data.feedback,e.data.message])).slice(0,800));
    const restored = conversationTurnResolutionFromEvents(events);
    assert.equal(restored?.mode, "execute");
    assert.equal(restored.taskIntent.requiresExecution, true);
    assert.equal(restored.taskIntent.deliverables[0].surface, "conversation");
    assert.equal(restored.inputs.find(i => i.kind === "upload" && i.scopes?.length)?.id, upload.id);
    assert.match(run.output!, /合计 6/);
    assert.equal(reviews,mode === "auto_approve" ? 0 : 2);
    assert.equal(events.filter(e=>e.type==="review.considered").length,reviews);
    assert.equal(events.filter(e=>e.type==="candidate.rejected").length,1);
    assert.equal(events.filter(e=>e.type==="delivery.checked").length,1);
    assert.equal(events.some(e=>e.type==="run.repairing"),false);
    assert.deepEqual(events.filter(e=>e.type==="review.completed").map(e=>e.data.reviewsUsed),reviews ? [1,2] : []);
  } finally { await database.close(); await rm(workspaceRoot,{recursive:true,force:true}); }
});
