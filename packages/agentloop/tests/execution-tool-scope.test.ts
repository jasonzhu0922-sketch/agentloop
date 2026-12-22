import assert from "node:assert/strict";
import test from "node:test";
import { registeredTestTools } from "./registered-runtime-tools.ts";
import { executionToolScope } from "../src/runtime/execution-tool-scope.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { createGoalStepExecutionBinding, planningCapabilitiesFromTools } from "../src/planning/step-execution-binding.ts";
import { createHumanLoopTool } from "../src/tools/human-loop-tool.ts";
import type { PlanStep, PlanStepProposal } from "../src/planning/contracts.ts";
import type { RuntimeTool } from "../src/tools/tool-registry.ts";

function fixture(operation: "transform_artifact" | "create_artifact" | "composite" = "transform_artifact", hasInput = true) {
  const state = createCanonicalRunState({ runId: "run", userInput: "Transform the provided files and deliver the requested output.",
    understanding: understandTask({ objective: "Transform the provided files", resolvedTaskIntent: {
      schema: "agentloop.conversationTaskIntent/v1", operation, requiresExecution: true,
      deliverables: [{ targetId: "out", purpose: "Transformed output", expectedArtifactCount: 1,
        surface: "workspace_artifact", action: "transform", kind: "document", format: "pdf" }],
    } }) });
  const local = registeredTestTools(["computer_read_file", "computer_compute_table", "computer_write_file",
    "computer_patch_file", "computer_run_command", "convert_artifact", "verify_artifact_acceptance", "materialize_source_file", "read_source",
    "read_result", "register_artifacts", "webfetch", "websearch"]);
  const sourceOnly: RuntimeTool = { name: "arbitrary_external_operation", source: { id: "external", transport: "mcp" },
    description: "Read unrelated external information", capabilities: [{ id: "external.information", category: "retrieval",
      producesEvidenceKinds: ["source_summary"], sourceKinds: ["web"] }], inputSchema: { type: "object" },
    effect: "read", executionMode: "parallel", replaySafe: false, parse: value => value, execute: async () => { throw Error("No effects in scope selection"); } };
  const remoteProducer: RuntimeTool = { ...local.find(tool => tool.name === "computer_write_file")!, name: "remote_file_producer",
    source: { id: "remote-builder", transport: "mcp" } };
  const unknown: RuntimeTool = { ...sourceOnly, name: "unknown_method", capabilities: undefined };
  const tools = [...local, sourceOnly, remoteProducer, unknown, createHumanLoopTool()];
  const proposal: PlanStepProposal = { id: "current", objective: state.intent.userInput, role: "deliver", dependencies: [],
    skillIds: [], requiredCapabilities: [], targetIds: ["out"], ...(hasInput ? { inputResultRefs: [{ schema: "agentloop.resultRef/v1", resultId: "rr_input" }] } : {}),
    successCriteria: [] };
  const binding = createGoalStepExecutionBinding({ step: proposal, availableTools: tools, availableToolNames: new Set(tools.map(tool => tool.name)),
    availableCapabilities: planningCapabilitiesFromTools(tools), state });
  return { state, tools, step: { ...proposal, executionBinding: binding } as PlanStep };
}

test("base operations remain in scope without implicitly selecting remote producers", () => {
  const input = fixture(), scope = executionToolScope(input);
  for (const name of ["computer_read_file", "computer_compute_table", "computer_write_file", "computer_patch_file",
    "computer_run_command", "convert_artifact", "verify_artifact_acceptance", "read_result",
    "register_artifacts", "request_human_loop"]) assert.ok(scope.names.includes(name), name);
  for (const name of ["websearch", "webfetch", "remote_file_producer", "arbitrary_external_operation"]) assert.ok(!scope.names.includes(name), name);
  assert.equal(scope.unknownOperations, 1);
  assert.equal(scope.fullCatalogExplicit, false);
});

test("composite work does not expose unselected external sources", () => {
  for (const input of [fixture("composite"), fixture("transform_artifact", false)]) {
    const scope = executionToolScope(input);
    assert.ok(!scope.names.includes("webfetch"));
    assert.ok(!scope.names.includes("arbitrary_external_operation"));
    assert.ok(scope.names.includes("computer_compute_table"), "the registry owns actual input readiness");
  }
  const input = fixture();
  const state = { ...input.state, intent: { ...input.state.intent, requiredToolSourceIds: ["external"] } };
  assert.ok(!executionToolScope({ ...input, state }).names.includes("arbitrary_external_operation"));
});

test("explicit whole-catalog need stays explicit; a tool rename does not change relevance", () => {
  const input = fixture(), binding = input.step.executionBinding;
  const scope = executionToolScope({ ...input, step: { ...input.step, executionBinding: { ...binding, requiredCapabilities: ["authorized_tool_use"] } } });
  assert.deepEqual(scope.names, input.tools.map(tool => tool.name));
  const renamed = input.tools.map(tool => tool.name === "arbitrary_external_operation" ? { ...tool, name: "workspace_pdf_merge" } : tool);
  assert.ok(!executionToolScope({ ...input, tools: renamed }).names.includes("workspace_pdf_merge"));
});

test("creating or analyzing a file keeps local work methods and excludes unrelated external methods", () => {
  assert.ok(!executionToolScope(fixture("create_artifact")).names.includes("arbitrary_external_operation"));
  const composite = executionToolScope(fixture("composite"));
  assert.ok(composite.names.includes("computer_run_command"));
  assert.ok(!composite.names.includes("arbitrary_external_operation"));
});

test("a named Skill action stays visible through its admitted registered delegate", () => {
  const input = fixture();
  const delegate = input.tools.find(tool => tool.name === "computer_run_command")!;
  const action = { ...delegate, name: "arbitrary_loaded_action", executionDelegate: delegate };
  const scope = executionToolScope({ ...input, tools: [...input.tools, action], step: { ...input.step,
    executionBinding: { ...input.step.executionBinding, schema: "agentloop.stepExecutionBinding/v1",
      resolvedToolNames: [delegate.name] } as PlanStep["executionBinding"] } });
  assert.ok(scope.names.includes(action.name));
  assert.ok(!scope.names.includes("arbitrary_external_operation"));
});

test("an explicit process-file method remains relevant without inventing a final file target", () => {
  const input = fixture();
  const state = { ...input.state, targets: { out: { ...input.state.targets.out!, surface: "conversation" as const } } };
  assert.ok(!executionToolScope({ ...input, state }).names.includes("register_artifacts"));
  const explicit = { ...state, intent: { ...state.intent, turnResolution: {
    ...state.intent.turnResolution, requiredCapabilityReferences: [{ kind: "tool" as const, reference: "register_artifacts" }],
  } } } as typeof state;
  const executionBinding = createGoalStepExecutionBinding({ step: input.step, state: explicit, availableTools: input.tools,
    availableToolNames: new Set(input.tools.map(tool => tool.name)), availableCapabilities: planningCapabilitiesFromTools(input.tools) });
  const step = { ...input.step, executionBinding };
  assert.ok(executionToolScope({ ...input, step, state: explicit }).names.includes("register_artifacts"));
  assert.ok(!executionToolScope({ ...input, step, state: explicit,
    tools: input.tools.filter(tool => tool.name !== "register_artifacts") }).names.includes("register_artifacts"),
  "a formal method reference never restores a tool removed from the authorized candidates");
});

test("fixed and open work keep authorized base operations before a file exists, including for conversation output", () => {
  const input = fixture("create_artifact", false);
  const state = { ...input.state, targets: { out: { ...input.state.targets.out!, surface: "conversation" as const } } };
  const tools = registeredTestTools(["computer_list_directory", "computer_find_files", "computer_read_file",
    "computer_write_file", "computer_patch_file", "computer_run_command", "read_result", "materialize_result_json",
    "verify_artifact_acceptance", "convert_artifact", "websearch", "webfetch"]);
  const base = tools.filter(tool => tool.scopeRole === "base");
  const expected = base.map(tool => tool.name);
  for (const schema of ["agentloop.stepExecutionBinding/v1", "agentloop.stepExecutionBinding/v2"] as const) {
    const step = { executionBinding: { ...input.step.executionBinding, schema, requiredCapabilities: [],
      resolvedToolNames: [] } as PlanStep["executionBinding"] };
    const projected = executionToolScope({ state, step, tools: [...tools, ...registeredTestTools(["register_artifacts"])] });
    assert.deepEqual(projected.names, expected);
    assert.deepEqual(executionToolScope({ state, step, tools: tools.slice(1) }).names, expected.slice(1));
    const readOnly = { ...state, intent: { ...state.intent, turnResolution: { mode: "reply" } } } as typeof state;
    assert.deepEqual(executionToolScope({ state: readOnly, step, tools }).names,
      base.filter(tool => tool.effect === "read").map(tool => tool.name));
  }
});

test("admitted provider preparation does not expose another provider or unrelated source kinds", () => {
  const input = fixture("create_artifact", false);
  const tool = input.tools.find(t => t.name === "arbitrary_external_operation")!;
  const operation = (id: string, source = "selected", kind = "database") => ({ ...tool, name: id,
    source: { ...tool.source!, id: source }, capabilities: [{ id, category: "data", sourceKinds: [kind], producesEvidenceKinds: [] }] });
  const methods = [operation("query"), operation("prepare"), operation("other", "unselected"), operation("catalog", "selected", "web")];
  const step = { ...input.step, executionBinding: { ...input.step.executionBinding,
    requiredCapabilities: ["query"], resolvedToolNames: ["query"] } };
  const projected = executionToolScope({ ...input, step, tools: methods });
  assert.deepEqual(projected.names, ["query"]);
  assert.deepEqual(executionToolScope({ ...input, tools: methods, step: { ...step, executionBinding: {
    ...step.executionBinding, requiredCapabilities: ["query", "prepare"], resolvedToolNames: ["query", "prepare"],
  } } }).names, ["query", "prepare"]);
  assert.deepEqual(executionToolScope({ ...input, step, tools: methods.slice(1) }).names, []);
});

test("a shared workflow or category cannot reintroduce a declined business operation", () => {
  const input = fixture();
  const template = input.tools.find(t => t.name === "arbitrary_external_operation")!;
  const tools = ["selected", "declined"].map(name => ({ ...template, name,
    capabilities: [{ id: "custom." + name, category: "data_analysis", sourceKinds: [] }] }));
  const step = { ...input.step, executionBinding: { ...input.step.executionBinding,
    requiredCapabilities: ["custom.selected"], resolvedToolNames: ["selected"] } };
  assert.deepEqual(executionToolScope({ ...input, step, tools }).names, ["selected"]);
  assert.deepEqual(executionToolScope({ ...input, step, tools: tools.slice(1) }).names, []);
});

test("83f79338: admitted Result materialization does not require its own output file", () => {
  const input = fixture("create_artifact", false);
  const [materialize] = registeredTestTools(["materialize_result_json"]);
  const step = { ...input.step, executionBinding: { ...input.step.executionBinding,
    requiredCapabilities: ["runtime_result_json_materialization"], resolvedToolNames: [materialize!.name] } };
  const scope = executionToolScope({ ...input, step, tools: [...input.tools, materialize!] });
  assert.ok(scope.names.includes(materialize!.name));
  assert.ok(!scope.names.includes("websearch"));
  assert.ok(!executionToolScope({ ...input, step }).names.includes(materialize!.name), "no restoration after revoke");
  const fixed = { ...step, executionBinding: { ...step.executionBinding, schema: "agentloop.stepExecutionBinding/v1" as const } };
  assert.ok(!executionToolScope({ ...input, step: fixed }).names.includes("unknown_method"));
});

test("delivery mode cannot remove a required operation or grant ambient writes to a reply", () => {
  const input = fixture("composite", false);
  const tools = registeredTestTools(["materialize_result_json", "computer_write_file", "computer_run_command"]);
  const required = ["runtime_result_json_materialization"];
  const bound = ["materialize_result_json"];
  const names = (mode: "reply" | "execute", requiredCapabilities: string[], resolvedToolNames: string[], granted = tools) =>
    executionToolScope({ state: { ...input.state, intent: { ...input.state.intent, turnResolution: { mode } },
      targets: { out: { ...input.state.targets.out!, surface: "conversation" } } } as typeof input.state,
      step: { executionBinding: { ...input.step.executionBinding, requiredCapabilities, resolvedToolNames } },
      tools: granted }).names;
  assert.deepEqual(names("reply", required, bound), bound);
  assert.ok(names("execute", required, bound).includes(bound[0]!));
  assert.deepEqual(names("reply", [], bound), []);
  assert.deepEqual(names("reply", ["authorized_tool_use"], bound), []);
  assert.deepEqual(names("reply", required, []), []);
  assert.deepEqual(names("reply", required, bound, tools.slice(1)), []);
});

test("an extracted-text answer and an original-file operation have different upload methods", () => {
  const input = fixture("create_artifact", false);
  const state = { ...input.state, targets: { out: { ...input.state.targets.out!, surface: "conversation" as const } },
    intent: { ...input.state.intent, understanding: { ...input.state.intent.understanding, workflow: ["acquire" as const] } } };
  const binding = { ...input.step.executionBinding, requiredUploadedSourceIds: ["current"],
    requiredCapabilities: ["uploaded_source_read"], resolvedToolNames: ["read_source"] };
  const names = (executionBinding: typeof binding) => executionToolScope({ ...input, state, step: { executionBinding } }).names;
  assert.ok(names(binding).includes("read_source"));
  assert.ok(names(binding).includes("materialize_source_file"));
  const reply = { ...state, intent: { ...state.intent, turnResolution: { mode: "reply" } } } as typeof state;
  assert.ok(!executionToolScope({ ...input, state: reply, step: { executionBinding: binding } }).names.includes("materialize_source_file"));
  assert.ok(names({ ...binding, resolvedToolNames: ["read_source", "computer_run_command"] }).includes("materialize_source_file"));
});
