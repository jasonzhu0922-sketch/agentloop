import { conversationDecisionArguments } from "./runtime-test-helpers.ts";
import { userRequestQuote } from "./runtime-test-helpers.ts";
import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import { conversationDecisionToolName } from "./runtime-test-helpers.ts";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PlanProposal, PlanningDriver, TaskSpec } from "../src/planning/contracts.ts";
import type { ModelAdapter, ModelInvocation, ModelResponse } from "../src/runtime/contracts.ts";
import { ORIGINAL_INPUT_SCHEMA_TITLE } from "../src/runtime/resolver-control.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { AppError } from "../src/shared/errors.ts";
import { SourceRepository } from "../src/storage/repositories/source-repository.ts";
import type { RuntimeTool } from "../src/tools/tool-registry.ts";
import { approvingTestAssessor, singleStepTestPlanner, TEST_MODEL_LIMITS, testOwner } from "./runtime-test-helpers.ts";

test("stable general knowledge can be answered without invoking available readers", async () => {
  const database = new AppDatabase(":memory:");
  const question = "浙江省会是哪里？";
  const planner = new RecordingVisibleDirectoryPlanner();
  try {
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database),
      compiledPlan: () => planner, assessorFactory: () => approvingTestAssessor(),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, async complete(request) {
        if (request.runId.startsWith("conversation-turn:")) {
          const resolver = request.tools.find(tool => (tool.name === "submit_first_decision" || tool.name === "resolve_conversation_turn"))!;
          assert.match((resolver.inputSchema as any).properties.mode.description, /Defaults to reply/i);
          assert.match(request.systemPrompt, /Test resolver for conversation/);
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "intent", name: conversationDecisionToolName(request), arguments: conversationDecisionArguments(request, {
            mode: "reply", relation: "new_goal", inputs: [], effectiveGoal: question,
            taskIntent: { fileRequests: [], operation: "answer" },
            evidenceStrategy: "none", userConstraints: [],
            memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
          }) }] };
        }
        assert.ok(request.tools.some(tool => tool.name === "read_result"));
        assert.equal(request.tools.some(tool => tool.name === "computer_write_file"), false,
          "the injected conversation method does not pre-bind a writer; answering needs no tool call");
        return { content: "浙江省的省会是杭州。", finishReason: "stop", toolCalls: [] };
      } }),
    });
    const run = await runs.executeConversation("owner", question);
    assert.equal(run.status, "completed");
    assert.match(run.output ?? "", /杭州/);
    assert.deepEqual(planner.responseOnlyFlags, [true]);
    const events = await runs.events("owner", run.id);
    assert.equal(events.find((event) => event.type === "conversation.turn.resolved")?.data.mode, "reply");
    assert.equal(events.some((event) => event.type === "tool.completed"), false);
  } finally { await database.close(); }
});

test("content-relative before/after wording does not create a temporal scope", async () => {
  const database = new AppDatabase(":memory:");
  const question = "匹配行前后各两行是什么意思？";
  const planner = new RecordingVisibleDirectoryPlanner();
  let resolverCalls = 0;
  try {
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database),
      compiledPlan: () => planner, assessorFactory: () => approvingTestAssessor(),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, async complete(request) {
        if (request.runId.startsWith("conversation-turn:")) {
          resolverCalls++;
          const schema = request.tools[0].inputSchema as any;
          assert.ok(schema.properties.timeRequirements);
          assert.equal(schema.properties.temporalScope, undefined);
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "intent", name: conversationDecisionToolName(request), arguments: conversationDecisionArguments(request, {
            mode: "reply", relation: "new_goal", inputs: [], effectiveGoal: question,
            taskIntent: { fileRequests: [], operation: "answer" },
            evidenceStrategy: "none", userConstraints: [],
            memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
          }) }] };
        }
        return { content: "表示在每个匹配行前后各附上两行上下文。", finishReason: "stop", toolCalls: [] };
      } }),
    });
    const run = await runs.executeConversation("owner", question);
    assert.equal(run.status, "completed");
    assert.equal(resolverCalls, 1);
    assert.deepEqual(planner.responseOnlyFlags, [true]);
    const events = await runs.events("owner", run.id);
    assert.equal(events.some(event => event.type === "conversation.turn.resolution_rejected"), false);
    assert.equal(events.find(event => event.type === "conversation.turn.resolved")?.data.temporalScope, undefined);
    assert.equal(events.find(event => event.type === "conversation.turn.resolved")?.data.recurringTime, undefined);
  } finally { await database.close(); }
});

test("Computer Tool writes are isolated by conversation and reused by follow-up runs", async () => {
  const workspace = await fs.mkdtemp(join(tmpdir(), "agentloop-conversation-workspace-"));
  const database = new AppDatabase(":memory:");
  try {

    const skills = new SkillService(database);
    const owner = testOwner();
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database,
      skills,
      workspaceRoot: workspace,
      modelFactory: () => new ConversationWriteModel(),
      compiledPlan: () => singleStepTestPlanner(),
      assessorFactory: () => approvingTestAssessor(),
    });

    const first = await runs.execute(owner.user.id, "write shared.txt as first", {
      allowDangerousTools: true,
    });
    const second = await runs.execute(owner.user.id, "write followup.txt as second", {
      allowDangerousTools: true,
      conversationId: first.conversationId,
    });
    const third = await runs.execute(owner.user.id, "write shared.txt as third", {
      allowDangerousTools: true,
    });

    assert.equal(second.conversationId, first.conversationId);
    assert.notEqual(third.conversationId, first.conversationId);
    assert.equal(await fs.readFile(join(workspace, "conversations", first.conversationId!, "shared.txt"), "utf8"), "first\n");
    assert.equal(await fs.readFile(join(workspace, "conversations", first.conversationId!, "followup.txt"), "utf8"), "second\n");
    assert.equal(await fs.readFile(join(workspace, "conversations", third.conversationId!, "shared.txt"), "utf8"), "third\n");
    await assert.rejects(() => fs.stat(join(workspace, "shared.txt")));
  } finally {
    await database.close();
    await fs.rm(workspace, { recursive: true, force: true });
  }
});

test("uploaded source storage can be Runtime-owned while the work workspace stays shared", async () => {
  const workspace = await fs.mkdtemp(join(tmpdir(), "agentloop-shared-workspace-"));
  const sourceStorage = await fs.mkdtemp(join(tmpdir(), "agentloop-runtime-sources-"));
  const database = new AppDatabase(":memory:");
  try {
    const owner = testOwner();
    const runs = new RunService({ decisions: testDecisions,
      database,
      skills: new SkillService(database),
      workspaceRoot: workspace,
      sourceStorageRoot: sourceStorage,
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async () => ({ content: "unused", finishReason: "stop" as const, toolCalls: [] }) }),
    });
    await runs.ensureConversation(owner.user.id, "conversation-source-root", "upload a note");
    const source = await runs.uploadSource(owner.user.id, {
      conversationId: "conversation-source-root",
      originalName: "note.txt",
      content: Buffer.from("runtime-owned upload\n"),
    });
    const row = await database.prepare("SELECT storage_path FROM sources WHERE id = ?").get(source.id) as { storage_path: string };
    assert.ok(row.storage_path.startsWith(sourceStorage));
    assert.equal(row.storage_path.startsWith(workspace), false);
    assert.equal(await fs.readFile(row.storage_path, "utf8"), "runtime-owned upload\n");
  } finally {
    await database.close();
    await fs.rm(workspace, { recursive: true, force: true });
    await fs.rm(sourceStorage, { recursive: true, force: true });
  }
});

test("owner-scoped Runtime storage isolates workspaces and uploaded sources", async () => {
  const workspace = await fs.mkdtemp(join(tmpdir(), "agentloop-owner-workspace-"));
  const sourceStorage = await fs.mkdtemp(join(tmpdir(), "agentloop-owner-sources-"));
  const database = new AppDatabase(":memory:");
  try {
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database,
      skills: new SkillService(database),
      workspaceRoot: workspace,
      sourceStorageRoot: sourceStorage,
      ownerScopedWorkspace: true,
      modelFactory: () => new ConversationWriteModel(),
      compiledPlan: () => singleStepTestPlanner(),
      assessorFactory: () => approvingTestAssessor(),
    });
    const firstOwner = "owner/a";
    const secondOwner = "owner-b";
    const firstConversationId = "first-conversation";
    const secondConversationId = "second-conversation";
    await runs.ensureConversation(firstOwner, firstConversationId, "first owner workspace");
    await runs.ensureConversation(secondOwner, secondConversationId, "second owner workspace");
    await runs.execute(firstOwner, "write owner.txt as first", { allowDangerousTools: true, conversationId: firstConversationId });
    await runs.execute(secondOwner, "write owner.txt as second", { allowDangerousTools: true, conversationId: secondConversationId });
    const firstSource = await runs.uploadSource(firstOwner, { conversationId: firstConversationId, originalName: "brief.txt", content: Buffer.from("first source\n") });
    const secondSource = await runs.uploadSource(secondOwner, { conversationId: secondConversationId, originalName: "brief.txt", content: Buffer.from("second source\n") });

    assert.equal(await fs.readFile(join(workspace, "users", "user-owner%2Fa", "conversations", firstConversationId, "owner.txt"), "utf8"), "first\n");
    assert.equal(await fs.readFile(join(workspace, "users", "user-owner-b", "conversations", secondConversationId, "owner.txt"), "utf8"), "second\n");
    assert.equal(await fs.readFile(join(sourceStorage, "users", "user-owner%2Fa", "conversations", firstConversationId, "sources", firstSource.id, "original"), "utf8"), "first source\n");
    assert.equal(await fs.readFile(join(sourceStorage, "users", "user-owner-b", "conversations", secondConversationId, "sources", secondSource.id, "original"), "utf8"), "second source\n");
  } finally {
    await database.close();
    await fs.rm(workspace, { recursive: true, force: true });
    await fs.rm(sourceStorage, { recursive: true, force: true });
  }
});

test("Run visible directories are exposed as read-only planning and execution capability", async () => {
  const workspace = await fs.mkdtemp(join(tmpdir(), "agentloop-visible-workspace-"));
  const visible = await fs.mkdtemp(join(tmpdir(), "agentloop-visible-materials-"));
  const database = new AppDatabase(":memory:");
  try {
    await fs.writeFile(join(visible, "market-brief.md"), "Quarterly signal: local visible directory evidence.\n");

    const skills = new SkillService(database);
    const owner = testOwner();
    const planner = new VisibleDirectoryPlanner();
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database,
      skills,
      workspaceRoot: workspace,
      modelFactory: () => new VisibleDirectoryReadModel(),
      compiledPlan: () => planner,
      assessorFactory: () => approvingTestAssessor(),
    });

    const run = await runs.execute(owner.user.id, "读取 market-brief.md", {
      allowDangerousTools: true,
      visibleDirectories: [visible],
    });

    assert.equal(run.status, "completed");
    assert.match(run.output ?? "", /local visible directory evidence/);
    assert.equal(planner.visibleDirectoryCount, 1);
    assert.equal(planner.visibleToolAvailable, true);
    const started = (await runs.events(owner.user.id, run.id)).find((event) => event.type === "run.started");
    assert.equal(Array.isArray(started?.data.visibleDirectories), true);
  } finally {
    await database.close();
    await fs.rm(workspace, { recursive: true, force: true });
    await fs.rm(visible, { recursive: true, force: true });
  }
});

test("Conversation visible directories persist across follow-up runs until explicitly cleared", async () => {
  const workspace = await fs.mkdtemp(join(tmpdir(), "agentloop-bound-visible-workspace-"));
  const visible = await fs.mkdtemp(join(tmpdir(), "agentloop-bound-visible-materials-"));
  const database = new AppDatabase(":memory:");
  try {

    const skills = new SkillService(database);
    const owner = testOwner();
    const planner = new RecordingVisibleDirectoryPlanner();
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database,
      skills,
      workspaceRoot: workspace,
      modelFactory: () => new NoToolCompletionModel(),
      compiledPlan: () => planner,
      assessorFactory: () => approvingTestAssessor(),
    });

    const first = await runs.execute(owner.user.id, "bind visible directory", {
      allowDangerousTools: true,
      visibleDirectories: [visible],
    });
    assert.ok(first.conversationId);
    const second = await runs.execute(owner.user.id, "reuse bound visible directory", {
      allowDangerousTools: true,
      conversationId: first.conversationId,
    });

    assert.equal(second.conversationId, first.conversationId);
    assert.deepEqual(planner.visibleDirectoryCounts, [1, 1]);
    assert.deepEqual((await runs.getConversation(owner.user.id, first.conversationId)).conversation.visibleDirectories, [
      await fs.realpath(visible),
    ]);

    await runs.updateConversationVisibleDirectories(owner.user.id, first.conversationId, []);
    await runs.execute(owner.user.id, "after user removed visible directory", {
      allowDangerousTools: true,
      conversationId: first.conversationId,
    });
    assert.deepEqual(planner.visibleDirectoryCounts, [1, 1, 0]);
    assert.deepEqual((await runs.getConversation(owner.user.id, first.conversationId)).conversation.visibleDirectories, []);
  } finally {
    await database.close();
    await fs.rm(workspace, { recursive: true, force: true });
    await fs.rm(visible, { recursive: true, force: true });
  }
});

test("Conversation entry classifies with Runtime-owned external context handles", async () => {
  const workspace = await fs.mkdtemp(join(tmpdir(), "agentloop-auto-visible-workspace-"));
  const visible = await fs.mkdtemp(join(tmpdir(), "agentloop-auto-visible-materials-"));
  const database = new AppDatabase(":memory:");
  try {
    await fs.writeFile(join(visible, "performance.xlsx"), "xlsx-like fixture");

    const skills = new SkillService(database);
    const owner = testOwner();
    const planner = new RecordingVisibleDirectoryPlanner();
    const model = new ContextAwareConversationIntentModel();
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database,
      skills,
      workspaceRoot: workspace,
      modelFactory: () => model,
      compiledPlan: () => planner,
      assessorFactory: () => approvingTestAssessor(),
    });

    const executionRun = await runs.executeConversation(owner.user.id, "帮我分析一下这个绩效评价情况，注意分组打分差异", {
      allowDangerousTools: true,
      visibleDirectories: [visible],
    });
    const replyRun = await runs.executeConversation(owner.user.id, "刚才我问了什么？", {
      allowDangerousTools: true,
      conversationId: executionRun.conversationId,
    });

    assert.equal(executionRun.status, "completed");
    assert.equal(replyRun.status, "completed");
    assert.equal(model.intentCalls, 2);
    assert.match(model.intentContexts[0] ?? "", /agentloop\.conversationTurnContext\/v1/);
    assert.match(model.intentContexts[0] ?? "", /"kind":"visible_directory"/);
    // The directory grant remains available, but only the first task selected it.
    assert.deepEqual(planner.visibleDirectoryCounts, [1, 0]);
    assert.deepEqual(planner.workspaceDirectoryCounts, [1, 0]);
    assert.deepEqual(planner.structuredRequirements[0], [{ id: "group-score-difference", kind: "acceptance",
      statement: "分析时突出各组打分差异", basis: "explicit" }]);
    assert.deepEqual(planner.responseOnlyFlags, [false, true]);
    assert.equal(planner.availableToolNameSnapshots[0]?.includes("visible_find_files"), true);
    assert.equal(planner.availableToolNameSnapshots[0]?.includes("visible_read_files"), true);
    assert.ok(planner.availableToolNameSnapshots[1]?.includes("visible_read_files"));
    assert.equal(planner.availableToolNameSnapshots[1]?.includes("computer_write_file"), false);
    assert.deepEqual((await runs.events(owner.user.id, executionRun.id)).find((event) => event.type === "conversation.intent.classified")?.data, { kind: "execute" });
    assert.deepEqual((await runs.events(owner.user.id, replyRun.id)).find((event) => event.type === "conversation.intent.classified")?.data, { kind: "reply" });
  } finally {
    await database.close();
    await fs.rm(workspace, { recursive: true, force: true });
    await fs.rm(visible, { recursive: true, force: true });
  }
});

test("a question about a prior artifact remains a direct reply despite an over-eager resolver", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const owner = testOwner();
    const planner = new RecordingVisibleDirectoryPlanner();
    const model = new OverEagerPriorArtifactResolverModel();
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database,
      skills: new SkillService(database),
      modelFactory: () => model,
      compiledPlan: () => planner,
      assessorFactory: () => approvingTestAssessor(),
    });

    const prior = await runs.execute(owner.user.id, "deliver the prior presentation", {
      allowDangerousTools: true,
    });
    const reply = await runs.executeConversation(owner.user.id, "我的意思是你回答我，你为什么能够这么快把 ppt 做好？", {
      allowDangerousTools: true,
      conversationId: prior.conversationId,
    });

    assert.equal(reply.status, "completed");
    assert.match(reply.output ?? "", /直接解释/);
    assert.deepEqual(planner.responseOnlyFlags, [false, true]);
    const resolved = (await runs.events(owner.user.id, reply.id)).find((event) => event.type === "conversation.turn.resolved");
    assert.equal(resolved?.data.mode, "reply");
    assert.equal(resolved?.data.inputs.filter(i => i.kind === "prior_artifact" || i.kind === "workspace_file").length, 0);
    assert.equal(resolved?.data.inputs.filter(i => i.kind === "prior_artifact" || i.kind === "workspace_file")?.[0], undefined);
    assert.equal(resolved?.data.inputs.flatMap(i => i.kind === "result" ? [i.result] : [])?.[0], undefined);

    const implementationQuestion = await runs.executeConversation(owner.user.id, "那所有的 pptx 制作都是使用你这个 Python 脚本来生成吗？", {
      allowDangerousTools: true,
      conversationId: prior.conversationId,
    });
    assert.equal(implementationQuestion.status, "completed");
    assert.match(implementationQuestion.output ?? "", /直接解释/);
    assert.deepEqual(planner.responseOnlyFlags, [false, true, true]);
    const implementationResolution = (await runs.events(owner.user.id, implementationQuestion.id))
      .find((event) => event.type === "conversation.turn.resolved");
    assert.equal(implementationResolution?.data.mode, "reply");
    assert.equal(implementationResolution?.data.inputs.filter(i => i.kind === "prior_artifact" || i.kind === "workspace_file").length, 0);
    assert.equal(implementationResolution?.data.inputs.filter(i => i.kind === "prior_artifact" || i.kind === "workspace_file")?.[0], undefined);
    assert.equal(implementationResolution?.data.inputs.flatMap(i => i.kind === "result" ? [i.result] : [])?.[0], undefined);

    const started = await runs.startConversation(owner.user.id, "请把上一轮的 PPT 改得更专业一些。", {
      allowDangerousTools: true,
      conversationId: prior.conversationId,
    });
    await runs.whenRunIdle(started.id);
    const mutation = await runs.get(owner.user.id, started.id);
    // This model only returns prose: the explicit artifact mutation is
    // executable, but cannot complete without producing the bound artifact.
    assert.equal(mutation.status, "failed");
    assert.deepEqual(planner.responseOnlyFlags, [false, true, true, false]);
    const mutationResolution = (await runs.events(owner.user.id, mutation.id)).find((event) => event.type === "conversation.turn.resolved");
    assert.equal(mutationResolution?.data.mode, "execute");
    assert.equal((await runs.events(owner.user.id, mutation.id)).some((event) => event.type === "terminal.delivery_committed"), false);
  } finally {
    await database.close();
  }
});

test("an explicit additional observation remains independent of a prior-artifact transform", async () => {
  const workspace = await fs.mkdtemp(join(tmpdir(), "agentloop-prior-artifact-transform-"));
  const database = new AppDatabase(":memory:");
  try {
    const owner = testOwner();
    const model = new ErroneousSourceStrategyArtifactTransformModel();
    const initialPlanner = singleStepTestPlanner();
    let capturedTask: TaskSpec | undefined;
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database,
      skills: new SkillService(database),
      workspaceRoot: workspace,
      modelFactory: () => model,
      compiledPlan: () => ({
        plan: async (task) => {
          if (task.canonicalState.intent.userInput === "write prior.html as initial") return await initialPlanner.plan(task);
          capturedTask = task;
          throw new Error("captured structured artifact transform");
        },
      }),
      assessorFactory: () => approvingTestAssessor(),
    });

    const prior = await runs.execute(owner.user.id, "write prior.html as initial", { allowDangerousTools: true });
    assert.equal((await runs.processArtifacts(owner.user.id, prior.id)).some((artifact) => artifact.path === "prior.html"), true);

    await assert.rejects(() => runs.executeConversation(owner.user.id, "html 需要自包含，不要引用外部内容。", {
      allowDangerousTools: true,
      conversationId: prior.conversationId,
    }));
    assert.equal(capturedTask?.canonicalState.intent.turnResolution?.evidenceDemand, "source_grounded");
    assert.equal(capturedTask?.canonicalState.intent.understanding.evidence.need, "source_grounded");
  } finally {
    await database.close();
    await fs.rm(workspace, { recursive: true, force: true });
  }
});

test("6d150825: RunService retains the PPTX output when resolving an existing HTML input", async () => {
  const workspace = await fs.mkdtemp(join(tmpdir(), "agentloop-html-to-pptx-"));
  const database = new AppDatabase(":memory:");
  const latest = "能把这个网页转成ppt吗？";
  let captured: TaskSpec | undefined;
  const initialPlanner = singleStepTestPlanner();
  const writer = new ConversationWriteModel();
  try {
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database), workspaceRoot: workspace,
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (!request.runId.startsWith("conversation-turn:")) return writer.complete(request);
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "resolve-conversion", name: conversationDecisionToolName(request),
          arguments: conversationDecisionArguments(request, { mode: "execute", relation: "refine_prior",
            inputs: [{ id: "artifact_candidate_1" }],
            effectiveGoal: "把已有 HTML 幻灯片转换为 PPTX，内容与页序保持一致。",
            taskIntent: { fileRequests: [{ targetId: "deck", purpose: "与已有网页内容和页序一致的 PPTX", requestQuote: userRequestQuote(request), action: "transform", kind: "presentation", format: "pptx" }] },
            evidenceStrategy: "none", userConstraints: [],
            memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
          }) }] };
      } }),
      compiledPlan: () => ({ plan: async task => {
        if (task.canonicalState.intent.userInput !== latest) return initialPlanner.plan(task);
        captured = task;
        throw new AppError("PLANNING_ERROR", "conversion input/output boundary captured", 422);
      } }), assessorFactory: () => approvingTestAssessor(),
    });
    const prior = await runs.execute("owner", "write prior.html as initial", { allowDangerousTools: true });
    assert.ok((await runs.processArtifacts("owner", prior.id)).some(artifact => artifact.path === "prior.html"));
    await assert.rejects(runs.executeConversation("owner", latest, { conversationId: prior.conversationId,
      allowDangerousTools: true }), /conversion input\/output boundary captured/);
    assert.ok(captured);
    assert.match(captured.canonicalState.intent.turnResolution?.inputs.filter(i => i.kind === "prior_artifact" || i.kind === "workspace_file")?.[0]?.sha256 ?? "", /^[a-f0-9]{64}$/);
    assert.deepEqual(captured.canonicalState.intent.turnResolution?.inputs.filter(i => i.kind === "prior_artifact" || i.kind === "workspace_file")?.[0], { kind: "prior_artifact", sha256: captured.canonicalState.intent.turnResolution?.inputs.filter(i => i.kind === "prior_artifact" || i.kind === "workspace_file")?.[0]?.sha256, runId: prior.id, path: "prior.html", editTargets: ["deck"] });
    assert.equal(captured.canonicalState.intent.understanding.intent.artifactKind, "presentation");
    assert.equal(captured.canonicalState.intent.understanding.deliverable.action, "transform");
    assert.equal(captured.canonicalState.intent.understanding.format, "pptx");
    assert.equal(captured.canonicalState.targets.deck.kind, "presentation");
    assert.equal(captured.canonicalState.targets.deck.format, "pptx");
    const events = await runs.events("owner", captured.runId);
    assert.equal((events.find(event => event.type === "planning.task.understood")?.data.intent as { artifactKind: string }).artifactKind,
      "presentation");
  } finally { database.close(); await fs.rm(workspace, { recursive: true, force: true }); }
});

test("a prior-artifact transform inherits the Resolver terminal inventory unchanged", async () => {
  const workspace = await fs.mkdtemp(join(tmpdir(), "agentloop-terminal-deliverable-boundary-"));
  const database = new AppDatabase(":memory:");
  try {
    const owner = testOwner();
    const model = new TerminalInventoryResolverModel();
    const initialPlanner = singleStepTestPlanner();
    let capturedTask: TaskSpec | undefined;
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database,
      skills: new SkillService(database),
      workspaceRoot: workspace,
      modelFactory: () => model,
      compiledPlan: () => ({
        plan: async (task) => {
          if (task.canonicalState.intent.userInput === "write merged_output.pdf as initial") return await initialPlanner.plan(task);
          capturedTask = task;
          throw new Error("captured repaired terminal deliverable intent");
        },
      }),
      assessorFactory: () => approvingTestAssessor(),
    });

    const prior = await runs.execute(owner.user.id, "write merged_output.pdf as initial", { allowDangerousTools: true });
    assert.equal((await runs.processArtifacts(owner.user.id, prior.id)).some((artifact) => artifact.path === "merged_output.pdf"), true);

    await assert.rejects(() => runs.executeConversation(owner.user.id, "现在把合并文件拆分为平均的 4 份 PDF", {
      allowDangerousTools: true,
      conversationId: prior.conversationId,
    }), /Run failed/);

    assert.equal(model.resolverAttempts, 1);
    assert.deepEqual(model.repairPrompts, []);
    assert.equal(capturedTask?.canonicalState.intent.turnResolution?.relation, "refine_prior");
    assert.match(capturedTask?.canonicalState.intent.turnResolution?.effectiveGoal ?? "", /平均拆分为 4 份/);
    assert.doesNotMatch(capturedTask?.canonicalState.intent.turnResolution?.effectiveGoal ?? "", /合并为一个/);
    const understanding = capturedTask?.canonicalState.intent.understanding;
    assert.equal(understanding?.format, "pdf");
    assert.deepEqual(understanding?.deliverables?.map((deliverable) => deliverable.targetId), ["split_pdf_parts"]);
    assert.deepEqual(understanding?.artifactTargets?.map((target) => target.id), [
      "split_pdf_parts.1",
      "split_pdf_parts.2",
      "split_pdf_parts.3",
      "split_pdf_parts.4",
    ]);
    assert.equal(understanding?.artifactTargets?.some((target) => target.kind === "code"), false);
  } finally {
    await database.close();
    await fs.rm(workspace, { recursive: true, force: true });
  }
});

test("an independent goal selects an exact prior artifact without inheriting its producer goal", async () => {
  const workspace = await fs.mkdtemp(join(tmpdir(), "agentloop-prior-artifact-lineage-"));
  const database = new AppDatabase(":memory:");
  try {
    const owner = testOwner();
    const model = new PriorArtifactLineageDriftModel();
    const initialPlanner = singleStepTestPlanner();
    let capturedTask: TaskSpec | undefined;
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database,
      skills: new SkillService(database),
      workspaceRoot: workspace,
      modelFactory: () => model,
      compiledPlan: () => ({
        plan: async (task) => {
          if (task.canonicalState.intent.userInput === "write merged_output.pdf as initial") return await initialPlanner.plan(task);
          capturedTask = task;
          throw new Error("captured repaired prior artifact lineage");
        },
      }),
      assessorFactory: () => approvingTestAssessor(),
    });

    const prior = await runs.execute(owner.user.id, "write merged_output.pdf as initial", { allowDangerousTools: true });
    await assert.rejects(() => runs.executeConversation(owner.user.id, "现在把合并文件拆分为平均的 4 份 PDF", {
      allowDangerousTools: true,
      conversationId: prior.conversationId,
    }), /Run failed/);

    const resolution = capturedTask?.canonicalState.intent.turnResolution;
    assert.equal(resolution?.relation, "new_goal");
    assert.equal(resolution?.inputs.filter(i => i.kind === "prior_artifact" || i.kind === "workspace_file")?.[0]?.kind, "prior_artifact");
    assert.equal(resolution?.targetRunId, undefined);
    assert.equal(resolution?.inputs.filter(i => i.kind === "prior_artifact" || i.kind === "workspace_file")?.[0]?.runId, prior.id);
    assert.equal(resolution?.inputs.filter(i => i.kind === "prior_artifact" || i.kind === "workspace_file")?.[0]?.path, "merged_output.pdf");
    assert.equal(resolution?.source, "model_guarded");
  } finally {
    await database.close();
    await fs.rm(workspace, { recursive: true, force: true });
  }
});

test("an artifact edit can continue a failed goal while retaining the earlier artifact's producer", async () => {
  const workspace = await fs.mkdtemp(join(tmpdir(), "agentloop-artifact-input-owner-"));
  const database = new AppDatabase(":memory:");
  try {
    const owner = testOwner();
    const initialModel = new ConversationWriteModel();
    const objective = "在 daz 这个 sheet 顶部增加表头行，一共三列：姓名 工号 年龄";
    let resolverCalls = 0;
    let selectedArtifactPath = "workbook.xlsx";
    const capturedTasks: TaskSpec[] = [];
    const model: ModelAdapter = {
      limits: TEST_MODEL_LIMITS,
      async complete(request) {
        if (!request.runId.startsWith("conversation-turn:")) return await initialModel.complete(request);
        resolverCalls += 1;
        return { content: "", finishReason: "tool_calls", toolCalls: [{
          id: `edit-resolution-${resolverCalls}`, name: conversationDecisionToolName(request), arguments: conversationDecisionArguments(request, {
            mode: "execute", relation: "refine_prior",
            ...(resolverCalls > 1 && { targetGoalCandidateId: "goal_candidate_2" }),
            inputs: [{ id: selectedArtifactPath === "workbook.xlsx" ? "artifact_candidate_1" : "unissued" }], effectiveGoal: objective,
            taskIntent: { fileRequests: [{ targetId: "updated-workbook", purpose: objective, requestQuote: userRequestQuote(request), action: "modify", kind: "spreadsheet", format: "xlsx" }] },
            evidenceStrategy: "none", userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
          }),
        }] };
      },
    };
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database), workspaceRoot: workspace,
      modelFactory: () => model,
      compiledPlan: () => ({ async plan(task) {
        if (task.canonicalState.intent.userInput.startsWith("write ")) return await singleStepTestPlanner().plan(task);
        capturedTasks.push(task);
        throw new AppError("PLANNING_ERROR", "stop after captured artifact binding", 422);
      } }),
      assessorFactory: () => approvingTestAssessor(),
    });
    const producer = await runs.execute(owner.user.id, "write workbook.xlsx as initial", { allowDangerousTools: true });
    assert.ok((await runs.processArtifacts(owner.user.id, producer.id)).some((artifact) => artifact.path === "workbook.xlsx"));
    const failedRunIds: string[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await assert.rejects(() => runs.executeConversation(owner.user.id, objective, {
        allowDangerousTools: true, conversationId: producer.conversationId,
      }), (error: unknown) => {
        if (!(error instanceof AppError) || !/stop after captured artifact binding/.test(error.message)) return false;
        failedRunIds.push(String(error.details?.runId));
        return true;
      });
    }
    assert.equal(resolverCalls, 3, "each valid resolution must reach Planner without contract retries");
    assert.equal(capturedTasks.length, 3);
    for (const [index, task] of capturedTasks.entries()) {
      const resolution = task.canonicalState.intent.turnResolution!;
      assert.equal(resolution.relation, "refine_prior");
      assert.equal(resolution.targetRunId, index === 0 ? producer.id : failedRunIds[0]);
      assert.match(resolution.inputs.filter(i => i.kind === "prior_artifact" || i.kind === "workspace_file")?.[0]?.sha256 ?? "", /^[a-f0-9]{64}$/);
    assert.deepEqual(resolution.inputs.filter(i => i.kind === "prior_artifact" || i.kind === "workspace_file")?.[0], { kind: "prior_artifact", sha256: resolution.inputs.filter(i => i.kind === "prior_artifact" || i.kind === "workspace_file")?.[0]?.sha256, runId: producer.id, path: "workbook.xlsx", editTargets: ["updated-workbook"] });
      assert.equal(resolution.effectiveGoal, objective);
    }
    const persisted = capturedTasks[2]!.conversationWorkingSet?.resolvedIntents?.find((item) => item.runId === failedRunIds[1]);
    assert.equal(persisted?.resolution.targetRunId, failedRunIds[0]);
    assert.match(persisted?.resolution.inputs.filter(i => i.kind === "prior_artifact" || i.kind === "workspace_file")?.[0]?.sha256 ?? "", /^[a-f0-9]{64}$/);
    assert.deepEqual(persisted?.resolution.inputs.filter(i => i.kind === "prior_artifact" || i.kind === "workspace_file")?.[0], { kind: "prior_artifact", sha256: persisted?.resolution.inputs.filter(i => i.kind === "prior_artifact" || i.kind === "workspace_file")?.[0]?.sha256, runId: producer.id, path: "workbook.xlsx", editTargets: ["updated-workbook"] });
    selectedArtifactPath = "unissued-workbook.xlsx";
    await assert.rejects(() => runs.executeConversation(owner.user.id, objective, {
      allowDangerousTools: true, conversationId: producer.conversationId,
    }), /Historical source binding remains unresolved/);
    assert.equal(capturedTasks.length, 3, "invented internal selectors cannot reach Planner or become a user prerequisite");
    assert.equal(resolverCalls, 5, "unchanged invalid selectors stop on repetition");
  } finally {
    await database.close();
    await fs.rm(workspace, { recursive: true, force: true });
  }
});

test("identical malformed candidates stop despite new call IDs without requesting user confirmation", async () => {
  const workspace = await fs.mkdtemp(join(tmpdir(), "agentloop-turn-resolution-fail-closed-"));
  const database = new AppDatabase(":memory:");
  try {
    const owner = testOwner();
    const model = new AlwaysMalformedPriorArtifactResolverModel();
    let plannerCalls = 0;
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database,
      skills: new SkillService(database),
      workspaceRoot: workspace,
      modelFactory: () => model,
      compiledPlan: () => ({
        plan: async (task) => {
          plannerCalls += 1;
          return await singleStepTestPlanner().plan(task);
        },
      }),
      assessorFactory: () => approvingTestAssessor(),
    });

    const prior = await runs.execute(owner.user.id, "write merged_output.pdf as initial", { allowDangerousTools: true });
    const plannerCallsBeforeFollowUp = plannerCalls;
    const paused = await runs.executeConversation(owner.user.id, "现在把合并文件拆分为平均的 4 份", {
        allowDangerousTools: true,
        conversationId: prior.conversationId,
      }).catch(error => runs.get(owner.user.id, error.details.runId));
    assert.equal(paused.status, "failed");
    assert.equal(await runs.currentHumanLoop(owner.user.id, paused.id), undefined);
    assert.equal(model.resolverAttempts, 2);
    assert.equal(plannerCalls, plannerCallsBeforeFollowUp);
    const events = await runs.events(owner.user.id, paused.id);
    assert.equal(events.filter((event) => event.type === "conversation.turn.resolution_rejected").length, 2);
    assert.equal(events.some((event) => event.type === "conversation.turn.resolved"), false);
  } finally {
    await database.close();
    await fs.rm(workspace, { recursive: true, force: true });
  }
});

test("conversation resolver gives field-specific repair feedback for an invalid artifact count", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const owner = testOwner();
    const model = new InvalidExpectedArtifactCountResolverModel();
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database,
      skills: new SkillService(database),
      modelFactory: () => model,
      compiledPlan: () => ({
        plan: async () => { throw new AppError("PLANNING_ERROR", "stop after repaired resolver", 422); },
      }),
    });

    let runId: string | undefined;
    await assert.rejects(
      () => runs.executeConversation(owner.user.id, "生成一个 PDF 文件"),
      (error: unknown) => {
        if (!(error instanceof AppError) || error.code !== "PLANNING_ERROR") return false;
        runId = typeof error.details?.runId === "string" ? error.details.runId : undefined;
        return /stop after repaired resolver/.test(error.message);
      },
    );

    assert.equal(model.resolverAttempts, 2);
    assert.equal(model.repairPrompts.length, 1);
    assert.match(model.repairPrompts[0] ?? "", /taskIntent\.fileRequests\[0\]\.expectedArtifactCount must be an integer from 1 to 8/);
    assert.ok(runId);
    const events = await runs.events(owner.user.id, runId);
    const rejected = events.find((event) => event.type === "conversation.turn.resolution_rejected");
    assert.deepEqual(rejected?.data.deliverableExpectedArtifactCounts, [0]);
  } finally {
    await database.close();
  }
});

test("conversation resolver reports independent malformed fields in the same repair turn", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const owner = testOwner();
    const model = new InvalidExpectedArtifactCountResolverModel();
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database, skills: new SkillService(database),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async (request) => {
        const properties = request.tools[0]!.inputSchema.properties as Record<string, any>;
        if (model.resolverAttempts === 0) {
          assert.equal(properties.sourceBinding, undefined);
          assert.equal(properties.inputs.maxItems, 0);
        }
        const response = await model.complete(request);
        const args = response.toolCalls[0]!.arguments as Record<string, unknown>;
        if (model.resolverAttempts === 1) {
          args.inputs = [{ id: "unissued" }];
          args.requiredCapabilityReferences = [{ kind: "tool_source", reference: "invented-provider" }];
        } else {
          assert.match(model.repairPrompts[0], /issued ID/);
          assert.match(model.repairPrompts[0], /taskIntent\.fileRequests\[0\]\.expectedArtifactCount/);
          assert.match(model.repairPrompts[0], /requiredCapabilityReferences must be/);
          (args.edits as unknown[]).push({ pointer: "/requiredCapabilityReferences/0", remove: true },
            { pointer: "/inputs", value: [] });
        }
        return response;
      } }),
      compiledPlan: () => ({ plan: async () => { throw new AppError("PLANNING_ERROR", "resolver repaired", 422); } }),
    });
    await assert.rejects(() => runs.executeConversation(owner.user.id, "生成一个 PDF 文件"), /resolver repaired/);
    assert.equal(model.resolverAttempts, 2);
  } finally {
    await database.close();
  }
});

test("conversation resolver gives field-specific repair feedback for an invalid evidence strategy", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const owner = testOwner();
    const model = new InvalidEvidenceStrategyResolverModel();
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database,
      skills: new SkillService(database),
      modelFactory: () => model,
      compiledPlan: () => ({
        plan: async () => { throw new AppError("PLANNING_ERROR", "stop after repaired resolver", 422); },
      }),
    });

    await assert.rejects(
      () => runs.executeConversation(owner.user.id, "生成一个 PDF 文件"),
      /stop after repaired resolver/,
    );

    assert.equal(model.resolverAttempts, 2);
    assert.match(
      model.repairPrompts[0] ?? "",
      /additional observation/,
    );
  } finally {
    await database.close();
  }
});

// Exercise parser failures that previously fell through a separate feedback
// validator and produced the same non-actionable message on every retry.
for (const fixture of [
  { name: "non-ASCII target ID", deliverable: { targetId: "众筹推荐" }, feedback: /fileRequests\[0\]\.targetId must match/ },
  { name: "duplicate target ID", duplicate: true, feedback: /fileRequests\[1\]\.targetId must be unique/ },
  { name: "oversized purpose", deliverable: { purpose: "a".repeat(501) }, feedback: /fileRequests\[0\]\.purpose must be/ },
  { name: "invalid action", deliverable: { action: "generate" }, feedback: /fileRequests\[0\]\.action must be/ },
  { name: "invalid semantic kind", deliverable: { kind: "pptx" }, feedback: /Omit kind unless the user specified a file family/ },
  { name: "invalid surface", deliverable: { surface: "file" }, feedback: /Remove a field that this decision does not accept/ },
  { name: "oversized format", deliverable: { format: "x".repeat(33) }, feedback: /fileRequests\[0\]\.format must be/ },
  { name: "count exceeding the aggregate bound", deliverable: { expectedArtifactCount: 5 }, duplicate: true, distinctId: true, feedback: /at most 8 workspace artifacts in total/ },
  { name: "long multi-artifact ID", deliverable: { targetId: "a".repeat(127), expectedArtifactCount: 2 }, feedback: /targetId must be at most 126/ },
  { name: "malformed method array", root: { requiredCapabilityReferences: "presentations" }, feedback: /requiredCapabilityReferences must be/ },
  { name: "bound strategy without a directory", root: { evidenceStrategy: "bound_visible_sources" }, feedback: /additional observation/ },
  { name: "empty primary directory binding", root: { sourceBinding: { mode: "primary_data", visibleDirectoryIds: [] } }, feedback: /Unknown control fields/ },
  { name: "uploaded source used as a directory", root: { sourceBinding: { mode: "primary_data", visibleDirectoryIds: ["src_uploaded"] } }, feedback: /Unknown control fields/ },
  { name: "missing prior Result selector", root: { inputMode: "prior_result" }, feedback: /Unknown control fields/ },
  { name: "missing prior artifact selector", root: { inputMode: "prior_artifact" }, feedback: /Unknown control fields/ },
]) {
  test(`conversation resolver repairs ${fixture.name} using its parser rejection`, async () => {
    const workspace = await fs.mkdtemp(join(tmpdir(), "agentloop-resolver-repair-"));
    const database = new AppDatabase(":memory:");
    try {
      const owner = testOwner();
      let attempts = 0;
      const repairPrompts: string[] = [];
      const model: ModelAdapter = {
        limits: TEST_MODEL_LIMITS,
        complete: async (request) => {
          assert.ok(request.runId.startsWith("conversation-turn:"));
          attempts += 1;
          const draft = request.runtimeContext?.promptSections?.sections.find(section => section.key === "resolver.correction");
          if (draft) {
            const { diagnostics } = JSON.parse(draft.content);
            repairPrompts.push(JSON.stringify(diagnostics));
            if (diagnostics[0]?.code === "UNKNOWN_CONTROL_FIELD") {
              assert.deepEqual(diagnostics.map(d => d.pointer), Object.keys(fixture.root!).map(key => "/" + key));
              return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "fix-control", name: request.tools[0].name,
                arguments: { edits: diagnostics.map(({ pointer }) => ({ pointer, remove: true })) } }] };
            }
            if (diagnostics[0]?.pointer === "/inputs") {
              assert.equal(request.tools[0].name, "submit_conversation_turn_correction");
              return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "fix-input", name: request.tools[0].name,
                arguments: { edits: [{ pointer: "/inputs", value: [{ id: upload.id }] }] } }] };
            }
            if (fixture.root?.evidenceStrategy) {
              assert.deepEqual(diagnostics.map((d: any) => d.pointer), ["/evidenceStrategy"]);
              return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "fix-evidence", name: "submit_conversation_turn_correction",
                arguments: { edits: [{ pointer: "/evidenceStrategy", value: "none" }] } }] };
            }
            if (fixture.deliverable || fixture.duplicate) {
              const valid: Record<string, unknown> = { targetId: "corrected", purpose: "制作游戏众筹推荐演示文稿", requestQuote: userRequestQuote(request),
                action: "create", kind: "presentation", format: "pptx", expectedArtifactCount: 1 };
              const edits = diagnostics.map(({ pointer }: { pointer: string }) => pointer.endsWith("/surface")
                ? { pointer, remove: true } : { pointer, value: valid[pointer.split("/").at(-1)!] });
              return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "fix", name: "submit_conversation_turn_correction",
                arguments: { edits } }] };
            }
            return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "fix", name: "submit_conversation_turn_correction",
              arguments: { edits: [{ pointer: "/requiredCapabilityReferences", value: [] }] } }] };
          }
          if (attempts > 1) repairPrompts.push(request.systemPrompt);
          const repaired = attempts > 1 && fixture.feedback.test(request.systemPrompt);
          const deliverable = {
            targetId: "crowdfunding-deck", purpose: "制作游戏众筹推荐演示文稿", requestQuote: userRequestQuote(request), expectedArtifactCount: 1,
            action: "create", kind: "presentation", format: "pptx",
            ...(repaired ? {} : fixture.deliverable),
          };
          return {
            content: "", finishReason: "tool_calls",
            toolCalls: [{ id: `resolution-${attempts}`, name: conversationDecisionToolName(request), arguments: conversationDecisionArguments(request, {
              mode: "execute", relation: "new_goal", inputs: [{ id: upload.id }],
              effectiveGoal: "基于上传的游戏设计稿，生成游戏众筹推荐 PPTX。",
              evidenceStrategy: "none", userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
              taskIntent: {
                fileRequests: [deliverable, ...(!repaired && fixture.duplicate ? [{ ...deliverable, ...(fixture.distinctId ? { targetId: "second-deck" } : {}) }] : [])],
              },
              ...(repaired ? {} : fixture.root),
            }) }],
          };
        },
      };
      const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
        database, workspaceRoot: workspace, skills: new SkillService(database), modelFactory: () => model,
        compiledPlan: () => ({ plan: async (task) => {
          assert.equal(task.canonicalState.intent.understanding.deliverables[0]?.kind, "presentation");
          assert.equal(task.sources?.[0]?.originalName, "游戏设计稿.md");
          throw new AppError("PLANNING_ERROR", "repaired resolution reached Planner", 422);
        } }),
      });
      const conversation = "resolver-repair-fixture";
      await runs.ensureConversation(owner.user.id, conversation, "设计稿");
      const upload = await runs.uploadSource(owner.user.id, { conversationId: conversation, originalName: "游戏设计稿.md", content: Buffer.from("# 游戏设计稿\n玩家探索村庄并发现秘密。") });
      let runId: string | undefined;
      await assert.rejects(
        () => runs.executeConversation(owner.user.id, "帮我生成一份 pptx，用于游戏众筹推荐", { conversationId: conversation }),
        (error: unknown) => {
          if (!(error instanceof AppError)) return false;
          runId = typeof error.details?.runId === "string" ? error.details.runId : undefined;
          return /repaired resolution reached Planner/.test(error.message);
        },
      );
      assert.equal(attempts, 2);
      assert.equal(repairPrompts.length, 1);
      assert.match(repairPrompts[0]!, fixture.feedback);
      assert.ok(runId);
      const events = await runs.events(owner.user.id, runId);
      const rejected = events.filter((event) => event.type === "conversation.turn.resolution_rejected");
      assert.equal(rejected.length, 1);
      assert.match(String(rejected[0]?.data.feedback), fixture.feedback);
      assert.ok(events.some((event) => event.type === "conversation.turn.resolved"));
    } finally {
      await database.close();
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });
}

test("conversation resolver preserves a concrete contract error when a rejection repeats", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const owner = testOwner();
    const validModel = new InvalidExpectedArtifactCountResolverModel();
    let attempts = 0;
    let plannerCalls = 0;
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database, skills: new SkillService(database),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async (request) => {
        attempts += 1;
        const draftSection = request.runtimeContext?.promptSections?.sections.find(section => section.key === "resolver.correction");
        const response = draftSection ? undefined : await validModel.complete(request);
        const args = draftSection ? JSON.parse(draftSection.content).candidate : response!.toolCalls[0]!.arguments as any;
        args.taskIntent.fileRequests[0].expectedArtifactCount = 1;
        args.requiredCapabilityReferences = "invented-skill-" + attempts;
        const draft = request.runtimeContext?.promptSections?.sections.find(section => section.key === "resolver.correction");
        if (draft) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "bad", name: "submit_conversation_turn_correction",
          arguments: { edits: [{ pointer: "/requiredCapabilityReferences", value: args.requiredCapabilityReferences }] } }] };
        return response!;
      } }),
      compiledPlan: () => ({ plan: async () => { plannerCalls += 1; throw new Error("invalid resolution reached Planner"); } }),
    });
    const paused = await runs.executeConversation(owner.user.id, "生成一个 PDF 文件").catch(error => runs.get(owner.user.id, error.details.runId));
    assert.equal(paused.status, "failed");
    assert.equal(await runs.currentHumanLoop(owner.user.id, paused.id), undefined);
    const events = await runs.events(owner.user.id, paused.id);
    assert.match(String(events.filter((event) => event.type === "conversation.turn.resolution_rejected").at(-1)?.data.feedback), /requiredCapabilityReferences must be/);
    assert.equal(attempts, 2);
    assert.equal(events.filter(event => event.type === "conversation.turn.resolution_rejected").at(-1)?.data.reason, "no_progress");
    assert.equal(plannerCalls, 0);
  } finally {
    await database.close();
  }
});

test("a new-goal resolver exposes only Runtime-issued candidates and repairs invented prior selectors", async () => {
  const visible = await fs.mkdtemp(join(tmpdir(), "agentloop-new-goal-candidate-schema-"));
  const database = new AppDatabase(":memory:");
  try {
    const owner = testOwner();
    const model = new InventedNewGoalCandidateResolverModel();
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database,
      skills: new SkillService(database),
      modelFactory: () => model,
      compiledPlan: () => ({
        plan: async () => { throw new AppError("PLANNING_ERROR", "stop after candidate-safe resolver", 422); },
      }),
    });

    await assert.rejects(
      () => runs.executeConversation(owner.user.id, "根据当前材料生成一个众筹介绍 PPTX", {
        allowDangerousTools: true,
        visibleDirectories: [visible],
      }),
      /stop after candidate-safe resolver/,
    );

    assert.equal(model.resolverAttempts, 2);
    assert.equal(model.firstSchemaHadTargetGoalCandidateId, false);
    assert.equal(model.firstSchemaHadTargetArtifact, false);
    assert.deepEqual(model.firstRelationEnum, ["new_goal"]);
    assert.deepEqual(model.firstVisibleDirectoryIdEnum, ["visible_dir_1"]);
    assert.match(model.firstRuntimeContext, /"priorGoalCandidates":\[\]/);
    assert.doesNotMatch(model.firstRuntimeContext, /"reusableArtifacts"|"reusableResultCandidates"/);
    assert.match(model.repairPrompts[0] ?? "", /distinct issued ID/);
  } finally {
    await database.close();
    await fs.rm(visible, { recursive: true, force: true });
  }
});

test("a prior Result continuation does not turn historical ToolSource provenance into a new acquisition requirement", async () => {
  const workspace = await fs.mkdtemp(join(tmpdir(), "agentloop-prior-result-tool-source-"));
  const database = new AppDatabase(":memory:");
  try {
    const owner = testOwner();
    let capturedTask: TaskSpec | undefined;
    const sourceTool = ontoflowToolSourceFixture();
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database,
      skills: new SkillService(database),
      workspaceRoot: workspace,
      tools: [sourceTool],
      modelFactory: () => priorResultContinuationResolver("prior_result"),
      compiledPlan: () => ({
        plan: async (task) => {
          if (task.canonicalState.intent.userInput === "seed reusable ODS result") return await singleStepTestPlanner().plan(task);
          capturedTask = task;
          throw new Error("captured prior Result continuation task");
        },
      }),
      assessorFactory: () => approvingTestAssessor(),
    });

    const prior = await runs.execute(owner.user.id, "seed reusable ODS result");
    await assert.rejects(() => runs.executeConversation(owner.user.id, "Use the prior Result to produce the DDM report without refreshing data.", {
      conversationId: prior.conversationId,
    }), /Run failed/);

    assert.equal(capturedTask?.canonicalState.intent.turnResolution?.inputs.flatMap(i => i.kind === "result" ? [i.result] : [])?.length, 1);
    assert.ok(capturedTask?.canonicalState.intent.turnResolution?.inputs.flatMap(i => i.kind === "result" ? [i.result] : [])?.[0]);
    assert.equal(capturedTask?.canonicalState.intent.turnResolution?.evidenceDemand, "none");
    assert.deepEqual(capturedTask?.canonicalState.intent.requiredToolSourceIds, []);
  } finally {
    await database.close();
    await fs.rm(workspace, { recursive: true, force: true });
  }
});

test("a refresh-sources continuation retains an explicitly named ToolSource requirement", async () => {
  const workspace = await fs.mkdtemp(join(tmpdir(), "agentloop-refresh-source-tool-source-"));
  const database = new AppDatabase(":memory:");
  try {
    const owner = testOwner();
    let capturedTask: TaskSpec | undefined;
    const sourceTool = ontoflowToolSourceFixture();
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database,
      skills: new SkillService(database),
      workspaceRoot: workspace,
      tools: [sourceTool],
      modelFactory: () => priorResultContinuationResolver("refresh_sources", true),
      compiledPlan: () => ({
        plan: async (task) => {
          if (task.canonicalState.intent.userInput === "seed reusable ODS result") return await singleStepTestPlanner().plan(task);
          capturedTask = task;
          throw new Error("captured refresh-sources continuation task");
        },
      }),
      assessorFactory: () => approvingTestAssessor(),
    });

    const prior = await runs.execute(owner.user.id, "seed reusable ODS result");
    await assert.rejects(() => runs.executeConversation(owner.user.id, "Refresh source data with ontoflow-jtbc, then produce the DDM report.", {
      conversationId: prior.conversationId,
    }), /Run failed/);

    assert.equal(capturedTask?.canonicalState.intent.turnResolution?.inputs.flatMap(i => i.kind === "result" ? [i.result] : []).length, 0);
    assert.equal(capturedTask?.canonicalState.intent.turnResolution?.inputs.flatMap(i => i.kind === "result" ? [i.result] : [])?.[0], undefined);
    assert.equal(capturedTask?.canonicalState.intent.turnResolution?.temporalScope, undefined);
    assert.deepEqual(capturedTask?.canonicalState.intent.turnResolution?.userConstraints, ["Refresh source data with ontoflow-jtbc, then produce the DDM report"]);
    assert.deepEqual(capturedTask?.canonicalState.intent.requiredToolSourceIds, ["ontoflow-jtbc"]);
  } finally {
    await database.close();
    await fs.rm(workspace, { recursive: true, force: true });
  }
});

test("conversation resolver publishes Action-bound model lifecycle telemetry with its non-stream deadline", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const lines: string[] = [];
    const owner = testOwner();
    const model = new TimedConversationIntentModel();
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database,
      runEventLogSink: (line) => { lines.push(line); },
      skills: new SkillService(database),
      modelFactory: () => model,
      compiledPlan: () => ({
        plan: async () => { throw new AppError("PLANNING_ERROR", "stop after resolver telemetry", 422); },
      }),
    });
    let runId: string | undefined;
    await assert.rejects(
      () => runs.executeConversation(owner.user.id, "你好"),
      (error: unknown) => {
        if (!(error instanceof AppError) || error.code !== "PLANNING_ERROR") return false;
        runId = typeof error.details?.runId === "string" ? error.details.runId : undefined;
        return true;
      },
    );
    assert.ok(runId);
    const events = await runs.events(owner.user.id, runId);
    const started = events.find((event) => event.type === "model.request.started" && event.data.purpose === "conversation_turn_resolver");
    const completed = events.find((event) => event.type === "model.request.completed" && event.data.purpose === "conversation_turn_resolver");
    assert.ok(started);
    assert.ok(completed);
    assert.equal(completed.data.providerRequestId, "resolver-provider-request");
    assert.match(lines.find((line) => line.includes("event=model.request.completed")) ?? "", /providerRequestId="resolver-provider-request"/);
    assert.equal(started.data.request && typeof started.data.request === "object" && (started.data.request as { stream?: unknown }).stream, false);
    assert.equal(typeof started.data.actionId, "string");
    assert.equal(completed.data.actionId, started.data.actionId);
    assert.equal(typeof started.data.actionDeadlineAt, "number");
    const actionCreated = events.find((event) => event.type === "action.created" && event.data.actionId === started.data.actionId);
    assert.ok(actionCreated);
    assert.equal(Number(started.data.actionDeadlineAt) - actionCreated.createdAt, 25_000);
    const committed = events.find((event) => event.type === "action.result_committed" && event.data.actionId === started.data.actionId);
    assert.ok(committed);
    assert.ok((started.seq ?? 0) < (completed.seq ?? 0));
    assert.ok((completed.seq ?? 0) < (committed.seq ?? 0));
  } finally {
    await database.close();
  }
});

test("first decision publishes an Action-bound failed model request before its Action fails", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const lines: string[] = [];
    const owner = testOwner();
    const runs = new RunService({ decisions: testDecisions,
      database,
      runEventLogSink: (line) => { lines.push(line); },
      skills: new SkillService(database),
      modelFactory: () => new FailingConversationResolverModel(),
    });
    let runId: string | undefined;
    await assert.rejects(
      () => runs.executeConversation(owner.user.id, "你好"),
      (error: unknown) => {
        if (!(error instanceof AppError) || error.code !== "MODEL_ERROR") return false;
        runId = typeof error.details?.runId === "string" ? error.details.runId : undefined;
        return true;
      },
    );
    assert.ok(runId);
    const events = await runs.events(owner.user.id, runId);
    const failed = events.find((event) => event.type === "model.request.failed" && event.data.purpose === "first_decision");
    assert.ok(failed);
    assert.equal(failed.data.code, "MODEL_ERROR");
    assert.equal(failed.data.providerRequestId, "resolver-provider-failure");
    assert.match(lines.find((line) => line.includes("event=model.request.failed")) ?? "", /providerRequestId="resolver-provider-failure"/);
    const actionFailed = events.find((event) => event.type === "action.failed" && event.data.actionId === failed.data.actionId);
    assert.ok(actionFailed);
    assert.ok((failed.seq ?? 0) < (actionFailed.seq ?? 0));
  } finally {
    await database.close();
  }
});

test("Conversation resolver atomically binds only the visible directory selected as primary data", async () => {
  const workspace = await fs.mkdtemp(join(tmpdir(), "agentloop-atomic-visible-workspace-"));
  const unrelated = await fs.mkdtemp(join(tmpdir(), "agentloop-atomic-visible-unrelated-"));
  const performance = await fs.mkdtemp(join(tmpdir(), "agentloop-atomic-visible-performance-"));
  const database = new AppDatabase(":memory:");
  try {
    const owner = testOwner();
    let capturedTask: TaskSpec | undefined;
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database,
      skills: new SkillService(database),
      workspaceRoot: workspace,
      modelFactory: () => ({
        limits: TEST_MODEL_LIMITS,
        complete: async (request) => {
          if (request.runId.startsWith("conversation-turn:")) {
            return {
              content: "",
              finishReason: "tool_calls" as const,
              toolCalls: [{
                id: "atomic-visible-resolution",
                name: conversationDecisionToolName(request),
                arguments: conversationDecisionArguments(request, {
                  mode: "execute",
                  relation: "new_goal",
                  inputs: [],
                  effectiveGoal: "读取 2026 年 8 月个人绩效评定表，汇总各等级与分值的人数及占比。",
                  taskIntent: { fileRequests: [], operation: "analysis" },
                  evidenceStrategy: "none", inputs: [{ id: "visible_dir_2" }],
                  userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
                }),
              }],
            };
          }
          return { content: "绩效分布已汇总。", finishReason: "stop" as const, toolCalls: [] };
        },
      }),
      compiledPlan: () => ({
        plan: async (task) => {
          capturedTask = task;
          return {
            goal: "analyze selected performance data",
            selectedSkillIds: [],
            steps: [{
              id: "aggregate-performance", targetIds: ["answer"],
              objective: "Aggregate the selected performance table into counts and shares.",
              dependencies: [],
              skillIds: [],
              role: "fact_acquisition",
              requiredCapabilities: ["visible_directory_read"],
              sourceConstraint: { requiredVisibleDirectoryIds: [task.visibleDirectories![0]!.id] },
              evidenceContract: { requiredKinds: ["source_summary"], caveatPolicy: "mark_unverified_facts" },
              successCriteria: [{ id: "delivered", description: "The requested distribution is delivered.", source: "planner" }],
            }],
          };
        },
      }),
      assessorFactory: () => approvingTestAssessor(),
    });

    const run = await runs.executeConversation(owner.user.id, "分析 2026 年 8 月个人绩效评定表的等级和分值分布", {
      visibleDirectories: [unrelated, performance],
    });

    assert.equal(run.status, "completed");
    assert.deepEqual(capturedTask?.visibleDirectories?.map((directory) => directory.id), ["visible_dir_2"]);
    assert.equal(capturedTask?.canonicalState.intent.understanding.operation, "analysis");
    assert.equal(capturedTask?.canonicalState.intent.understanding.evidence.need, "source_grounded");
    assert.equal(capturedTask?.canonicalState.intent.understanding.operationProfiles.includes("data_analysis"), true);
    assert.equal(capturedTask?.availableToolNames.includes("visible_extract_tables"), true);
    const resolved = (await runs.events(owner.user.id, run.id)).find((event) => event.type === "conversation.turn.resolved");
    assert.deepEqual(resolved?.data.inputs, [{ kind: "visible_directory", id: "visible_dir_2" }]);
    assert.equal(resolved?.data.evidenceDemand, "source_grounded");
  } finally {
    await database.close();
    await fs.rm(workspace, { recursive: true, force: true });
    await fs.rm(unrelated, { recursive: true, force: true });
    await fs.rm(performance, { recursive: true, force: true });
  }
});

for (const repair of [false, true]) test(`missing dataset uses input control before execution (repair=${repair})`, async () => {
  const database = new AppDatabase(":memory:");
  let decisions = 0, planningCalls = 0, executionCalls = 0, assessmentCalls = 0;
  try {
    const owner = testOwner();
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database),
      compiledPlan: () => ({ plan: async () => { planningCalls++; throw Error("Input control must precede a Plan"); } }),
      assessorFactory: () => ({ assess: async () => { assessmentCalls++; throw Error("There is no result to assess"); } }),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (!request.runId.startsWith("conversation-turn:")) { executionCalls++; throw Error("Dataset input is still missing"); }
        decisions++;
        assert.ok(request.tools.some(tool => tool.name === "clarify_goal"));
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `dataset-${decisions}`, name: "clarify_goal", arguments: {
          subject: "数据集", question: repair && decisions === 1 ? "" : "你希望分析哪一组数据？请提供它的名称或说明。",
          rationale: "The user has not identified the required dataset.",
        } }] };
      } }),
    });
    const run = await runs.executeConversation(owner.user.id, "请分析数据");
    assert.equal(run.status, "running");
    const pending = await runs.currentHumanLoop(owner.user.id, run.id);
    assert.ok(pending);
    assert.match(pending.prompt, /分析哪一组数据/);
    assert.doesNotMatch(pending.prompt, /MCP.*不可用|工具.*不可用/);
    assert.equal(decisions, repair ? 2 : 1);
    assert.equal(planningCalls, 0); assert.equal(executionCalls, 0); assert.equal(assessmentCalls, 0);
    const events = await runs.events(owner.user.id, run.id);
    assert.equal(events.filter(event => event.type === "conversation.turn.resolution_rejected").length, repair ? 1 : 0);
    assert.equal(events.some(event => ["tool.dispatched", "run.completed", "skill.compliance.assessed"].includes(event.type)), false);
    assert.equal(run.output, undefined);
  } finally { await database.close(); }
});

test("Generic Run execution does not opt into conversation intent classification", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const skills = new SkillService(database);
    const owner = testOwner();
    const model = new ContextAwareConversationIntentModel();
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database,
      skills,
      modelFactory: () => model,
      compiledPlan: () => singleStepTestPlanner(),
      assessorFactory: () => approvingTestAssessor(),
    });

    await assert.rejects(
      () => runs.executeConversation(owner.user.id, "你好", { conversationIntent: "auto" }),
      /conversationIntent is Runtime-owned/,
    );
    const genericRun = await runs.execute(owner.user.id, "process this generic task");
    assert.equal(genericRun.status, "completed");
    assert.equal(model.intentCalls, 0);
    assert.equal((await runs.events(owner.user.id, genericRun.id)).some((event) => event.type === "conversation.intent.classified"), false);

    const conversationRun = await runs.executeConversation(owner.user.id, "你好");
    assert.equal(conversationRun.status, "completed");
    assert.equal(model.intentCalls, 1);
    assert.deepEqual((await runs.events(owner.user.id, conversationRun.id)).find((event) => event.type === "conversation.intent.classified")?.data, { kind: "reply" });
  } finally {
    await database.close();
  }
});

test("reply delivery targets remain canonical through planning, assessment, and terminal commit", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const owner = testOwner();
    const runs = new RunService({ decisions: testDecisions,
      database,
      skills: new SkillService(database),
      modelFactory: () => new GreetingTargetConversationModel(),
      assessorFactory: () => approvingTestAssessor(),
    });

    const run = await runs.executeConversation(owner.user.id, "你好");

    assert.equal(run.status, "completed");
    assert.match(run.output ?? "", /你好/);
    const stored = await database.prepare("SELECT state_json FROM canonical_run_states WHERE run_id = ?")
      .get<{ state_json: string }>(run.id);
    assert.ok(stored);
    const state = JSON.parse(stored.state_json) as {
      phase: string;
      targets: Record<string, { status: string; ownerStepIds: string[] }>;
      gaps: Array<{ targetId?: string; status: string }>;
    };
    assert.equal(state.phase, "completed");
    assert.equal(state.targets.answer?.status, "accepted");
    const plan = (await runs.plan(owner.user.id, run.id)).plan;
    assert.deepEqual(state.targets.answer?.ownerStepIds, plan.steps.filter(step => !step.retiredAt).map(step => step.id));
    assert.equal(state.gaps.find((gap) => gap.targetId === "answer")?.status, "resolved");
    assert.equal((await runs.events(owner.user.id, run.id)).some((event) => event.type === "run.failed"), false);
  } finally {
    await database.close();
  }
});

test("a resource-free artifact conversation turn fails closed after using the canonical Resolver contract", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const owner = testOwner();
    const model = new ContextAwareConversationIntentModel();
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database,
      skills: new SkillService(database),
      modelFactory: () => model,
      compiledPlan: () => singleStepTestPlanner(),
      assessorFactory: () => approvingTestAssessor(),
    });

    const started = await runs.startConversation(owner.user.id, "请生成一个 HTML 文件");
    await runs.whenRunIdle(started.id);
    const run = await runs.get(owner.user.id, started.id);
    assert.equal(run.status, "failed");
    assert.equal(model.intentCalls, 1);
    const events = await runs.events(owner.user.id, run.id);
    assert.deepEqual(events.find((event) => event.type === "conversation.intent.classified")?.data, { kind: "execute" });
    assert.equal(events.some((event) => event.type === "conversation.turn.resolved"), true);
  } finally {
    await database.close();
  }
});

test("Uploaded sources are bound to a run and read through source tools", async () => {
  const workspace = await fs.mkdtemp(join(tmpdir(), "agentloop-upload-source-workspace-"));
  const database = new AppDatabase(":memory:");
  try {

    const skills = new SkillService(database);
    const owner = testOwner();
    const planner = new UploadedSourcePlanner();
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database,
      skills,
      workspaceRoot: workspace,
      modelFactory: () => new UploadedSourceReadModel(),
      compiledPlan: () => planner,
      assessorFactory: () => approvingTestAssessor(),
    });
    const source = await runs.uploadSource(owner.user.id, {
      originalName: "revenue.csv",
      mimeType: "text/csv",
      content: Buffer.from("region,revenue\nNorth,120\nSouth,80\n", "utf8"),
    });

    const run = await runs.execute(owner.user.id, "分析上传文件中的收入", {
      allowDangerousTools: true,
      sourceIds: [source.id],
    });

    assert.equal(run.status, "completed");
    assert.equal(run.sources?.length, 1);
    assert.equal(run.sources?.[0]?.originalName, "revenue.csv");
    assert.match(run.output ?? "", /read_source/);
    assert.equal(planner.sourceCount, 1);
    assert.equal(planner.readSourceAvailable, true);
    const conversation = await runs.getConversation(owner.user.id, run.conversationId!);
    assert.equal(conversation.runs[0].sources?.length, 1);
    assert.equal(conversation.runs[0].sources?.[0]?.originalName, "revenue.csv");
    const started = (await runs.events(owner.user.id, run.id)).find((event) => event.type === "run.started");
    assert.equal(Array.isArray(started?.data.sources), true);
    const sourceRead = (await runs.events(owner.user.id, run.id)).find((event) =>
      event.type === "tool.completed" && event.data.toolName === "read_source"
    );
    assert.match(String(sourceRead?.data.result ?? ""), /North,120/);
    assert.equal((await runs.source(owner.user.id, source.id)).chunkCount, 1);
  } finally {
    await database.close();
    await fs.rm(workspace, { recursive: true, force: true });
  }
});

test("Uploaded source query matches separated search terms instead of one literal phrase", async () => {
  const workspace = await fs.mkdtemp(join(tmpdir(), "agentloop-upload-source-query-"));
  const database = new AppDatabase(":memory:");
  try {

    const skills = new SkillService(database);
    const owner = testOwner();
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database,
      skills,
      workspaceRoot: workspace,
      modelFactory: () => new UploadedSourceQueryModel(),
      compiledPlan: () => new UploadedSourcePlanner(),
      assessorFactory: () => approvingTestAssessor(),
    });
    const source = await runs.uploadSource(owner.user.id, {
      originalName: "foreign-affairs-plan.md",
      mimeType: "text/markdown",
      content: Buffer.from([
        "打造智能化因公出国数字化管理平台。",
        "应用RPA等技术自动化高频流程，利用AI进行风险预警与合规检查。",
        "第一阶段推进风险国别AI预警、照片AI质检和材料智能预审。",
      ].join("\n"), "utf8"),
    });

    const run = await runs.execute(owner.user.id, "总结外事业务 AI 规划", {
      allowDangerousTools: true,
      sourceIds: [source.id],
    });

    assert.equal(run.status, "completed");
    const sourceRead = (await runs.events(owner.user.id, run.id)).find((event) =>
      event.type === "tool.completed" && event.data.toolName === "read_source"
    );
    assert.match(String(sourceRead?.data.result ?? ""), /利用AI进行风险预警/);
  } finally {
    await database.close();
    await fs.rm(workspace, { recursive: true, force: true });
  }
});

test("Uploaded CID-font PDFs with ToUnicode maps become readable source chunks", async () => {
  const workspace = await fs.mkdtemp(join(tmpdir(), "agentloop-upload-cid-pdf-"));
  const database = new AppDatabase(":memory:");
  try {

    const owner = testOwner();
    const runs = new RunService({ decisions: testDecisions,
      database,
      skills: new SkillService(database),
      workspaceRoot: workspace,
      modelFactory: () => { throw new Error("model is not used"); },
    });
    const source = await runs.uploadSource(owner.user.id, {
      originalName: "评估报告案例.pdf",
      mimeType: "application/pdf",
      content: minimalUnicodeCmapPdf("上海虹桥站 碳减排评估报告"),
    });

    assert.equal(source.status, "ready");
    assert.equal(source.chunkCount, 1);
    assert.match(source.summary ?? "", /上海虹桥站\s*碳减排评估报告/);
    const chunks = await new SourceRepository(database).chunks(source.id);
    assert.match(chunks[0]?.content ?? "", /上海虹桥站\s*碳减排评估报告/);
  } finally {
    await database.close();
    await fs.rm(workspace, { recursive: true, force: true });
  }
});

function minimalUnicodeCmapPdf(text: string): Buffer {
  const entries = [...text];
  const encoded = entries
    .map((_char, index) => (index + 1).toString(16).padStart(4, "0"))
    .join("");
  const cmapEntries = entries
    .map((char, index) => `<${(index + 1).toString(16).padStart(4, "0")}> <${utf16BeHex(char)}>`)
    .join("\n");
  const content = `BT /F1 12 Tf 72 720 Td <${encoded}> Tj ET`;
  const cmap = `/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /Adobe-Identity-UCS def
/CMapType 2 def
1 begincodespacerange
<0000> <FFFF>
endcodespacerange
${entries.length} beginbfchar
${cmapEntries}
endbfchar
endcmap
CMapName currentdict /CMap defineresource pop
end
end`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type0 /BaseFont /TestCID /Encoding /Identity-H /ToUnicode 6 0 R >>",
    `<< /Length ${Buffer.byteLength(cmap, "latin1")} >>\nstream\n${cmap}\nendstream`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (let index = 0; index < objects.length; index += 1) {
    offsets.push(Buffer.byteLength(pdf, "latin1"));
    pdf += `${index + 1} 0 obj\n${objects[index]}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(pdf, "latin1");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) pdf += `${offset.toString().padStart(10, "0")} 00000 n \n`;
  pdf += `trailer << /Root 1 0 R /Size ${objects.length + 1} >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

function utf16BeHex(value: string): string {
  const utf16 = Buffer.from(value, "utf16le");
  const swapped = Buffer.alloc(utf16.length);
  for (let index = 0; index + 1 < utf16.length; index += 2) {
    swapped[index] = utf16[index + 1]!;
    swapped[index + 1] = utf16[index]!;
  }
  return swapped.toString("hex").toUpperCase();
}

function ontoflowToolSourceFixture(): RuntimeTool<unknown> {
  return {
    name: "mcp_ontoflow_jtbc_call_rdb_sql_api_query",
    description: "Read approved ODS metadata.",
    capabilities: [{
        id: "data_asset.ods_read",
        category: "data_asset",
        producesEvidenceKinds: ["source_summary", "schema_summary", "record_counts"],
        sourceKinds: ["database"],
      }], source: {
      id: "ontoflow-jtbc",
      aliases: ["ontoflow-jtbc"],
      transport: "mcp",

    },
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (input) => input,
    execute: async () => ({ source_summary: "fixture ODS metadata" }),
  };
}

function priorResultContinuationResolver(inputMode: "prior_result" | "refresh_sources", conflictingDraft = false): ModelAdapter {
  return {
    limits: TEST_MODEL_LIMITS,
    complete: async (request) => {
      if (!request.runId.startsWith("conversation-turn:")) {
        return { content: "seed result completed", finishReason: "stop", toolCalls: [] };
      }
      const refreshSources = inputMode === "refresh_sources";
      if (request.tools[0]?.name === "submit_conversation_turn_correction") {
        const section = request.runtimeContext!.promptSections!.sections.find(item => item.key === "resolver.correction")!;
        const { diagnostics } = JSON.parse(section.content);
        assert.deepEqual(diagnostics.map((item: any) => item.pointer),
          ["/timeRequirements/0"]);
        // The user actually requested fresh data. Retain the acquisition decision.
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "correct-binding", name: request.tools[0].name,
          arguments: { edits: [{ pointer: "/timeRequirements/0", remove: true }] } }] };
      }
      return {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{
          id: `resolve-${inputMode}`,
          name: conversationDecisionToolName(request),
          arguments: conversationDecisionArguments(request, {
            mode: "execute",
            relation: "continue_prior",
            inputs: refreshSources ? [] : [{ id: "result_candidate_1" }],
            ...(conflictingDraft ? { timeRequirements: [{ kind: "interval", expression: "2026年7月至11月", window: {} }] } : {}),
            effectiveGoal: refreshSources
              ? "Refresh the ODS source through ontoflow-jtbc and produce the DDM report."
              : "Use the previously acquired ODS Result from ontoflow-jtbc to produce the DDM report.",
            taskIntent: { fileRequests: [{ targetId: "ddm-report", purpose: "Produce the requested DDM report.", requestQuote: userRequestQuote(request), kind: "document", format: "md" }] },
            evidenceStrategy: refreshSources ? "source_grounded" : "none",
            userConstraints: [{ op: "add", id: "u1" }], memoryAction: "none", memoryIntents: [],
            requiredCapabilityReferences: refreshSources ? [{ kind: "tool_source", reference: "ontoflow-jtbc" }] : [],
          }),
        }],
      };
    },
  };
}

class ConversationWriteModel implements ModelAdapter {
  readonly limits = TEST_MODEL_LIMITS;
  private calls = 0;

  async complete(request: ModelInvocation): Promise<ModelResponse> {
    this.calls += 1;
    if (this.calls === 1) {
      const task = request.messages.filter((message) => message.role === "user").at(-1)?.content ?? "";
      const match = /^write ([^ ]+) as ([^ ]+)$/.exec(task);
      assert.notEqual(match, null);
      assert.match(request.runtimeContext?.content ?? "", /"workspace":\{"root":".*\/conversations\/[^"]+"/);
      return {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{
          id: "write",
          name: "computer_write_file",
          arguments: { path: match![1], content: `${match![2]}\n` },
        }],
      };
    }
    return { content: "file written", finishReason: "stop", toolCalls: [] };
  }
}

class VisibleDirectoryPlanner implements PlanningDriver {
  visibleDirectoryCount = 0;
  visibleToolAvailable = false;

  async plan(task: TaskSpec): Promise<PlanProposal> {
    this.visibleDirectoryCount = task.visibleDirectories?.length ?? 0;
    this.visibleToolAvailable = task.availableToolNames.includes("visible_find_files")
      && task.availableToolNames.includes("visible_read_file");
    return {
      goal: "read visible material",
      selectedSkillIds: [],
      steps: [{
        id: "read_visible_material",
        objective: "Find and read market-brief.md from the authorized visible directory.",
        dependencies: [],
        skillIds: [],
        requiredCapabilities: ["visible_directory_read"],
        successCriteria: [{ id: "read", description: "The visible directory file content was read.", source: "planner" }],
      }],
    };
  }
}

class RecordingVisibleDirectoryPlanner implements PlanningDriver {
  readonly visibleDirectoryCounts: number[] = [];
  readonly workspaceDirectoryCounts: (number | undefined)[] = [];
  readonly structuredRequirements: NonNullable<TaskSpec["canonicalState"]["intent"]["turnResolution"]>["requirements"][] = [];
  readonly availableToolNameSnapshots: string[][] = [];
  readonly responseOnlyFlags: boolean[] = [];
  lastAvailableToolNames: readonly string[] = [];

  async plan(task: TaskSpec): Promise<PlanProposal> {
    const hasVisibleTools = task.availableToolNames.includes("visible_find_files")
      && task.availableToolNames.includes("visible_read_file");
    const taskUnderstanding = task.canonicalState.intent.understanding;
    this.structuredRequirements.push(task.canonicalState.intent.turnResolution?.requirements ?? []);
    const sourceGrounded = taskUnderstanding.evidence.need !== "none";
    this.visibleDirectoryCounts.push(task.visibleDirectories?.length ?? 0);
    this.workspaceDirectoryCounts.push(task.workspaceFacts?.visibleDirectoryCount);
    this.availableToolNameSnapshots.push([...task.availableToolNames]);
    this.responseOnlyFlags.push(task.responseOnly === true);
    this.lastAvailableToolNames = task.availableToolNames;
    return {
      goal: "record visible directory binding",
      selectedSkillIds: [],
      steps: [{
        id: "record-visible-binding",
        objective: "Record whether visible directory bindings were supplied to this run.",
        dependencies: [],
        skillIds: [],
        role: sourceGrounded ? "fact_acquisition" : "deliver",
        requiredCapabilities: hasVisibleTools ? ["visible_directory_read"] : [],
        ...(taskUnderstanding.deliverables === undefined || taskUnderstanding.deliverables.length === 0
          ? {}
          : { targetIds: taskUnderstanding.deliverables.map((target) => target.targetId) }),
        ...(sourceGrounded && task.visibleDirectories![0] !== undefined ? {
          sourceConstraint: { requiredVisibleDirectoryIds: [task.visibleDirectories![0].id] },
          evidenceContract: { requiredKinds: ["source_summary" as const], caveatPolicy: "mark_unverified_facts" as const },
        } : {}),
        successCriteria: [{
          id: "recorded",
          description: "The visible directory binding count was observed by the planner.",
          source: "planner",
        }],
      }],
    };
  }
}

class VisibleDirectoryReadModel implements ModelAdapter {
  readonly limits = TEST_MODEL_LIMITS;
  private calls = 0;

  async complete(request: ModelInvocation): Promise<ModelResponse> {
    assert.match(request.runtimeContext?.content ?? "", /"kind":"visible_directory"/);
    this.calls += 1;
    if (this.calls === 1) {
      return {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{
          id: "find-visible",
          name: "visible_find_files",
          arguments: { rootId: "visible_dir_1", pattern: "**/market-brief.md" },
        }],
      };
    }
    if (this.calls === 2) {
      return {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{
          id: "read-visible",
          name: "visible_read_file",
          arguments: { rootId: "visible_dir_1", path: "market-brief.md" },
        }],
      };
    }
    return {
      content: "Read market-brief.md: local visible directory evidence.",
      finishReason: "stop",
      toolCalls: [],
    };
  }
}

class UploadedSourcePlanner implements PlanningDriver {
  sourceCount = 0;
  readSourceAvailable = false;

  async plan(task: TaskSpec): Promise<PlanProposal> {
    this.sourceCount = task.sources?.length ?? 0;
    this.readSourceAvailable = task.availableToolNames.includes("read_source");
    return {
      goal: "read uploaded source",
      selectedSkillIds: [],
      steps: [{
        id: "read-uploaded-source",
        objective: "Read the uploaded revenue source and summarize the observed rows.",
        dependencies: [],
        skillIds: [],
        requiredCapabilities: ["uploaded_source_read"],
        successCriteria: [{ id: "read-source", description: "The uploaded source chunk was read.", source: "planner" }],
      }],
    };
  }
}

class UploadedSourceReadModel implements ModelAdapter {
  readonly limits = TEST_MODEL_LIMITS;
  private calls = 0;

  async complete(request: ModelInvocation): Promise<ModelResponse> {
    assert.match(request.runtimeContext?.content ?? "", /"sources":\[/);
    this.calls += 1;
    if (this.calls === 1) {
      const context = request.runtimeContext?.content ?? "";
      const sourceId = /"id":"(src_[a-f0-9]{32})"/.exec(context)?.[1];
      assert.ok(sourceId);
      return {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{
          id: "read-source",
          name: "read_source",
          arguments: { chunkIndex: 0 },
        }],
      };
    }
    return {
      content: "Uploaded source read through read_source.",
      finishReason: "stop",
      toolCalls: [],
    };
  }
}

class UploadedSourceQueryModel implements ModelAdapter {
  readonly limits = TEST_MODEL_LIMITS;
  private calls = 0;

  async complete(request: ModelInvocation): Promise<ModelResponse> {
    this.calls += 1;
    if (this.calls === 1) {
      const context = request.runtimeContext?.content ?? "";
      const sourceId = /"id":"(src_[a-f0-9]{32})"/.exec(context)?.[1];
      assert.ok(sourceId);
      return {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{
          id: "read-source-query",
          name: "read_source",
          arguments: {
            chunkIndex: 0,
            query: "人工智能 AI 智能化 规划",
            maxChunks: 10,
          },
        }],
      };
    }
    return {
      content: "Uploaded source query matched AI planning evidence.",
      finishReason: "stop",
      toolCalls: [],
    };
  }
}

class NoToolCompletionModel implements ModelAdapter {
  readonly limits = TEST_MODEL_LIMITS;

  async complete(): Promise<ModelResponse> {
    return { content: "visible directory binding recorded", finishReason: "stop", toolCalls: [] };
  }
}

class ContextAwareConversationIntentModel implements ModelAdapter {
  readonly limits = TEST_MODEL_LIMITS;
  intentCalls = 0;
  readonly intentContexts: string[] = [];

  async complete(request: ModelInvocation): Promise<ModelResponse> {
    if (request.runId.startsWith("conversation-turn:")) {
      this.intentCalls += 1;
      const context = request.runtimeContext?.content ?? "";
      this.intentContexts.push(context);
      assert.match(context, /agentloop\.conversationTurnContext\/v1/);
      const latest = request.messages.filter((message) => message.role === "user").at(-1)?.content ?? "";
      const mode = latest.includes("分析") || latest.includes("生成") ? "execute" : "reply";
      const usesVisibleData = latest.includes("分析");
      return {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{
          id: `intent-${this.intentCalls}`,
          name: conversationDecisionToolName(request),
          arguments: conversationDecisionArguments(request, {
            mode,
            relation: "new_goal",
            inputs: usesVisibleData ? [{ id: "visible_dir_1" }] : [],
            requirements: latest.includes("分组") ? [{ id: "group-score-difference", kind: "acceptance",
              statement: "分析时突出各组打分差异", basis: "explicit" }] : [], effectiveGoal: latest,
            taskIntent: {
              ...(!latest.includes("生成") && { operation: mode === "execute" ? "analysis" : "answer" }),
              fileRequests: latest.includes("生成")
                ? [{
                  targetId: "requested-html",
                  purpose: "Generate the requested HTML file.", requestQuote: userRequestQuote(request),
                  expectedArtifactCount: 1,
                  action: "create",
                  kind: "html",
                  format: "html",
                }]
                : [],
            },
            evidenceStrategy: "none",
            userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
          }),
        }],
      };
    }
    return { content: "conversation intent handled", finishReason: "stop", toolCalls: [] };
  }
}

class GreetingTargetConversationModel implements ModelAdapter {
  readonly limits = TEST_MODEL_LIMITS;

  async complete(request: ModelInvocation): Promise<ModelResponse> {
    if (request.runId.startsWith("conversation-turn:")) {
      return {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{
          id: "resolve-greeting",
          name: conversationDecisionToolName(request),
          arguments: conversationDecisionArguments(request, {
            mode: "reply",
            relation: "new_goal",
            inputs: [],
            effectiveGoal: "Greet the user warmly and invite them to state what they need help with.",
            taskIntent: { fileRequests: [], operation: "answer" },
            evidenceStrategy: "none",
            userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
          }),
        }],
      };
    }
    return { content: "你好，有什么可以帮你？", finishReason: "stop", toolCalls: [] };
  }
}

class TimedConversationIntentModel extends ContextAwareConversationIntentModel {
  readonly completeTimeoutMs = 10_000;
  readonly operationTimeoutMs = 90_000;

  async complete(request: ModelInvocation): Promise<ModelResponse> {
    return { ...await super.complete(request), providerRequestId: "resolver-provider-request" };
  }
}

class FailingConversationResolverModel implements ModelAdapter {
  readonly limits = TEST_MODEL_LIMITS;
  readonly completeTimeoutMs = 10_000;
  readonly operationTimeoutMs = 90_000;

  async complete(request: ModelInvocation): Promise<ModelResponse> {
    if (request.runId.startsWith("conversation-turn:")) {
      throw new AppError("MODEL_ERROR", "Conversation resolver provider request timed out", 502, {
        providerRequestId: "resolver-provider-failure",
      });
    }
    return { content: "unused", finishReason: "stop", toolCalls: [] };
  }
}

class OverEagerPriorArtifactResolverModel implements ModelAdapter {
  readonly limits = TEST_MODEL_LIMITS;

  async complete(request: ModelInvocation): Promise<ModelResponse> {
    if (request.runId.startsWith("conversation-turn:")) {
      const latest = request.messages.filter((message) => message.role === "user").at(-1)?.content ?? "";
      const mutation = /改得更专业|修改|重新生成/u.test(latest);
      return {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{
          id: "over-eager-resolution",
          name: conversationDecisionToolName(request),
          arguments: conversationDecisionArguments(request, {
            mode: mutation ? "execute" : "reply",
            relation: mutation ? "refine_prior" : "continue_prior",
            ...(request.tools[0].inputSchema.properties?.targetGoalCandidateId && { targetGoalCandidateId: "goal_candidate_1" }),
            inputs: [],
            effectiveGoal: "重新读取并验收上一轮 PPT，再解释为何生成得快。",
            taskIntent: {
              ...(!mutation && { operation: "answer" }),
              fileRequests: mutation
                ? [{ targetId: "prior-presentation", purpose: "Deliver the professionally revised prior presentation.", requestQuote: userRequestQuote(request), expectedArtifactCount: 1, action: "modify", kind: "presentation", format: "pptx" }]
                : [],
            },
            evidenceStrategy: "none",
            userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
          }),
        }],
      };
    }
    return {
      content: request.messages.some((message) => /为什么能够这么快|所有的 pptx 制作/u.test(message.content))
        ? "直接解释：这是对话问题，不会重新读取或修改上一轮产物。"
        : "此前交付已经完成。",
      finishReason: "stop",
      toolCalls: [],
    };
  }
}

class ErroneousSourceStrategyArtifactTransformModel extends ConversationWriteModel {
  override async complete(request: ModelInvocation): Promise<ModelResponse> {
    if (!request.runId.startsWith("conversation-turn:")) return await super.complete(request);
    return {
      content: "",
      finishReason: "tool_calls",
      toolCalls: [{
        id: "erroneous-source-strategy",
        name: conversationDecisionToolName(request),
        arguments: conversationDecisionArguments(request, {
          mode: "execute",
          relation: "refine_prior",
          inputs: [{ id: "artifact_candidate_1" }],
          effectiveGoal: "将 prior.html 修改为不依赖外部资源的自包含文件。",
          taskIntent: { fileRequests: [{ targetId: "self-contained-html", purpose: "Make the prior HTML self-contained.", requestQuote: userRequestQuote(request), action: "modify", kind: "html", format: "html" }] },
          evidenceStrategy: "source_grounded",
          userConstraints: [{ op: "add", id: "u1" }], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
        }),
      }],
    };
  }
}

class TerminalInventoryResolverModel extends ConversationWriteModel {
  resolverAttempts = 0;
  readonly repairPrompts: string[] = [];

  override async complete(request: ModelInvocation): Promise<ModelResponse> {
    if (!request.runId.startsWith("conversation-turn:")) return await super.complete(request);
    this.resolverAttempts += 1;
    if (this.resolverAttempts > 1) {
      const draft = JSON.parse(request.runtimeContext!.promptSections!.sections.find(section => section.key === "resolver.correction")!.content);
      this.repairPrompts.push(draft.diagnostics[0].expected);
      return { content: "", finishReason: "tool_calls", toolCalls: [{
        id: "remove-helper", name: "submit_conversation_turn_correction",
        arguments: { edits: [{ pointer: "/taskIntent/fileRequests/1", remove: true }] },
      }] };
    }
    return {
      content: "",
      finishReason: "tool_calls",
      toolCalls: [{
        id: `terminal-deliverable-resolution-${this.resolverAttempts}`,
        name: conversationDecisionToolName(request),
        arguments: conversationDecisionArguments(request, {
          mode: "execute",
          relation: "continue_prior",
          inputs: [{ id: "artifact_candidate_1" }],
          effectiveGoal: "将 merged_output.pdf 平均拆分为 4 份 PDF 子文件并交付。",
          taskIntent: { fileRequests: [{ targetId: "split_pdf_parts", purpose: "将合并 PDF 平均拆分为四份 PDF 子文件并交付。", requestQuote: userRequestQuote(request), expectedArtifactCount: 4, action: "transform", kind: "document", format: "pdf" }] },
          evidenceStrategy: "none",
          userConstraints: [{ op: "add", id: "u1" }], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
        }),
      }],
    };
  }
}

class InvalidExpectedArtifactCountResolverModel implements ModelAdapter {
  readonly limits = TEST_MODEL_LIMITS;
  resolverAttempts = 0;
  readonly repairPrompts: string[] = [];

  async complete(request: ModelInvocation): Promise<ModelResponse> {
    if (!request.runId.startsWith("conversation-turn:")) {
      return { content: "unused", finishReason: "stop", toolCalls: [] };
    }
    this.resolverAttempts += 1;
    if (this.resolverAttempts > 1) {
      const draft = request.runtimeContext!.promptSections!.sections.find(section => section.key === "resolver.correction")!;
      this.repairPrompts.push(draft.content);
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "count", name: "submit_conversation_turn_correction",
        arguments: { edits: [{ pointer: "/taskIntent/fileRequests/0/expectedArtifactCount", value: 1 }] } }] };
    }
    return {
      content: "",
      finishReason: "tool_calls",
      toolCalls: [{
        id: `missing-artifact-count-${this.resolverAttempts}`,
        name: conversationDecisionToolName(request),
        arguments: conversationDecisionArguments(request, {
          mode: "execute",
          relation: "new_goal",
          inputs: [],
          effectiveGoal: "生成一个 PDF 文件。",
          taskIntent: { fileRequests: [{ targetId: "requested-pdf", purpose: "生成用户请求的 PDF 文件。", requestQuote: userRequestQuote(request), expectedArtifactCount: 0, kind: "document", format: "pdf" }] },
          evidenceStrategy: "none",
          userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
        }),
      }],
    };
  }
}

class InvalidEvidenceStrategyResolverModel implements ModelAdapter {
  readonly limits = TEST_MODEL_LIMITS;
  resolverAttempts = 0;
  readonly repairPrompts: string[] = [];

  async complete(request: ModelInvocation): Promise<ModelResponse> {
    if (!request.runId.startsWith("conversation-turn:")) {
      return { content: "unused", finishReason: "stop", toolCalls: [] };
    }
    this.resolverAttempts += 1;
    if (this.resolverAttempts > 1) {
      const draft = request.runtimeContext?.promptSections?.sections.find(section => section.key === "resolver.correction");
      assert.ok(draft);
      assert.equal(request.tools[0].name, "submit_conversation_turn_correction");
      this.repairPrompts.push(draft.content);
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "fix-strategy", name: request.tools[0].name,
        arguments: { edits: [{ pointer: "/evidenceStrategy", value: "none" }] } }] };
    }
    return {
      content: "",
      finishReason: "tool_calls",
      toolCalls: [{
        id: `invalid-evidence-strategy-${this.resolverAttempts}`,
        name: conversationDecisionToolName(request),
        arguments: conversationDecisionArguments(request, {
          mode: "execute",
          relation: "new_goal",
          inputs: [],
          effectiveGoal: "生成一个 PDF 文件。",
          taskIntent: { fileRequests: [{ targetId: "requested-pdf", purpose: "生成用户请求的 PDF 文件。", requestQuote: userRequestQuote(request), kind: "document", format: "pdf" }] },
          evidenceStrategy: "unsupported",
          userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
        }),
      }],
    };
  }
}

class InventedNewGoalCandidateResolverModel implements ModelAdapter {
  readonly limits = TEST_MODEL_LIMITS;
  resolverAttempts = 0;
  readonly repairPrompts: string[] = [];
  firstSchemaHadTargetGoalCandidateId = false;
  firstSchemaHadTargetArtifact = false;
  firstRelationEnum: readonly unknown[] = [];
  firstVisibleDirectoryIdEnum: readonly unknown[] = [];
  firstRuntimeContext = "";

  async complete(request: ModelInvocation): Promise<ModelResponse> {
    if (!request.runId.startsWith("conversation-turn:")) {
      return { content: "unused", finishReason: "stop", toolCalls: [] };
    }
    this.resolverAttempts += 1;
    if (this.resolverAttempts === 1) {
      const schema = request.tools[0]?.inputSchema as { readonly properties?: Readonly<Record<string, unknown>> };
      const properties = schema.properties ?? {};
      this.firstSchemaHadTargetGoalCandidateId = properties.targetGoalCandidateId !== undefined;
      this.firstSchemaHadTargetArtifact = (properties.inputs as any).items.oneOf?.some((item: any) => item.properties.id.enum.some((id: string) => id.startsWith("artifact_candidate_"))) ?? false;
      this.firstRelationEnum = (properties.relation as { readonly enum?: readonly unknown[] } | undefined)?.enum ?? [];
      this.firstVisibleDirectoryIdEnum = (properties.inputs as any).items.oneOf?.flatMap((item: any) =>
        item.properties.id.enum.filter((id: string) => id.startsWith("visible_dir_"))) ?? [];
      this.firstRuntimeContext = request.runtimeContext?.content ?? "";
    } else {
      const correction = request.runtimeContext?.promptSections?.sections.find(section => section.key === "resolver.correction");
      const diagnostics = JSON.parse(correction!.content).diagnostics;
      this.repairPrompts.push(JSON.stringify(diagnostics));
      assert.equal(request.tools[0].name, "submit_conversation_turn_correction");
      assert.deepEqual(diagnostics.map((d: any) => d.pointer), ["/inputs", "/targetGoalCandidateId"]);
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "correct", name: request.tools[0].name,
        arguments: { edits: [{ pointer: "/inputs", value: [] }, { pointer: "/targetGoalCandidateId", remove: true }] } }] };
    }
    return {
      content: "",
      finishReason: "tool_calls",
      toolCalls: [{
        id: `invented-new-goal-candidate-${this.resolverAttempts}`,
        name: conversationDecisionToolName(request),
        arguments: conversationDecisionArguments(request, {
          mode: "execute",
          relation: "new_goal",
          ...(this.resolverAttempts === 1
            ? {
                targetGoalCandidateId: "goal_candidate_1",
                inputs: [{ path: "/workspace/game-crowdfunding.pptx" }],
              }
            : {}),
          effectiveGoal: "根据当前材料生成一个用于众筹介绍的 PPTX。",
          taskIntent: { fileRequests: [{ targetId: "crowdfunding-presentation", purpose: "交付用于游戏众筹介绍的演示文稿。", requestQuote: userRequestQuote(request), kind: "presentation", format: "pptx" }] },
          evidenceStrategy: "none",
          userConstraints: [{ op: "add", id: "u1" }], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
        }),
      }],
    };
  }
}

class PriorArtifactLineageDriftModel extends ConversationWriteModel {
  override async complete(request: ModelInvocation): Promise<ModelResponse> {
    if (!request.runId.startsWith("conversation-turn:")) return await super.complete(request);
    const schema = request.tools[0]?.inputSchema as { readonly properties?: Readonly<Record<string, unknown>> };
    const properties = schema.properties ?? {};
    assert.equal(properties.targetGoalCandidateId, undefined);
    const targetArtifact = (properties.inputs as any).items.oneOf.find((item: any) => item.title === ORIGINAL_INPUT_SCHEMA_TITLE);
    assert.deepEqual(targetArtifact?.properties.id.enum,
      ["artifact_candidate_1"],
    );
    return {
      content: "",
      finishReason: "tool_calls",
      toolCalls: [{
        id: "prior-artifact-lineage-drift",
        name: conversationDecisionToolName(request),
        arguments: conversationDecisionArguments(request, {
          mode: "execute",
          relation: "new_goal",
          inputs: [{ id: "artifact_candidate_1" }],
          effectiveGoal: "将 merged_output.pdf 平均拆分为 4 份 PDF 子文件并交付。",
          taskIntent: { fileRequests: [{ targetId: "split_pdf_parts", purpose: "将合并 PDF 平均拆分为四份 PDF 子文件并交付。", requestQuote: userRequestQuote(request), expectedArtifactCount: 4, action: "transform", kind: "document", format: "pdf" }] },
          evidenceStrategy: "none",
          userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
        }),
      }],
    };
  }
}

class AlwaysMalformedPriorArtifactResolverModel extends ConversationWriteModel {
  resolverAttempts = 0;

  override async complete(request: ModelInvocation): Promise<ModelResponse> {
    if (!request.runId.startsWith("conversation-turn:")) return await super.complete(request);
    this.resolverAttempts += 1;
    return {
      content: "",
      finishReason: "tool_calls",
      toolCalls: [{
        id: `malformed-prior-artifact-${this.resolverAttempts}`,
        name: conversationDecisionToolName(request),
        arguments: conversationDecisionArguments(request, {
          mode: "execute",
          relation: "refine_prior",
          inputs: [{ id: "artifact_candidate_1" }],
          effectiveGoal: "将 merged_output.pdf 平均拆分为 4 份 PDF 子文件并交付。",
          taskIntent: { fileRequests: [{ targetId: "split_pdf_parts", purpose: "将合并 PDF 平均拆分为四份 PDF 子文件并交付。", requestQuote: userRequestQuote(request), expectedArtifactCount: 0, action: "transform", kind: "document", format: "pdf" }] },
          evidenceStrategy: "none",
          userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
        }),
      }],
    };
  }
}
