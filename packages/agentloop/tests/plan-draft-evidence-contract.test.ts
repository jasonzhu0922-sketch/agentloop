import assert from "node:assert/strict";
import test from "node:test";
import { compilePlanDraft, ModelPlanner } from "../src/planning/planner.ts";
import type { PlanDraft } from "../src/planning/plan-draft.ts";
import { admitPlan } from "../src/planning/admission.ts";
import { planningCapabilitiesFromToolNames } from "../src/planning/step-execution-binding.ts";
import type { TaskSpec } from "../src/planning/contracts.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";

const source = { id: "src_design", originalName: "design.md", extension: ".md", mimeType: "text/markdown",
  byteSize: 1000, sha256: "a".repeat(64), status: "ready" as const, chunkCount: 1, truncated: false, summary: "Game design" };
const names = ["read_source", "computer_run_command"];
function task(): TaskSpec {
  const objective = "Create a PPTX game pitch based on the uploaded design.";
  return { runId: "draft-source-grounding", availableSkills: [], availableToolNames: names, sources: [source],
    canonicalState: createCanonicalRunState({ runId: "draft-source-grounding", userInput: objective,
      understanding: understandTask({ objective, evidenceDemand: "lookup_lite", resolvedTaskIntent: {
        schema: "agentloop.conversationTaskIntent/v1", operation: "create_artifact", requiresExecution: true,
        deliverables: [{ targetId: "deck", purpose: objective, kind: "presentation", format: "pptx",
          action: "create", surface: "workspace_artifact", expectedArtifactCount: 1 }],
      } }) }) };
}
const fact = { id: "design-points", description: "The setting, characters and gameplay stated in the design",
  evidenceKinds: ["source_summary", "explicit_caveats"] as const,
  basis: { kind: "user_requirement" as const, targetIds: ["deck"], rationale: "The pitch must use the supplied design." } };
function draft(): PlanDraft {
  return { schema: "agentloop.planDraft/v1", leaves: [{ key: "build", objective: "Read the supplied design and produce the pitch deck.",
    role: "produce", targetIds: ["deck"], requiredCapabilities: ["uploaded_source_read", "workspace_artifact_write"],
    inputs: [{ kind: "uploaded_source", id: source.id }], requiredFacts: [{ ...fact, evidenceKinds: [...fact.evidenceKinds] }],
    receipts: ["artifact_path", "artifact_non_empty"] }] };
}
function admit(input: TaskSpec, proposal: ReturnType<typeof compilePlanDraft>) {
  return admitPlan({ runId: input.runId, proposal, canonicalState: input.canonicalState, availableSkills: [],
    availableToolNames: new Set(input.availableToolNames), availableUploadedSourceIds: [source.id],
    availableCapabilities: planningCapabilitiesFromToolNames(input.availableToolNames, input.sources) });
}

test("draft facts compile into source evidence alongside additional artifact receipts and pass first-turn Admission", async () => {
  const input = task(); let calls = 0;
  const proposal = await new ModelPlanner({ limits: { contextWindowTokens: 128000, maxOutputTokens: 8192 },
    complete: async () => { calls++; return { content: "", finishReason: "tool_calls", toolCalls: [
      { id: "draft", name: "submit_outcome_plan", arguments: draft() },
    ] }; } }, { maxPlanningTurns: 1 }).plan(input);
  assert.equal(calls, 1);
  assert.deepEqual(proposal, compilePlanDraft(draft(), input));
  const leaf = admit(input, proposal).steps[0]!;
  assert.deepEqual(new Set(leaf.evidenceContract!.requiredKinds), new Set(["source_summary", "explicit_caveats", "artifact_path", "artifact_non_empty"]));
  assert.ok(leaf.executionBinding.evidenceProducers.some(p => p.evidenceKind === "source_summary"
    && p.capabilityId === "uploaded_source_read" && p.resolvedToolNames.includes("read_source")));
  assert.ok(leaf.successCriteria.some(c => c.id === "required_fact:design-points" && c.blocking));
});

test("fact evidence is preserved with omitted, empty or overlapping additional receipts", () => {
  const input = task();
  for (const receipts of [undefined, [], ["source_summary", "artifact_path"]] as const) {
    const candidate: PlanDraft = { ...draft(), leaves: [{ ...draft().leaves[0]!, receipts: receipts && [...receipts] }] };
    const proposal = compilePlanDraft(candidate, input);
    const kinds = proposal.steps[0]!.evidenceContract!.requiredKinds;
    assert.equal(kinds.filter(k => k === "source_summary").length, 1);
    assert.ok(kinds.includes("explicit_caveats"));
    admit(input, proposal);
  }
});

test("compiled facts reuse upstream evidence without granting the delivery leaf a source reader", () => {
  const input = task();
  const proposal = compilePlanDraft({ schema: "agentloop.planDraft/v1", leaves: [
    { key: "read", objective: "Acquire the supplied design.", role: "fact_acquisition", targetIds: [],
      requiredCapabilities: ["uploaded_source_read"], inputs: [{ kind: "uploaded_source", id: source.id }],
      requiredFacts: [{ ...fact, evidenceKinds: [...fact.evidenceKinds] }] },
    { ...draft().leaves[0]!, dependsOn: ["read"], inputs: [], requiredCapabilities: ["workspace_artifact_write"] },
  ] }, input);
  const plan = admit(input, proposal);
  const delivery = plan.steps[1]!;
  assert.ok(!delivery.executionBinding.resolvedToolNames.includes("read_source"));
  assert.ok(!delivery.evidenceContract!.requiredKinds.includes("source_summary"));
  assert.ok(delivery.requiredFacts.some(f => f.id === fact.id));
});

test("fact declarations do not authorize missing source capabilities or unknown uploads", () => {
  const input = task();
  const missingProducer: PlanDraft = { ...draft(), leaves: [{ ...draft().leaves[0]!, inputs: [], requiredCapabilities: ["workspace_artifact_write"] }] };
  assert.throws(() => admit(input, compilePlanDraft(missingProducer, input)), /required source-grounding evidence/);
  const unknownSource: PlanDraft = { ...draft(), leaves: [{ ...draft().leaves[0]!, inputs: [{ kind: "uploaded_source", id: "src_unauthorized" }] }] };
  assert.throws(() => admit(input, compilePlanDraft(unknownSource, input)), /invalid uploaded_source IDs|unavailable uploaded source/);
});
