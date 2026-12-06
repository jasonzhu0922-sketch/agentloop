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

test("public snapshots omit echoed runtime evidence and provider delimiters while preserving the durable event", () => {
  const record = '<runtime_evidence_record source="server" kind="committed_tool_history" encoding="json">\n{"secret":"internal"}\n</runtime_evidence_record>';
  for (const type of ["assistant.streaming", "assistant.committed"]) {
    const content = `进展<｜begin▁of▁sentence｜>继续${record}完成`;
    const event = { seq: 1, type, data: { content }, createdAt: 1 };
    assert.equal(publicRunEvent(event).data.content, "进展继续完成");
    assert.equal(event.data.content, content);
    assert.equal(publicRunEvent({ ...event, data: { content: `进展${record.slice(0, -15)}` } }).data.content, "进展");
    assert.equal(publicRunEvent({ ...event, data: { content: "进展<runtime_evid" } }).data.content, "进展");
    assert.equal(publicRunEvent({ ...event, data: { content: "进展<｜begin▁of" } }).data.content, "进展");
    assert.equal(publicRunEvent({ ...event, data: { content: "普通 <b>HTML</b>" } }).data.content, "普通 <b>HTML</b>");
  }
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
