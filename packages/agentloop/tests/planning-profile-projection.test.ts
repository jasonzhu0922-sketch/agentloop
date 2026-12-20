import { registeredTestTools } from "./registered-runtime-tools.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { ModelPlanner } from "../src/planning/planner.ts";
import { admitPlan } from "../src/planning/admission.ts";
import type { TaskSpec } from "../src/planning/contracts.ts";
import type { ModelInvocation, ModelResponse } from "../src/runtime/contracts.ts";
import { amendCanonicalIntent, createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { operationProfilesForTaskUnderstanding } from "../src/runtime/operation-profiles.ts";
import { understandTask, type StructuredTaskOperationProfile } from "../src/runtime/task-intent.ts";
import { buildUserAuthorityContext } from "../src/runtime/user-authority.ts";
import { buildTaskProfile, formatDynamicPromptContext, projectTaskProfileForPrompt } from "../src/runtime/dynamic-prompt.ts";
import type { PracticeProfileSelection } from "../src/runtime/practice-profiles.ts";

const practice: PracticeProfileSelection = {
  schema: "agentloop.practiceProfileSelection/v1", id: "analysis-guidance", version: "1",
  contentHash: "a".repeat(64), reason: "Deployment-selected guidance for this task",
  guidance: { instructions: ["Retain the requested analysis scope exactly."],
    antiPatterns: ["Never substitute a provider field for the requested fact."] },
};

function fixture(ids: readonly StructuredTaskOperationProfile[], withPractice: boolean): TaskSpec {
  const runId = "profile-projection";
  const objective = "Explain the supplied material in the conversation.";
  const understanding = { ...understandTask({ objective, evidenceDemand: "none", resolvedTaskIntent: {
    schema: "agentloop.conversationTaskIntent/v1", operation: "explain", requiresExecution: true,
    deliverables: [{ targetId: "answer", purpose: objective, expectedArtifactCount: 1,
      action: "none", kind: "none", surface: "conversation" }],
  } }), operationProfiles: ids, ...(withPractice ? { practiceProfiles: [practice] } : {}) };
  return { runId, availableSkills: [], availableToolNames: [], availableTools: registeredTestTools([]),
    canonicalState: createCanonicalRunState({ runId, userInput: objective, understanding, now: 1 }) };
}

function response(task: TaskSpec): ModelResponse {
  return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "plan", name: "submit_outcome_plan", arguments: {
    schema: "agentloop.planDraft/v2", shape: "single_leaf",
    leaves: [{ key: "answer", objective: task.canonicalState.intent.userInput, dependsOn: [], role: "deliver",
      targetIds: ["answer"], execution: { kind: "conversation" } }],
  } }] };
}

function context(request: ModelInvocation) {
  return JSON.parse(request.runtimeContext!.content.match(/<planning_context source="server">\n([^\n]+)\n/)![1]!);
}

for (const ids of [[], ["data_analysis"], ["data_analysis", "source_acquisition"],
  ["data_analysis", "artifact_build"], ["web_research"]] as const) {
  for (const withPractice of [false, true]) {
    test(`Planner presents one complete profile projection (${ids.length} operations, practices=${withPractice})`, async () => {
      const task = fixture(ids, withPractice);
      const before = JSON.stringify(task);
      let calls = 0;
      let eventProfile: unknown;
      const proposal = await new ModelPlanner({ limits: { contextWindowTokens: 40_000, maxOutputTokens: 4096 },
        async complete(request) {
          calls++;
          const c = context(request);
          assert.equal(Object.hasOwn(c, "operationProfiles"), false);
          assert.doesNotMatch(request.runtimeContext!.content, /<dynamic_prompt_context/);
          assert.equal(c.taskProfile.schema, "agentloop.taskProfile/v2");
          assert.equal(c.taskProfile.phase, "planning");
          const operations = operationProfilesForTaskUnderstanding(task.canonicalState.intent.understanding);
          assert.deepEqual(c.taskProfile.operations, operations);
          assert.deepEqual(c.taskProfile.operations.map((op: { id: string }) => op.id), ids);
          for (const operation of operations) for (const rule of operation.planningRules) {
            assert.equal(request.runtimeContext!.content.split(JSON.stringify(rule)).length - 1, 1);
          }
          assert.doesNotMatch(request.systemPrompt, /<dynamic_prompt_profile/);
          assert.match(request.systemPrompt, /Runtime owns authorization, evidence, assessment, Plan progression, and terminal completion/);
          if (withPractice) {
            const { guidance: _, schema: __, ...metadata } = practice;
            assert.deepEqual(c.taskProfile.practices, [metadata]);
            assert.equal(JSON.stringify(c).includes(practice.guidance), false);
            assert.match(request.systemPrompt, /Retain the requested analysis scope exactly/);
            assert.match(request.systemPrompt, /Never substitute a provider field/);
          } else assert.equal(c.taskProfile.practices, undefined);
          return response(task);
        },
      }).plan(task, undefined, async event => { if (event.type === "planning.profile.created") eventProfile = event.data; });
      assert.equal(calls, 1);
      assert.equal(JSON.stringify(task), before);
      assert.deepEqual((eventProfile as { practices?: unknown }).practices, withPractice ? [practice] : undefined);
      const admitted = admitPlan({ ...task, proposal, availableToolNames: new Set(task.availableToolNames) });
      assert.deepEqual(admitted.steps[0]!.executionBinding.targetIds, ["answer"]);
    });
  }
}

test("planning contract retry and restored input preserve authority, exact history and the same profile", async () => {
  const original = fixture(["data_analysis", "source_acquisition"], true);
  const amendment = "Only cover the accepted scope; do not publish.";
  const canonicalState = amendCanonicalIntent(original.canonicalState, { messageId: "steer", seq: 1, text: amendment,
    explanation: "The user narrows the scope.", understanding: original.canonicalState.intent.understanding }, 2);
  const task: TaskSpec = { ...original, canonicalState,
    conversationHistory: [{ role: "user", content: "Historical request with exact wording." },
      { role: "assistant", content: "Unverified historical hypothesis." }],
    userAuthority: buildUserAuthorityContext({ userInput: canonicalState.intent.userInput, intent: canonicalState.intent,
      humanLoopAnswers: [{ responseId: "response", requestId: "question", requestRevision: 1, createdAt: 2, eventSeq: 1,
        question: { kind: "input", title: "Scope", prompt: "Which scope?", responseType: "form",
          fields: [{ id: "scope", label: "Scope", valueType: "text", required: true }] },
        value: { scope: "Only the accepted scope." } }] }),
  };
  const before = JSON.stringify(task);
  let referenceProfile: unknown;
  for (const input of [task, JSON.parse(before) as TaskSpec]) {
    let calls = 0;
    const proposal = await new ModelPlanner({ limits: { contextWindowTokens: 40_000, maxOutputTokens: 4096 },
      async complete(request) {
        calls++;
        const c = context(request);
        const { instruction, currentUserInput, ...authority } = task.userAuthority!;
        assert.deepEqual(c.userAuthority, authority);
        assert.match(request.systemPrompt, /The original user request, accepted amendments/);
        assert.equal(c.canonicalRunState.intent.id, task.canonicalState.intent.id);
        assert.equal(c.canonicalRunState.intent.revision, task.canonicalState.intent.revision);
        assert.deepEqual(c.canonicalRunState.intent.turnResolution, task.canonicalState.intent.turnResolution);
        assert.deepEqual(request.messages.slice(0, 2), task.conversationHistory);
        assert.equal(request.messages[2]!.content, canonicalState.intent.userInput);
        assert.doesNotMatch(request.runtimeContext!.content, /<dynamic_prompt_context/);
        assert.equal(Object.hasOwn(c, "operationProfiles"), false);
        if (referenceProfile === undefined) referenceProfile = c.taskProfile;
        else assert.deepEqual(c.taskProfile, referenceProfile);
        if (calls === 1) return { content: "I will explain the supplied material.", finishReason: "stop", toolCalls: [] };
        assert.match(request.runtimeContext!.content, /<runtime_directive>/);
        assert.match(request.runtimeContext!.content, /submit_outcome_plan/);
        assert.deepEqual(request.tools.map(tool => tool.name), ["submit_outcome_plan", "request_planning_input"]);
        return response(input);
      },
    }, { maxPlanningTurns: 2 }).plan(input);
    assert.equal(calls, 2);
    admitPlan({ ...input, proposal, availableToolNames: new Set(input.availableToolNames) });
  }
  assert.equal(JSON.stringify(task), before);
});

test("shared profile projection preserves dynamic context in every existing lifecycle phase", () => {
  for (const phase of ["planning", "execution", "assessment", "compaction"] as const) {
    const profile = buildTaskProfile({ phase, intent: "execute", practices: [practice],
      operations: [{ id: "custom", planningRules: ["Keep all planning rules."], executionRules: ["Keep all execution rules."] }] });
    const before = JSON.stringify(profile);
    const projected = projectTaskProfileForPrompt(profile);
    const formatted = formatDynamicPromptContext(profile);
    assert.deepEqual(JSON.parse(formatted.split("\n")[1]!), projected);
    assert.deepEqual(projected.operations, profile.operations);
    assert.equal(Object.hasOwn(projected.practices![0]!, "guidance"), false);
    assert.equal(JSON.stringify(profile), before);
  }
});
