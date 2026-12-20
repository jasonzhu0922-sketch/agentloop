import { createWebTools } from "../src/tools/web-tools.ts";
import { registeredTestTools } from "./registered-runtime-tools.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { GoalExecutionPlanner, executionPlanningOptions, missingGoalExecutionSources } from "../src/planning/goal-execution.ts";
import { admitPlan } from "../src/planning/admission.ts";
import { createCanonicalRunState, bindCanonicalPlan } from "../src/runtime/canonical-run-state.ts";
import { createRunPlanningState } from "../src/planning/progressive-plan.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { planningCapabilitiesFromTools, uploadInputFacts } from "../src/planning/step-execution-binding.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { PlanRepository } from "../src/planning/plan-repository.ts";
import { CanonicalRunStateRepository } from "../src/runtime/canonical-run-state-repository.ts";
import { RunService, currentMethodResults } from "../src/runtime/run-service.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { RuntimeActionRepository } from "../src/runtime/runtime-action-repository.ts";
import { TEST_MODEL_LIMITS, approvingTestAssessor } from "./runtime-test-helpers.ts";
import type { TaskSpec } from "../src/planning/contracts.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import type { RuntimeTool } from "../src/tools/tool-registry.ts";

const goal = "Use finance to report the amount for the current scope.";
const options = { maxRounds: 4, maxPlanningCalls: 12, maxStepExecutions: 8 };
const tools = [{ name: "finance_query", description: "Read the approved amount", capabilities: [], source: { id: "finance", transport: "mcp",  } }];
function task(): TaskSpec {
  const canonicalState = createCanonicalRunState({ runId: "goal-run", userInput: goal,
    executionProtocol: { orchestration: "goal-execution-v1", planningDraft: "v2", stepCandidateControl: false },
    planningState: createRunPlanningState(executionPlanningOptions(options)), requiredToolSourceIds: ["finance"],
    understanding: understandTask({ objective: goal, evidenceDemand: "source_grounded", resolvedTaskIntent: {
      schema: "agentloop.conversationTaskIntent/v1", operation: "analysis", requiresExecution: true,
      deliverables: [{ targetId: "answer", purpose: goal, expectedArtifactCount: 1, action: "none", kind: "none", surface: "conversation" }],
    } }) });
  return { runId: canonicalState.runId, canonicalState, availableSkills: [], availableTools: tools,
    availableToolNames: tools.map(tool => tool.name), availableCapabilities: planningCapabilitiesFromTools(tools) };
}
async function currentPlan(input = task()) {
  return admitPlan({ runId: input.runId, canonicalState: input.canonicalState, proposal: await new GoalExecutionPlanner().plan(input),
    localMethodSelection: "at_dispatch", admissionPolicy: "progressive-v1", availableSkills: [],
    availableTools: input.availableTools, availableToolNames: new Set(input.availableToolNames), availableCapabilities: input.availableCapabilities });
}

test("current work admits a required generic MCP without preselecting a capability or fabricating an observation", async () => {
  const input = task(), plan = await currentPlan(input), step = plan.steps[0]!;
  assert.equal(step.executionBinding.schema, "agentloop.stepExecutionBinding/v2");
  assert.deepEqual(step.successCriteria.filter(c => c.id.startsWith("analysis_")).map(c => [
    c.id, c.blocking, c.verification,
  ]), [["analysis_consistency", true, "model_judged"], ["analysis_support", true, "model_judged"]]);
  assert.deepEqual(step.executionBinding.requiredToolSourceIds, ["finance"]);
  assert.deepEqual(step.executionBinding.resolvedToolNames, ["finance_query"]);
  assert.deepEqual(step.executionBinding.evidenceProducers.find(item => item.evidenceKind === "source_summary")?.resolvedToolNames, ["finance_query"]);
  assert.ok(!step.requiredCapabilities.includes("authorized_tool_use"));
  assert.ok(step.evidenceContract?.requiredKinds.includes("source_summary"));
  assert.equal(step.executionBinding.sideEffect, "unknown");
  assert.equal(bindCanonicalPlan(input.canonicalState, plan).targets.answer!.status, "open");
});

test("dispatch-time methods do not bypass missing required sources or legacy Run authority", async () => {
  const input = task();
  await assert.rejects(currentPlan({ ...input, availableToolNames: [], availableTools: [], availableCapabilities: [] }), /unavailable|produce|ToolSource/);
  const legacy = { ...input.canonicalState, executionProtocol: { planningDraft: "v2" as const, stepCandidateControl: false } };
  const proposal = await new GoalExecutionPlanner().plan(input);
  assert.throws(() => admitPlan({ runId: input.runId, canonicalState: legacy, proposal,
    localMethodSelection: "at_dispatch", availableSkills: [], availableToolNames: new Set(input.availableToolNames), availableTools: input.availableTools }), /goal-execution-v1/);
});

test("only exact successful Action Results in candidate evidence establish required source use", () => {
  const ref = { schema: "agentloop.resultRef/v1" as const, resultId: "rr_11111111-1111-4111-8111-111111111111" };
  const observation = { toolCallId: "read", toolName: "finance_query", isError: false, resultRef: ref };
  const action = { kind: "tool_call" as const, state: "succeeded" as const, resultRef: ref.resultId,
    metadata: { toolCallId: "read", toolName: "finance_query",
      methodBinding: { schema: "agentloop.actionMethodBinding/v1", toolSourceId: "finance" } } };
  assert.deepEqual(missingGoalExecutionSources(["finance"], [observation], [action]), []);
  for (const evidence of [[], [{ ...observation, isError: true }], [{ ...observation, toolName: "other_source" }],
    [{ ...observation, resultRef: undefined }], [{ ...observation, resultRef: { ...ref, resultId: "rr_22222222-2222-4222-8222-222222222222" } }]]) {
    assert.deepEqual(missingGoalExecutionSources(["finance"], evidence, [action]), ["finance"]);
  }
  assert.deepEqual(missingGoalExecutionSources(["finance"], [observation], [{ ...action, state: "failed" }]), ["finance"]);
  assert.deepEqual(missingGoalExecutionSources(["finance"], [observation], [{ ...action, metadata: { toolCallId: "read", toolName: "finance_query", sourceId: "finance" } }]), ["finance"]);
});

test("versioned bindings and Run authority round-trip; unsupported hosts refuse the Run", async () => {
  const db = new AppDatabase(":memory:");
  try {
    const input = task(), plan = await currentPlan(input);
    await db.prepare("INSERT INTO runs(id, owner_user_id, depth, allow_dangerous_tools, status, input, created_at) VALUES (?, 'owner', 0, 0, 'running', ?, 1)").run(input.runId, goal);
    await new CanonicalRunStateRepository(db).create(bindCanonicalPlan(input.canonicalState, plan));
    await new PlanRepository(db).create(plan);
    assert.deepEqual((await new PlanRepository(db).get(plan.id)).steps[0]!.executionBinding, plan.steps[0]!.executionBinding);
    const host = new RunService({ database: db, skills: new SkillService(db), modelFactory: () => ({ limits: TEST_MODEL_LIMITS,
      complete: async () => { throw new Error("Must reject before model dispatch"); } }) });
    await assert.rejects(host.cancel("owner", input.runId), /goal-execution-v1|capable|host/);
  } finally { await db.close(); }
});

function queryTool(read: () => void): RuntimeTool<unknown> {
  return { ...tools[0]!, inputSchema: { type: "object", additionalProperties: false }, effect: "read", replaySafe: true,
    parse: input => input, execute: async () => { read(); return { amount: 42,
      evidenceReceipt: { schema: "agentloop.toolEvidenceReceipt/v1", evidenceKinds: { satisfied: ["source_summary"], caveated: [], failed: [] } } }; } };
}

test("RunService goes from resolver directly to MCP, persists the selected action, and publishes assessed delivery", async () => {
  const db = new AppDatabase(":memory:");
  let reads = 0, executionTurns = 0, modelPlanning = 0;
  try {
    const runs = new RunService({ database: db, executionLimits: options, assessmentMode: "model", skills: new SkillService(db),
      assessorFactory: () => approvingTestAssessor(), tools: [queryTool(() => reads++)],
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (request.tools.some(tool => tool.name === "submit_outcome_plan")) { modelPlanning++; throw new Error("No model Plan expected"); }
        if (request.runId.startsWith("conversation-turn:")) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "resolve", name: "resolve_conversation_turn", arguments: {
          mode: "execute", relation: "new_goal", inputMode: "none", effectiveGoal: goal,
          taskIntent: { deliverables: [], operation: "analysis" },
          evidenceStrategy: "source_grounded", sourceBinding: { mode: "none", visibleDirectoryIds: [] }, userConstraints: [],
          memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [{ kind: "tool_source", reference: "finance" }],
        } }] };
        executionTurns++;
        if (reads === 0) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "read", name: "finance_query", arguments: {} }] };
        return { content: "The amount for the requested scope is 42.", finishReason: "stop", toolCalls: [] };
      } }) });
    const start = await runs.executeConversation("owner", goal);
    for (let attempt = 0; attempt < 200 && (await runs.get("owner", start.id)).status === "running"; attempt++) {
      await runs.whenRunIdle(start.id);
      if ((await runs.get("owner", start.id)).status === "running") await new Promise(resolve => setTimeout(resolve, 5));
    }
    const finished = await runs.get("owner", start.id);
    assert.equal(finished.status, "completed", JSON.stringify((await runs.events("owner", start.id)).filter(event => /fail|reject|waiting/.test(event.type))));
    assert.equal(modelPlanning, 0); assert.equal(reads, 1); assert.ok(executionTurns >= 2);
    const plans = await new PlanRepository(db).listByRun(start.id);
    assert.equal(plans[0]!.steps[0]!.executionBinding.schema, "agentloop.stepExecutionBinding/v2");
    const actions = await new RuntimeActionRepository(db).list(start.id);
    const call = actions.find(action => action.kind === "tool_call" && action.metadata.toolName === "finance_query")!;
    assert.equal(call.state, "succeeded");
    assert.equal((call.metadata.methodBinding as { toolSourceId: string }).toolSourceId, "finance");
    assert.equal((await runs.roundHistory("owner", start.id))[0]!.result!.decision.kind, "complete_goal");
  } finally { await db.close(); }
});


for (const grounded of [false, true]) test(`an assessed local Round hands its exact Result to deterministic current work without replay (${grounded ? "MCP source" : "comparison"})`, async () => {
  const db = new AppDatabase(":memory:");
  let planning = 0, trialExecutions = 0, sourceReads = 0, finalSawExactTrial = false;
  const objective = `${grounded ? "Use finance. " : ""}Compare two candidate schedules, then select one using the observed comparison.`;
  try {
    const runs = new RunService({ database: db, executionLimits: options, assessmentMode: "model", skills: new SkillService(db),
      assessorFactory: () => approvingTestAssessor(), tools: grounded ? [queryTool(() => sourceReads++)] : [],
      plannerFactory: () => ({ plan: async task => {
        planning++;
        if (planning > 1) {
          assert.equal(task.canonicalState.targets.answer!.status, "open");
          assert.ok(task.roundResultBindings?.length);
          return new GoalExecutionPlanner().plan(task);
        }
        return { goal: objective, selectedSkillIds: [], roundScope: { schema: "agentloop.roundScope/v2", kind: "exploration",
          supportsTargetIds: ["answer"], purpose: "Compare actual schedules", completionBoundary: "Publish two candidates and their violation counts",
          continuation: "Select the schedule from this exact comparison", stopCondition: "Stop when no new comparison evidence is available" },
          steps: [{ id: "trial", role: "produce", objective: "Calculate the two schedules", dependencies: [], skillIds: [],
            requiredCapabilities: grounded ? ["authorized_tool_use"] : ["conversation_delivery"], targetIds: [],
            ...(grounded ? { sourceConstraint: { requiredToolSourceIds: ["finance"] },
              evidenceContract: { requiredKinds: ["source_summary"], caveatPolicy: "mark_unverified_facts" } } : {}),
            successCriteria: [{ id: "comparison", description: "Publish both candidates and their violations", source: "planner" }] }] };
      } }),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (request.runId.startsWith("conversation-turn:")) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "resolve", name: "resolve_conversation_turn", arguments: {
          mode: "execute", relation: "new_goal", inputMode: "none", effectiveGoal: objective,
          taskIntent: { deliverables: [], operation: "analysis" },
          evidenceStrategy: grounded ? "source_grounded" : "none", sourceBinding: { mode: "none", visibleDirectoryIds: [] }, userConstraints: [],
          memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: grounded ? [{ kind: "tool_source", reference: "finance" }] : [],
        } }] };
        assert.ok(!request.tools.some(tool => tool.name === "submit_outcome_plan"));
        if (planning === 1 && grounded && sourceReads === 0) return { content: "", finishReason: "tool_calls",
          toolCalls: [{ id: "source-read", name: "finance_query", arguments: {} }] };
        if (planning === 1) { trialExecutions++; return { content: "Candidate A starts 09:00 with zero violations. Candidate B starts 10:00 with one overlap.", finishReason: "stop", toolCalls: [] }; }
        finalSawExactTrial ||= request.runtimeContext?.content.includes("Candidate A starts 09:00") === true;
        return { content: "Select A at 09:00: zero violations compared with B's one overlap.", finishReason: "stop", toolCalls: [] };
      } }) });
    const start = await runs.executeConversation("owner", objective);
    for (let attempt = 0; attempt < 200 && (await runs.get("owner", start.id)).status === "running"; attempt++) {
      await runs.whenRunIdle(start.id);
      if ((await runs.get("owner", start.id)).status === "running") await new Promise(resolve => setTimeout(resolve, 5));
    }
    const finished = await runs.get("owner", start.id);
    assert.equal(finished.status, "completed", JSON.stringify((await runs.events("owner", start.id)).filter(event => /fail|reject|waiting/.test(event.type))));
    assert.equal(planning, 2); assert.equal(trialExecutions, 1); assert.equal(finalSawExactTrial, true);
    assert.equal(sourceReads, grounded ? 1 : 0);
    const rounds = await runs.roundHistory("owner", start.id);
    assert.deepEqual(rounds.map(round => round.result?.decision.kind), ["next_round", "complete_goal"]);
    assert.deepEqual(rounds.map(round => round.result?.admission?.mode), ["provisional", "final"]);
    const plans = await new PlanRepository(db).listByRun(start.id);
    assert.ok(plans.some(plan => plan.steps.some(step => step.executionBinding.schema === "agentloop.stepExecutionBinding/v2"
      && (step.executionBinding.inputResultRefs?.length ?? 0) > 0)));
  } finally { await db.close(); }
});

test("one execution protocol keeps limits separate from result assessment policy", () => {
  const db = new AppDatabase(":memory:");
  const base = { database: db, skills: new SkillService(db), modelFactory: () => ({ limits: TEST_MODEL_LIMITS,
    complete: async () => ({ content: "", finishReason: "stop" as const, toolCalls: [] }) }) };
  try {
    for (const assessmentMode of ["auto_approve", "model"] as const)
      assert.doesNotThrow(() => new RunService({ ...base, executionLimits: options, assessmentMode }));
    assert.throws(() => new RunService({ ...base, planningDraftProtocol: "v1" } as any), /Removed execution option/);
    assert.throws(() => executionPlanningOptions({ ...options, maxRounds: 0 }), /bounded/);
    assert.throws(() => executionPlanningOptions({ ...options, executionIsolation: "shared" } as any), /Execution limits accept only/);
  } finally { void db.close(); }
});

function methodTask(...ids: string[]): TaskSpec {
  const base = task();
  return { ...base, availableSkills: ids.map(id => ({
    id, name: id, version: 1, sourceKind: "inline", contentHash: id, ownerUserId: "tester", updatedAt: 1,
    instructions: "PRIVATE-BODY", description: "Interpret finance records",
  })), selectedSkillRoles: ids.map(skillId => ({ skillId, role: "primary_builder", reason: "recommendation only" })) };
}

test("initial methods are a Plan choice, never implied by a sole candidate or promoted to user requirements", async () => {
  const input = methodTask("suggested");
  let calls = 0, ids: string[] = [];
  const planner = new GoalExecutionPlanner({ limits: TEST_MODEL_LIMITS, complete: async request => {
    calls++;
    assert.equal(request.phase, "planning");
    assert.deepEqual(request.tools.map(t => t.name), ["select_methods", "request_planning_input", "request_work_graph", "report_unavailable_method"]);
    assert.doesNotMatch(JSON.stringify(request), /PRIVATE-BODY|load_skill|submit_outcome_plan|finance_query/);
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "method", name: "select_methods", arguments: { skillIds: ids, capabilityIds: [] } }] };
  } });
  for (const skip of [task(), { ...input, responseOnly: true },
    { ...input, selectedSkillRoles: [], availableSkills: input.availableSkills.map(skill => ({ ...skill,
      agentLoop: { roles: ["qa" as const], sourceKinds: [], artifactKinds: ["document" as const], qaKinds: [] } })) },
    { ...input, availableSkills: input.availableSkills.map(skill => ({ ...skill,
      agentLoop: { roles: [], sourceKinds: [], artifactKinds: [], qaKinds: [], requiredToolCapabilities: ["missing.method"] } })) }]) {
    assert.deepEqual((await planner.plan(skip)).selectedSkillIds, []);
  }
  assert.deepEqual((await planner.plan({ ...input, explicitlyRequiredSkillIds: ["suggested"] })).steps[0].skillIds, ["suggested"]);
  assert.equal(calls, 0);
  assert.deepEqual((await planner.plan(input)).steps[0].skillIds, []);
  assert.equal(calls, 1);
  ids = ["suggested"];
  const plan = await planner.plan(input);
  assert.deepEqual(plan.selectedSkillIds, ["suggested"]);
  assert.deepEqual(plan.steps[0].skillIds, plan.selectedSkillIds);
  assert.equal(input.explicitlyRequiredSkillIds, undefined);
  assert.throws(() => admitPlan({ runId: input.runId, canonicalState: input.canonicalState, proposal: plan,
    localMethodSelection: "at_dispatch", availableSkills: [], availableToolNames: new Set(input.availableToolNames),
    availableTools: input.availableTools, availableCapabilities: input.availableCapabilities }), /skill/i);
  ids = ["suggested", "second"];
  assert.deepEqual((await planner.plan({ ...methodTask("required", ...ids), explicitlyRequiredSkillIds: ["required"] })).steps[0].skillIds,
    ["required", "suggested", "second"]);
  ids = ["not-offered"];
  await assert.rejects(planner.plan(input), /skillIds\[0\].*outside/);
  ids = ["suggested", "suggested"];
  await assert.rejects(planner.plan(input), /skillIds/);
});

test("method selection cannot invent, duplicate, swap or restore revoked capabilities", async () => {
  const base = task();
  const method = { ...tools[0], capabilities: [{ id: "ledger.balance", category: "app.ledger" }] };
  const input = { ...base, canonicalState: { ...base.canonicalState, intent: { ...base.canonicalState.intent,
    requiredToolSourceIds: [] } }, availableTools: [method], availableCapabilities: planningCapabilitiesFromTools([method]) };
  let args: Record<string, unknown> = {};
  let calls = 0;
  const planner = new GoalExecutionPlanner({ limits: TEST_MODEL_LIMITS, complete: async request => {
    calls++;
    assert.match(request.runtimeContext!.content, /ledger\.balance/);
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "method", name: "select_methods", arguments: args }] };
  } });
  assert.deepEqual((await planner.plan(input)).steps[0].requiredCapabilities, []);
  for (args of [{ skillIds: ["ledger.balance"], capabilityIds: [] },
    ...[["authorized_tool_use"], ["app.ledger"], ["ledger.balance", "ledger.balance"]].map(capabilityIds => ({ skillIds: [], capabilityIds }))]) {
    await assert.rejects(planner.plan(input), /select_methods/);
  }
  args = { skillIds: [], capabilityIds: ["ledger.balance"] };
  const proposal = await planner.plan(input);
  assert.deepEqual(proposal.steps[0].requiredCapabilities, ["ledger.balance"]);
  assert.equal(proposal.steps[0].sourceConstraint, undefined);
  assert.throws(() => admitPlan({ ...input, proposal, localMethodSelection: "at_dispatch",
    availableToolNames: new Set<string>() }), /cannot be satisfied|unavailable/);
  assert.deepEqual((await planner.plan({ ...input, availableToolNames: [] })).steps[0].requiredCapabilities, []);
  assert.equal(calls, 10);
});

for (const Model of [OpenAICompatibleModel, ResponsesModel]) for (const layout of ["stable-prefix-v1", "history-prefix-v1"] as const)
test(`initial Skill choice uses a single control and current metadata on ${Model.name} ${layout}`, async t => {
  const requests: any[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    requests.push(body);
    const tool = body.tools[0].function ?? body.tools[0];
    const args = JSON.stringify({ skillIds: ["permitted"], capabilityIds: ["live.query"] });
    return Response.json(Model === ResponsesModel
      ? { id: "r", status: "completed", output: [{ type: "function_call", call_id: "s", name: tool.name, arguments: args }] }
      : { choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: "", tool_calls: [
          { id: "s", type: "function", function: { name: tool.name, arguments: args } }] } }] });
  });
  const model = new Model({ baseUrl: "https://fixture.invalid/v1", apiKey: "fixture", model: "fixture",
    contextWindowTokens: 128000, maxOutputTokens: 4096, maxAttempts: 1, promptLayout: layout });
  const planner = new GoalExecutionPlanner(model);
  for (const task of [methodTask("permitted", "withdrawn"), methodTask("permitted")]) {
    const availableTools = [
      ...["live", ...(requests.length ? [] : ["removed"])].map(id => ({
        name: id + "_operation", description: "PRIVATE-TOOL", capabilities: [{ id: id + ".query", category: "lookup" }],
      })),
      ...(requests.length ? [] : [{ ...registeredTestTools(["computer_read_file"])[0]!, description: "BASE_READ_UNIQUE." }]),
    ];
    const proposal = await planner.plan({ ...task, selectedSkillRoles: [], availableTools, availableToolNames: availableTools.map(item => item.name) });
    assert.deepEqual(proposal.steps[0].skillIds, ["permitted"]);
    assert.deepEqual(proposal.steps[0].requiredCapabilities, ["live.query"]);
  }
  assert.equal(requests.length, 2);
  const prefix = (body: any) => (body.instructions ?? body.messages[0].content).split("<runtime_context")[0];
  assert.equal(prefix(requests[0]), prefix(requests[1]));
  assert.deepEqual(requests[0].tools.slice(1), requests[1].tools.slice(1));
  assert.notDeepEqual(requests[0].tools[0], requests[1].tools[0]);
  assert.equal(JSON.stringify(requests[0]).split("BASE_READ_UNIQUE").length - 1, 1);
  assert.doesNotMatch(JSON.stringify(requests[0].tools), /BASE_READ_UNIQUE|computer_read_file/);
  assert.doesNotMatch(JSON.stringify(requests[1]), /BASE_READ_UNIQUE/);
  assert.match(JSON.stringify(requests[0]), /withdrawn/);
  assert.match(JSON.stringify(requests[0]), /removed\.query/);
  assert.doesNotMatch(JSON.stringify(requests[1]), /withdrawn|removed\.query/);
  for (const body of requests) {
    assert.equal(body.tools.length, 4);
    assert.equal((body.tools[0].function ?? body.tools[0]).name, "select_methods");
    assert.match(JSON.stringify(body), /live\.query/);
    assert.doesNotMatch(JSON.stringify(body), /PRIVATE-TOOL|live_operation/);
    assert.match(JSON.stringify(body), /permitted/);
    assert.match(JSON.stringify(body), /Interpret finance records/);
    assert.doesNotMatch(JSON.stringify(body), /primary_builder/);
    assert.doesNotMatch(JSON.stringify(body), /PRIVATE-BODY|load_skill|promptLayout|plannerRequest/);
    if (layout === "history-prefix-v1") assert.ok(["system", "developer"].includes((body.messages ?? body.input).at(-1).role));
  }
});

test("an unambiguous native operation binds only its authorized runtime name, without asking Plan again", async () => {
  const base = task();
  const availableTools = ["lookup", "unrelated"].map(toolName => ({ name: "mcp_" + toolName, description: toolName,
    source: { id: "finance", transport: "mcp", toolName }, capabilities: [{ id: "method." + toolName, category: "source_acquisition",
      producesEvidenceKinds: ["source_summary"] }] }));
  const input = { ...base, availableTools, availableToolNames: availableTools.map(tool => tool.name),
    availableCapabilities: planningCapabilitiesFromTools(availableTools),
    canonicalState: { ...base.canonicalState, intent: { ...base.canonicalState.intent,
      turnResolution: { taskIntent: { deliverables: base.canonicalState.intent.understanding.deliverables }, evidenceDemand: "source_grounded", requiredCapabilityReferences: [{ kind: "tool", reference: "lookup" }], effectiveGoal: goal } } } } as TaskSpec;
  const proposal = await new GoalExecutionPlanner({ limits: TEST_MODEL_LIMITS, complete: async () => assert.fail("redundant method selection") }).plan(input);
  const plan = admitPlan({ ...input, proposal, availableToolNames: new Set(input.availableToolNames), localMethodSelection: "at_dispatch" });
  const binding = plan.steps[0]!.executionBinding;
  assert.deepEqual(binding.resolvedToolNames, ["mcp_lookup"]);
  assert.deepEqual(binding.evidenceProducers.flatMap(p => p.resolvedToolNames), ["mcp_lookup"]);
});

test("Recovery excludes withdrawn operations and their derived inputs, independent of record order", () => {
  const record = (id: string, name?: string, inputs: string[] = []) => ({
    ref: { resultId: id }, kind: name ? "tool" : "step", producer: { toolName: name },
    inputs: inputs.map(resultId => ({ resultId })),
  });
  const records = [record("aggregate", undefined, ["intermediate"]), record("intermediate", undefined, ["read"]),
    record("available", "inspect"), record("read", "withdrawn")];
  assert.deepEqual(currentMethodResults(records as any, new Set(["inspect"])).map(r => r.ref.resultId), ["available"]);
});

const upload = { id: "sample", status: "ready" as const, chunkCount: 2, originalName: "record.pdf", mimeType: "application/pdf",
  byteSize: 400, truncated: false, extension: ".pdf", sha256: "a".repeat(64), summary: "PRIVATE-PREVIEW" };

test("reading requires a live registered reader and extracted text", () => {
  const [reader] = registeredTestTools(["read_source"]);
  assert.equal(uploadInputFacts([upload], [reader])[0].extractedText, "readable");
  assert.equal(uploadInputFacts([upload], [ { name: reader.name, description: "" } ])[0].extractedText, "reader_unavailable");
  assert.equal(uploadInputFacts([{ ...upload, chunkCount: 0 }], [reader])[0].extractedText, "empty");
  assert.equal(uploadInputFacts([{ ...upload, status: "deleted" }], [reader])[0].extractedText, "not_ready");
});

test("method selection corrects only a contradicted reader claim and accepts no extra methods", async () => {
  const task = methodTask("optional");
  const reader = registeredTestTools(["read_source"]);
  let count = 0;
  const planner = new GoalExecutionPlanner({ limits: TEST_MODEL_LIMITS, complete: async request => {
    const facts = JSON.parse(request.runtimeContext!.content);
    assert.equal(facts.inputs[0].extractedText, "readable");
    assert.equal(facts.inputs[0].chunkCount, 2);
    assert.ok(!JSON.stringify(request).includes("PRIVATE-PREVIEW"));
    if (++count === 1) return { content: "", finishReason: "tool_calls", toolCalls: [
      { id: "error", name: "report_unavailable_method", arguments: { reason: "arbitrary text", missingTextReaderFor: "sample" } }] };
    assert.match(JSON.stringify(facts.correction), /authorized reader/);
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "ok", name: "select_methods", arguments: {} }] };
  } });
  const proposal = await planner.plan({ ...task, sources: [upload], availableTools: reader, availableToolNames: ["read_source"] });
  assert.equal(count, 2);
  assert.deepEqual(proposal.selectedSkillIds, []);
  assert.deepEqual(proposal.steps[0].requiredCapabilities, []);
});

for (const Model of [OpenAICompatibleModel, ResponsesModel]) test("upload access follows authorization at the " + Model.name + " boundary", async t => {
  const bodies: any[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    const call = { name: "select_methods", arguments: "{}" };
    return Response.json(Model === ResponsesModel
      ? { id: "r", status: "completed", output: [{ type: "function_call", call_id: "s", ...call }] }
      : { choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: "", tool_calls: [
          { id: "s", type: "function", function: call }] } }] });
  });
  const model = new Model({ baseUrl: "https://fixture.invalid/v1", apiKey: "fixture", model: "fixture",
    contextWindowTokens: 128000, maxOutputTokens: 4096, maxAttempts: 1, promptLayout: "history-prefix-v1" });
  const planner = new GoalExecutionPlanner(model);
  for (const availableToolNames of [["read_source"], []]) {
    await planner.plan({ ...methodTask("optional"), sources: [upload], availableToolNames,
      availableTools: registeredTestTools(["read_source"]) });
  }
  const prefix = (body: any) => body.instructions ?? body.messages[0].content;
  assert.equal(prefix(bodies[0]), prefix(bodies[1]));
  assert.deepEqual(bodies[0].tools, bodies[1].tools);
  assert.match(JSON.stringify(bodies[0]), /readable/);
  assert.match(JSON.stringify(bodies[1]), /reader_unavailable/);
  assert.doesNotMatch(JSON.stringify(bodies[1]), /readable/);
  assert.doesNotMatch(JSON.stringify(bodies), /PRIVATE-PREVIEW|read_source|chunkIndex/);
});

test("a genuinely unavailable reader cannot trigger a repeated method decision", async () => {
  let attempts = 0;
  const planner = new GoalExecutionPlanner({ limits: TEST_MODEL_LIMITS, complete: async () => {
    attempts++;
    return { content: "", finishReason: "tool_calls", toolCalls: [
      { id: "missing", name: "report_unavailable_method", arguments: { reason: "No reader", missingTextReaderFor: "sample" } }] };
  } });
  await assert.rejects(planner.plan({ ...methodTask("optional"), sources: [upload], availableTools: [], availableToolNames: [] }),
    (error: any) => error.details?.reason === "no_feasible_method");
  assert.equal(attempts, 1);
});

test("web research is selected as a method, with only live operations projected", async () => {
  const base = task();
  const web = createWebTools();
  const other = { ...tools[0]!, capabilities: [{ id: "records.find", category: "read", label: "Find records" }] };
  for (const selected of [true, false]) for (const available of [web, web.slice(0, 1), web.slice(1)]) {
    const registered = [...available, other];
    const input = { ...base, canonicalState: { ...base.canonicalState, intent: { ...base.canonicalState.intent,
      requiredToolSourceIds: [], userInput: "Find a primary announcement for this topic" } },
      availableTools: registered, availableToolNames: registered.map(tool => tool.name),
      availableCapabilities: planningCapabilitiesFromTools(registered) };
    const planner = new GoalExecutionPlanner({ limits: TEST_MODEL_LIMITS, complete: async request => {
      const facts = JSON.parse(request.runtimeContext!.content);
      const candidate = facts.capabilities.find((c: any) => c.id === "web_research");
      assert.deepEqual(candidate.operations.map((operation: any) => operation.purpose),
        available.map(tool => tool.description.split(". ")[0] + "."));
      assert.ok(!JSON.stringify(facts).includes("inputSchema"));
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "choice", name: "select_methods",
        arguments: { capabilityIds: [selected ? "web_research" : "records.find"] } }] };
    } });
    const proposal = await planner.plan(input);
    const plan = admitPlan({ runId: input.runId, canonicalState: input.canonicalState, proposal,
      localMethodSelection: "at_dispatch", admissionPolicy: "progressive-v1", availableSkills: [],
      availableTools: registered, availableToolNames: new Set(input.availableToolNames), availableCapabilities: input.availableCapabilities });
    assert.deepEqual(plan.steps[0]!.executionBinding.resolvedToolNames, selected ? available.map(tool => tool.name) : [other.name]);
  }
});

test("base operations alone need no planning call and are distinct from selectable methods", async () => {
  const base = task();
  const registered = registeredTestTools(["computer_read_file", "computer_write_file", "computer_run_command"]);
  const input = { ...base, canonicalState: { ...base.canonicalState,
    intent: { ...base.canonicalState.intent, requiredToolSourceIds: [] } },
    availableTools: registered, availableToolNames: registered.map(tool => tool.name),
    availableCapabilities: planningCapabilitiesFromTools(registered) };
  let calls = 0;
  const planner = new GoalExecutionPlanner({ limits: TEST_MODEL_LIMITS, complete: async request => {
    calls++;
    const facts = JSON.parse(request.runtimeContext!.content);
    assert.deepEqual(facts.capabilities.map((item: any) => item.id), ["external.query"]);
    assert.match(JSON.stringify(facts.baseOperations), /Run an executable/);
    assert.doesNotMatch(JSON.stringify(facts.baseOperations), /Fetch a web page|Search the web|inputSchema/);
    assert.equal(JSON.stringify(request.tools).includes("web_research"), false);
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "choose", name: "select_methods", arguments: {} }] };
  } });
  const plan = await planner.plan(input);
  assert.deepEqual(plan.steps[0].requiredCapabilities, []);
  assert.equal(calls, 0);
  const admitted = admitPlan({ runId: input.runId, canonicalState: input.canonicalState, proposal: plan,
    localMethodSelection: "at_dispatch", admissionPolicy: "progressive-v1", availableSkills: [],
    availableTools: registered, availableToolNames: new Set(input.availableToolNames), availableCapabilities: input.availableCapabilities });
  const webEvidence = admitted.steps[0]!.executionBinding.evidenceProducers.find(p =>
    p.capabilityId === "web_research" && p.evidenceKind === "source_summary");
  assert.equal(webEvidence, undefined);
  const other = { name: "records", description: "Read records", capabilities: [{ id: "external.query", category: "lookup" }] };
  const mixed = await planner.plan({ ...input, availableTools: [...registered, other],
    availableToolNames: [...input.availableToolNames.filter(name => name !== "websearch"), other.name] });
  assert.equal(calls, 1);
  assert.deepEqual(mixed.steps[0].requiredCapabilities, []);
});
