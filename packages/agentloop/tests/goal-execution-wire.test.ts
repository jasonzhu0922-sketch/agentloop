import { testPlanner } from "./fixtures/in-memory-decisions.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { registeredTestTools } from "./registered-runtime-tools.ts";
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
test(`${Model.name} ${layout} sends current-work facts dynamically and preserves the actual static prefix`, async t => {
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
      runtimeContext, promptLayout: layout, tools: [], messages: [{ role: "user", content: "Explain the current records" }] });
  }
  assert.equal(bodies.length, 2);
  for (const body of bodies) {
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

for (const Model of [OpenAICompatibleModel, ResponsesModel]) test(`${Model.name} encodes only current table choices and removes revoked input schemas`, async t => {
  const bodies: any[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return Response.json(Model === ResponsesModel
      ? { status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }] }
      : { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "done" } }] });
  });
  const model = new Model({ baseUrl: "https://table-wire.example.test/v1", apiKey: "fixture", model: "fixture",
    contextWindowTokens: 128000, maxOutputTokens: 4096, maxAttempts: 1 });
  const names = ["read_result", "extract_source_tables", "computer_compute_table"];
  const registry = new ToolRegistry(registeredTestTools(names));
  const uploaded = { id: "src_" + "a".repeat(32), sha256: "b".repeat(64) };
  const grant = createCapabilityGrant({ actorUserId: "tester", runId: "table-wire", depth: 0, allowedToolNames: names,
    allowedSkillIds: [], uploadedSources: [{ ...uploaded, extension: ".xlsx", status: "ready",
      originalName: "fixture.xlsx", mimeType: "application/octet-stream", byteSize: 200, chunkCount: 1, truncated: false }] });
  const input = { producer: "extract_source_tables", origin: "uploaded_table" as const, uploaded,
    source: { path: "private-input.json", sha256: "a".repeat(64) }, catalogComplete: true,
    tables: [{ id: "0", name: "sheet", selection: { pointer: "/records" } }] };
  const system = buildDynamicSystemPromptRepresentation({ phase: "execution", baseInstructions: ["Fixed system authority"], contractLines: [] });
  for (const snapshot of [registry.materialize(grant), registry.materialize(grant, { workspaceInputs: [input] }),
    registry.materialize({ ...grant, uploadedSources: [] }, { workspaceInputs: [input] })]) {
    await model.complete({ runId: grant.runId, phase: "execution", systemPrompt: system.content, systemPromptSections: system.promptSections,
      tools: snapshot.definitions, messages: [{ role: "user", content: "Analyze the uploaded records" }] });
  }
  const catalogs = bodies.map(body => body.tools.map((tool: any) => tool.function ?? tool));
  assert.deepEqual(catalogs.map(tools => tools.map((tool: any) => tool.name)), [names.slice(0, 2), names, names.slice(0, 1)]);
  assert.ok(!("sourceId" in catalogs[0][1].parameters.properties));
  assert.deepEqual(Object.keys(catalogs[1][2].parameters.properties), ["queries"]);
  const [rows, fields] = catalogs[1][2].parameters.properties.queries.items.oneOf;
  assert.deepEqual(rows.properties.operation.enum, ["count_rows"]);
  assert.equal(rows.additionalProperties, false);
  assert.ok(!("field" in rows.properties) && "groupBy" in rows.properties && "where" in rows.properties);
  assert.ok(!fields.properties.operation.enum.includes("count_rows") && fields.required.includes("field"));
  assert.doesNotMatch(JSON.stringify(bodies), /private-input|computer_inspect_table|valuePointer/);
});
