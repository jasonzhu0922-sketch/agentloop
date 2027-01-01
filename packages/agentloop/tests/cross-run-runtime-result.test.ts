import assert from "node:assert/strict";
import test from "node:test";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { RuntimeResultRepository } from "../src/runtime/runtime-result-repository.ts";
import {
  createRuntimeResult,
  mergeRuntimeResultBindings,
  runtimeResultBindingsForConversationTurn,
} from "../src/runtime/runtime-result.ts";
import { AppError } from "../src/shared/errors.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { RuntimeActionRepository } from "../src/runtime/runtime-action-repository.ts";
import { createResultTool } from "../src/tools/result-tool.ts";

test("merging independently derived Result bindings preserves identity, relations, and invalid duplicates", () => {
  const result = { schema: "agentloop.resultRef/v1" as const, resultId: "rr_2a24dead-6f66-49be-bc38-c29cc65d488c" };
  const first = { schema: "agentloop.resultBinding/v1" as const, result, relation: "refine_prior" as const };
  const otherRelation = { ...first, relation: "continue_prior" as const };
  assert.deepEqual(mergeRuntimeResultBindings([first], [{ ...first }, otherRelation]), [first, otherRelation]);
  assert.deepEqual(mergeRuntimeResultBindings([first, first], [first]), [first, first]);
  assert.deepEqual(mergeRuntimeResultBindings([], [first, first]), [first, first]);
  assert.deepEqual(mergeRuntimeResultBindings([first], [first, first]), [first, first]);
});

test("a continuation binds only its explicitly selected Step Results, including their versions", () => {
  const source = createRuntimeResult({
    kind: "step",
    producer: { runId: "failed-run", planId: "failed-plan", stepId: "source-step" },
    value: "accepted source evidence",
    publication: { status: "published", assessmentRef: "source-assessment", decision: "approved" },
    createdAt: 1,
  });
  const report = createRuntimeResult({
    kind: "step",
    producer: { runId: "failed-run", planId: "failed-plan", stepId: "report-step" },
    value: "accepted report",
    publication: { status: "published", assessmentRef: "report-assessment", decision: "approved" },
    createdAt: 2,
  });
  const bindings = runtimeResultBindingsForConversationTurn({
    resolution: {
      relation: "continue_prior",
      inputs: [source, report].map(item => ({ kind: "result" as const, result: item.ref, payloadSha256: item.payload.sha256 })),
    },
  });

  assert.deepEqual(
    bindings.map((binding) => binding.result.resultId),
    [source.ref.resultId, report.ref.resultId],
  );
  assert.deepEqual(bindings.map(binding => binding.payloadSha256), [source.payload.sha256, report.payload.sha256]);
  assert.deepEqual(bindings.map((binding) => binding.relation), ["continue_prior", "continue_prior"]);
  assert.deepEqual(runtimeResultBindingsForConversationTurn({
    resolution: {
      relation: "continue_prior", inputs: [],
    },
  }), []);
});

test("a later Round can read only its bound, committed earlier Round Result without a conversation", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const result = createRuntimeResult({
      kind: "step", producer: { runId: "round-run", planId: "first-plan", stepId: "research" },
      value: "Evidence from the research Round", publication: { status: "published", assessmentRef: "assessment", decision: "approved" },
    });
    await insertCurrentPlan(database, { runId: "round-run", planId: "second-plan", stepId: "produce", owner: "owner", conversationId: null, resultId: result.ref.resultId, now: 1 });
    await database.prepare(`INSERT INTO plans(id, run_id, version, goal, selected_skill_ids_json, input_bindings_json, status, created_at, updated_at)
      VALUES ('first-plan', 'round-run', 1, 'research', '[]', '[]', 'completed', 1, 1)`).run();
    await database.prepare(`INSERT INTO plan_steps(plan_id, step_id, kind, position, objective, dependencies_json, refinement_state, required_facts_json,
      skill_ids_json, required_capabilities_json, recommended_tool_names_json, execution_binding_json, success_criteria_json, status, evidence_json)
      VALUES ('first-plan', 'research', 'leaf', 0, 'research', '[]', 'not_refinable', '[]', '[]', '[]', '[]', '{}', '[]', 'completed', ?)`)
      .run(JSON.stringify({ publishedResult: result }));
    await database.prepare(`INSERT INTO run_rounds(run_id, round_number, status, plan_id, revision, created_at, updated_at)
      VALUES ('round-run', 1, 'completed', 'first-plan', 1, 1, 1), ('round-run', 2, 'executing', 'second-plan', 1, 1, 1)`).run();
    const round = { schema: "agentloop.roundResult/v1", runId: "round-run", planId: "first-plan",
      steps: [{ stepId: "research", result: result.ref, assessmentId: "assessment" }] };
    const repository = new RuntimeResultRepository(database);
    const read = (actorUserId = "owner") => repository.readAuthorized({ runId: "round-run", planId: "second-plan", stepId: "produce", resultId: result.ref.resultId, actorUserId });
    assert.equal(await read(), undefined, "an uncommitted Round must not authorize the result");
    await database.prepare("INSERT INTO conversations(id, owner_user_id, title, created_at, updated_at) VALUES ('round-conversation', 'owner', 'Round', 1, 1)").run();
    await database.prepare("UPDATE runs SET conversation_id = 'round-conversation' WHERE id = 'round-run'").run();
    assert.equal(await repository.readAuthorized({ runId: "round-run", planId: "second-plan", stepId: "produce",
      resultId: result.ref.resultId, actorUserId: "owner", conversationId: "round-conversation" }), undefined,
      "a conversation must not bypass the Round commit boundary");
    await database.prepare(`INSERT INTO run_round_results(run_id, round_number, plan_id, canonical_revision, result_json, created_at)
      VALUES ('round-run', 1, 'first-plan', 1, ?, 1)`).run(JSON.stringify(round));
    assert.equal((await read())?.payload.content, result.payload.content);
    const tool = createResultTool(repository);
    const grant = createCapabilityGrant({ actorUserId: "owner", runId: "round-run", planId: "second-plan", stepId: "produce",
      depth: 0, allowedToolNames: [tool.name], allowedSkillIds: [] });
    const toolResult = await tool.execute({ grant }, tool.parse({ resultId: result.ref.resultId })) as { content: string };
    assert.equal(toolResult.content, result.payload.content);
    assert.equal(await read("other-owner"), undefined);
    await database.prepare("UPDATE run_round_results SET result_json = ? WHERE run_id = 'round-run'")
      .run(JSON.stringify({ ...round, steps: [{ ...round.steps[0], assessmentId: "other-assessment" }] }));
    assert.equal(await read(), undefined, "the Round Result must reference the assessment that published the result");
    await database.prepare("UPDATE run_round_results SET result_json = ? WHERE run_id = 'round-run'").run(JSON.stringify(round));
    await database.prepare("UPDATE plans SET input_bindings_json = '[]' WHERE id = 'second-plan'").run();
    assert.equal(await read(), undefined, "a committed result still needs an explicit binding");
  } finally { await database.close(); }
});

test("Steer can reuse an explicitly bound published fact from an archived completed contract", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const result = createRuntimeResult({ kind: "step", producer: { runId: "r", planId: "p", stepId: "old" }, value: "confirmed fact",
      publication: { status: "published", assessmentRef: "assessment", decision: "approved" } });
    await insertCurrentPlan(database, { runId: "r", planId: "p", stepId: "new", owner: "owner", conversationId: null, resultId: result.ref.resultId, now: 1 });
    await database.prepare(`INSERT INTO plan_steps(plan_id, step_id, kind, position, objective, dependencies_json, refinement_state, required_facts_json,
      skill_ids_json, required_capabilities_json, recommended_tool_names_json, execution_binding_json, success_criteria_json, status, evidence_json)
      VALUES ('p', 'old', 'leaf', 1, 'old contract', '[]', 'not_refinable', '[]', '[]', '[]', '[]', '{}', '[]', 'completed', ?)`)
      .run(JSON.stringify({ publishedResult: result }));
    const repository = new RuntimeResultRepository(database);
    const read = (actorUserId = "owner") => repository.readAuthorized({ runId: "r", planId: "p", stepId: "new", resultId: result.ref.resultId, actorUserId });
    assert.equal(await read(), undefined);
    await new RuntimeActionRepository(database).execute({ runId: "r", planId: "p", kind: "planning",  deadlineMs: 1000,
      onDispatched: async action => { await database.prepare("INSERT INTO plan_step_retirements(plan_id, step_id, action_id, reason, retired_at) VALUES ('p', 'old', ?, 'steer', 2)").run(action.id); } }, async () => undefined);
    assert.equal((await read())?.payload.content, "confirmed fact");
    assert.equal(await read("other"), undefined);
    await database.prepare("UPDATE plans SET input_bindings_json = '[]' WHERE id = 'p'").run();
    assert.equal(await read(), undefined);
  } finally { await database.close(); }
});

test("read_result reads only an explicitly bound completed Outcome in the same conversation", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const owner = "user-result-reader";
    const conversationId = "conversation-result-reader";
    const otherConversationId = "conversation-result-other";
    const output = "accepted semantic outcome ".repeat(1_000);
    const now = Date.now();
    await database.prepare(`INSERT INTO conversations(id, owner_user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`)
      .run(conversationId, owner, "Result reader", now, now);
    await database.prepare(`INSERT INTO conversations(id, owner_user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`)
      .run(otherConversationId, owner, "Other result reader", now, now);
    const completed = await insertRunOutcome(database, { runId: "completed-result", owner, conversationId, status: "completed", output, now });
    const unbound = await insertRunOutcome(database, { runId: "unbound-result", owner, conversationId, status: "completed", output, now });
    const failed = await insertRunOutcome(database, { runId: "failed-result", owner, conversationId, status: "failed", output, now });
    const other = await insertRunOutcome(database, { runId: "other-conversation-result", owner, conversationId: otherConversationId, status: "completed", output, now });
    await insertCurrentPlan(database, {
      runId: "current-run",
      planId: "current-plan",
      stepId: "consume-prior",
      owner,
      conversationId,
      resultId: completed.ref.resultId,
      now,
    });

    const tool = createResultTool(new RuntimeResultRepository(database));
    const grant = createCapabilityGrant({
      actorUserId: owner,
      runId: "current-run",
      planId: "current-plan",
      stepId: "consume-prior",
      conversationId,
      depth: 0,
      allowedToolNames: [tool.name],
      allowedSkillIds: [],
    });
    const read = await tool.execute({ grant }, tool.parse({
      resultId: completed.ref.resultId,
      characterOffset: 12,
      characterLimit: 55,
    })) as { content: string; returnedCharacters: number; nextCharacterOffset: number | null };
    assert.equal(read.content, output.slice(12, 67));
    assert.equal(read.returnedCharacters, 55);
    assert.equal(read.nextCharacterOffset, 67);

    await database.prepare("UPDATE plans SET input_bindings_json = ? WHERE id = ?").run(JSON.stringify([{
      schema: "agentloop.conversationInputBinding/v1",
      result: completed.ref,
      relation: "continue_prior",
    }]), "current-plan");
    await assert.rejects(
      () => tool.execute({ grant }, tool.parse({ resultId: completed.ref.resultId })),
      (error: unknown) => error instanceof AppError && error.code === "NOT_FOUND",
    );

    const publishedStep = createRuntimeResult({
      kind: "step",
      producer: { runId: "failed-with-step-result", planId: "failed-plan", stepId: "accepted-step" },
      value: "accepted step result from a failed run",
      publication: { status: "published", assessmentRef: "assessment-accepted-step", decision: "approved" },
      createdAt: now,
    });
    await insertPublishedStepResult(database, {
      owner,
      conversationId,
      result: publishedStep,
      now,
    });
    await database.prepare("UPDATE plans SET input_bindings_json = ? WHERE id = ?").run(JSON.stringify([{
      schema: "agentloop.resultBinding/v1",
      result: publishedStep.ref,
      relation: "continue_prior",
    }]), "current-plan");
    // A Plan binding cannot authorize a Step until the Step is assigned the Result.
    await assert.rejects(() => tool.execute({ grant }, tool.parse({ resultId: publishedStep.ref.resultId })),
      (error: unknown) => error instanceof AppError && error.code === "NOT_FOUND");
    await database.prepare("UPDATE plan_steps SET execution_binding_json = json_set(execution_binding_json, '$.inputResultRefs', json(?)) WHERE plan_id = ?")
      .run(JSON.stringify([publishedStep.ref]), "current-plan");
    const resumedStep = await tool.execute({ grant }, tool.parse({ resultId: publishedStep.ref.resultId })) as { content: string };
    assert.equal(resumedStep.content, "accepted step result from a failed run");
    await database.prepare("UPDATE plans SET input_bindings_json = json_set(input_bindings_json, '$[0].payloadSha256', ?) WHERE id = ?")
      .run("0".repeat(64), "current-plan");
    await assert.rejects(() => tool.execute({ grant }, tool.parse({ resultId: publishedStep.ref.resultId })),
      (error: unknown) => error instanceof AppError && error.code === "NOT_FOUND");
    await database.prepare("UPDATE plans SET input_bindings_json = json_set(input_bindings_json, '$[0].payloadSha256', ?) WHERE id = ?")
      .run(publishedStep.payload.sha256, "current-plan");

    const unboundPublishedStep = createRuntimeResult({
      kind: "step",
      producer: { runId: "failed-with-unbound-step-result", planId: "unbound-step-plan", stepId: "unbound-step" },
      value: "must not be readable without an explicit binding",
      publication: { status: "published", assessmentRef: "assessment-unbound-step", decision: "approved" },
      createdAt: now,
    });
    await insertPublishedStepResult(database, {
      owner,
      conversationId,
      result: unboundPublishedStep,
      now,
    });
    await assert.rejects(
      () => tool.execute({ grant }, tool.parse({ resultId: unboundPublishedStep.ref.resultId })),
      (error: unknown) => error instanceof AppError && error.code === "NOT_FOUND",
    );

    for (const resultId of [unbound.ref.resultId, failed.ref.resultId, other.ref.resultId]) {
      await assert.rejects(
        () => tool.execute({ grant }, tool.parse({ resultId })),
        (error: unknown) => error instanceof AppError && error.code === "NOT_FOUND",
      );
    }
  } finally {
    await database.close();
  }
});

test("delivery receipt is projected from the canonical Run Result input chain", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const now = Date.now();
    const runId = "receipt-run";
    const planId = "receipt-plan";
    const stepId = "receipt-step";
    const stepResult = createRuntimeResult({
      kind: "step",
      producer: { runId, planId, stepId },
      value: "accepted artifact",
      publication: { status: "published", assessmentRef: "receipt-assessment", decision: "approved" },
      createdAt: now,
    });
    const runResult = createRuntimeResult({
      kind: "run",
      producer: { runId, planId },
      value: "completed",
      inputs: [stepResult.ref],
      publication: { status: "published" },
      createdAt: now,
    });
    // Current schema retains the legacy projection column for migration
    // compatibility. The canonical accessor must remain independent of it.
    await database.prepare(`
      INSERT INTO runs(id, owner_user_id, parent_run_id, depth, allow_dangerous_tools, status, input, created_at, finished_at)
      VALUES (?, 'receipt-owner', NULL, 0, 0, 'completed', 'produce artifact', ?, ?)
    `).run(runId, now, now);
    await database.prepare(`
      INSERT INTO plans(id, run_id, version, goal, selected_skill_ids_json, input_bindings_json, status, created_at, updated_at)
      VALUES (?, ?, 1, 'produce artifact', '[]', '[]', 'completed', ?, ?)
    `).run(planId, runId, now, now);
    await database.prepare(`
      INSERT INTO plan_steps(
        plan_id, step_id, kind, position, objective, dependencies_json, refinement_state, required_facts_json,
        skill_ids_json, required_capabilities_json, recommended_tool_names_json, execution_binding_json,
        success_criteria_json, status, output, evidence_json, started_at, finished_at
      ) VALUES (?, ?, 'leaf', 0, 'produce artifact', '[]', 'not_refinable', '[]', '[]', '[]', '[]', ?, '[]', 'completed', ?, ?, ?, ?)
    `).run(
      planId,
      stepId,
      JSON.stringify({ schema: "agentloop.stepExecutionBinding/v1", requiredCapabilities: [], resolvedToolNames: [], evidenceProducers: [], sourceKinds: [], sideEffect: "none", evidenceKinds: ["delivery_receipt"] }),
      stepResult.payload.content,
      JSON.stringify({
        candidateOutput: stepResult.payload.content,
        deliveryCandidate: {
          schema: "agentloop.runtimeDeliveryCandidate/v1",
          output: stepResult.payload.content,
          caveats: [],
          evidenceKinds: { satisfied: ["delivery_receipt"], caveated: [], failed: [] },
          sourceToolCallIds: ["acceptance-call"],
          deliveryReceipt: {
            schema: "agentloop.runtimeDeliveryReceipt/v1",
            artifact: { path: "artifact.html", bytes: 42, sha256: "a".repeat(64), kind: "html" },
            verdict: "accepted",
            caveats: [],
            sourceToolCallId: "acceptance-call",
          },
        },
        publishedResult: stepResult,
        toolCalls: [],
        modelSteps: 1,
      }),
      now,
      now,
    );
    await database.prepare(`
      INSERT INTO run_outcomes(run_id, plan_id, status, output, result_ref, result_json, reason_code, committed_at)
      VALUES (?, ?, 'completed', 'completed', ?, ?, 'plan_assessed_and_completed', ?)
    `).run(runId, planId, runResult.ref.resultId, JSON.stringify(runResult), now);

    const receipt = await new RuntimeResultRepository(database).readDeliveryReceiptForRun(runId);
    assert.deepEqual(receipt, {
      schema: "agentloop.runtimeDeliveryReceipt/v1",
      artifact: { path: "artifact.html", bytes: 42, sha256: "a".repeat(64), kind: "html" },
      verdict: "accepted",
      caveats: [],
      sourceToolCallId: "acceptance-call",
    });
  } finally {
    await database.close();
  }
});

async function insertRunOutcome(
  database: AppDatabase,
  input: { runId: string; owner: string; conversationId: string; status: "completed" | "failed"; output: string; now: number },
) {
  const result = createRuntimeResult({
    kind: "run",
    producer: { runId: input.runId },
    value: input.output,
    publication: { status: "published" },
    createdAt: input.now,
  });
  await database.prepare(`
    INSERT INTO runs(id, owner_user_id, conversation_id, parent_run_id, depth, allow_dangerous_tools, model_key, status, input, output, error_code, created_at, finished_at)
    VALUES (?, ?, ?, NULL, 0, 0, NULL, ?, 'prior input', ?, NULL, ?, ?)
  `).run(input.runId, input.owner, input.conversationId, input.status, input.output, input.now, input.now);
  await database.prepare(`
    INSERT INTO run_outcomes(run_id, plan_id, status, output, result_ref, result_json, reason_code, committed_at)
    VALUES (?, NULL, ?, ?, ?, ?, 'test', ?)
  `).run(
    input.runId,
    input.status,
    input.output,
    result.ref.resultId,
    JSON.stringify(result),
    input.now,
  );
  return result;
}

async function insertPublishedStepResult(database: AppDatabase, input: {
  owner: string;
  conversationId: string;
  result: ReturnType<typeof createRuntimeResult>;
  now: number;
}): Promise<void> {
  await database.prepare(`
    INSERT INTO runs(id, owner_user_id, conversation_id, parent_run_id, depth, allow_dangerous_tools, status, input, created_at, finished_at)
    VALUES (?, ?, ?, NULL, 0, 0, 'failed', 'failed after accepted step', ?, ?)
  `).run(input.result.producer.runId, input.owner, input.conversationId, input.now, input.now);
  await database.prepare(`
    INSERT INTO plans(id, run_id, version, goal, selected_skill_ids_json, input_bindings_json, status, created_at, updated_at)
    VALUES (?, ?, 1, 'publish accepted step', '[]', '[]', 'failed', ?, ?)
  `).run(input.result.producer.planId, input.result.producer.runId, input.now, input.now);
  await database.prepare(`
    INSERT INTO plan_steps(
      plan_id, step_id, kind, position, objective, dependencies_json, refinement_state, required_facts_json,
      skill_ids_json, required_capabilities_json, recommended_tool_names_json, execution_binding_json,
      success_criteria_json, status, output, evidence_json, started_at, finished_at
    ) VALUES (?, ?, 'leaf', 0, 'accepted boundary', '[]', 'not_refinable', '[]', '[]', '[]', '[]', ?, '[]', 'completed', ?, ?, ?, ?)
  `).run(
    input.result.producer.planId,
    input.result.producer.stepId,
    JSON.stringify({
      schema: "agentloop.stepExecutionBinding/v1",
      requiredCapabilities: [],
      resolvedToolNames: [],
      evidenceProducers: [],
      sourceKinds: [],
      sideEffect: "none",
      evidenceKinds: [],
    }),
    input.result.payload.content,
    JSON.stringify({ candidateOutput: input.result.payload.content, publishedResult: input.result, toolCalls: [], modelSteps: 1 }),
    input.now,
    input.now,
  );
}

async function insertCurrentPlan(database: AppDatabase, input: {
  runId: string;
  planId: string;
  stepId: string;
  owner: string;
  conversationId: string | null;
  resultId: string;
  now: number;
}): Promise<void> {
  await database.prepare(`
    INSERT INTO runs(id, owner_user_id, conversation_id, parent_run_id, depth, allow_dangerous_tools, status, input, created_at)
    VALUES (?, ?, ?, NULL, 0, 0, 'running', 'continue prior', ?)
  `).run(input.runId, input.owner, input.conversationId, input.now);
  await database.prepare(`
    INSERT INTO plans(id, run_id, version, goal, selected_skill_ids_json, input_bindings_json, status, created_at, updated_at)
    VALUES (?, ?, 1, 'continue prior', '[]', ?, 'running', ?, ?)
  `).run(input.planId, input.runId, JSON.stringify([{
    schema: "agentloop.resultBinding/v1",
    result: { schema: "agentloop.resultRef/v1", resultId: input.resultId },
    relation: "continue_prior",
  }]), input.now, input.now);
  await database.prepare(`
    INSERT INTO plan_steps(
      plan_id, step_id, kind, position, objective, dependencies_json, refinement_state, required_facts_json,
      skill_ids_json, required_capabilities_json, recommended_tool_names_json, execution_binding_json,
      success_criteria_json, status
    ) VALUES (?, ?, 'leaf', 0, 'consume prior', '[]', 'not_refinable', '[]', '[]', '[]', '[]', ?, '[]', 'running')
  `).run(input.planId, input.stepId, JSON.stringify({
    schema: "agentloop.stepExecutionBinding/v1",
    inputResultRefs: [{ schema: "agentloop.resultRef/v1", resultId: input.resultId }],
    requiredCapabilities: [],
    resolvedToolNames: ["read_result"],
    evidenceProducers: [],
    sourceKinds: ["conversation_workset"],
    sideEffect: "none",
    evidenceKinds: [],
  }));
}

test('intent history reader requires actual consumer ownership and canonical published conversation Results', async () => {
  const database = new AppDatabase(':memory:');
  try {
    await database.prepare("INSERT INTO conversations(id, owner_user_id, title, created_at, updated_at) VALUES ('history-reader', 'owner', 'History', 1, 1)").run();
    const r = await insertRunOutcome(database, { runId: 'producer', owner: 'owner', conversationId: 'history-reader', status: 'completed', output: 'exact old value', now: 1 });
    const failed = await insertRunOutcome(database, { runId: 'failed-producer', owner: 'owner', conversationId: 'history-reader', status: 'failed', output: 'unpublished attempt', now: 1 });
    await insertCurrentPlan(database, { runId: 'consumer', planId: 'consumer-plan', stepId: 'consume', owner: 'owner', conversationId: 'history-reader', resultId: r.ref.resultId, now: 2 });
    const repository = new RuntimeResultRepository(database);
    const args = { actorUserId: 'owner', conversationId: 'history-reader', runId: 'consumer', resultId: r.ref.resultId };
    assert.equal((await repository.readConversationPublishedResult(args))?.payload.content, 'exact old value');
    for (const changed of [{ actorUserId: 'foreign' }, { conversationId: 'foreign' }, { runId: 'producer' }, { runId: 'missing' }, { resultId: failed.ref.resultId }, { resultId: 'arbitrary' }])
      assert.equal(await repository.readConversationPublishedResult({ ...args, ...changed }), undefined);
    await database.prepare("UPDATE run_outcomes SET result_json = ? WHERE run_id = 'producer'").run(JSON.stringify({ ...r, publication: { status: 'committed' } }));
    assert.equal(await repository.readConversationPublishedResult(args), undefined);
    await database.prepare("UPDATE run_outcomes SET result_json = ? WHERE run_id = 'producer'").run(JSON.stringify(r));
    await database.prepare("UPDATE runs SET owner_user_id = 'foreign' WHERE id = 'producer'").run();
    assert.equal(await repository.readConversationPublishedResult(args), undefined);
  } finally { database.close(); }
});

test("a failed leaf's committed read needs an explicit current version and live producer access", async t => {
  const database = new AppDatabase(":memory:");
  t.after(async () => {await database.close();});
  await database.prepare("INSERT INTO conversations(id, owner_user_id, title, created_at, updated_at) VALUES ('reuse', 'owner', 'History', 1, 1)").run();
  const producer = {runId:"source",planId:"p",stepId:"read"};
  const consumer = {runId:"consumer",planId:"q",stepId:"use",actorUserId:"owner",conversationId:"reuse"};
  await insertCurrentPlan(database,{...producer,owner:"owner",conversationId:"reuse",resultId:"none",now:1});
  const actions = new RuntimeActionRepository(database);
  let id="";
  await actions.execute({...producer,kind:"tool_call",deadlineMs:1000,
    metadata:{toolCallId:"measurement",toolName:"sensor",methodBinding:{schema:"agentloop.actionMethodBinding/v1",
      toolName:"sensor",operationToolName:"sensor",toolSourceId:"inventory",effect:"read"}},
    prepareResult:async (value,action)=>{
      const result=createRuntimeResult({kind:"tool",producer:{...producer,toolName:"sensor",toolCallId:"measurement",actionId:action.id},
        value,publication:{status:"committed"}});
      id=result.ref.resultId;
      return result;
    }},async()=>({value:[0,false,null,42]}));
  await database.prepare("UPDATE runs SET status='failed' WHERE id='source'").run();
  await database.prepare("UPDATE plan_steps SET status='failed' WHERE plan_id='p'").run();
  await insertCurrentPlan(database,{...consumer,owner:"owner",resultId:id,now:2});
  let allowed=true;
  const repo = new RuntimeResultRepository(database,async (owner,run,binding)=>allowed && owner==="owner" && run==="consumer" && binding.toolName==="sensor");
  const [entry]=await repo.intermediateReads("owner","reuse","source");
  assert.ok(entry);
  assert.equal((await repo.publishedResults("owner","reuse","source")).entries.length,0);
  assert.equal(await repo.readConversationPublishedResult({...consumer,resultId:id}),undefined);
  const read=()=>repo.readAuthorized({...consumer,resultId:id});
  assert.equal(await read(),undefined);
  const pin=async (version:string)=>database.prepare("UPDATE plans SET input_bindings_json=json_set(input_bindings_json,'$[0].payloadSha256',?) WHERE id='q'").run(version);
  await pin(entry.result.payload.sha256);
  assert.deepEqual(JSON.parse((await read())!.payload.content),{value:[0,false,null,42]});
  assert.equal(await new RuntimeResultRepository(database).readAuthorized({...consumer,resultId:id}),undefined);
  allowed=false; assert.equal(await read(),undefined);
  allowed=true; await pin("a".repeat(64)); assert.equal(await read(),undefined);
  await pin(entry.result.payload.sha256);
  await database.prepare("UPDATE runtime_actions SET metadata_json=json_set(metadata_json,'$.methodBinding.effect','write') WHERE result_ref=?").run(id);
  assert.equal(await read(),undefined);
});
