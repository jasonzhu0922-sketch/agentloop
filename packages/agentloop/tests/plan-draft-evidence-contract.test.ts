import { testPlanner } from "./fixtures/in-memory-decisions.ts";
import { registeredTestTools } from "./registered-runtime-tools.ts";
import { planningCapabilitiesFromTools } from "../src/planning/step-execution-binding.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { resolve, join } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { AppDatabase } from "../src/storage/database.ts";
import { PlanRepository } from "../src/planning/plan-repository.ts";
import { compilePlanDraft, GraphDecisionRuntime } from "../src/planning/planner.ts";
import type { PlanDraftV2Input as PlanDraft } from "../src/planning/plan-draft.ts";
import { admitPlan } from "../src/planning/admission.ts";
import { planningCapabilitiesFromSkills, } from "../src/planning/step-execution-binding.ts";
import type { TaskSpec } from "../src/planning/contracts.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { inspectSkillPackage } from "../src/skills/skill-package.ts";
import type { PrivateSkill } from "../src/skills/skill-service.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";

const source = { id: "src_design", originalName: "design.md", extension: ".md", mimeType: "text/markdown",
  byteSize: 1000, sha256: "a".repeat(64), status: "ready" as const, chunkCount: 1, truncated: false, summary: "Game design" };
const names = ["read_source", "computer_run_command"];
function task(): TaskSpec {
  const objective = "Create a PPTX game pitch based on the uploaded design.";
  return { runId: "draft-source-grounding", availableSkills: [], availableToolNames: names, availableTools: registeredTestTools(names), sources: [source],
    canonicalState: createCanonicalRunState({ runId: "draft-source-grounding", userInput: objective,
      understanding: understandTask({ objective, evidenceDemand: "lookup_lite", resolvedTaskIntent: {
        schema: "agentloop.conversationTaskIntent/v1", operation: "create_artifact", requiresExecution: true,
        deliverables: [{ targetId: "deck", purpose: objective, kind: "presentation", format: "pptx",
          action: "create", surface: "workspace_artifact", expectedArtifactCount: 1 }],
      } }) }) };
}
function draft(): PlanDraft {
  return { schema: "agentloop.planDraft/v2", leaves: [{ key: "build", objective: "Read the supplied design and produce the pitch deck.",
    role: "produce", targetIds: ["deck"], execution: { kind: "capabilities", capabilityIds: ["uploaded_source_read", "workspace_artifact_write"] },
    inputs: [{ kind: "uploaded_source", id: source.id }],
    receipts: ["artifact_path", "artifact_non_empty"] }] };
}
function admit(input: TaskSpec, proposal: ReturnType<typeof compilePlanDraft>) {
  return admitPlan({ runId: input.runId, proposal, canonicalState: input.canonicalState, availableSkills: [],
    availableToolNames: new Set(input.availableToolNames), availableTools: registeredTestTools(new Set(input.availableToolNames)), availableUploadedSourceIds: [source.id],
    availableCapabilities: planningCapabilitiesFromTools(registeredTestTools(input.availableToolNames), input.sources) });
}

test("selected upload supplies source evidence alongside additional artifact receipts and pass first-turn Admission", async () => {
  const input = task(); let calls = 0;
  const proposal = await new GraphDecisionRuntime(testPlanner, { limits: { contextWindowTokens: 128000, maxOutputTokens: 8192 },
    complete: async () => { calls++; return { content: "", finishReason: "tool_calls", toolCalls: [
      { id: "draft", name: "submit_outcome_plan", arguments: draft() },
    ] }; } }, { maxPlanningTurns: 1 }).plan(input);
  assert.equal(calls, 1);
  assert.deepEqual(proposal, compilePlanDraft(draft(), input));
  const leaf = admit(input, proposal).steps[0]!;
  assert.deepEqual(new Set(leaf.evidenceContract!.requiredKinds), new Set(["source_summary", "artifact_path", "artifact_non_empty"]));
  assert.ok(leaf.executionBinding.evidenceProducers.some(p => p.evidenceKind === "source_summary"
    && p.capabilityId === "uploaded_source_read" && p.resolvedToolNames.includes("read_source")));
  assert.equal(Object.hasOwn(leaf, "requiredFacts"), false);
});

test("upload evidence is preserved with omitted, empty or overlapping additional receipts", () => {
  const input = task();
  for (const receipts of [undefined, [], ["source_summary", "artifact_path"]] as const) {
    const candidate: PlanDraft = { ...draft(), leaves: [{ ...draft().leaves[0]!, receipts: receipts && [...receipts] }] };
    const proposal = compilePlanDraft(candidate, input);
    const kinds = admit(input, proposal).steps[0]!.evidenceContract!.requiredKinds;
    assert.equal(kinds.filter(k => k === "source_summary").length, 1);
  }
});

test("dependency Results reuse upstream evidence without granting the delivery leaf a source reader", () => {
  const input = task();
  const proposal = compilePlanDraft({ schema: "agentloop.planDraft/v2", leaves: [
    { key: "read", objective: "Acquire the supplied design.", role: "fact_acquisition", targetIds: [],
      execution: { kind: "capabilities", capabilityIds: ["uploaded_source_read"] }, inputs: [{ kind: "uploaded_source", id: source.id }] },
    { ...draft().leaves[0]!, dependsOn: ["read"], inputs: [], execution: { kind: "capabilities", capabilityIds: ["workspace_artifact_write"] } },
  ] }, input);
  const plan = admit(input, proposal);
  const delivery = plan.steps[1]!;
  assert.ok(!delivery.executionBinding.resolvedToolNames.includes("read_source"));
  assert.ok(!delivery.evidenceContract!.requiredKinds.includes("source_summary"));
  assert.deepEqual(delivery.dependencies, [plan.steps[0]!.id]);
});

test("draft inputs do not authorize missing source capabilities or unknown uploads", () => {
  const input = task();
  const missingProducer: PlanDraft = { ...draft(), leaves: [{ ...draft().leaves[0]!, inputs: [], execution: { kind: "capabilities", capabilityIds: ["workspace_artifact_write"] } }] };
  assert.throws(() => admit(input, compilePlanDraft(missingProducer, input)), /required source-grounding evidence/);
  const unknownSource: PlanDraft = { ...draft(), leaves: [{ ...draft().leaves[0]!, inputs: [{ kind: "uploaded_source", id: "src_unauthorized" }] }] };
  assert.throws(() => admit(input, compilePlanDraft(unknownSource, input)), /invalid uploaded_source IDs|unavailable uploaded source/);
});

for (const Model of [OpenAICompatibleModel, ResponsesModel]) test(
  `v2 upload-to-PPTX first draft binds read_source without replacing the builder on ${Model.name}`, async t => {
    const pptx = await inspectSkillPackage(resolve(import.meta.dirname, "../../agentloop-skills/skills/pptx"));
    const skill = { id: "discovered:pptx", name: "pptx", description: pptx.description, agentLoop: pptx.agentLoop } as PrivateSkill;
    const availableToolNames = [...names, "load_skill", "computer_write_file", "register_artifacts", "verify_artifact_acceptance"];
    const availableCapabilities = [
      ...planningCapabilitiesFromTools(registeredTestTools(availableToolNames), [source]),
      ...planningCapabilitiesFromSkills([skill]),
    ];
    const input: TaskSpec = { ...task(), availableSkills: [skill], availableCapabilities, availableToolNames, availableTools: registeredTestTools(availableToolNames) };
    const candidate = {
      schema: "agentloop.planDraft/v2", shape: "single_leaf",
      leaves: [{ key: "build", objective: "Build a PPTX from the supplied game design.", role: "produce", targetIds: ["deck"],
        inputs: [{ kind: "uploaded_source", id: source.id }],
        execution: { kind: "skills", bindings: [{ skillId: skill.id, role: "primary_builder", reason: "Build the requested PPTX." }] },
      }],
    };
    const model = new Model({ baseUrl: "https://fixture.example.test/v1", model: "fixture", apiKey: "fixture",
      contextWindowTokens: 128000, maxOutputTokens: 8192, maxAttempts: 1, promptLayout: "history-prefix-v1" });
    const bodies: Array<Record<string, any>> = [];
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      bodies.push(body);
      assert.doesNotMatch(JSON.stringify(body.tools), /authorized_tool_use/);
      const tool = "submit_outcome_plan";
      assert.equal((body.tools[0].function ?? body.tools[0]).name, tool);
      assert.doesNotMatch(JSON.stringify(body), /requiredFacts/);
      const args = JSON.stringify(candidate);
      return new Response(JSON.stringify(Model === ResponsesModel
        ? { id: "response", status: "completed", output: [{ type: "function_call", call_id: "draft", name: tool, arguments: args }] }
        : { choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: "", tool_calls: [
          { id: "draft", type: "function", function: { name: tool, arguments: args } },
        ] } }] }), { headers: { "content-type": "application/json" } });
    });
    const planner = new GraphDecisionRuntime(testPlanner, model, { maxPlanningTurns: 1 });
    const proposal = await planner.plan(input);
    const plan = admitPlan({ runId: input.runId, proposal, canonicalState: input.canonicalState, availableSkills: [skill],
      availableCapabilities, availableToolNames: new Set(availableToolNames), availableTools: registeredTestTools(new Set(availableToolNames)), availableUploadedSourceIds: [source.id] });
    const leaf = plan.steps[0]!;
    assert.equal(bodies.length, 1);
    assert.deepEqual(leaf.skillIds, [skill.id]);
    assert.deepEqual(leaf.targetIds, ["deck"]);
    assert.deepEqual(leaf.sourceConstraint?.requiredUploadedSourceIds, [source.id]);
    assert.equal(Object.hasOwn(leaf, "requiredFacts"), false);
    assert.ok(leaf.executionBinding.evidenceProducers.some(producer => producer.evidenceKind === "source_summary"
      && producer.capabilityId === "uploaded_source_read" && producer.resolvedToolNames.includes("read_source")));
});

test("reopening a historical plan keeps its committed criteria and producer bindings", async t => {
  const dir = await mkdtemp(join(tmpdir(), "plan-reopen-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "runs.sqlite");
  const input = task();
  const proposal = compilePlanDraft(draft(), input);
  const legacyCriterion = { id: "required_fact:win-condition", description: "Explain the design's victory condition.",
    source: "task" as const, verification: "model_judged" as const, blocking: true };
  const plan = admit(input, { ...proposal, steps: proposal.steps.map(step => ({
    ...step, successCriteria: [...step.successCriteria, legacyCriterion],
  })) });
  const original = new AppDatabase(path);
  try {
    await original.prepare("INSERT INTO runs(id, owner_user_id, depth, allow_dangerous_tools, status, input, created_at) VALUES (?, 'owner', 0, 0, 'running', ?, 1)")
      .run(input.runId, input.canonicalState.intent.userInput);
    await new PlanRepository(original).create(plan);
    await original.prepare("UPDATE plan_steps SET required_facts_json = ? WHERE plan_id = ?")
      .run(JSON.stringify([{ id: "win-condition", description: legacyCriterion.description, evidenceKinds: ["source_summary"] }]), plan.id);
  } finally {
    await original.close();
  }
  const reopened = new AppDatabase(path);
  try {
    const restored = (await new PlanRepository(reopened).get(plan.id)).steps[0]!;
    assert.equal(Object.hasOwn(restored, "requiredFacts"), false);
    assert.deepEqual(restored.successCriteria, plan.steps[0]!.successCriteria);
    assert.deepEqual(restored.executionBinding, plan.steps[0]!.executionBinding);
  } finally {
    await reopened.close();
  }
});

test("v2 drafts reject retired fact declarations without accepting an old model protocol", () => {
  const input = task();
  const current = draft();
  const old = { ...current, leaves: current.leaves.map(leaf => ({ ...leaf, requiredFacts: [] })) };
  assert.throws(() => compilePlanDraft(old, input), /requiredFacts|unsupported|Unrecognized/i);
  const pending = { ...current, leaves: current.leaves.map(leaf => ({ ...leaf, requiredFacts: [{ description: "a past obligation" }] })) };
  assert.throws(() => compilePlanDraft(pending, input), /requiredFacts|unsupported|Unrecognized/i);
  assert.throws(() => compilePlanDraft({ ...current, schema: "agentloop.planDraft/v1" } as any, input), /v2/);
});
