import { testPlanner } from "./fixtures/in-memory-decisions.ts";
import { registeredTestTools } from "./registered-runtime-tools.ts";
import { WORK_TRANSITION_TOOL } from "../src/planning/work-transition.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import { renderPromptBlocks } from "../src/runtime/prompt-sections.ts";
import { buildDynamicSystemPromptRepresentation } from "../src/runtime/dynamic-prompt.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { PlanningRuntime, executionPlanningOptions } from "../src/planning/goal-execution.ts";
import { createRunPlanningState } from "../src/planning/progressive-plan.ts";
import { admitPlan } from "../src/planning/admission.ts";

for (const Model of [OpenAICompatibleModel, ResponsesModel]) for (const layout of ["stable-prefix-v1", "history-prefix-v1"] as const)
test(`${Model.name} ${layout} sends the stable work control and current-work facts dynamically and preserves the actual static prefix`, async t => {
  const bodies: any[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return Response.json(Model === ResponsesModel
      ? { status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }] }
      : { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "done" } }] });
  });
  const state = createCanonicalRunState({ runId: "wire-work", userInput: "Explain the two supplied records",
    executionProtocol: { orchestration: "goal-execution-v1", planningDraft: "v2", stepCandidateControl: false },
    planningState: createRunPlanningState(executionPlanningOptions({ maxRounds: 4, maxPlanningCalls: 8, maxStepExecutions: 8 })),
    understanding: understandTask({ objective: "Explain the two supplied records", resolvedTaskIntent: {
      schema: "agentloop.conversationTaskIntent/v1", operation: "analysis", requiresExecution: true,
      deliverables: [{ targetId: "answer", purpose: "Explain records", expectedArtifactCount: 1, action: "none", kind: "none", surface: "conversation" }],
    } }) });
  const proposal = await new PlanningRuntime({ ...testPlanner, descriptor: { ...testPlanner.descriptor, kind: "deterministic" }, prepare: () => ({ kind: "proposal", proposal: { skillIds: [], capabilityIds: [] } }) }, {} as any).plan({ runId: state.runId, canonicalState: state, availableSkills: [], availableToolNames: [], availableTools: registeredTestTools([]) });
  const plan = admitPlan({ runId: state.runId, canonicalState: state, proposal, availableSkills: [], availableToolNames: new Set(), availableTools: registeredTestTools(new Set()),
    localMethodSelection: "at_dispatch", admissionPolicy: "progressive-v1" });
  const system = buildDynamicSystemPromptRepresentation({ phase: "execution", baseInstructions: ["Fixed system authority"], contractLines: ["Respect current permissions"] });
  const model = new Model({ baseUrl: "https://goal-wire.example.test/v1", apiKey: "fixture", model: "fixture",
    contextWindowTokens: 128000, maxOutputTokens: 4096, maxAttempts: 1, promptLayout: layout });
  for (const revision of [1, 2]) {
    const runtimeContext = { id: `work-${revision}`, phase: "execution" as const,
      ...renderPromptBlocks([{ key: "runtime.base", content: JSON.stringify({ currentWork: plan.steps[0]!,
        canonicalRevision: revision, constraint: revision === 1 ? "initial-scope" : "corrected-scope" }) }]) };
    await model.complete({ runId: state.runId, phase: "execution", systemPrompt: system.content, systemPromptSections: system.promptSections,
      runtimeContext, promptLayout: layout, tools: [WORK_TRANSITION_TOOL], messages: [{ role: "user", content: "Explain the current records" }] });
  }
  assert.equal(bodies.length, 2);
  for (const body of bodies) {
    assert.ok(JSON.stringify(body.tools).includes("request_work_transition"));
    assert.equal(JSON.stringify(body.tools), JSON.stringify(bodies[0].tools));
    assert.equal(body.workTransitions, undefined);
    assert.equal(body.goalExecution, undefined); assert.equal(body.orchestration, undefined); assert.equal(body.promptLayout, undefined);
    assert.match(JSON.stringify(body), /agentloop.stepExecutionBinding\/v2/);
    assert.match(JSON.stringify(body), /at_dispatch/);
  }
  assert.match(JSON.stringify(bodies[1]), /corrected-scope/);
  assert.doesNotMatch(JSON.stringify(bodies[1]), /initial-scope/);
  if (Model === ResponsesModel) assert.equal(bodies[0].instructions.split("<runtime_context")[0], bodies[1].instructions.split("<runtime_context")[0]);
  else {
    assert.equal(bodies[0].messages[0].role, bodies[1].messages[0].role);
    assert.equal(bodies[0].messages[0].content.split("<runtime_context")[0], bodies[1].messages[0].content.split("<runtime_context")[0]);
  }
  if (layout === "history-prefix-v1") for (const body of bodies) {
    const tail = (Model === ResponsesModel ? body.input : body.messages).at(-1);
    assert.ok(["system", "developer"].includes(tail.role));
    assert.match(JSON.stringify(tail), /canonicalRevision/);
  }
});
