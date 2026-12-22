import { testPlanner } from "./fixtures/in-memory-decisions.ts";
import { registeredTestTools } from "./registered-runtime-tools.ts";
import { planningCapabilitiesFromTools } from "../src/planning/step-execution-binding.ts";
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { bundledSkillDirectories } from "../../agentloop-skills/src/index.ts";
import { discoverSkillDirectory } from "../src/skills/skill-directory.ts";
import type { PrivateSkill } from "../src/skills/skill-service.ts";
import { inspectSkillPackage } from "../src/skills/skill-package.ts";
import { planningCapabilitiesFromSkills, } from "../src/planning/step-execution-binding.ts";
import { GraphDecisionRuntime, compilePlanDraft } from "../src/planning/planner.ts";
import { admitPlan } from "../src/planning/admission.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

// This is a host-declared instruction fixture, not a claim that a research
// product package or an old application's source integration is installed.
const workflow: PrivateSkill = { id: "workflow", name: "evidence-review", ownerUserId: "owner", version: 1,
  updatedAt: 1, sourceKind: "inline", contentHash: "a".repeat(64), description: "Review source material and separate findings from uncertainty.",
  instructions: "Use authorized source tools when needed. Preserve source limitations in the requested output.",
  agentLoop: { roles: ["primary_builder"], artifactKinds: ["none"], sourceKinds: [], qaKinds: [] } };
async function presentationSkill(): Promise<PrivateSkill> {
  const entry = await inspectSkillPackage(join(bundledSkillDirectories()[0]!, "pptx"));
  return { ...workflow, id: "presentation", name: entry.name, description: entry.description,
    instructions: entry.instructions, agentLoop: entry.agentLoop };
}
async function fixture() {
  const pptx = await presentationSkill();
  const objective = "Research the requested standard and create a PPTX training presentation with sources and unresolved limitations.";
  const canonicalState = createCanonicalRunState({ runId: "workflow-composition", userInput: objective,
    understanding: understandTask({ objective, evidenceDemand: "source_grounded", resolvedTaskIntent: {
      schema: "agentloop.conversationTaskIntent/v1", operation: "composite", requiresExecution: true,
      deliverables: [{ targetId: "deck", purpose: objective, expectedArtifactCount: 1, action: "create", kind: "presentation", format: "pptx", surface: "workspace_artifact" }],
    } }) });
  const names = ["load_skill", "websearch", "webfetch", "computer_write_file", "verify_artifact_acceptance"];
  const skills = [workflow, pptx];
  return { runId: canonicalState.runId, canonicalState, availableSkills: skills, availableToolNames: names, availableTools: registeredTestTools(names),
    availableCapabilities: [...planningCapabilitiesFromSkills(skills), ...planningCapabilitiesFromTools(registeredTestTools(names))] };
}
const binding = (skillId: string) => ({ skillId, role: "primary_builder" as const, reason: "Own the selected work's instructions." });

test("bundled discovery matches the actual package inventory without requiring retired application paths", async () => {
  for (const directory of bundledSkillDirectories()) {
    const packages = (await readdir(directory, { withFileTypes: true })).filter(entry => entry.isDirectory());
    const expected = await Promise.all(packages.map(entry => inspectSkillPackage(join(directory, entry.name))));
    const actual = await discoverSkillDirectory(directory);
    assert.ok(actual.length > 0);
    assert.deepEqual(actual.map(entry => entry.inspection.name).sort(), expected.map(entry => entry.name).sort());
    for (const entry of actual) assert.equal(entry.inspection.packageHash, expected.find(item => item.name === entry.inspection.name)!.packageHash);
  }
});

test("instruction-only workflow metadata does not fabricate a source provider or an executor", () => {
  assert.deepEqual(planningCapabilitiesFromSkills([workflow]), []);
  assert.deepEqual(workflow.agentLoop!.sourceKinds, []);
});

for (const pipeline of [false, true]) test(`selected source workflow and real PPTX package compose without a fixed topology (pipeline=${pipeline})`, async () => {
  const task = await fixture();
  let calls = 0;
  const producer = { key: "deck", objective: task.canonicalState.intent.userInput, role: "produce" as const, targetIds: ["deck"],
    execution: { kind: "skills" as const, bindings: [binding("presentation"), ...(!pipeline ? [binding(workflow.id)] : [])],
      additionalCapabilityIds: ["workspace_artifact_write", ...(!pipeline ? ["web_research"] : [])] } };
  const proposal = await new GraphDecisionRuntime(testPlanner, { limits: TEST_MODEL_LIMITS, complete: async request => {
    calls++;
    assert.equal((request.tools[0]!.inputSchema as any).properties.schema.const, "agentloop.planDraft/v2");
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "compose", name: "submit_outcome_plan", arguments: {
      schema: "agentloop.planDraft/v2", leaves: pipeline ? [
        { key: "facts", objective: "Produce reusable findings and source limitations for the presentation.", role: "fact_acquisition", targetIds: [],
          execution: { kind: "skills", bindings: [binding(workflow.id)], additionalCapabilityIds: ["web_research"] } },
        { ...producer, dependsOn: ["facts"] },
      ] : [producer],
    } }] };
  } }).plan(task);
  const plan = admitPlan({ ...task, proposal, availableToolNames: new Set(task.availableToolNames) });
  assert.equal(calls, 1);
  assert.equal(plan.steps.length, pipeline ? 2 : 1);
  assert.deepEqual(new Set(plan.selectedSkillIds), new Set([workflow.id, "presentation"]));
  const deck = plan.steps.find(step => step.executionBinding.targetIds.includes("deck"))!;
  assert.ok(deck.skillIds.includes("presentation"));
  assert.equal(deck.dependencies.length, pipeline ? 1 : 0);
  assert.equal(deck.executionBinding.artifactTargets[0]!.format, "pptx");
  const source = pipeline ? plan.steps.find(step => step.role === "fact_acquisition")! : deck;
  assert.ok(source.requiredCapabilities.includes("web_research"));
  assert.ok(source.executionBinding.resolvedToolNames.includes("webfetch"));
  assert.equal(source.requiredCapabilities.some(id => id.startsWith("skill_source_provider.")), false);
});

test("choosing an instruction workflow alone cannot satisfy the requested source acquisition", async () => {
  const task = await fixture();
  const proposal = compilePlanDraft({ schema: "agentloop.planDraft/v2", leaves: [{ key: "deck", objective: task.canonicalState.intent.userInput,
    targetIds: ["deck"], execution: { kind: "skills", bindings: [binding(workflow.id), binding("presentation")],
      additionalCapabilityIds: ["workspace_artifact_write"] } }] }, task);
  assert.throws(() => admitPlan({ ...task, proposal, availableToolNames: new Set(task.availableToolNames) }), /source-grounding|source_grounded|source evidence/);
});

test("a selected workflow outside the current catalog cannot acquire authorization through a Plan", async () => {
  const task = await fixture();
  const proposal = compilePlanDraft({ schema: "agentloop.planDraft/v2", leaves: [{ key: "deck", objective: task.canonicalState.intent.userInput,
    targetIds: ["deck"], execution: { kind: "skills", bindings: [binding("revoked-workflow")],
      additionalCapabilityIds: ["web_research", "workspace_artifact_write"] } }] }, task);
  assert.throws(() => admitPlan({ ...task, proposal, availableToolNames: new Set(task.availableToolNames) }), /revoked-workflow|unavailable|unknown|not available/i);
});
