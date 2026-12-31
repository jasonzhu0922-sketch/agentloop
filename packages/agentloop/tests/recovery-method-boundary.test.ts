import assert from "node:assert/strict";
import test from "node:test";
import { admitPlan } from "../src/planning/admission.ts";
import { compileCurrentWork } from "../src/planning/current-work.ts";
import { builtinToolCapabilities } from "../src/planning/capability-catalog.ts";
import type { PlanningToolSummary } from "../src/planning/contracts.ts";
import { createCanonicalRunState, type CanonicalGoalGap } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { ExecutionFailureGuard, executionFailureGap, reconstructExecutionFailureGuardState } from "../src/runtime/execution-failure-guard.ts";
import { blockedRecoveryOperation, canResumeWork, repeatedRecoveryLeaf, sameRecoveryRoute } from "../src/runtime/recovery-planning.ts";
import { runAgentLoop } from "../src/runtime/agent-loop.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";
import { createResultTool } from "../src/tools/result-tool.ts";
import { SkillService, type PrivateSkill } from "../src/skills/skill-service.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { defineToolOutput } from "../src/runtime/tool-output-protocol.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { TEST_MODEL_LIMITS, conversationDecisionResponse, conversationDecisionToolName } from "./runtime-test-helpers.ts";

const goal = "Use library to explain the available edition.";
const skill = (id: string): PrivateSkill => ({ id, name: id, ownerUserId: "owner", description: id, instructions: id,
  contentHash: id.repeat(64), version: 1, sourceKind: "inline", updatedAt: 1 });
const loader = { name: "load_skill", description: "Load", capabilities: builtinToolCapabilities("skill_instruction_load") };
const provider = (name: string, id?: string): PlanningToolSummary => ({
  name, description: name, capabilities: [{ id: "library.read", category: "read" }],
  ...(id ? { requiresSkillActivation: { skillId: id, contentHash: skill(id).contentHash } } : {}),
});
const tools = [loader, provider("inspect", "a")];
function admit(availableTools = tools, skillIds: string[] = [], availableSkills = [skill("a"), skill("b")], recovery = false, requiredToolSourceIds: string[] = []) {
  const runId = "library";
  const canonicalState = createCanonicalRunState({ runId, requiredToolSourceIds, userInput: goal, understanding: understandTask({ objective: goal }) });
  const base = compileCurrentWork({ goal, targets: Object.keys(canonicalState.targets), skillIds, capabilityIds: ["library.read"],
    directories: [], sourceIds: [], uploads: [], refs: [] });
  const inputs = { runId, canonicalState, availableTools, availableToolNames: new Set(availableTools.map(tool => tool.name)), availableSkills };
  if (!recovery) return admitPlan({ ...inputs, proposal: base });
  const currentPlan = admitPlan({ ...inputs, proposal: { ...base, steps: base.steps.map(step => ({ ...step, requiredCapabilities: ["conversation_delivery"] })) } });
  return admitPlan({ ...inputs, currentPlan, proposal: { ...base, replan: true, steps: base.steps.map(step => ({ ...step, id: "repair" })) } });
}

test("ordinary and replacement leaves bind the sole registered prerequisite and its loader", () => {
  for (const recovery of [false, true]) {
    const plan = admit(tools, [], undefined, recovery);
    assert.deepEqual(plan.selectedSkillIds, ["a"]);
    assert.deepEqual(plan.steps[0]!.skillIds, ["a"]);
    assert.deepEqual(plan.steps[0]!.executionBinding.resolvedToolNames.slice().sort(), ["inspect", "load_skill"]);
  }
  const alternatives = [...tools, provider("other", "b")];
  assert.throws(() => admit(alternatives), /Select the providing Skill/);
  assert.deepEqual(admit(alternatives, ["b"]).steps[0]!.executionBinding.resolvedToolNames.slice().sort(), ["load_skill", "other"]);
  assert.deepEqual(admit([...alternatives, provider("direct")]).steps[0]!.executionBinding.resolvedToolNames, ["direct"]);
  assert.throws(() => admit(tools.slice(1)), /skill_instruction_load/);
  assert.throws(() => admit(tools, [], []), /matching Skill version/);
  assert.throws(() => admit(tools, [], [{ ...skill("a"), contentHash: "c".repeat(64) }]), /matching Skill version/);
  assert.throws(() => admit([loader, { ...provider("inspect", "a"), requiresSkillActivation: {
    skillId: "a", contentHash: skill("a").contentHash, packageHash: "e".repeat(64) } }]), /matching Skill version/);
});

test("source scope, required operations and optional methods have distinct authority", () => {
  const sourced = [loader, { ...provider("inspect", "a"), source: { id: "one", transport: "mcp" as const } },
    { ...provider("alternative", "b"), source: { id: "two", transport: "mcp" as const } }];
  const plan = admit(sourced, [], undefined, false, ["two"]);
  assert.deepEqual(plan.selectedSkillIds, ["b"]);
  assert.ok(!plan.steps[0]!.executionBinding.resolvedToolNames.includes("inspect"));
  const dependent: PrivateSkill = { ...skill("a"), agentLoop: { roles: [], sourceKinds: [], artifactKinds: [], qaKinds: [],
    requiredToolCapabilities: ["index.read"], optionalToolCapabilities: ["notes.read"] } };
  const index = { ...provider("index", "b"), capabilities: [{ id: "index.read", category: "read" }] };
  const notes = { ...provider("notes", "c"), capabilities: [{ id: "notes.read", category: "read" }] };
  const available = [dependent, skill("b"), skill("c")];
  assert.throws(() => admit(tools, [], available), /requires unavailable operations/);
  const chained = admit([...tools, index, notes], [], available);
  assert.deepEqual(chained.selectedSkillIds, ["a", "b"]);
  assert.ok(!chained.steps[0]!.executionBinding.resolvedToolNames.includes("notes"));
});

test("resume revalidates version and method ownership without reinterpreting the old plan", () => {
  const plan = admit();
  const input = { action: { stepId: "current", planId: plan.id }, plan: { ...plan, steps: plan.steps.map(step => ({ ...step, status: "running" })) },
    availableTools: tools, availableSkills: [skill("a")] } as any;
  assert.equal(canResumeWork(input), true);
  assert.equal(canResumeWork({ ...input, availableSkills: [skill("b")] }), false);
  assert.equal(canResumeWork({ ...input, availableSkills: [{ ...skill("a"), contentHash: "other" }] }), false);
  assert.equal(canResumeWork({ ...input, availableTools: [loader] }), false);
});

for (const recovery of [false, true]) test("RunService activates the provider before use and delivers, recovery=" + recovery, async () => {
  const database = new AppDatabase(":memory:");
  try {
    const skills = new SkillService(database);
    const method = await skills.create("owner", { name: "edition-reader", description: "Read editions", instructions: "Use only the approved edition." });
    let reads = 0, failed = 0, attempts = 0, revisions = 0;
    const runs = new RunService({ database, skills, decisions: testDecisions, assessmentMode: "auto_approve",
      tools: [...(recovery ? [{ name: "legacy", description: "Read another edition", source: { id: "library", transport: "mcp" as const },
        effect: "read" as const, executionMode: "parallel" as const, replaySafe: true, inputSchema: { type: "object" },
        capabilities: [{ id: "library.legacy", category: "read", producesEvidenceKinds: ["source_summary"] }],
        parse: (value: unknown) => value, execute: async () => {
          failed++;
          return { toolOutput: defineToolOutput({ operation: { status: "failed" },
            error: { code: "invalid_choice", message: "Correct the choice.", retry: "after_correction" } }) };
        } }] : []), { ...provider("inspect", method.id), requiresSkillActivation: { skillId: method.id, contentHash: method.contentHash },
        source: { id: "library", transport: "mcp" }, effect: "read", executionMode: "parallel", replaySafe: true, inputSchema: { type: "object" },
        capabilities: [{ id: "library.read", category: "read", producesEvidenceKinds: ["source_summary"] }],
        isAvailableInGrant: grant => grant.allowedSkillIds.has(method.id), parse: value => value,
        execute: async ({ grant }) => {
          assert.deepEqual([...grant.allowedSkillIds], [method.id]);
          reads++;
          return { edition: 7, evidenceReceipt: { schema: "agentloop.toolEvidenceReceipt/v1",
            evidenceKinds: { satisfied: ["source_summary"], caveated: [], failed: [] } } };
        } }],
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        const call = (name: string, args: unknown) => ({ content: "", finishReason: "tool_calls" as const, toolCalls: [{ id: "call-" + name + attempts, name, arguments: args }] });
        if (request.runId.startsWith("conversation-turn:")) return conversationDecisionResponse(request, call(conversationDecisionToolName(request), {
          ...(recovery ? { capabilityIds: ["library.legacy"] } : {}),
          mode: "execute", relation: "new_goal", inputs: [], effectiveGoal: goal, taskIntent: { fileRequests: [], operation: "analysis" },
          evidenceStrategy: "source_grounded", userConstraints: [], memoryAction: "none", memoryIntents: [],
          requiredCapabilityReferences: [{ kind: "tool_source", reference: "library", instructionQuote: "Use library" }],
        }));
        if (request.tools.some(tool => tool.name === "select_methods")) return call("select_methods", { skillIds: [], capabilityIds: recovery ? ["library.legacy"] : [] });
        if (request.tools.some(tool => tool.name === "submit_recovery_replan")) {
          revisions++;
          return call("submit_recovery_replan", { rationale: "Use the currently available reader.", evidenceRefs: [],
            plan: { schema: "agentloop.planDraft/v2", leaves: [{ key: "answer", objective: goal, role: "produce", targetIds: ["answer"],
              execution: { kind: "capabilities", capabilityIds: ["library.read"] } }] } });
        }
        if (recovery && !revisions && attempts++ < 2) return call("legacy", {});
        if (!reads) {
          assert.ok(request.tools.some(tool => tool.name === "inspect"), "first execution request has an active provider");
          return call("inspect", {});
        }
        return { finishReason: "stop", content: "The approved edition is 7.", toolCalls: [] };
      } }) });
    const run = await runs.executeConversation("owner", goal);
    await runs.whenRunIdle(run.id);
    const events = await runs.events("owner", run.id);
    if (recovery) {
      const blocked = events.find(e => e.type === "execution.failure_circuit_opened")!;
      assert.equal(blocked.data.stepId, events.find(e => e.type === "plan.step.started")?.data.stepId);
      assert.equal(blockedRecoveryOperation({ events, action: { stepId: blocked.data.stepId, metadata: { localRepairExhausted: true } } } as any), true);
    }
    assert.equal(failed, recovery ? 1 : 0);
    assert.equal(revisions, recovery ? 1 : 0);
    assert.equal(events.filter(e => e.type === "recovery.plan_revision_applied").length, revisions);
    assert.deepEqual(events.findLast(e => e.type === "plan.step.started")?.data.skillIds, [method.id]);
    assert.equal(reads, 1);
    assert.equal(events.filter(e => e.type === "tool.completed" && e.data.toolName === "load_skill").length, 1);
    assert.equal(events.filter(e => e.type === "terminal.delivery_committed").length, 1);
  } finally { database.close(); }
});

const grant = createCapabilityGrant({ actorUserId: "owner", runId: "read-run", planId: "plan", stepId: "consumer", depth: 0,
  allowedToolNames: ["read_result"], allowedSkillIds: [] });
const resultId = (n: number) => "rr_12345678-1234-4234-8234-123456789ab" + n;
const read = (n: number, view = "result") => ({ id: "read-" + n + view, name: "read_result",
  arguments: { resultId: resultId(n), view, offset: n } });

test("real preflight denials across sources and views share one budget, including restart", async () => {
  let turns = 0, checks = 0;
  const events: any[] = [];
  const reader = createResultTool({ readAuthorized: async () => { checks++; return undefined; } } as any);
  await assert.rejects(() => runAgentLoop({ runId: grant.runId, grant, maxSteps: 6, input: goal, systemPrompt: goal,
    tools: new ToolRegistry([reader]), emit: event => { events.push(event); },
    model: { limits: TEST_MODEL_LIMITS, complete: async request => {
      if (request.runtimeContext?.content.includes("<runtime_failure_report>")) {
        return { content: "The required input remains unavailable.", finishReason: "stop", toolCalls: [] };
      }
      if (turns++) assert.match(JSON.stringify(request.messages), /source_unavailable/);
      const next = turns === 1 ? [read(1), read(2)] : turns === 2 ? [read(1, "step_history"), read(3)] : [read(4), read(5)];
      return { content: "", finishReason: "tool_calls", toolCalls: next };
    } } }), (error: any) => error.details?.reason === "execution_failure_circuit_open");
  assert.equal(turns, 3);
  assert.equal(events.filter(e => e.type === "failure_report.started").length, 1);
  assert.equal(checks, 6);
  const failures = events.filter(e => e.type === "execution.failure_observed").map(e => e.data);
  assert.deepEqual(failures.map(e => e.totalFailures), [1, 2, 3, 4, 5, 6]);
  assert.equal(failures[0].operationFingerprint, failures[2].operationFingerprint);
  assert.equal(new Set(failures.map(e => e.failureFamilyFingerprint)).size, 1);
  assert.equal(failures[2].decision, "require_strategy_change");
  assert.equal(failures[5].decision, "review_stalled_work");
  assert.equal(events.filter(e => e.type === "tool.failed" && e.data.executionReceipt?.startState === "not_started"
    && e.data.resultReadDiagnostic?.reason === "source_unavailable").length, 6);
  const state = reconstructExecutionFailureGuardState(events, { gapId: "repair", stepIds: ["consumer"] });
  const guard = new ExecutionFailureGuard({ state });
  assert.equal(guard.summary("repair").totalFailures, 6);
  const probe = { toolCallId: "next", stepId: "next-step", gapId: "repair", toolName: "read_result" };
  assert.equal(guard.beforeExecute(probe).state, "half_open");
  const ok = guard.observe({ ...probe, operationStatus: "succeeded", materialProgress: true });
  assert.equal(ok.summary.totalFailures, 0);
  assert.equal(ok.summary.stepId, "next-step");
});

test("an open repair budget is inherited without absorbing unrelated failures or caching a denial", async () => {
  const gap: CanonicalGoalGap = { id: "specific", status: "open", stepId: grant.stepId, repairStepIds: ["before", grant.stepId!],
    evidenceRefs: [], violatedSkillRequirements: [], missingEvidenceKinds: [], suggestedAction: "repair_leaf", openedAt: 1 };
  const previous = Array.from({ length: 7 }, (_, index) => ({ type: "execution.failure_observed", data: {
    schema: "agentloop.executionFailure/v1", stepId: "before", ...(index === 6 ? { gapId: "other" } : {}),
    toolName: "provider", toolCallId: "old-" + index, operationFingerprint: "op-" + index,
    failureFamilyFingerprint: "family", failureClass: "execution_error",
  } }));
  const state = reconstructExecutionFailureGuardState(previous, { gapId: gap.id, stepIds: ["before", grant.stepId!] });
  assert.equal(state.scopes["gap:specific"]?.totalFailures, 6);
  assert.equal(state.scopes["gap:other"]?.totalFailures, 1);
  const canonicalState = createCanonicalRunState({ runId: grant.runId, userInput: goal, understanding: understandTask({ objective: goal }) });
  const events: any[] = [];
  let turns = 0;
  await assert.rejects(() => runAgentLoop({ runId: grant.runId, grant, input: goal, systemPrompt: goal, maxSteps: 5,
    currentDecisionContext: () => ({ canonicalState: { ...canonicalState, gaps: [gap] }, stepId: grant.stepId! }),
    initialExecutionFailureGuardState: state, emit: e => { events.push(e); },
    tools: new ToolRegistry([createResultTool({ readAuthorized: async () => undefined } as any)]),
    model: { limits: TEST_MODEL_LIMITS, complete: async request => {
      if (request.runtimeContext?.content.includes("<runtime_failure_report>"))
        return { content: "Missing input.", finishReason: "stop", toolCalls: [] };
      turns++;
      return { content: "", finishReason: "tool_calls", toolCalls: [read(1), read(2)] };
    } } }), (e: any) => e.details?.reason === "execution_failure_circuit_open");
  assert.equal(turns, 1);
  assert.deepEqual(events.filter(e => e.type === "execution.failure_observed").map(e => [e.data.stepId, e.data.gapId, e.data.totalFailures]),
    [[grant.stepId, gap.id, 7], [grant.stepId, gap.id, 8]]);
  assert.equal(events.filter(e => e.type === "runtime.review_snapshot.created").length, 1);
});

test("a previously unavailable reference can be used immediately after a live binding change", async () => {
  let turns = 0, allowed = false;
  const id = resultId(1);
  const reader = createResultTool({ readAuthorized: async () => allowed ? { kind: "tool", producer: {},
    ref: { schema: "agentloop.resultRef/v1", resultId: id },
    payload: { content: "[7,8]", contentFormat: "json", characters: 5, bytes: 5 } } : undefined } as any);
  const result = await runAgentLoop({ runId: grant.runId, grant, maxSteps: 5, input: goal, systemPrompt: goal, emit: () => {},
    tools: new ToolRegistry([reader]), model: { limits: TEST_MODEL_LIMITS, complete: async () => {
      allowed = ++turns === 3;
      return turns === 4 ? { content: "Available edition confirmed.", finishReason: "stop", toolCalls: [] }
        : { content: "", finishReason: "tool_calls", toolCalls: [{ ...read(1), id: "call-" + turns }] };
    } } });
  assert.deepEqual(result.toolEvidence.map(item => item.isError), [true, true, false]);
  assert.equal(result.toolEvidence[2]!.executionFailure?.materialProgress, true);
});

test("an extra sibling cannot hide a blocked continuation, and unrelated work is excluded", () => {
  const plan = admit(), step = plan.steps[0]!;
  const repeated = { ...step, id: "again" };
  const other = { ...step, id: "other", dependencies: ["source"] };
  const next = { ...plan, steps: [step, other, repeated] };
  assert.equal(repeatedRecoveryLeaf(plan, next, step.id, ["other", "again"])?.id, repeated.id);
  assert.equal(repeatedRecoveryLeaf(plan, next, step.id, ["other"]), undefined);
  const advisory = { schema: "agentloop.hostExecutionContext/v1" as const, namespace: "host", key: "input",
    revision: "2", targetIds: ["answer"], kind: "advisory_reference" as const, content: {} };
  const withContext = (kind: "advisory_reference" | "execution_constraint") => ({ ...repeated,
    executionBinding: { ...repeated.executionBinding, executionContexts: [{ ...advisory, kind }] } });
  assert.equal(sameRecoveryRoute(step, withContext("advisory_reference")), true);
  assert.equal(sameRecoveryRoute(step, withContext("execution_constraint")), false);
});

test("a scoped block survives route renaming but not new inputs, other gaps or verified progress", () => {
  const step = admit().steps[0]!;
  const action = { stepId: step.id, metadata: { localRepairExhausted: true } };
  const base = { stepId: step.id, operationFingerprint: "op", gapId: "specific" };
  const events: any[] = [{ seq: 1, type: "execution.failure_observed", data: base },
    { seq: 2, type: "execution.failure_circuit_opened", data: { ...base, decision: "block_repeated_operation" } }];
  const blocked = () => blockedRecoveryOperation({ action, events } as any);
  assert.equal(blocked(), true);
  assert.equal(sameRecoveryRoute(step, { ...step, id: "new" }), true);
  assert.equal(sameRecoveryRoute(step, { ...step, executionBinding: { ...step.executionBinding, fileInputIds: ["new"] } }), false);
  events[1].data.stepId = "other";
  assert.equal(blocked(), false);
  events[1].data.stepId = step.id;
  events.push({ seq: 3, type: "execution.failure_circuit_recovered", data: base });
  assert.equal(blocked(), false);
  const gaps = [{ status: "open", id: "target" }, { status: "open", id: "specific", repairScopeStepIds: [step.id] }] as CanonicalGoalGap[];
  assert.equal(executionFailureGap(gaps, step.id)?.id, "specific");
  assert.equal(executionFailureGap(gaps, "other"), undefined);
});
