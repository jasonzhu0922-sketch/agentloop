import { conversationDecisionResponse } from "./runtime-test-helpers.ts";
import { testPlanner } from "./fixtures/in-memory-decisions.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import { registeredTestTools } from "./registered-runtime-tools.ts";
import { planningCapabilitiesFromTools } from "../src/planning/step-execution-binding.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { AppDatabase } from "../src/storage/database.ts";
import { FileRuntimeArchiveStore } from "../src/storage/runtime-record-maintenance.ts";
import { runtimePersistence } from "../src/storage/runtime-records.ts";
import { registeredArtifactRef } from "../src/runtime/artifact-reference.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { GraphDecisionRuntime, compilePlanDraft } from "../src/planning/planner.ts";
import { admitPlan } from "../src/planning/admission.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { TEST_MODEL_LIMITS, approvingTestAssessor } from "./runtime-test-helpers.ts";
import type { ModelInvocation, ModelResponse } from "../src/runtime/contracts.ts";
import type { TaskSpec } from "../src/planning/contracts.ts";
import type { PlanDraftV2 } from "../src/planning/plan-draft.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import { RedisRuntimeRecords } from "../src/storage/redis-runtime-records.ts";
import { RuntimeRedisClient } from "../src/storage/runtime-redis-client.ts";
import { acceptedHumanLoopUserTexts, type RuntimeHumanLoopAnswer } from "../src/runtime/user-authority.ts";
import { contextNeedsForSections, contextSourcesForSections } from "../src/runtime/context-presentation.ts";

let callId = 0;
const call = (name: string, args: unknown): ModelResponse => ({ content: "", finishReason: "tool_calls",
  toolCalls: [{ id: `call-${++callId}`, name, arguments: args }] });

for (const valueType of ["date", "date_range"]) test("required time uses a durable HIL form before work: " + valueType, async t => {
  const database = new AppDatabase(":memory:");
  let calls = 0;
  const runs = new RunService({ decisions: testDecisions, database, skills: new SkillService(database), assessmentMode: "auto_approve",
    timeZone: "Asia/Shanghai", modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      if (++calls === 1) return conversationDecisionResponse(request, call("submit_first_decision", { subject: "出行时间", question: "请确认行程日期。",
        rationale: "行程按指定日期安排。", responseFormat: { valueType } }));
      assert.ok(!request.tools.some(tool => tool.name === "resolve_temporal_scope"));
      if (calls === 2) {
        assert.match(request.runtimeContext!.content, /2027-01-15/);
        if (valueType === "date_range") assert.match(request.runtimeContext!.content, /2027-01-16/);
        return call("resolve_conversation_turn", { mode: "reply", effectiveGoal: "写出行程日期", taskIntent: { fileRequests: [] },
          userConstraints: [{ op: "add", id: "u1" }] });
      }
      return { content: valueType === "date" ? "2027-01-15" : "2027-01-15 至 2027-01-16", finishReason: "stop", toolCalls: [] };
    } }) });
  t.after(async () => { await runs.closeRunEvents(); await database.close(); });
  const run = await runs.executeConversation("owner", "先问我出行时间，确认后再写出行程日期");
  const question = await runs.currentHumanLoop("owner", run.id);
  assert.ok(question?.responseSchema.type === "form");
  assert.deepEqual(question.responseSchema.fields.map(f => f.valueType), valueType === "date" ? ["date"] : ["date", "date"]);
  assert.equal(calls, 1);
  assert.equal(question.planId, undefined);
  const events = await runs.events("owner", run.id);
  assert.ok(events.some(e => e.type === "run.waiting_user" && e.data.phase === "intent" && e.data.request));
  assert.ok(!events.some(e => e.type === "tool.completed" || e.type === "conversation.turn.resolved"));
  const answer = (date: string) => runs.respondHumanLoop("owner", run.id, question.id,
    valueType === "date" ? { answer: date } : { startDate: "2027-01-15", endDate: date }, question.revision);
  await assert.rejects(answer("2027-02-29"), /有效日期/);
  if (valueType === "date_range") await assert.rejects(answer("2027-01-01"), /结束日期/);
  await answer(valueType === "date" ? "2027-01-15" : "2027-01-16");
  await runs.whenRunIdle(run.id);
  const done = await runs.get("owner", run.id);
  assert.equal(done.status, "completed");
  assert.match(done.output!, /2027-01-15/);
  assert.equal(await runs.currentHumanLoop("owner", run.id), undefined);
});

test("accepted HIL literals ground resumed intent without promoting file references or question premises", async t => {
  const database = new AppDatabase(':memory:');
  const answer: RuntimeHumanLoopAnswer = { responseId: 'answer', requestId: 'question', requestRevision: 1, createdAt: 1,
    eventSeq: 1, origin: 'planner', resumeMode: 'recovery_review', question: { kind: 'input', title: 'Scope',
      prompt: 'Unverified question premise: 2030', responseType: 'form', fields: [
        { id: 'scope', label: 'Scope', valueType: 'text', required: true },
        { id: 'files', label: 'Files', valueType: 'source_files', required: false },
      ] }, value: { scope: '2026年11月', files: ['2031'] } };
  assert.deepEqual(acceptedHumanLoopUserTexts([answer]), ['2026年11月']);
  let resolverCalls = 0;
  const runs = new RunService({ decisions: testDecisions, database, skills: new SkillService(database), assessorFactory: approvingTestAssessor, modelFactory: () => ({ limits: TEST_MODEL_LIMITS,
    complete: async request => {
      if (request.tools.some(tool => tool.name === 'submit_first_decision' || tool.name === 'resolve_conversation_turn')) {
        if (++resolverCalls === 1) {
          const tools = request.tools.map(tool => tool.name);
          assert.ok(!tools.includes("request_planning_input"));
          const first = request.tools.find(tool => tool.name === "submit_first_decision");
          const schema = first ? (first.inputSchema as any).oneOf.find((branch: any) => branch.title === "clarification")
            : request.tools.find(tool => tool.name === "clarify_goal")!.inputSchema;
          assert.deepEqual(first ? Object.keys(schema.properties) : Object.keys(schema.properties as object), ["additionalMaterialQuote", "subject", "question", "rationale", "responseFormat"]);
          assert.ok(!schema.required.includes("additionalMaterialQuote"));
          return call(first?.name ?? "clarify_goal", { subject: "时间范围", question: "请指定本次说明适用的时间范围。", rationale: "用户尚未确定这项范围。" });
        }
        assert.ok(request.runtimeContext!.content.includes('2026年11月'));
        return call('resolve_conversation_turn', { mode: 'reply', relation: 'new_goal', inputs: [],
          effectiveGoal: '按2026年11月的范围说明概念，保留用户指定范围。', evidenceStrategy: 'none',
          userConstraints: [{ op: "add", id: "u2" }],
          memoryAction: 'none', memoryIntents: [], requiredCapabilityReferences: [],
          taskIntent: { fileRequests: [], operation: 'answer' } });
      }
      return { content: '这次概念说明适用用户指定的2026年11月范围。', finishReason: 'stop', toolCalls: [] };
    } }) });
  t.after(async () => { await runs.closeRunEvents(); await database.close(); });
  const run = await runs.executeConversation('owner', '请按我指定的范围说明这个概念。');
  const pending = await runs.currentHumanLoop('owner', run.id); assert.ok(pending);
  await runs.respondHumanLoop('owner', run.id, pending.id, { answer: '2026年11月' }, pending.revision);
  for (let i = 0; i < 100 && (await runs.get('owner', run.id)).status === 'running'; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal((await runs.get('owner', run.id)).status, 'completed', JSON.stringify((await runs.events('owner', run.id))
    .filter(event => /failed|rejected/.test(event.type)).map(event => ({ type: event.type, code: event.data.code, message: event.data.message, feedback: event.data.feedback }))));
  assert.equal(resolverCalls, 2);
  assert.equal((await runs.events('owner', run.id)).filter(event => event.type === 'conversation.turn.resolution_rejected').length, 0);
});

for (const reason of ["missing_decision", "missing_authorization"] as const)
test(`a ${reason} is a planning control outcome, not an invalid Plan or execution permission`, async () => {
  const goal = "Perform the requested operation within the user's chosen scope.";
  const task: TaskSpec = { runId: reason, availableSkills: [], availableToolNames: [], availableTools: registeredTestTools([]),
    canonicalState: createCanonicalRunState({ runId: reason, userInput: goal, understanding: understandTask({ objective: goal }) }) };
  const events: string[] = [];
  await assert.rejects(new GraphDecisionRuntime(testPlanner, { limits: TEST_MODEL_LIMITS, complete: async () => call("request_planning_input", {
    reason, kind: "selection", title: "Choose the scope", prompt: "Which of the requested scopes should be used?",
    rationale: "The user must determine this scope before the operation can be selected.", evidenceRefs: [],
    responseSchema: { type: "select", minSelections: 1, maxSelections: 1, options: [{ id: "limited", label: "The limited scope" }] },
  }) }).plan(task, undefined, async event => { events.push(event.type); }),
  (error: any) => error.code === "HUMAN_LOOP_REQUIRED" && error.details.reason === reason);
  assert.ok(!events.some(type => ["planning.contract_failed", "planning.outcome_plan.admitted"].includes(type)));
});

test("content generation from existing knowledge does not acquire a source obligation from the available catalog", () => {
  const goal = "Create a short introductory text from stable general knowledge.";
  const availableToolNames = ["websearch", "computer_read_file", "computer_write_file"];
  const task: TaskSpec = { runId: "known-content", availableSkills: [], availableToolNames, availableTools: registeredTestTools(availableToolNames),
    canonicalState: createCanonicalRunState({ runId: "known-content", userInput: goal, understanding: understandTask({
      objective: goal, evidenceDemand: "none", resolvedTaskIntent: { schema: "agentloop.conversationTaskIntent/v1", operation: "create_artifact",
        requiresExecution: true, deliverables: [{ targetId: "intro", purpose: goal, expectedArtifactCount: 1, action: "create", kind: "document", format: "txt", surface: "workspace_artifact" }] } }) }) };
  const proposal = compilePlanDraft({ schema: "agentloop.planDraft/v2", leaves: [{ key: "write", targetIds: ["intro"],
    objective: goal, execution: { kind: "capabilities", capabilityIds: ["workspace_artifact_write"] } }] }, task);
  const step = admitPlan({ runId: task.runId, proposal, canonicalState: task.canonicalState, availableSkills: [],
    availableToolNames: new Set(availableToolNames), availableTools: registeredTestTools(new Set(availableToolNames)), availableCapabilities: planningCapabilitiesFromTools(registeredTestTools(availableToolNames)) }).steps[0]!;
  assert.ok(!step.evidenceContract?.requiredKinds.includes("source_summary"));
  assert.ok(!step.executionBinding.resolvedToolNames.includes("websearch"));
});

for (const Model of [OpenAICompatibleModel, ResponsesModel]) for (const layout of ["stable-prefix-v1", "history-prefix-v1"] as const)
test(`v2 planning control choices survive the ${Model.name}/${layout} HTTP boundary with a stable instruction prefix`, async t => {
  const bodies: Record<string, any>[] = [];
  const args = { reason: "missing_input", kind: "input", title: "Required input", prompt: "Provide the specified source objects.",
    rationale: "The user requested processing of specific existing objects.", evidenceRefs: [],
    responseSchema: { type: "form", fields: [{ id: "objects", label: "Source objects", valueType: "source_files", required: true, fileCount: 2 }] } };
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify(Model === ResponsesModel
      ? { id: "response", status: "completed", output: [{ type: "function_call", call_id: "input", name: "request_planning_input", arguments: JSON.stringify(args) }] }
      : { choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: "", tool_calls: [
        { id: "input", type: "function", function: { name: "request_planning_input", arguments: JSON.stringify(args) } },
      ] } }] }), { headers: { "content-type": "application/json" } });
  });
  const model = new Model({ baseUrl: "https://fixture.example.test/v1", model: "fixture", apiKey: "fixture",
    contextWindowTokens: 128000, maxOutputTokens: 4096, promptLayout: layout, maxAttempts: 1 });
  const stable: string[] = [];
  const complete = model.complete.bind(model);
  t.mock.method(model, "complete", async (invocation, signal) => {
    stable.push(invocation.systemPromptSections!.sections.filter(section => section.stability === "stable").map(section => section.content).join("\n\n"));
    return complete(invocation, signal);
  });
  for (const revision of [1, 2]) {
    const goal = `Process the specified source objects, revision ${revision}.`;
    const task: TaskSpec = { runId: `input-${revision}`, availableSkills: [], availableToolNames: ["computer_read_file"], availableTools: registeredTestTools(["computer_read_file"]),
      canonicalState: createCanonicalRunState({ runId: `input-${revision}`, userInput: goal,
        understanding: understandTask({ objective: goal, evidenceDemand: "source_grounded" }) }) };
    await assert.rejects(new GraphDecisionRuntime(testPlanner, model, { maxPlanningTurns: 1 }).plan(task),
      (error: any) => error.code === "HUMAN_LOOP_REQUIRED" && error.details.planningInput === true);
  }
  assert.equal(bodies.length, 2);
  for (const body of bodies) {
    assert.equal(body.tool_choice, "required");
    assert.deepEqual(body.tools.map((tool: any) => tool.function?.name ?? tool.name), ["submit_outcome_plan", "request_planning_input"]);
    assert.equal(body.promptLayout, undefined);
    assert.equal(body.promptSections, undefined);
  }
  const prefix = (body: Record<string, any>) => Model === ResponsesModel ? body.instructions : body.messages[0].content;
  assert.equal(stable[0], stable[1]);
  const first = prefix(bodies[0]!), second = prefix(bodies[1]!);
  let common = 0;
  while (common < first.length && first[common] === second[common]) common++;
  assert.ok(common >= stable[0]!.length, `common prefix ${common} must cover ${stable[0]!.length} stable characters`);
  assert.ok(JSON.stringify(bodies[1]).includes("revision 2"));
});

for (const route of [
  { id: "web_research", tools: ["websearch", "webfetch"] },
  { id: "workspace_file_read", tools: ["computer_read_file"] },
]) test(`v2 derives provenance from the selected ${route.id} method without repeating receipts`, async () => {
  const goal = "Produce an introductory document from relevant factual material.";
  const availableToolNames = [...route.tools, "computer_write_file"];
  const availableCapabilities = planningCapabilitiesFromTools(registeredTestTools(availableToolNames));
  const task: TaskSpec = { runId: route.id, availableSkills: [], availableToolNames, availableTools: registeredTestTools(availableToolNames), availableCapabilities,
    canonicalState: createCanonicalRunState({ runId: route.id, userInput: goal, understanding: understandTask({
      objective: goal, evidenceDemand: "source_grounded", resolvedTaskIntent: { schema: "agentloop.conversationTaskIntent/v1",
        operation: "create_artifact", requiresExecution: true, deliverables: [{ targetId: "intro", purpose: goal,
          expectedArtifactCount: 1, action: "create", kind: "html", format: "html", surface: "workspace_artifact" }] } }) }) };
  const draft: PlanDraftV2 = { schema: "agentloop.planDraft/v2", leaves: [{ key: "produce", role: "produce", targetIds: ["intro"],
    objective: "Acquire relevant factual material with provenance and use it to produce the document.",
    execution: { kind: "capabilities", capabilityIds: [route.id, "workspace_artifact_write"] } }] };
  let calls = 0;
  const proposal = await new GraphDecisionRuntime(testPlanner, { limits: TEST_MODEL_LIMITS, complete: async () => { calls++; return call("submit_outcome_plan", draft); } },
    { maxPlanningTurns: 1 }).plan(task);
  const admit = (candidate: PlanDraftV2) => admitPlan({ runId: task.runId, canonicalState: task.canonicalState,
    proposal: compilePlanDraft(candidate, task), availableSkills: [], availableToolNames: new Set(availableToolNames), availableTools: registeredTestTools(new Set(availableToolNames)), availableCapabilities });
  const step = admitPlan({ runId: task.runId, canonicalState: task.canonicalState, proposal, availableSkills: [],
    availableToolNames: new Set(availableToolNames), availableTools: registeredTestTools(new Set(availableToolNames)), availableCapabilities }).steps[0]!;
  assert.equal(calls, 1);
  assert.ok(step.executionBinding.evidenceProducers.some(p => p.evidenceKind === "source_summary" && p.capabilityId === route.id
    && p.resolvedToolNames.some(name => route.tools.includes(name))));
  assert.throws(() => admit({ ...draft, leaves: [{ ...draft.leaves[0]!,
    execution: { kind: "capabilities", capabilityIds: ["workspace_artifact_write"] } }] }), /required source-grounding evidence/);
});

for (const phase of ["intent", "plan"] as const) test(`required user objects discovered during ${phase} pause before admission, survive reopening and resume the same Run`, async t => {
  const root = await mkdtemp(join(tmpdir(), "planning-prerequisites-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "runs.sqlite");
  const open = async () => process.env.AGENTLOOP_TEST_REDIS_URL
    ? RedisRuntimeRecords.open(new RuntimeRedisClient(process.env.AGENTLOOP_TEST_REDIS_URL),
      { prefix: `planning-prerequisites:{${createHash('sha256').update(path).digest('hex')}}` })
    : new AppDatabase(path);
  let database = await open();
  const catalogue = new AppDatabase(join(root, "catalogue.sqlite"));
  t.after(() => catalogue.close());
  let sourceIds: string[] = [], plans = 0, executionCalls = 0, resumedInvalidResolutions = 0;
  const model = { limits: TEST_MODEL_LIMITS, async complete(request: ModelInvocation): Promise<ModelResponse> {
    if (request.tools.some(tool => tool.name === "resolve_conversation_turn")) {
      if (phase === "intent" && !sourceIds.length) return call("clarify_goal", {
        subject: "Input documents", question: "Upload both source documents to continue.",
        rationale: "The operation requires those specific objects.", responseFormat: { originalFiles: 2 },
      });
      if (phase === "intent") {
        const context = request.runtimeContext!.content;
        const submission = JSON.parse(request.messages.find(message =>
          message.role === "user" && message.content.includes("currentUserAttachments"))!.content);
        assert.deepEqual(submission.currentUserAttachments.map((file: { id: string }) => file.id).sort(), [...sourceIds].sort());
        assert.match(context, /humanLoopAnswers/);
        // The missing-input question used one turn. New user evidence must
        // still leave a complete bounded correction allowance on resume.
        if (resumedInvalidResolutions++ < 1) return { content: "", finishReason: "stop", toolCalls: [] };
      }
      return call("resolve_conversation_turn", {
      mode: "execute", relation: "new_goal", inputs: sourceIds.map(id => ({ id, editTargets: ["combined"] })), effectiveGoal: "Combine the two specified documents into one text file.",
      taskIntent: { fileRequests: [{ targetId: "combined", purpose: "Combine the two input documents into one text file", requestQuote: "Combine the two input documents into one text file.", action: "transform", kind: "document", format: null }] },
      evidenceStrategy: "source_grounded", userConstraints: [], requiredCapabilityReferences: [], memoryAction: "none", memoryIntents: [],
    });
    }
    if (request.tools.some(tool => tool.name === "request_planning_input")) {
      plans++;
      const canonicalSources = contextSourcesForSections(request.runtimeContext?.promptSections?.sections)
        .filter(source => source.selection === "planning_current_facts");
      assert.equal(canonicalSources.length, 1);
      assert.deepEqual(contextNeedsForSections(request.runtimeContext?.promptSections?.sections).map(need => need.sourceId).sort(), [
        "planning:user-authority", "planning:current-canonical-facts", "planning:source-catalog",
        "planning:directory-catalog", "planning:available-capabilities",
      ].sort());
      assert.equal(JSON.parse(canonicalSources[0]!.scope).runId, request.runId);
      assert.ok(!Object.hasOwn(JSON.parse(canonicalSources[0]!.scope), "stepId"));
      if (!sourceIds.length) return call("request_planning_input", { reason: "missing_input", kind: "input",
        title: "Provide the input documents", prompt: "The two documents to combine have not been received. Upload both to continue.",
        rationale: "The requested operation depends on those specific objects; other material cannot replace them.", evidenceRefs: [],
        responseSchema: { type: "form", fields: [{ id: "documents", label: "Input documents", valueType: "source_files",
          required: true, fileCount: 2 }] } });
      assert.match(request.runtimeContext!.content, /humanLoopAnswers/);
      for (const id of sourceIds) assert.ok(request.runtimeContext!.content.includes(id));
      return call("submit_outcome_plan", { schema: "agentloop.planDraft/v2", leaves: [{ key: "combine", role: "produce",
        objective: "Read the full contents of both selected documents and write their combined content to combined.txt.", targetIds: ["combined"],
        inputs: sourceIds.map(id => ({ kind: "uploaded_source", id })),
        execution: { kind: "capabilities", capabilityIds: ["workspace_artifact_write"] } }] });
    }
    if (executionCalls < sourceIds.length) return call("read_source", { sourceId: sourceIds[executionCalls++], chunkIndex: 0 });
    if (executionCalls === sourceIds.length) { executionCalls++; return call("computer_write_file", { path: "combined.txt", content: "First document: 17\nSecond document: 29\n" }); }
    if (executionCalls++ === sourceIds.length + 1) return call("register_artifacts", { files: [{ path: "combined.txt" }] });
    const registration = request.messages.findLast(message => message.role === "tool" && message.name === "register_artifacts");
    assert.ok(registration);
    const saved = (await runtimePersistence(database).records.find("registered_artifacts", { run_id: request.runId }))[0]!;
    const artifactRef = registeredArtifactRef(JSON.parse(saved.descriptor_json));
    return call("submit_step_candidate", { output: "Both documents were combined into combined.txt.",
      deliveries: [{ targetId: "combined", artifactRefs: [artifactRef] }] });
  } };
  const create = () => new RunService({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY, planner: { ...testPlanner, descriptor: { ...testPlanner.descriptor, purposes: ["work_graph"] } } }, database, skills: new SkillService(catalogue), workspaceRoot: root,
    artifactArchiveStore: new FileRuntimeArchiveStore(join(root, "archives")), assessmentMode: "advisory", stepCandidateControl: true,
    modelFactory: () => model,  assessorFactory: approvingTestAssessor, });
  let runs = create();
  const run = await runs.executeConversation("owner", "Combine the two input documents into one text file.", { allowDangerousTools: true });
  const request = await runs.currentHumanLoop("owner", run.id);
  assert.ok(request);
  assert.equal(run.status, "running");
  assert.equal(plans, phase === "plan" ? 1 : 0);
  let events = await runs.events("owner", run.id);
  assert.ok(events.some(event => event.type === "run.waiting_user" && event.data.reason === "missing_input"));
  assert.ok(!events.some(event => ["plan.admitted", "planning.contract_failed", "run.failed", "run.completed"].includes(event.type)));
  assert.equal(request.planId, undefined);
  assert.equal(request.responseSchema.type, "form");
  if (request.responseSchema.type === "form") {
    assert.equal(request.responseSchema.fields[0]!.minFiles, 2);
    assert.equal(request.responseSchema.fields[0]!.maxFiles, 2);
  }
  // Runtime Hosts poll reconciliation while a user is choosing files. This
  // is a durable input boundary, not a worker that lost execution authority.
  const waitingAction = (await runtimePersistence(database).records.find("runtime_actions", { id: request.actionId! }))[0]!;
  assert.deepEqual(JSON.parse(waitingAction.metadata_json), {
    phase, inputReason: "missing_input", reason: "human_loop_requested",
  });
  assert.equal(await runs.reconcileInterruptedRuns([run.id]), 0);
  assert.equal((await runs.get("owner", run.id)).status, "running");
  assert.equal((await runs.currentHumanLoop("owner", run.id))?.id, request.id);
  await runs.closeRunEvents(); await database.close();
  database = await open(); runs = create();
  t.after(async () => { await runs.closeRunEvents(); await database.close(); });
  assert.equal(await runs.reconcileInterruptedRuns([run.id]), 0);
  assert.equal((await runs.get("owner", run.id)).status, "running");
  assert.equal((await runs.currentHumanLoop("owner", run.id))?.id, request.id);
  const upload = (owner: string, text: string) => runs.uploadSource(owner, { originalName: "input.txt", content: Buffer.from(text) });
  const field = phase === "intent" ? "answer" : "documents";
  const first = await upload("owner", "First document: 17\n");
  const foreign = await upload("other-owner", "private\n");
  await assert.rejects(runs.respondHumanLoop("owner", run.id, request.id, { [field]: [first.id] }, request.revision), /source references/);
  await assert.rejects(runs.respondHumanLoop("owner", run.id, request.id, { [field]: [first.id, foreign.id] }, request.revision));
  assert.equal((await runs.currentHumanLoop("owner", run.id))?.status, "open");
  assert.equal((await runs.events("owner", run.id)).filter(event => event.type === "human_loop.answered").length, 0);
  const second = await upload("owner", "Second document: 29\n");
  sourceIds = [first.id, second.id];
  await runs.respondHumanLoop("owner", run.id, request.id, { [field]: sourceIds }, request.revision);
  for (let attempt = 0; attempt < 200 && (await runs.get("owner", run.id)).status === "running"; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
  const final = await runs.get("owner", run.id);
  events = await runs.events("owner", run.id);
  assert.equal(final.status, "completed", JSON.stringify(events.filter(e => /failed|incomplete|rejected|assessment.completed|candidate.submitted/.test(e.type)).map(e => [e.type, e.data])));
  assert.equal(plans, phase === "plan" ? 2 : 1);
  assert.equal(events.filter(e => e.type === "tool.completed" && e.data.toolName === "read_source").length, 2);
  const observations = events.filter(event => event.type === "context.decision_inputs.observed");
  assert.ok(observations.some(event => event.data.purpose === "intent"));
  assert.ok(observations.some(event => event.data.purpose === "planning"));
  const answeredObservations = observations.filter(event => (event.data.counts as Record<string, number>).answersWithEvidence === 1);
  assert.ok(answeredObservations.length > 0);
  for (const event of answeredObservations) {
    const counts = event.data.counts as Record<string, number>;
    assert.equal(counts.openRequests, 0);
    assert.equal(counts.acceptedFileFields, 1);
    assert.equal(counts.sourceBindings, 2);
    assert.equal(counts.readyMetadata, 2);
    assert.equal(event.data.boundary, "prepared");
    assert.equal(event.data.presentation, "unknown");
    const action = (await runtimePersistence(database).records.find("runtime_actions", { id: event.data.actionId as string }))[0];
    assert.ok(action);
    assert.equal(JSON.parse(action.metadata_json).requestId, event.data.requestId);
    // Resolver telemetry owns the Action mapping. Planner's outer streaming
    // telemetry predates dispatch; only the durable Action proves that link.
    if (event.data.purpose === "intent") assert.ok(events.some(other => other.type === "model.request.started"
      && other.data.actionId === event.data.actionId && other.data.requestId === event.data.requestId));
  }
  assert.ok(!events.some(e => ["action.interrupted", "run.failed", "run.checkpoint_created"].includes(e.type)));
  assert.equal(await readFile(join(root, "conversations", run.conversationId!, "combined.txt"), "utf8"), "First document: 17\nSecond document: 29\n");
});
