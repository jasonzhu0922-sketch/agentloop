import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { decideConversationWork } from "../src/runtime/conversation-resolution.ts";
import { createRuntimeClock } from "../src/runtime/runtime-clock.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import type { ConversationIntentExternalContext } from "../src/runtime/resolver-binding.ts";
import type { RuntimeEvent } from "../src/runtime/contracts.ts";

for (const genuine of [false, true]) test("scope conflict repairs the owning decision: " + (genuine ? "retain real refresh" : "remove mistaken refresh"), async () => {
  const input = genuine ? "重新查询最新数据" : "你不记得我让你记住的偏好了？";
  const result = { schema: "agentloop.resultRef/v1" as const, resultId: "rr_2a24dead-6f66-49be-bc38-c29cc65d488c" };
  const context: ConversationIntentExternalContext = {
    runId: "now", submissionRunIds: {}, sources: [], visibleDirectories: [], runtimeClock: createRuntimeClock(1700000000000, "UTC"),
    conversationWorkingSet: { priorRuns: [{ runId: "before", input: "告诉我你记得什么", status: "completed", position: 1 }],
      runCount: 1, goalCandidateRunIds: ["before"], planCursors: [], failedBoundaries: [],
      resultCards: [{ producer: { runId: "before" }, result, payloadSha256: "b".repeat(64), kind: "run" }],
      reusableArtifacts: [] } as any,
  };
  let calls = 0; const events: RuntimeEvent[] = [];
  const decision = await decideConversationWork(testDecisions, { completeWithRequestTelemetry: async request => {
    calls++;
    if (calls === 1) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "initial", name: "resolve_conversation_turn",
      arguments: { relation: "challenge_prior", effectiveGoal: input, inputs: [{ id: "result_candidate_1" }],
        taskIntent: { operation: "answer", fileRequests: [] }, evidenceStrategy: "none",
        scopeChanges: [{ dimension: "refresh", sourceQuote: input }] } }] };
    assert.equal(request.tools[0].name, "submit_conversation_turn_correction");
    const correction = { edits: genuine ? [{ pointer: "/evidenceStrategy", value: "source_grounded" }]
      : [{ pointer: "/scopeChanges", remove: true }] };
    assert.equal(z.fromJSONSchema(request.tools[0].inputSchema as any).safeParse(correction).success, true,
      "the correction must be expressible by the actual offered schema");
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "fix", name: request.tools[0].name, arguments: correction }] };
  } }, async event => { events.push(event); }, input, [], context);
  assert.equal(calls, 2);
  assert.equal(decision.resolution.inputs[0].kind, "result");
  assert.equal(decision.resolution.targetRunId, "before");
  assert.equal(decision.resolution.effectiveGoal, input);
  assert.equal(decision.resolution.scopeChanges?.length ?? 0, genuine ? 1 : 0);
  assert.equal(decision.resolution.evidenceStrategy, genuine ? "source_grounded" : "none");
  assert.equal(events.filter(event => event.type === "conversation.turn.resolution_rejected").length, 1);
  assert.equal(events.find(event => event.type === "conversation.turn.resolution_rejected")?.data.boundary, undefined,
    "a scope conflict is not a historical source identity failure");
  assert.equal(events.some(event => event.type === "conversation.history.read"), false);
});
