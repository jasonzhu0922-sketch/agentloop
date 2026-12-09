import assert from "node:assert/strict";
import test from "node:test";
import { AppDatabase, publicRuntimeDeliveryText } from "@zhujun/agentloop";
import { ControlPlaneStore } from "../src/router/persistence/control-plane-store.ts";
import { RouterService } from "../src/router/service/router-service.ts";
import { publicRunEvent } from "../../../packages/agentloop/src/runtime/runtime-event-query-service.ts";
import { replayAssistantEvents as cloudReplay } from "../web/user/projections/assistant-event-projection.js";
import { replayAssistantEvents as desktopReplay } from "../../agentloop-desktop/web/reference/projections/assistant-event-projection.js";

const echo = '<current_turn_state source="server">{"schema":"agentloop.currentTurnState/v1","candidateReadiness":{"readyForAssessment":true},"decisionWorkingSet":{"instruction":"PRIVATE-CONTEXT"}}</current_turn_state>';

test("cloud Web and Desktop replay hide legacy Runtime state without losing terminal or Plan status", () => {
  const events = [
    { type: "plan.admitted", data: { steps: [{ id: "merge-pdfs", status: "pending" }] } },
    { type: "assistant.streaming", data: { content: echo.slice(0, 40) } },
    { type: "assistant.committed", data: { content: echo } },
    { type: "candidate.approved", data: { output: echo } },
    { type: "plan.step.completed", data: { stepId: "merge-pdfs", output: echo } },
    { type: "run.completed", data: { output: echo } },
  ].map((event, seq) => publicRunEvent({ ...event, seq: seq + 1, createdAt: 1 }));
  for (const replay of [cloudReplay, desktopReplay]) {
    const assistant = { text: "", status: "running", events: [], plan: [] };
    replay(assistant, events);
    assert.equal(assistant.status, "completed");
    assert.equal(assistant.plan[0].status, "completed");
    assert.equal(assistant.text, publicRuntimeDeliveryText(echo));
    assert.doesNotMatch(JSON.stringify(assistant), /PRIVATE-CONTEXT|current_turn_state|currentTurnState/);
  }
});

test("cloud Web and Desktop hide a legacy intermediate control response while keeping the real final answer", () => {
  const revision = '<plan_revision_decision>{"decision":"replace","addedSteps":[{"id":"deck"}]}</plan_revision_decision>';
  const events = [
    { type: "plan.admitted", data: { steps: [{ id: "facts", status: "pending" }] } },
    { type: "assistant.streaming", data: { content: revision.slice(0, 18) } },
    { type: "assistant.committed", data: { content: revision } },
    { type: "plan.step.completed", data: { stepId: "facts", output: revision } },
    { type: "assistant.committed", data: { content: "演示文稿已生成。" } },
    { type: "run.completed", data: { output: "演示文稿已生成。" } },
  ].map((event, seq) => publicRunEvent({ ...event, seq: seq + 1, createdAt: 1 }));
  for (const replay of [cloudReplay, desktopReplay]) {
    const assistant = { text: "", status: "running", events: [], plan: [] };
    replay(assistant, events);
    assert.equal(assistant.status, "completed");
    assert.equal(assistant.plan[0].status, "completed");
    assert.equal(assistant.text, "演示文稿已生成。");
    assert.doesNotMatch(JSON.stringify(assistant), /plan_revision_decision|addedSteps/);
  }
});

test("Router conversation history projects an old cached state echo without rewriting its stored record", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const store = new ControlPlaneStore(database);
    await store.ready();
    await store.seedRuntimes([{ id: "cloud", endpoint: "http://cloud", profile: "general", capabilities: [], maxConcurrentRuns: 2, activeRunCount: 0, status: "ready" }], 1000);
    await store.heartbeat({ runtimeId: "cloud", activeRunCount: 0, queuedRunCount: 0, status: "ready", observedAt: 1000 });
    const router = new RouterService({ store, now: () => 1000, endpointFactory: () => ({ dispatch: async () => ({ remoteRunId: "run-21a5" }) }) });
    const assignment = await router.submit({ tenantId: "tenant", ownerUserId: "owner", conversationId: "conversation", clientMessageId: "message", input: "把文件合并", requestedModelKey: "model" });
    await store.observeRun(assignment.id, { remoteRunId: "run-21a5", status: "completed", output: echo }, 2000);
    const history = await router.conversation("tenant", "owner", "conversation");
    assert.equal(history?.turns[0].finalTurn?.assistantOutput, publicRuntimeDeliveryText(echo));
    const stored = await database.prepare("SELECT assistant_output FROM mr_turns WHERE assignment_id = ?").get(assignment.id);
    assert.equal(stored.assistant_output, echo);
  } finally { await database.close(); }
});
