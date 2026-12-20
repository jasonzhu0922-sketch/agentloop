import assert from "node:assert/strict";
import test from "node:test";
import { toolCatalogView, capabilityInventoryView } from "../src/tools/tool-catalog-view.ts";
import { createRuntimeCapabilitySnapshot } from "../src/runtime/capability-snapshot.ts";
import { createCanonicalRunState, amendCanonicalIntent } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { buildUserAuthorityContext, projectUserAuthorityForPrompt } from "../src/runtime/user-authority.ts";
import { ModelRecoveryPlanner, recordedActionProgress } from "../src/runtime/recovery-planning.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { registeredTestTools } from "./registered-runtime-tools.ts";
import { buildStepRuntimeContextSnapshot } from "../src/runtime/execution-context-policy.ts";
import { buildTaskProfile } from "../src/runtime/dynamic-prompt.ts";
import { admitPlan } from "../src/planning/admission.ts";
import { planningCapabilitiesFromTools, planningCapabilitiesFromSkills } from "../src/planning/step-execution-binding.ts";

test("operation catalog has one semantic owner and excludes schema/tutorials without changing invocation", () => {
  const tool = { ...registeredTestTools(["computer_read_file"])[0]!, description: "Read exact authorized data.\n\n" + "Parameter instructions. ".repeat(100),
    source: { id: "source-A", transport: "mcp" as const, displayName: "Records" } };
  const before = structuredClone(tool.inputSchema), catalog = toolCatalogView(tool);
  assert.equal(catalog.description, "Read exact authorized data.");
  assert.deepEqual(catalog.source, tool.source);
  assert.equal("inputSchema" in catalog, false);
  assert.ok(catalog.capabilities!.every(capability => !("sourceKinds" in capability)));
  assert.deepEqual(tool.inputSchema, before);
  const snapshot = createRuntimeCapabilitySnapshot([tool], 1), inventory = capabilityInventoryView(snapshot);
  assert.equal(inventory.sources[0].state, "selected_for_run");
  assert.equal("capabilities" in inventory.sources[0], false);
  assert.equal("operations" in inventory.sources[0], false);
  assert.equal(snapshot.sources[0]!.operations.length, 1, "full operation evidence remains on the frozen snapshot");
});

test("current corrected intent and chronological user evidence have distinct uses without losing bytes", () => {
  const original = "Use the north destination and preserve the selected sources.";
  const text = "Change the destination to south; retain the other requirements.";
  const taskIntent = { schema: "agentloop.conversationTaskIntent/v1", operation: "lookup", requiresExecution: true,
    deliverables: [{ targetId: "answer", purpose: "The selected destination", expectedArtifactCount: 1,
      action: "none", kind: "none", surface: "conversation" }] } as const;
  const understanding = understandTask({ objective: original, resolvedTaskIntent: taskIntent });
  const state = createCanonicalRunState({ runId: "correction", userInput: original, understanding });
  const corrected = amendCanonicalIntent(state, { messageId: "m1", seq: 1, text, explanation: "Replace the selected destination",
    understanding, turnResolution: { schema: "agentloop.conversationTurnResolution/v1", mode: "execute", relation: "correct_prior",
      taskIntent, inputMode: "refresh_sources", effectiveGoal: "Use the south destination and preserve the selected sources.",
      userConstraints: ["Preserve the selected sources"], scopeChanges: [{ dimension: "subject", sourceQuote: text }],
      evidenceStrategy: "none", evidenceDemand: "none", sourceBinding: { mode: "none", visibleDirectoryIds: [] },
      memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [], source: "model" } }, 2);
  const authority = buildUserAuthorityContext({ userInput: corrected.intent.userInput, intent: corrected.intent });
  const view = projectUserAuthorityForPrompt(authority);
  assert.equal(view.currentIntent!.effectiveGoal, corrected.intent.turnResolution!.effectiveGoal);
  assert.equal(view.originalUserInput, original);
  assert.equal(view.amendments[0].text, text);
  assert.equal("currentUserInput" in view, false, "the concatenation is reconstructable chronological evidence, not a second active goal");
  assert.ok(authority.currentUserInput.includes(original) && authority.currentUserInput.includes(text));
});

test("scoped schema omission rejects guessed calls before execution and never grants a revoked tool", () => {
  const tools = registeredTestTools(["computer_read_file", "computer_write_file"]), registry = new ToolRegistry(tools);
  const grant = createCapabilityGrant({ actorUserId: "owner", runId: "r", depth: 0, allowedSkillIds: [],
    allowedToolNames: tools.map(tool => tool.name) });
  const scope = registry.materialize(grant, { visibleToolNames: new Set(["computer_read_file"]) });
  assert.deepEqual(scope.definitions.map(tool => tool.name), ["computer_read_file"]);
  assert.throws(() => scope.prepare({ id: "guess", name: "computer_write_file", arguments: {} }),
    (error: any) => error.details.policyCode === "outside_current_work_scope");
  const revoked = registry.materialize({ ...grant, allowedToolNames: new Set() }, { visibleToolNames: new Set(["computer_read_file"]) });
  assert.deepEqual(revoked.definitions, []);
});

test("recovery identity is Runtime-bound; model cannot submit a different action or revision", async () => {
  const userInput = "Complete the remaining work", state = createCanonicalRunState({ runId: "recover", userInput,
    understanding: understandTask({ objective: userInput }) });
  const input: any = { runId: state.runId, userInput, canonicalState: state, events: [], userResponses: [],
    action: { id: "owner-action", revision: 7,  metadata: {} } };
  const decide = (extra: object = {}) => new ModelRecoveryPlanner({ limits: { contextWindowTokens: 100000, maxOutputTokens: 1000 },
    complete: async request => {
      const schema: any = request.tools[0].inputSchema;
      assert.equal(schema.properties.actionId, undefined); assert.equal(schema.properties.expectedActionRevision, undefined);
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "c", name: "submit_recovery_decision", arguments: {
        decision: "fail", rationale: "No current safe continuation", evidenceRefs: [], ...extra } }] };
    } }).decide(input);
  const result = await decide();
  assert.equal(result.actionId, input.action.id); assert.equal(result.expectedActionRevision, 7);
  await assert.rejects(decide({ actionId: "other", expectedActionRevision: 8 }), /current control fields/);
  const actions: any[] = Array.from({ length: 100 }, (_, index) => ({ id: String(index), kind: "tool_call", state: index === 0 ? "failed" : "succeeded", metadata: {}, resultRef: `result-${index}` }));
  const progress = recordedActionProgress(actions);
  assert.equal(progress.length, 100); assert.equal(progress[0].state, "failed");
});

test("actual execution assembly shares exact criterion bytes while preserving the direct current requirement", () => {
  const criterion = { id: "current", description: "Preserve the selected version, source identity, range and exact zero/false/null values. ".repeat(30), blocking: true };
  const binding: any = { schema: "agentloop.stepExecutionBinding/v1", requiredCapabilities: ["conversation_delivery"],
    resolvedToolNames: ["unique_fixture_read"], evidenceProducers: ["source_summary", "record_counts"].map(evidenceKind =>
      ({ evidenceKind, capabilityId: "fixture.read", resolvedToolNames: ["unique_fixture_read"] })), sourceKinds: [], evidenceKinds: [], sideEffect: "none", targetIds: [],
    evaluationContract: { schema: "agentloop.goalEvaluationContract/v1", requirements: [{ id: "r", criterion, checks: [], capabilities: [] }] } };
  const step: any = { id: "s", kind: "leaf", role: "deliver", position: 0, objective: "Deliver the requested answer", status: "running",
    dependencies: [], skillIds: [], requiredCapabilities: ["conversation_delivery"], requiredFacts: [], successCriteria: [criterion], executionBinding: binding };
  const plan: any = { id: "p", runId: "r", version: 1, goal: step.objective, selectedSkillIds: [], steps: [step] };
  const original = JSON.stringify(plan);
  const snapshot = buildStepRuntimeContextSnapshot({ step, plan, skills: [], workspaceRoot: "/workspace", requiresFileOutput: false,
    taskProfile: buildTaskProfile({ phase: "execution", intent: "execute" }), operationProfile: { id: "direct_answer" } as any });
  const view = JSON.parse(snapshot.content.split("\n")[1]);
  assert.deepEqual(view.currentPlanStep.successCriteria[0], criterion);
  assert.equal(snapshot.content.split("unique_fixture_read").length - 1, 1);
  assert.deepEqual(view.currentPlanStep.executionBinding.evidenceByOperation.unique_fixture_read,
    [{ capabilityId: "fixture.read", evidenceKinds: ["source_summary", "record_counts"] }]);
  assert.equal("resolvedToolNames" in view.currentPlanStep, false);
  const reference = view.currentPlanStep.executionBinding.evaluationContract.requirements[0].criterion;
  assert.equal(reference.schema, "agentloop.assessmentEvidenceReference/v1");
  assert.equal(reference.ref, "#/currentPlanStep/successCriteria/0");
  assert.equal("downstreamPlanSteps" in view, false);
  assert.equal(JSON.stringify(plan), original);
});

test("a selected native Skill binds its declared operation dependency once, including recovery graphs", () => {
  const goal = "Read the requested record", state = createCanonicalRunState({ runId: "native-skill", userInput: goal,
    understanding: understandTask({ objective: goal, resolvedTaskIntent: { schema: "agentloop.conversationTaskIntent/v1",
      operation: "lookup", requiresExecution: true, deliverables: [{ targetId: "answer", purpose: goal,
        surface: "conversation", action: "none", kind: "none", expectedArtifactCount: 1 }] } }) });
  const skill: any = { id: "native-method", name: "native-method", description: "Use the registered record source", instructions: "Read the selected record",
    agentLoop: { roles: ["support"], artifactKinds: ["none"], sourceKinds: [], qaKinds: [], requiredToolCapabilities: ["records.query"] } };
  const tools = [...registeredTestTools(["load_skill"]), { ...registeredTestTools(["computer_read_file"])[0], name: "arbitrary_query",
    capabilities: [{ id: "records.query", category: "read", sourceKinds: ["database"] }] }];
  const proposal: any = { goal, selectedSkillIds: [skill.id], steps: [{ id: "current", objective: goal, role: "deliver", skillIds: [skill.id],
    dependencies: [], targetIds: ["answer"], requiredCapabilities: ["conversation_delivery"], successCriteria: [{ id: "answer", description: goal }] }] };
  const compile = (availableTools: any[]) => admitPlan({ runId: state.runId, canonicalState: state, proposal, availableSkills: [skill], availableTools,
    availableToolNames: new Set(availableTools.map(tool => tool.name)),
    availableCapabilities: [...planningCapabilitiesFromTools(availableTools), ...planningCapabilitiesFromSkills([skill])] });
  const plan = compile(tools);
  assert.ok(plan.steps[0].executionBinding.resolvedToolNames.includes("arbitrary_query"));
  assert.ok(!plan.steps[0].requiredCapabilities.includes("authorized_tool_use"));
  assert.deepEqual(proposal.steps[0].requiredCapabilities, ["conversation_delivery"]);
  assert.throws(() => compile(tools.filter(tool => tool.name !== "arbitrary_query")), /unavailable|unsatisfied|capabilit/i);
});
