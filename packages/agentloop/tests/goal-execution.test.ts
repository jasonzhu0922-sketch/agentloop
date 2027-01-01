import { conversationDecisionArguments } from "./runtime-test-helpers.ts";
import { affectedInputConsumers, inputUseKeys, selectedFiles } from "../src/planning/selected-inputs.ts";
import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testPlanner } from "./fixtures/in-memory-decisions.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import { conversationDecisionToolName } from "./runtime-test-helpers.ts";
import { createWebTools } from "../src/tools/web-tools.ts";
import { registeredTestTools } from "./registered-runtime-tools.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { PlanningRuntime, executionPlanningOptions, missingGoalExecutionSources } from "../src/planning/goal-execution.ts";
import { compilePlanDraft } from "../src/planning/planner.ts";
import { admitPlan } from "../src/planning/admission.ts";
import { InitialPlanning } from "../src/planning/initial-planning.ts";
import { publicRunEvent } from "../src/runtime/runtime-event-query-service.ts";
import { planningCheckpointFromEvents } from "../src/planning/planning-checkpoint.ts";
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
test("current work, graph, recovery and admission inherit the resolved goal without rewriting local work", async () => {
  const userInput = "Use the corrected figure instead.";
  const effectiveGoal = "Report the corrected closing balance for the original period.";
  const taskIntent = { schema: "agentloop.conversationTaskIntent/v1", operation: "answer", requiresExecution: true,
    deliverables: [{ targetId: "answer", purpose: effectiveGoal, expectedArtifactCount: 1, action: "none", kind: "none", surface: "conversation" }],
  } as const;
  const canonicalState = createCanonicalRunState({ runId: "inherited-goal", userInput,
    executionProtocol: { orchestration: "goal-execution-v1", planningDraft: "v2", stepCandidateControl: false },
    turnResolution: { schema: "agentloop.conversationTurnResolution/v3", mode: "execute", relation: "refine_prior", effectiveGoal,
      userConstraints: ["original period"], taskIntent,  evidenceStrategy: "none",
      evidenceDemand: "none", inputs: [], memoryAction: "none",
      memoryIntents: [], requiredCapabilityReferences: [], source: "model" },
    understanding: understandTask({ objective: effectiveGoal, evidenceDemand: "none", resolvedTaskIntent: taskIntent }) });
  const input: TaskSpec = { runId: canonicalState.runId, canonicalState, availableSkills: [], availableTools: [], availableToolNames: [] };
  const ordinary = await new PlanningRuntime({ ...testPlanner, descriptor: { ...testPlanner.descriptor, kind: "deterministic" }, prepare: () => ({ kind: "proposal", proposal: { skillIds: [], capabilityIds: [] } }) }, {} as any).plan(input);
  assert.equal(ordinary.goal, effectiveGoal);
  assert.equal(ordinary.steps[0]!.objective, effectiveGoal);
  const objective = "Summarize the available balance.";
  for (const scope of [input, { ...input, planningPurpose: "replan" as const }]) {
    const proposal = compilePlanDraft({ schema: "agentloop.planDraft/v2", leaves: [
      { key: "local", objective, targetIds: ["answer"], execution: { kind: "conversation" } },
    ] }, scope);
    assert.equal(proposal.goal, effectiveGoal);
    assert.equal(proposal.steps[0]!.objective, objective);
    const criterion = proposal.steps[0]!.successCriteria.find(c => c.id === "requested_goal")!;
    assert.ok(criterion.description.includes(effectiveGoal));
    assert.equal(criterion.basis?.requirement, effectiveGoal);
  }
  const admitted = admitPlan({ runId: input.runId, canonicalState, availableSkills: [], availableToolNames: new Set(),
    proposal: { ...ordinary, goal: "A different goal proposed by the host" }, localMethodSelection: "at_dispatch" });
  assert.equal(admitted.goal, effectiveGoal);
  assert.deepEqual(admitted.steps[0]!.executionBinding.targetIds, ["answer"]);
});

test("only admitted consumers receive a bound original, independent of delivery ownership", () => {
  const userInput = "Analyze the selected notes and present the conclusion.";
  const intent = { schema: "agentloop.conversationTaskIntent/v1", operation: "analysis", requiresExecution: true,
    deliverables: [{ targetId: "answer", purpose: userInput, expectedArtifactCount: 1, action: "none", kind: "none", surface: "conversation" }],
  } as const;
  const canonicalState = createCanonicalRunState({ runId: "selected-input", userInput,
    executionProtocol: { orchestration: "goal-execution-v1", planningDraft: "v2", stepCandidateControl: false },
    turnResolution: { schema: "agentloop.conversationTurnResolution/v3", mode: "execute", relation: "new_goal",
      effectiveGoal: userInput, userConstraints: [], taskIntent: intent, inputs: [{ kind: "workspace_file", path: "notes.txt", bytes: 5, sha256: "a".repeat(64) }],
      evidenceStrategy: "none", evidenceDemand: "none",
      memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [], source: "model" },
    understanding: understandTask({ objective: userInput, evidenceDemand: "none", resolvedTaskIntent: intent }) });
  const input = { runId: canonicalState.runId, canonicalState, availableSkills: [], availableTools: [], availableToolNames: [] };
  const execution = { kind: "conversation" as const };
  const proposal = compilePlanDraft({ schema: "agentloop.planDraft/v2", leaves: [
    { key: "analyze", objective: "Interpret notes", targetIds: [], inputs: [{ kind: "selected_file", id: selectedFiles(canonicalState.intent.turnResolution)[0]!.id }], execution },
    { key: "present", objective: "Explain conclusions", targetIds: ["answer"], dependsOn: ["analyze"], execution },
  ] }, input);
  const scope = { ...input, availableToolNames: new Set<string>(), proposal };
  const admitted = admitPlan(scope);
  assert.deepEqual(admitted.steps.map(step => step.executionBinding.fileInputIds), [[selectedFiles(canonicalState.intent.turnResolution)[0]!.id], undefined]);
  assert.throws(() => admitPlan({ ...scope, proposal: { ...proposal,
    steps: proposal.steps.map(({ fileInputIds, ...step }) => step) } }), /consume the selected original/);
  assert.throws(() => admitPlan({ ...scope, canonicalState: { ...canonicalState,
    intent: { ...canonicalState.intent, turnResolution: undefined } } }), /Only leaves with a selected original/);
});

async function currentPlan(input = task()) {
  return admitPlan({ runId: input.runId, canonicalState: input.canonicalState, proposal: await new PlanningRuntime({ ...testPlanner, descriptor: { ...testPlanner.descriptor, kind: "deterministic" }, prepare: () => ({ kind: "proposal", proposal: { skillIds: [], capabilityIds: [] } }) }, {} as any).plan(input),
    localMethodSelection: "at_dispatch", admissionPolicy: "progressive-v1", availableSkills: [],
    availableTools: input.availableTools, availableToolNames: new Set(input.availableToolNames), availableCapabilities: input.availableCapabilities });
}

test("current work admits a required generic MCP without preselecting a capability or fabricating an observation", async () => {
  const input = task(), plan = await currentPlan(input), step = plan.steps[0]!;
  assert.equal(step.executionBinding.schema, "agentloop.stepExecutionBinding/v2");
  assert.deepEqual(step.successCriteria.filter(c => c.id.startsWith("analysis_")), []);
  assert.deepEqual(step.executionBinding.requiredToolSourceIds, ["finance"]);
  assert.deepEqual(step.executionBinding.resolvedToolNames, ["finance_query"]);
  assert.deepEqual(step.executionBinding.evidenceProducers.find(item => item.evidenceKind === "source_summary")?.resolvedToolNames, undefined);
  assert.ok(!step.requiredCapabilities.includes("authorized_tool_use"));
  assert.ok(step.evidenceContract?.requiredKinds.includes("source_summary"));
  assert.equal(step.executionBinding.sideEffect, "unknown");
  assert.equal(bindCanonicalPlan(input.canonicalState, plan).targets.answer!.status, "open");
});

test("dispatch-time methods do not bypass missing required sources or legacy Run authority", async () => {
  const input = task();
  await assert.rejects(currentPlan({ ...input, availableToolNames: [], availableTools: [], availableCapabilities: [] }), /unavailable|produce|ToolSource/);
  const legacy = { ...input.canonicalState, executionProtocol: { planningDraft: "v2" as const, stepCandidateControl: false } };
  const proposal = await new PlanningRuntime({ ...testPlanner, descriptor: { ...testPlanner.descriptor, kind: "deterministic" }, prepare: () => ({ kind: "proposal", proposal: { skillIds: [], capabilityIds: [] } }) }, {} as any).plan(input);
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
    const host = new RunService({ decisions: testDecisions, database: db, skills: new SkillService(db), modelFactory: () => ({ limits: TEST_MODEL_LIMITS,
      complete: async () => { throw new Error("Must reject before model dispatch"); } }) });
    await assert.rejects(host.cancel("owner", input.runId), /goal-execution-v1|capable|host/);
  } finally { await db.close(); }
});

function queryTool(read: () => void): RuntimeTool<unknown> {
  return { ...tools[0]!, capabilities: [{ id: "finance.read", category: "query", producesEvidenceKinds: ["source_summary"] }], inputSchema: { type: "object", additionalProperties: false }, effect: "read", executionMode: "parallel", replaySafe: true,
    parse: input => input, execute: async () => { read(); return { amount: 42,
      evidenceReceipt: { schema: "agentloop.toolEvidenceReceipt/v1", evidenceKinds: { satisfied: ["source_summary"], caveated: [], failed: [] } } }; } };
}

test("RunService goes from resolver directly to MCP, persists the selected action, and publishes assessed delivery", async () => {
  const db = new AppDatabase(":memory:");
  let reads = 0, executionTurns = 0, modelPlanning = 0;
  try {
    const runs = new RunService({ decisions: testDecisions, database: db, executionLimits: options, assessmentMode: "advisory", skills: new SkillService(db),
      assessorFactory: () => approvingTestAssessor(), tools: [queryTool(() => reads++)],
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (request.tools.some(tool => tool.name === "submit_outcome_plan")) { modelPlanning++; throw new Error("No model Plan expected"); }
        if (request.runId.startsWith("conversation-turn:")) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "resolve", name: conversationDecisionToolName(request), arguments: conversationDecisionArguments(request, {
          mode: "execute", relation: "new_goal", inputs: [], effectiveGoal: goal,
          taskIntent: { fileRequests: [], operation: "analysis" },
          evidenceStrategy: "source_grounded", userConstraints: [],
          memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [{ kind: "tool_source", reference: "finance", instructionQuote: "Use finance" }],
        }) }] };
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
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database: db, executionLimits: options, assessmentMode: "advisory", skills: new SkillService(db),
      assessorFactory: () => approvingTestAssessor(), tools: grounded ? [queryTool(() => sourceReads++)] : [],
      compiledPlan: () => ({ plan: async task => {
        planning++;
        if (planning > 1) {
          assert.equal(task.canonicalState.targets.answer!.status, "open");
          assert.ok(task.roundResultBindings?.length);
          return new PlanningRuntime({ ...testPlanner, descriptor: { ...testPlanner.descriptor, kind: "deterministic" }, prepare: () => ({ kind: "proposal", proposal: { skillIds: [], capabilityIds: [] } }) }, {} as any).plan(task);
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
        if (request.runId.startsWith("conversation-turn:")) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "resolve", name: conversationDecisionToolName(request), arguments: conversationDecisionArguments(request, {
          mode: "execute", relation: "new_goal", inputs: [], effectiveGoal: objective,
          taskIntent: { fileRequests: [], operation: "analysis" },
          evidenceStrategy: grounded ? "source_grounded" : "none", userConstraints: [],
          memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: grounded ? [{ kind: "tool_source", reference: "finance" }] : [],
        }) }] };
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
    for (const assessmentMode of ["auto_approve", "advisory"] as const)
      assert.doesNotThrow(() => new RunService({ decisions: testDecisions, ...base, executionLimits: options, assessmentMode }));
    assert.throws(() => new RunService({ decisions: testDecisions, ...base, planningDraftProtocol: "v1" } as any), /Removed execution option/);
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
  const planner = new PlanningRuntime(testPlanner, { limits: TEST_MODEL_LIMITS, complete: async request => {
    calls++;
    assert.equal(request.phase, "planning");
    assert.deepEqual(request.tools.map(t => t.name), request.tools.length === 1 ? ["select_methods"]
      : ["select_methods", "request_planning_input", "request_work_graph", "report_unavailable_method"]);
    assert.doesNotMatch(JSON.stringify(request), /PRIVATE-BODY|load_skill|submit_outcome_plan|finance_query/);
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "method", name: "select_methods", arguments: { skillIds: ids, capabilityIds: [] } }] };
  } });
  for (const skip of [task(), { ...input, responseOnly: true },
    { ...input, availableSkills: input.availableSkills.map(skill => ({ ...skill,
      agentLoop: { roles: [], sourceKinds: [], artifactKinds: [], qaKinds: [], requiredToolCapabilities: ["missing.method"] } })) }]) {
    assert.deepEqual((await planner.plan(skip)).selectedSkillIds, []);
  }
  assert.deepEqual((await planner.plan({ ...input, explicitlyRequiredSkillIds: ["suggested"] })).steps[0].skillIds, ["suggested"]);
  assert.equal(calls, 0);
  assert.deepEqual((await planner.plan(input)).steps[0].skillIds, []);
  assert.equal(calls, 1);
  const unranked = { ...input, selectedSkillRoles: [], availableSkills: input.availableSkills.map(skill => ({ ...skill,
    agentLoop: { roles: ["qa" as const], sourceKinds: [], artifactKinds: ["document" as const], qaKinds: [] } })) };
  assert.deepEqual((await planner.plan({ ...unranked, proposedMethods: { skillIds: ["suggested"], capabilityIds: [] } })).selectedSkillIds, ["suggested"]);
  assert.equal(calls, 1, "a valid submitted method is inherited without another model decision");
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

test("92b4f475: fixed workflows stay outside the choice, exact repetitions need no repair", async () => {
  const base = methodTask("discovered:docx");
  const tool = { name: "drive", description: "route", capabilities: [{ id: "route.drive", category: "transport" }] };
  const input = { ...base, canonicalState: { ...base.canonicalState, intent: { ...base.canonicalState.intent, requiredToolSourceIds: [] } },
    availableToolNames: [tool.name], availableTools: [tool], explicitlyRequiredSkillIds: ["discovered:docx"] };
  let calls = 0;
  const planner = new PlanningRuntime(testPlanner, { limits: TEST_MODEL_LIMITS, complete: async request => {
    calls++;
    const schema = request.tools[0].inputSchema as any;
    assert.deepEqual(schema.required, ["capabilityIds"]);
    assert.equal(schema.properties.skillIds, undefined);
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "m", name: "select_methods",
      arguments: { skillIds: ["discovered:docx"], capabilityIds: [] } }] };
  } });
  assert.deepEqual((await planner.plan(input)).selectedSkillIds, ["discovered:docx"]);
  assert.deepEqual((await planner.plan({ ...input, proposedMethods: { skillIds: [], capabilityIds: ["route.drive"] } }))
    .steps[0].requiredCapabilities, ["route.drive"]);
  assert.equal(calls, 1);
});

test("a malformed category preserves the other decision, and a corrected array replaces its draft", async () => {
  const base = methodTask("keep");
  const tool = { name: "query", description: "lookup", capabilities: [{ id: "records.find", category: "lookup" }] };
  const input = { ...base, canonicalState: { ...base.canonicalState, intent: { ...base.canonicalState.intent, requiredToolSourceIds: [] } },
    availableTools: [tool], availableToolNames: [tool.name] };
  for (const invalid of [42, ["records.find", "not-an-id"], undefined]) {
    let calls = 0;
    const planner = new PlanningRuntime(testPlanner, { limits: TEST_MODEL_LIMITS, complete: async request => {
      if (++calls === 2) {
        assert.deepEqual(request.tools.map(t => t.name), ["select_methods"]);
        assert.deepEqual(Object.keys((request.tools[0].inputSchema as any).properties), ["capabilityIds"]);
        assert.deepEqual(JSON.parse(request.runtimeContext!.content).correction.candidate.skillIds, ["keep"]);
      }
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "m", name: "select_methods",
        arguments: calls === 1 ? { skillIds: ["keep"], ...(invalid === undefined ? {} : { capabilityIds: invalid }) } : { capabilityIds: [] } }] };
    } });
    const plan = await planner.plan(input);
    assert.equal(calls, 2);
    assert.deepEqual(plan.selectedSkillIds, ["keep"]);
    assert.deepEqual(plan.steps[0].requiredCapabilities, []);
  }
});

test("renaming a rejected ID stops locally with bounded diagnostics, without planner confirmation", async () => {
  let calls = 0;
  const events: any[] = [];
  const planner = new PlanningRuntime(testPlanner, { limits: TEST_MODEL_LIMITS, complete: async () => ({
    content: "", finishReason: "tool_calls", toolCalls: [{ id: "m", name: "select_methods",
      arguments: { skillIds: ["PRIVATE-UNKNOWN-" + ++calls] } }],
  }) }, 8);
  await assert.rejects(planner.plan(methodTask("offered"), undefined, async e => { events.push(e); }),
    (error: any) => error.details.initialPlanningTechnicalFailure === true && error.details.initialPlanningReason === "no_progress");
  assert.equal(calls, 2);
  const rejected = events.filter(e => e.type === "planning.draft.rejected");
  assert.equal(rejected.length, 2);
  assert.equal(rejected[1].data.diagnostics[0].pointer, "/skillIds/0");
  assert.equal(rejected[1].data.reason, "no_progress");
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE-UNKNOWN/);
});

test("diagnostic sample size does not change the progress test for long invalid selections", async () => {
  let calls = 0;
  const planner = new PlanningRuntime(testPlanner, { limits: TEST_MODEL_LIMITS, complete: async () => {
    const count = [10, 9, 0][calls++]!;
    const skillIds = Array.from({ length: count }, (_, i) => "unknown-" + i);
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "m", name: "select_methods", arguments: { skillIds } }] };
  } }, 3);
  const events: any[] = [];
  assert.deepEqual((await planner.plan(methodTask("allowed"), undefined, e => { events.push(e); })).selectedSkillIds, []);
  assert.deepEqual(events.filter(e => e.type === "planning.draft.rejected").map(e => e.data.remainingConflicts), [10, 9]);
  assert.equal(calls, 3);
});

test("cancellation at request start and after provider return prevents method submission", async () => {
  for (const when of ["before", "started", "received"]) {
    const controller = new AbortController();
    const events: string[] = [];
    let dispatched = 0;
    const planner = new PlanningRuntime(testPlanner, { limits: TEST_MODEL_LIMITS, complete: async () => {
      dispatched++;
      controller.abort();
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "s", name: "select_methods", arguments: { skillIds: [] } }] };
    } });
    if (when === "before") controller.abort();
    await assert.rejects(planner.plan(methodTask("allowed"), controller.signal, event => {
      events.push(event.type);
      if (when === "started" && event.type === "planning.turn.started") controller.abort();
    }), { code: "CANCELLED" });
    assert.equal(events.includes("planning.turn.started"), when !== "before");
    assert.equal(dispatched, when === "received" ? 1 : 0);
    assert.ok(!events.includes("planning.draft.received"));
  }
});

test("unadmitted methods resume only with their producing strategy and contract", async () => {
  const input = methodTask("offered");
  const events: any[] = [];
  let calls = 0;
  const delegate = new PlanningRuntime(testPlanner, { limits: TEST_MODEL_LIMITS, complete: async () => {
    calls++;
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "m", name: "select_methods",
      arguments: { skillIds: calls === 1 ? ["offered"] : [] } }] };
  } });
  const identity = { kind: "model" as const, id: "test.planner", version: "1" };
  const planner = { identity, plan: delegate.plan.bind(delegate) };
  await assert.rejects(new InitialPlanning(planner, []).propose(input, undefined, event => {
    events.push(event);
    if (event.type === "planning.draft.received") throw Error("paused before admission");
  }), /paused before admission/);
  const last = events.at(-1);
  assert.equal(last.data.privateDecisionScope.version, identity.version);
  const visible = publicRunEvent({ ...last, seq: 1, createdAt: 0 });
  assert.ok(!("privateDecisionScope" in visible.data || "privatePlanDraft" in visible.data));
  const same = await new InitialPlanning(planner, events).propose(input);
  assert.deepEqual(same.selectedSkillIds, ["offered"]);
  assert.equal(calls, 1);
  for (const changed of [{ ...identity, version: "2" }, { ...identity, id: "other" }, undefined]) {
    const result = await new InitialPlanning({ ...planner, identity: changed }, events).propose(input);
    assert.deepEqual(result.selectedSkillIds, []);
  }
  const other = { ...last, data: { ...last.data, privateDecisionScope: { ...last.data.privateDecisionScope, contract: "different" } } };
  const replacement = await new InitialPlanning(planner, [...events, other]).propose(input);
  assert.deepEqual(replacement.selectedSkillIds, []);
  assert.equal(calls, 5);
});

test("host strategy cancellation fences invocation and return", async () => {
  const input = methodTask("offered");
  const controller = new AbortController();
  let calls = 0;
  const initial = new InitialPlanning({ plan: async task => {
    calls++;
    controller.abort();
    return new PlanningRuntime({ ...testPlanner, descriptor: { ...testPlanner.descriptor, kind: "deterministic" }, prepare: () => ({ kind: "proposal", proposal: { skillIds: [], capabilityIds: [] } }) }, {} as any).plan(task);
  } }, []);
  await assert.rejects(initial.propose(input, controller.signal), { code: "CANCELLED" });
  await assert.rejects(initial.propose(input, controller.signal), { code: "CANCELLED" });
  assert.equal(calls, 1);
});

test("method requests survive interruption before any draft and during a local correction", async () => {
  for (const rejected of [false, true]) {
    const events: any[] = [];
    const input = methodTask("allowed");
    const limit = rejected ? 3 : 2;
    let calls = 0;
    const planner = new PlanningRuntime(testPlanner, { limits: TEST_MODEL_LIMITS, complete: async request => {
      ++calls;
      if (calls === limit - 1) throw Error("interrupted before response");
      if (calls === limit) {
        assert.ok(!request.tools.some(tool => tool.name === "request_work_graph"));
        assert.equal(request.tools.length, rejected ? 1 : 3);
      }
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "m", name: "select_methods",
        arguments: { skillIds: [calls === limit ? "allowed" : "invalid"] } }] };
    } }, limit);
    const save = (event: any) => { events.push(event); };
    await assert.rejects(planner.plan(input, undefined, save), /interrupted before response/);
    const checkpoint = planningCheckpointFromEvents(events);
    assert.equal(checkpoint?.dispatchedTurn, limit - 1);
    assert.equal(checkpoint?.revision, rejected ? 1 : 0);
    const resume = { ...input, planningCheckpoint: checkpoint };
    assert.deepEqual((await planner.plan(resume, undefined, save)).selectedSkillIds, ["allowed"]);
    assert.deepEqual(events.filter(e => e.type === "planning.turn.started").map(e => e.data.turn),
      rejected ? [1, 2, 3] : [1, 2]);
    const last = events.findLastIndex(e => e.type === "planning.turn.started");
    const interrupted = planningCheckpointFromEvents(events.slice(0, last + 1));
    await assert.rejects(planner.plan({ ...input, planningCheckpoint: interrupted }),
      (error: any) => error.details.initialPlanningReason === "correction_budget");
    assert.equal(calls, limit);
    assert.equal(planningCheckpointFromEvents([...events, { type: "plan.admitted", data: {} }]), undefined);
  }
});

test("a graph request outside the offered controls cannot switch the decision", async () => {
  const events: any[] = [];
  const planner = new PlanningRuntime(testPlanner, { limits: TEST_MODEL_LIMITS, complete: async request => {
    assert.ok(!request.tools.some(tool => tool.name === "request_work_graph"));
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "g", name: "request_work_graph", arguments: {} }] };
  } }, 1);
  await assert.rejects(planner.plan(methodTask("offered"), undefined, e => { events.push(e); }),
    (error: any) => error.details.initialPlanningReason === "correction_budget");
  assert.ok(!events.some(e => e.type === "planning.graph.requested"));
});

test("graph request resumes directly on the same basis and shares method budget", async () => {
  const input = methodTask("offered");
  const events: any[] = [];
  const controls: string[] = [];
  const model = { limits: TEST_MODEL_LIMITS, complete: async (request: any) => {
    const name = request.tools[0].name;
    controls.push(name);
    if (name === "submit_outcome_plan") {
      assert.doesNotMatch(request.runtimeContext.content, /planDraftCorrection/);
      throw Error("graph entered");
    }
    return { content: "", finishReason: "tool_calls" as const, toolCalls: [{ id: "graph", name: "request_work_graph", arguments: {} }] };
  } };
  const planner = new PlanningRuntime(testPlanner, model, 2);
  await assert.rejects(planner.plan(input, undefined, event => {
    events.push(event);
    if (event.type === "planning.graph.requested") throw Error("interrupted");
  }), /interrupted/);
  const resumed = { ...input, planningCheckpoint: planningCheckpointFromEvents(events) };
  await assert.rejects(new PlanningRuntime(testPlanner, model, 1).plan(resumed), /budget exhausted/);
  assert.deepEqual(controls, ["select_methods"]);
  await assert.rejects(planner.plan(resumed, undefined, event => { events.push(event); }), /graph entered/);
  assert.deepEqual(controls, ["select_methods", "submit_outcome_plan"]);
  const interrupted = planningCheckpointFromEvents(events);
  assert.equal(interrupted?.dispatchedTurn, 2);
  await assert.rejects(planner.plan({ ...input, planningCheckpoint: interrupted }), /budget exhausted/);
  assert.equal(controls.length, 2);
  assert.deepEqual(events.filter(e => e.type === "planning.turn.started").map(e => e.data.turn), [1, 2]);
  await assert.rejects(planner.plan({ ...methodTask("changed"), planningCheckpoint: resumed.planningCheckpoint }), /graph entered/);
  assert.deepEqual(controls.slice(2), ["select_methods", "submit_outcome_plan"]);
});

test("method corrections resume only on the same basis and cannot restart after no progress", async () => {
  const events: any[] = [];
  const input = methodTask("allowed");
  let calls = 0;
  const planner = new PlanningRuntime(testPlanner, { limits: TEST_MODEL_LIMITS, complete: async request => {
    calls++;
    if (calls === 2) assert.equal(request.tools.length, 1);
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "m", name: "select_methods",
      arguments: { skillIds: ["invalid-" + calls] } }] };
  } });
  await assert.rejects(planner.plan(input, undefined, event => {
    events.push(event);
    if (event.type === "planning.draft.rejected") throw Error("interrupted");
  }), /interrupted/);
  const resume = () => planner.plan({ ...input, planningCheckpoint: planningCheckpointFromEvents(events) },
    undefined, event => { events.push(event); });
  await assert.rejects(resume(), /outside/);
  await assert.rejects(resume(), /outside/);
  assert.equal(calls, 2);
  const changed = new PlanningRuntime(testPlanner, { limits: TEST_MODEL_LIMITS, complete: async request => {
    assert.equal(request.tools.length, 4);
    assert.doesNotMatch(JSON.stringify(request), /allowed|invalid-/);
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "m", name: "select_methods", arguments: { skillIds: ["new"] } }] };
  } });
  assert.deepEqual((await changed.plan({ ...methodTask("new"), planningCheckpoint: planningCheckpointFromEvents(events) })).selectedSkillIds, ["new"]);
});

for (const grounded of [false, true]) test("stopped method selection preserves only an independent, validated operation, grounded=" + grounded, async t => {
  const database = new AppDatabase(":memory:");
  const skills = new SkillService(database);
  const skill = await skills.create("owner", { name: "suggestion", description: "Analyse", instructions: "PRIVATE-UNSELECTED" });
  const input = "Read the amount.";
  let selections = 0, reads = 0;
  const tool: RuntimeTool = {
    name: "read_amount", description: "Read amount", effect: "read", executionMode: "parallel", replaySafe: true,
    capabilities: [{ id: "amount.read", category: "business", description: "Read amount" }],
    inputSchema: { type: "object", properties: {} }, parse: value => value, execute: async () => {
      reads++;
      return { amount: 42, evidenceReceipt: { schema: "agentloop.toolEvidenceReceipt/v1",
        evidenceKinds: { satisfied: ["source_summary"], caveated: [], failed: [] } } };
    },
  };
  const runs = new RunService({ decisions: testDecisions, database, skills, tools: [tool], assessmentMode: "auto_approve",
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      const name = request.tools[0].name;
      if (name === "submit_first_decision") {
        const args = { skillIds: [skill.id, "bad-" + ++selections],
          ...(selections === 1 ? { evidenceStrategy: "source_grounded", taskIntent: { fileRequests: [] },
            capabilityIds: grounded ? ["amount.read"] : [] } : {}) };
        return { content: "", finishReason: "tool_calls", toolCalls: [{ name, id: name, arguments: args }] };
      }
      assert.equal(grounded, true);
      assert.ok(request.tools.some(item => item.name === tool.name));
      assert.doesNotMatch(JSON.stringify(request), /PRIVATE-UNSELECTED/);
      return reads ? { content: "The amount is 42.", finishReason: "stop", toolCalls: [] }
        : { content: "", finishReason: "tool_calls", toolCalls: [{ id: "read", name: tool.name, arguments: {} }] };
    } }) });
  t.after(async () => { await runs.closeRunEvents(); await database.close(); });
  const run = await runs.startConversation("owner", input);
  await runs.whenRunIdle(run.id);
  const result = await runs.get("owner", run.id);
  const events = await runs.events("owner", run.id);
  assert.equal(selections, 2);
  assert.equal(result.status, grounded ? "completed" : "failed", JSON.stringify(events.filter(e => e.type === "run.failed")));
  assert.equal(reads, Number(grounded));
  assert.equal(events.filter(e => e.type === "plan.admitted").length, Number(grounded));
  assert.ok(!events.some(e => e.type === "run.waiting_user" || e.type === "planning.draft.received"));
  if (grounded) assert.match(result.output!, /42/);
  else assert.match(result.output!, /method/i);
});

test("a malformed correction cannot reopen an exhausted selection or accept an invalid array on resume", async () => {
  const input = methodTask("optional");
  const events: any[] = [];
  let calls = 0;
  const planner = new PlanningRuntime(testPlanner, { limits: TEST_MODEL_LIMITS, complete: async () => ++calls === 1 ? {
    content: "", finishReason: "tool_calls", toolCalls: [{ id: "one", name: "select_methods",
      arguments: { skillIds: ["optional", "invalid"] } }],
  } : { content: "invalid", finishReason: "stop", toolCalls: [] } });
  await assert.rejects(planner.plan(input, undefined, event => { events.push(event); }), { code: "PLAN_NOT_ADMITTED" });
  const planningCheckpoint = planningCheckpointFromEvents(events);
  assert.equal(planningCheckpoint?.methodSelection?.stop, "no_progress");
  await assert.rejects(planner.plan({ ...input, planningCheckpoint }), { code: "PLAN_NOT_ADMITTED" });
  assert.equal(calls, 2);
});

test("method protocol failures leave no human confirmation or public draft on the Run", async t => {
  const database = new AppDatabase(":memory:");
  const skills = new SkillService(database);
  await skills.create("owner", { name: "docx", description: "制作报告", instructions: "制作文档" });
  const input = "生成分析报告文件，docx 格式";
  let selections = 0;
  const runs = new RunService({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills, modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
    const name = request.tools[0].name;
    const args = name === "select_methods" ? { skillIds: ["PRIVATE-UNKNOWN-" + ++selections] } :
      { mode: "execute", effectiveGoal: input, taskIntent: { fileRequests: [{ purpose: "报告", requestQuote: input, format: "docx" }] },
        evidenceStrategy: "none", requiredCapabilityReferences: [] };
    return { content: "", finishReason: "tool_calls", toolCalls: [{ name, id: name, arguments: args }] };
  } }) });
  t.after(async () => { await runs.closeRunEvents(); await database.close(); });
  const run = await runs.startConversation("owner", input);
  await runs.whenRunIdle(run.id);
  const events = await runs.events("owner", run.id);
  assert.equal(selections, 2);
  assert.equal((await runs.get("owner", run.id)).status, "failed");
  assert.equal(await runs.currentHumanLoop("owner", run.id), undefined);
  assert.equal(events.filter(e => e.type === "planning.draft.rejected").length, 2);
  const output = (await runs.get("owner", run.id)).output!;
  assert.match(output, /方法/);
  assert.match(output, /未执行/);
  assert.doesNotMatch(output, /skillIds|PLAN_|select_methods|重试/);
  assert.equal(events.find(e => e.type === "run.failed")?.data.output, output);
  assert.doesNotMatch(JSON.stringify(events), /privatePlanDraft|PRIVATE-UNKNOWN|run.waiting_user/);
});

test("method selection cannot invent, duplicate, swap or restore revoked capabilities", async () => {
  const base = task();
  const method = { ...tools[0], capabilities: [{ id: "ledger.balance", category: "app.ledger" }] };
  const input = { ...base, canonicalState: { ...base.canonicalState, intent: { ...base.canonicalState.intent,
    requiredToolSourceIds: [] } }, availableTools: [method], availableCapabilities: planningCapabilitiesFromTools([method]) };
  let args: Record<string, unknown> = { capabilityIds: [] };
  let calls = 0;
  const planner = new PlanningRuntime(testPlanner, { limits: TEST_MODEL_LIMITS, complete: async request => {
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
    const args = JSON.stringify(requests.length === 3 ? { skillIds: ["permitted"], capabilityIds: ["unknown"] }
      : requests.length === 4 ? { capabilityIds: [] } : { skillIds: ["permitted"], capabilityIds: ["live.query"] });
    return Response.json(Model === ResponsesModel
      ? { id: "r", status: "completed", output: [{ type: "function_call", call_id: "s", name: tool.name, arguments: args }] }
      : { choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: "", tool_calls: [
          { id: "s", type: "function", function: { name: tool.name, arguments: args } }] } }] });
  });
  const model = new Model({ baseUrl: "https://fixture.invalid/v1", apiKey: "fixture", model: "fixture",
    contextWindowTokens: 128000, maxOutputTokens: 4096, maxAttempts: 1, promptLayout: layout });
  const planner = new PlanningRuntime(testPlanner, model);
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
  const tool = { name: "live_operation", description: "Read", capabilities: [{ id: "live.query", category: "lookup" }] };
  const proposal = await planner.plan({ ...methodTask("permitted"), availableTools: [tool], availableToolNames: [tool.name] });
  assert.equal(requests.length, 4);
  assert.equal(prefix(requests[2]), prefix(requests[3]));
  assert.deepEqual(proposal.selectedSkillIds, ["permitted"]);
  assert.deepEqual(proposal.steps[0].requiredCapabilities, []);
  const repair = requests[3].tools;
  assert.equal(repair.length, 1);
  const schema = (repair[0].function ?? repair[0]).parameters;
  assert.deepEqual(schema.required, ["capabilityIds"]);
  assert.deepEqual(Object.keys(schema.properties), schema.required);
  assert.equal(schema.properties.capabilityIds.uniqueItems, true);
  assert.deepEqual(schema.properties.capabilityIds.items.enum, ["live.query"]);
  assert.equal(schema.properties.capabilityIds.default, undefined);
  assert.doesNotMatch(JSON.stringify(requests[3]), /withdrawn|removed\.query/);
});

test("an unambiguous native operation binds only its authorized runtime name, without asking Plan again", async () => {
  const base = task();
  const availableTools = ["lookup", "unrelated"].map(toolName => ({ name: "mcp_" + toolName, description: toolName,
    source: { id: "finance", transport: "mcp", toolName }, capabilities: [{ id: "method." + toolName, category: "source_acquisition",
      producesEvidenceKinds: ["source_summary"] }] }));
  const input = { ...base, availableTools, availableToolNames: availableTools.map(tool => tool.name),
    availableCapabilities: planningCapabilitiesFromTools(availableTools),
    canonicalState: { ...base.canonicalState, intent: { ...base.canonicalState.intent,
      turnResolution: { schema: "agentloop.conversationTurnResolution/v3", mode: "execute", relation: "new_goal",
        taskIntent: { schema: "agentloop.conversationTaskIntent/v1", operation: "analysis", requiresExecution: true,
          deliverables: base.canonicalState.intent.understanding.deliverables },
        inputs: [], userConstraints: [], memoryAction: "none", memoryIntents: [], source: "model",
        evidenceStrategy: "source_grounded", evidenceDemand: "source_grounded", requiredCapabilityReferences: [{ kind: "tool", reference: "lookup" }], effectiveGoal: goal } } } } as TaskSpec;
  const proposal = await new PlanningRuntime(testPlanner, { limits: TEST_MODEL_LIMITS, complete: async () => assert.fail("redundant method selection") }).plan(input);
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

test("only an assigned readable upload enables independent work after the last correction, including reopen", async () => {
  const base = methodTask("optional");
  const turnResolution = { mode: "execute", relation: "new_goal", effectiveGoal: "Read these records",
    inputs: [{ kind: "upload", id: upload.id }], requiredCapabilityReferences: [] } as const;
  const input = { ...base, availableTools: registeredTestTools(["read_source"]), availableToolNames: ["read_source"],
    sources: [upload], canonicalState: { ...base.canonicalState, intent: { ...base.canonicalState.intent,
      requiredToolSourceIds: [], turnResolution } } } as unknown as TaskSpec;
  const events: any[] = [];
  let calls = 0;
  const planner = new PlanningRuntime(testPlanner, { limits: TEST_MODEL_LIMITS, complete: async () => ({
    content: "", finishReason: "tool_calls", toolCalls: [{ id: "fail-" + ++calls, name: "select_methods",
      arguments: { skillIds: ["optional", "invalid"] } }],
  }) }, 1);
  const proposal = await planner.plan(input, undefined, event => { events.push(event); });
  assert.deepEqual(proposal.selectedSkillIds, []);
  assert.deepEqual(proposal.steps[0].sourceConstraint?.requiredUploadedSourceIds, [upload.id]);
  assert.ok(events.some(e => e.type === "planning.methods.deferred" && e.data.reason === "correction_budget"
    && e.data.next === "read_selected_upload"));
  const planningCheckpoint = planningCheckpointFromEvents(events);
  const resumed = await planner.plan({ ...input, planningCheckpoint });
  assert.deepEqual(resumed.selectedSkillIds, []);
  assert.equal(calls, 1);
  for (const changed of [{ availableToolNames: [] }, { sources: [{ ...upload, id: "other" }] },
    { sources: [{ ...upload, chunkCount: 0 }] }, { planningPurpose: "replan" as const }]) {
    await assert.rejects(planner.plan({ ...input, ...changed, planningCheckpoint }), { code: "PLAN_NOT_ADMITTED" });
  }
});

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
  const planner = new PlanningRuntime(testPlanner, { limits: TEST_MODEL_LIMITS, complete: async request => {
    const facts = JSON.parse(request.runtimeContext!.content);
    assert.equal(facts.inputs[0].extractedText, "readable");
    assert.equal(facts.inputs[0].chunkCount, 2);
    assert.ok(!JSON.stringify(request).includes("PRIVATE-PREVIEW"));
    if (++count === 1) return { content: "", finishReason: "tool_calls", toolCalls: [
      { id: "error", name: "report_unavailable_method", arguments: { reason: "arbitrary text", missingTextReaderFor: "sample" } }] };
    assert.match(JSON.stringify(facts.correction), /authorized reader/);
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "ok", name: "select_methods", arguments: { skillIds: [] } }] };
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
    const call = { name: "select_methods", arguments: JSON.stringify({ skillIds: [] }) };
    return Response.json(Model === ResponsesModel
      ? { id: "r", status: "completed", output: [{ type: "function_call", call_id: "s", ...call }] }
      : { choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: "", tool_calls: [
          { id: "s", type: "function", function: call }] } }] });
  });
  const model = new Model({ baseUrl: "https://fixture.invalid/v1", apiKey: "fixture", model: "fixture",
    contextWindowTokens: 128000, maxOutputTokens: 4096, maxAttempts: 1, promptLayout: "history-prefix-v1" });
  const planner = new PlanningRuntime(testPlanner, model);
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
  const planner = new PlanningRuntime(testPlanner, { limits: TEST_MODEL_LIMITS, complete: async () => {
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
    const planner = new PlanningRuntime(testPlanner, { limits: TEST_MODEL_LIMITS, complete: async request => {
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
  const planner = new PlanningRuntime(testPlanner, { limits: TEST_MODEL_LIMITS, complete: async request => {
    calls++;
    const facts = JSON.parse(request.runtimeContext!.content);
    assert.deepEqual(facts.capabilities.map((item: any) => item.id), ["external.query"]);
    assert.match(JSON.stringify(facts.baseOperations), /Run an executable/);
    assert.doesNotMatch(JSON.stringify(facts.baseOperations), /Fetch a web page|Search the web|inputSchema/);
    assert.equal(JSON.stringify(request.tools).includes("web_research"), false);
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "choose", name: "select_methods", arguments: { capabilityIds: [] } }] };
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

test("closed graph decisions survive reopen while a preview still needs admission", async () => {
  const task = methodTask("offered");
  const events: any[] = [];
  let calls = 0;
  const planner = new PlanningRuntime(testPlanner, { limits: TEST_MODEL_LIMITS, complete: async () => ({
    content: "", finishReason: "tool_calls", toolCalls: [{ id: "call", name: ++calls === 1 ? "request_work_graph" : "submit_outcome_plan",
      arguments: calls === 1 ? {} : { schema: "agentloop.planDraft/v2", leaves: [] } }],
  }) }, 5);
  await assert.rejects(planner.plan(task, undefined, event => { events.push(event); }));
  const planningCheckpoint = planningCheckpointFromEvents(events);
  assert.ok(planningCheckpoint?.graphStop);
  const previousCalls = calls;
  await assert.rejects(planner.plan({ ...task, planningCheckpoint }), (error: any) => error.details.planningCorrectionExhausted);
  assert.equal(calls, previousCalls);
  const received = events.find(e => e.type === "planning.draft.received" && e.data.purpose !== "method_selection");
  const preview = [received, { type: "planning.outcome_plan.admitted", data: {} }];
  assert.deepEqual(planningCheckpointFromEvents(preview)?.candidate, received.data.privatePlanDraft);
  assert.equal(planningCheckpointFromEvents([...preview, { type: "plan.admitted", data: {} }]), undefined);
});

test("ordinary method selection sees canonical requirements and the requested file action", async () => {
  const input = methodTask("optional");
  const requirements = [{ id: "scope", kind: "scope", statement: "retain the original coverage", basis: "explicit" }] as const;
  const taskIntent = { schema: "agentloop.conversationTaskIntent/v1", operation: "transform_artifact",
    requiresExecution: true, deliverables: [{ targetId: "primary", purpose: goal, expectedArtifactCount: 1,
      kind: "document", surface: "workspace_artifact", format: "txt", action: "modify" }] } as const;
  const canonicalState = createCanonicalRunState({ runId: input.runId, userInput: goal,
    executionProtocol: input.canonicalState.executionProtocol,
    turnResolution: { schema: "agentloop.conversationTurnResolution/v3", mode: "execute", relation: "refine_prior",
      effectiveGoal: goal, requirements, userConstraints: [], taskIntent,  evidenceStrategy: "none",
      evidenceDemand: "none", inputs: [], memoryAction: "none",
      memoryIntents: [], requiredCapabilityReferences: [], source: "model" },
    understanding: understandTask({ objective: goal, resolvedTaskIntent: taskIntent }) });
  let observed = false;
  const planner = new PlanningRuntime(testPlanner, { limits: TEST_MODEL_LIMITS, complete: async invocation => {
    const facts = JSON.parse(invocation.runtimeContext!.content);
    assert.deepEqual(facts.requirements, requirements);
    assert.deepEqual(facts.targets.map(({targetId, action}: any) => [targetId, action]), [["primary", "modify"]]);
    assert.doesNotMatch(JSON.stringify(invocation.tools[0]), /targetIds|deliverables/);
    observed = true;
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "choose", name: "select_methods",
      arguments: { skillIds: [], capabilityIds: [] } }] };
  } });
  await planner.plan({ ...input, canonicalState });
  assert.ok(observed);
});

test("file versions stay bound across sibling changes and invalidate only the dependent path", () => {
  const a = { kind: "prior_artifact", runId: "a", path: "same.txt", sha256: "1".repeat(64) } as const;
  const b = { ...a, runId: "b" };
  const before = { inputs: [a, b] };
  const [first, second] = selectedFiles(before);
  assert.notEqual(first.id, second.id);
  const reordered = { inputs: [{ ...b, quote: "another reference" }, a] };
  assert.deepEqual(inputUseKeys(before.inputs), inputUseKeys(reordered.inputs));
  assert.equal(selectedFiles(reordered)[1].id, first.id);
  const steps: any[] = [
    { id: "a", dependencies: [], executionBinding: { fileInputIds: [first.id] } },
    { id: "b", dependencies: [], executionBinding: { fileInputIds: [second.id] } },
    { id: "d", dependencies: ["a"], executionBinding: {} },
    { id: "final", dependencies: ["b", "d"], executionBinding: {} },
  ];
  assert.deepEqual(affectedInputConsumers(steps, before, reordered), new Set());
  assert.deepEqual(affectedInputConsumers(steps, before, { inputs: [a] }), new Set(["b", "final"]));
  assert.deepEqual(affectedInputConsumers(steps, before, { inputs: [b, { ...a, sha256: "2".repeat(64) }] }),
    new Set(["a", "d", "final"]));
});
