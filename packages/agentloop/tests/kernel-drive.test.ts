import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { AppDatabase } from "../src/storage/database.ts";
import { RuntimeActionRepository } from "../src/runtime/runtime-action-repository.ts";
import { runtimePersistence } from "../src/storage/runtime-records.ts";
import { PlanRepository } from "../src/planning/plan-repository.ts";
import { finalPlanOutput } from "../src/runtime/run-service.ts";
const fromRoot = createRequire(new URL("../../../package.json", import.meta.url));
async function restart() {
  const testRoot = "./packages/agentloop/tests/";
  const { withPlanFixture } = fromRoot(testRoot + "fixtures/compiled-plan.ts");
  const { testDecisions } = fromRoot(testRoot + "fixtures/in-memory-decisions.ts");
  const { singleStepTestPlanner, approvingTestAssessor, TEST_MODEL_LIMITS } = fromRoot(
    testRoot + "runtime-test-helpers.ts",
  );
  const { AppDatabase } = fromRoot("./packages/agentloop/src/storage/database.ts");
  const { SkillService } = fromRoot("./packages/agentloop/src/skills/skill-service.ts");
  const { AppError } = fromRoot("./packages/agentloop/src/shared/errors.ts");

  const fs = fromRoot("node:fs"),
    path = fromRoot("node:path");
  const temp = fs.mkdtempDisposableSync(path.join(fromRoot("node:os").tmpdir(), "agentloop-drive-"));
  const workspaceRoot = temp.path;
  const open = () => new AppDatabase(path.join(workspaceRoot, "audit.db"));
  let database = open();
  try {
    const model = {
      limits: TEST_MODEL_LIMITS,
      complete: async () => ({ content: "unused", finishReason: "stop", toolCalls: [] }),
      streamComplete: async (_, sink) => {
        await sink({ type: "text_delta", text: "partial" });
        throw new AppError("MODEL_ERROR", "Synthetic stream interruption", 502, {
          streamFailureStage: "read",
          streamReceipt: {
            transport: "sse",
            httpStatus: 200,
            rawBytes: 128,
            rawSha256: "a".repeat(64),
            readChunkCount: 2,
            sseEventCount: 1,
            jsonEventCount: 1,
            nonJsonEventCount: 0,
            doneEventCount: 0,
            unrecognizedJsonEventCount: 0,
            unterminatedFinalEventBytes: 0,
            finishReasonObserved: false,
            sinkEmissionObserved: true,
            observedDeltaFields: ["content"],
            anomalyReasons: ["stream_consumption_failed"],
          },
        });
      },
    };
    const start = () =>
      withPlanFixture({
        decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
        database,
        workspaceRoot,
        skills: new SkillService(database),
        modelFactory: () => model,
        compiledPlan: singleStepTestPlanner,
        assessorFactory: () => approvingTestAssessor(),
      });
    const one = start();
    const run = await one.execute("owner", "Produce the requested result.");
    const prior = await one.recoveryForRun("owner", run.id);
    await database.close();
    database = open();
    const two = start();
    const count = await two.reconcileInterruptedRuns([run.id]);
    const after = await two.get("owner", run.id);
    assert.equal(prior.state?.state, "waiting_recovery");
    assert.equal(prior.action?.metadata.reason, "model_stream_interrupted");
    assert.equal(count, 0);
    assert.equal(after.status, "running");
    assert.equal((await two.recoveryForRun("owner", run.id)).action?.id, prior.action?.id);
    assert.equal((await two.recoveryForRun("owner", run.id)).action?.metadata.reason, prior.action?.metadata.reason);
    assert.equal((await two.events("owner", run.id)).some(e => e.type === "run.failed"), false);

  } finally {
    await database.close();
    temp.remove();
  }
}

test("a partial model stream retains the same durable recovery boundary across SQLite reopen", restart);
for (const reason of ["model_stream_interrupted", "tool_result_handoff_failed", "custom_missing_fact"]) {
  test(`a persisted recovery wait is independent of reason vocabulary (${reason})`, async () => {
    const db = new AppDatabase(":memory:");
    try {
      await runtimePersistence(db).records.insert("runs", { id: "r", owner_user_id: "u", depth: 0, allow_dangerous_tools: 0,
        status: "running", input: "test", created_at: Date.now() - 120_000 });
      await db.prepare("INSERT INTO plans(id,run_id,version,goal,selected_skill_ids_json,status,created_at,updated_at) VALUES('p','r',1,'test','[]','running',?,?)").run(Date.now(), Date.now());
      const actions = new RuntimeActionRepository(db);
      const first = await actions.requireRecoveryReview({ runId: "r", planId: "p", stepId: "s", reason });
      assert.deepEqual(await actions.reconcileRunningRuns(["r"]), []);
      assert.equal((await actions.list("r"))[0]!.state, "recovery_required");
      const again = await actions.requireRecoveryReview({ runId: "r", planId: "p", stepId: "s", reason });
      assert.equal(again.id, first.id);
      for (const change of [{ stepId: "other" }, { planId: "other" }, { reason: "other" }, { metadata: { canonicalGapId: "other" } }]) {
        await assert.rejects(actions.requireRecoveryReview({ runId: "r", planId: "p", stepId: "s", reason, ...change }), { code: "CONFLICT" });
      }
      assert.equal((await actions.list("r")).length, 1);
    } finally { await db.close(); }
  });
}
test("automatic repair publishes a durable reentry boundary before asking a model", async () => {
  const db = new AppDatabase(":memory:");
  try {
    await runtimePersistence(db).records.insert("runs", { id: "r", owner_user_id: "u", depth: 0, allow_dangerous_tools: 0,
      status: "running", input: "test", created_at: Date.now() });
    await db.prepare("INSERT INTO plans(id,run_id,version,goal,selected_skill_ids_json,status,created_at,updated_at) VALUES('p','r',1,'test','[]','running',?,?)").run(Date.now(), Date.now());
    const action = await new RuntimeActionRepository(db).requireAutomaticRepair({ runId: "r", planId: "p", stepId: "s" });
    const state = (await runtimePersistence(db).records.find("run_recovery_states", { run_id: "r" }))[0];
    assert.equal(state?.action_id, action.id);
    assert.equal(state?.state, "waiting_recovery");
  } finally { await db.close(); }
});
for (const texts of [["相同", "相同"], ["未完成", "完成"]]) test(`independent accepted bodies retain identity (${texts.join("/")})`, () => {
  const targets = Object.fromEntries(texts.map((output, i) => [i, { targetId: String(i), surface: "conversation",
    status: "accepted", claims: [{ assessmentId: "a"+i, stepId: "s"+i, output }] }]));
  const auxiliary = { steps: [{ id: "helper", kind: "leaf", dependencies: [], status: "completed", output: "辅助文本" }] };
  assert.equal(finalPlanOutput(auxiliary as any, { targets } as any), texts.join("\n\n"));
});

test("Step publication rolls back Plan and Canonical state together while preserving committed tool effects", async () => {
  const { withPlanFixture } = fromRoot("./packages/agentloop/tests/fixtures/compiled-plan.ts");
  const { testDecisions } = fromRoot("./packages/agentloop/tests/fixtures/in-memory-decisions.ts");
  const { singleStepTestPlanner, approvingTestAssessor, TEST_MODEL_LIMITS } = fromRoot("./packages/agentloop/tests/runtime-test-helpers.ts");
  const { SkillService } = fromRoot("./packages/agentloop/src/skills/skill-service.ts");
  const db = new AppDatabase(":memory:");
  let effects = 0, calls = 0, beforePublication: any;
  try {
    const runs = withPlanFixture({ database: db, decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      skills: new SkillService(db), compiledPlan: singleStepTestPlanner, assessorFactory: approvingTestAssessor,
      tools: [{ name: "record_effect", description: "Commit a fixture effect", inputSchema: { type: "object" },
        executionMode: "exclusive", replaySafe: false, parse: value => value,
        execute: async () => { effects++; return { receipt: "effect-committed" }; } }],
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async () => ++calls === 1
        ? { content: "", finishReason: "tool_calls", toolCalls: [{ id: "effect", name: "record_effect", arguments: {} }] }
        : { content: "completed", finishReason: "stop", toolCalls: [] } }),
    });
    const repo = (runs as any).canonicalStates;
    const commit = repo.commit.bind(repo);
    repo.commit = async input => { if (input.reason === "step_result_published") { beforePublication = await repo.get(input.state.runId); throw Error("injected canonical commit failure"); } return commit(input); };
    await assert.rejects(runs.execute("owner", "Record one effect and report it."));
    const run = (await runtimePersistence(db).records.find("runs", {}))[0]!;
    const plan = await new PlanRepository(db).getByRun(run.id);
    assert.equal(effects, 1);
    assert.ok(plan.steps.every(step => step.status !== "completed" && !step.evidence?.publishedResult));
    assert.ok((await new RuntimeActionRepository(db).list(run.id)).some(action => action.kind === "tool_call" && action.state === "succeeded"));
    assert.ok(beforePublication);
    assert.deepEqual((await repo.get(run.id)).steps, beforePublication.steps, "assessment is retained; no publication evidence was committed");
  } finally { await db.close(); }
});

test("round progress ignores Runtime receipt addresses but preserves domain identity and source changes", () => {
  const { roundEvidenceFingerprints, roundProgressKey } = fromRoot("./packages/agentloop/src/runtime/round-evidence.ts");
  const plan = (id, source = "source-a", payload = "a".repeat(64)) => ({ steps: [{ kind: "leaf", evidence: { toolCalls: [{
    toolCallId: id, toolName: "observe", isError: false, result: JSON.stringify({ resultRef: { resultId: id } }),
    toolReceipt: { result: { ref: { resultId: id }, sha256: payload } }, runtimeObservation: { signature: source },
  }] } }] });
  assert.deepEqual(roundEvidenceFingerprints(plan("one")), roundEvidenceFingerprints(plan("two")));
  assert.notDeepEqual(roundEvidenceFingerprints(plan("one")), roundEvidenceFingerprints(plan("two", "source-b")));
  assert.notDeepEqual(roundEvidenceFingerprints(plan("one")), roundEvidenceFingerprints(plan("two", "source-a", "b".repeat(64))));
  assert.equal(roundProgressKey({ openTargetIds: ["b", "a", "a"] }, ["2", "1"]),
    roundProgressKey({ openTargetIds: ["a", "b"] }, ["1", "2"]));
  const domain = (id) => ({ steps: [{ kind: "leaf", evidence: { toolCalls: [{ toolName: "observe", result: JSON.stringify({ resultId: id }) }] } }] });
  assert.notDeepEqual(roundEvidenceFingerprints(domain("one")), roundEvidenceFingerprints(domain("two")));
});

test("Execution asks for a value after technical continuation and inherits the accepted answer once", async () => {
  const { withPlanFixture } = fromRoot("./packages/agentloop/tests/fixtures/compiled-plan.ts");
  const { testDecisions } = fromRoot("./packages/agentloop/tests/fixtures/in-memory-decisions.ts");
  const { singleStepTestPlanner, approvingTestAssessor, TEST_MODEL_LIMITS } = fromRoot("./packages/agentloop/tests/runtime-test-helpers.ts");
  const { SkillService } = fromRoot("./packages/agentloop/src/skills/skill-service.ts");
  const { AppError } = fromRoot("./packages/agentloop/src/shared/errors.ts");
  const db = new AppDatabase(":memory:");
  let interrupted = false, decisions = 0;
  const ask = { content: "", finishReason: "tool_calls", toolCalls: [{ id: "date-question", name: "request_human_loop", arguments: { kind: "input", title: "Date", prompt: "What date should be used?", rationale: "The current work needs a date.", evidenceRefs: [], resume: { mode: "continue_step" }, responseSchema: { type: "form", fields: [{ id: "answer", label: "Date", valueType: "text", required: true }] } } }] };
  try {
    const runs = withPlanFixture({ database: db, decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      skills: new SkillService(db), compiledPlan: singleStepTestPlanner, assessorFactory: approvingTestAssessor,
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async () => ({ content: "done", finishReason: "stop", toolCalls: [] }),
        streamComplete: async (_request, sink) => {
          if (interrupted) {
            if (JSON.stringify(_request).includes("2030-04-12")) return { content: "done", finishReason: "stop", toolCalls: [] };
            return ask;
          }
          interrupted = true;
          await sink({ type: "text_delta", text: "partial" });
          throw new AppError("MODEL_ERROR", "interrupted", 502, { streamFailureStage: "read",
            streamReceipt: { sinkEmissionObserved: true, anomalyReasons: ["stream_consumption_failed"] } });
        } }),

    });
    const run = await runs.execute("owner", "Complete the current work.");
    await runs.advanceRecovery("owner", run.id);
    await runs.resumeRecovery("owner", run.id);
    const request = await runs.currentHumanLoop("owner", run.id);
    assert.equal(request.kind, "input");
    assert.equal(request.responseSchema.type, "form");
    await assert.rejects(runs.respondHumanLoop("owner", run.id, request.id, true, request.revision));
    await runs.respondHumanLoop("owner", run.id, request.id, { answer: "2030-04-12" }, request.revision);
    await runs.whenRunIdle(run.id);
    assert.equal((await runs.get("owner", run.id)).status, "completed");
    const events = await runs.events("owner", run.id);
    assert.equal(events.filter(event => event.type === "human_loop.answered").length, 1);
    assert.equal(events.filter(event => event.type === "run.completed").length, 1);
  } finally { await db.close(); }
});

test("delivery contracts follow owned targets even when another Step depends on their producer", () => {
  const { compilePlanDraft } = fromRoot("./packages/agentloop/src/planning/plan-compiler.ts");
  const { createCanonicalRunState } = fromRoot("./packages/agentloop/src/runtime/canonical-run-state.ts");
  const { understandTask } = fromRoot("./packages/agentloop/src/runtime/task-intent.ts");
  const { registeredTestTools } = fromRoot("./packages/agentloop/tests/registered-runtime-tools.ts");
  const goal = "Create a text file and give an independent explanation.";
  const understanding = understandTask({ objective: goal, resolvedTaskIntent: { schema: "agentloop.conversationTaskIntent/v1",
    operation: "composite", requiresExecution: true, deliverables: [
      { targetId: "file", purpose: "Text file", expectedArtifactCount: 1, action: "create", kind: "document", format: "txt", surface: "workspace_artifact" },
      { targetId: "answer", purpose: "Independent explanation", expectedArtifactCount: 1, action: "none", kind: "none", surface: "conversation" },
    ] } });
  const task = { runId: "owned-targets", canonicalState: createCanonicalRunState({ runId: "owned-targets", userInput: goal, understanding }),
    availableSkills: [], availableToolNames: ["computer_write_file"], availableTools: registeredTestTools(["computer_write_file"]) };
  const draft = { schema: "agentloop.planDraft/v2", leaves: [
    { key: "produce", objective: "Create the text file.", targetIds: ["file"], execution: { kind: "capabilities", capabilityIds: ["workspace_artifact_write"] } },
    { key: "explain", objective: "Explain its use.", dependsOn: ["produce"], targetIds: ["answer"], execution: { kind: "conversation" } },
  ] };
  for (const leaves of [draft.leaves, [...draft.leaves].reverse()]) {
    const proposal = compilePlanDraft({ ...draft, leaves }, task);
    const file = proposal.steps.find(step => step.targetIds?.includes("file"));
    const chat = proposal.steps.find(step => step.targetIds?.includes("answer"));
    assert.ok(file.evidenceContract.requiredKinds.includes("artifact_path"));
    assert.ok(file.evidenceContract.requiredKinds.includes("artifact_non_empty"));
    assert.ok(!chat.evidenceContract?.requiredKinds.some(kind => kind.startsWith("artifact_")));
  }
});

test("output request provenance is independent of an input's encoding and a business paraphrase", () => {
  const { resolveTaskIntent, groundDeliveryFormats, fileRequestDiagnostics } = fromRoot("./packages/agentloop/src/runtime/conversation-task-intent.ts");
  const user = "Read the PDF input and create a result file; its encoding is open.";
  const file = { purpose: "Derived result", kind: "document", format: "pdf" };
  const withoutRequest = { fileRequests: [file] };
  const raw = resolveTaskIntent(withoutRequest, "execute", user).intent;
  assert.deepEqual(fileRequestDiagnostics(raw, withoutRequest, [user]), []);
  const selected = { fileRequests: [{ ...file, requestQuote: "create a result file; its encoding is open" }] };
  const grounded = groundDeliveryFormats(raw, [user], undefined, selected);
  assert.deepEqual(fileRequestDiagnostics(grounded, selected, [user]), []);
  assert.equal(grounded.deliverables[0].format, undefined);
  assert.equal(grounded.deliverables[0].recommendedFormat, "pdf");
  assert.equal(grounded.deliverables[0].purpose, "Derived result");
  assert.deepEqual(fileRequestDiagnostics(grounded, withoutRequest, ["Change only the time"], grounded), []);
  const more = { ...grounded, deliverables: grounded.deliverables.map(item => ({ ...item, expectedArtifactCount: 2 })) };
  assert.deepEqual(fileRequestDiagnostics(more, withoutRequest, ["Change only the time"], grounded), []);
});

test("one consumer binds selected inputs and a unique scoped round handoff, excluding discoverable peers", () => {
  const { bindSingleConsumerInputs } = fromRoot("./packages/agentloop/src/planning/selected-inputs.ts");
  const ref = (resultId: string) => ({ schema: "agentloop.resultRef/v1", resultId });
  const selected = ref("selected"), prior = ref("prior"), unrelated = ref("unrelated");
  const proposal = { goal: "Answer", selectedSkillIds: [], steps: [{ id: "answer", targetIds: ["answer"], dependencies: [], skillIds: [], requiredCapabilities: [] }] };
  const turn = { inputs: [{ kind: "result", result: selected }] };
  const round = { resultRefs: [prior], decision: { openTargetIds: ["answer"] } };
  assert.deepEqual(bindSingleConsumerInputs(proposal, turn, round).steps[0].inputResultRefs, [selected, prior]);
  assert.deepEqual(bindSingleConsumerInputs(proposal, turn, { ...round, resultRefs: [prior, unrelated] }).steps[0].inputResultRefs, [selected]);
  assert.deepEqual(bindSingleConsumerInputs(proposal, turn, { ...round, decision: { openTargetIds: ["other"] } }).steps[0].inputResultRefs, [selected]);
  const multiple = { ...proposal, steps: [...proposal.steps, { ...proposal.steps[0], id: "other" }] };
  assert.deepEqual(bindSingleConsumerInputs(multiple, turn, round), multiple);
});

test("an unassigned helper file does not become an alternative of an unambiguous delivery instance", () => {
  const { automaticRegistration } = fromRoot("./packages/agentloop/src/runtime/automatic-registration.ts");
  const { createToolReceipt } = fromRoot("./packages/agentloop/src/runtime/tool-output-protocol.ts");
  const sha256 = "a".repeat(64), resultRef = { schema: "agentloop.resultRef/v1", resultId: "write-result" };
  const binding = { targetId: "file", deliveryTargetId: "file", path: "final.txt", versionId: "v", bytes: 1, sha256,
    declarationId: "selected", observedByToolCallId: "write", bindingAuthority: "model" };
  const final = { id: "final", path: "final.txt", operationStatus: "succeeded", deliveryTargetId: "file", bytes: 1, sha256,
    source: { toolCallId: "write", toolName: "computer_write_file", seq: 1 } };
  const helper = { id: "helper", path: "helper.txt", operationStatus: "succeeded",
    source: { toolCallId: "helper", toolName: "computer_write_file", seq: 2 } };
  const producer = { toolCallId: "write", toolName: "computer_write_file", resultRef,
    toolReceipt: createToolReceipt({ toolCallId: "write", toolName: "computer_write_file", invocationStatus: "completed",
      operation: { status: "succeeded" }, value: {}, result: { ref: resultRef, sha256, characters: 1 } }) };
  const state = { runId: "r", plan: { id: "p" }, steps: { s: { status: "running" } }, intent: {},
    targets: { file: { surface: "workspace_artifact", status: "open", ownerStepIds: ["s"], expectedCount: 1, artifactBindings: [{ ...binding, stepId: "s" }] } } };
  const input = { context: { canonicalState: state, stepId: "s", step: { id: "s", executionBinding: { targetIds: ["file"] } } },
    grant: { runId: "r", planId: "p", stepId: "s", workspaceRoot: "w", allowedToolNames: new Set(["register_artifacts"]), artifactTargetIds: ["file"] },
    facts: { admittedDeliveryTargets: [{ targetId: "file" }], semantics: { deliveryTargets: [binding], roles: [], rejected: [], issues: [] },
      observations: { workspaceId: "w", runId: "r", issues: [], observations: [final, helper],
        objects: [{ path: "final.txt", presence: "present", currentVersionId: "v", checks: [], versions: [{ id: "v", observationIds: ["final"] }] },
          { path: "helper.txt", presence: "present", currentVersionId: "h", checks: [], versions: [{ id: "h", observationIds: ["helper"] }] }],
        operations: [{ status: "succeeded", source: final.source }] } }, evidence: [producer], fresh: [producer] };
  assert.deepEqual(automaticRegistration(input), [binding]);
  assert.equal(automaticRegistration({ ...input, fresh: [{ ...producer, toolCallId: helper.source.toolCallId }] }), undefined);
});
