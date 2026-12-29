import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AppDatabase } from "../src/storage/database.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import type { AgentLoopMemoryPlugin, InteractionMemoryProjection } from "../src/runtime/memory-plugin.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { TEST_MODEL_LIMITS, approvingTestAssessor } from "./runtime-test-helpers.ts";
import { catalogContext, captureCatalogRequest } from "./fixtures/resolver-catalog.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";

for (const mode of ["unavailable", "unknown", "partial", "available"] as const)
test("Runtime preserves memory read coverage through Resolver and execution: " + mode, async t => {
  const database = new AppDatabase(":memory:");
  const workspaceRoot = await mkdtemp(join(tmpdir(), "memory-read-state-"));
  let planning = 0, execution = 0, runId = "";
  const saved: InteractionMemoryProjection = { schema: "agentloop.memoryProjection/v1", id: "saved", runId: "",
    target: "response", memoryEpoch: 1, memoryRevisionIds: ["fact"], retrievalReasons: [], contentHash: "hash",
    createdAt: 1, expiresAt: 4e12, guidance: {}, preferences: [], facts: [
      { memoryRevisionId: "fact", subtype: "profile.test", value: { favoriteColor: "blue" }, stale: false },
    ], promptMarkdown: "Saved user fact: favorite color blue." };
  const memory: AgentLoopMemoryPlugin = {
    name: "read-fixture",
    async recall(input) {
      if (mode === "unavailable") throw new Error("storage temporarily unavailable");
      if (mode !== "unknown") await input.onDiagnostic?.({
        eligibleRevisionIds: mode === "partial" ? ["fact", "other"] : ["fact"], semanticStatus: "disabled",
        semanticElapsedMs: 0, semanticScores: [], projectedRevisionIds: ["fact"],
        budgetExcludedRevisionIds: mode === "partial" ? ["other"] : [],
      });
      return { ...saved, runId: input.runId };
    },
    commitExplicit: async () => ({ kind: "not_applicable" }),
    enqueueSettlement: async () => ({ kind: "enqueued", settlementJobId: "job", enqueuedAt: 1 }),
  };
  const service = new RunService({ database, workspaceRoot, skills: new SkillService(database),
    decisions: { ...testDecisions, workPolicy: { allowFirstAnswer: false, allowFirstMethods: false, allowReplan: true } },
    memory, assessorFactory: approvingTestAssessor,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      const context = request.runtimeContext!.content;
      runId = request.runId;
      if (request.phase === "planning") {
        planning++;
        assert.match(context, new RegExp('"status":"' + mode + '"'));
        assert.match(request.systemPrompt, /do not prove that the user never saved/);
        if (mode !== "unavailable") assert.match(context, /priorFacts.*favoriteColor/);
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "intent", name: "resolve_conversation_turn",
          arguments: { relation: "new_goal", inputs: [], effectiveGoal: "Report the saved facts and current read limitations.",
            taskIntent: { operation: "answer", fileRequests: [] } } }] };
      }
      execution++;
      assert.match(context, /memory_read_state/);
      assert.match(context, new RegExp('"status":"' + mode + '"'));
      assert.match(context, /empty projection.*do not prove/);
      return { content: mode === "available" ? "You saved a preference for blue." : "I cannot confirm the full saved memory list from this read.",
        finishReason: "stop", toolCalls: [] };
    } }),
  });
  t.after(async () => { await service.closeRunEvents(); await database.close(); await rm(workspaceRoot, { recursive: true, force: true }); });
  const run = await service.executeConversation("owner", "What do you remember?");
  assert.equal(run.status, "completed");
  assert.equal(planning, 1); assert.equal(execution, 1);
  const events = await service.events("owner", run.id);
  assert.ok(events.some(event => event.type === "plan.admitted"), "the bound decision reaches the normal Plan admission path");
  assert.ok(runId);
});

for (const Model of [OpenAICompatibleModel, ResponsesModel])
test("memory status and saved facts survive the actual " + Model.name + " request layout", async t => {
  const context = catalogContext();
  context.memoryReadState = { status: "partial", eligibleCount: 2, projectedCount: 1 };
  context.priorFacts = [{ memoryRevisionId: "fact", subtype: "profile.color", value: { color: "blue" }, stale: false }];
  const { request } = await captureCatalogRequest(context, "What do you remember?");
  const bodies: any[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json(Model === ResponsesModel ? { status: "completed", output_text: "OK" }
      : { choices: [{ finish_reason: "stop", message: { content: "OK" } }] });
  });
  const model = new Model({ baseUrl: "https://memory.example.test/v1", apiKey: "test", model: "test", ...TEST_MODEL_LIMITS, maxAttempts: 1 });
  for (const layout of ["stable-prefix-v1", "history-prefix-v1"] as const) {
    await model.complete({ ...request, promptLayout: layout });
    const wire = JSON.stringify(bodies.at(-1));
    assert.match(wire, /memoryReadState/); assert.match(wire, /partial/);
    assert.match(wire, /profile.color/);
    assert.doesNotMatch(wire, /contextSources|promptSections/);
  }
});

test("a first answer cannot publish a memory revision replaced before execution admission", async t => {
  const database = new AppDatabase(":memory:");
  const workspaceRoot = await mkdtemp(join(tmpdir(), "memory-version-"));
  let reads = 0, requests = 0;
  const memory: AgentLoopMemoryPlugin = {
    name: "versioned-memory",
    async recall(input) {
      const revision = ++reads === 1 ? "old" : "current";
      await input.onDiagnostic?.({ eligibleRevisionIds: [revision], semanticStatus: "disabled", semanticElapsedMs: 0,
        semanticScores: [], projectedRevisionIds: [revision], budgetExcludedRevisionIds: [] });
      return { schema: "agentloop.memoryProjection/v1", id: revision, runId: input.runId, target: "response",
        memoryEpoch: revision === "old" ? 1 : 2, memoryRevisionIds: [revision], retrievalReasons: [], contentHash: revision,
        createdAt: 1, expiresAt: 4e12, preferences: [], facts: [], guidance: {},
        promptMarkdown: "The current saved address is " + revision };
    },
    commitExplicit: async () => ({ kind: "not_applicable" }),
    enqueueSettlement: async () => ({ kind: "enqueued", settlementJobId: "job", enqueuedAt: 1 }),
  };
  const service = new RunService({ database, workspaceRoot, skills: new SkillService(database), memory,
    decisions: testDecisions, assessorFactory: approvingTestAssessor,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      requests++;
      if (request.phase === "planning") return { content: "", finishReason: "tool_calls",
        toolCalls: [{ id: "answer", name: "submit_first_decision", arguments: { output: "The saved address is old." } }] };
      assert.match(request.runtimeContext!.content, /saved address is current/);
      return { content: "The saved address is current.", finishReason: "stop", toolCalls: [] };
    } }),
  });
  t.after(async () => { await service.closeRunEvents(); await database.close(); await rm(workspaceRoot, { recursive: true, force: true }); });
  const run = await service.executeConversation("owner", "What do you remember?");
  assert.equal(run.status, "completed");
  assert.equal(run.output, "The saved address is current.");
  assert.equal(requests, 2, "only a changed formal basis requires execution to reconsider the provisional answer");
});
