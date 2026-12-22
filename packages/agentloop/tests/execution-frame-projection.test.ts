import { readLoopStepFrame } from "./fixtures/prompt-context.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { DefaultStepExecutionStrategy, projectLoopStepFrameForPrompt, type StepExecutionDecision, type StepExecutionInput } from "../src/runtime/step-execution-strategy.ts";
import { deriveCurrentDecisionView, projectCurrentDecisionView } from "../src/runtime/current-decision-view.ts";
import { deriveRuntimeStepEvidenceState, runtimeStepToolProgressPolicy } from "../src/runtime/tool-progress-policy.ts";
import { runAgentLoop } from "../src/runtime/agent-loop.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";

const view = projectCurrentDecisionView(deriveCurrentDecisionView({ runId: "frame-projection" }));
const strategy = new DefaultStepExecutionStrategy();
const input: StepExecutionInput = { modelStep: 1, maxSteps: 4, hardLimit: 4, convergenceOnly: false,
  availableTools: [{ name: "inspect", description: "Inspect evidence", inputSchema: { type: "object" } }], priorToolEvidence: [] };

test("model frame omits only exact duplicated guidance and retains the complete strategy decision", () => {
  const decision = strategy.prepareModelStep({ ...input, currentDecisionView: view });
  const before = structuredClone(decision);
  const projected = projectLoopStepFrameForPrompt(decision);
  assert.equal(Object.hasOwn(projected.currentStage, "toolUsePolicy"), false);
  assert.equal(Object.hasOwn(projected, "projectionIntent"), false);
  assert.deepEqual(projected.currentDecisionView, view);
  assert.deepEqual({ ...projected, currentStage: { ...projected.currentStage, toolUsePolicy: view.instruction },
    projectionIntent: decision.promptProjection }, decision.loopStepFrame);
  assert.deepEqual(decision, before);
  assert.equal(decision.loopStepFrame.currentStage.toolUsePolicy, view.instruction);
});

test("completion guidance uses the offered submission protocol only for ready registered files", () => {
  const target = { targetId: "report", deliveryTargetId: "report", purpose: "Weekly report", kind: "html",
    path: "report.html", versionId: "v1", bytes: 100, sha256: "a".repeat(64), observedByToolCallId: "write", registeredArtifactRef: "ar_file" };
  const ready = { ...view, nextAction: "submit_completion_candidate", workProducts: { ...view.workProducts, deliveryTargets: [target] } };
  const decision = strategy.prepareModelStep({ ...input, currentDecisionView: ready });
  for (const protocol of ["text", "control", "deliveries"] as const) {
    const stage = projectLoopStepFrameForPrompt(decision, protocol).currentStage;
    assert.equal(stage.registeredFiles?.[0]?.artifactRef, "ar_file");
    assert.match(stage.submission!, protocol === "text" ? /assistant text without tool calls/ : /submit_step_candidate/);
    if (protocol === "deliveries") {
      assert.match(stage.submission!, /omit their targets from deliveries/);
      assert.doesNotMatch(stage.submission!, /Map targetIds/);
    } else assert.match(stage.submission!, /do not register unchanged files again/);
  }
  const blocked = strategy.prepareModelStep({ ...input, currentDecisionView: { ...ready,
    candidateReadiness: { readyForAssessment: false, blockedBy: ["unread_results"] } } });
  assert.equal(projectLoopStepFrameForPrompt(blocked, "text").currentStage.submission, undefined);
});

test("a source or computed result has a submission path without repeating its producer", () => {
  for (const nextAction of ["evidence_acquisition", "analysis", "submit_completion_candidate"] as const) {
    const ready = { ...view, nextAction, candidateReadiness: { readyForAssessment: true, blockedBy: [] } };
    const decision = strategy.prepareModelStep({ ...input, currentDecisionView: ready });
    const before = structuredClone(decision);
    assert.match(projectLoopStepFrameForPrompt(decision, "text").currentStage.submission!, /assistant text without tool calls/);
    assert.match(projectLoopStepFrameForPrompt(decision, "control").currentStage.submission!, /submit_step_candidate alone/);
    assert.match(projectLoopStepFrameForPrompt(decision, "text").currentStage.submission!, /Runtime publishes the Result/);
    assert.equal(projectLoopStepFrameForPrompt(decision).currentStage.submission, undefined, "old callers do not gain an assumed protocol");
    assert.deepEqual(decision, before);
  }
  const blocked = strategy.prepareModelStep({ ...input, currentDecisionView: { ...view,
    candidateReadiness: { readyForAssessment: false, blockedBy: ["missing_tool_evidence"] } } });
  assert.equal(projectLoopStepFrameForPrompt(blocked, "text").currentStage.submission, undefined);
});

for (const currentDecisionView of [undefined, view]) {
  test(`convergence keeps its unique policy (view=${currentDecisionView !== undefined})`, () => {
    const decision = strategy.prepareModelStep({ ...input, convergenceOnly: true, currentDecisionView });
    const projected = projectLoopStepFrameForPrompt(decision);
    assert.equal(projected.mode, "terminal_candidate");
    assert.equal(projected.currentStage.toolUsePolicy, decision.loopStepFrame.currentStage.toolUsePolicy);
    assert.match(projected.currentStage.toolUsePolicy!, /Use available tools only for missing evidence/);
    assert.deepEqual(decision.toolCatalog.availableToolNames, ["inspect"]);
  });
}

const evidence = deriveRuntimeStepEvidenceState({ policy: runtimeStepToolProgressPolicy(["source_summary"]), evidence: [] })!;
for (const [name, extra] of [
  ["first action", {}],
  ["prior observations", { priorToolEvidence: [{ toolCallId: "prior", toolName: "inspect", result: "exact prior result", isError: false }] }],
  ["work product", { workProductContext: { instruction: "Unverified observation", versionId: "v2" } }],
  ["legacy evidence view", { stepEvidenceState: evidence }],
] as const) {
  test(`a frame without a current decision preserves its ${name} guidance`, () => {
    const decision = strategy.prepareModelStep({ ...input, ...extra });
    const projected = projectLoopStepFrameForPrompt(decision);
    assert.equal(projected.currentStage.toolUsePolicy, decision.loopStepFrame.currentStage.toolUsePolicy);
    assert.equal(Object.hasOwn(projected, "projectionIntent"), false);
  });
}

test("custom frame instructions and distinct projection policies are preserved exactly", () => {
  const original = strategy.prepareModelStep({ ...input, currentDecisionView: view });
  const decision: StepExecutionDecision = { ...original, loopStepFrame: { ...original.loopStepFrame,
    currentStage: { ...original.loopStepFrame.currentStage, toolUsePolicy: "Custom stage-specific instruction" },
    projectionIntent: { ...original.promptProjection, instruction: "Distinct custom projection" } } };
  const before = structuredClone(decision);
  assert.deepEqual(projectLoopStepFrameForPrompt(decision), decision.loopStepFrame);
  assert.deepEqual(decision, before);
  const { projectionIntent: _, ...withoutProjection } = decision.loopStepFrame;
  assert.deepEqual(projectLoopStepFrameForPrompt({ ...decision, loopStepFrame: withoutProjection }), withoutProjection);
});

test("restored strategy decisions retain exact identities, gaps and evidence in the projected frame", () => {
  const decision = strategy.prepareModelStep({ ...input, currentDecisionView: view });
  assert.deepEqual(projectLoopStepFrameForPrompt(JSON.parse(JSON.stringify(decision))),
    JSON.parse(JSON.stringify(projectLoopStepFrameForPrompt(decision))));
  assert.deepEqual(projectLoopStepFrameForPrompt(decision).currentDecisionView!.identity, view.identity);
  assert.deepEqual(projectLoopStepFrameForPrompt(decision).currentDecisionView!.currentGap, view.currentGap);
});

for (const withContext of [false, true]) {
  test(`formal loop serializes the projected frame and one independent policy (context=${withContext})`, async () => {
    const runId = "frame-projection";
    const userInput = "Only explain A; no publication.";
    const canonicalState = createCanonicalRunState({ runId, userInput, now: 1, understanding: understandTask({ objective: userInput }) });
    let calls = 0;
    let captured: StepExecutionDecision | undefined;
    let before: string | undefined;
    const decisionStrategy = { id: strategy.id, prepareModelStep(i: StepExecutionInput) {
      captured = strategy.prepareModelStep(i); before = JSON.stringify(captured); return captured;
    } };
    const result = await runAgentLoop({ runId, input: userInput, systemPrompt: "Explain the selected scope.",
      runtimeContext: { phase: "execution", content: "Exact accepted HIL answer: only A; no publication." },
      tools: new ToolRegistry([]), maxSteps: 2, stepExecutionStrategy: decisionStrategy,
      ...(withContext ? { currentDecisionContext: () => ({ canonicalState, stepId: "leaf" }) } : {}),
      grant: createCapabilityGrant({ actorUserId: "owner", runId, depth: 0, allowedToolNames: [], allowedSkillIds: [] }),
      model: { limits: { contextWindowTokens: 128_000, maxOutputTokens: 4096 }, async complete(request) {
        calls++;
        const content = request.runtimeContext!.content;
        const frame = readLoopStepFrame(content)!;
        const policy = JSON.parse(content.match(/<prompt_projection_policy source="server">\n([^\n]+)\n/)![1]!);
        assert.deepEqual(frame, JSON.parse(JSON.stringify(projectLoopStepFrameForPrompt(captured!, "text"))));
        assert.deepEqual(policy, captured!.promptProjection);
        assert.equal(Object.hasOwn(frame, "projectionIntent"), false);
        assert.equal(Object.hasOwn(frame.currentStage, "toolUsePolicy"), !withContext);
        assert.match(content, /Exact accepted HIL answer: only A; no publication/);
        assert.equal(request.messages.at(-1)!.content, userInput);
        assert.equal(JSON.stringify(captured), before);
        return { content: "A explained within the accepted scope.", finishReason: "stop", toolCalls: [] };
      } },
    });
    assert.equal(calls, 1);
    assert.equal(result.output, "A explained within the accepted scope.");
  });
}

for (const streaming of [false, true]) {
  test(`formal tool loop preserves the committed result and unique convergence policy (stream=${streaming})`, async () => {
    const runId = "frame-convergence";
    const canonicalState = createCanonicalRunState({ runId, userInput: "Read A and explain it.", now: 1,
      understanding: understandTask({ objective: "Read A and explain it." }) });
    let calls = 0;
    let effects = 0;
    const reply = async (request: import("../src/runtime/contracts.ts").ModelInvocation) => {
      calls++;
      const frame = readLoopStepFrame(request.runtimeContext?.content)!;
      assert.equal(Object.hasOwn(frame, "projectionIntent"), false);
      assert.deepEqual(request.tools.map(tool => tool.name), ["inspect"]);
      if (calls === 1) {
        assert.equal(Object.hasOwn(frame.currentStage, "toolUsePolicy"), false);
        return { content: "", finishReason: "tool_calls" as const,
          toolCalls: [{ id: "read-A", name: "inspect", arguments: {} }] };
      }
      assert.equal(frame.mode, "terminal_candidate");
      assert.match(frame.currentStage.toolUsePolicy, /Use available tools only for missing evidence/);
      const result = request.messages.find(message => message.role === "tool" && message.toolCallId === "read-A");
      assert.ok(result);
      assert.deepEqual(JSON.parse(result.content), { scope: "A", value: 42, caveat: "B remains unknown" });
      return { content: "A=42; B remains unknown.", finishReason: "stop" as const, toolCalls: [] };
    };
    const result = await runAgentLoop({ runId, input: canonicalState.intent.userInput, systemPrompt: "Use exact evidence.",
      tools: new ToolRegistry([{ name: "inspect", description: "Read A", inputSchema: { type: "object" },
        effect: "read", replaySafe: true, parse: value => value, execute: async () => {
          effects++; return { scope: "A", value: 42, caveat: "B remains unknown" };
        } }]),
      currentDecisionContext: () => ({ canonicalState, stepId: "leaf" }),
      contextPolicy: { executionHistoryProjection: "canonical" },
      shouldConvergeAfterToolStep: () => true, maxSteps: 3,
      grant: createCapabilityGrant({ actorUserId: "owner", runId, depth: 0, allowedToolNames: ["inspect"], allowedSkillIds: [] }),
      model: { limits: { contextWindowTokens: 128_000, maxOutputTokens: 4096 }, complete: reply,
        ...(streaming ? { streamComplete: async (request, _onDelta) => reply(request) } : {}) },
      ...(streaming ? { emit: async () => {} } : {}),
    });
    assert.equal(effects, 1);
    assert.equal(calls, 2);
    assert.equal(result.output, "A=42; B remains unknown.");
  });
}
