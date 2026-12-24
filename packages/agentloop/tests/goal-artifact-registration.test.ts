import { conversationDecisionArguments } from "./runtime-test-helpers.ts";
import { userRequestQuote } from "./runtime-test-helpers.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { conversationDecisionToolName } from "./runtime-test-helpers.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppDatabase } from "../src/storage/database.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { CanonicalRunStateRepository } from "../src/runtime/canonical-run-state-repository.ts";
import { TEST_MODEL_LIMITS, approvingTestAssessor } from "./runtime-test-helpers.ts";

const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="60"><path d="M10 50L110 10" stroke="blue"/></svg>';
const offer = "需要的话，我可以把这条路线画成 SVG 示意图。";
const goal = "生成用户已确认的路线示意图，并在对话中说明路线";
const files = [{ targetId: "map", purpose: "用户确认的路线示意图", format: "svg" }];
const call = (name: string, args: unknown) => ({ content: "", finishReason: "tool_calls" as const,
  toolCalls: [{ id: `${name}-${crypto.randomUUID()}`, name, arguments: args }] });

for (const premature of [false, true]) test(`two files retain their own delivery work before and after submission (premature=${premature})`, async t => {
  const root = await mkdtemp(join(tmpdir(), "partial-delivery-"));
  const database = new AppDatabase(":memory:");
  const input = "交付 SVG 插图和 Markdown 说明文件";
  let turn = 0;
  const runs = new RunService({ decisions: testDecisions, database, workspaceRoot: root, skills: new SkillService(database),
    assessmentMode: "auto_approve", stepCandidateControl: true, maxSteps: 9,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      if (request.runId.startsWith("conversation-turn:")) return call(conversationDecisionToolName(request), conversationDecisionArguments(request, {
        mode: "execute", effectiveGoal: input, evidenceStrategy: "none", requiredCapabilityReferences: [],
        taskIntent: { fileRequests: [{ targetId: "art", purpose: "插图", requestQuote: userRequestQuote(request), format: "svg" },
          { targetId: "notes", purpose: "说明文件", requestQuote: userRequestQuote(request), format: "md" }] },
      }));
      if (request.tools[0]?.name === "select_methods") return call("select_methods",
        Object.fromEntries(Object.keys((request.tools[0].inputSchema as any).properties).map(key => [key, []])));
      turn++;
      if (turn === 1) return call("computer_write_file", { path: "sample.svg", content: svg, deliveryTargetId: "art" });
      const context = request.runtimeContext!.content;
      const writeNotes = premature ? 4 : 3;
      if (turn === 2) {
        assert.match(context, /register_selected_versions/);
        return call("register_artifacts", { files: [{ path: "sample.svg" }] });
      }
      if (turn === 3) {
        assert.match(context, /"fileWork":\[\{"targetId":"notes","action":"locate_or_produce_file"\}\]/);
        assert.doesNotMatch(context, /Locate or produce the missing file/);
      }
      if (turn === writeNotes) {
        if (premature) assert.match(context, /Locate or produce the missing file/);
        return call("computer_write_file", { path: "notes.md", content: "# 说明\n蓝色线段", deliveryTargetId: "notes" });
      }
      if (turn === writeNotes + 1) {
        assert.doesNotMatch(context, /"fileWork":/);
        assert.ok(request.messages.some(m => m.role === "tool" && m.name === "register_artifacts" && m.content.includes("notes.md")));
      }
      return call("submit_step_candidate", { output: "插图为蓝色线段。" });

    } }),
  });
  t.after(async () => { await runs.closeRunEvents(); await database.close(); await rm(root, {recursive:true,force:true}); });
  const start = await runs.startConversation("owner", input, { allowDangerousTools: true });
  await runs.whenRunIdle(start.id);
  const run = await runs.get("owner", start.id);
  const events = await runs.events("owner", run.id);
  assert.equal(run.status, "completed", JSON.stringify(events.filter(e => /failed|rejected/.test(e.type)).slice(-8)));
  assert.equal(turn, premature ? 5 : 4);
  assert.equal(events.filter(e => e.type === "candidate.rejected").length, premature ? 1 : 0);
  assert.equal(events.filter(e => e.type === "candidate.submitted").length, premature ? 2 : 1);
  assert.equal(events.filter(e => e.type === "tool.completed" && e.data.toolName === "register_artifacts").length, 2);
  const state = await new CanonicalRunStateRepository(database).get(run.id);
  assert.deepEqual(Object.values(state.targets).map(t => t.status), ["accepted", "accepted"]);
});

for (const operation of ["answer", "lookup", "analysis", "composite"]) for (const assessmentMode of ["auto_approve", "advisory"] as const)
for (const stepCandidateControl of [false, true]) test(`accepted file offer survives work classification through download (${operation}, ${assessmentMode}, control=${stepCandidateControl})`, async () => {
  const root = await mkdtemp(join(tmpdir(), "goal-artifact-"));
  const database = new AppDatabase(join(root, "runtime.sqlite"));
  let accepted = false, resolutions = 0, executions = 0, assessments = 0;
  const runs = new RunService({ decisions: testDecisions, database, workspaceRoot: root, skills: new SkillService(database), assessmentMode, stepCandidateControl,
    assessorFactory: () => ({ assess: async input => {
      if (accepted) {
        assessments++;
        const claims = input.evidence.deliveryCandidate!.deliveryClaims;
        assert.deepEqual(new Set(claims.map(c => c.targetId)), new Set(["map", "answer"]));
        assert.ok(claims.find(c => c.targetId === "map")!.artifact!.registrationToolCallId);
      }
      return approvingTestAssessor().assess(input);
    } }),
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      if (request.runId.startsWith("conversation-turn:")) {
        if (!accepted) return call(conversationDecisionToolName(request), conversationDecisionArguments(request, { mode: "reply", relation: "new_goal", inputs: [],
          effectiveGoal: "在对话中说明路线", taskIntent: { fileRequests: [] }, evidenceStrategy: "none", requiredCapabilityReferences: [] }));
        resolutions++;
        if (resolutions === 1) {
          assert.match(JSON.stringify(request), /SVG/);
          // Original failure: a valid work category with an omitted inventory.
          return call(conversationDecisionToolName(request), conversationDecisionArguments(request, { mode: "execute", relation: "continue_prior", inputs: [],
            effectiveGoal: goal, taskIntent: { operation, conversationOutputs: ["路线说明"] }, evidenceStrategy: "none", requiredCapabilityReferences: [] }));
        }
        assert.equal(resolutions, 2);
        assert.equal(request.tools[0].name, "submit_conversation_turn_correction");
        return call("submit_conversation_turn_correction", { edits: [
          { pointer: "/taskIntent/fileRequests", value: files.map(file => ({ ...file, requestQuote: "需要的", acceptedOfferQuote: offer })) },
        ] });
      }
      if (!accepted) return { content: offer, finishReason: "stop", toolCalls: [] };
      const methods = request.tools.find(t => t.name === "select_methods");
      if (methods) return call("select_methods", Object.fromEntries(Object.keys((methods.inputSchema as any).properties).map(key => [key, []])));
      executions++;
      if (executions === 1) return call("computer_write_file", { path: "route.svg", content: svg, deliveryTargetId: "map" });
      const receipt = request.messages.findLast(m => m.role === "tool" && m.name === "register_artifacts");
      assert.ok(receipt, "the selected file must be registered before delivery");
      const artifactRef = JSON.parse(receipt.content).artifacts[0].artifactRef;
      if (stepCandidateControl) return call("submit_step_candidate", { output: "路线说明和路线图已交付。", deliveries: [{ targetId: "map", artifactRefs: [artifactRef] }] });
      return { content: "路线说明和路线图已交付。", finishReason: "stop", toolCalls: [] };
    } }), maxSteps: 6,
  });
  try {
    const prior = await runs.executeConversation("owner", "请说明路线");
    assert.equal(prior.status, "completed");
    accepted = true;
    const result = await runs.executeConversation("owner", "需要的", { conversationId: prior.conversationId, allowDangerousTools: true });
    const events = await runs.events("owner", result.id);
    assert.equal(result.status, "completed", JSON.stringify(events.filter(e => /failed|rejected/.test(e.type))));
    assert.equal(resolutions, 2);
    assert.equal(events.filter(e => e.type === "tool.completed" && e.data.toolName === "computer_write_file").length, 1);
    const registered = events.filter(e => e.type === "tool.completed" && e.data.toolName === "register_artifacts");
    assert.equal(registered.length, 1);
    const planned = events.find(e => e.type === "tool.planned" && e.data.toolName === "register_artifacts")!;
    assert.equal(planned.data.runtimeOwned, true);
    const state = await new CanonicalRunStateRepository(database).get(result.id);
    assert.equal(state.intent.turnResolution!.taskIntent.operation, operation);
    assert.equal(state.targets.map.surface, "workspace_artifact");
    assert.equal(state.targets.map.status, "accepted");
    // The application check applies in both modes and consumes no model reviews.
    assert.equal(assessments, 1);
    assert.equal(events.filter(e => e.type === "review.completed").length, 0);
    const artifacts = await runs.processArtifacts("owner", result.id);
    assert.equal(artifacts.filter(a => a.registration).length, 1);
    assert.equal((await runs.readProcessArtifact("owner", result.id, artifacts[0].id)).content.toString(), svg);
    await runs.closeRunEvents();
  } finally { await database.close(); await rm(root, { recursive: true, force: true }); }
});

for (const assessmentMode of ["auto_approve", "advisory"] as const) test(`a verified but unregistered revised goal file requires registration without regeneration (${assessmentMode})`, async () => {
  const root = await mkdtemp(join(tmpdir(), "revised-goal-artifact-"));
  const database = new AppDatabase(":memory:");
  let executions = 0;
  const runs = new RunService({ decisions: testDecisions, database, workspaceRoot: root, skills: new SkillService(database), assessmentMode,
    assessorFactory: approvingTestAssessor, maxSteps: 8,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      if (request.runId.startsWith("conversation-turn:")) return call(conversationDecisionToolName(request), conversationDecisionArguments(request, {
        mode: "execute", relation: "new_goal", inputs: [], effectiveGoal: goal, evidenceStrategy: "none", requiredCapabilityReferences: [],
        taskIntent: { operation: "answer", fileRequests: files.map(file => ({ ...file, requestQuote: userRequestQuote(request) })) },
      }));
      const methods = request.tools.find(t => t.name === "select_methods");
      if (methods) return call("select_methods", Object.fromEntries(Object.keys((methods.inputSchema as any).properties).map(key => [key, []])));
      if (++executions === 1) return call("computer_write_file", { path: "route.svg", content: svg.replace("blue", "gray") });
      if (executions === 2) return call("computer_write_file", { path: "route.svg", content: svg, mode: "overwrite", deliveryTargetId: "map" });
      if (executions === 3) return { content: "路线图已生成。", finishReason: "stop", toolCalls: [] };
      if (executions === 4) {
        assert.match(request.runtimeContext!.content, /File delivery requires immutable registration/);
        return call("register_artifacts", { files: [{ path: "route.svg" }] });
      }
      return { content: "路线图已交付。", finishReason: "stop", toolCalls: [] };
    } }),
  });
  try {
    const run = await runs.executeConversation("owner", "生成 SVG 路线图", { allowDangerousTools: true });
    const events = await runs.events("owner", run.id);
    assert.equal(run.status, "completed");
    assert.equal(events.filter(e => e.type === "candidate.rejected").length, 0, "Runtime registers the verified current version before candidate review");
    assert.equal(events.filter(e => e.type === "tool.completed" && e.data.toolName === "computer_write_file").length, 2);
    assert.equal(events.filter(e => e.type === "tool.completed" && e.data.toolName === "register_artifacts").length, 1);
    const saved = (await runs.processArtifacts("owner", run.id)).find(a => a.registration)!;
    assert.equal((await runs.readProcessArtifact("owner", run.id, saved.id)).content.toString(), svg);
    await runs.closeRunEvents();
  } finally { await database.close(); await rm(root, { recursive: true, force: true }); }
});
