import { testPlanner } from "./fixtures/in-memory-decisions.ts";
import { builtinToolCapabilities } from "../src/planning/capability-catalog.ts";
import { registeredTestTools } from "./registered-runtime-tools.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_MAX_PLANNING_TURNS, MAX_SUPPORTED_PLANNING_TURNS, GraphDecisionRuntime, compilePlanDraft } from "../src/planning/planner.ts";
import { admitPlan } from "../src/planning/admission.ts";
import { applyPlanFieldEdits, readPlanDiagnostics } from "../src/planning/plan-diagnostics.ts";
import type { TaskSpec } from "../src/planning/contracts.ts";
import type { PlanDraftV2Input } from "../src/planning/plan-draft.ts";
import type { ModelAdapter } from "../src/runtime/contracts.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import type { PrivateSkill } from "../src/skills/skill-service.ts";
import { planningCapabilitiesFromTools, planningCapabilitiesFromSkills, skillOperationCapabilityId } from "../src/planning/step-execution-binding.ts";
import { ModelRecoveryPlanner } from "../src/runtime/recovery-planning.ts";
import { TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";
import { AppError } from "../src/shared/errors.ts";

function planningRetryTask(): TaskSpec {
  const tools = [{ capabilities: builtinToolCapabilities("workspace_artifact_write"),  name: "computer_write_file", description: "Write a workspace artifact." }, { capabilities: builtinToolCapabilities("artifact_acceptance"),  name: "verify_artifact_acceptance", description: "Verify the requested artifact structure." }];
  const runId = "run-planning-turn-limit";
  return {
    runId,
    canonicalState: createCanonicalRunState({ runId, userInput: "Create a Markdown report from the approved inputs.", understanding: understandTask({
      objective: "Create a Markdown report from the approved inputs.",
      toolNames: tools.map((tool) => tool.name),
      resolvedTaskIntent: {
        schema: "agentloop.conversationTaskIntent/v1",
        operation: "create_artifact",
        requiresExecution: true,
        deliverables: [{ targetId: "markdown-report", purpose: "Deliver the requested Markdown report.", expectedArtifactCount: 1, action: "create", kind: "document", format: "markdown", surface: "workspace_artifact" }],
      },
    }), now: 1 }),
    availableSkills: [],
    availableToolNames: tools.map((tool) => tool.name),
    availableTools: tools,
  };
}


test("Admission reports a structured missing ToolSource diagnostic for Planner repair", () => {
  const runId = "run-structured-source-diagnostic";
  const sourceId = "baowu-main-data-mcp";
  const taskText = "Use the Baowu MCP to read records.";
  const task = planningRetryTask();
  const canonicalState = createCanonicalRunState({ runId, userInput: taskText,
    understanding: understandTask({ objective: taskText }), requiredToolSourceIds: [sourceId], now: 1 });
  const tool = { name: "mcp_baowu_search", description: "Search.", capabilities: [], source: { id: sourceId,  } };
  const proposal = {
    goal: taskText, schema: "agentloop.outcomePlan/v2" as const, shape: "single_leaf" as const, selectedSkillRoles: [],
    steps: [{ id: "answer", objective: "Read records.", dependencies: [], role: "fact_acquisition" as const,
      skillIds: [], requiredCapabilities: ["authorized_tool_use"], targetIds: [], requiredFacts: [],
      evidenceContract: { requiredKinds: ["source_summary" as const], caveatPolicy: "mark_unverified_facts" as const },
      successCriteria: [{ id: "source_summary", description: "Records are sourced.", source: "planner" as const }] }],
  };
  assert.throws(() => admitPlan({ runId, proposal, canonicalState, availableSkills: [],
    availableToolNames: new Set([tool.name]), availableTools: [tool],
    availableCapabilities: [{ id: "authorized_tool_use", sourceIds: ["other-source"], produces: ["source_summary", "explicit_caveats"],
      sourceKinds: [], sideEffect: "external_read", risk: "medium" }] }), error => {
    const diagnostic = (error as { details?: { planningDiagnostic?: unknown } }).details?.planningDiagnostic as any;
    assert.equal(diagnostic?.schema, "agentloop.planningDiagnostic/v1");
    assert.equal(diagnostic?.kind, "missing_tool_source_binding");
    assert.deepEqual(diagnostic?.requiredSourceIds, [sourceId]);
    assert.deepEqual(diagnostic?.eligibleStepIds, ["answer"]);
    return true;
  });
});

test("Planner records response and proposal failure boundaries without retaining model content", async () => {
  for (const [kind, response, stage] of [
    ["truncated response", { content: "private response", finishReason: "length", toolCalls: [] }, "response"],
    ["invalid proposal", { content: "private response", finishReason: "tool_calls", toolCalls: [
      { id: "invalid", name: "submit_outcome_plan", arguments: {} },
    ] }, "proposal"],
  ] as const) {
    const events: Array<Readonly<Record<string, unknown>>> = [];
    const model: ModelAdapter = {
      limits: { contextWindowTokens: 40_000, maxOutputTokens: 2_048 },
      complete: async () => response,
    };
    await assert.rejects(new GraphDecisionRuntime(testPlanner, model, { maxPlanningTurns: 1 }).plan(
      planningRetryTask(), undefined, async (event) => {
        if (event.type === "planning.contract_failed") events.push(event.data);
      },
    ), kind);
    assert.equal(events.length, 1, kind);
    assert.equal(events[0]!.stage, stage, kind);
    assert.equal(events[0]!.errorCode, "PLANNING_ERROR", kind);
    assert.equal(events[0]!.planningTurn, 1, kind);
    assert.equal(events[0]!.maxPlanningTurns, 1, kind);
    assert.doesNotMatch(JSON.stringify(events[0]), /private response/, kind);
  }
});

test("deterministic response plan owns every canonical conversation delivery target", async () => {
  const runId = "run-deterministic-response-target";
  const targetId = "vertical-privilege-escalation-explanation";
  const canonicalState = createCanonicalRunState({
    runId,
    userInput: "IT 软件安全里面有一个名词叫垂直越权，这个是什么风险？",
    turnResolution: {
      schema: "agentloop.conversationTurnResolution/v3",
      mode: "reply",
      relation: "new_goal",

      effectiveGoal: "Explain vertical privilege escalation as a software security risk.",
      taskIntent: {
        schema: "agentloop.conversationTaskIntent/v1",
        operation: "answer",
        requiresExecution: false,
        deliverables: [{
          targetId,
          purpose: "Explain vertical privilege escalation as a software security risk.",
          expectedArtifactCount: 1,
          action: "none",
          kind: "none",
          surface: "conversation",
        }],
      },
      evidenceStrategy: "none",
      inputs: [],
      evidenceDemand: "none",
      userConstraints: [],
      source: "model",
    },
    understanding: understandTask({
      objective: "Explain vertical privilege escalation as a software security risk.",
      resolvedTaskIntent: {
        schema: "agentloop.conversationTaskIntent/v1",
        operation: "answer",
        requiresExecution: false,
        deliverables: [{
          targetId,
          purpose: "Explain vertical privilege escalation as a software security risk.",
          expectedArtifactCount: 1,
          action: "none",
          kind: "none",
          surface: "conversation",
        }],
      },
    }),
    now: 1,
  });
  const model: ModelAdapter = {
    limits: { contextWindowTokens: 40_000, maxOutputTokens: 2_048 },
    complete: async () => { throw new Error("response-only planning must remain deterministic"); },
  };
  const task: TaskSpec = {
    runId,
    canonicalState,
    responseOnly: true,
    availableSkills: [],
    availableToolNames: [],
    availableTools: [],
  };

  const proposal = await new GraphDecisionRuntime(testPlanner, model).plan(task);
  const withTools = await new GraphDecisionRuntime(testPlanner, model).plan({ ...task, availableToolNames: ["read_source"] });
  assert.deepEqual(withTools.steps[0].requiredCapabilities, ["conversation_delivery"]);
  assert.deepEqual(proposal.steps[0]?.targetIds, [targetId]);

  const admitted = admitPlan({
    runId,
    proposal,
    availableSkills: [],
    availableToolNames: new Set(),
    availableTools: [],
    canonicalState,
  });
  assert.deepEqual(admitted.steps[0]?.executionBinding.targetIds, [targetId]);
  assert.deepEqual(Object.keys(canonicalState.targets), [targetId]);
});

test("Admission scopes artifact evidence to the leaf that owns the workspace target", () => {
  const runId = "run-mixed-delivery-targets";
  const tools = [{ capabilities: builtinToolCapabilities("workspace_artifact_write"),  name: "computer_write_file", description: "Write a workspace artifact." }, { capabilities: builtinToolCapabilities("artifact_acceptance"),  name: "verify_artifact_acceptance", description: "Verify the requested artifact structure." }];
  const canonicalState = createCanonicalRunState({
    runId,
    userInput: "Create the requested DDM artifacts and summarize the execution evidence in chat.",
    understanding: understandTask({
      objective: "Create the requested DDM artifacts and summarize the execution evidence in chat.",
      toolNames: tools.map((tool) => tool.name),
      resolvedTaskIntent: {
        schema: "agentloop.conversationTaskIntent/v1",
        operation: "composite",
        requiresExecution: true,
        deliverables: [
          {
            targetId: "ddm-artifact",
            purpose: "Deliver the requested DDM workspace artifact.",
            expectedArtifactCount: 1,
            action: "create",
            kind: "document",
            format: "markdown",
            surface: "workspace_artifact",
          },
          {
            targetId: "execution-evidence-summary",
            purpose: "Summarize the execution evidence in the conversation.",
            expectedArtifactCount: 1,
            action: "none",
            kind: "none",
            surface: "conversation",
          },
        ],
      },
    }),
    now: 1,
  });

  const admitted = admitPlan({
    runId,
    canonicalState,
    availableSkills: [],
    availableToolNames: new Set(tools.map((tool) => tool.name)),
    availableTools: tools,
    proposal: {
      schema: "agentloop.outcomePlan/v2",
      goal: "Create the DDM artifact and summarize evidence.",
      shape: "fact_then_produce",
      selectedSkillRoles: [],
      selectedSkillIds: [],
      steps: [
        {
          id: "produce-ddm-artifact",
          objective: "Create the requested DDM artifact in the workspace.",
          dependencies: [],
          role: "produce",
          skillIds: [],
          requiredCapabilities: ["workspace_artifact_write"],
          targetIds: ["ddm-artifact"],
          successCriteria: [{ id: "artifact_non_empty", description: "The DDM artifact is non-empty.", source: "planner" }],
          evidenceContract: {
            requiredKinds: ["artifact_path", "artifact_non_empty"],
            caveatPolicy: "mark_unverified_facts",
          },
        },
        {
          id: "final-evidence-summary",
          objective: "Summarize the execution evidence in the conversation.",
          dependencies: ["produce-ddm-artifact"],
          role: "deliver",
          skillIds: [],
          requiredCapabilities: ["conversation_delivery"],
          targetIds: ["execution-evidence-summary"],
          successCriteria: [{ id: "conversation_delivery", description: "The evidence summary is delivered in chat.", source: "planner" }],
          evidenceContract: {
            requiredKinds: ["delivery_receipt"],
            caveatPolicy: "none",
          },
        },
      ],
    },
  });

  const artifactLeaf = admitted.steps.find((step) => step.id === "produce-ddm-artifact");
  const summaryLeaf = admitted.steps.find((step) => step.id === "final-evidence-summary");

  assert.deepEqual(artifactLeaf?.executionBinding.targetIds, ["ddm-artifact"]);
  assert.deepEqual(summaryLeaf?.executionBinding.targetIds, ["execution-evidence-summary"]);
  assert.equal(artifactLeaf?.executionBinding.requiredCapabilities.includes("workspace_artifact_write"), true);
  assert.equal(artifactLeaf?.evidenceContract?.requiredKinds.includes("artifact_path"), true);
  assert.equal(artifactLeaf?.evidenceContract?.requiredKinds.includes("artifact_non_empty"), true);
  assert.equal(summaryLeaf?.executionBinding.requiredCapabilities.includes("workspace_artifact_write"), false);
  assert.equal(summaryLeaf?.executionBinding.requiredCapabilities.includes("artifact_acceptance"), false);
  assert.equal((summaryLeaf?.evidenceContract?.requiredKinds ?? []).some((kind) => kind.startsWith("artifact_") || kind === "format_matches_request"), false);
  assert.deepEqual(summaryLeaf?.successCriteria.map((criterion) => criterion.id), [
    "conversation_delivery",
    "delivery_target:execution-evidence-summary",
  ]);
});

test("GraphDecisionRuntime rejects an unsafe configured planning turn limit", () => {
  const model: ModelAdapter = { limits: TEST_MODEL_LIMITS, complete: async () => { throw Error("invalid configuration must not invoke a model"); } };
  assert.throws(() => new GraphDecisionRuntime(testPlanner, model, { maxPlanningTurns: 0 }), /maxPlanningTurns must be a positive safe integer/);
  assert.throws(() => new GraphDecisionRuntime(testPlanner, model, { maxPlanningTurns: MAX_SUPPORTED_PLANNING_TURNS + 1 }), /maxPlanningTurns must be a positive safe integer/);
});

function sourceTask(required = "requested"): TaskSpec {
  const goal = "Use the requested source to find the record and explain the observed result.";
  const tools = ["requested", "other"].map(id => ({ name: `mcp_${id}_lookup`, description: "Read records",
    capabilities: builtinToolCapabilities("external_api_call"), source: { id } }));
  return { runId: "v2-source", availableSkills: [], availableTools: tools, availableToolNames: tools.map(tool => tool.name),
    availableCapabilities: planningCapabilitiesFromTools(tools),
    canonicalState: createCanonicalRunState({ runId: "v2-source", userInput: goal, requiredToolSourceIds: [required],
      understanding: understandTask({ objective: goal, evidenceDemand: "strict_user_source", resolvedTaskIntent: {
        schema: "agentloop.conversationTaskIntent/v1", operation: "lookup", requiresExecution: true,
        deliverables: [{ targetId: "answer", purpose: goal, expectedArtifactCount: 1, surface: "conversation", action: "none", kind: "none" }],
      } }) }) };
}
function sourceDraft(task: TaskSpec): PlanDraftV2Input {
  return { schema: "agentloop.planDraft/v2", leaves: [{ key: "lookup", objective: task.canonicalState.intent.userInput,
    role: "produce", targetIds: ["answer"], execution: { kind: "capabilities", capabilityIds: ["external_api_call", "conversation_delivery"] } }] };
}
function admitDraft(task: TaskSpec, draft: PlanDraftV2Input) {
  return admitPlan({ ...task, proposal: compilePlanDraft(draft, task), availableToolNames: new Set(task.availableToolNames),
    availableUploadedSourceIds: task.sources?.map(source => source.id),
    availableVisibleDirectoryIds: task.visibleDirectories?.map(directory => directory.id) });
}
for (const withWorkflow of [false, true]) test(`file delivery retains its source method and chosen workflow (workflow=${withWorkflow})`, () => {
  const tools = [...sourceTask().availableTools!, { capabilities: builtinToolCapabilities("workspace_artifact_write"),  name: "computer_write_file", description: "Write the requested Markdown file" },
    { capabilities: builtinToolCapabilities("skill_instruction_load"),  name: "load_skill", description: "Load an authorized workflow" }];
  const goal = "Use the requested source and create a Markdown report from the observed record.";
  const skills = withWorkflow ? [{ id: "report-workflow", name: "report-workflow", description: "Use records to build the requested report" } as PrivateSkill] : [];
  const canonicalState = createCanonicalRunState({ runId: "source-file-v2", userInput: goal, requiredToolSourceIds: ["requested"],
    understanding: understandTask({ objective: goal, evidenceDemand: "strict_user_source", resolvedTaskIntent: {
      schema: "agentloop.conversationTaskIntent/v1", operation: "create_artifact", requiresExecution: true,
      deliverables: [{ targetId: "report", purpose: goal, expectedArtifactCount: 1, surface: "workspace_artifact", action: "create", kind: "document", format: "markdown" }],
    } }) });
  const task: TaskSpec = { runId: canonicalState.runId, canonicalState, availableSkills: skills, availableTools: tools,
    availableToolNames: tools.map(tool => tool.name), availableCapabilities: planningCapabilitiesFromTools(tools) };
  const capabilities = ["external_api_call", "workspace_artifact_write"];
  const draft: PlanDraftV2Input = { schema: "agentloop.planDraft/v2", leaves: [{ key: "report", objective: goal, targetIds: ["report"],
    execution: withWorkflow ? { kind: "skills", bindings: [{ skillId: "report-workflow", role: "primary_builder", reason: "Build the requested report" }],
      additionalCapabilityIds: capabilities } : { kind: "capabilities", capabilityIds: capabilities } }] };
  const plan = admitDraft(task, draft), step = plan.steps[0]!;
  assert.ok(step.executionBinding.resolvedToolNames.includes("mcp_requested_lookup"));
  assert.ok(step.executionBinding.resolvedToolNames.includes("computer_write_file"));
  assert.equal(step.executionBinding.resolvedToolNames.includes("mcp_other_lookup"), false);
  assert.deepEqual(step.skillIds, withWorkflow ? ["report-workflow"] : []);
  assert.deepEqual(step.executionBinding.targetIds, ["report"]);
});
test("v2 source lookup binds the canonical source once without forcing an acquisition/delivery split", async () => {
  const task = sourceTask(); let calls = 0;
  const proposal = await new GraphDecisionRuntime(testPlanner, { limits: TEST_MODEL_LIMITS, async complete(request) {
    calls++;
    const schema = request.tools.find(tool => tool.name === "submit_outcome_plan")!.inputSchema as any;
    assert.equal(schema.properties.schema.const, "agentloop.planDraft/v2");
    assert.equal(schema.properties.leaves.items.properties.sourceConstraint, undefined);
    assert.equal(schema.properties.leaves.items.properties.requiredFacts, undefined);
    assert.deepEqual(schema.properties.leaves.items.properties.inputs.items.properties.kind.enum, ["result", "uploaded_source", "visible_directory"]);
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "plan", name: "submit_outcome_plan", arguments: sourceDraft(task) }] };
  } }, { maxPlanningTurns: 1 }).plan(task);
  const plan = admitPlan({ ...task, proposal, availableToolNames: new Set(task.availableToolNames) });
  assert.equal(calls, 1); assert.equal(plan.steps.length, 1);
  assert.deepEqual(plan.steps[0]!.executionBinding.requiredToolSourceIds, ["requested"]);
  assert.deepEqual(plan.steps[0]!.executionBinding.resolvedToolNames, ["mcp_requested_lookup"]);
  assert.equal(plan.steps[0]!.evidence, undefined);
  assert.equal(task.canonicalState.targets.answer!.status, "open");
});
test("a source capability cannot authorize an unavailable canonical source", () => {
  const task = sourceTask("missing");
  assert.throws(() => admitDraft(task, sourceDraft(task)), /source|ToolSource|unavailable/i);
});
test("ToolSource IDs cannot masquerade as uploaded files or visible directories", () => {
  const task = sourceTask();
  for (const kind of ["uploaded_source", "visible_directory"] as const) {
    const draft = sourceDraft(task); draft.leaves[0]!.inputs = [{ kind, id: "requested" }];
    assert.throws(() => admitDraft(task, draft), /input|source|directory/i);
  }
});
test("selected Skill capability closure excludes an unselected provider even when its schema is visible", () => {
  const make = (id: string) => ({ id, name: id, description: "Read source records",
    executionEntrypoints: [{ schemaVersion: "agentloop.skillExecutors/v2", id: "source", description: "Fixture acquisition operation", command: "node", script: "read.mjs", actions: [{ id: "read", description: "Read the fixture source", inputs: [], args: ["read"], result: "Source evidence", effect: "read", replayPolicy: "safe", sourceKinds: ["database"], producesEvidenceKinds: ["source_summary"] }] }],
    agentLoop: { roles: ["source_provider"], artifactKinds: ["none"], sourceKinds: ["database"], qaKinds: [],
      executionProfiles: ["local_script"],  } }) as PrivateSkill;
  const skills = [make("chosen"), make("unselected")];
  const goal = "Read the selected provider records.";
  const canonicalState = createCanonicalRunState({ runId: "closure-v2", userInput: goal, understanding: understandTask({ objective: goal }) });
  const task: TaskSpec = { runId: canonicalState.runId, canonicalState, availableSkills: skills,
    availableToolNames: ["load_skill", "computer_run_command"], availableTools: registeredTestTools(["load_skill", "computer_run_command"]),
    availableCapabilities: [...planningCapabilitiesFromTools(registeredTestTools(["load_skill", "computer_run_command"])), ...planningCapabilitiesFromSkills(skills)] };
  const chosen = skillOperationCapabilityId("chosen", "source", "read"), forbidden = skillOperationCapabilityId("unselected", "source", "read");
  const draft: PlanDraftV2Input = { schema: "agentloop.planDraft/v2", leaves: [{ key: "read", objective: goal,
    role: "fact_acquisition", targetIds: [], execution: { kind: "skills", bindings: [
      { skillId: "chosen", role: "source_provider", reason: "Read the selected source" }],
      additionalCapabilityIds: [chosen, forbidden] } }] };
  assert.throws(() => admitDraft(task, draft), /unknown capabilities|unselected/i);
  draft.leaves[0]!.execution = { kind: "skills", bindings: [{ skillId: "chosen", role: "source_provider", reason: "Read the selected source" }],
    additionalCapabilityIds: [chosen] };
  const plan = admitDraft(task, draft);
  assert.deepEqual(plan.steps[0]!.skillIds, ["chosen"]);
  assert.equal(plan.steps[0]!.requiredCapabilities.includes(forbidden), false);
});
test("v2 future-Result correction retains the requested source, execution method and unrelated objective", async () => {
  const task = sourceTask(), candidate = sourceDraft(task);
  candidate.leaves[0]!.inputs = [{ kind: "result", id: "future-output" }];
  let calls = 0;
  const proposal = await new GraphDecisionRuntime(testPlanner, { limits: TEST_MODEL_LIMITS, async complete(request) {
    if (++calls === 1) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "first", name: "submit_outcome_plan", arguments: candidate }] };
    assert.equal(request.tools[0]!.name, "submit_plan_field_correction");
    const correction = JSON.parse(request.runtimeContext!.promptSections!.sections.find(section => section.key === "runtime.correction")!.content);
    assert.deepEqual(correction.candidate.leaves[0].execution, candidate.leaves[0]!.execution);
    assert.equal(correction.candidate.leaves[0].objective, candidate.leaves[0]!.objective);
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "fix", name: "submit_plan_field_correction",
      arguments: { expectedRevision: correction.revision, edits: [{ pointer: "/leaves/0/inputs/0", remove: true }] } }] };
  } }, { maxPlanningTurns: 2 }).plan(task);
  assert.equal(calls, 2);
  const plan = admitPlan({ ...task, proposal, availableToolNames: new Set(task.availableToolNames) });
  assert.deepEqual(plan.steps[0]!.executionBinding.requiredToolSourceIds, ["requested"]);
  assert.equal(plan.steps[0]!.objective, candidate.leaves[0]!.objective);
});
for (const maxPlanningTurns of [1, DEFAULT_MAX_PLANNING_TURNS]) {
  test(`unchanged invalid source decisions stop within the configured ${maxPlanningTurns}-turn budget`, async () => {
    const task = sourceTask(), candidate = sourceDraft(task); let calls = 0;
    candidate.leaves[0]!.execution = { kind: "capabilities", capabilityIds: ["capability_not_available_in_this_run"] };
    await assert.rejects(new GraphDecisionRuntime(testPlanner, { limits: TEST_MODEL_LIMITS, async complete() {
      calls++; return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "bad", name: "submit_outcome_plan", arguments: candidate }] };
    } }, { maxPlanningTurns }).plan(task));
    assert.ok(calls >= 1 && calls <= maxPlanningTurns);
    assert.equal(task.canonicalState.targets.answer!.status, "open");
  });
}
test("v2 duplicate target diagnostics correct only the original ownership fields", () => {
  const task = sourceTask(), candidate = sourceDraft(task);
  candidate.leaves.push({ key: "extra", objective: "Do not alter this independent objective", targetIds: ["answer"],
    execution: { kind: "conversation" } });
  let diagnostics: NonNullable<ReturnType<typeof readPlanDiagnostics>> = [];
  assert.throws(() => compilePlanDraft(candidate, task), error => {
    diagnostics = readPlanDiagnostics(error instanceof AppError ? error.details : undefined) ?? [];
    return diagnostics.some(d => d.pointer.endsWith("/targetIds"));
  });
  const corrected = applyPlanFieldEdits(candidate, 1, diagnostics, { expectedRevision: 1,
    edits: [{ pointer: "/leaves/1/targetIds", value: [] }] }) as PlanDraftV2Input;
  assert.equal(corrected.leaves[1]!.objective, candidate.leaves[1]!.objective);
  assert.deepEqual(corrected.leaves[0]!, candidate.leaves[0]!);
  assert.throws(() => applyPlanFieldEdits(candidate, 1, diagnostics, { expectedRevision: 2, edits: [] }));
});
function boundPriorResultTask(input: {
  readonly runId: string;
  readonly tools: TaskSpec["availableTools"];
}): TaskSpec {
  const priorResult = { schema: "agentloop.resultRef/v1" as const, resultId: "rr_00000000-0000-4000-8000-000000000456" };
  const tools = input.tools ?? [];
  return {
    runId: input.runId,
    canonicalState: createCanonicalRunState({
      runId: input.runId,
      userInput: "Produce the requested DDM model from the previously acquired result without refreshing source data.",
      turnResolution: {
        schema: "agentloop.conversationTurnResolution/v3",
        mode: "execute",
        relation: "continue_prior",
        targetRunId: "prior-run",
        inputs: [{ kind: "result" as const, result: priorResult }],
        effectiveGoal: "Produce the requested DDM model from the prior Runtime Result.",
        taskIntent: {
          schema: "agentloop.conversationTaskIntent/v1",
          operation: "create_artifact",
          requiresExecution: true,
          deliverables: [{ targetId: "ddm-model", purpose: "Deliver the requested DDM model.", expectedArtifactCount: 1, action: "create", kind: "document", format: "markdown", surface: "workspace_artifact" }],
        },
        evidenceStrategy: "none",

        evidenceDemand: "none",
        userConstraints: ["Do not refresh source data."],
        source: "model",
      },
      understanding: understandTask({
      objective: "Produce the requested DDM model from the prior Runtime Result.",
      toolNames: tools.map((tool) => tool.name),
      resolvedTaskIntent: {
        schema: "agentloop.conversationTaskIntent/v1",
        operation: "create_artifact",
        requiresExecution: true,
        deliverables: [{ targetId: "ddm-model", purpose: "Deliver the requested DDM model.", expectedArtifactCount: 1, action: "create", kind: "document", format: "markdown", surface: "workspace_artifact" }],
      },
      }),
      now: 1,
    }),
    availableSkills: [],
    availableToolNames: tools.map((tool) => tool.name),
    availableTools: tools,
    conversationWorkingSet: {
      schema: "conversation.workset/v1",
      conversationId: "conversation-bound-result-source-constraint",
      runCount: 1,
      planCursors: [],
      resultCards: [{
        schema: "agentloop.resultCard/v1",
        result: priorResult,
        kind: "step",
        producer: { runId: "prior-run", planId: "prior-plan", stepId: "ods-facts" },
        goal: "Acquire ODS facts",
        summary: "Prior ODS schema and record-count observations.",
        summaryTruncated: false,
        characters: 44,
        artifactPaths: [],
        evidenceRefs: ["assessment:ods-facts"],
      }],
      reusableArtifacts: [],
      failedBoundaries: [],
      recommendedCapabilities: { skillIds: [], capabilityIds: [] },
    },
  };
}


test("v2 prior Result selection feeds production without reacquiring the original source", () => {
  const task = boundPriorResultTask({ runId: "prior-v2", tools: [
    { capabilities: builtinToolCapabilities("workspace_artifact_write"),  name: "computer_write_file", description: "Write from supplied results" },
    { name: "mcp_requested_lookup", description: "Fresh records", capabilities: [], source: { id: "requested",  } },
  ] });
  const ref = task.conversationWorkingSet!.resultCards![0]!.result;
  const draft: PlanDraftV2Input = { schema: "agentloop.planDraft/v2", leaves: [{ key: "produce", objective: task.canonicalState.intent.userInput,
    targetIds: ["ddm-model"], inputs: [{ kind: "result", id: ref.resultId }],
    execution: { kind: "capabilities", capabilityIds: ["workspace_artifact_write"] } }] };
  const plan = admitPlan({ ...task, proposal: compilePlanDraft(draft, task), availableResultRefs: [ref],
    availableToolNames: new Set(task.availableToolNames) });
  assert.deepEqual(plan.steps[0]!.executionBinding.inputResultRefs, [ref]);
  assert.equal(plan.steps[0]!.executionBinding.resolvedToolNames.includes("mcp_requested_lookup"), false);
  assert.equal(plan.steps[0]!.executionBinding.requiredToolSourceIds?.length ?? 0, 0);
  draft.leaves[0]!.inputs = [{ kind: "result", id: "rr_11111111-1111-4111-8111-111111111111" }];
  assert.throws(() => admitDraft(task, draft), /Result|input/i);
});
test("Recovery control cannot submit the retired partial plan revision protocol", async () => {
  const task = sourceTask();
  const plan = admitDraft(task, sourceDraft(task));
  await assert.rejects(new ModelRecoveryPlanner({ limits: TEST_MODEL_LIMITS, async complete() {
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "legacy", name: "submit_recovery_decision", arguments: {
      decision: "revise_plan", rationale: "Old partial revision", evidenceRefs: [],
      planRevision: { retainedStepIds: [], steps: [] },
    } }] };
  } }).decide({ runId: task.runId, userInput: task.canonicalState.intent.userInput, canonicalState: task.canonicalState, plan,
    events: [], userResponses: [], action: { id: "recovery", runId: task.runId, kind: "recovery_review", state: "recovery_required",
      revision: 1, fence: 1, attempt: 1, maxAttempts: 3,   metadata: {}, createdAt: 1, updatedAt: 1 } }),
    /current control fields|planDraft\/v2|Invalid recovery control/);
});
