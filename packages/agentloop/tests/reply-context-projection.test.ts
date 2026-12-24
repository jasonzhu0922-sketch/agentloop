import { conversationDecisionResponse } from "./runtime-test-helpers.ts";
import { conversationDecisionArguments } from "./runtime-test-helpers.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRuntimeCapabilitySnapshotFromSources } from "../src/runtime/capability-snapshot.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { conversationTurnResolutionFromEvents } from "../src/runtime/resolver-binding.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { AppError } from "../src/shared/errors.ts";
import type { CatalogNeeds } from "../src/runtime/catalog-needs.ts";
import type { ModelResponse } from "../src/runtime/contracts.ts";
import type { RuntimeTool } from "../src/tools/tool-registry.ts";
import { approvingTestAssessor, conversationDecisionToolName, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";

const describe = "EXACT_CATALOG_OPERATION " + "registered metadata ".repeat(700);
const external: RuntimeTool = {
  name: "archive_read", description: describe, source: { id: "private-archive", displayName: "CATALOG_ONLY_SOURCE", transport: "mcp" },
  capabilities: [{ id: "archive.read", category: "information_retrieval" }],
  inputSchema: { type: "object", properties: { private_field: { type: "string" } } },
  executionMode: "parallel", parse: value => value, execute: async () => { throw Error("Metadata must not invoke a service"); },
};
const answer: ModelResponse = { content: "已答复。", finishReason: "stop", toolCalls: [] };
function resolve(control: string, goal: string, catalogNeeds?: unknown): ModelResponse {
  return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "resolve", name: control, arguments: {
    mode: "reply", relation: "new_goal", effectiveGoal: goal, inputs: [],
    taskIntent: { fileRequests: [] }, evidenceStrategy: "none", requiredCapabilityReferences: [],
    ...(catalogNeeds === undefined ? {} : { catalogNeeds }),
  } }] };
}

for (const input of ["你好", "谢谢", "解释‘能力目录’这个词的意思", "说明文档里 tools 一词的含义"]) {
  test(`a formal ordinary answer excludes descriptive catalogs while preserving base readers: ${input}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "agentloop-minimal-reply-")), db = new AppDatabase(":memory:");
    let firstDecisions = 0, executions = 0, assessed = false;
    try {
      const skills = new SkillService(db);
      await skills.create("owner", { name: "catalog-only-skill", description: "Unrelated registered workflow", instructions: "PRIVATE_SKILL_BODY" });
      const runs = new RunService({ decisions: testDecisions, database: db, skills, workspaceRoot: root, tools: [external],
        runtimeCapabilitySnapshotProvider: () => [createRuntimeCapabilitySnapshotFromSources({ scope: "runtime_configured", capturedAt: 1,
          sources: [{ label: "UNRELATED_FAILED_SOURCE", state: "load_failed", unavailableReason: "unrelated host configuration failure" }] })],
        assessorFactory: () => ({ assess: async input => {
          assessed = true;
          assert.equal(input.runtimeCapabilitySnapshot, undefined);
          assert.equal(input.runtimeCapabilityInventory, undefined);
          assert.equal(input.runtimeSkillCatalog, undefined);
          return approvingTestAssessor().assess(input);
        } }),
        modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
          if (request.runId.startsWith("conversation-turn:")) {
            firstDecisions++;
            return conversationDecisionResponse(request, resolve(conversationDecisionToolName(request), input));
          }
          executions++;
          assert.equal(request.phase, "execution");
          assert.doesNotMatch(request.runtimeContext!.content, /runtime_capability_inventory|runtime_capability_availability|available_skill_catalog|UNRELATED_FAILED_SOURCE|PRIVATE_SKILL_BODY/);
          for (const name of ["read_result", "computer_read_file"]) assert.ok(request.tools.some(tool => tool.name === name));
          return answer;
        } }),
      });
      const run = await runs.executeConversation("owner", input);
      assert.equal(run.status, "completed", run.output);
      assert.equal(firstDecisions, 1); assert.equal(executions, 1); assert.equal(assessed, true);
      const events = await runs.events("owner", run.id);
      assert.ok(events.some(event => event.type === "runtime.capability_snapshot.created"), "formal inventory is retained outside the model view");
      assert.ok(!events.some(event => event.type === "tool.dispatched"));
      const restored = conversationTurnResolutionFromEvents(events);
      assert.equal(restored?.catalogNeeds, undefined, "reopen cannot infer catalog needs from reply or vocabulary");
    } finally { db.close(); await rm(root, { recursive: true, force: true }); }
  });
}

for (const Model of [OpenAICompatibleModel, ResponsesModel]) for (const layout of ["stable-prefix-v1", "history-prefix-v1", "history-prefix-v2"] as const) {
  test(`${Model.name}/${layout}: final HTTP body follows catalog selection without changing Tools or turns`, async t => {
    const root = await mkdtemp(join(tmpdir(), "agentloop-reply-wire-")), db = new AppDatabase(":memory:");
    const wire: any[] = [], observed: any[] = [];
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
      wire.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify(Model === ResponsesModel
        ? { status: "completed", output_text: answer.content }
        : { choices: [{ finish_reason: "stop", message: { role: "assistant", content: answer.content } }] }), { headers: { "content-type": "application/json" } });
    });
    try {
      const skills = new SkillService(db);
      const skill = await skills.create("owner", { name: "catalog-skill", description: "EXACT_SKILL_DESCRIPTION", instructions: "PRIVATE_SKILL_BODY" });
      let needs: CatalogNeeds | undefined;
      const model = new Model({ baseUrl: "https://reply-contract.example.test/v1", apiKey: "test-only", model: "fixture", contextWindowTokens: 128000, maxOutputTokens: 4096, maxAttempts: 1 });
      const runs = new RunService({ decisions: testDecisions, database: db, skills, workspaceRoot: root, tools: [external], promptLayout: layout,
        assessorFactory: () => ({ assess: async input => {
          assert.deepEqual(input.runtimeSkillCatalog, needs?.skills ? [{ id: skill.id, name: skill.name, description: skill.description }] : undefined);
          assert.equal(input.runtimeCapabilitySnapshot?.scope, needs?.capabilities);
          return approvingTestAssessor().assess(input);
        } }),
        modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
          if (request.runId.startsWith("conversation-turn:")) return conversationDecisionResponse(request, resolve(conversationDecisionToolName(request), "答复本轮问题", needs));
          observed.push(request);
          return model.complete(request);
        } }),
      });
      for (const selection of [undefined, { capabilities: "run_authorized", skills: true }] as const) {
        needs = selection;
        const run = await runs.executeConversation("owner", "答复本轮问题");
        assert.equal(run.status, "completed", run.output);
        assert.deepEqual(conversationTurnResolutionFromEvents(await runs.events("owner", run.id))?.catalogNeeds, needs);
      }
      assert.equal(wire.length, 2, "one execution request per independent answer");
      assert.equal(/runtime_capability_inventory|available_skill_catalog/.test(JSON.stringify(wire[0])), false, "ordinary wire has no descriptive catalog blocks");
      const selectedWire = JSON.stringify(wire[1]);
      assert.match(selectedWire, /runtime_capability_inventory/); assert.match(selectedWire, /available_skill_catalog/);
      assert.match(selectedWire, /EXACT_CATALOG_OPERATION/); assert.match(selectedWire, /EXACT_SKILL_DESCRIPTION/);
      assert.doesNotMatch(selectedWire, /PRIVATE_SKILL_BODY/);
      const inventory = observed[1].runtimeContext.content.match(/<runtime_capability_inventory[^>]*>\n([^\n]+)\n/)[1];
      assert.doesNotMatch(inventory, /private-archive|private_field/, "descriptive evidence stays redacted, independently of executable schemas");
      assert.deepEqual(wire[0].tools, wire[1].tools, "catalog selection cannot change execution authority");
      assert.equal(observed[0].promptLayout, layout); assert.equal(observed[1].promptLayout, layout);
      assert.deepEqual(observed[0].systemPromptSections.sections.filter((s: any) => s.stability === "stable"),
        observed[1].systemPromptSections.sections.filter((s: any) => s.stability === "stable"));
      if (layout !== "stable-prefix-v1") {
        const items = wire[1].input ?? wire[1].messages;
        assert.ok(["system", "developer"].includes(items.at(-1).role), "Runtime tail retains native authority");
      }
      t.diagnostic(JSON.stringify({ protocol: Model.name, layout, ordinaryBytes: Buffer.byteLength(JSON.stringify(wire[0])), catalogBytes: Buffer.byteLength(selectedWire), toolCount: wire[0].tools.length }));
    } finally { db.close(); await rm(root, { recursive: true, force: true }); }
  });
}

test("invalid catalog needs are locally repaired without replacing valid goal or delivery", async () => {
  const root = await mkdtemp(join(tmpdir(), "agentloop-catalog-repair-")), db = new AppDatabase(":memory:");
  let decisions = 0, executions = 0;
  try {
    const runs = new RunService({ decisions: testDecisions, database: db, skills: new SkillService(db), workspaceRoot: root,
      assessorFactory: () => approvingTestAssessor(),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (request.runId.startsWith("conversation-turn:")) {
          if (++decisions === 1) return conversationDecisionResponse(request, resolve(conversationDecisionToolName(request), "当前授权范围的说明", { capabilities: "all_tools" }));
          assert.equal(request.tools[0].name, "submit_conversation_turn_correction");
          assert.match(JSON.stringify(request.tools[0].inputSchema), /catalogNeeds\/capabilities/);
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "fix", name: request.tools[0].name, arguments: { edits: [{ pointer: "/catalogNeeds/capabilities", value: "run_authorized" }] } }] };
        }
        executions++;
        assert.match(request.runtimeContext!.content, /"requestedScope":"run_authorized"/);
        return answer;
      } }),
    });
    const run = await runs.executeConversation("owner", "当前授权范围的说明");
    assert.equal(run.status, "completed", run.output); assert.equal(decisions, 2); assert.equal(executions, 1);
    const restored = conversationTurnResolutionFromEvents(await runs.events("owner", run.id));
    assert.equal(restored?.effectiveGoal, "当前授权范围的说明");
    assert.deepEqual(restored?.catalogNeeds, { capabilities: "run_authorized" });
  } finally { db.close(); await rm(root, { recursive: true, force: true }); }
});

test("revocation after resolution prevents a selected catalog from becoming an execution request", async () => {
  const root = await mkdtemp(join(tmpdir(), "agentloop-catalog-revoke-")), db = new AppDatabase(":memory:");
  let authorized = true, executions = 0;
  try {
    const runs = new RunService({ decisions: testDecisions, database: db, skills: new SkillService(db), workspaceRoot: root, tools: [external],
      decisionHost: { authorize: async () => { if (!authorized) throw new AppError("FORBIDDEN", "current_authorization_revoked", 403); } },
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (request.runId.startsWith("conversation-turn:")) {
          authorized = false;
          return conversationDecisionResponse(request, resolve(conversationDecisionToolName(request), "列出本次可用能力", { capabilities: "run_authorized", skills: true }));
        }
        executions++; return answer;
      } }),
    });
    await assert.rejects(runs.executeConversation("owner", "列出本次可用能力"), /current_authorization_revoked/);
    assert.equal(executions, 0, "descriptive metadata cannot retain revoked access");
  } finally { db.close(); await rm(root, { recursive: true, force: true }); }
});

for (const available of [false, true]) test(`product catalog keeps its own scope and explicit availability: ${available}`, async () => {
  const root = await mkdtemp(join(tmpdir(), "agentloop-product-catalog-")), db = new AppDatabase(":memory:");
  const snapshot = createRuntimeCapabilitySnapshotFromSources({ scope: "platform_catalog", capturedAt: 1,
    sources: [{ label: "PLATFORM_ONLY_SOURCE", state: "available_in_catalog", operations: [{ label: "catalog-operation", description: "EXACT_PRODUCT_DESCRIPTION" }] }] });
  try {
    const runs = new RunService({ decisions: testDecisions, database: db, skills: new SkillService(db), workspaceRoot: root, tools: [external],
      runtimeCapabilitySnapshotProvider: () => available ? [snapshot] : [],
      assessorFactory: () => ({ assess: async input => {
        assert.equal(input.runtimeCapabilitySnapshot?.scope, available ? "platform_catalog" : undefined);
        assert.deepEqual(input.runtimeCapabilityInventory, { requestedScope: "platform_catalog", availability: available ? "available" : "not_provided" });
        return approvingTestAssessor().assess(input);
      } }),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (request.runId.startsWith("conversation-turn:")) return conversationDecisionResponse(request, resolve(conversationDecisionToolName(request), "说明可安装的产品", { capabilities: "platform_catalog" }));
        const context = request.runtimeContext!.content;
        assert.equal(context.includes("EXACT_PRODUCT_DESCRIPTION"), available);
        assert.doesNotMatch(context, /available_skill_catalog/);
        const inventory = JSON.parse(context.match(/<runtime_capability_inventory[^>]*>\n([^\n]+)\n/)![1]!);
        assert.equal(inventory.runtimeCapabilitySnapshot?.scope, available ? "platform_catalog" : undefined);
        if (available) { assert.equal(inventory.runtimeCapabilitySnapshot.sources[0].state, "available_in_catalog"); assert.ok(inventory.runtimeCapabilitySnapshot.capturedAt > 1); }
        return answer;
      } }),
    });
    assert.equal((await runs.executeConversation("owner", "说明可安装的产品")).status, "completed");
  } finally { db.close(); await rm(root, { recursive: true, force: true }); }
});

test("the existing methods alternative carries catalog needs in the same first decision", async () => {
  const root = await mkdtemp(join(tmpdir(), "agentloop-methods-catalog-")), db = new AppDatabase(":memory:");
  let decisions = 0, executions = 0;
  try {
    const runs = new RunService({ decisions: testDecisions, database: db, skills: new SkillService(db), workspaceRoot: root,
      assessorFactory: () => approvingTestAssessor(),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (request.runId.startsWith("conversation-turn:")) {
          decisions++;
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "methods", name: "submit_first_decision", arguments: conversationDecisionArguments(request, {
            taskIntent: { fileRequests: [] }, skillIds: [], capabilityIds: [], evidenceStrategy: "none", catalogNeeds: { capabilities: "run_authorized" },
          }) }] };
        }
        executions++; assert.equal(request.phase, "execution");
        assert.match(request.runtimeContext!.content, /runtime_capability_inventory/);
        return answer;
      } }),
    });
    const run = await runs.executeConversation("owner", "说明本次范围");
    assert.equal(run.status, "completed", run.output); assert.equal(decisions, 1); assert.equal(executions, 1);
    assert.deepEqual(conversationTurnResolutionFromEvents(await runs.events("owner", run.id))?.catalogNeeds, { capabilities: "run_authorized" });
  } finally { db.close(); await rm(root, { recursive: true, force: true }); }
});

test("catalog repair survives a subsequent method-only correction", async () => {
  const root = await mkdtemp(join(tmpdir(), "agentloop-catalog-method-repair-")), db = new AppDatabase(":memory:");
  let decisions = 0, executions = 0;
  try {
    const runs = new RunService({ decisions: testDecisions, database: db, skills: new SkillService(db), workspaceRoot: root,
      assessorFactory: () => approvingTestAssessor(),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (request.runId.startsWith("conversation-turn:")) {
          decisions++;
          const name = request.tools[0].name;
          if (decisions === 1) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "methods", name: "submit_first_decision", arguments: conversationDecisionArguments(request, {
            taskIntent: { fileRequests: [] }, skillIds: ["missing"], capabilityIds: [], evidenceStrategy: "none", catalogNeeds: { capabilities: "invalid" },
          }) }] };
          if (decisions === 2) {
            assert.equal(name, "submit_conversation_turn_correction");
            return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "fix-catalog", name, arguments: { edits: [{ pointer: "/catalogNeeds/capabilities", value: "run_authorized" }] } }] };
          }
          assert.equal(name, "submit_first_decision");
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "fix-method", name, arguments: { skillIds: [] } }] };
        }
        executions++; assert.match(request.runtimeContext!.content, /"requestedScope":"run_authorized"/); return answer;
      } }),
    });
    const run = await runs.executeConversation("owner", "说明本次范围");
    assert.equal(run.status, "completed", run.output); assert.equal(decisions, 3); assert.equal(executions, 1);
    assert.deepEqual(conversationTurnResolutionFromEvents(await runs.events("owner", run.id))?.catalogNeeds, { capabilities: "run_authorized" });
  } finally { db.close(); await rm(root, { recursive: true, force: true }); }
});
