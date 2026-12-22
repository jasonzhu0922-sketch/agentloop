import assert from "node:assert/strict";
import test from "node:test";
import { bindConversationChoice } from "../src/runtime/resolver-binding.ts";
import { priorGoalView } from "../src/runtime/resolver-history.ts";
import { createRuntimeClock } from "../src/runtime/runtime-clock.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { amendCanonicalIntent, createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { requireNewRevisionBasis } from "../src/runtime/plan-revision-progress.ts";
import { createRuntimeObservation } from "../src/runtime/observation-identity.ts";
import { runAgentLoop } from "../src/runtime/agent-loop.ts";
import { rejectedNoProgressBases } from "../src/runtime/recovery-transcript.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";
import { AppError } from "../src/shared/errors.ts";
import type { RuntimeEvent } from "../src/runtime/contracts.ts";
import type { PlanStep } from "../src/planning/contracts.ts";
import { TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

test("conversation binds only the selected prior goal's constraints and the exact accepted HIL answer", () => {
  const input = "改成一句话。";
  const base: Parameters<typeof bindConversationChoice>[1] = { sources: [], visibleDirectories: [], submissionRunIds: {}, runtimeClock: createRuntimeClock(0, "UTC") };
  const bind = (userConstraints: unknown, context = base, relation = "new_goal", targetGoalCandidateId?: string) =>
    bindConversationChoice({ inputs: [], relation, targetGoalCandidateId, mode: "reply", effectiveGoal: input,
      taskIntent: { fileRequests: [] }, userConstraints }, context, input, false);
  const unrelated = ["必须带表格"];
  const original = bind([{ op: "add", id: "u1" }]);
  assert.ok(original.valid);
  assert.deepEqual(original.resolution.userConstraints, ["改成一句话"]);
  const context = { ...base, conversationWorkingSet: {
    goalCandidateRunIds: ["wanted", "unrelated"], planCursors: [], failedBoundaries: [], resultCards: [], reusableArtifacts: [],
    resolvedIntents: [
      { runId: "wanted", resolution: { ...original.resolution, userConstraints: ["详细说明", "保持来源"] } },
      { runId: "unrelated", resolution: { ...original.resolution, userConstraints: unrelated } },
    ],
  }, humanLoopAnswers: [{ question: { responseType: "form", fields: [{ id: "scope", valueType: "text" }] },
    value: { scope: "保留正式回执" } }] } as unknown as Parameters<typeof bindConversationChoice>[1];
  const offered = priorGoalView(context.conversationWorkingSet, [], {}, []).find(item => item.candidateId === "goal_candidate_1")!;
  const remove = offered.priorIntent!.inheritedConstraintClauses[0].id;
  const ops = [{ op: "remove", id: remove }, { op: "add", id: "u1" }, { op: "add", id: "u2" }];
  const result = bind(ops, context, "correct_prior", "goal_candidate_1");
  assert.ok(result.valid, !result.valid ? result.feedback : "");
  assert.deepEqual(result.resolution.userConstraints, ["保持来源", "改成一句话", "保留正式回执"]);
  const rejected = bind([{ op: "remove", id: "p-goal_candidate_2-1" }], context, "correct_prior", "goal_candidate_1");
  assert.ok(!rejected.valid);
  assert.equal(rejected.fieldDiagnostics?.[0].pointer, "/userConstraints/0");
  assert.equal(bind(["改成一句话"], context).valid, false);
  const fresh = bind(undefined, context);
  assert.ok(fresh.valid);
  assert.deepEqual(fresh.resolution.userConstraints, []);
});

test("natural and explicit candidates share Runtime rejection history across a new execution entrance", async () => {
  const events: RuntimeEvent[] = [];
  const grant = createCapabilityGrant({ actorUserId: "owner", runId: "same-run", depth: 0, allowedToolNames: [], allowedSkillIds: [] });
  const calls = { implicit: 0, explicit: 0 };
  let basis = "one-source-version";
  const execute = (explicit: boolean) => runAgentLoop({
    runId: grant.runId, input: "Use the confirmed source", systemPrompt: "Run the work.", grant, tools: new ToolRegistry([]),
    maxSteps: 5, stepCandidateControl: explicit, deferFailureReport: true,
    initialNoProgressBases: rejectedNoProgressBases(JSON.parse(JSON.stringify(events))),
    emit: event => { events.push(event); },
    model: { limits: TEST_MODEL_LIMITS, complete: async () => {
      const n = ++calls[explicit ? "explicit" : "implicit"];
      const output = "Candidate wording " + n;
      return explicit ? { content: "", finishReason: "tool_calls", toolCalls: [{ id: "candidate-" + n, name: "submit_step_candidate",
        arguments: { output } }] } : { content: output, finishReason: "stop", toolCalls: [] };
    } },
    evaluateCandidate: async () => ({ approved: false, feedback: "Missing source receipt", completionGapBasis: basis }),
  });
  const stalled = (error: unknown) => error instanceof AppError && error.details?.decisionBasisUnchanged === true;
  await assert.rejects(execute(false), stalled);
  assert.equal(calls.implicit, 2);
  await assert.rejects(execute(true), stalled);
  assert.equal(calls.explicit, 1);
  basis = "a-different-version";
  await assert.rejects(execute(true), stalled);
  assert.equal(calls.explicit, 3);
});

test("one revision basis across applied Work Transition and Recovery events", () => {
  const state = createCanonicalRunState({ runId: "revision", userInput: "Finish the answer", understanding: understandTask({ objective: "Finish the answer" }) });
  const step = (id: string, dependencies: string[] = []) => ({
    id, objective: "Finish the answer", dependencies, skillIds: [], requiredCapabilities: [], successCriteria: [],
    executionBinding: { schema: "agentloop.stepExecutionBinding/v1", resolvedToolNames: ["fixture"], targetIds: ["answer"] },
  }) as unknown as PlanStep;
  const replacements = [step("a"), step("b", ["a"])];
  const revisionBasis = requireNewRevisionBasis({ state, replacements, events: [] });
  for (const type of ["work.transition.applied", "recovery.plan_revision_applied"]) {
    const prior = { type, data: { revisionBasis } };
    const same = [{ ...step("c"), objective: "Rewrite the same aim" }, step("d", ["c"])];
    const unchanged = amendCanonicalIntent(state, { messageId: "method", seq: 1, text: "Use an approved method",
      explanation: "Method only", understanding: state.intent.understanding, requiredToolSourceIds: ["fixture"] });
    assert.throws(() => requireNewRevisionBasis({ state: unchanged, replacements: same, events: [prior] }), /Identical work graph/);
    const unrelatedAnswer = { type: "human_loop.answered", data: { requestId: "other-question", value: { note: "Later" } } };
    assert.throws(() => requireNewRevisionBasis({ state, replacements: same, events: [prior, unrelatedAnswer] }), /Identical work graph/);
    const failure = { type: "tool.result_committed", data: { resultRef: "failed", invocationStatus: "completed",
      operationStatus: "failed", isError: true } };
    assert.throws(() => requireNewRevisionBasis({ state, replacements: same, events: [prior, failure] }), /Identical work graph/);
    const observation = createRuntimeObservation({ capability: "fixture.read", recipeVersion: "1", implementationVersion: "1",
      arguments: {}, dependencies: [], sourceScope: { id: "fixture" } }, { count: 42 }, [{ role: "value", pointer: "/count" }]);
    const success = { type: "tool.result_committed", data: { resultRef: "new", toolName: "fixture", invocationStatus: "completed",
      operationStatus: "succeeded", runtimeObservation: observation } };
    assert.throws(() => requireNewRevisionBasis({ state, replacements: same,
      events: [prior, { ...success, data: { ...success.data, toolName: "unrelated" } }] }), /Identical work graph/);
    assert.notEqual(requireNewRevisionBasis({ state, replacements: same, events: [prior, success] }), revisionBasis);
    const observedBasis = requireNewRevisionBasis({ state, replacements: same, events: [success] });
    const withObservation = { type, data: { revisionBasis: observedBasis } };
    assert.throws(() => requireNewRevisionBasis({ state, replacements: same, events: [withObservation, success,
      { ...success, data: { ...success.data, resultRef: "another-id" } }] }), /Identical work graph/);
    for (const change of [{ dependencies: [{ path: "input.csv", bytes: 2, sha256: "a".repeat(64) }] },
      { sourceScope: { id: "fixture", authorizedScope: "extended" } }]) {
      const runtimeObservation = createRuntimeObservation({ ...observation.request!, ...change }, { count: 42 }, [{ role: "value", pointer: "/count" }]);
      const fresh = { ...success, data: { ...success.data, runtimeObservation } };
      assert.notEqual(requireNewRevisionBasis({ state, replacements: same, events: [withObservation, success, fresh] }), observedBasis);
    }
    const changedGoal = amendCanonicalIntent(state, { messageId: "different-goal", seq: 1, text: "Report the reconciled amount",
      explanation: "Changed outcome", understanding: understandTask({ objective: "Report the reconciled amount" }) });
    assert.notEqual(requireNewRevisionBasis({ state: changedGoal, replacements: same, events: [prior] }), revisionBasis);
    const v2 = same.map(item => ({ ...item, requiredCapabilities: ["fixture.read"],
      executionBinding: { ...item.executionBinding, schema: "agentloop.stepExecutionBinding/v2", resolvedToolNames: [] } })) as unknown as PlanStep[];
    const v2Basis = requireNewRevisionBasis({ state, replacements: v2, events: [] });
    assert.notEqual(requireNewRevisionBasis({ state, replacements: v2, events: [{...prior, data: {revisionBasis: v2Basis}}, success] }), v2Basis);
    assert.notEqual(requireNewRevisionBasis({ state, replacements: [step("c"), step("d")], events: [prior] }), revisionBasis);
  }
});
