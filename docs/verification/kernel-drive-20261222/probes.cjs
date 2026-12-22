// Diagnostic observations for the Dec 22 audit. These outputs describe the
// inspected version. Do not turn its failure modes into expected behavior.
const { createRequire } = require("node:module");
const fromRoot = createRequire(require("node:path").resolve(__dirname, "../../../package.json"));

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
  const { HOST_WORK_POLICY } = fromRoot("./packages/agentloop/src/runtime/work-policy.ts");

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
        decisions: { ...testDecisions, workPolicy: HOST_WORK_POLICY },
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
    console.log(
      "RunService",
      run.status,
      prior.state?.state,
      prior.action?.metadata.reason,
      "reconciled",
      count,
      after.status,
      after.errorCode,
      (await two.events("owner", run.id)).filter((e) => e.type === "run.failed").map((e) => e.data.code),
    );
  } finally {
    await database.close();
    temp.remove();
  }
}

async function reconcile() {
  const { AppDatabase } = fromRoot("./packages/agentloop/src/storage/database.ts");
  const { RuntimeActionRepository } = fromRoot(
    "./packages/agentloop/src/runtime/runtime-action-repository.ts",
  );

  for (const reason of [
    "model_stream_interrupted",
    "tool_result_handoff_failed",
    "human_loop_requested",
    "legacy_state_incomplete",
    "assessment_failed_boundary",
  ]) {
    const db = new AppDatabase(":memory:");
    try {
      const actions = new RuntimeActionRepository(db);
      const runId = "sample";
      await db
        .prepare(
          "INSERT INTO runs(id,owner_user_id,depth,allow_dangerous_tools,status,input,created_at) VALUES(?,?,0,0,'running',?,?)",
        )
        .run(runId, "user", "sample", Date.now());
      await db
        .prepare(
          "INSERT INTO plans(id,run_id,version,goal,selected_skill_ids_json,status,created_at,updated_at) VALUES(?,?,1,?,'[]','running',?,?)",
        )
        .run("plan", runId, "sample", Date.now(), Date.now());
      const req = { runId, reason, planId: "plan", stepId: "step" };
      const act =
        reason === "assessment_failed_boundary"
          ? await actions.requireAutomaticRepair(req)
          : await actions.requireRecoveryReview(req);
      const state = async () =>
        (await db.prepare("SELECT state FROM run_recovery_states WHERE run_id=?").get(runId))?.state;
      const before = await state();
      const interruptions = await actions.reconcileRunningRuns([runId]);
      console.log(
        reason,
        before,
        interruptions[0]?.reason,
        (await actions.list(runId))[0].state,
        await state(),
      );
    } finally {
      await db.close();
    }
  }
}

async function selection() {
  const root = "./packages/agentloop/src/";
  const { PlanningRuntime } = fromRoot(root + "planning/goal-execution.ts");
  const { firstMethodCatalog } = fromRoot(root + "runtime/work-policy.ts");
  const { fileRequestDiagnostics, groundDeliveryFormats } = fromRoot(
    root + "runtime/conversation-task-intent.ts",
  );
  const { understandTask } = fromRoot(root + "runtime/task-intent.ts");
  const planner = new PlanningRuntime({ descriptor: { id: "local", kind: "model", version: "1" } }, {});

  const skill = {
    id: "s1",
    name: "test",
    description: "test",
    agentLoop: { roles: ["primary_builder"], requiredToolCapabilities: [], executionProfiles: [] },
  };
  for (const roles of [[], [{ skillId: "s1", role: "primary_builder" }]]) {
    const proposedMethods = firstMethodCatalog([], [skill]);
    const task = {
      availableSkills: [skill],
      availableToolNames: [],
      availableTools: [],
      selectedSkillRoles: roles,
      sources: [],
      runId: "local",
      canonicalState: {
        targets: {},
        gaps: [],
        intent: { userInput: "test", understanding: {}, requiredToolSourceIds: [] },
      },
    };
    console.log({
      roles,
      proposedMethods,
      pick: await planner
        .chooseMethods({ ...task, proposedMethods }, undefined, (e) => {
          if (e.type === "planning.draft.rejected") throw new Error(e.type);
        })
        .catch((e) => e.message),
    });
  }
  const text = ["请阅读这份 PDF 并在对话中概括它。"];
  const target = {
    surface: "workspace_artifact",
    action: "create",
    kind: "document",
    format: "pdf",
    targetId: "file",
    purpose: "导出分析文件",
    expectedArtifactCount: 1,
  };
  const intent = { operation: "create_artifact", deliverables: [target] };
  const grounded = groundDeliveryFormats(intent, text);
  console.log(grounded.deliverables[0].format, fileRequestDiagnostics(grounded, intent, text));
  const chat = {
    surface: "conversation",
    action: "none",
    kind: "none",
    purpose: "概述",
    targetId: "answer",
    expectedArtifactCount: 1,
  };
  for (const files of [
    [target, { ...target, targetId: "sheet", kind: "spreadsheet", format: "xlsx" }],
    [{ ...target, targetId: "sheet", kind: "spreadsheet", format: "xlsx" }, target],
  ]) {
    const x = understandTask({
      objective: "请给我同一套材料",
      resolvedTaskIntent: { operation: "composite", deliverables: [chat, ...files] },
      evidenceDemand: "none",
    });
    console.log(x.format, x.deliverable, x.intent.wantsConversationAnswer, x.deliverables.length);
  }
}

function outputs() {
  const { finalPlanOutput } = fromRoot("./packages/agentloop/src/runtime/run-service.ts");
  const { boundResultsAvailable, boundResultsComplete } = fromRoot(
    "./packages/agentloop/src/runtime/bound-result-preparation.ts",
  );
  const { acceptedCanonicalDelivery } = fromRoot("./packages/agentloop/src/runtime/canonical-run-state.ts");
  const plan = {
    steps: [{ id: "publish", kind: "leaf", dependencies: [], status: "completed", output: "已完成" }],
  };
  for (const texts of [
    ["未完成", "完成"],
    ["相同", "相同"],
  ]) {
    const targets = Object.fromEntries(
      texts.map((output, i) => [
        i,
        {
          targetId: String(i),
          surface: "conversation",
          status: "accepted",
          claims: [{ assessmentId: "ok", output }],
        },
      ]),
    );
    console.log(
      "accepted",
      Object.values(targets).map((t) => acceptedCanonicalDelivery(t)?.output),
      "rendered",
      finalPlanOutput(plan, { targets }),
    );
  }
  const x = {
    entries: [
      {
        integrity: "verified",
        version: "v1",
        characters: 3000,
        windows: [{ offset: 0, end: 1, content: "a" }],
        complete: false,
      },
    ],
  };
  console.log("partial", boundResultsAvailable(x), boundResultsComplete(x));
  const { roundEvidenceFingerprints } = fromRoot("./packages/agentloop/src/runtime/round-evidence.ts");
  const receipt = (id) =>
    roundEvidenceFingerprints({
      steps: [
        {
          kind: "leaf",
          evidence: {
            toolCalls: [
              { toolName: "lookup", result: JSON.stringify({ value: 1, resultRef: { resultId: id } }) },
            ],
          },
        },
      ],
    })[0];
  console.log("same data, changed embedded resultId, same fingerprint?", receipt("x") === receipt("y"));
}

async function main() {
  await restart();
  await reconcile();
  await selection();
  outputs();
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
