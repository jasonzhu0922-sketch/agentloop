import assert from "node:assert/strict";
import test from "node:test";
import { RuntimeEventQueryService, publicRunEvent } from "../src/runtime/runtime-event-query-service.ts";
import { INTERNAL_OUTPUT_WITHHELD } from "../src/runtime/internal-runtime-markup.ts";

test("public event reads authorize first and remove provider-private reasoning", async () => {
  const authorizations: Array<[string, string]> = [];
  const queries = new RuntimeEventQueryService({
    runs: {
      eventsByRun: async () => [{
        seq: 7,
        type: "assistant.committed",
        payload_json: JSON.stringify({ content: "visible", privateReasoningContent: "provider-state" }),
        created_at: 70,
      }],
    },
    authorizeRun: async (actorUserId, runId) => { authorizations.push([actorUserId, runId]); },
  });

  const publicEvents = await queries.list("owner", "run-1");
  assert.deepEqual(authorizations, [["owner", "run-1"]]);
  assert.deepEqual(publicEvents, [{ seq: 7, type: "assistant.committed", data: { content: "visible" }, createdAt: 70 }]);

  const storedEvents = await queries.storedForRun("run-1");
  assert.equal(storedEvents[0]?.data.privateReasoningContent, "provider-state");
});

test("new planning drafts remain private in event reads and cannot become delivery content", () => {
  const candidate = { schema: "agentloop.planDraft/v1", leaves: [{ key: "private", objective: "INTERNAL-ONLY", targetIds: [] }] };
  const event = { seq: 1, type: "planning.draft.received", createdAt: 1, data: { revision: 1, privatePlanDraft: candidate } };
  assert.deepEqual(publicRunEvent(event).data, { revision: 1 });
  assert.deepEqual(event.data.privatePlanDraft, candidate);
  for (const schema of ["planDraft", "planDraftCorrection", "planningCheckpoint", "planningDecisionView"]) {
    const text = JSON.stringify({ schema: `agentloop.${schema}/v1`, instructions: "INTERNAL-ONLY" });
    assert.equal(publicRunEvent({ ...event, type: "assistant.committed", data: { content: text } }).data.content, "");
    assert.equal(publicRunEvent({ ...event, type: "run.completed", data: { output: text } }).data.output, INTERNAL_OUTPUT_WITHHELD);
  }
});

test("public snapshots omit echoed runtime evidence and provider delimiters while preserving the durable event", () => {
  const record = '<runtime_evidence_record source="server" kind="committed_tool_history" encoding="json">\n{"secret":"internal"}\n</runtime_evidence_record>';
  for (const type of ["assistant.streaming", "assistant.committed"]) {
    const content = `进展<｜begin▁of▁sentence｜>继续${record}完成`;
    const event = { seq: 1, type, data: { content }, createdAt: 1 };
    assert.equal(publicRunEvent(event).data.content, "");
    assert.equal(publicRunEvent({ ...event, data: { content: `进展继续${record}完成` } }).data.content, "进展继续完成");
    assert.equal(event.data.content, content);
    assert.equal(publicRunEvent({ ...event, data: { content: `进展${record.slice(0, -15)}` } }).data.content, "进展");
    assert.equal(publicRunEvent({ ...event, data: { content: "进展<runtime_evid" } }).data.content, "进展");
    assert.equal(publicRunEvent({ ...event, data: { content: "进展<｜begin▁of" } }).data.content, "进展");
    assert.equal(publicRunEvent({ ...event, data: { content: "普通 <b>HTML</b>" } }).data.content, "普通 <b>HTML</b>");
  }
});

test("provider framing withholds the entire completion, including split markers and terminal output", () => {
  for (const marker of ["<｜begin▁of▁sentence｜>", "<|begin_of_sentence|>", "<|begin▁of▁sentence|>", "<ds_safety>"]) {
    const content = marker + "internal note";
    for (let i = 1; i <= content.length; i++) {
      assert.equal(publicRunEvent({ seq: i, type: "assistant.streaming", createdAt: 1,
        data: { content: content.slice(0, i) } }).data.content, "");
    }
    assert.equal(publicRunEvent({ seq: 1, type: "run.completed", createdAt: 1,
      data: { output: content } }).data.output, INTERNAL_OUTPUT_WITHHELD);
  }
});

test("old stripped snapshots are withheld only for the anomalous request on full and incremental reads", async () => {
  const snapshot = { phase: "execution", step: 2, contextRevision: 11 };
  const rows = [
    ["assistant.streaming", { ...snapshot, content: "draft" }],
    ["model.request.started", snapshot],
    ["assistant.streaming", { ...snapshot, content: "internal note" }],
    ["model.request.completed", { ...snapshot, streamReceipt: { anomalyReasons: ["provider_protocol_text_in_content"] } }],
    ["assistant.committed", { content: "<｜begin▁of▁sentence｜>internal note" }],
    ["assistant.streaming", { ...snapshot, content: "revision" }],
  ].map(([type, data], i) => ({ seq: i + 1, type: type as string, payload_json: JSON.stringify(data), created_at: 1 }));
  const query = new RuntimeEventQueryService({ runs: { eventsByRun: async () => rows }, authorizeRun: async () => {} });
  const events = await query.list("owner", "run");
  assert.deepEqual(events.filter(e => e.type.startsWith("assistant.")).map(e => e.data.content), ["draft", "", "", "revision"]);
  assert.deepEqual(await query.listAfter("owner", "run", 2), events.slice(2));
  assert.equal((await query.storedForRun("run"))[2]!.data.content, "internal note");
});

test("latest event reads one durable row without requesting the full ledger", async () => {
  let fullReads = 0;
  let latestReads = 0;
  const queries = new RuntimeEventQueryService({
    runs: {
      eventsByRun: async () => { fullReads++; return []; },
      latestEventByRun: async () => { latestReads++; return { seq: 9, type: "run.completed", payload_json: JSON.stringify({ output: "done" }), created_at: 90 }; },
    },
    authorizeRun: async () => {},
  });
  assert.deepEqual(await queries.latest("owner", "run-1"), { seq: 9, type: "run.completed", data: { output: "done" }, createdAt: 90 });
  assert.equal(latestReads, 1);
  assert.equal(fullReads, 0);
});

test("current-turn state stays private through every cumulative snapshot and historical terminal replay", async () => {
  const content = '<current_turn_state source="server">\n{"schema":"agentloop.currentTurnState/v1","decisionWorkingSet":{"instruction":"PRIVATE-CONTEXT"}}\n</current_turn_state>';
  for (let length = 1; length <= content.length; length++) {
    const event = { seq: length, type: "assistant.streaming", data: { content: content.slice(0, length) }, createdAt: 1 };
    assert.equal(publicRunEvent(event).data.content, "", `stream prefix length ${length}`);
  }
  for (const type of ["candidate.approved", "plan.step.completed", "terminal.delivery_committed", "run.completed"]) {
    const row = { seq: 424, type, payload_json: JSON.stringify({ output: content, artifactRefs: ["ar-merged"] }), created_at: 1 };
    const query = new RuntimeEventQueryService({ runs: { eventsByRun: async () => [row] }, authorizeRun: async () => {} });
    const [visible] = await query.list("owner", "run-21a5");
    assert.equal(visible.data.output, INTERNAL_OUTPUT_WITHHELD);
    assert.deepEqual(visible.data.artifactRefs, ["ar-merged"]);
    assert.equal((await query.storedForRun("run-21a5"))[0].data.output, content);
  }
  const json = '{"schema":"agentloop.currentTurnState/v1","decisionWorkingSet":{"instruction":"PRIVATE-CONTEXT"}}';
  for (let length = 1; length <= json.length; length++) {
    const visible = publicRunEvent({ seq: 1, type: "assistant.streaming", data: { content: json.slice(0, length) }, createdAt: 1 });
    assert.doesNotMatch(String(visible.data.content), /agentloop|currentTurn|PRIVATE-CONTEXT/);
  }
  assert.equal(publicRunEvent({ seq: 1, type: "run.completed", data: { output: "已合并 4 页，参见 merged-pdf.pdf。" }, createdAt: 1 }).data.output, "已合并 4 页，参见 merged-pdf.pdf。");
  const businessJson = '{"schema":"business.report/v1","total":4}';
  assert.equal(publicRunEvent({ seq: 1, type: "assistant.streaming", data: { content: businessJson }, createdAt: 1 }).data.content, businessJson);
});

test("incremental event reads push the cursor into the repository", async () => {
  let fullReads = 0;
  const cursors: number[] = [];
  const queries = new RuntimeEventQueryService({
    runs: {
      eventsByRun: async () => { fullReads++; return []; },
      eventsByRunAfter: async (_runId, afterSeq) => {
        cursors.push(afterSeq);
        return [{ seq: afterSeq + 1, type: "run.completed", payload_json: JSON.stringify({ output: "done" }), created_at: 90 }];
      },
    },
    authorizeRun: async () => {},
  });
  assert.deepEqual(await queries.listAfter("owner", "run-1", 8), [{
    seq: 9, type: "run.completed", data: { output: "done" }, createdAt: 90,
  }]);
  assert.deepEqual(cursors, [8]);
  assert.equal(fullReads, 0);
});

test("plan-revision prose stays private during partial streams and old intermediate-result replay", async () => {
  const content = '<plan_revision_decision>\n{"decision":"replace","addedSteps":[{"id":"leaf-pptx-delivery"}]}\n</plan_revision_decision>';
  for (let length = 1; length <= content.length; length++) {
    assert.equal(publicRunEvent({ seq: length, type: "assistant.streaming", data: { content: content.slice(0, length) }, createdAt: 1 }).data.content, "");
  }
  for (const type of ["assistant.committed", "candidate.approved", "loop.completed", "plan.step.completed"]) {
    const row = { seq: 132, type, payload_json: JSON.stringify({ content, output: content, partialOutput: content, candidateOutput: content }), created_at: 1 };
    const query = new RuntimeEventQueryService({ runs: { eventsByRun: async () => [row] }, authorizeRun: async () => {} });
    const [visible] = await query.list("owner", "af08db9f");
    for (const key of ["output", "partialOutput", "candidateOutput"]) assert.equal(visible.data[key], INTERNAL_OUTPUT_WITHHELD);
    if (type === "assistant.committed") assert.equal(visible.data.content, "");
    assert.equal((await query.storedForRun("af08db9f"))[0].data.output, content);
  }
  assert.equal(publicRunEvent({ seq: 1, type: "assistant.committed", data: { content: "已读取资料。" + content + "继续生成演示文稿。" }, createdAt: 1 }).data.content,
    "已读取资料。继续生成演示文稿。");
});
