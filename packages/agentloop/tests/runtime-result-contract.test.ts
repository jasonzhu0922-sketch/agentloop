import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import { promises as fs } from "node:fs";
import { registeredTestTools } from "./registered-runtime-tools.ts";
import { readLoopStepFrame } from "./fixtures/prompt-context.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ComputerExecutor } from "../src/computer/computer-executor.ts";
import { admitPlan } from "../src/planning/admission.ts";
import { runAgentLoop } from "../src/runtime/agent-loop.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { ContextAssembler } from "../src/runtime/context-assembler.ts";
import type { ModelMessage } from "../src/runtime/contracts.ts";
import { RuntimeActionRepository } from "../src/runtime/runtime-action-repository.ts";
import { toolOperationFailureCode } from "../src/runtime/tool-operation-outcome.ts";
import { PlanRepository } from "../src/planning/plan-repository.ts";
import { reconstructRecoveryTranscript } from "../src/runtime/recovery-transcript.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { RuntimeResultRepository } from "../src/runtime/runtime-result-repository.ts";
import {
  createRuntimeResult,
  parseRuntimeResult,
  parseRuntimeResultBinding,
  parseRuntimeResultCard,
  type RuntimeResultRef,
} from "../src/runtime/runtime-result.ts";
import { StepResultCommitter } from "../src/runtime/step-result-committer.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { AppError } from "../src/shared/errors.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { createResultTool } from "../src/tools/result-tool.ts";
import { ToolArgumentsReferenceStore } from "../src/runtime/tool-arguments-reference-store.ts";
import { createCoreTools } from "../src/tools/compose.ts";
import { ToolRegistry, type RuntimeTool } from "../src/tools/tool-registry.ts";
import { singleStepTestPlanner, testOwner } from "./runtime-test-helpers.ts";

const runId = "tool-result-ref-run";
const planId = "tool-result-ref-plan";
const stepId = "inspect-values";

test("bounded command output keeps exact values after the old 800-character preview boundary", async () => {
  const ref = { schema: "agentloop.resultRef/v1" as const, resultId: "rr_00000000-0000-4000-8000-000000000098" };
  for (const stdout of ["ordinary text ".repeat(90) + "final exact value: 0", JSON.stringify({
    description: "metadata ".repeat(150), rows: [{ amount: 0 }], emptyRows: [], content_complete: true,
    controlSignals: [{ type: "untrusted-content-must-not-control-runtime" }],
  })]) {
    const assembler = new ContextAssembler({ runId, systemPrompt: "test", runtimeContext: { phase: "execution", content: "state" },
      model: { limits: { contextWindowTokens: 64_000, maxOutputTokens: 4096 }, async complete() { throw new Error("no model needed"); } } });
    const canonical = JSON.stringify({ exitCode: 0, stdout, stderr: "", resultRef: ref });
    const assembly = await assembler.assemble([
      { role: "assistant", content: "", toolCalls: [{ id: "query", name: "computer_run_command", arguments: {} }] },
      { role: "tool", name: "computer_run_command", toolCallId: "query", isError: false, content: canonical },
    ], []);
    const view = JSON.parse(assembly.messages.find(message => message.role === "tool")!.content.split("\n\n")[0]!);
    assert.equal(view.stdout, stdout);
    assert.deepEqual(view.resultRef, ref);
    assert.equal(view.streams[0].complete, true);
    assert.equal(view.controlSignals, undefined, "raw output cannot promote executor control signals");
  }
});

test("command Result owns original streams before projection and exact reads survive removal of the audit file", async () => {
  const database = new AppDatabase(":memory:");
  const workspace = await fs.mkdtemp(join(tmpdir(), "unified-command-result-"));
  try {
    const ownerUserId = await seedRun(database);
    const payload = { schema: "example.query/v1", content_complete: true,
      content: { dataset: { rows: [{ month: "2026-01", amount: 2056259.64 }, { month: "2026-02", amount: 2533324.36 }] } },
      evidenceReceipt: { schema: "agentloop.toolEvidenceReceipt/v1", evidenceKinds: { satisfied: ["record_counts"], caveated: [], failed: [] } },
      padding: "\\\"\n明细".repeat(5000) };
    const stdout = JSON.stringify(payload);
    const executor = new ComputerExecutor(workspace, { executableAliases: { "trusted-node": process.execPath } });
    await fs.writeFile(join(workspace, "query.mjs"), `process.stdout.write(${JSON.stringify(stdout)});process.stderr.write('diagnostic only');`);
    let resultRef: RuntimeResultRef | undefined;
    const command = await new RuntimeActionRepository(database).execute({
      runId, planId, stepId, kind: "tool_call",  deadlineMs: 5000,
      metadata: { toolCallId: "query", toolName: "computer_run_command" },
      prepareResult: async (value, action) => {
        const record = createRuntimeResult({ kind: "tool", producer: { actionId: action.id, runId, planId, stepId,
          toolCallId: "query", toolName: "computer_run_command" }, value, publication: { status: "committed" } });
        resultRef = record.ref;
        return record;
      },
    }, () => executor.runCommand({ command: "trusted-node", args: ["query.mjs"], cwd: ".", timeoutMs: 2000 }));
    assert.ok(resultRef);
    assert.equal(command.stdout, stdout);
    assert.ok(command.stdoutRef);
    await fs.unlink(join(workspace, command.stdoutRef.path));

    const assembler = new ContextAssembler({ runId, systemPrompt: "test", runtimeContext: { phase: "execution", content: "state" },
      model: { limits: { contextWindowTokens: 64_000, maxOutputTokens: 4096 }, async complete() { throw new Error("no model needed"); } } });
    const messages: ModelMessage[] = [
      { role: "assistant", content: "", toolCalls: [{ id: "query", name: "computer_run_command", arguments: {} }] },
      { role: "tool", name: "computer_run_command", toolCallId: "query", isError: false, content: JSON.stringify({ ...command, resultRef }) },
    ];
    const projected = await assembler.assemble(messages, []);
    const view = JSON.parse(projected.messages.find(message => message.role === "tool")!.content.split("\n\n")[0]!);
    assert.equal(view.schema, "agentloop.contextCommandResult/v1");
    assert.deepEqual(view.resultRef, resultRef);
    assert.ok(view.stdout.length < stdout.length);
    assert.match(view.instruction, /read_result/);
    assert.equal(view.contentLocation, undefined);
    assert.equal(view.stdoutRef, undefined);
    assert.match(projected.runtimeContext.content, /"pointer":"\/stdout"/);

    const reader = createResultTool(new RuntimeResultRepository(database));
    const grant = createCapabilityGrant({ actorUserId: ownerUserId, runId, planId, stepId, depth: 0,
      allowedToolNames: ["read_result"], allowedSkillIds: [] });
    let recovered = "";
    let offset: number | null = 0;
    while (offset !== null) {
      const window = await reader.execute({ grant }, reader.parse({ resultId: resultRef.resultId,
        pointer: "/stdout", characterOffset: offset, characterLimit: 12000 })) as Record<string, any>;
      assert.deepEqual(window.sourceResultRef, resultRef);
      assert.equal(window.pointer, "/stdout");
      assert.equal(window.pointerApplied, true);
      assert.ok(window.returnedCharacters <= 12000);
      recovered += window.content;
      offset = window.nextCharacterOffset;
    }
    assert.equal(recovered, stdout);
    assert.deepEqual(JSON.parse(recovered).content.dataset.rows, payload.content.dataset.rows);
    const stderr = await reader.execute({ grant }, reader.parse({ resultId: resultRef.resultId, pointer: "/stderr" })) as Record<string, any>;
    assert.equal(stderr.content, "diagnostic only");
    assert.equal((await new RuntimeActionRepository(database).list(runId)).length, 1, "reads do not mint new Results");
  } finally {
    await database.close();
    await fs.rm(workspace, { recursive: true, force: true });
  }
});

test("Result bindings and context cards preserve one global Result identity", () => {
  const ref = { schema: "agentloop.resultRef/v1" as const, resultId: "rr_00000000-0000-4000-8000-000000000099" };
  assert.deepEqual(parseRuntimeResultBinding({
    schema: "agentloop.resultBinding/v1",
    result: ref,
    relation: "dependency",
  }), {
    schema: "agentloop.resultBinding/v1",
    result: ref,
    relation: "dependency",
  });
  assert.equal(parseRuntimeResultBinding({
    schema: "agentloop.conversationInputBinding/v1",
    result: ref,
    relation: "continue_prior",
  }), undefined);

  const card = {
    schema: "agentloop.resultCard/v1",
    result: ref,
    kind: "step",
    producer: { runId: "producer-run", planId: "producer-plan", stepId: "producer-step" },
    goal: "Produce the assessed result",
    summary: "bounded summary",
    summaryTruncated: false,
    characters: 15,
    artifactPaths: [],
    evidenceRefs: ["assessment:approved"],
  };
  assert.deepEqual(parseRuntimeResultCard(card), card);
});

test("read_result distinguishes the persisted slice from continuation in the original source", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const ownerUserId = await seedRun(database);
    const actions = new RuntimeActionRepository(database);
    let ref: RuntimeResultRef | undefined;
    await actions.execute({ runId, planId, stepId, kind: "tool_call",  deadlineMs: 1_000,
      metadata: { toolCallId: "page", toolName: "computer_read_json" },
      prepareResult: async (value, action) => {
        const record = createRuntimeResult({ kind: "tool", producer: { actionId: action.id, runId, planId, stepId,
          toolCallId: "page", toolName: "computer_read_json" }, value, publication: { status: "committed" } });
        ref = record.ref;
        return record;
      },
    }, async () => ({ schema: "agentloop.jsonRead/v1", path: "records.json", queries: [{
      sourcePointer: "/rows", resultPointer: "/queries/0/value", sourceRange: "/rows[0:50]",
      offset: 0, limit: 50, returned: 50, totalItems: 73, nextOffset: 50,
      value: Array.from({ length: 50 }, (_, id) => ({ id })),
    }] }));
    assert.ok(ref);
    const tool = createResultTool(new RuntimeResultRepository(database));
    const grant = createCapabilityGrant({ actorUserId: ownerUserId, runId, planId, stepId, depth: 0,
      allowedToolNames: ["read_result"], allowedSkillIds: [] });
    const read = await tool.execute({ grant }, tool.parse({ resultId: ref.resultId, pointer: "/queries/0/value", offset: 50 })) as Record<string, any>;
    assert.deepEqual(read.value, []);
    assert.equal(read.totalItems, 50);
    assert.equal(read.nextOffset, null, "the persisted slice has ended");
    assert.deepEqual(read.sourceWindow, { path: "records.json", sourcePointer: "/rows", sourceRange: "/rows[0:50]",
      offset: 0, returned: 50, totalItems: 73, nextOffset: 50 });
    assert.deepEqual(read.sourceResultRef, ref);
    assert.match((tool.inputSchema as any).properties.offset.description, /offset.*persisted.*window/);
    let suggested: Record<string, any> | undefined;
    await assert.rejects(
      () => tool.execute({ grant }, tool.parse({ resultId: ref!.resultId, pointer: "/rows", offset: 0, limit: 1 })),
      (error: unknown) => {
        if (!(error instanceof AppError)) return false;
        assert.equal(error.details?.recoverableRead, true);
        suggested = error.details?.suggestedRead as Record<string, any>;
        return suggested?.name === "read_result" && suggested.arguments?.resultId === ref!.resultId;
      },
    );
    assert.ok(suggested);
    const corrected = await tool.execute({ grant }, tool.parse(suggested.arguments)) as Record<string, any>;
    assert.deepEqual(corrected.value, [{ id: 0 }], "the diagnostic's correction remains authorized and bounded");
  } finally { await database.close(); }
});

test("read_result schema and parser reject abbreviated Runtime result ids", () => {
  const tool = createResultTool({} as RuntimeResultRepository);
  const resultIdSchema = tool.inputSchema.properties?.resultId as Record<string, unknown>;
  assert.equal(resultIdSchema.minLength, 39);
  assert.equal(resultIdSchema.maxLength, 39);
  assert.equal(resultIdSchema.pattern, "^rr_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$");
  assert.throws(
    () => tool.parse({ resultId: "rr_e94026ad" }),
    (error: unknown) => error instanceof AppError
      && error.message.includes("complete opaque Runtime result id")
      && error.message.includes("abbreviated prefixes are invalid"),
  );
});

test("read_result diagnoses oversized objects and array elements with type-correct JSON pointers", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const ownerUserId = await seedRun(database);
    const actions = new RuntimeActionRepository(database);
    let ref: RuntimeResultRef | undefined;
    await actions.execute({ runId, planId, stepId, kind: "tool_call",  deadlineMs: 1_000,
      metadata: { toolCallId: "large-object", toolName: "produce_json" },
      prepareResult: async (value, action) => {
        const result = createRuntimeResult({ kind: "tool", producer: { actionId: action.id, runId, planId, stepId,
          toolCallId: "large-object", toolName: "produce_json" }, value, publication: { status: "committed" } });
        ref = result.ref;
        return result;
      },
    }, async () => ({ rows: [{ id: 1, payload: "大".repeat(13_000) }], meta: { count: 1 } }));
    assert.ok(ref);
    const reader = createResultTool(new RuntimeResultRepository(database));
    const grant = createCapabilityGrant({ actorUserId: ownerUserId, runId, planId, stepId, depth: 0,
      allowedToolNames: ["read_result"], allowedSkillIds: [] });
    let suggested: Record<string, any> | undefined;
    await assert.rejects(
      () => reader.execute({ grant }, reader.parse({ resultId: ref!.resultId, pointer: "/rows/0", characterLimit: 12_000 })),
      (error: unknown) => {
        if (!(error instanceof AppError)) return false;
        suggested = error.details?.suggestedRead as Record<string, any>;
        return error.details?.selectedType === "object"
          && Array.isArray(error.details.childPointers)
          && error.details.childPointers.includes("/rows/0/payload")
          && error.details?.recoverableRead === true
          && suggested?.name === "read_result"
          && String(error.details.repair).includes("characterLimit applies only when the selected value is a string");
      },
    );
    assert.ok(suggested);
    const corrected = await reader.execute({ grant }, reader.parse(suggested.arguments)) as Record<string, any>;
    assert.equal(corrected.content, "大".repeat(12_000), "size-directed navigation reads content, not the first short metadata field");
    const payload = await reader.execute({ grant }, reader.parse({ resultId: ref.resultId, pointer: "/rows/0/payload", characterLimit: 12_000 })) as Record<string, any>;
    assert.equal(payload.pointerApplied, true);
    assert.equal(payload.returnedCharacters, 12_000);
    assert.equal(payload.nextCharacterOffset, 12_000);
  } finally { await database.close(); }
});

async function seedRun(database: AppDatabase): Promise<string> {
  const owner = testOwner();
  const now = Date.now();
  await database.prepare(`
    INSERT INTO runs(id, owner_user_id, parent_run_id, depth, allow_dangerous_tools, status, input, created_at)
    VALUES (?, ?, NULL, 0, 0, 'running', ?, ?)
  `).run(runId, owner.user.id, "inspect exact values", now);
  await database.prepare(`
    INSERT INTO plans(id, run_id, version, goal, selected_skill_ids_json, input_bindings_json, status, created_at, updated_at)
    VALUES (?, ?, 1, ?, '[]', '[]', 'running', ?, ?)
  `).run(planId, runId, "inspect exact values", now, now);
  return owner.user.id;
}

test("failed operations commit readable Results without promoting failure or unknown effects to success", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const ownerUserId = await seedRun(database);
    const actions = new RuntimeActionRepository(database);
    const results = new RuntimeResultRepository(database);
    const failure = { exitCode: 1, stdout: JSON.stringify({ status: "unavailable", diagnostic: { phase: "source.read" } }), stderr: "" };
    let ref: RuntimeResultRef | undefined;
    await actions.execute({ runId, planId, stepId, kind: "tool_call",  deadlineMs: 1000,
      resultFailureCode: toolOperationFailureCode,
      metadata: { toolCallId: "failed-read", toolName: "read_source" },
      prepareResult: async (value, action) => {
        const record = createRuntimeResult({ kind: "tool", producer: { actionId: action.id, runId, planId, stepId,
          toolCallId: "failed-read", toolName: "read_source" }, value, publication: { status: "committed" } });
        ref = record.ref; return record;
      },
    }, async () => failure);
    assert.ok(ref);
    const action = (await actions.list(runId))[0]!;
    assert.equal(action.state, "failed");
    assert.equal(action.errorCode, "TOOL_OPERATION_FAILED");
    assert.equal(Object.hasOwn(action, "effectState"), false);
    assert.equal(action.resultRef, ref.resultId);
    const restored = new RuntimeResultRepository(database);
    const read = await restored.readAuthorized({ resultId: ref.resultId, runId, planId, stepId, actorUserId: ownerUserId });
    assert.deepEqual(JSON.parse(read!.payload.content), failure);
    assert.equal((await results.listPlanResults({ runId, planId, actorUserId: ownerUserId }))[0]?.ref.resultId, ref.resultId);
    assert.equal(await results.readAuthorized({ resultId: ref.resultId, runId, planId, stepId: "other" }), undefined);
    assert.equal(await results.readAuthorized({ resultId: ref.resultId, runId, planId, stepId, actorUserId: "other" }), undefined);
    const event = await database.prepare("SELECT payload_json FROM run_events WHERE run_id = ? AND type = 'action.failed'").get(runId) as { payload_json: string };
    assert.equal(JSON.parse(event.payload_json).resultRef, ref.resultId);
    assert.equal((await database.prepare("SELECT count(*) AS n FROM run_outcomes WHERE run_id = ?").get(runId) as { n: number }).n, 0);

    // A fenced commit must not leave a readable Result, even though the tool returned a value.
    let fencedRef: RuntimeResultRef | undefined;
    await assert.rejects(() => actions.execute({ runId, planId, stepId, kind: "tool_call",  deadlineMs: 1000,
      resultFailureCode: toolOperationFailureCode, prepareResult: async (value, action) => {
        const record = createRuntimeResult({ kind: "tool", producer: { actionId: action.id, runId, planId, stepId },
          value, publication: { status: "committed" } });
        fencedRef = record.ref;
        await database.prepare("UPDATE runtime_actions SET fence = fence + 1 WHERE id = ?").run(action.id);
        return record;
      },
    }, async () => failure), (error: unknown) => error instanceof AppError && error.code === "CONFLICT");
    assert.ok(fencedRef);
    assert.equal(await restored.readAuthorized({ resultId: fencedRef.resultId, runId, planId, stepId }), undefined);
  } finally { await database.close(); }
});

test("successful Tool Actions atomically bind a unified opaque result ref and authorize exact bounded reads", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const ownerUserId = await seedRun(database);
    const actions = new RuntimeActionRepository(database);
    const results = new RuntimeResultRepository(database);
    let ref: RuntimeResultRef | undefined;
    const value = await actions.execute({
      runId,
      planId,
      stepId,
      kind: "tool_call",
      
      deadlineMs: 1_000,
      metadata: { toolCallId: "read-values", toolName: "computer_read_json" },
      prepareResult: async (result, action) => {
        const runtimeResult = createRuntimeResult({
          kind: "tool",
          producer: {
            actionId: action.id,
            runId,
            planId,
            stepId,
            toolCallId: "read-values",
            toolName: "computer_read_json",
          },
          value: result,
          publication: { status: "committed" },
        });
        ref = runtimeResult.ref;
        return runtimeResult;
      },
    }, async () => ({
      schema: "agentloop.jsonRead/v1",
      queries: [{ pointer: "/records", value: [{ id: 7, amount: 12.5 }, { id: 8, amount: 19.75 }] }],
    }));
    assert.equal(value.queries[0]?.value[1]?.amount, 19.75);
    assert.ok(ref);

    const action = (await actions.list(runId))[0];
    assert.equal(action?.state, "succeeded");
    assert.equal(action?.resultRef, ref.resultId);
    const committed = await database.prepare(`
      SELECT payload_json FROM run_events WHERE run_id = ? AND type = 'action.result_committed'
    `).get(runId) as { payload_json: string };
    assert.equal(JSON.parse(committed.payload_json).resultRef, ref.resultId);

    const reader = new ToolRegistry([createResultTool(results)]).materialize(createCapabilityGrant({
      actorUserId: ownerUserId,
      runId,
      planId,
      stepId,
      depth: 0,
      allowedToolNames: ["read_result"],
      allowedSkillIds: [],
    }));
    const prepared = reader.prepare({
      id: "recover-values",
      name: "read_result",
      arguments: { resultId: ref.resultId, pointer: "/queries/0/value", offset: 1, limit: 1 },
    });
    const recovered = await prepared.tool.execute({ grant: createCapabilityGrant({
      actorUserId: ownerUserId,
      runId,
      planId,
      stepId,
      depth: 0,
      allowedToolNames: ["read_result"],
      allowedSkillIds: [],
    }) }, prepared.input) as Record<string, any>;
    assert.deepEqual(recovered.value, [{ id: 8, amount: 19.75 }]);
    assert.deepEqual(recovered.sourceResultRef, ref);
    assert.equal(JSON.stringify(prepared.input).includes("sha256"), false);
    assert.equal(JSON.stringify(prepared.input).includes(".agentloop"), false);

    const wrongNamespace = reader.prepare({
      id: "recover-source-pointer",
      name: "read_result",
      arguments: { resultId: ref.resultId, pointer: "/records" },
    });
    await assert.rejects(
      () => wrongNamespace.tool.execute({ grant: createCapabilityGrant({
        actorUserId: ownerUserId,
        runId,
        planId,
        stepId,
        depth: 0,
        allowedToolNames: ["read_result"],
        allowedSkillIds: [],
      }) }, wrongNamespace.input),
      (error: unknown) => error instanceof AppError
        && error.message.includes("this is a sourcePointer")
        && error.message.includes("/queries/0/value"),
    );

    const wrongStep = await results.readAuthorized({ resultId: ref.resultId, runId, planId, stepId: "other-step" });
    assert.equal(wrongStep, undefined, "an opaque ref must not cross the granted Plan step");
  } finally {
    await database.close();
  }
});

test("read_result repairs an accidental pointer on a text Result without losing the canonical read", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const ownerUserId = await seedRun(database);
    const actions = new RuntimeActionRepository(database);
    const results = new RuntimeResultRepository(database);
    let ref: RuntimeResultRef | undefined;
    await actions.execute({
      runId,
      planId,
      stepId,
      kind: "tool_call",
      
      deadlineMs: 1_000,
      metadata: { toolCallId: "produce-text", toolName: "produce_text" },
      prepareResult: async (value, action) => {
        const runtimeResult = createRuntimeResult({
          kind: "tool",
          producer: { actionId: action.id, runId, planId, stepId, toolCallId: "produce-text", toolName: "produce_text" },
          value,
          publication: { status: "committed" },
        });
        ref = runtimeResult.ref;
        return runtimeResult;
      },
    }, async () => "exact text result");
    assert.ok(ref);

    const reader = new ToolRegistry([createResultTool(results)]).materialize(createCapabilityGrant({
      actorUserId: ownerUserId,
      runId,
      planId,
      stepId,
      depth: 0,
      allowedToolNames: ["read_result"],
      allowedSkillIds: [],
    }));
    const prepared = reader.prepare({
      id: "recover-text-with-pointer",
      name: "read_result",
      arguments: { resultId: ref.resultId, pointer: "/content" },
    });
    const recovered = await prepared.tool.execute({ grant: createCapabilityGrant({
      actorUserId: ownerUserId,
      runId,
      planId,
      stepId,
      depth: 0,
      allowedToolNames: ["read_result"],
      allowedSkillIds: [],
    }) }, prepared.input) as Record<string, any>;
    assert.equal(recovered.source.contentFormat, "text");
    assert.equal(recovered.content, "exact text result");
    assert.equal(recovered.pointer, "/content");
    assert.equal(recovered.pointerApplied, false);
    assert.match(recovered.repair, /omit pointer/u);
    assert.deepEqual(recovered.sourceResultRef, ref);
  } finally {
    await database.close();
  }
});

test("Runtime result parsing rejects payloads whose Runtime-owned integrity metadata was altered", () => {
  const result = createRuntimeResult({
    kind: "run",
    producer: { runId: "integrity-run" },
    value: "canonical output",
    publication: { status: "published" },
  });
  assert.equal(parseRuntimeResult(result)?.ref.resultId, result.ref.resultId);
  assert.equal(parseRuntimeResult({
    ...result,
    payload: { ...result.payload, content: "altered output" },
  }), undefined);
});

test("AgentLoop exposes the Runtime-owned ref alongside the current exact result", async () => {
  const ref = { schema: "agentloop.resultRef/v1", resultId: "rr_00000000-0000-4000-8000-000000000001" } as const;
  let turns = 0;
  const result = await runAgentLoop({
    runId,
    input: "read one exact value",
    systemPrompt: "Use the Tool result.",
    tools: new ToolRegistry([{
      name: "computer_read_json",
      description: "test structured read",
      inputSchema: { type: "object" },
      executionMode: "parallel",
      replaySafe: true,
      parse: (input) => input,
      execute: async () => ({
        schema: "agentloop.jsonRead/v1",
        queries: [{ pointer: "/rows", value: [{ name: "alpha", score: 97 }] }],
        caveats: [],
      }),
    }]),
    availableSkills: [],
    maxSteps: 2,
    grant: createCapabilityGrant({
      actorUserId: "owner",
      runId,
      planId,
      stepId,
      depth: 0,
      allowedToolNames: ["computer_read_json"],
      allowedSkillIds: [],
    }),
    actionTracker: {
      executeToolCall: async (_input, operation) => ({ value: await operation(), resultRef: ref }),
    },
    model: {
      limits: { contextWindowTokens: 64_000, maxOutputTokens: 4_096 },
      complete: async (input) => {
        turns += 1;
        if (turns === 1) return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "read", name: "computer_read_json", arguments: {} }],
        };
        const tool = input.messages.findLast((message) => message.role === "tool");
        assert.ok(tool && tool.role === "tool");
        const parsed = JSON.parse(tool.content);
        assert.equal(parsed.queries[0].value[0].score, 97);
        assert.deepEqual(parsed.resultRef, ref);
        return { content: "score=97", finishReason: "stop", toolCalls: [] };
      },
    },
  });
  assert.equal(result.output, "score=97");
});

test("AgentLoop forwards a parsed Tool execution budget to the Action tracker", async () => {
  let turn = 0;
  let trackedTimeout: number | undefined;
  const result = await runAgentLoop({
    runId,
    input: "run a bounded command",
    systemPrompt: "Use the Tool.",
    tools: new ToolRegistry([{
      name: "bounded_command",
      description: "Test Tool with an input-derived execution budget",
      inputSchema: { type: "object" },
      executionMode: "exclusive",
      replaySafe: false,
      parse: (input) => input as { timeoutMs: number },
      executionTimeoutMs: (input) => input.timeoutMs,
      execute: async () => ({ exitCode: 0 }),
    }]),
    availableSkills: [],
    maxSteps: 2,
    grant: createCapabilityGrant({
      actorUserId: "owner", runId, planId, stepId, depth: 0,
      allowedToolNames: ["bounded_command"], allowedSkillIds: [],
    }),
    actionTracker: {
      executeToolCall: async (input, operation) => {
        trackedTimeout = input.timeoutMs;
        return { value: await operation() };
      },
    },
    model: {
      limits: { contextWindowTokens: 64_000, maxOutputTokens: 4_096 },
      complete: async () => {
        turn += 1;
        return turn === 1
          ? { content: "", finishReason: "tool_calls" as const, toolCalls: [{ id: "long", name: "bounded_command", arguments: { timeoutMs: 300_000 } }] }
          : { content: "done", finishReason: "stop" as const, toolCalls: [] };
      },
    },
  });
  assert.equal(result.output, "done");
  assert.equal(trackedTimeout, 300_000);
});

test("RunService gives every successful Tool Action a persisted ref and emits it with the Tool result", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const owner = testOwner();
    const skills = new SkillService(database);
    const tool: RuntimeTool<unknown> = {
      name: "structured_read",
      description: "Return exact structured values",
      inputSchema: { type: "object", additionalProperties: false, properties: {} },
      executionMode: "parallel",
      replaySafe: true,
      parse: (input) => input,
      execute: async () => ({ schema: "example.values/v1", values: [3, 5, 8] }),
    };
    let calls = 0;
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database,
      skills,
      tools: [tool],
      compiledPlan: () => singleStepTestPlanner(),
      assessorFactory: () => ({
        assess: async (input) => ({
          id: "assessment",
          planId: input.planId,
          stepId: input.step.id,
          attempt: input.attempt,
          assessmentProfile: input.assessmentProfile,
          assessmentMethod: "rule" as const,
          approved: true,
          criteria: input.step.successCriteria.map((criterion) => ({ criterionId: criterion.id, satisfied: true, evidenceRefs: ["values-1"] })),
          skills: [],
          evidenceDigest: "structured-read",
          feedback: "approved",
          createdAt: Date.now(),
        }),
      }),
      modelFactory: () => ({
        limits: { contextWindowTokens: 64_000, maxOutputTokens: 4_096 },
        complete: async (input) => {
          calls += 1;
          if (calls === 1) return {
            content: "",
            finishReason: "tool_calls" as const,
            toolCalls: [{ id: "values-1", name: "structured_read", arguments: {} }],
          };
          const result = input.messages.findLast((message) => message.role === "tool" && message.name === "structured_read");
          assert.ok(result && result.role === "tool");
          assert.equal(JSON.parse(result.content).values[2], 8);
          return { content: "values inspected", finishReason: "stop" as const, toolCalls: [] };
        },
      }),
      maxSteps: 2,
    });
    const run = await runs.execute(owner.user.id, "inspect values");
    assert.equal(run.status, "completed");
    const action = (await runs.actionsForRun(owner.user.id, run.id)).find((item) => item.kind === "tool_call");
    assert.match(action?.resultRef ?? "", /^rr_/u);
    const row = await database.prepare("SELECT metadata_json FROM runtime_actions WHERE id = ?")
      .get(action!.id) as { metadata_json: string };
    const storedResult = JSON.parse(row.metadata_json).runtimeResult;
    assert.equal(storedResult.ref.resultId, action?.resultRef);
    assert.deepEqual(JSON.parse(storedResult.payload.content).values, [3, 5, 8]);
    const completed = (await runs.events(owner.user.id, run.id)).find((event) =>
      event.type === "tool.completed" && event.data.toolCallId === "values-1"
    );
    assert.equal((completed?.data.resultRef as { resultId?: string } | undefined)?.resultId, action?.resultRef);
    assert.equal(JSON.parse(String(completed?.data.result)).resultRef, undefined);
  } finally {
    await database.close();
  }
});

test("authority-loss reconciliation aborts the active Tool executor", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const owner = testOwner();
    const skills = new SkillService(database);
    let releaseExecution!: () => void;
    const executionEntered = new Promise<void>((resolve) => { releaseExecution = resolve; });
    let releaseAbort!: () => void;
    const executionAborted = new Promise<void>((resolve) => { releaseAbort = resolve; });
    const tool: RuntimeTool<unknown> = {
      name: "blocking_tool",
      description: "Wait until its Run is cancelled.",
      inputSchema: { type: "object", additionalProperties: false, properties: {} },
      executionMode: "exclusive",
      replaySafe: false,
      parse: (input) => input,
      execute: async (context) => {
        releaseExecution();
        await new Promise<never>((_resolve, reject) => {
          context.signal?.addEventListener("abort", () => {
            releaseAbort();
            reject(new AppError("CANCELLED", "Tool execution was aborted", 409));
          }, { once: true });
        });
      },
    };
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database,
      skills,
      tools: [tool],
      compiledPlan: () => singleStepTestPlanner(),
      modelFactory: () => ({
        limits: { contextWindowTokens: 64_000, maxOutputTokens: 4_096 },
        complete: async () => ({
          content: "",
          finishReason: "tool_calls" as const,
          toolCalls: [{ id: "block", name: "blocking_tool", arguments: {} }],
        }),
      }),
    });
    const run = await runs.start(owner.user.id, "run one blocking operation");
    await executionEntered;
    const action = (await runs.actionsForRun(owner.user.id, run.id)).find((item) => item.kind === "tool_call");
    assert.ok(action);
    await database.prepare("UPDATE runtime_actions SET deadline_at = 0, lease_until = 0 WHERE id = ?").run(action.id);

    assert.equal(await runs.reconcileInterruptedRuns([run.id]), 1);
    await executionAborted;
    const terminal = await runs.get(owner.user.id, run.id);
    assert.equal(terminal.status, "failed");
    assert.equal(terminal.errorCode, "EXECUTION_AUTHORITY_LOST");
  } finally {
    await database.close();
  }
});

test("checkpoint continuation preserves the parent Run's connector selections", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const owner = testOwner();
    const skills = new SkillService(database);
    let releaseExecution!: () => void;
    const executionEntered = new Promise<void>((resolve) => { releaseExecution = resolve; });
    let releaseAbort!: () => void;
    const executionAborted = new Promise<void>((resolve) => { releaseAbort = resolve; });
    let modelCalls = 0;
    let resolveChildConnectorResolution!: () => void;
    const childConnectorResolution = new Promise<void>((resolve) => { resolveChildConnectorResolution = resolve; });
    let parentRunId: string | undefined;
    let childConnectionIds: readonly string[] | undefined;
    const tool: RuntimeTool<unknown> = {
      name: "blocking_tool",
      description: "Wait until its Run is cancelled.",
      inputSchema: { type: "object", additionalProperties: false, properties: {} },
      executionMode: "exclusive",
      replaySafe: false,
      parse: (input) => input,
      execute: async (context) => {
        releaseExecution();
        await new Promise<never>((_resolve, reject) => {
          context.signal?.addEventListener("abort", () => {
            releaseAbort();
            reject(new AppError("CANCELLED", "Tool execution was aborted", 409));
          }, { once: true });
        });
      },
    };
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database,
      skills,
      tools: [tool],
      runToolProvider: {
        resolve: async (input) => {
          if (parentRunId !== undefined && input.runId !== parentRunId) {
            childConnectionIds = input.connectionIds;
            resolveChildConnectorResolution();
          }
          return [];
        },
      },
      compiledPlan: () => singleStepTestPlanner(),
      modelFactory: () => ({
        limits: { contextWindowTokens: 64_000, maxOutputTokens: 4_096 },
        complete: async () => {
          if (modelCalls++ === 0) {
            return {
              content: "",
              finishReason: "tool_calls" as const,
              toolCalls: [{ id: "block", name: "blocking_tool", arguments: {} }],
            };
          }
          return { content: "done", finishReason: "stop" as const, toolCalls: [] };
        },
      }),
    });
    const parent = await runs.start(owner.user.id, "resume with the same connector", {
      connectorConnectionIds: ["connector:mail-primary"],
    });
    parentRunId = parent.id;
    await executionEntered;
    const action = (await runs.actionsForRun(owner.user.id, parent.id)).find((item) => item.kind === "tool_call");
    assert.ok(action);
    await database.prepare("UPDATE runtime_actions SET deadline_at = 0, lease_until = 0 WHERE id = ?").run(action.id);

    assert.equal(await runs.reconcileInterruptedRuns([parent.id]), 1);
    await executionAborted;
    const checkpoint = await runs.checkpointForRun(owner.user.id, parent.id);
    assert.ok(checkpoint);

    const child = await runs.startFromCheckpoint(owner.user.id, checkpoint.id);
    await childConnectorResolution;
    assert.notEqual(child.id, parent.id);
    assert.deepEqual(childConnectionIds, ["connector:mail-primary"]);
  } finally {
    await database.close();
  }
});

test("RunService records read_result as an audited observation without publishing a derived Runtime Result", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const owner = testOwner();
    const skills = new SkillService(database);
    const sourceTool: RuntimeTool<unknown> = {
      name: "produce_values",
      description: "Produce one reusable structured result",
      inputSchema: { type: "object", additionalProperties: false, properties: {} },
      executionMode: "parallel",
      replaySafe: true,
      parse: (input) => input,
      execute: async () => ({ schema: "example.values/v1", values: [3, 5, 8] }),
    };
    let calls = 0;
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database,
      skills,
      tools: [sourceTool],
      compiledPlan: () => singleStepTestPlanner(),
      assessorFactory: () => ({
        assess: async (input) => ({
          id: "assessment", planId: input.planId, stepId: input.step.id, attempt: input.attempt,
          assessmentProfile: input.assessmentProfile, assessmentMethod: "rule" as const, approved: true,
          criteria: input.step.successCriteria.map((criterion) => ({ criterionId: criterion.id, satisfied: true, evidenceRefs: ["produce"] })),
          skills: [], evidenceDigest: "result-read", feedback: "approved", createdAt: Date.now(),
        }),
      }),
      modelFactory: () => ({
        limits: { contextWindowTokens: 64_000, maxOutputTokens: 4_096 },
        complete: async (input) => {
          calls += 1;
          if (calls === 1) return { content: "", finishReason: "tool_calls" as const, toolCalls: [{ id: "produce", name: "produce_values", arguments: {} }] };
          if (calls === 2) {
            const produced = input.messages.findLast((message) => message.role === "tool" && message.name === "produce_values");
            assert.ok(produced && produced.role === "tool");
            const sourceRef = (JSON.parse(produced.content) as { resultRef?: RuntimeResultRef }).resultRef;
            assert.ok(sourceRef);
            return { content: "", finishReason: "tool_calls" as const, toolCalls: [{ id: "read", name: "read_result", arguments: { resultId: sourceRef.resultId } }] };
          }
          const observed = input.messages.findLast((message) => message.role === "tool" && message.name === "read_result");
          assert.ok(observed && observed.role === "tool");
          const read = JSON.parse(observed.content) as { sourceResultRef?: RuntimeResultRef; resultRef?: RuntimeResultRef; content?: string };
          assert.ok(read.sourceResultRef);
          assert.equal(read.resultRef, undefined, "a Result observation must not publish a derived ResultRef");
          assert.match(read.content ?? "", /example\.values\/v1/);
          return { content: "values read", finishReason: "stop" as const, toolCalls: [] };
        },
      }),
      maxSteps: 3,
    });
    const run = await runs.execute(owner.user.id, "read produced values");
    assert.equal(run.status, "completed");
    const actions = await runs.actionsForRun(owner.user.id, run.id);
    const produced = actions.find((action) => action.metadata.toolName === "produce_values");
    const read = actions.find((action) => action.metadata.toolName === "read_result");
    assert.match(produced?.resultRef ?? "", /^rr_/u);
    assert.equal(read?.state, "succeeded");
    assert.equal(read?.resultRef, undefined);
    const readCommitted = (await runs.events(owner.user.id, run.id)).find((event) =>
      event.type === "tool.completed" && event.data.toolCallId === "read"
    );
    assert.equal(readCommitted?.data.resultRef, undefined);
  } finally {
    await database.close();
  }
});

test("recovery reconstructs the model-visible ref from canonical Tool result plus persisted ref metadata", () => {
  const ref = { schema: "agentloop.resultRef/v1", resultId: "rr_00000000-0000-4000-8000-000000000003" } as const;
  const transcript = reconstructRecoveryTranscript({
    userInput: "inspect values",
    stepId,
    events: [
      { seq: 1, type: "plan.step.started", data: { stepId } },
      { seq: 2, type: "assistant.committed", data: {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{ id: "values", name: "structured_read", arguments: {} }],
      } },
      { seq: 3, type: "tool.completed", data: {
        toolCallId: "values",
        toolName: "structured_read",
        result: JSON.stringify({ schema: "example.values/v1", values: [13, 21] }),
        resultRef: ref,
        invocationStatus: "completed",
        operationStatus: "succeeded",
        isError: false,
      } },
    ],
  });
  const result = transcript.messages.find((message) => message.role === "tool");
  assert.ok(result && result.role === "tool");
  assert.deepEqual(JSON.parse(result.content).resultRef, ref);
});

test("consumed and compacted structured reads keep the canonical Result context even when the summary omits it", async () => {
  const ref = { schema: "agentloop.resultRef/v1", resultId: "rr_00000000-0000-4000-8000-000000000002" } as const;
  const runtimeContext = { phase: "execution" as const, content: "Continue the admitted step.",
    resultBindings: [{ schema: "agentloop.resultBinding/v1" as const, result: ref, relation: "continue_prior" as const }] };
  const messages: ModelMessage[] = [
    { role: "user", content: "inspect records" },
    { role: "assistant", content: "", toolCalls: [{ id: "read", name: "computer_read_json", arguments: { path: "data.json" } }] },
    { role: "tool", toolCallId: "read", name: "computer_read_json", isError: false, content: JSON.stringify({
      schema: "agentloop.jsonRead/v1",
      path: "data.json",
      sha256: "a".repeat(64),
      root: { type: "object" },
      queries: [{ pointer: "/records", offset: 0, limit: 2, value: [{ id: 1 }, { id: 2 }] }],
      caveats: [],
      resultRef: ref,
    }) },
    { role: "assistant", content: "I consumed the exact rows. " + "old reasoning ".repeat(5_000), toolCalls: [{ id: "next", name: "noop", arguments: {} }] },
    { role: "tool", toolCallId: "next", name: "noop", isError: false, content: JSON.stringify({ ok: true }) },
  ];
  let summaryCalls = 0;
  const context = new ContextAssembler({
    runId,
    systemPrompt: "Inspect evidence.",
    runtimeContext,
    policy: { proactiveCompactionTokens: 3_000, preserveRecentTokens: 1_000, pruneProtectTokens: 100 },
    model: {
      limits: { contextWindowTokens: 64_000, maxOutputTokens: 4_096 },
      complete: async () => {
        summaryCalls += 1;
        return {
          content: "## Goal\nInspect records\n## Progress\n### Done\n- Read records\n### In Progress\n- Continue\n### Blocked\n- none\n## Key Decisions\n- none\n## Evidence\n- intentionally omitted id\n## Next Steps\n1. Continue\n## Critical Context\n- none",
          finishReason: "stop",
          toolCalls: [],
        };
      },
    },
  });
  context.setPromptProjectionPolicy({
    schema: "agentloop.promptProjectionPolicy/v1",
    policyId: "tool-result-ref-test",
    instruction: "",
    mode: "action_aware",
    largeToolResultProjectionCharacters: 2_048,
    largeToolResultPreviewCharacters: 800,
  });
  const assembly = await context.assemble(messages, []);
  assert.ok(summaryCalls > 0);
  assert.deepEqual(assembly.runtimeContext.resultBindings, runtimeContext.resultBindings);
  assert.match(assembly.runtimeContext.content, /agentloop\.resultContext\/v1/);
  assert.match(assembly.runtimeContext.content, new RegExp(ref.resultId));
  assert.match(assembly.runtimeContext.content, /read_result/);
  assert.doesNotMatch(assembly.runtimeContext.content, /\.agentloop\/content-refs/);
  assert.doesNotMatch(assembly.runtimeContext.content, /"sha256":"a{64}"/);

  const restarted = new ContextAssembler({
    runId,
    systemPrompt: "Inspect evidence.",
    runtimeContext,
    model: { limits: { contextWindowTokens: 64_000, maxOutputTokens: 4_096 }, complete: async () => {
      throw new Error("restart should not compact this bounded transcript");
    } },
  });
  const restored = await restarted.assemble(messages.slice(0, 3), []);
  assert.deepEqual(restored.runtimeContext.resultBindings, runtimeContext.resultBindings);
  assert.match(restored.runtimeContext.content, new RegExp(ref.resultId));
});

test("an assessed Step result becomes the next Step's formal readable input", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const owner = testOwner();
    const skills = new SkillService(database);
    let dependencyResultId = "";
    let consumed = false;
    let fabricatedDependencyCandidateRejected = false;
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database,
      skills,
      assessmentMode: "advisory",
      compiledPlan: () => ({
        plan: async (task) => ({
          schema: "agentloop.outcomePlan/v2",
          shape: "fact_then_produce",
          goal: task.canonicalState.intent.userInput,
          selectedSkillIds: [],
          selectedSkillRoles: [],
          steps: [{
            id: "produce-result",
            objective: "Publish the exact first-step value.",
            dependencies: [],
            role: "fact_acquisition",
            skillIds: [],
            requiredCapabilities: ["conversation_delivery"],
            successCriteria: [{ id: "produced", description: "The value is published.", source: "planner" }],
          }, {
            id: "consume-result",
            objective: "Read and use the formal first-step result.",
            dependencies: ["produce-result"],
            role: "deliver",
            skillIds: [],
            requiredCapabilities: ["conversation_delivery"],
            successCriteria: [{ id: "consumed", description: "The published value is consumed.", source: "planner" }],
          }],
        }),
      }),
      assessorFactory: () => ({
        assess: async (input) => {
          if (input.step.id === "consume-result") {
            assert.equal(input.evidence.boundResultEvidence?.origin, "assessment_evidence");
            assert.equal(input.evidence.boundResultEvidence?.entries[0]?.windows[0]?.content, "first-step-value=42");
            assert.equal(input.evidence.toolCalls.some(call => call.toolName === "read_result"), false);
          }
          return ({
          id: `assessment-${input.step.id}${input.step.id === "consume-result" ? input.attempt : ""}`,
          planId: input.planId,
          stepId: input.step.id,
          attempt: input.attempt,
          assessmentProfile: input.assessmentProfile,
          assessmentMethod: "rule" as const,
          approved: !input.evidence.candidateOutput.includes("969"),
          criteria: input.step.successCriteria.map((criterion) => ({
            criterionId: criterion.id,
            satisfied: !input.evidence.candidateOutput.includes("969"),
            evidenceRefs: ["candidateOutput"],
          })),
          skills: [],
          evidenceDigest: input.step.id,
          feedback: "approved",
          createdAt: Date.now(),
        }); },
      }),
      modelFactory: () => ({
        limits: { contextWindowTokens: 64_000, maxOutputTokens: 4_096 },
        complete: async (request) => {
          const context = request.runtimeContext?.content ?? "";
          if (context.includes('"id":"produce-result"')) {
            return { content: "first-step-value=42", finishReason: "stop" as const, toolCalls: [] };
          }
          const prepared = /<bound_result_inputs source="runtime">\n([^\n]+)\n/u.exec(context);
          assert.ok(prepared, "Runtime supplies dependency content before the first model turn");
          const inputs = JSON.parse(prepared[1]!);
          dependencyResultId = inputs.entries[0].result.resultId;
          assert.equal(inputs.origin, "runtime_input");
          assert.equal(inputs.entries[0].windows[0].content, "first-step-value=42");
          const frame = readLoopStepFrame(context)!;
          assert.deepEqual(frame.currentDecisionView.currentGap.unreadResultRefs, []);
          assert.equal(Object.hasOwn(frame.currentDecisionView!, "nextAction"), false);
          if (!fabricatedDependencyCandidateRejected) {
            fabricatedDependencyCandidateRejected = true;
            return { content: "fabricated:first-step-value=969", finishReason: "stop" as const, toolCalls: [] };
          }
          consumed = true;
          return { content: "consumed:first-step-value=42", finishReason: "stop" as const, toolCalls: [] };
        },
      }),
      maxSteps: 3,
    });

    const run = await runs.execute(owner.user.id, "publish then consume one formal result");
    assert.equal(run.status, "completed");
    assert.equal(fabricatedDependencyCandidateRejected, true);
    assert.equal((await runs.events(owner.user.id, run.id)).some((event) =>
      event.type === "candidate.dependency_results_unread"
    ), false);
    assert.equal(consumed, true);
    const plan = await new PlanRepository(database).getByRun(run.id);
    const first = plan.steps.find((step) => step.id === "produce-result")!;
    const second = plan.steps.find((step) => step.id === "consume-result")!;
    assert.equal(first.evidence?.publishedResult?.ref.resultId, dependencyResultId);
    assert.equal(first.evidence?.publishedResult?.publication.assessmentRef, "assessment-produce-result");
    assert.ok(second.evidence?.publishedResult?.inputs.some((ref) => ref.resultId === dependencyResultId));
  } finally {
    await database.close();
  }
});

test("original command rows flow through assessed fact Result and ResultBinding into the delivery", async () => {
  const database = new AppDatabase(":memory:");
  const workspace = await fs.mkdtemp(join(tmpdir(), "command-facts-delivery-"));
  const rows = [{ month: "2026-01", amount: 2056259.64 }, { month: "2026-02", amount: 2533324.36 }];
  const stdout = JSON.stringify({ schema: "example.query/v1", rows, padding: "original-row-evidence ".repeat(200),
    evidenceReceipt: { schema: "agentloop.toolEvidenceReceipt/v1", evidenceKinds: { satisfied: ["source_summary", "record_counts"], caveated: [], failed: [] } } });
  const commandScript = `const result=${JSON.stringify({ ...JSON.parse(stdout), padding: "" })};result.padding="original-row-evidence ".repeat(200);process.stdout.write(JSON.stringify(result));`;
  try {
    const owner = testOwner();
    const scopes: string[] = [];
    let commandResultId = "";
    let dependencyResultId = "";
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database), workspaceRoot: workspace,
      computerExecutableAliases: { "trusted-node": process.execPath }, maxSteps: 5, assessmentMode: "advisory",
      compiledPlan: () => ({ async plan(task) { return {
        schema: "agentloop.outcomePlan/v2", shape: "fact_then_produce", goal: task.canonicalState.intent.userInput,
        selectedSkillIds: [], selectedSkillRoles: [], steps: [
          { id: "collect-months", role: "fact_acquisition", objective: "Publish the requested monthly facts for downstream consumption.",
            dependencies: [], skillIds: [], requiredCapabilities: ["workspace_artifact_write"],
            successCriteria: [{ id: "facts", description: "The reusable result contains both months and their amounts.", source: "planner" }] },
          { id: "deliver-months", role: "deliver", objective: "Read the bound fact Result and list the monthly amounts.",
            dependencies: ["collect-months"], skillIds: [], requiredCapabilities: ["conversation_delivery"],
            successCriteria: [{ id: "answer", description: "List both monthly amounts in the reply.", source: "planner" }] },
        ],
      }; } }),
      modelFactory: () => ({ limits: { contextWindowTokens: 64000, maxOutputTokens: 4096 }, async complete(request) {
        const context = request.runtimeContext?.content ?? "";
        if (request.phase === "assessment") {
          const view = JSON.parse(context.match(/<assessment_context source="server">\n([^\n]+)\n/)![1]!).resultContext;
          scopes.push(view.responsibility.scope);
          for (const row of rows) assert.ok(view.result.output.includes(String(row.amount)));
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "assess", name: "submit_review", arguments: {
            findings: [],
          } }] };
        }
        const read = request.messages.findLast(message => message.role === "tool" && message.name === "read_result");
        if (context.includes('"id":"collect-months"')) {
          if (read?.role === "tool") {
            const result = JSON.parse(read.content);
            assert.equal(result.sourceResultRef.resultId, commandResultId);
            assert.deepEqual(JSON.parse(result.content).rows, rows);
            return { content: `${JSON.stringify(rows)}\nSource Result: ${commandResultId}`, finishReason: "stop", toolCalls: [] };
          }
          const command = request.messages.findLast(message => message.role === "tool" && message.name === "computer_run_command");
          if (command?.role === "tool") {
            const result = JSON.parse(command.content.split("\n\n")[0]!);
            commandResultId = result.resultRef.resultId;
            assert.equal(result.schema, "agentloop.contextCommandResult/v1");
            return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "read-command", name: "read_result",
              arguments: { resultId: commandResultId, pointer: "/stdout" } }] };
          }
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "query", name: "computer_run_command",
            arguments: { command: "trusted-node", args: ["-e", commandScript], cwd: ".", timeoutMs: 2000 } }] };
        }
        if (read?.role === "tool") {
          const result = JSON.parse(read.content);
          assert.equal(result.sourceResultRef.resultId, dependencyResultId);
          return { content: `Monthly amounts: ${result.content}`, finishReason: "stop", toolCalls: [] };
        }
        const match = /"resultId":"(rr_[0-9a-f-]{36})"/.exec(context);
        assert.ok(match);
        dependencyResultId = match[1]!;
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "consume-facts", name: "read_result",
          arguments: { resultId: dependencyResultId } }] };
      } }),
    });
    const run = await runs.execute(owner.user.id, "Read the prepared monthly series and list each month's amount.");
    assert.equal(run.status, "completed", JSON.stringify((await runs.events(owner.user.id, run.id)).filter(event => /failed|rejected/.test(event.type))));
    assert.deepEqual(scopes, ["user_delivery"]);
    for (const row of rows) assert.ok(run.output?.includes(String(row.amount)));
    const plan = await new PlanRepository(database).getByRun(run.id);
    const facts = plan.steps.find(step => step.id === "collect-months")!.evidence!.publishedResult!;
    const delivery = plan.steps.find(step => step.id === "deliver-months")!.evidence!.publishedResult!;
    assert.equal(facts.ref.resultId, dependencyResultId);
    assert.ok(facts.inputs.some(ref => ref.resultId === commandResultId));
    assert.ok(delivery.inputs.some(ref => ref.resultId === facts.ref.resultId));
    const events = await runs.events(owner.user.id, run.id);
    const command = events.find(event => event.type === "tool.completed" && event.data.toolName === "computer_run_command")!;
    assert.equal(JSON.parse(command.data.result as string).stdout, stdout);
    assert.equal(events.filter(event => event.type === "tool.completed" && event.data.toolName === "computer_run_command").length, 1);
    assert.equal(events.some(event => event.type === "tool.completed" && ["computer_read_file", "computer_read_json"].includes(event.data.toolName as string)), false);
  } finally {
    await database.close();
    await fs.rm(workspace, { recursive: true, force: true });
  }
});

test("Step result publication accepts only Assessment-owned non-blocking caveats", async () => {
  const database = new AppDatabase(":memory:");
  try {
    await database.prepare(`
      INSERT INTO runs(id, owner_user_id, parent_run_id, depth, allow_dangerous_tools, status, input, created_at)
      VALUES ('step-result-publication-run', 'result-owner', NULL, 0, 0, 'running', 'publish assessed results', ?)
    `).run(Date.now());
    const plans = new PlanRepository(database);
    let plan = await plans.create(admitPlan({
      runId: "step-result-publication-run",
      canonicalState: createCanonicalRunState({
        runId: "step-result-publication-run",
        userInput: "publish assessed results",
        understanding: understandTask({ objective: "publish assessed results" }),
      }),
      proposal: {
        goal: "publish assessed results",
        selectedSkillIds: [],
        steps: [{
          id: "caveated",
          objective: "Publish with a non-blocking caveat.",
          dependencies: [],
          skillIds: [],
          requiredCapabilities: [],
          successCriteria: [{
            id: "quality",
            description: "Quality can be reported as unverified.",
            source: "planner",
            blocking: false,
          }],
        }, {
          id: "blocked",
          objective: "Do not publish a blocking rejection.",
          dependencies: [],
          skillIds: [],
          requiredCapabilities: [],
          successCriteria: [{
            id: "required",
            description: "Required result must be present.",
            source: "planner",
          }, {
            id: "optional-quality",
            description: "Optional quality signal may be unavailable.",
            source: "planner",
            blocking: false,
          }],
        }],
      },
      availableSkills: [],
      availableToolNames: new Set(), availableTools: registeredTestTools(new Set()),
    }));
    const committer = new StepResultCommitter(plans);

    plan = await plans.startStep(plan.id, "caveated");
    await plans.saveAssessment({
      evaluationContractDigest: plan.steps.find(step => step.id === "caveated")!.executionBinding.evaluationContract!.digest,
      id: "assessment-caveated",
      planId: plan.id,
      stepId: "caveated",
      attempt: 1,
      approved: false,
      criteria: [{
        criterionId: "quality",
        satisfied: false,
        status: "unverified",
        blocking: false,
        rationale: "The optional quality signal is unavailable.",
        evidenceRefs: [],
      }],
      skills: [],
      evidenceDigest: "caveated",
      feedback: "Publish with an explicit caveat.",
      createdAt: Date.now(),
    });
    const published = await committer.commit({
      runId: plan.runId,
      plan,
      step: plan.steps.find((step) => step.id === "caveated")!,
      evidence: { candidateOutput: "usable result", toolCalls: [], modelSteps: 1 },
    });
    assert.equal(published.result.publication.decision, "caveated");
    plan = published.plan;

    plan = await plans.startStep(plan.id, "blocked");
    await plans.saveAssessment({
      evaluationContractDigest: plan.steps.find(step => step.id === "blocked")!.executionBinding.evaluationContract!.digest,
      id: "assessment-blocked",
      planId: plan.id,
      stepId: "blocked",
      attempt: 1,
      approved: false,
      criteria: [{
        criterionId: "required",
        satisfied: false,
        status: "conflict",
        blocking: true,
        rationale: "The required result conflicts with evidence.",
        evidenceRefs: [],
      }, {
        criterionId: "optional-quality",
        satisfied: false,
        status: "unverified",
        blocking: false,
        rationale: "An optional signal is unavailable but cannot mask the blocking conflict.",
        evidenceRefs: [],
      }],
      skills: [],
      evidenceDigest: "blocked",
      feedback: "Blocking evidence conflict.",
      createdAt: Date.now(),
    });
    await assert.rejects(
      () => committer.commit({
        runId: plan.runId,
        plan,
        step: plan.steps.find((step) => step.id === "blocked")!,
        evidence: {
          candidateOutput: "must not publish",
          toolCalls: [],
          modelSteps: 1,
          completionCaveat: { reason: "unverified_quality", feedback: "Do not override Assessment." },
        },
      }),
      (error: unknown) => error instanceof AppError && error.code === "ASSESSMENT_ERROR",
    );
  } finally {
    await database.close();
  }
});

test("Step result publication is fenced once its Run is terminal", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const runId = "terminal-step-result-run";
    await database.prepare(`
      INSERT INTO runs(id, owner_user_id, parent_run_id, depth, allow_dangerous_tools, status, input, created_at)
      VALUES (?, 'result-owner', NULL, 0, 0, 'running', 'publish one result', ?)
    `).run(runId, Date.now());
    const plans = new PlanRepository(database);
    let plan = await plans.create(admitPlan({
      runId,
      canonicalState: createCanonicalRunState({
        runId,
        userInput: "publish one result",
        understanding: understandTask({ objective: "publish one result" }),
      }),
      proposal: {
        goal: "publish one result",
        selectedSkillIds: [],
        steps: [{
          id: "publish",
          objective: "Publish only while the Run is active.",
          dependencies: [],
          skillIds: [],
          requiredCapabilities: [],
          successCriteria: [{ id: "delivered", description: "A result is published.", source: "planner" }],
        }],
      },
      availableSkills: [],
      availableToolNames: new Set(), availableTools: registeredTestTools(new Set()),
    }));
    plan = await plans.startStep(plan.id, "publish");
    await plans.saveAssessment({
      evaluationContractDigest: plan.steps.find(step => step.id === "publish")!.executionBinding.evaluationContract!.digest,
      id: "terminal-step-assessment",
      planId: plan.id,
      stepId: "publish",
      attempt: 1,
      approved: true,
      criteria: [{ criterionId: "delivered", satisfied: true, evidenceRefs: ["candidate"] }],
      skills: [],
      evidenceDigest: "candidate",
      feedback: "approved",
      createdAt: Date.now(),
    });
    await database.prepare("UPDATE runs SET status = 'failed' WHERE id = ?").run(runId);

    await assert.rejects(
      () => new StepResultCommitter(plans).commit({
        runId,
        plan,
        step: plan.steps.find((step) => step.id === "publish")!,
        evidence: { candidateOutput: "must not publish", toolCalls: [], modelSteps: 1 },
      }),
      (error: unknown) => error instanceof AppError && error.code === "CONFLICT",
    );
    const persisted = await plans.get(plan.id);
    assert.equal(persisted.steps.find((step) => step.id === "publish")?.status, "running");
  } finally {
    await database.close();
  }
});

test("Result history views read exact old exchanges from the existing ledger within the owning Step and hide private reasoning", async () => {
  const database = new AppDatabase(":memory:");
  const historyRoot = await fs.mkdtemp(join(tmpdir(), "agentloop-history-arguments-"));
  try {
    const owner = await seedRun(database);
    const results = new RuntimeResultRepository(database);
    const actions = new RuntimeActionRepository(database);
    let anchor: RuntimeResultRef | undefined;
    await actions.execute({ runId, planId, stepId, kind: "tool_call",  deadlineMs: 1000,
      metadata: { toolCallId: "source-old", toolName: "inspect" },
      prepareResult: async (value, action) => {
        const result = createRuntimeResult({ kind: "tool", producer: { runId, planId, stepId, actionId: action.id,
          toolCallId: "source-old", toolName: "inspect" }, value, publication: { status: "committed" } });
        anchor = result.ref; return result;
      },
    }, async () => ({ rows: [{ population: "A", period: "2026", amount: 42 }], limitation: "B is unknown" }));
    const { RunRepository } = await import("../src/storage/repositories/run-repository.ts");
    const runs = new RunRepository(database);
    const identity = { runId, planId, stepId, viewId: "original-view", decisionBasisDigest: "basis", reducerVersion: "v1", eventWatermark: 1 };
    await runs.appendEvent(runId, { type: "assistant.committed", createdAt: 0, data: {
      executionHistoryBasis: { identity: { ...identity, stepId: "other-step" }, toolEffects: { inspect: "read" } },
      toolCalls: [{ id: "source-old", name: "inspect", arguments: {} }], content: "UNAUTHORIZED_REUSED_CALL" } });
    await runs.appendEvent(runId, { type: "tool.completed", createdAt: 0, data: { toolCallId: "source-old", toolName: "inspect",
      result: "UNAUTHORIZED_OTHER_STEP_RESULT", invocationStatus: "completed", operationStatus: "succeeded" } });
    await runs.appendEvent(runId, { type: "assistant.committed", createdAt: 1, data: { step: 1,
      content: "Compare the scope before delivery; preserve unknown B.", privateReasoningContent: "PRIVATE_REASONING_SENTINEL",
      executionHistoryBasis: { identity, toolEffects: { inspect: "read" } },
      toolCalls: [{ id: "source-old", name: "inspect", arguments: { population: "A", exactSelector: "revision-1" } }],
    } });
    await runs.appendEvent(runId, { type: "tool.completed", createdAt: 2, data: { toolCallId: "source-old", toolName: "inspect",
      result: '{"rows":[{"population":"A","period":"2026","amount":42}],"limitation":"B is unknown"}',
      resultRef: anchor, invocationStatus: "completed", operationStatus: "succeeded", isError: false } });
    await runs.appendEvent(runId, { type: "assistant.committed", createdAt: 3, data: { content: "OTHER_STEP_SENTINEL",
      executionHistoryBasis: { identity: { ...identity, stepId: "other-step" } }, toolCalls: [{ id: "other-call", name: "inspect", arguments: {} }] } });
    const tool = createResultTool(results);
    const context = { grant: createCapabilityGrant({ actorUserId: owner, runId, planId, stepId, depth: 0,
      allowedToolNames: ["read_result"], allowedSkillIds: [] }) };
    const index = await tool.execute(context, tool.parse({ resultId: anchor!.resultId, view: "step_history", pointer: "/entries", limit: 1 })) as any;
    assert.deepEqual(index.value, [{ toolCallId: "source-old", toolName: "inspect", assistantEventSeq: index.value[0].assistantEventSeq }]);
    const exact = await tool.execute(context, tool.parse({ resultId: anchor!.resultId, view: "producer_exchange", toolCallId: "source-old" })) as any;
    assert.match(exact.content, /Compare the scope before delivery/);
    assert.match(exact.content, /revision-1/);
    assert.match(exact.content, /B is unknown/);
    assert.doesNotMatch(exact.content, /PRIVATE_REASONING_SENTINEL|OTHER_STEP_SENTINEL|UNAUTHORIZED/);
    const body = await tool.execute(context, tool.parse({ resultId: anchor!.resultId, view: "producer_exchange", toolCallId: "source-old", pointer: "/outcome/result", characterOffset: 0, characterLimit: 12000 })) as any;
    assert.equal(JSON.parse(body.content).rows[0].amount, 42);
    await assert.rejects(() => tool.execute(context, tool.parse({ resultId: anchor!.resultId, view: "producer_exchange", toolCallId: "other-call" })), /history/);
    await assert.rejects(() => tool.execute({ grant: { ...context.grant, stepId: "other-step" } }, tool.parse({ resultId: anchor!.resultId, view: "step_history" })), /result/i);
    assert.equal(await results.readHistoryAuthorized({ resultId: anchor!.resultId, runId, planId, stepId, actorUserId: "wrong-owner" }), undefined);
    const restored = new RuntimeResultRepository(database);
    assert.deepEqual(await restored.readHistoryAuthorized({ resultId: anchor!.resultId, runId, planId, stepId }),
      await results.readHistoryAuthorized({ resultId: anchor!.resultId, runId, planId, stepId }));
    await runs.appendEvent(runId, { type: "assistant.committed", createdAt: 4, data: { executionHistoryBasis: {identity,toolEffects:{inspect:"write"}},
      toolCalls:[{id:"source-old",name:"inspect",arguments:{revision:2}}],content:"Later same-Step incarnation" } });
    await runs.appendEvent(runId, {type:"tool.completed",createdAt:5,data:{toolCallId:"source-old",toolName:"inspect",result:"partial write",invocationStatus:"completed",operationStatus:"failed"}});
    const ambiguous=await results.readHistoryAuthorized({resultId:anchor!.resultId,runId,planId,stepId,toolCallId:"source-old"}) as any;
    assert.match(ambiguous.gaps[0],/Ambiguous/);
    assert.equal(ambiguous.outcome,undefined);
    const original=await results.readHistoryAuthorized({resultId:anchor!.resultId,runId,planId,stepId,toolCallId:"source-old",assistantEventSeq:index.value[0].assistantEventSeq}) as any;
    assert.match(original.outcome.result,/amount/);
    const latest=await results.readHistoryAuthorized({resultId:anchor!.resultId,runId,planId,stepId,toolCallId:"source-old",assistantEventSeq:ambiguous.candidates[1].assistantEventSeq}) as any;
    assert.equal(latest.outcome.result,"partial write");
    assert.ok(latest.gaps.length,"failed writes retain unknown-effect warning");
    const argumentsValue={body:"EXACT_OLD_ARGUMENTS_".repeat(5000)};
    const projected=new ToolArgumentsReferenceStore(historyRoot).project(argumentsValue);
    assert.ok(projected.argumentsRef);
    await runs.appendEvent(runId,{type:"assistant.committed",createdAt:6,data:{executionHistoryBasis:{identity,toolEffects:{inspect:"read"}},
      toolCalls:[{id:"source-ref",name:"inspect",...projected}],content:"Original argument content is stored once"}});
    await runs.appendEvent(runId,{type:"tool.completed",createdAt:7,data:{toolCallId:"source-ref",toolName:"inspect",result:"observed",invocationStatus:"completed",operationStatus:"succeeded"}});
    const coreReader=createCoreTools({executor:new ComputerExecutor(historyRoot),results}).find(tool=>tool.name==="read_result")!;
    const scopedContext={grant:{...context.grant,workspaceRoot:join(historyRoot,"nested-conversation")}};
    const originalArguments=await coreReader.execute(scopedContext,coreReader.parse({resultId:anchor!.resultId,view:"producer_exchange",toolCallId:"source-ref",pointer:"/assistant/toolCall/arguments/body",characterLimit:19})) as any;
    assert.equal(originalArguments.content,"EXACT_OLD_ARGUMENTS");
    const missingResolver=await tool.execute(context,tool.parse({resultId:anchor!.resultId,view:"producer_exchange",toolCallId:"source-ref",pointer:"/gaps"})) as any;
    assert.match(missingResolver.value.join(" "),/resolver/);
  } finally { await database.close(); await fs.rm(historyRoot,{recursive:true,force:true}); }
});
