import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createResultTool } from "../src/tools/result-tool.ts";
import { boundedResultReadDiagnostic, resultReadFailureSelection } from "../src/tools/result-read-diagnostic.ts";
import { AppError } from "../src/shared/errors.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { runAgentLoop } from "../src/runtime/agent-loop.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";
import { ComputerExecutor } from "../src/computer/computer-executor.ts";
import { createComputerTools } from "../src/tools/computer-tools.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { RuntimeActionRepository } from "../src/runtime/runtime-action-repository.ts";
import { RuntimeResultRepository } from "../src/runtime/runtime-result-repository.ts";
import { createRuntimeResult } from "../src/runtime/runtime-result.ts";
import { reconstructRecoveryTranscript } from "../src/runtime/recovery-transcript.ts";
import { reconstructExecutionFailureGuardState, ExecutionFailureGuard } from "../src/runtime/execution-failure-guard.ts";
import { createRuntimeObservation } from "../src/runtime/observation-identity.ts";
import { materialProgressFromToolEvidence } from "../src/runtime/execution-progress.ts";
import { ContextAssembler } from "../src/runtime/context-assembler.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import { ModelRecoveryPlanner } from "../src/runtime/recovery-planning.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { TEST_MODEL_LIMITS, singleStepTestPlanner, approvingTestAssessor } from "./runtime-test-helpers.ts";

const resultId = "rr_12345678-1234-4234-8234-123456789abc";
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const grant = createCapabilityGrant({ actorUserId: "reader", runId: "read-run", planId: "read-plan", stepId: "read-step", depth: 0,
  allowedToolNames: ["read_result", "computer_read_file", "show_receipt", "private_error"], allowedSkillIds: [] });
const parse = (content: string) => JSON.parse(content.split("\n\n")[0]!);
function fixture(value: unknown) {
  const content = JSON.stringify(value);
  const tool = createResultTool({ readAuthorized: async () => ({ ref: { schema: "agentloop.resultRef/v1", resultId },
    kind: "tool", producer: {}, payload: { content, contentFormat: "json", sha256: sha(content), characters: content.length, bytes: Buffer.byteLength(content) } }) } as any);
  const read = (args: any) => tool.execute({ grant }, tool.parse({ resultId, ...args })) as Promise<any>;
  return { tool, read };
}
async function diagnosis(read: (args: any) => Promise<any>, args: any) {
  try { await read(args); assert.fail("expected a read error"); } catch (error) {
    assert.ok(error instanceof AppError); assert.equal(error.code, "BAD_REQUEST");
    return boundedResultReadDiagnostic(error.details)!;
  }
}

test("single oversized item preserves original indices and exposes sized structural choices plus a content window", async () => {
  const exact = "原文😀\n\\\"".repeat(4200);
  const { read } = fixture({ layers: [0, 1, { "nested/~": [{ marker: "small", "q/~": exact }] }] });
  const first = await diagnosis(read, { pointer: "/layers", offset: 2, limit: 100 });
  const smaller = await diagnosis(read, { pointer: "/layers", offset: 2, limit: 1 });
  assert.equal(first.reason, "array_item_too_large");
  assert.equal(first.blockingPointer, "/layers/2");
  assert.match(first.repair!, /reducing limit cannot split/);
  assert.deepEqual(resultReadFailureSelection(first), resultReadFailureSelection(smaller));
  assert.deepEqual(first.childPointers, ["/layers/2"]);
  assert.equal(first.suggestedRead!.arguments.pointer, "/layers/2/nested~1~0/0/q~1~0");
  const object = await diagnosis(read, { pointer: "/layers/2/nested~1~0/0" });
  assert.deepEqual(object.children!.map(c => c.selectedType), ["string", "string"]);
  assert.ok(object.children![0]!.selectedCharacters > object.children![1]!.selectedCharacters);
  let next: any = first.suggestedRead, observed = "", pages = 0;
  while (next) { const page = await read(next.arguments); observed += page.content; next = page.nextRead; pages++; }
  assert.equal(observed, exact); assert.ok(pages > 1);
});

test("an array limit fits whole records from the requested offset and continues without a failed turn", async () => {
  const rows = Array.from({ length: 8 }, (_, i) => ({ i, value: "值".repeat(3200) }));
  const { read } = fixture({ rows });
  const page = await read({ pointer: "/rows", offset: 2, limit: 5 });
  assert.equal(page.returnedItems, 3);
  assert.deepEqual(page.value, rows.slice(2, 5));
  assert.equal(page.nextRead.arguments.offset, 5);
  assert.equal(page.toolOutput.content.completeness, "partial");
  const last = await read(page.nextRead.arguments);
  assert.deepEqual(last.value, rows.slice(5));
  assert.equal(last.nextRead, null);
  assert.equal(last.toolOutput.content.completeness, "partial");
});

test("a later oversized record does not discard a valid prefix or skip the blocking item", async () => {
  const { read } = fixture({ rows: [false, null, 0, { body: "x".repeat(13000) }, "end"] });
  const page = await read({ pointer: "/rows", limit: 5 });
  assert.deepEqual(page.value, [false, null, 0]);
  const diagnostic = await diagnosis(read, page.nextRead.arguments);
  assert.equal(diagnostic.blockingPointer, "/rows/3");
  assert.equal(diagnostic.suggestedRead!.arguments.pointer, "/rows/3/body");
});

test("missing, null, false, zero, empty text and array are distinct; JSON string is never implicitly decoded", async () => {
  const { read } = fixture({ nil: null, flag: false, n: 0, text: "", list: [], encoded: JSON.stringify({ inner: 3 }) });
  for (const [key, expected] of Object.entries({ nil: null, flag: false, n: 0, list: [] })) assert.deepEqual((await read({ pointer: `/${key}` })).value, expected);
  assert.equal((await read({ pointer: "/text" })).content, "");
  const absent = await diagnosis(read, { pointer: "/missing" }); assert.equal(absent.selectedType, "missing");
  assert.equal((await read({ pointer: "/encoded" })).content, '{"inner":3}');
  await assert.rejects(() => read({ pointer: "/encoded/inner" }), /pointer does not exist/);
});

test("diagnostic allowlist bounds nested fields and cannot publish credentials or arbitrary tool/file calls", () => {
  const diagnostic = boundedResultReadDiagnostic({ schema: "agentloop.resultReadDiagnostic/v1", resultId,
    version: "a".repeat(64), pointer: "/selected", privateToken: "SECRET", stack: "SECRET",
    children: [{ pointer: "/selected/a", selectedType: "string", selectedCharacters: 30000, privateToken: "SECRET" }],
    suggestedRead: { name: "read_result", arguments: { resultId, pointer: "/selected/a", characterLimit: 5000, privateToken: "SECRET", path: "/secret" } }, recoverableRead: true });
  assert.ok(!JSON.stringify(diagnostic).includes("SECRET")); assert.ok(!JSON.stringify(diagnostic).includes("/secret"));
  assert.equal(diagnostic!.suggestedRead!.arguments.characterLimit, 5000);
  const invalid = boundedResultReadDiagnostic({ ...diagnostic, suggestedRead: { name: "computer_read_file", arguments: { path: "/secret" } } });
  assert.equal(invalid!.suggestedRead, undefined); assert.equal(invalid!.recoverableRead, false);
  const large = boundedResultReadDiagnostic({ ...diagnostic, childPointers: Array(16).fill("/" + "x".repeat(1999)),
    children: Array(16).fill({ pointer: "/" + "x".repeat(1999), selectedType: "string", selectedCharacters: 3 }) });
  assert.ok(JSON.stringify(large).length <= 20000);
});

async function persisted(value: unknown) {
  const database = new AppDatabase(":memory:");
  await database.prepare("INSERT INTO runs(id,owner_user_id,depth,allow_dangerous_tools,status,input,created_at) VALUES (?,?,0,0,'running','inspect',?)").run(grant.runId, grant.actorUserId, Date.now());
  await database.prepare("INSERT INTO plans(id,run_id,version,goal,selected_skill_ids_json,input_bindings_json,status,created_at,updated_at) VALUES (?,?,1,'inspect','[]','[]','running',?,?)").run(grant.planId, grant.runId, Date.now(), Date.now());
  let ref: any;
  await new RuntimeActionRepository(database).execute({ runId: grant.runId, planId: grant.planId!, stepId: grant.stepId!, kind: "tool_call",  deadlineMs: 1000,
    metadata: { toolCallId: "produce", toolName: "show_receipt" }, prepareResult: async (value, action) => {
      const result = createRuntimeResult({ kind: "tool", producer: { runId: grant.runId, planId: grant.planId!, stepId: grant.stepId!, actionId: action.id, toolCallId: "produce", toolName: "show_receipt" }, value, publication: { status: "committed" } });
      ref = result.ref; return result;
    } }, async () => value);
  return { database, ref, repository: new RuntimeResultRepository(database) };
}

for (const layout of ["stable-prefix-v1", "history-prefix-v1"] as const) test(`tool failure -> actual next model input -> correction -> exact saved evidence/working set/recovery/wire: ${layout}`, async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "result-read-chain-"));
  const rows = Array.from({ length: 137 }, (_, i) => ({ i, value: i % 2 ? null : 0, ok: false, label: "源值😀" }));
  const file = JSON.stringify({ result_facts: { complete: true }, dataset: { rows } });
  await fs.writeFile(join(root, "evidence.json"), file);
  const next_read = { name: "computer_read_file", arguments: { path: "evidence.json", expectedSha256: sha(file), select: { kind: "json", queries: [{ pointer: "/dataset/rows", itemCount: 50 }] } } };
  const receipt = { content_complete: false, row_count: rows.length, next_read, note: "neutral evidence description 😀".repeat(550) };
  const value = { schema: "agentloop.mcpToolResult/v1", content: [{ type: "text", text: JSON.stringify(receipt) }], raw: { structuredContent: receipt, content: [{ type: "text", text: JSON.stringify(receipt) }] } };
  const { database, ref, repository } = await persisted(value);
  const reader = createResultTool(repository);
  // Unexpected private AppError data is supplied at the actual error boundary.
  const securedReader = { ...reader, execute: async (context: any, input: any) => {
    try { return await reader.execute(context, input); } catch (error) {
      if (error instanceof AppError) throw new AppError(error.code, error.message, error.status, { ...error.details, privateToken: "HOST_SECRET", hostConfig: { secret: "HOST_SECRET" } });
      throw error;
    }
  } };
  const events: any[] = [{ seq: 1, type: "plan.step.started", data: { stepId: grant.stepId } }];
  let turn = 0, text = "", pageCount = 0, sawDiagnostic = false, sawWorkingSet = false, repeatRequested = false, repeatedFeedback = false;
  const actual: unknown[] = [], requests: any[] = [];
  const call = (args: any) => ({ content: "", finishReason: "tool_calls", toolCalls: [{ id: `call-${turn}`, name: "read_result", arguments: { resultId: ref.resultId, ...args } }] });
  try {
    const result = await runAgentLoop({ runId: grant.runId, grant, promptLayout: layout, maxSteps: 20, systemPrompt: "Use exact saved evidence; preserve unresolved scope.", input: "Consume all saved records without acquiring again.",
      tools: new ToolRegistry([securedReader, ...createComputerTools(new ComputerExecutor(root)), {
        name: "show_receipt", description: "Existing producer receipt", effect: "read", executionMode: "serial", publishesRuntimeResult: false,
        inputSchema: { type: "object" }, parse: (x: any) => x, execute: async () => ({ ...value, resultRef: ref }),
      } as any]), emit: event => { events.push({ ...event, seq: events.length + 1 }); },
      model: { limits: TEST_MODEL_LIMITS, complete: async request => {
        requests.push(request); turn++;
        if (turn === 1) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "producer", name: "show_receipt", arguments: {} }] };
        const message = request.messages.filter(m => m.role === "tool").at(-1)!;
        const body = parse(message.content);
        if (turn === 2) {
          assert.ok(JSON.stringify(request).includes(sha(file)), "producer pinned navigation reaches model");
          assert.ok(JSON.stringify(request).includes("next_read"));
          return call({ pointer: "/dataset/rows" });
        }
        if (turn === 3) { assert.equal(body.resultReadDiagnostic.selectedType, "missing"); return call({ pointer: "/content", limit: 100 }); }
        if (message.isError) {
          const diagnostic = body.resultReadDiagnostic;
          assert.equal(diagnostic.reason, "array_item_too_large");
          assert.equal(diagnostic.suggestedRead.arguments.pointer, "/content/0/text");
          assert.equal(diagnostic.resultId, ref.resultId);
          assert.ok(!JSON.stringify(request).includes("HOST_SECRET"));
          assert.ok(JSON.stringify(request.runtimeContext).includes("recentResultReadDiagnostics"));
          sawDiagnostic = true; sawWorkingSet = true;
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `call-${turn}`, ...diagnostic.suggestedRead }] };
        }
        if (body.schema === "agentloop.resultRead/v1") {
          if (repeatRequested) {
            assert.ok(request.runtimeContext!.content.includes("The latest calls published the same scoped observations"));
            assert.ok(request.tools.some(tool => tool.name === "computer_read_file"), "bounded authorized file continuation remains available during convergence");
            assert.ok(request.runtimeContext!.content.includes("correctionObserved"));
            repeatedFeedback = true;
            return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `call-${turn}`, ...receipt.next_read }] };
          }
          text += body.content;
          if (body.nextRead) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `call-${turn}`, ...body.nextRead }] };
          assert.deepEqual(JSON.parse(text), receipt);
          repeatRequested = true;
          return call({ pointer: "/content/0/text", characterOffset: 0, characterLimit: 12000 });
        }
        const query = body.queries[0]; actual.push(...query.value); pageCount++;
        assert.equal(body.sha256, sha(file));
        if (query.nextRead) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `call-${turn}`, ...query.nextRead }] };
        assert.deepEqual(actual, rows);
        assert.ok(request.runtimeContext!.content.includes('"sourceCovered":true'));
        return { content: "Saved records consumed; business interpretation remains unverified.", finishReason: "stop", toolCalls: [] };
      } },
    });
    assert.equal(sawDiagnostic, true); assert.equal(sawWorkingSet, true); assert.equal(repeatedFeedback, true); assert.equal(pageCount, 3);
    assert.deepEqual(actual, rows);
    assert.equal(result.toolEvidence.filter(e => e.isError).length, 2);
    const failed = events.filter(e => e.type === "tool.failed");
    assert.ok(failed.every(e => e.data.resultReadDiagnostic)); assert.ok(!JSON.stringify(events).includes("HOST_SECRET"));
    assert.equal(events.filter(e => e.type === "execution.failure_observed").length, 2);
    const transcript = reconstructRecoveryTranscript({ userInput: "consume evidence", stepId: grant.stepId!, events: JSON.parse(JSON.stringify(events)) });
    assert.ok(transcript.toolEvidence.some(e => e.isError && e.result.includes("array_item_too_large")));
    const assembler = new ContextAssembler({ runId: grant.runId, systemPrompt: "Preserve evidence", runtimeContext: { phase: "execution", content: "current" },
      model: { limits: TEST_MODEL_LIMITS, complete: async () => { throw Error("unused"); } }, decisionEvents: () => transcript.workProductEvents! });
    const assembled = await assembler.assemble(transcript.messages, []);
    assert.ok(JSON.stringify(assembled.runtimeContext).includes("recentResultReadDiagnostics"));
    assert.ok(JSON.stringify(assembled.runtimeContext).includes('sourceCovered'));
    // Rehydrated runtime input survives native SDK and transport encoding in both protocols.
    for (const Adapter of [OpenAICompatibleModel, ResponsesModel]) {
      let wire: any; const previousFetch = globalThis.fetch;
      globalThis.fetch = async (_url, init) => { wire = JSON.parse(String(init!.body)); return new Response(JSON.stringify(Adapter === ResponsesModel
        ? { status: "completed", output_text: "fixture" } : { choices: [{ finish_reason: "stop", message: { content: "fixture" } }] }), { headers: { "content-type": "application/json" } }); };
      try {
        await new Adapter({ baseUrl: "https://neutral.test/v1", apiKey: "fixture", model: "neutral", contextWindowTokens: TEST_MODEL_LIMITS.contextWindowTokens, maxOutputTokens: 4096, maxAttempts: 1, promptLayout: layout })
          .complete({ ...requests[3], tools: [] });
      } finally { globalThis.fetch = previousFetch; }
      const encoded = JSON.stringify(wire); assert.ok(encoded.includes("resultReadDiagnostic")); assert.ok(encoded.includes("array_item_too_large"));
      assert.ok(encoded.includes("/content/0/text")); assert.ok(!encoded.includes("HOST_SECRET")); assert.equal(wire.promptLayout, undefined);
      if (layout === "history-prefix-v1") assert.ok(["system", "developer"].includes((wire.messages ?? wire.input).at(-1).role));
    }
    const state = createCanonicalRunState({ runId: grant.runId, userInput: "Consume saved evidence", understanding: understandTask({ objective: "Consume saved evidence" }) });
    let recoverySaw = false;
    await new ModelRecoveryPlanner({ limits: TEST_MODEL_LIMITS, complete: async request => {
      const payload = JSON.parse(request.runtimeContext!.content);
      assert.equal(payload.decisionWorkingSet, undefined, "Read diagnostics remain in authorized execution history");
      assert.equal(payload.currentGoal.originalUserInput, undefined);
      assert.ok(request.messages.some(message => message.role === "user" && message.content === state.intent.userInput));
      assert.match(payload.instruction, /No admitted Plan/);
      recoverySaw = true;
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "stop", name: "submit_recovery_decision", arguments: { decision: "fail", rationale: "Read completeness does not establish task interpretation.", evidenceRefs: [] } }] };
    } }).decide({ runId: grant.runId, userInput: state.intent.userInput, canonicalState: state, events, userResponses: [], action: { id: "repair", revision: 1, stepId: grant.stepId, metadata: {} } as any });
    assert.equal(recoverySaw, true);
    // Authorization stays in the repository and file executor, before any diagnostic.
    for (const denied of [{ actorUserId: "other" }, { runId: "other" }, { stepId: "other" }]) {
      await assert.rejects(() => reader.execute({ grant: { ...grant, ...denied } }, reader.parse({ resultId: ref.resultId, pointer: "/content" })), /not found/);
    }
    await fs.writeFile(join(root, "evidence.json"), JSON.stringify({ dataset: { rows: [] } }));
    const fileReader = createComputerTools(new ComputerExecutor(root)).find(t => t.name === "computer_read_file")!;
    await assert.rejects(() => fileReader.execute({ grant }, fileReader.parse(next_read.arguments)), /version|SHA|changed|sha256/iu);
  } finally { await database.close(); await fs.rm(root, { recursive: true, force: true }); }
});

for (const mode of ["repeat", "mixed", "version", "resume"] as const) test(`recoverable reads participate in existing bounded recovery with ${mode}`, async () => {
  let payload = { content: [{ marker: "small", body: "x".repeat(19000) }] };
  const { tool } = fixture(payload);
  let turns = 0; let feedback = false;
  const events: any[] = [{ seq: 1, type: "plan.step.started", data: { stepId: grant.stepId } }];
  const tools = new ToolRegistry([tool]);
  const options: any = { runId: grant.runId, grant, maxSteps: 12, systemPrompt: "Read saved evidence", input: "Read all required evidence",
    tools, emit: (e: any) => { events.push({ ...e, seq: events.length + 1 }); },
    model: { limits: TEST_MODEL_LIMITS, complete: async (request: any) => {
      turns++;
      if (turns > 2) feedback ||= JSON.stringify(request.runtimeContext).includes("runtime_execution_failure_guard");
      if (mode === "mixed" && turns > 7 || mode === "version" && turns > 5) return { content: "Distinct content remains available", finishReason: "stop", toolCalls: [] };
      const calls = [{ id: `bad-${mode}-${turns}`, name: "read_result", arguments: { resultId, pointer: "/content", limit: turns % 2 ? 100 : 1 } }];
      if (mode === "mixed") calls.push({ id: `good-${turns}`, name: "read_result", arguments: { resultId, pointer: "/content/0/body", characterOffset: turns * 10, characterLimit: 10 } } as any);
      return { content: "", finishReason: "tool_calls", toolCalls: calls };
    } } };
  if (mode === "version") {
    let version = 0;
    const changing = createResultTool({ readAuthorized: async () => {
      const content = JSON.stringify(payload); return { kind: "tool", ref: { schema: "agentloop.resultRef/v1", resultId }, producer: {},
        payload: { content, contentFormat: "json", sha256: sha(content + version++), characters: content.length, bytes: content.length } };
    } } as any);
    options.tools = new ToolRegistry([changing]);
  }
  if (mode === "resume") {
    // Capture three no-progress failures, then reconstruct after history compression.
    const stop = new Error("checkpoint");
    const originalComplete = options.model.complete;
    options.model.complete = (request: any) => turns === 3 ? Promise.reject(stop) : originalComplete(request);
    await assert.rejects(() => runAgentLoop(options), error => error === stop);
    const transcript = reconstructRecoveryTranscript({ userInput: options.input, stepId: grant.stepId!, events });
    const summary = ["## Goal\nRead existing saved evidence.", "## Constraints & Preferences\nDo not reacquire the source.",
      "## Progress\nThree reads failed; no content was consumed.", "## Evidence\nExact diagnostics and producer navigation remain in the ledger.",
      "## Next Steps\nApply a bounded correction or retain the gap.", "## Critical Context\nThe evidence remains unread; failure is not task completion."].join("\n\n");
    const canonical = [...transcript.messages, { role: "assistant", content: "Required content remains unread. ".repeat(300) }];
    const assembler = new ContextAssembler({ runId: grant.runId, systemPrompt: "Read saved evidence", runtimeContext: { phase: "execution", content: "current" },
      policy: { preserveRecentTokens: 1, pruneProtectTokens: 1 }, decisionEvents: () => transcript.workProductEvents!,
      model: { limits: TEST_MODEL_LIMITS, complete: async () => ({ content: summary, finishReason: "stop", toolCalls: [] }) },
      emit: e => { events.push({ ...e, seq: events.length + 1 }); } });
    assert.equal(await assembler.forceCompactForCompletionRepair(canonical as any, []), true);
    const compressed = await assembler.assemble(canonical as any, []);
    assert.ok(compressed.runtimeContext.content.includes("recentResultReadDiagnostics"));
    assert.ok(events.some(e => e.type === "context.compacted"));
    options.initialMessages = compressed.messages; options.initialToolEvidence = transcript.toolEvidence;
    options.initialWorkProductEvents = transcript.workProductEvents;
    options.initialExecutionFailureGuardState = reconstructExecutionFailureGuardState(events);
    options.model.complete = originalComplete;
  }
  if (mode === "mixed" || mode === "version") {
    const result = await runAgentLoop(options); assert.equal(result.toolEvidence.filter((e: any) => e.failurePhase === "runtime").length, 0);
  } else {
    await assert.rejects(() => runAgentLoop(options), (error: any) => error.details?.reason === "execution_failure_circuit_open");
    assert.ok(turns <= 7, `bounded existing recovery after ${turns} turns`); assert.equal(feedback, true);
    assert.equal(events.filter(e => e.type === "execution.failure_observed").length, 6);
    const fingerprints = events.filter(e => e.type === "execution.failure_observed").map(e => e.data.operationFingerprint);
    assert.equal(new Set(fingerprints).size, 1, "ineffective limit edits cannot manufacture progress");
  }
});

test("legitimate reread adds no progress, different successful window does, and snapshot restoration keeps failure scopes", () => {
  const evidence = (offset: number) => {
    const body = { schema: "agentloop.resultRead/v1", sourceResultRef: { resultId }, source: { version: "a".repeat(64), view: "result" }, pointer: "/text", characterOffset: offset, content: "exact" };
    const runtimeObservation = createRuntimeObservation({ capability: "read_result", recipeVersion: "test", implementationVersion: "1", arguments: { characterOffset: offset }, dependencies: [], sourceScope: { resultId, version: "a".repeat(64) } }, body, [{ pointer: "/content", role: "value" }]);
    return { toolName: "read_result", toolCallId: `read-${offset}`, isError: false, invocationStatus: "completed", operationStatus: "succeeded", runtimeObservation, result: JSON.stringify({ ...body, runtimeObservation }) } as any;
  };
  const item = evidence(0);
  assert.equal(materialProgressFromToolEvidence(item), true); assert.equal(materialProgressFromToolEvidence(item, [item]), false);
  const next = evidence(5);
  assert.equal(materialProgressFromToolEvidence(next, [item]), true);
  const guard = new ExecutionFailureGuard();
  const error: any = { toolName: "read_result", stepId: "step", args: { resultId, pointer: "/value", version: "a" }, recoverableRead: true, operationStatus: "unknown", failurePhase: "execute" };
  guard.observe({ ...error, toolCallId: "one" });
  guard.observe({ ...error, args: { ...error.args, pointer: "/different" }, toolCallId: "other" });
  const restored = new ExecutionFailureGuard({ state: guard.snapshot });
  const second = restored.observe({ ...error, toolCallId: "two" });
  assert.equal(second.summary.totalFailures, 2); assert.equal(second.decision === "require_strategy_change", true);
});


test("RunService routes stalled reads into existing review/recovery with exact diagnostics and no false completion", async () => {
  const database = new AppDatabase(":memory:");
  const root = await fs.mkdtemp(join(tmpdir(), "result-read-service-"));
  let ref: any, calls = 0, recoveries = 0;
  try {
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, workspaceRoot: root, skills: new SkillService(database), maxSteps: 15,
      assessmentMode: "advisory", compiledPlan: singleStepTestPlanner,
      tools: [{ name: "produce_saved", description: "Produce saved neutral receipt", inputSchema: { type: "object" }, effect: "read", executionMode: "serial", replaySafe: true,
        parse: x => x, execute: async () => ({ content: [{ marker: "short", body: "long exact content".repeat(2000) }] }) }],
      assessorFactory: () => ({ assess: async input => {
        const assessment = await approvingTestAssessor().assess(input);
        return { ...assessment, approved: false, feedback: "The required saved content is still unread.",
          criteria: assessment.criteria.map(c => ({ ...c, satisfied: false })),
          failedBoundary: { stepId: input.step.id, suggestedRepairShape: "revise_plan", missingEvidenceKinds: [], violatedSkillRequirements: [], reusableEvidenceRefs: [] } };
      } }),
      recoveryPlannerFactory: () => ({ decide: async input => {
        recoveries++;
        assert.ok(JSON.stringify(input.events).includes("resultReadDiagnostic"));
        assert.ok(JSON.stringify(input.events).includes("array_item_too_large"));
        return { decision: "fail", rationale: "Content remains unread; no source reacquisition is authorized.", evidenceRefs: [] } as any;
      } }),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        calls++;
        if (!ref) {
          const producer = request.messages.find(m => m.role === "tool" && m.name === "produce_saved");
          if (producer) ref = { resultId: producer.content.match(/rr_[a-f0-9-]{36}/u)?.[0] };
        }
        if (calls === 1) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "produce", name: "produce_saved", arguments: {} }] };
        if (request.toolChoice?.type === "function" || calls > 7) return { content: "The saved content is still unread.", finishReason: "stop", toolCalls: [] };
        assert.ok(ref);
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `read-${calls}`, name: "read_result", arguments: { resultId: ref.resultId, pointer: "/content", limit: calls % 2 ? 100 : 1 } }] };
      } }),
    });
    const run = await runs.execute("reader", "Consume all saved evidence before answering.");
    const events = await runs.events("reader", run.id);
    assert.equal(run.status, "failed"); assert.equal(recoveries, 1);
    assert.ok(events.some(e => e.type.startsWith("recovery.")));
    assert.equal(events.filter(e => e.type === "execution.failure_observed").length, 6);
    assert.equal(events.filter(e => e.type === "tool.completed" && e.data.toolName === "produce_saved").length, 1);
  } finally { await database.close(); await fs.rm(root, { recursive: true, force: true }); }
});
