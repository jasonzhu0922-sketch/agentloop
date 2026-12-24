import { conversationDecisionResponse } from "./runtime-test-helpers.ts";
import { userRequestQuote } from "./runtime-test-helpers.ts";
import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import { conversationDecisionToolName } from "./runtime-test-helpers.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { RunService } from "../src/runtime/run-service.ts";
import { createRuntimeCapabilitySnapshotFromSources } from "../src/runtime/capability-snapshot.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { AppError } from "../src/shared/errors.ts";
import type { RuntimeTool } from "../src/tools/tool-registry.ts";
import { approvingTestAssessor, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

function fixtureTool(name: string, transport: string): RuntimeTool {
  return {
    name, description: "Find items in the authorized archive.",
    capabilities: [{ id: "custom_archive.find", category: "read", label: "Find archive items" }], source: {
      id: `${transport}.unseen-service`, displayName: `${transport} archive service`, transport, aliases: ["unseen-service"],

    },
    inputSchema: { type: "object", properties: { privateInputField: { type: "string" } } },
    executionMode: "parallel", replaySafe: true, parse: (input) => input,
    execute: async () => { throw new Error("Catalog discovery must not invoke a tool"); },
  };
}

function resolution(mode: "execute" | "reply" | "clarify", goal: string, controlName: string, catalogNeeds?: import("../src/runtime/catalog-needs.ts").CatalogNeeds) {
  if (mode === "clarify") return { content: "", finishReason: "tool_calls" as const, toolCalls: [{
    id: "missing-decision", name: controlName === "submit_first_decision" ? controlName : "clarify_goal", arguments: {
      subject: "目标", question: "请补充要查询的主题或目标。", rationale: "The user has not selected the essential target." },
  }] };
  return {
    content: "", finishReason: "tool_calls" as const,
    toolCalls: [{ id: "resolve", name: controlName, arguments: {
      mode, relation: "new_goal", inputs: [], effectiveGoal: goal,
      ...(catalogNeeds === undefined ? {} : { catalogNeeds }),
      taskIntent: { fileRequests: [], operation: mode === "reply" ? "answer" : "lookup" },
      evidenceStrategy: mode === "execute" ? "source_grounded" : "none",
      userConstraints: [], requiredCapabilityReferences: [],
      memoryAction: "none", memoryIntents: [],
    } }],
  };
}

function contextPayload(content: string) {
  const start = content.indexOf("\n");
  const end = content.lastIndexOf("\n");
  return JSON.parse(content.slice(start + 1, end));
}

for (const fixture of [
  { name: "data-analysis", input: "你看看你的skill 清单里有没有 data-analysis 这个技能", mode: "reply" },
  { name: "data-analysis", input: "你看看你的skill 清单里有没有 data-analysis 这个技能？", mode: "reply" },
  { name: "archive-query", input: "介绍一下 archive-query 的用途", mode: "reply" },
  { name: "archive-query", input: "用 archive-query 处理一下", mode: "clarify" },
] as const) {
  test(`Skill metadata cannot turn a resolved ${fixture.mode} into execution: ${fixture.input}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "agentloop-skill-reference-"));
    const database = new AppDatabase(":memory:");
    let replyCalls = 0;
    try {
      const skills = new SkillService(database);
      const skill = await skills.create("owner", {
        name: fixture.name, description: "Query and analyze authorized business data.",
        instructions: [
          "---", `name: ${fixture.name}`, "description: Query and analyze authorized business data.",
          "agentloop:", "  roles:", "    - primary_builder", "  artifactKinds:", "    - none",
          "  sourceKinds:", "    - database", "  producesEvidenceKinds:", "    - source_summary",
          "    - record_counts", "---", "PRIVATE DATABASE WORKFLOW",
        ].join("\n"),
      });
      assert.deepEqual(skill.agentLoop?.sourceKinds, ["database"]);
      const output = fixture.mode === "reply" ? `清单中有 ${fixture.name}，可用于查询和分析业务数据。` : "请说明要处理的具体对象和任务。";
      const runs = new RunService({ decisions: testDecisions, database, skills, workspaceRoot: root,
        assessorFactory: () => approvingTestAssessor(),
        modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
          if (request.runId.startsWith("conversation-turn:")) {
            const catalog = contextPayload(request.runtimeContext!.content).availableSkills;
            assert.ok(catalog.some((item: { name: string }) => item.name === fixture.name));
            return conversationDecisionResponse(request, resolution(fixture.mode, fixture.input, conversationDecisionToolName(request), { skills: true }));
          }
          replyCalls += 1;
          assert.equal(request.phase, "execution", "a metadata reply needs no model-generated execution plan");
          assertReplyTools(request.tools, fixture.mode);
          assert.doesNotMatch(request.runtimeContext!.content, /PRIVATE DATABASE WORKFLOW/);
          if (fixture.mode === "reply") {
            assert.match(request.runtimeContext!.content, /available_skill_catalog/);
            assert.doesNotMatch(request.runtimeContext!.content, /runtime_capability_inventory/, "Skill metadata alone needs no external capability inventory");
            assert.ok(request.runtimeContext!.content.includes(skill.name));
          }
          return { content: output, finishReason: "stop", toolCalls: [] };
        } }),
      });
      const run = await runs.executeConversation("owner", fixture.input);
      if (fixture.mode === "clarify") {
        assert.equal(run.status, "running");
        assert.ok(await runs.currentHumanLoop("owner", run.id));
        assert.equal(replyCalls, 0, "missing input waits without a fabricated execution turn");
        assert.equal((await runs.events("owner", run.id)).some(event => event.type === "tool.dispatched"), false);
        assert.equal((await runs.events("owner", run.id)).some(event => event.type === "conversation.turn.resolution_rejected"), false);
        return;
      }
      assert.equal(run.status, "completed", run.output);
      assert.equal(run.output, output);
      assert.equal(replyCalls, 1);
      const events = await runs.events("owner", run.id);
      const resolved = events.find(event => event.type === "conversation.turn.resolved")!.data;
      assert.equal(resolved.mode, fixture.mode);
      assert.equal((resolved.taskIntent as { requiresExecution: boolean }).requiresExecution, false);
      assert.equal(resolved.evidenceDemand, "none");
      assert.deepEqual(resolved.userConstraints, []);
      assert.deepEqual(resolved.requiredCapabilityReferences, []);
      assert.equal(events.some(event => ["tool.dispatched", "planning.contract_failed"].includes(event.type)), false);
      const { plan } = await runs.plan("owner", run.id);
      assert.deepEqual(plan.selectedSkillIds, []);
    } finally { database.close(); await rm(root, { recursive: true, force: true }); }
  });
}

test("mandatory instruction Skill invocation cannot be misclassified as a reply and reported unavailable", async () => {
  const root = await mkdtemp(join(tmpdir(), "agentloop-instruction-skill-"));
  const database = new AppDatabase(":memory:");
  try {
    const skills = new SkillService(database);
    const skill = await skills.create("owner", { name: "instruction-workflow", description: "Follow the packaged workflow", instructions: "Use the three instruction steps." });
    let calls = 0;
    const input = "请使用 instruction-workflow 执行包内流程，并在对话中回复结果。";
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills, workspaceRoot: root,
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        calls += 1;
        if (calls > 1) assert.match(request.runtimeContext!.content, /mode=reply cannot invoke a Skill workflow/);
        const response = conversationDecisionResponse(request, resolution(calls === 1 ? "reply" : "execute", input, conversationDecisionToolName(request)));
        Object.assign(response.toolCalls[0]!.arguments, { evidenceStrategy: "none", requiredCapabilityReferences: [{ kind: "skill", reference: skill.name }] });
        if (calls > 1) return { ...response, toolCalls: [{ id: "fix", name: "submit_conversation_turn_correction", arguments: { replacement: response.toolCalls[0]!.arguments } }] };
        return response;
      } }),
      compiledPlan: () => ({ plan: async task => {
        assert.equal(task.responseOnly, undefined);
        assert.equal(task.canonicalState.intent.turnResolution?.mode, "execute");
        assert.ok(task.availableSkills.some(item => item.id === skill.id));
        throw new AppError("PLANNING_ERROR", "mandatory_instruction_reached_planner", 422);
      } }),
    });
    await assert.rejects(runs.executeConversation("owner", input), /mandatory_instruction_reached_planner/);
    assert.equal(calls, 1);
    assert.equal((await database.prepare("SELECT COUNT(*) AS n FROM run_events WHERE type='planning.capability.unavailable'").get() as { n: number }).n, 0);
  } finally { database.close(); await rm(root, { recursive: true, force: true }); }
});

test("an unresolved target uses the current input control after seeing authorized Skill metadata", async () => {
  const root = await mkdtemp(join(tmpdir(), "agentloop-clarify-review-"));
  const database = new AppDatabase(":memory:");
  try {
    const skills = new SkillService(database);
    await skills.create("owner", { name: "archive-search", description: "Search private catalog metadata", instructions: "PRIVATE SKILL BODY" });
    let calls = 0;
    const goal = "帮我查找一些东西，但我还没有确定主题";
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills, workspaceRoot: root,
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async (request) => {
        assert.ok(request.runId.startsWith("conversation-turn:"));
        calls += 1;
        const context = contextPayload(request.runtimeContext!.content);
        assert.ok(context.availableSkills.some((skill: { name: string; description: string }) =>
          skill.name === "archive-search" && skill.description === "Search private catalog metadata"));
        assert.doesNotMatch(request.runtimeContext!.content, /PRIVATE SKILL BODY/);
        return conversationDecisionResponse(request, resolution("clarify", goal, conversationDecisionToolName(request)));
      } }),
      compiledPlan: () => ({ plan: async (task) => {
        throw new Error("A missing user target must pause before creating a Plan");
      } }),
    });
    const run = await runs.executeConversation("owner", goal);
    assert.equal(run.status, "running");
    assert.ok(await runs.currentHumanLoop("owner", run.id));
    assert.equal(calls, 1);
    const events = await runs.events("owner", run.id);
    assert.equal(events.some(event => ["tool.dispatched", "plan.admitted", "conversation.turn.resolution_rejected"].includes(event.type)), false);
  } finally { database.close(); await rm(root, { recursive: true, force: true }); }
});

test("a materially ambiguous request pauses once without a tool or a model Plan", async () => {
  const root = await mkdtemp(join(tmpdir(), "agentloop-clarify-ambiguous-"));
  const database = new AppDatabase(":memory:");
  try {
    const skills = new SkillService(database);
    await skills.create("owner", { name: "archive-search", description: "Search an archive", instructions: "Search the archive." });
    let calls = 0;
    const runs = new RunService({ decisions: testDecisions, database, skills, workspaceRoot: root, assessorFactory: () => approvingTestAssessor(),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async (request) => {
        if (request.runId.startsWith("conversation-turn:")) { calls += 1; return conversationDecisionResponse(request, resolution("clarify", "Which archive and topic?", conversationDecisionToolName(request))); }
        assertReplyTools(request.tools, "clarify");
        return { content: "请说明要查询哪个目录和主题。", finishReason: "stop", toolCalls: [] };
      } }),
    });
    const run = await runs.executeConversation("owner", "查找一些东西");
    assert.equal(run.status, "running");
    assert.ok(await runs.currentHumanLoop("owner", run.id));
    assert.equal(calls, 1);
    const events = await runs.events("owner", run.id);
    assert.equal(events.some(event => event.type === "conversation.turn.resolution_rejected"), false);
    assert.equal(events.some((event) => event.type === "tool.dispatched"), false);
  } finally { database.close(); await rm(root, { recursive: true, force: true }); }
});

test("intent resolution sees the authorized Run capability catalog before deciding mode, and Planner reuses it", async () => {
  const root = await mkdtemp(join(tmpdir(), "agentloop-intent-catalog-"));
  const database = new AppDatabase(":memory:");
  const dynamic = fixtureTool("dynamic_archive_find", "connector");
  const core = fixtureTool("core_archive_find", "mcp");
  const order: string[] = [];
  const goal = "Search my authorized archive for a specific topic and summarize up to five matching items.";
  try {
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database, skills: new SkillService(database), workspaceRoot: root, tools: [core],
      runToolProvider: { resolve: async (request) => {
        order.push("discover");
        assert.deepEqual(request.connectionIds, ["chosen-connection"]);
        assert.equal(request.actorUserId, "owner");
        return [dynamic];
      } },
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async (request) => {
        order.push("resolve-intent");
        assert.deepEqual(order, ["discover", "resolve-intent"]);
        assert.deepEqual(request.tools.map((tool) => tool.name), ["resolve_conversation_turn", "clarify_goal"]);
        const context = contextPayload(request.runtimeContext!.content);
        assert.deepEqual(context.inputCandidates, []);
        assert.equal(context.currentUserAttachments, undefined);
        assert.equal(context.earlierUploads, undefined);
        const metadata = context.availableTools.find((tool: any) => tool.source?.id === dynamic.source?.id);
        assert.equal(metadata.description, dynamic.description);
        assert.ok(context.runtimeCapabilityInventories.every((snapshot: any) =>
          snapshot.sources.every((source: any) => !("operations" in source) && !("capabilities" in source))));
        assert.deepEqual(metadata.source, dynamic.source);
        assert.equal(metadata.name, undefined);
        assert.ok(context.availableTools.some((tool: any) => tool.source?.id === core.source?.id));
        assert.equal(request.runtimeContext!.content.includes("privateInputField"), false, "intent gets metadata, not invocation schemas");
        assert.match(request.systemPrompt, /Test resolver for conversation/);
        const resolver = request.tools[0]!.inputSchema as any;
        assert.deepEqual(resolver.properties.requiredCapabilityReferences.default, []);
        assert.match(resolver.properties.requiredCapabilityReferences.description, /even when absent from the catalog/);
        return conversationDecisionResponse(request, resolution("execute", goal, conversationDecisionToolName(request)));
      } }),
      compiledPlan: () => ({ plan: async (task) => {
        order.push("plan");
        assert.notEqual(task.responseOnly, true);
        assert.ok(task.availableTools?.some((tool) => tool.name === dynamic.name));
        assert.ok(task.availableCapabilities?.some((capability) => capability.id === "custom_archive.find"));
        assert.deepEqual(task.canonicalState.intent.turnResolution?.requiredCapabilityReferences, []);
        throw new AppError("PLANNING_ERROR", "catalog_reached_planner", 422);
      } }),
    });
    await assert.rejects(runs.executeConversation("owner", goal, { connectorConnectionIds: ["chosen-connection"] }), /catalog_reached_planner/);
    assert.deepEqual(order, ["discover", "resolve-intent", "plan"], "the selected provider must be materialized only once");
    const events = await database.prepare("SELECT type FROM run_events").all() as Array<{ type: string }>;
    assert.equal(events.some((event) => event.type === "tool.dispatched"), false);
  } finally { database.close(); await rm(root, { recursive: true, force: true }); }
});

for (const mode of ["reply", "clarify"] as const) {
  test(`capability metadata does not force Tool invocation in ${mode} turns`, async () => {
    const root = await mkdtemp(join(tmpdir(), `agentloop-catalog-${mode}-`));
    const database = new AppDatabase(":memory:");
    const tool = fixtureTool("archive_find", "connector");
    let discoveries = 0;
    const goal = mode === "reply" ? "Hello" : "Find some items; I have not decided which archive or topic yet.";
    try {
      const runs = new RunService({ decisions: testDecisions,
        database, skills: new SkillService(database), workspaceRoot: root,
        assessorFactory: () => approvingTestAssessor(),
        runToolProvider: { resolve: async () => { discoveries += 1; return [tool]; } },
        modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async (request) => {
          if (request.runId.startsWith("conversation-turn:")) {
            assert.ok(contextPayload(request.runtimeContext!.content).availableTools.some((item: any) => item.source?.id === tool.source?.id));
            return conversationDecisionResponse(request, resolution(mode, goal, conversationDecisionToolName(request)));
          }
          assertReplyTools(request.tools, mode);
          // A registered, Run-authorized method can remain a local option;
          // its catalog presence never requires an invocation.
          return { content: mode === "reply" ? "Hello." : "Which archive and topic do you want?", finishReason: "stop", toolCalls: [] };
        } }),
      });
      const run = await runs.executeConversation("owner", goal, { connectorConnectionIds: ["chosen-connection"] });
      assert.equal(run.status, mode === "clarify" ? "running" : "completed");
      if (mode === "clarify") assert.ok(await runs.currentHumanLoop("owner", run.id));
      assert.equal(discoveries, 1);
      const events = await runs.events("owner", run.id);
      assert.equal(events.some(event => event.type === "tool.planned" && event.data.toolName === tool.name), false,
        "capability metadata alone must not cause the business operation to run");
      if (mode === "reply") assert.equal(events.find((event) => event.type === "conversation.turn.resolved")?.data.mode, mode);
      else assert.equal(events.some(event => event.type === "conversation.turn.resolution_rejected"), false);
      assert.equal(events.some((event) => event.type === "tool.dispatched"), false);
    } finally { database.close(); await rm(root, { recursive: true, force: true }); }
  });
}

test("intent catalog honors empty connection selection and dangerous-tool restrictions", async () => {
  const root = await mkdtemp(join(tmpdir(), "agentloop-intent-no-connections-"));
  const database = new AppDatabase(":memory:");
  let discoveries = 0;
  try {
    const runs = new RunService({ decisions: testDecisions,
      database, skills: new SkillService(database), workspaceRoot: root,
      assessorFactory: () => approvingTestAssessor(),
      runToolProvider: { resolve: async () => { discoveries += 1; return [fixtureTool("unselected_tool", "connector")]; } },
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async (request) => {
        if (request.runId.startsWith("conversation-turn:")) {
          const names = contextPayload(request.runtimeContext!.content).availableTools.map((tool: { name: string }) => tool.name);
          assert.equal(names.includes("unselected_tool"), false);
          assert.equal(names.includes("computer_run_command"), false);
          assert.equal(names.includes("computer_write_file"), false);
          return conversationDecisionResponse(request, resolution("reply", "Hello", conversationDecisionToolName(request)));
        }
        return { content: "Hello.", finishReason: "stop", toolCalls: [] };
      } }),
    });
    const run = await runs.executeConversation("owner", "Hello", { allowDangerousTools: false, connectorConnectionIds: [] });
    assert.equal(run.status, "completed");
    assert.equal(discoveries, 0);
  } finally { database.close(); await rm(root, { recursive: true, force: true }); }
});

test("a current authorized-capability reply receives a frozen redacted inventory without invoking services", async () => {
  const root = await mkdtemp(join(tmpdir(), "agentloop-capability-reply-"));
  const database = new AppDatabase(":memory:");
  const connector = fixtureTool("archive_find", "connector");
  const mcp = fixtureTool("archive_lookup", "mcp");
  const goal = "我当前已授权的服务能做什么？";
  try {
    const runs = new RunService({ decisions: testDecisions,
      database, skills: new SkillService(database), workspaceRoot: root, tools: [mcp],
      assessorFactory: () => approvingTestAssessor(),
      runToolProvider: { resolve: async () => [connector] },
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async (request) => {
        if (request.runId.startsWith("conversation-turn:")) return conversationDecisionResponse(request, resolution("reply", goal, conversationDecisionToolName(request), { capabilities: "run_authorized" }));
        assertReplyTools(request.tools);
        const content = request.runtimeContext!.content;
        assert.match(content, /agentloop\.runtimeCapabilitySnapshot\/v1/);
        assert.match(content, /connector archive service/);
        assert.match(content, /mcp archive service/);
        assert.equal(content.includes("privateInputField"), false, "schemas must not enter the reply context");
        assert.equal(content.includes("chosen-connection"), false, "connection identifiers must not enter the reply context");
        return { content: "已授权的服务可以检索归档内容。", finishReason: "stop" as const, toolCalls: [] };
      } }),
    });
    const run = await runs.executeConversation("owner", goal, { connectorConnectionIds: ["chosen-connection"] });
    assert.equal(run.status, "completed", run.output);
    const events = await runs.events("owner", run.id);
    const snapshotEvent = events.find((event) => event.type === "runtime.capability_snapshot.created");
    assert.ok(snapshotEvent, "the selected capability inventory is auditable");
    const snapshot = snapshotEvent.data.snapshot as { schema: string; scope: string; capturedAt: number; sources: Array<{ state: string; label: string }> };
    assert.equal(snapshot.schema, "agentloop.runtimeCapabilitySnapshot/v1");
    assert.equal(snapshot.scope, "run_authorized");
    assert.equal(typeof snapshot.capturedAt, "number");
    assert.deepEqual(snapshot.sources.map((source) => source.state), ["selected_for_run", "selected_for_run"]);
    assert.equal(JSON.stringify(snapshot).includes("chosen-connection"), false);
    assert.equal(events.some((event) => event.type === "tool.dispatched"), false);
  } finally { database.close(); await rm(root, { recursive: true, force: true }); }
});

test("an empty selected capability inventory is a truthful reply context", async () => {
  const root = await mkdtemp(join(tmpdir(), "agentloop-empty-capability-reply-"));
  const database = new AppDatabase(":memory:");
  const goal = "What can my currently authorized services do?";
  try {
    const runs = new RunService({ decisions: testDecisions,
      database, skills: new SkillService(database), workspaceRoot: root,
      assessorFactory: () => approvingTestAssessor(),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async (request) => {
        if (request.runId.startsWith("conversation-turn:")) return conversationDecisionResponse(request, resolution("reply", goal, conversationDecisionToolName(request), { capabilities: "run_authorized" }));
        assertReplyTools(request.tools);
        assert.match(request.runtimeContext!.content, /"sources":\[\]/);
        return { content: "No selected authorized service is available for this Run.", finishReason: "stop" as const, toolCalls: [] };
      } }),
    });
    const run = await runs.executeConversation("owner", goal, { connectorConnectionIds: [] });
    assert.equal(run.status, "completed", run.output);
    const events = await runs.events("owner", run.id);
    assert.equal(events.some((event) => event.type === "tool.dispatched"), false);
  } finally { database.close(); await rm(root, { recursive: true, force: true }); }
});

test("assessment receives the same frozen capability inventory as a capability reply", async () => {
  const root = await mkdtemp(join(tmpdir(), "agentloop-capability-assessment-"));
  const database = new AppDatabase(":memory:");
  const tool = fixtureTool("archive_find", "connector");
  const goal = "What can my currently authorized services do?";
  try {
    const runs = new RunService({ decisions: testDecisions,
      database, skills: new SkillService(database), workspaceRoot: root,
      runToolProvider: { resolve: async () => [tool] },
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async (request) => {
        if (request.runId.startsWith("conversation-turn:")) return conversationDecisionResponse(request, resolution("reply", goal, conversationDecisionToolName(request), { capabilities: "run_authorized" }));
        if (request.phase === "assessment") {
          const match = request.runtimeContext!.content.match(/<assessment_context source="server">\n([^\n]+)\n<\/assessment_context>/);
          assert.ok(match, "assessment must receive server-authored context");
          const context = JSON.parse(match[1]!);
          assert.equal(context.runtimeCapabilitySnapshot.schema, "agentloop.runtimeCapabilitySnapshot/v1");
          assert.equal(context.runtimeCapabilitySnapshot.sources[0].state, "selected_for_run");
          assert.match(context.resultContext.result.output, /authorized archive/);
          assert.match(request.systemPrompt, /Independently review/);
          assert.match(request.systemPrompt, /Use only supplied evidence/);
          return { content: "", finishReason: "tool_calls" as const, toolCalls: [{
            id: "assessment", name: "submit_review", arguments: { findings: [],
            },
          }] };
        }
        assertReplyTools(request.tools);
        return { content: "The authorized archive service can find archive items.", finishReason: "stop" as const, toolCalls: [] };
      } }),
    });
    const run = await runs.executeConversation("owner", goal, { connectorConnectionIds: ["chosen-connection"] });
    assert.equal(run.status, "completed", run.output);
    const events = await runs.events("owner", run.id);
    assert.equal(events.find((event) => event.type === "delivery.checked")?.data.approved, true);
    assert.equal(events.some((event) => event.type === "tool.dispatched"), false);
  } finally { database.close(); await rm(root, { recursive: true, force: true }); }
});

test("a system-wide MCP inventory uses configured scope, not the selected-Run inventory", async () => {
  const root = await mkdtemp(join(tmpdir(), "agentloop-configured-capability-reply-"));
  const database = new AppDatabase(":memory:");
  const selected = fixtureTool("selected_archive_find", "connector");
  const goal = "系统当前已接入的 MCP 工具有什么能力？";
  const configured = createRuntimeCapabilitySnapshotFromSources({
    scope: "runtime_configured",
    capturedAt: 1,
    sources: [{
      label: "Route guidance service",
      transport: "mcp",
      state: "loaded_for_runtime",
      operations: [{ label: "plan_route", capabilities: [{ id: "route.plan", category: "navigation", label: "Plan a route" }], description: "Plan a route at https://internal.example/route with secret=route-secret-value without invoking it." }],
      identityValues: ["private-route-key", "route-secret-alias"],
    }],
  });
  try {
    const runs = new RunService({ decisions: testDecisions,
      database, skills: new SkillService(database), workspaceRoot: root,
      runToolProvider: { resolve: async () => [selected] },
      runtimeCapabilitySnapshotProvider: () => [configured],
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async (request) => {
        if (request.runId.startsWith("conversation-turn:")) {
          const context = contextPayload(request.runtimeContext!.content);
          assert.deepEqual(context.runtimeCapabilityInventories.map((item: { scope: string }) => item.scope), ["run_authorized", "runtime_configured"]);
          return conversationDecisionResponse(request, resolution("reply", goal, conversationDecisionToolName(request), { capabilities: "runtime_configured" }));
        }
        if (request.phase === "assessment") {
          const match = request.runtimeContext!.content.match(/<assessment_context source="server">\n([^\n]+)\n<\/assessment_context>/);
          assert.ok(match);
          const context = JSON.parse(match[1]!);
          assert.equal(context.runtimeCapabilitySnapshot.scope, "runtime_configured");
          assert.equal(context.runtimeCapabilityInventory.availability, "available");
          return { content: "", finishReason: "tool_calls" as const, toolCalls: [{
            id: "assessment", name: "submit_review", arguments: { findings: [],
            },
          }] };
        }
        assertReplyTools(request.tools);
        const content = request.runtimeContext!.content;
        assert.match(content, /Route guidance service/);
        assert.match(content, /runtime_configured/);
        assert.equal(content.includes("connector archive service"), false, "only the requested scope enters the reply context");
        assert.equal(content.includes("private-route-key"), false, "configuration identity is redacted");
        assert.equal(content.includes("https://internal.example/route"), false, "endpoints are redacted");
        assert.equal(content.includes("route-secret-value"), false, "credential-like values are redacted");
        return { content: "已配置并加载的 Route guidance service 可规划路线。", finishReason: "stop" as const, toolCalls: [] };
      } }),
    });
    const run = await runs.executeConversation("owner", goal, { connectorConnectionIds: ["chosen-connection"] });
    assert.equal(run.status, "completed", run.output);
    const events = await runs.events("owner", run.id);
    const snapshots = events.filter((event) => event.type === "runtime.capability_snapshot.created")
      .map((event) => (event.data.snapshot as { scope: string }).scope);
    assert.deepEqual(snapshots, ["run_authorized", "runtime_configured"]);
    assert.equal(events.some((event) => event.type === "tool.dispatched"), false);
  } finally { database.close(); await rm(root, { recursive: true, force: true }); }
});

test("missing configured metadata cannot turn a selected-Run inventory into a system absence claim", async () => {
  const root = await mkdtemp(join(tmpdir(), "agentloop-missing-configured-capability-"));
  const database = new AppDatabase(":memory:");
  const goal = "列出所有已配置的 MCP 工具能力";
  try {
    const runs = new RunService({ decisions: testDecisions,
      database, skills: new SkillService(database), workspaceRoot: root,
      assessorFactory: () => approvingTestAssessor(),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async (request) => {
        if (request.runId.startsWith("conversation-turn:")) {
          const context = contextPayload(request.runtimeContext!.content);
          assert.deepEqual(context.runtimeCapabilityInventories.map((item: { scope: string }) => item.scope), ["run_authorized"]);
          return conversationDecisionResponse(request, resolution("reply", goal, conversationDecisionToolName(request), { capabilities: "runtime_configured" }));
        }
        assertReplyTools(request.tools);
        assert.match(request.runtimeContext!.content, /"availability":"not_provided"/);
        return { content: "此运行时没有提供“已配置 MCP 目录”的元数据，因此不能据本次运行的授权清单判断系统是否配置了服务。", finishReason: "stop" as const, toolCalls: [] };
      } }),
    });
    const run = await runs.executeConversation("owner", goal);
    assert.equal(run.status, "completed", run.output);
  } finally { database.close(); await rm(root, { recursive: true, force: true }); }
});

for (const goal of ["你有什么能力？", "你能帮我做些什么？", "Tell me how you can help."]) {
  test(`ordinary capability reply and assessment share the same descriptive evidence: ${goal}`, async () => {
    const database = new AppDatabase(":memory:");
    let executionCatalog: unknown;
    let assessed = false;
    try {
      const skills = new SkillService(database);
      const skill = await skills.create("owner", { name: "archive-notes", description: "Summarize archive notes", instructions: "PRIVATE WORKFLOW BODY" });
      const runs = new RunService({ decisions: testDecisions, assessmentMode: "advisory", database, skills,
        modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
          if (request.runId.startsWith("conversation-turn:")) return conversationDecisionResponse(request, resolution("reply", goal, conversationDecisionToolName(request), { capabilities: "run_authorized", skills: true }));
          if (request.phase === "assessment") {
            const context = JSON.parse(request.runtimeContext!.content.match(/<assessment_context source="server">\n([^\n]+)\n/)![1]!);
            assessed = true;
            assert.deepEqual(context.runtimeSkillCatalog, executionCatalog);
            assert.equal(request.tools.some(tool => tool.name === "load_skill"), false, "descriptive registration must not imply Skill activation");
            assert.equal(context.runtimeCapabilitySnapshot.scope, "run_authorized");
            assert.deepEqual(context.runtimeCapabilitySnapshot.sources, []);
            assert.doesNotMatch(request.runtimeContext!.content, /PRIVATE WORKFLOW BODY/);
            return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "assess", name: "submit_review", arguments: { findings: [],
            } }] };
          }
          assertReplyTools(request.tools);
          const prompt = `${request.systemPrompt}\n${request.runtimeContext!.content}`;
          const catalog = prompt.match(/<available_skill_catalog[^>]*>\n([^\n]+)\n/);
          assert.ok(catalog);
          executionCatalog = JSON.parse(catalog[1]!).skills;
          assert.deepEqual(executionCatalog, [{ id: skill.id, name: skill.name, description: skill.description }]);
          assert.match(prompt, /"scope":"run_authorized"/);
          return { content: "已注册 archive-notes Skill，可按其声明整理笔记。本次没有已授权的外部服务。", finishReason: "stop", toolCalls: [] };
        } }),
      });
      const run = await runs.executeConversation("owner", goal);
      assert.equal(run.status, "completed", run.output);
      assert.equal(assessed, true);
      assert.equal((await runs.events("owner", run.id)).some(event => event.type === "tool.dispatched"), false);
    } finally { database.close(); }
  });
}

function assertReplyTools(tools: readonly { name: string }[], mode: "reply" | "clarify" = "reply") {
  if (mode === "clarify") { assert.deepEqual(tools, []); return; }
  const names = tools.map(tool => tool.name);
  assert.ok(names.includes("read_result"));
  assert.equal(new Set(names).size, names.length);
  assert.equal(names.includes("computer_read_file"), true, "authorized base reads do not require another selection");
  assert.equal(names.includes("computer_run_command"), false);
  assert.equal(names.includes("computer_write_file"), false);
  assert.equal(names.includes("load_skill"), false, "an unselected Skill is not executable");
  assert.equal(names.includes("materialize_result_json"), false);
}


for (const suffix of ["", " Additional operational details remain execution-only.", "\n\nLong parameter instructions."]) test(`catalog is derived from the registered description: ${JSON.stringify(suffix)}`, async () => {
  const root = await mkdtemp(join(tmpdir(), "catalog-summary-")); const database = new AppDatabase(":memory:");
  const original = fixtureTool("archive_lookup", "mcp");
  const tool = { ...original, description: original.description + suffix };
  const { ToolRegistry } = await import("../src/tools/tool-registry.ts");
  const { createCapabilityGrant } = await import("../src/runtime/capability-grant.ts");
  const materialized = new ToolRegistry([tool]).materialize(createCapabilityGrant({ actorUserId: "owner", runId: "summary-test", depth: 0, allowedToolNames: [tool.name], allowedSkillIds: [] }));
  assert.equal(materialized.definitions[0].description, tool.description);
  assert.equal("catalogSummary" in materialized.definitions[0], false);
  const goal = "Create exactly one JSON file containing the supplied values.";
  let resolverSeen = false, plannerSeen = false;
  try {
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database), workspaceRoot: root, tools: [tool],
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        assert.ok(request.runId.startsWith("conversation-turn:"));
        const entry = contextPayload(request.runtimeContext!.content).availableTools.find((item: any) => item.source?.id === tool.source?.id);
        assert.equal(entry.description, original.description);
        assert.deepEqual(entry.source, original.source); resolverSeen = true;
        return { ...conversationDecisionResponse(request, resolution("execute", goal, conversationDecisionToolName(request))), toolCalls: [{ id: "resolve-summary", name: conversationDecisionToolName(request), arguments: {
          ...conversationDecisionResponse(request, resolution("execute", goal, conversationDecisionToolName(request))).toolCalls[0].arguments, evidenceStrategy: "none",
          taskIntent: { fileRequests: [{ targetId: "json", purpose: "JSON result", requestQuote: userRequestQuote(request), kind: "code", format: "json" }] },
        } }] };
      } }),
      compiledPlan: () => ({ plan: async task => {
        const entry = task.availableTools!.find(item => item.name === tool.name)!;
        assert.equal(entry.description, tool.description);
        assert.deepEqual(JSON.parse(JSON.stringify(entry)).source, original.source);
        plannerSeen = true; throw new AppError("PLANNING_ERROR", "intent-only boundary", 422);
      } }),
    });
    await assert.rejects(runs.executeConversation("owner", goal));
    assert.equal(resolverSeen, true); assert.equal(plannerSeen, true);
  } finally { await database.close(); await rm(root, { recursive: true, force: true }); }
});
