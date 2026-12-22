import { testPlanner } from "./fixtures/in-memory-decisions.ts";
import { requiresArtifactCheck } from "../src/runtime/tool-progress-policy.ts";
import { builtinToolCapabilities } from "../src/planning/capability-catalog.ts";
import { registeredTestTools } from "./registered-runtime-tools.ts";
import { readLoopStepFrame } from "./fixtures/prompt-context.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { GraphDecisionRuntime } from "../src/planning/planner.ts";
import { runAgentLoop } from "../src/runtime/agent-loop.ts";
import { reconstructExecutionFailureGuardState } from "../src/runtime/execution-failure-guard.ts";
import { buildRuntimeDeliveryCandidate, deliveryClaimsForCurrentTargetBindings } from "../src/runtime/delivery-candidate.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { formatPracticePromptAugmentation } from "../src/runtime/dynamic-prompt.ts";
import { resolvePracticeProfileResolution, type PracticeProfileCatalog } from "../src/runtime/practice-profiles.ts";
import { observedSourceKindsFromToolEvidence } from "../src/runtime/source-family-observation.ts";
import { createStepExecutionStrategyProfile, type StepExecutionStrategy } from "../src/runtime/step-execution-strategy.ts";
import { renderPromptBlocks } from "../src/runtime/prompt-sections.ts";
import { classifyTaskIntent, understandTask } from "../src/runtime/task-intent.ts";
import { inferOperationProfile } from "../src/runtime/operation-profiles.ts";
import {
  deriveRuntimeStepEvidenceState,
  runtimeStepToolProgressPolicy,
} from "../src/runtime/tool-progress-policy.ts";
import type {
  CapabilityGrant,
  ModelAdapter,
  ModelInvocation,
  ModelResponse,
  ModelStreamSink,
  RuntimeEvent,
} from "../src/runtime/contracts.ts";
import { AppError } from "../src/shared/errors.ts";
import { ComputerExecutor } from "../src/computer/computer-executor.ts";
import { createComputerTools } from "../src/tools/computer-tools.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";
import type { RuntimeTool } from "../src/tools/tool-registry.ts";
import { artifactProgressPolicyForTest, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

test("authoring a helper does not declare a computation or discharge missing source facts", () => {
  const policy = runtimeStepToolProgressPolicy(["source_summary"]);
  const source = { toolCallId: "write-source", toolName: "computer_write_file", isError: false,
    result: JSON.stringify({ path: "compute.py", bytes: 100, sha256: "a".repeat(64) }) };
  const unrelated = { toolCallId: "unrelated", toolName: "computer_run_command", isError: false,
    result: JSON.stringify({ exitCode: 0, stdout: "ready" }) };
  const evidence = [source, unrelated];
  const pending = deriveRuntimeStepEvidenceState({ policy, evidence });
  assert.equal(pending?.pendingComputation, undefined);
  assert.equal(Object.hasOwn(pending!, "nextAction"), false);
  assert.ok(pending?.missingToolEvidenceKinds.includes("source_summary"));
  assert.equal(pending?.workProduct.status, "none", "Auxiliary code is not a deliverable");
  const completed = deriveRuntimeStepEvidenceState({ policy, evidence: [...evidence, {
    toolCallId: "execute", toolName: "computer_run_command", isError: false,
    result: JSON.stringify({ exitCode: 0, computationReceipt: { schema: "agentloop.commandComputationReceipt/v1", facts: { total: 140 } } }),
  }] });
  assert.equal(completed?.pendingComputation, undefined);
  assert.equal(deriveRuntimeStepEvidenceState({ policy: artifactProgressPolicyForTest(["artifact_path"], [{ id: "artifact", kind: "code", terminalRequired: true }]), evidence: [source] })?.pendingComputation, undefined);
  assert.equal(deriveRuntimeStepEvidenceState({ policy: artifactProgressPolicyForTest(["artifact_path"], [{ id: "artifact", kind: "document", format: "pdf", terminalRequired: true }]), evidence: [source] })?.pendingComputation, undefined);
});

test("execution failure guard stops repeated command failures before a third side effect", async () => {
  let executions = 0;
  let turns = 0;
  const events: RuntimeEvent[] = [];
  const tools: RuntimeTool<unknown>[] = [{ capabilities: builtinToolCapabilities("workspace_command_computation", "skill_local_script_execution", "workspace_artifact_write"), 
    name: "computer_run_command",
    description: "Run a command",
    inputSchema: { type: "object" },
    parse: value => value,
    execute: async () => { executions += 1; return { exitCode: 1, stderr: "build failed" }; },
  }];
  const grant = makeGrant(["computer_run_command"]);
  await assert.rejects(() => runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Execute the requested command.",
    input: "Run the build.",
    model: {
      limits: TEST_MODEL_LIMITS,
      complete: async request => {
        turns += 1;
        assert.ok(request.runtimeContext?.content.includes("runtime_execution_feedback") || turns === 1);
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `build-${turns}`, name: "computer_run_command", arguments: { command: "python3 build.py", cwd: "/workspace", args: [] } }] };
      },
    },
    tools: new ToolRegistry(tools),
    grant,
    maxSteps: 20,
    emit: event => { events.push(event); },
  }), error => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, "STEP_NOT_COMPLETED");
    assert.equal(error.details?.reason, "execution_failure_circuit_open");
    return true;
  });
  assert.equal(executions, 2);
  assert.equal(events.some(event => event.type === "execution.failure_circuit_opened"), true);
  const observed = events.filter(event => event.type === "execution.failure_observed");
  assert.equal(observed.length > 0, true);
  // Recovery rebuilds per-call failure identity from these events.
  assert.equal(typeof observed[0]?.data.toolCallId, "string");
  assert.equal(typeof observed[0]?.data.operationFingerprint, "string");
  const reconstructed = reconstructExecutionFailureGuardState(events);
  assert.equal(Object.values(reconstructed.scopes).some(scope => scope.totalFailures === 2), true);
  assert.equal(Object.values(reconstructed.scopes).some(scope => scope.quarantinedOperationFingerprints.length === 1), true);
});

test("focused domain context is refreshed for a model decision and carried in a typed dynamic section", async () => {
  const grant = makeGrant([]);
  let projections = 0;
  const source = { id: "domain:metric", sourceId: "catalog:7", version: "7", scope: "run-1", precision: "exact" as const,
    kind: "selected_context" as const, selection: "metric.amount" };
  const result = await runAgentLoop({
    runId: grant.runId, grant, systemPrompt: "Answer from current evidence.", input: "What is the amount?", maxSteps: 2,
    domainContextMode: "focused",
    domainContextProvider: {
      extensionId: "data-agent",
      project: async input => {
        projections += 1;
        assert.equal(input.phase, "execution");
        assert.equal(input.scope.runId, grant.runId);
        return { schema: "agentloop.domainContextProjection/v1", extensionId: "data-agent", scope: input.scope, revision: `r${projections}`,
          content: JSON.stringify({ schema: "data-agent.domainContext/v1", adoptedSemantics: [{ metric: "amount" }], currentNeeds: [] }),
          sources: [source], needs: [source] };
      },
    },
    tools: new ToolRegistry([]),
    model: { limits: TEST_MODEL_LIMITS, complete: async request => {
      const section = request.runtimeContext?.promptSections?.sections.find(item => item.key === "runtime.domain-context");
      assert.ok(section);
      assert.match(section.content, /data-agent\.domainContext\/v1/);
      assert.match(section.content, /revision="r1"/);
      assert.equal(request.runtimeContext?.content.includes(section.content), true);
      return { content: "The recorded amount is 42.", finishReason: "stop", toolCalls: [] };
    } },
  });
  assert.equal(result.output, "The recorded amount is 42.");
  assert.equal(projections, 1);
});

test("a failed domain state write preserves the committed Tool result and continues with stale status", async () => {
  const grant = makeGrant(["read_amount"]);
  let modelCalls = 0;
  let updateStatus = "current";
  const result = await runAgentLoop({
    runId: grant.runId, grant, systemPrompt: "Use current domain state.", input: "Read the amount.", maxSteps: 3,
    domainContextMode: "focused",
    domainContextProvider: {
      extensionId: "data-agent",
      project: async input => {
        updateStatus = input.updateStatus;
        return { schema: "agentloop.domainContextProjection/v1", extensionId: "data-agent", scope: input.scope,
          revision: "r1", content: JSON.stringify({ schema: "data-agent.domainContext/v1", status: input.updateStatus }),
          sources: [], needs: [] };
      },
      updateAfterToolCommit: async () => { throw new Error("extension storage unavailable"); },
    },
    tools: new ToolRegistry([{
      name: "read_amount", description: "Read amount", inputSchema: { type: "object" }, parse: value => value,
      execute: async () => ({ amount: 42 }),
    }]),
    model: { limits: TEST_MODEL_LIMITS, complete: async request => {
      modelCalls += 1;
      if (modelCalls === 1) return { content: "", finishReason: "tool_calls",
        toolCalls: [{ id: "read-amount", name: "read_amount", arguments: {} }] };
      assert.match(request.runtimeContext?.content ?? "", /status="stale"/);
      return { content: "The amount is 42.", finishReason: "stop", toolCalls: [] };
    } },
  });
  assert.equal(result.output, "The amount is 42.");
  assert.equal(result.toolEvidence.some(evidence => evidence.toolCallId === "read-amount" && !evidence.isError), true);
  assert.equal(modelCalls, 2);
  assert.equal(updateStatus, "stale");
});

test("committed domain context writes are scoped, bounded references visible to the next decision", async () => {
  const grant = makeGrant(["read_amount"]);
  const events: RuntimeEvent[] = [];
  let modelCalls = 0;
  let sawUpdate = false;
  const result = await runAgentLoop({
    runId: grant.runId, grant, systemPrompt: "Use current domain state.", input: "Read the amount.", maxSteps: 3,
    domainContextMode: "focused",
    domainContextProvider: {
      extensionId: "data-agent",
      project: async input => {
        if (input.updates.length > 0) {
          sawUpdate = true;
          assert.equal(input.updates[0]?.recordRef, "data-agent:state:r1");
          assert.equal(input.updateStatus, "current");
        }
        return { schema: "agentloop.domainContextProjection/v1", extensionId: "data-agent", scope: input.scope,
          revision: input.updates.at(-1)?.revision ?? "r0", content: JSON.stringify({ updateCount: input.updates.length }),
          sources: [], needs: [] };
      },
      updateAfterToolCommit: async ({ scope }) => ({ schema: "agentloop.domainContextUpdate/v1", extensionId: "data-agent",
        runId: grant.runId, updateId: "update-1", revision: "r1", scope, sourceIds: ["query:amount"],
        recordRef: "data-agent:state:r1", recordDigest: "a".repeat(64) }),
    },
    tools: new ToolRegistry([{
      name: "read_amount", description: "Read amount", inputSchema: { type: "object" }, parse: value => value,
      execute: async () => ({ amount: 42 }),
    }]),
    model: { limits: TEST_MODEL_LIMITS, complete: async request => {
      modelCalls += 1;
      if (modelCalls === 1) return { content: "", finishReason: "tool_calls",
        toolCalls: [{ id: "read-amount", name: "read_amount", arguments: {} }] };
      assert.match(request.runtimeContext?.content ?? "", /updateCount":1/);
      return { content: "The amount is 42.", finishReason: "stop", toolCalls: [] };
    } },
    emit: event => { events.push(event); },
  });
  assert.equal(result.output, "The amount is 42.");
  assert.equal(sawUpdate, true);
  assert.equal(events.filter(event => event.type === "domain_context.updated").length, 1);
});

test("strategy-change permits completion without inventing verified material progress from a command receipt", async () => {
  let turns = 0;
  let executions = 0;
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["computer_run_command"]);
  const result = await runAgentLoop({
    runId: grant.runId, grant, systemPrompt: "Run the build.", input: "Build the output.", maxSteps: 12,
    tools: new ToolRegistry([{ capabilities: builtinToolCapabilities("workspace_command_computation", "skill_local_script_execution", "workspace_artifact_write"), 
      name: "computer_run_command", description: "Build", inputSchema: { type: "object" }, parse: value => value,
      execute: async () => {
        executions += 1;
        return executions <= 4 ? { exitCode: 1, stderr: "build failed" }
          : { exitCode: 0, fileChanges: [{ path: "dist/output.txt", changeType: "created", bytes: 1, sha256: "a".repeat(64) }] };
      },
    }]),
    model: { limits: TEST_MODEL_LIMITS, complete: async request => {
      turns += 1;
      if (turns === 4 || turns === 5) {
        assert.match(request.runtimeContext?.content ?? "", /runtime_execution_failure_guard/);
      }
      return turns <= 5
        ? { content: "", finishReason: "tool_calls", toolCalls: [{ id: `build-${turns}`, name: "computer_run_command",
          arguments: { command: `build-strategy-${turns}`, cwd: "/workspace" } }] }
        : { content: "Build completed.", finishReason: "stop", toolCalls: [] };
    } },
    evaluateCandidate: async () => ({ approved: true, feedback: "The repaired operation produced the output." }),
    emit: event => { events.push(event); },
  });
  assert.equal(result.output, "Build completed.");
  assert.equal(executions, 5);
  assert.equal(events.filter(event => event.type === "execution.failure_observed").length, 4);
  assert.equal(events.some(event => event.type === "execution.failure_circuit_opened"), false);
  assert.equal(events.some(event => event.type === "execution.failure_circuit_recovered" && event.data.materialProgress === true), false);
});

test("cancelling during failure repair stops model and Tool dispatch without a failure report", async () => {
  const controller = new AbortController();
  const events: RuntimeEvent[] = [];
  let turns = 0;
  let executions = 0;
  const grant = makeGrant(["computer_run_command"]);
  await assert.rejects(runAgentLoop({
    runId: grant.runId, grant, systemPrompt: "Build", input: "Build", maxSteps: 20, signal: controller.signal,
    tools: new ToolRegistry([{ capabilities: builtinToolCapabilities("workspace_command_computation", "skill_local_script_execution", "workspace_artifact_write"), 
      name: "computer_run_command", description: "Build", inputSchema: { type: "object" }, parse: value => value,
      execute: async () => { executions += 1; return { exitCode: 1, stderr: "build failed" }; },
    }]),
    model: { limits: TEST_MODEL_LIMITS, complete: async () => {
      turns += 1;
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `build-${turns}`,
        name: "computer_run_command", arguments: { command: "build", cwd: "/workspace" } }] };
    } },
    emit: event => {
      events.push(event);
      if (event.type === "execution.failure_observed" && event.data.totalFailures === 2) controller.abort();
    },
  }), error => error instanceof AppError && error.code === "CANCELLED");
  assert.equal(turns, 2);
  assert.equal(executions, 2);
  assert.equal(events.filter(event => event.type === "execution.failure_observed").length, 2);
  assert.equal(events.some(event => event.type === "failure_report.started" || event.type === "execution.failure_circuit_opened"), false);
});

test("a successful unrelated command does not reset the Gap failure budget", async () => {
  let executions = 0;
  let turns = 0;
  const commands: string[] = [];
  const tools: RuntimeTool<unknown>[] = [{ capabilities: builtinToolCapabilities("workspace_command_computation", "skill_local_script_execution", "workspace_artifact_write"), 
    name: "computer_run_command",
    description: "Run a command",
    inputSchema: { type: "object" },
    parse: value => value,
    execute: async (_context, value) => {
      const command = (value as { command: string }).command;
      commands.push(command);
      if (command === "ls") {
        return {
          exitCode: 0,
          stdout: "",
          executionReceipt: {
            schema: "agentloop.commandExecutionReceipt/v1",
            startState: "started",
            completionState: "exited",
            effectScope: "workspace",
            workspaceFileChanges: { coverage: "complete", count: 0 },
          },
        };
      }
      executions += 1;
      return { exitCode: 1, stderr: "build failed" };
    },
  }];
  const grant = makeGrant(["computer_run_command"]);
  const commandsByTurn = ["python3 build.py", "python3 build.py", "ls", "python3 build.py"];
  await assert.rejects(() => runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Execute the requested command.",
    input: "Run the build.",
    model: {
      limits: TEST_MODEL_LIMITS,
      complete: async () => {
        turns += 1;
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: `call-${turns}`, name: "computer_run_command", arguments: { command: commandsByTurn[turns - 1], cwd: "/workspace", args: [] } }],
        };
      },
    },
    tools: new ToolRegistry(tools),
    grant,
    maxSteps: 20,
    emit: () => {},
  }), error => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, "STEP_NOT_COMPLETED");
    return true;
  });
  // The exit-0 `ls` carried an executionReceipt but changed nothing, so the
  // quarantined build command is still blocked before its third side effect.
  assert.deepEqual(commands, ["python3 build.py", "python3 build.py", "ls"]);
  assert.equal(executions, 2);
});

test("source-only step still needs source evidence after writing a helper", async () => {
  let turns = 0;
  let executions = 0;
  const tools: RuntimeTool<unknown>[] = [
    { capabilities: builtinToolCapabilities("workspace_artifact_write"),  name: "computer_write_file", description: "Author auxiliary source", inputSchema: { type: "object" }, parse: value => value,
      execute: async () => ({ path: "compute.py", bytes: 100, sha256: "a".repeat(64) }) },
    { capabilities: builtinToolCapabilities("workspace_command_computation", "skill_local_script_execution", "workspace_artifact_write"),  name: "computer_run_command", description: "Compute", inputSchema: { type: "object" }, parse: value => value,
      execute: async () => { executions += 1; return { exitCode: 0, computationReceipt: { schema: "agentloop.commandComputationReceipt/v1", facts: { total: 140 } },
        evidenceReceipt: { evidenceKinds: { satisfied: ["source_summary"] } } }; } },
  ];
  const grant = makeGrant(tools.map(tool => tool.name));
  const result = await runAgentLoop({ runId: grant.runId, systemPrompt: "Compute from the acquired source.", input: "Compute the total.",
    tools: new ToolRegistry(tools), grant, maxSteps: 5,
    progressPolicy: { ...runtimeStepToolProgressPolicy(["source_summary"]), autoCompleteFromEvidence: false },
    requireStructuredCandidateSynthesis: true,
    model: { limits: TEST_MODEL_LIMITS, complete: async request => {
      turns += 1;
      if (turns === 1) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "author", name: "computer_write_file", arguments: { path: "compute.py", content: "compute source" } }] };
      if (turns === 2) {
        assert.doesNotMatch(request.runtimeContext!.content, /execute_authored_computation/);
        assert.match(request.runtimeContext!.content, /missingToolEvidenceKinds/);
        assert.equal(request.tools.length, tools.length);
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "compute", name: "computer_run_command", arguments: { command: "python3", args: ["compute.py"], computationInputs: [{ path: "records.json" }] } }] };
      }
      return { content: "The total is 140.", finishReason: "stop", toolCalls: [] };
    } },
  });
  assert.equal(result.output, "The total is 140.");
  assert.equal(executions, 1);
  assert.equal(turns, 3);
});

test("repeated helper rewrites do not invent a computation execution obligation", () => {
  const evidence = Array.from({ length: 3 }, (_, index) => ({ toolCallId: `write-${index}`,
    toolName: "computer_write_file", isError: false, result: JSON.stringify({ path: "compute.py", sha256: "a".repeat(64) }) }));
  const state = deriveRuntimeStepEvidenceState({ policy: runtimeStepToolProgressPolicy(["source_summary"]), evidence });
  assert.equal(state?.pendingComputation, undefined);
  assert.ok(state?.missingToolEvidenceKinds.includes("source_summary"));
});

test("a failed computation is executed after its repair instead of converging on the write receipt", async () => {
  let executions = 0;
  let writes = 0;
  let turns = 0;
  const events: RuntimeEvent[] = [];
  const tools: RuntimeTool<unknown>[] = [
    { capabilities: builtinToolCapabilities("workspace_command_computation", "skill_local_script_execution", "workspace_artifact_write"),  name: "computer_run_command", description: "Compute from the existing records", inputSchema: { type: "object" },
      parse: value => value, execute: async () => {
        executions += 1;
        return executions === 1
          ? { exitCode: 1, stdout: "", stderr: "Traceback at line 17: KeyError: 0", computationEvidenceError: "Command did not succeed, so computation provenance cannot be verified." }
          : { exitCode: 0, stdout: "{\"total\":140}", stderr: "",
            computationReceipt: { schema: "agentloop.commandComputationReceipt/v1", facts: { total: 140 } } };
      } },
    { capabilities: builtinToolCapabilities("workspace_artifact_write"),  name: "computer_write_file", description: "Repair the computation", inputSchema: { type: "object" },
      parse: value => value, execute: async () => { writes += 1; return { path: "compute.py" }; } },
  ];
  const grant = makeGrant(tools.map(tool => tool.name));
  const result = await runAgentLoop({ runId: grant.runId, systemPrompt: "Compute and explain the total.", input: "Compute the recorded total.",
    grant, tools: new ToolRegistry(tools), maxSteps: 5, progressPolicy: runtimeStepToolProgressPolicy(["delivery_receipt"]),
    emit: event => { events.push(event); },
    model: { limits: TEST_MODEL_LIMITS, complete: async request => {
      turns += 1;
      if (turns === 3) {
        const frame = runtimeStepSemanticState(request.runtimeContext!.content);
        assert.equal(Object.hasOwn(frame, "nextAction"), false);
        assert.deepEqual(frame.pendingComputation, { toolCallId: "compute-1", sourceMutationCount: 1 });
        assert.ok(request.tools.some(tool => tool.name === "computer_run_command"));
        assert.ok(request.tools.some(tool => tool.name === "computer_write_file"), "The complete grant stays available");
      }
      if (turns === 1 || turns === 3) return { content: "", finishReason: "tool_calls", toolCalls: [{
        id: `compute-${turns}`, name: "computer_run_command", arguments: { command: "python3", args: ["compute.py"], computationInputs: [{ path: "records.json" }] },
      }] };
      if (turns === 2) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "repair", name: "computer_write_file",
        arguments: { path: "compute.py", mode: "overwrite", content: "corrected computation" } }] };
      return { content: "The recorded total is 140.", finishReason: "stop", toolCalls: [] };
    } },
  });
  assert.equal(result.output, "The recorded total is 140.");
  assert.equal(executions, 2);
  assert.equal(writes, 1);
  assert.equal(events.some(event => event.type === "loop.no_progress"), false);
});

test("chunked repair authoring retains the pending computation without spending the rewrite budget", async () => {
  let turns = 0;
  const events: RuntimeEvent[] = [];
  const tools: RuntimeTool<unknown>[] = [
    { capabilities: builtinToolCapabilities("workspace_command_computation", "skill_local_script_execution", "workspace_artifact_write"),  name: "computer_run_command", description: "Compute", inputSchema: { type: "object" }, parse: value => value,
      execute: async () => turns === 1
        ? { exitCode: 1, computationEvidenceError: "Command did not succeed." }
        : { exitCode: 0, computationReceipt: { schema: "agentloop.commandComputationReceipt/v1", facts: { total: 140 } } } },
    { capabilities: builtinToolCapabilities("workspace_artifact_write"),  name: "computer_write_file", description: "Append repair", inputSchema: { type: "object" }, parse: value => value,
      execute: async () => ({ path: "compute.py" }) },
  ];
  const grant = makeGrant(tools.map(tool => tool.name));
  const result = await runAgentLoop({ runId: grant.runId, systemPrompt: "Compute the total.", input: "Compute the total.",
    grant, tools: new ToolRegistry(tools), maxSteps: 8, progressPolicy: runtimeStepToolProgressPolicy(["delivery_receipt"]),
    emit: event => { events.push(event); },
    model: { limits: TEST_MODEL_LIMITS, complete: async request => {
      turns += 1;
      if (turns >= 3 && turns <= 6) {
        assert.ok(runtimeStepSemanticState(request.runtimeContext!.content).pendingComputation);
        assert.equal(request.tools.length, tools.length);
      }
      if (turns === 1 || turns === 6) return { content: "", finishReason: "tool_calls", toolCalls: [{
        id: `compute-${turns}`, name: "computer_run_command", arguments: { command: "python3", args: ["compute.py"] },
      }] };
      if (turns < 6) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `chunk-${turns}`,
        name: "computer_write_file", arguments: { path: "compute.py", mode: "append", content: `chunk-${turns}` } }] };
      return { content: "The total is 140.", finishReason: "stop", toolCalls: [] };
    } },
  });
  assert.equal(result.output, "The total is 140.");
  assert.equal(turns, 7);
  assert.equal(events.some(event => event.type === "loop.no_progress" && event.data.reason === "pending_computation_execution"), false);
});

test("repeated computation rewrites stop without consuming the entire execution budget", async () => {
  let writes = 0;
  let turns = 0;
  const events: RuntimeEvent[] = [];
  const tools: RuntimeTool<unknown>[] = [
    { capabilities: builtinToolCapabilities("workspace_command_computation", "skill_local_script_execution", "workspace_artifact_write"),  name: "computer_run_command", description: "Run computation", inputSchema: { type: "object" }, parse: value => value,
      execute: async () => ({ exitCode: 1, stdout: "", stderr: "KeyError: 0", computationEvidenceError: "Command did not succeed." }) },
    { capabilities: builtinToolCapabilities("workspace_artifact_write"),  name: "computer_write_file", description: "Write source", inputSchema: { type: "object" }, parse: value => value,
      execute: async () => { writes += 1; return { path: `variant-${writes}.py` }; } },
  ];
  const grant = makeGrant(tools.map(tool => tool.name));
  await assert.rejects(() => runAgentLoop({ runId: grant.runId, systemPrompt: "Compute the total.", input: "Compute the total.",
    grant, tools: new ToolRegistry(tools), maxSteps: 64, progressPolicy: runtimeStepToolProgressPolicy(["delivery_receipt"]),
    emit: event => { events.push(event); },
    model: { limits: TEST_MODEL_LIMITS, complete: async request => {
      if (request.tools.length === 0) return { content: "The computation did not complete.", finishReason: "stop", toolCalls: [] };
      turns += 1;
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `action-${turns}`,
        name: turns === 1 ? "computer_run_command" : "computer_write_file",
        arguments: turns === 1 ? { command: "python3", args: ["compute.py"] }
          : { path: `variant-${turns}.py`, mode: "create", content: `rewritten-${turns}` },
      }] };
    } },
  }), error => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, "STEP_NOT_COMPLETED");
    assert.equal(error.details?.reason, "pending_computation_execution");
    return true;
  });
  assert.equal(turns, 4);
  assert.equal(writes, 3);
  const stopped = events.filter(event => event.type === "loop.no_progress");
  assert.deepEqual(stopped.map(event => event.data.stalled), [false, true]);
  assert.equal(stopped.at(-1)?.data.failedToolCallId, "action-1");
});

test("plural delivery claim requires every bound instance to have matching acceptance", () => {
  const targets = [1, 2, 3].map((n) => ({ targetId: `pdf.${n}`, deliveryTargetId: "pdf" }));
  const bindings = targets.map((target, index) => ({ ...target, path: `part${index + 1}.pdf`, versionId: `v${index}`,
    bytes: 10, sha256: String(index + 1).repeat(64), observedByToolCallId: "split" }));
  const evidence = bindings.map((binding, index) => ({ toolCallId: `verify-${index}`, toolName: "verify_artifact_acceptance", isError: false,
    result: JSON.stringify({ schema: "agentloop.artifactAcceptance/v1", artifact: { path: binding.path, versionId: binding.versionId, sha256: binding.sha256 }, verdict: "accepted" }) }));
  assert.deepEqual(deliveryClaimsForCurrentTargetBindings(bindings, evidence.slice(0, 2), targets), []);
  const claims = deliveryClaimsForCurrentTargetBindings(bindings, evidence, targets);
  assert.equal(claims.length, 1);
  assert.equal(claims[0]?.targetId, "pdf");
  assert.deepEqual(claims[0]?.artifacts?.map((item) => item.path), bindings.map((item) => item.path));
  assert.deepEqual(deliveryClaimsForCurrentTargetBindings(bindings.slice(0, 2), evidence, targets), []);
  assert.deepEqual(deliveryClaimsForCurrentTargetBindings(bindings, evidence.map((item, index) => index === 1
    ? { ...item, result: JSON.stringify({ schema: "agentloop.artifactAcceptance/v1", artifact: { path: bindings[1]!.path, sha256: "f".repeat(64) }, verdict: "accepted" }) } : item), targets), []);
});

test("parallel tools settle into model source order while completion events stay truthful", async () => {
  const model = new ParallelScenarioModel();
  const events: RuntimeEvent[] = [];
  const registry = new ToolRegistry([
    numberTool("slow_double", 20, (value) => value * 2),
    numberTool("fast_square", 1, (value) => value * value),
  ]);
  const grant = makeGrant(["slow_double", "fast_square"]);

  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Test agent",
    input: "calculate",
    model,
    tools: registry,
    grant,
    maxSteps: 4,
    emit: (event) => { events.push(event); },
  });

  assert.equal(result.output, "done");
  const toolMessages = result.messages.filter((message) => message.role === "tool");
  assert.deepEqual(toolMessages.map((message) => message.name), ["slow_double", "fast_square"]);
  assert.deepEqual(toolMessages.map((message) => message.content), ["6", "16"]);
  const completionNames = events
    .filter((event) => event.type === "tool.completed")
    .map((event) => event.data.toolName);
  assert.deepEqual(completionNames, ["fast_square", "slow_double"]);
});

test("GraphDecisionRuntime exposes only v2 decisions while Runtime derivations remain optional", async () => {
  let capturedSchema: Record<string, unknown> | undefined;
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    async complete(request: ModelInvocation): Promise<ModelResponse> {
      capturedSchema = request.tools[0]?.inputSchema as Record<string, unknown>;
      return {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{
          id: "strict-schema-plan",
          name: "submit_outcome_plan",
          arguments: {
            schema: "agentloop.planDraft/v2",
            leaves: [{ key: "answer", objective: "Answer the question.", targetIds: [], execution: { kind: "conversation" } }],
          },
        }],
      };
    },
  };
  const taskUnderstanding = understandTask({ objective: "回答这个问题。", toolNames: [] });
  await new GraphDecisionRuntime(testPlanner, model).plan({
    runId: "run-strict-schema-plan",
    canonicalState: createCanonicalRunState({
      runId: "run-strict-schema-plan",
      userInput: "回答这个问题。",
      understanding: taskUnderstanding,
      now: 1,
    }),
    availableSkills: [],
    availableToolNames: [],
    availableTools: [],
  });

  const leafSchema = ((capturedSchema?.properties as Record<string, unknown>).leaves as Record<string, unknown>)
    .items as Record<string, unknown>;
  assert.equal(leafSchema.additionalProperties, false);
  assert.deepEqual(new Set(leafSchema.required as string[]), new Set(["key", "objective", "targetIds", "execution"]));
  const leafProperties = leafSchema.properties as Record<string, unknown>;
  assert.equal(leafProperties.requiredCapabilities, undefined);
  assert.equal(leafProperties.skillIds, undefined);
  assert.equal((leafProperties.targetIds as any).maxItems, 8);
});

test("execution turns use the model-declared output budget", async () => {
  let observedMaxOutputTokens: number | undefined;
  const highOutputModel: ModelAdapter = {
    limits: { contextWindowTokens: 128_000, maxOutputTokens: 32_768 },
    complete: async (request) => {
      observedMaxOutputTokens = request.maxOutputTokens;
      return { content: "done", finishReason: "stop", toolCalls: [] };
    },
  };
  const grant = makeGrant([]);

  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Test agent",
    input: "finish",
    model: highOutputModel,
    tools: new ToolRegistry([]),
    grant,
    maxSteps: 1,
  });

  assert.equal(result.output, "done");
  assert.equal(observedMaxOutputTokens, 32_768);
});

test("single leaf execution carries loop step handoff across model steps", async () => {
  const contexts: string[] = [];
  let calls = 0;
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async (request) => {
      calls += 1;
      contexts.push(request.runtimeContext?.content ?? "");
      if (calls === 1) {
        assert.match(request.runtimeContext?.content ?? "", /agentloop\.loopStepFrame\/v2/);
        assert.match(request.runtimeContext?.content ?? "", /"mode":"current_to_next"/);
        assert.match(request.runtimeContext?.content ?? "", /"toolCallCount":0/);
        assert.ok(request.tools.some(tool => tool.name === "lookup_route"));
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{
            id: "lookup-route",
            name: "lookup_route",
            arguments: { from: "A", to: "B" },
          }],
        };
      }
      assert.match(request.runtimeContext?.content ?? "", /agentloop\.loopStepFrame\/v2/);
      assert.match(request.runtimeContext?.content ?? "", /"mode":"current_to_next"/);
      assert.match(request.runtimeContext?.content ?? "", /"toolCallCount":1/);
      assert.match(request.runtimeContext?.content ?? "", /"recentToolNames":\["lookup_route"\]/);
      assert.ok(request.tools.some(tool => tool.name === "lookup_route"));
      assert.match(JSON.stringify([request.runtimeContext, request.messages]), /route-receipt/);
      return { content: "route summary delivered", finishReason: "stop", toolCalls: [] };
    },
  };
  const tool: RuntimeTool<unknown> = {
    name: "lookup_route",
    description: "Lookup route facts",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async () => ({
      schema: "agentloop.testRouteResult/v1",
      evidenceReceipt: {
        schema: "agentloop.toolEvidenceReceipt/v1",
        sourceType: "test",
        receiptId: "route-receipt",
        sourceRefs: [{ toolName: "lookup_route" }],
        facts: [{ kind: "source_summary", textPreview: "route facts" }],
        caveats: [],
        evidenceKinds: { satisfied: ["source_summary"], caveated: [], failed: [] },
      },
    }),
  };

  const result = await runAgentLoop({
    runId: "run-loop-step-frame",
    systemPrompt: "Complete the current Plan step.",
    input: "look up route and answer",
    model,
    tools: new ToolRegistry([tool]),
    grant: makeGrant(["lookup_route"]),
    maxSteps: 3,
  });

  assert.equal(result.output, "route summary delivered");
  assert.equal(calls, 2);
  assert.equal(contexts.length, 2);
});

test("model-authored task intent remains authoritative over lexical task classification", () => {
  const taskIntent = {
    schema: "agentloop.conversationTaskIntent/v1" as const,
    operation: "composite" as const,
    requiresExecution: true,
    deliverables: [
      { targetId: "source-code", purpose: "Modify the requested source code.", expectedArtifactCount: 1, action: "modify" as const, kind: "code" as const, format: "py", surface: "workspace_artifact" as const },
      { targetId: "rendered-audio", purpose: "Create the requested audio.", expectedArtifactCount: 1, action: "create" as const, kind: "audio" as const, format: "wav", surface: "workspace_artifact" as const },
    ],
  };
  const classified = classifyTaskIntent({
    objective: "节奏更欢快一些，音色更丰富一些",
    resolvedTaskIntent: taskIntent,
  });
  assert.equal(classified.artifactKind, "audio");
  assert.equal(classified.artifactAction, "create");
  assert.equal(classified.deliverySurface, "workspace_artifact");
  assert.equal(classified.wantsArtifact, true);
  const understood = understandTask({
    objective: "节奏更欢快一些，音色更丰富一些",
    resolvedTaskIntent: taskIntent,
  });
  assert.equal(understood.operation, "composite");
  assert.equal(understood.deliverable.kind, "audio");
  assert.equal(understood.format, "wav");
  assert.deepEqual(understood.deliverables?.map((item) => item.kind), ["code", "audio"]);
});

test("a resolved conversational document remains conversational despite report wording", () => {
  const understood = understandTask({
    objective: "查询表结构并输出分析报告与结论。",
    resolvedTaskIntent: {
      schema: "agentloop.conversationTaskIntent/v1",
      operation: "analysis",
      requiresExecution: true,
      deliverables: [{
        targetId: "table-analysis",
        purpose: "在会话中呈现表结构和数据分布分析",
        expectedArtifactCount: 1,
        action: "create",
        kind: "document",
        surface: "conversation",
      }],
    },
  });

  assert.equal(understood.intent.deliverySurface, "conversation");
  assert.equal(understood.intent.artifactAction, "none");
  assert.equal(understood.intent.artifactKind, "none");
  assert.equal(understood.intent.wantsArtifact, false);
  assert.equal(understood.intent.wantsConversationAnswer, true);
  assert.deepEqual(understood.artifactTargets, []);
});

test("evidence demand does not imply web research when the source channel is domain-bound", () => {
  const employeeTask = understandTask({ objective: "查询某公司的员工人数并说明统计口径" });
  assert.notEqual(employeeTask.evidence.need, "none");
  assert.ok(employeeTask.operationProfiles.includes("source_acquisition"));
  assert.ok(!employeeTask.operationProfiles.includes("web_research"));

  const steelObjective = "查询 2025 年 11 月份唐山市热轧盘螺产品的工程采购价格趋势";
  const steelTask = understandTask({ objective: steelObjective });
  assert.notEqual(steelTask.evidence.need, "none");
  assert.ok(steelTask.operationProfiles.includes("source_acquisition"));
  assert.ok(!steelTask.operationProfiles.includes("web_research"));
  assert.equal(inferOperationProfile({
    objective: steelObjective,
    successCriteria: [],
    toolNames: ["computer_run_command"],
    skillNames: ["steel-market-analysis", "mysql-steel-data"],
  }).id, "source_acquisition");

  const explicitWebTask = understandTask({ objective: "从网上查询某公司的员工人数并列出网页来源" });
  assert.ok(!explicitWebTask.operationProfiles.includes("web_research"), "only a selected source establishes a method");
  assert.equal(inferOperationProfile({
    objective: "从网上查询某公司的员工人数并列出网页来源",
    successCriteria: [],
    toolNames: [],
  }).id, "source_acquisition");
  assert.equal(inferOperationProfile({
    objective: "查询某公司的员工人数并说明统计口径",
    successCriteria: [],
    toolNames: ["websearch"],
  }).id, "web_research");
});

test("standard context enrichment activates tabular guidance from committed visible-file facts before the next model request", async () => {
  let calls = 0;
  const events: RuntimeEvent[] = [];
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async (request) => {
      calls += 1;
      if (calls === 1) {
        assert.doesNotMatch(request.runtimeContext?.content ?? "", /Observe schema before aggregation/);
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "discover", name: "discover_source", arguments: {} }],
        };
      }
      assert.match(request.runtimeContext?.content ?? "", /runtime_prompt_augmentation source="server"/);
      assert.match(request.runtimeContext?.content ?? "", /Observe schema before aggregation/);
      return { content: "analysis completed", finishReason: "stop", toolCalls: [] };
    },
  };
  const task = understandTask({ objective: "分析当前目录中的数据", toolNames: ["discover_source"] });
  const catalog: PracticeProfileCatalog = {
    schema: "agentloop.practiceProfileCatalog/v1",
    enabled: true,
    mode: "active",
    profiles: [{
      schema: "agentloop.practiceProfile/v1",
      id: "tabular-analysis",
      version: "1",
      appliesTo: { operationProfiles: ["data_analysis"], inputFamilies: ["tabular"] },
      guidance: { instructions: ["Observe schema before aggregation."] },
    }],
  };
  const result = await runAgentLoop({
    runId: "run-prompt-refresh",
    systemPrompt: "Complete the step.",
    input: "analyze sources",
    model,
    tools: new ToolRegistry([{
      name: "discover_source",
      description: "Discover source metadata",
      inputSchema: { type: "object" },
      executionMode: "parallel",
      replaySafe: true,
      parse: (value) => value,
      execute: async () => ({
        schema: "agentloop.visibleFindFiles/v1",
        matches: ["performance/august.xlsx"],
      }),
    }]),
    grant: makeGrant(["discover_source"]),
    maxSteps: 3,
    emit: (event) => { events.push(event); },
    enrichRuntimeContext: async ({ latestToolEvidence }) => {
      assert.equal(latestToolEvidence[0]?.toolName, "discover_source");
      const observedSourceKinds = observedSourceKindsFromToolEvidence(latestToolEvidence);
      assert.deepEqual(observedSourceKinds, ["xlsx"]);
      const refinedTask = { ...task, evidence: { ...task.evidence, sourceKinds: observedSourceKinds } };
      const resolution = resolvePracticeProfileResolution(catalog, refinedTask, { selectionPoint: "source_discovery" });
      assert.equal(resolution.profiles[0]?.id, "tabular-analysis");
      assert.equal(resolution.guidanceInjected, true);
      return {
        augmentations: resolution.profiles.map((profile) => ({
          schema: "agentloop.promptAugmentation/v1" as const,
          id: `practice_profile:${profile.id}:${profile.version}:${profile.contentHash}`,
          source: "practice_profile",
          content: formatPracticePromptAugmentation([profile]),
          provenance: { selectionPoint: "source_discovery", sourceKinds: observedSourceKinds },
        })),
      };
    },
  });
  assert.equal(result.output, "analysis completed");
  assert.equal(calls, 2);
  const activation = events.find((event) => event.type === "prompt_augmentation.activated");
  assert.equal(Array.isArray(activation?.data.augmentationIds), true);
  assert.match(String((activation?.data.augmentationIds as readonly string[] | undefined)?.[0]), /^practice_profile:tabular-analysis:1:[a-f0-9]{64}$/);
  const secondRequest = events.filter((event) => event.type === "model.request.started")[1];
  assert.deepEqual(secondRequest?.data.runtimePromptAugmentationIds, activation?.data.augmentationIds);
});

test("initial Runtime prompt augmentations reach the first model request", async () => {
  const events: RuntimeEvent[] = [];
  let observedContext = "";
  const result = await runAgentLoop({
    runId: "run-initial-memory-guidance",
    systemPrompt: "Complete the step.",
    input: "你好",
    model: {
      limits: TEST_MODEL_LIMITS,
      complete: async (request) => {
        observedContext = request.runtimeContext?.content ?? "";
        return { content: "好的俊爷", finishReason: "stop", toolCalls: [] };
      },
    },
    tools: new ToolRegistry([]),
    grant: makeGrant([]),
    maxSteps: 1,
    initialRuntimePromptAugmentations: [{
      schema: "agentloop.promptAugmentation/v1",
      id: "memory:response:13:revision-1",
      source: "local_memory",
      content: "<user_interaction_memory>\n称呼偏好：俊爷\n</user_interaction_memory>",
      provenance: { target: "response", memoryEpoch: 13 },
    }],
    emit: (event) => { events.push(event); },
  });
  assert.equal(result.output, "好的俊爷");
  assert.match(observedContext, /称呼偏好：俊爷/);
  const activation = events.find((event) => event.type === "prompt_augmentation.activated");
  assert.deepEqual(activation?.data.augmentationIds, ["memory:response:13:revision-1"]);
});

test("custom step execution strategy keeps deprioritized Run-authorized tools callable", async () => {
  const events: RuntimeEvent[] = [];
  const observedTools: string[][] = [];
  const observedToolDefinitions: unknown[][] = [];
  const observedContexts: string[] = [];
  const strategy: StepExecutionStrategy = {
    id: "test.customStepExecutionStrategy/v1",
    prepareModelStep: (input) => ({
      schema: "agentloop.stepExecutionDecision/v2",
      strategyId: "test.customStepExecutionStrategy/v1",
      loopStepFrame: {
        schema: "agentloop.loopStepFrame/v2",
        mode: "current_to_next",
        modelStep: input.modelStep,
        limits: {
          primaryMaxSteps: input.maxSteps,
          hardLimit: input.hardLimit,
          remainingIncludingCurrent: input.hardLimit - input.modelStep + 1,
        },
        priorEvidence: {
          toolCallCount: input.priorToolEvidence.length,
          successfulToolCallCount: input.priorToolEvidence.filter((item) => !item.isError).length,
          failedToolCallCount: input.priorToolEvidence.filter((item) => item.isError).length,
          recentToolNames: [],
        },
        currentStage: {
          objective: "Use the focused custom strategy.",
          toolUsePolicy: "Prefer the focused test tool, but use any Run-authorized tool when needed.",
          availableToolCount: 2,
        },
        handoffContract: {
          reusableOutputPolicy: "Preserve the custom strategy receipt.",
          forbiddenMoves: [],
        },
        toolCatalog: {
          policyId: "test.customToolExposurePolicy/v1",
          mode: "full",
          availableToolCount: 2,
          preferredToolCount: 1,
          deprioritizedToolGroups: [{
            group: "deprioritized-test-tools",
            toolNames: ["hidden_tool"],
            reason: "custom strategy ranks this tool after the preferred tool",
            preferWhen: "the preferred tool cannot supply the needed evidence",
          }],
        },
        projectionIntent: {
          schema: "agentloop.promptProjectionPolicy/v1",
          policyId: "test.customPromptProjectionPolicy/v1",
          mode: "custom",
          instruction: "Project only custom test receipts.",
          largeToolResultProjectionCharacters: 64,
          largeToolResultPreviewCharacters: 16,
        },
      },
      toolCatalog: {
        schema: "agentloop.toolCatalogDecision/v2",
        policyId: "test.customToolExposurePolicy/v1",
        mode: "full",
        availableToolNames: ["allowed_tool", "hidden_tool"], availableTools: [allowedTool, deprioritizedTool],
        preferredToolNames: ["allowed_tool"],
        deprioritizedToolGroups: [{
          group: "deprioritized-test-tools",
          toolNames: ["hidden_tool"],
          reason: "custom strategy ranks this tool after the preferred tool",
          preferWhen: "the preferred tool cannot supply the needed evidence",
        }],
      },
      promptProjection: {
        schema: "agentloop.promptProjectionPolicy/v1",
        policyId: "test.customPromptProjectionPolicy/v1",
        mode: "custom",
        instruction: "Project only custom test receipts.",
        largeToolResultProjectionCharacters: 64,
        largeToolResultPreviewCharacters: 16,
      },
      trace: {
        schema: "agentloop.stepExecutionPolicyTrace/v1",
        strategyId: "test.customStepExecutionStrategy/v1",
        loopStepPolicyId: "test.customLoopStepPolicy/v1",
        toolExposurePolicyId: "test.customToolExposurePolicy/v1",
        promptProjectionPolicyId: "test.customPromptProjectionPolicy/v1",
      },
    }),
  };
  let calls = 0;
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async (request) => {
      calls += 1;
      observedTools.push(request.tools.map((tool) => tool.name));
      observedToolDefinitions.push(JSON.parse(JSON.stringify(request.tools)) as unknown[]);
      observedContexts.push(request.runtimeContext?.content ?? "");
      if (calls === 1) {
        assert.deepEqual(request.tools.map((tool) => tool.name), ["allowed_tool", "hidden_tool"]);
        assert.match(request.runtimeContext?.content ?? "", /test\.customStepExecutionStrategy\/v1|custom strategy receipt/);
        assert.match(request.runtimeContext?.content ?? "", /custom strategy ranks this tool after the preferred tool/);
        assert.match(request.runtimeContext?.content ?? "", /prompt_projection_policy/);
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "deprioritized-call", name: "hidden_tool", arguments: {} }],
        };
      }
      return { content: "custom strategy completed", finishReason: "stop", toolCalls: [] };
    },
  };
  const allowedTool: RuntimeTool<unknown> = {
    name: "allowed_tool",
    description: "Allowed by the custom strategy",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async () => "allowed result",
  };
  const deprioritizedTool: RuntimeTool<unknown> = {
    name: "hidden_tool",
    description: "Deprioritized by the custom strategy",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async () => "hidden result",
  };

  const result = await runAgentLoop({
    runId: "run-custom-step-execution-strategy",
    systemPrompt: "Complete the current Plan step.",
    input: "use custom strategy",
    model,
    tools: new ToolRegistry([allowedTool, deprioritizedTool]),
    grant: makeGrant(["allowed_tool", "hidden_tool"]),
    maxSteps: 3,
    stepExecutionStrategy: strategy,
    emit: (event) => { events.push(event); },
  });

  assert.equal(result.output, "custom strategy completed");
  assert.deepEqual(observedTools[0], ["allowed_tool", "hidden_tool"]);
  assert.match(observedContexts[0], /Project only custom test receipts/);
  const policyEvent = events.find((event) => event.type === "step_execution.policy_applied");
  assert.equal(policyEvent?.data.strategyId, "test.customStepExecutionStrategy/v1");
  assert.equal(policyEvent?.data.availableToolCount, 2);
  assert.equal(policyEvent?.data.preferredToolCount, 1);
  assert.equal(policyEvent?.data.deprioritizedToolGroupCount, 1);
  assert.deepEqual(policyEvent?.data.modelToolSurfaceShadow, {
    applied: false,
    basis: "preferredToolNames_only; measures a hypothetical subset and does not establish that omitted tools are unnecessary",
    modelVisibleToolCount: 2,
    modelVisibleDefinitionCharacters: JSON.stringify(observedToolDefinitions[0]).length,
    preferredSubsetToolCount: 1,
    preferredSubsetDefinitionCharacters: JSON.stringify(observedToolDefinitions[0].filter((tool) =>
      (tool as { name: string }).name === "allowed_tool")).length,
    deprioritizedAvailableToolCount: 1,
    deprioritizedAvailableDefinitionCharacters: JSON.stringify(observedToolDefinitions[0].filter((tool) =>
      (tool as { name: string }).name === "hidden_tool")).length,
  });
});

test("batch source reads are observed as one tool action with many source receipts", async () => {
  const events: RuntimeEvent[] = [];
  let calls = 0;
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async () => {
      calls += 1;
      if (calls === 1) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{
            id: "read-35",
            name: "visible_read_files",
            arguments: {
              rootId: "visible_dir_1",
              files: Array.from({ length: 35 }, (_, index) => ({ path: `kb-${index + 1}.md` })),
            },
          }],
        };
      }
      return { content: "source summary ready", finishReason: "stop", toolCalls: [] };
    },
  };
  const registry = new ToolRegistry([{ capabilities: builtinToolCapabilities("visible_directory_read"), 
    name: "visible_read_files",
    description: "read many files",
    inputSchema: {
      type: "object",
      required: ["files"],
      properties: { files: { type: "array" } },
    },
    executionMode: "parallel",
    replaySafe: true,
    parse: (input) => input,
    execute: async (_context, input) => {
      const files = (input as { files: Array<{ path: string }> }).files;
      const sourceRefs = files.map((file, index) => ({
        sourceRefId: `visible_dir_1:${file.path}`,
        rootId: "visible_dir_1",
        path: file.path,
        characters: 100 + index,
      }));
      return {
        schema: "agentloop.visibleReadFiles/v1",
        requested: files.length,
        returned: files.length,
        evidenceReceipt: {
          schema: "agentloop.toolEvidenceReceipt/v1",
          sourceType: "visible_files",
          receiptId: "receipt-35",
          sourceRefs,
          facts: files.map((file) => ({ kind: "source_summary", path: file.path })),
          caveats: [],
          evidenceKinds: { satisfied: ["source_read", "source_refs"], caveated: [], failed: [] },
        },
      };
    },
  }]);

  await runAgentLoop({
    runId: "run-batch-source-observed",
    systemPrompt: "Test agent",
    input: "read sources",
    model,
    tools: registry,
    grant: makeGrant(["visible_read_files"]),
    maxSteps: 4,
    shouldConvergeAfterToolStep: () => ({ converge: true, reason: "lookup_evidence_ready" }),
    emit: (event) => { events.push(event); },
  });

  const completed = events.find((event) => event.type === "tool.completed");
  assert.equal(completed?.data.toolName, "visible_read_files");
  assert.equal(completed?.data.sourceBatchReadCount, 35);
  assert.equal(completed?.data.sourceReadCount, 35);
  assert.equal(completed?.data.sourceRefCount, 35);
  const queued = events.find((event) => event.type === "loop.convergence_queued");
  assert.equal((queued?.data.sourceAcquisition as { batchCount?: number })?.batchCount, 1);
  assert.equal((queued?.data.sourceAcquisition as { sourceReadCount?: number })?.sourceReadCount, 35);
  assert.equal((queued?.data.sourceAcquisition as { uniqueSourceReadCount?: number })?.uniqueSourceReadCount, 35);
});

test("tool calls from a length-truncated model response are never dispatched", async () => {
  let executions = 0;
  const tool: RuntimeTool<unknown> = {
    name: "unsafe_write",
    description: "A replay-unsafe effect",
    inputSchema: { type: "object" },
    executionMode: "exclusive",
    replaySafe: false,
    parse: (value) => value,
    execute: async () => {
      executions += 1;
      return "written";
    },
  };
  const model = new TruncatedScenarioModel();
  const grant = makeGrant(["unsafe_write"]);
  const events: RuntimeEvent[] = [];
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Test agent",
    input: "write",
    model,
    tools: new ToolRegistry([tool]),
    grant,
    maxSteps: 3,
    emit: (event) => { events.push(event); },
  });
  assert.equal(result.output, "recovered");
  assert.equal(executions, 0);
  assert.equal(result.messages.some((message) => message.role === "tool"), false);
  assert.equal(events.some((event) =>
    event.type === "tool.rejected"
    && event.data.toolCallId === "call-unsafe"
    && event.data.failurePhase === "runtime",
  ), true);
});

test("the runtime, not model prose, enforces the step budget", async () => {
  const tool: RuntimeTool<unknown> = {
    name: "read_only",
    description: "Read-only test tool",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async () => ({ ok: true }),
  };
  const grant = makeGrant(["read_only"]);
  const events: RuntimeEvent[] = [];
  await assert.rejects(
    () => runAgentLoop({
      runId: grant.runId,
      systemPrompt: "Never stop",
      input: "loop",
      model: new EndlessToolModel(),
      tools: new ToolRegistry([tool]),
      grant,
      maxSteps: 2,
      emit: (event) => { events.push(event); },
    }),
    (error: unknown) => error !== null
      && typeof error === "object"
      && "code" in error
      && (error as { code: unknown }).code === "RUN_LIMIT_EXCEEDED",
  );
  assert.equal(events.filter((event) => event.type === "tool.completed").length, 2);
  assert.equal(events.filter((event) => event.type === "loop.convergence_requested").length, 1);
  assert.equal(events.filter((event) => event.type === "tool.rejected").length, 0);
});

test("the final budgeted turn retains tools and submits existing evidence for assessment", async () => {
  let executions = 0;
  const tool: RuntimeTool<unknown> = {
    name: "collect_evidence",
    description: "Collect canonical evidence",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async () => {
      executions += 1;
      return { artifact: "ready", qa: "passed" };
    },
  };
  const model = new ConvergenceScenarioModel();
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["collect_evidence"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Complete the admitted step.",
    input: "produce and verify the artifact",
    model,
    tools: new ToolRegistry([tool]),
    grant,
    maxSteps: 2,
    emit: (event) => { events.push(event); },
    evaluateCandidate: async (candidate) => ({
      approved: candidate.output.includes("artifact ready")
        && candidate.toolEvidence.some((item) => item.toolName === "collect_evidence" && !item.isError),
      feedback: "",
    }),
  });

  assert.equal(result.output, "artifact ready; QA passed; evidence: collect_evidence");
  assert.equal(executions, 1);
  assert.equal(model.calls, 2);
  assert.equal(events.filter((event) => event.type === "loop.convergence_requested").length, 1);
  assert.equal(events.filter((event) => event.type === "candidate.approved").length, 1);
  assert.equal(events.some((event) => event.type === "loop.limit_exceeded"), false);
});

test("receipt readiness leaves complementary acquisition to the Agent before candidate submission", async () => {
  let modelCalls = 0;
  const source = receiptTool("collect_source", ["source_summary"]);
  const grant = makeGrant(["collect_source"]);
  const events: RuntimeEvent[] = [];
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Complete only the current Plan step.",
    input: "collect the source summary",
    model: {
      limits: TEST_MODEL_LIMITS,
      complete: async (request) => {
        modelCalls += 1;
        if (modelCalls === 1) {
          assert.equal(request.tools.some((tool) => tool.name === "collect_source"), true);
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "source", name: "collect_source", arguments: {} }] };
        }
        assert.ok(request.tools.length > 0);
        assert.doesNotMatch(request.runtimeContext?.content ?? "", /<runtime_convergence/);
        assert.match(request.runtimeContext?.content ?? "", /candidateReadiness/);
        if (modelCalls === 2) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "source-detail", name: "collect_source", arguments: {} }] };
        return { content: "current source step complete", finishReason: "stop", toolCalls: [] };
      },
    },
    tools: new ToolRegistry([source]),
    grant,
    maxSteps: 4,
    progressPolicy: runtimeStepToolProgressPolicy(["source_summary"], { scope: "artifact" }),
    emit: (event) => { events.push(event); },
    evaluateCandidate: async (candidate) => ({ approved: candidate.output.includes("complete"), feedback: "" }),
  });

  assert.equal(result.output, "current source step complete");
  assert.equal(modelCalls, 3);
  assert.equal(events.some((event) =>
    event.type === "loop.convergence_requested"
    && event.data.reason === "current_step_evidence_complete"
  ), false);
});

test("completion preparation retains the Run catalog and assesses after the exact observation", async () => {
  let modelCalls = 0;
  let readExecutions = 0;
  let effectExecutions = 0;
  let assessments = 0;
  const source = receiptTool("collect_source", ["source_summary"]);
  const exactMarker = "exact-distribution-value-4117";
  const readResult: RuntimeTool<unknown> = {
    name: "read_result",
    description: "Read exact committed evidence",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    availableDuringCompletionPreparation: true,
    publishesRuntimeResult: false,
    parse: (value) => value,
    execute: async () => {
      readExecutions += 1;
      return { schema: "agentloop.resultRead/v1", content: exactMarker, nextCharacterOffset: null };
    },
  };
  const effectful: RuntimeTool<unknown> = {
    name: "future_step_work",
    description: "Perform effectful future work",
    inputSchema: { type: "object" },
    executionMode: "exclusive",
    replaySafe: false,
    parse: (value) => value,
    execute: async () => { effectExecutions += 1; return { changed: true }; },
  };
  const grant = makeGrant(["collect_source", "read_result", "future_step_work"]);
  const events: RuntimeEvent[] = [];
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Complete only the current Plan step.",
    input: "analyze the complete distribution",
    model: {
      limits: TEST_MODEL_LIMITS,
      complete: async (request) => {
        modelCalls += 1;
        if (modelCalls === 1) {
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "source", name: "collect_source", arguments: {} }] };
        }
        assert.deepEqual(request.tools.map((tool) => tool.name), ["collect_source", "read_result", "future_step_work"]);
        if (modelCalls === 2) {
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "read", name: "read_result", arguments: {} }] };
        }
        assert.equal(request.messages.some((message) => message.role === "tool" && message.content.includes(exactMarker)), true);
        return { content: `Analyzed all ${exactMarker} records.`, finishReason: "stop", toolCalls: [] };
      },
    },
    tools: new ToolRegistry([source, readResult, effectful]),
    grant,
    maxSteps: 2,
    progressPolicy: runtimeStepToolProgressPolicy(["source_summary"], { scope: "artifact" }),
    emit: (event) => { events.push(event); },
    evaluateCandidate: async () => {
      assessments += 1;
      return { approved: true, feedback: "" };
    },
  });

  assert.match(result.output, /4117/);
  assert.equal(modelCalls, 3);
  assert.equal(readExecutions, 1);
  assert.equal(effectExecutions, 0);
  assert.equal(assessments, 1);
  assert.equal(events.some((event) =>
    event.type === "loop.final_convergence_grace_granted"
    && event.data.reason === "completion_observation_consumed"
  ), true);
});

test("completion preparation executes an exposed Run-authorized call without reopening", async () => {
  let modelCalls = 0;
  let effectExecutions = 0;
  let assessments = 0;
  const catalogs: string[][] = [];
  const source = receiptTool("collect_source", ["source_summary"]);
  const readResult: RuntimeTool<unknown> = {
    name: "read_result",
    description: "Read exact committed evidence",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    availableDuringCompletionPreparation: true,
    publishesRuntimeResult: false,
    parse: (value) => value,
    execute: async () => ({ schema: "agentloop.resultRead/v1", content: "exact" }),
  };
  const effectful: RuntimeTool<unknown> = {
    name: "future_step_work",
    description: "Perform effectful future work",
    inputSchema: { type: "object" },
    executionMode: "exclusive",
    replaySafe: false,
    parse: (value) => value,
    execute: async () => { effectExecutions += 1; return { changed: true }; },
  };
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["collect_source", "read_result", "future_step_work"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Complete only the current Plan step.",
    input: "summarize the source",
    model: {
      limits: TEST_MODEL_LIMITS,
      complete: async (request) => {
        modelCalls += 1;
        catalogs.push(request.tools.map((tool) => tool.name).sort());
        if (modelCalls === 1) {
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "source", name: "collect_source", arguments: {} }] };
        }
        if (modelCalls === 2) {
          assert.deepEqual(request.tools.map((tool) => tool.name), ["collect_source", "read_result", "future_step_work"]);
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "authorized", name: "future_step_work", arguments: {} }] };
        }
        assert.equal(request.messages.some((message) => message.role === "tool" && message.toolCallId === "authorized"), true);
        return { content: "source summary complete", finishReason: "stop", toolCalls: [] };
      },
    },
    tools: new ToolRegistry([source, readResult, effectful]),
    grant,
    maxSteps: 3,
    progressPolicy: runtimeStepToolProgressPolicy(["source_summary"], { scope: "artifact" }),
    emit: (event) => { events.push(event); },
    evaluateCandidate: async () => {
      assessments += 1;
      return { approved: true, feedback: "" };
    },
  });

  assert.equal(result.output, "source summary complete");
  assert.deepEqual(catalogs, [
    ["collect_source", "future_step_work", "read_result"],
    ["collect_source", "future_step_work", "read_result"],
    ["collect_source", "future_step_work", "read_result"],
  ]);
  assert.equal(effectExecutions, 1);
  assert.equal(assessments, 1);
  assert.equal(events.some((event) =>
    event.type === "loop.convergence_reopened"
  ), false);
  assert.equal(events.some((event) => event.type === "candidate.rejected"), false);
  assert.equal(events.some((event) =>
    event.type === "tool.rejected" && event.data.toolName === "future_step_work"
  ), false);
});

test("completion-preparation metadata cannot authorize an effectful or result-publishing Tool", () => {
  const invalidObserver: RuntimeTool<unknown> = {
    name: "invalid_observer",
    description: "Misdeclared effectful Tool",
    inputSchema: { type: "object" },
    executionMode: "exclusive",
    replaySafe: false,
    availableDuringCompletionPreparation: true,
    publishesRuntimeResult: true,
    parse: (value) => value,
    execute: async () => ({ changed: true }),
  };

  assert.throws(
    () => new ToolRegistry([invalidObserver]),
    /must be replay safe and set publishesRuntimeResult=false/,
  );
});

test("Assessment rejection retains the full Run-authorized catalog for repair", async () => {
  let modelCalls = 0;
  let assessments = 0;
  const source = receiptTool("collect_source", ["source_summary"]);
  const futureWork: RuntimeTool<unknown> = {
    name: "future_step_work",
    description: "Produce a downstream spreadsheet early",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: false,
    parse: (value) => value,
    execute: async () => ({
      artifactReceipt: {
        schema: "agentloop.artifactReceipt/v1",
        artifact: { path: "downstream.xlsx", kind: "spreadsheet", bytes: 64 },
        evidenceKinds: { satisfied: ["artifact_path", "artifact_non_empty"], caveated: [], failed: [] },
      },
    }),
  };
  const grant = makeGrant(["collect_source", "future_step_work"]);
  const events: RuntimeEvent[] = [];
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Complete only the current Plan step.",
    input: "collect and summarize the current source",
    model: {
      limits: TEST_MODEL_LIMITS,
      complete: async (request) => {
        modelCalls += 1;
        if (modelCalls === 1) {
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "source", name: "collect_source", arguments: {} }] };
        }
        if (modelCalls === 2) {
          assert.ok(request.tools.length > 0);
          return { content: "first candidate", finishReason: "stop", toolCalls: [] };
        }
        if (modelCalls === 3) {
          assert.deepEqual(request.tools.map((tool) => tool.name).sort(), ["collect_source", "future_step_work"]);
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "repair", name: "future_step_work", arguments: {} }] };
        }
        assert.ok(request.tools.length > 0);
        return { content: "repaired candidate", finishReason: "stop", toolCalls: [] };
      },
    },
    tools: new ToolRegistry([source, futureWork]),
    grant,
    maxSteps: 4,
    progressPolicy: runtimeStepToolProgressPolicy(["source_summary"], { scope: "artifact" }),
    emit: (event) => { events.push(event); },
    evaluateCandidate: async () => {
      assessments += 1;
      return assessments === 1
        ? { approved: false, feedback: "one repair action is required" }
        : { approved: true, feedback: "" };
    },
  });

  assert.equal(result.output, "repaired candidate");
  assert.equal(modelCalls, 4);
  assert.equal(assessments, 2);
  assert.equal(events.some((event) => event.type === "loop.provisional_output_observed"), false,
    "a final evidence gap does not invalidate a newly committed supporting Result");
  assert.equal(result.toolEvidence.some((item) => item.toolName === "future_step_work" && !item.isError && item.result.includes("downstream.xlsx")), true);
});

test("the final budgeted turn can execute missing required evidence before convergence", async () => {
  let produceExecutions = 0;
  let acceptExecutions = 0;
  const produceTool: RuntimeTool<unknown> = {
    name: "produce_artifact",
    description: "Produce an artifact",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: false,
    parse: (value) => value,
    execute: async () => {
      produceExecutions += 1;
      return { path: "poster.png", bytes: 12 };
    },
  };
  const acceptTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("artifact_acceptance"), 
    name: "verify_artifact_acceptance",
    description: "Verify artifact acceptance",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async () => {
      acceptExecutions += 1;
      return {
        verdict: "accepted",
        evidenceKinds: { satisfied: ["artifact_acceptance"], caveated: [], failed: [] },
      };
    },
  };
  const model = new FinalEvidenceAtLimitModel();
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["produce_artifact", "verify_artifact_acceptance"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Produce and verify the artifact.",
    input: "make poster",
    model,
    tools: new ToolRegistry([produceTool, acceptTool]),
    grant,
    maxSteps: 2,
    convergenceGraceSteps: 0,
    candidateRepairGraceSteps: 0,
    shouldUseFinalConvergence: (context) =>
      context.toolEvidence.some((item) => item.toolName === "verify_artifact_acceptance" && !item.isError),
    shouldConvergeAfterToolStep: (context) => ({
      converge: context.latestToolEvidence.some((item) => item.toolName === "verify_artifact_acceptance" && !item.isError),
      reason: "artifact_acceptance_observed",
    }),
    emit: (event) => { events.push(event); },
    evaluateCandidate: async (candidate) => ({
      approved: candidate.output.includes("poster.png accepted")
        && candidate.toolEvidence.some((item) => item.toolName === "verify_artifact_acceptance" && !item.isError),
      feedback: "",
    }),
  });

  assert.equal(result.output, "poster.png accepted with artifact_acceptance evidence");
  assert.equal(produceExecutions, 1);
  assert.equal(acceptExecutions, 1);
  assert.equal(model.calls, 3);
  assert.equal(events.filter((event) => event.type === "loop.final_convergence_grace_granted").length, 1);
  assert.equal(events.filter((event) => event.type === "candidate.approved").length, 1);
  assert.equal(events.some((event) => event.type === "loop.limit_exceeded"), false);
});

test("accepted artifact receipts allow a final semantic completion candidate", async () => {
  let writeExecutions = 0;
  let verifyExecutions = 0;
  let readExecutions = 0;
  const writeTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_artifact_write"), 
    name: "computer_write_file",
    description: "Write artifact",
    inputSchema: { type: "object" },
    executionMode: "exclusive",
    replaySafe: false,
    parse: (value) => value,
    execute: async () => {
      writeExecutions += 1;
      return {
        path: "report.html",
        bytes: 18,
        sha256: `write-sha-${writeExecutions}`,
        artifactReceipt: {
          schema: "agentloop.artifactReceipt/v1",
          artifact: { path: "report.html", kind: "html", bytes: 18, sha256: `write-sha-${writeExecutions}` },
          evidenceKinds: {
            satisfied: ["artifact_path", "artifact_non_empty"],
            caveated: [],
            failed: [],
          },
        },
      };
    },
  };
  const verifyTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("artifact_acceptance"), 
    name: "verify_artifact_acceptance",
    description: "Verify artifact acceptance",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async () => {
      verifyExecutions += 1;
      return {
        schema: "agentloop.artifactAcceptance/v1",
        artifact: { path: "report.html", kind: "html", bytes: 18, sha256: `write-sha-${writeExecutions}` },
        verdict: "accepted",
        evidenceKinds: {
          satisfied: ["artifact_acceptance", "artifact_openable", "format_matches_request"],
          caveated: [],
          failed: [],
        },
      };
    },
  };
  const readTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_file_read", "workspace_structured_artifact_read"), 
    name: "computer_read_file",
    description: "Inspect the current artifact",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async () => {
      readExecutions += 1;
      return { path: "report.html", content: "<html><body>draft", bytes: 18 };
    },
  };
  let modelCalls = 0;
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    async complete(request: ModelInvocation): Promise<ModelResponse> {
      modelCalls += 1;
      if (modelCalls === 1) {
        assert.equal(request.tools.some((tool) => tool.name === "computer_write_file"), true);
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "write-report", name: "computer_write_file", arguments: { path: "report.html" } }],
        };
      }
      if (modelCalls === 2) {
        assert.equal(request.tools.some((tool) => tool.name === "computer_write_file"), true);
        return { content: "report.html 已完成并已通过验收。", finishReason: "stop", toolCalls: [] };
      }
      throw new Error(`unexpected model call ${modelCalls}`);
    },
  };
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["computer_write_file", "computer_read_file", "verify_artifact_acceptance"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "生成并验收产物。",
    input: "生成一个报告页面",
    model,
    tools: new ToolRegistry([writeTool, readTool, verifyTool]),
    grant,
    maxSteps: 8,
    convergenceGraceSteps: 4,
    progressPolicy: artifactProgressPolicyForTest(["artifact_path", "artifact_non_empty", "artifact_acceptance"], [{ id: "artifact", kind: "html", format: "html", terminalRequired: true }]),
    shouldConvergeAfterToolStep: () => ({ converge: true, reason: "required_file_artifacts_observed:html" }),
    emit: (event) => { events.push(event); },
    evaluateCandidate: async (candidate) => {
      assert.match(candidate.output, /report\.html 已完成并已通过验收/);
      assert.match(candidate.output, /report\.html/);
      assert.doesNotMatch(candidate.output, /Runtime evidence satisfies the current step evidence contract/);
      assert.doesNotMatch(candidate.output, /Evidence tool calls/);
      assert.equal(candidate.toolEvidence.some((item) => item.toolCallId === "write-report"), true);
      assert.equal(candidate.toolEvidence.some((item) => item.toolName === "verify_artifact_acceptance"), true);
      return { approved: true, feedback: "" };
    },
  });

  assert.match(result.output, /report\.html 已完成并已通过验收/);
  assert.match(result.output, /report\.html/);
  assert.doesNotMatch(result.output, /Runtime evidence satisfies the current step evidence contract/);
  assert.doesNotMatch(result.output, /Evidence tool calls/);
  assert.equal(writeExecutions, 1);
  assert.equal(readExecutions, 0);
  assert.equal(verifyExecutions, 1);
  assert.equal(modelCalls, 2);
  assert.equal(events.filter((event) => event.type === "candidate.evidence_completion_detected").length, 0);
  assert.equal(events.filter((event) => event.type === "loop.convergence_requested").length, 0);
  assert.equal(events.filter((event) => event.type === "candidate.approved").length, 1);
});

test("repeating the same accepted artifact check after candidate rejection stops with a bounded reason", async () => {
  let modelCalls = 0;
  let verifications = 0;
  let assessments = 0;
  const events: RuntimeEvent[] = [];
  const tools = new ToolRegistry([
    { capabilities: builtinToolCapabilities("workspace_artifact_write"), 
      name: "computer_write_file", description: "Write artifact", effect: "write", inputSchema: { type: "object" },
      executionMode: "exclusive", replaySafe: false, parse: value => value,
      execute: async () => ({ path: "report.html", bytes: 24, sha256: "a".repeat(64), artifactReceipt: {
        schema: "agentloop.artifactReceipt/v1", artifact: { path: "report.html", kind: "html", bytes: 24, sha256: "a".repeat(64) },
        evidenceKinds: { satisfied: ["artifact_path", "artifact_non_empty"], caveated: [], failed: [] },
      } }),
    },
    { capabilities: builtinToolCapabilities("artifact_acceptance"), 
      name: "verify_artifact_acceptance", description: "Verify artifact", inputSchema: { type: "object" },
      executionMode: "parallel", replaySafe: true, parse: value => value,
      execute: async () => {
        verifications += 1;
        return {
          schema: "agentloop.artifactAcceptance/v1",
          artifact: { path: "report.html", requestedPath: "report.html", kind: "html", profileId: "html", bytes: 24, sha256: "a".repeat(64) },
          verdict: "accepted", requestedChecks: ["format_matches_request"],
          evidenceKinds: { satisfied: ["artifact_acceptance", "format_matches_request"], caveated: [], failed: [] },
          checks: [{ id: "format_matches_request", status: "passed", evidence: {} }], caveats: [],
        };
      },
    },
  ]);
  const grant = makeGrant(["computer_write_file", "verify_artifact_acceptance"]);
  await assert.rejects(() => runAgentLoop({
    runId: grant.runId, input: "Create and check report.html.", systemPrompt: "Create and check the report.",
    model: { limits: TEST_MODEL_LIMITS, complete: async request => {
      modelCalls += 1;
      if (modelCalls === 1) return { content: "", finishReason: "tool_calls", toolCalls: [
        { id: "write-report", name: "computer_write_file", arguments: { path: "report.html" } },
      ] };
      if ([2, 3, 5].includes(modelCalls)) return { content: "", finishReason: "tool_calls", toolCalls: [
        { id: `verify-report-${modelCalls}`, name: "verify_artifact_acceptance", arguments: {
          artifactPath: "report.html", profileId: "html", checks: ["format_matches_request"],
        } },
      ] };
      if (modelCalls === 4) assert.match(request.runtimeContext?.content ?? "", /already passed for this exact file version and configuration/);
      else assert.match(request.runtimeContext?.content ?? "", /Completion was rejected/);
      return { content: "report.html is complete and passed the requested format check.", finishReason: "stop", toolCalls: [] };
    } },
    tools, grant, maxSteps: 8,
    progressPolicy: artifactProgressPolicyForTest(["artifact_path", "artifact_non_empty", "artifact_acceptance"], [
      { id: "report", kind: "html", format: "html", terminalRequired: true },
    ]),
    emit: event => { events.push(event); },
    evaluateCandidate: async candidate => {
      assessments += 1;
      assert.match(candidate.output, /report\.html is complete/);
      assert.equal(candidate.toolEvidence.filter(item => item.toolName === "verify_artifact_acceptance" && !item.isError
        && item.result.includes('"schema":"agentloop.artifactAcceptance/v1"')).length, 1,
        "The cached repeat is not promoted to a second acceptance receipt");
      return { approved: false, feedback: "The report content does not satisfy the requested semantics." };
    },
  }), error => {
    assert.ok(error instanceof AppError);
    assert.equal(error.details?.reason, "repeated_artifact_acceptance");
    assert.equal(error.details?.repairExhausted, true);
    return true;
  });
  assert.equal(verifications, 1);
  assert.equal(assessments, 1);
  assert.ok(modelCalls <= 6, `bounded repeated-check stop used ${modelCalls} model calls: ${events.map(event => event.type).join(",")}`);
  assert.equal(events.filter(event => event.type === "runtime.artifact_acceptance.reused").length, 2);
  assert.equal(events.filter(event => event.type === "loop.artifact_acceptance_stopped").length, 1);
  assert.equal(events.filter(event => event.type === "candidate.rejected").length, 1);
});

test("automatic artifact acceptance derives a Word profile from the final path instead of forwarding document semantics", async () => {
  let verifyInput: unknown;
  const writeTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_artifact_write"), 
    name: "computer_write_file",
    description: "Write the report",
    inputSchema: { type: "object" },
    executionMode: "exclusive",
    replaySafe: false,
    parse: (value) => value,
    execute: async () => ({
      path: "risk-report.docx",
      bytes: 13649,
      sha256: "docx-sha",
      artifactReceipt: {
        schema: "agentloop.artifactReceipt/v1",
        artifact: { path: "risk-report.docx", artifactKind: "document", bytes: 13649, sha256: "docx-sha" },
        evidenceKinds: { satisfied: ["artifact_path", "artifact_non_empty"], caveated: [], failed: [] },
      },
    }),
  };
  const verifyTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("artifact_acceptance"), 
    name: "verify_artifact_acceptance",
    description: "Verify the report",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async (_context, input) => {
      verifyInput = input;
      return {
        schema: "agentloop.artifactAcceptance/v1",
        artifact: { path: "risk-report.docx", kind: "word", bytes: 13649, sha256: "docx-sha" },
        verdict: "accepted",
        evidenceKinds: {
          satisfied: ["artifact_acceptance", "artifact_openable", "format_matches_request"],
          caveated: [],
          failed: [],
        },
      };
    },
  };
  let modelCalls = 0;
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async (request) => {
      modelCalls += 1;
      if (modelCalls === 1) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "write-report", name: "computer_write_file", arguments: { path: "risk-report.docx" } }],
        };
      }
      assert.ok(request.tools.length > 0);
      return { content: "risk-report.docx 已完成并通过验收。", finishReason: "stop", toolCalls: [] };
    },
  };
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["computer_write_file", "verify_artifact_acceptance"]);

  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Produce and verify a Word report.",
    input: "create a risk report",
    model,
    tools: new ToolRegistry([writeTool, verifyTool]),
    grant,
    maxSteps: 8,
    progressPolicy: artifactProgressPolicyForTest(["artifact_path", "artifact_non_empty", "artifact_acceptance"], [{ id: "artifact", kind: "document", terminalRequired: true }]),
    emit: (event) => { events.push(event); },
    evaluateCandidate: async () => ({ approved: true, feedback: "" }),
  });

  assert.match(result.output, /risk-report\.docx/);
  assert.deepEqual(verifyInput, { artifactPath: "risk-report.docx" });
  assert.equal(events.some((event) => event.type === "tool.rejected"), false);
  const scheduled = events.find((event) => event.type === "runtime.artifact_acceptance.scheduled");
  assert.deepEqual(scheduled?.data, {
    step: 2,
    toolCallId: scheduled?.data.toolCallId,
    artifactPath: "risk-report.docx",
    reason: "deliverable_available_missing_artifact_acceptance",
  });
});

test("post-commit explicit delivery selection registers the receipt before candidate acceptance", async () => {
  const sha256 = "f".repeat(64);
  const observedBindings: readonly { readonly targetId: string; readonly path: string; readonly sha256: string; readonly bindingAuthority: string }[][] = [];
  let verifyExecutions = 0;
  const writeTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_artifact_write"), 
    name: "computer_write_file",
    description: "Write the report",
    inputSchema: { type: "object" },
    executionMode: "exclusive",
    replaySafe: false,
    parse: (value) => value,
    execute: async () => ({
      path: "results/analysis.md",
      mode: "create",
      bytes: 32,
      sha256,
      artifactReceipt: {
        schema: "agentloop.artifactReceipt/v1",
        deliveryTargetId: "analysis-report",
        artifact: { path: "results/analysis.md", bytes: 32, sha256 },
        evidenceKinds: { satisfied: ["artifact_path", "artifact_non_empty"], caveated: [], failed: [] },
      },
    }),
  };
  const verifyTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("artifact_acceptance"), 
    name: "verify_artifact_acceptance",
    description: "Verify the report",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async (_context, input) => {
      verifyExecutions += 1;
      assert.deepEqual(input, { artifactPath: "results/analysis.md" });
      return {
        schema: "agentloop.artifactAcceptance/v1",
        artifact: { path: "results/analysis.md", bytes: 32, sha256 },
        verdict: "accepted",
        evidenceKinds: { satisfied: ["artifact_acceptance", "artifact_openable", "format_matches_request"], caveated: [], failed: [] },
      };
    },
  };
  let modelCalls = 0;
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async () => {
      modelCalls += 1;
      return modelCalls === 1
        ? { content: "", finishReason: "tool_calls", toolCalls: [{ id: "write-report", name: "computer_write_file", arguments: { path: "results/analysis.md", deliveryTargetId: "analysis-report" } }] }
        : { content: "The Markdown report is complete.", finishReason: "stop", toolCalls: [] };
    },
  };
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["computer_write_file", "verify_artifact_acceptance"]);
  const target = { id: "analysis-report", deliveryTargetId: "analysis-report", purpose: "ODS analysis report", kind: "document", format: "markdown", terminalRequired: true };
  const deliveryTarget = { targetId: target.id, deliveryTargetId: target.deliveryTargetId, purpose: target.purpose, kind: target.kind, format: target.format };

  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Produce and verify the Markdown report.",
    input: "create an analysis report",
    model,
    tools: new ToolRegistry([writeTool, verifyTool]),
    grant,
    maxSteps: 8,
    progressPolicy: artifactProgressPolicyForTest(["artifact_path", "artifact_non_empty", "artifact_acceptance"], [target]),
    workProductContext: {
      goalId: "plan:v1:analysis-report",
      goal: "Produce the ODS analysis report.",
      workspaceId: "workspace",
      deliveryTargets: [deliveryTarget],
      storeSnapshot: async (content) => ({
        kind: "content_addressed",
        path: ".agentloop/content-refs/test.json",
        sha256: "0".repeat(64),
        bytes: Buffer.byteLength(content),
        characters: content.length,
        format: "json",
      }),
    },
    onWorkProductDeliveryTargets: (bindings) => {
      observedBindings.push(bindings.map((binding) => ({
        targetId: binding.targetId,
        path: binding.path,
        sha256: binding.sha256,
        bindingAuthority: binding.bindingAuthority,
      })));
    },
    emit: (event) => { events.push(event); },
    evaluateCandidate: async () => ({ approved: true, feedback: "" }),
  });

  assert.match(result.output, /Markdown report/);
  assert.equal(verifyExecutions, 1);
  assert.equal(events.some((event) => event.type === "tool.rejected"), false);
  assert.equal(events.some((event) =>
    event.type === "runtime.evidence_facts_committed"
    && event.data.toolCallId === "write-report"
    && Array.isArray(event.data.evidenceKinds)
    && event.data.evidenceKinds.includes("artifact_path")
    && event.data.evidenceKinds.includes("artifact_non_empty")
  ), true);
  assert.ok(observedBindings.some((bindings) => bindings.length === 1
    && bindings[0]?.targetId === "analysis-report"
    && bindings[0]?.path === "results/analysis.md"
    && bindings[0]?.sha256 === sha256
    && bindings[0]?.bindingAuthority === "model"));
});

test("automatic artifact acceptance skips command stdout when the admitted target is PDF", async () => {
  let verifyInput: unknown;
  const commandTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_command_computation", "skill_local_script_execution", "workspace_artifact_write"), 
    name: "computer_run_command",
    description: "Merge source PDFs",
    inputSchema: { type: "object" },
    executionMode: "exclusive",
    replaySafe: false,
    parse: (value) => value,
    execute: async () => ({
      path: ".agentloop/tool-results/merge/stdout.txt",
      bytes: 24,
      sha256: "stdout-sha",
      artifactKind: "generic_file",
    }),
  };
  const writeTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_artifact_write"), 
    name: "computer_write_file",
    description: "Write merged PDF",
    inputSchema: { type: "object" },
    executionMode: "exclusive",
    replaySafe: false,
    parse: (value) => value,
    execute: async () => ({
      path: "outputs/merged.pdf",
      bytes: 13649,
      sha256: "pdf-sha",
      artifactKind: "pdf",
      artifactReceipt: {
        schema: "agentloop.artifactReceipt/v1",
        artifact: { path: "outputs/merged.pdf", artifactKind: "pdf", bytes: 13649, sha256: "pdf-sha" },
        evidenceKinds: { satisfied: ["artifact_path", "artifact_non_empty"], caveated: [], failed: [] },
      },
    }),
  };
  const verifyTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("artifact_acceptance"), 
    name: "verify_artifact_acceptance",
    description: "Verify merged PDF",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async (_context, input) => {
      verifyInput = input;
      return {
        schema: "agentloop.artifactAcceptance/v1",
        artifact: { path: "outputs/merged.pdf", kind: "pdf", bytes: 13649, sha256: "pdf-sha" },
        verdict: "accepted",
        evidenceKinds: {
          satisfied: ["artifact_acceptance", "artifact_openable", "format_matches_request"],
          caveated: [],
          failed: [],
        },
      };
    },
  };
  let modelCalls = 0;
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async (request) => {
      modelCalls += 1;
      if (modelCalls === 1) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [
            { id: "merge-command", name: "computer_run_command", arguments: { command: "merge" } },
            { id: "write-pdf", name: "computer_write_file", arguments: { path: "outputs/merged.pdf" } },
          ],
        };
      }
      assert.ok(request.tools.length > 0);
      return { content: "outputs/merged.pdf 已完成并通过验收。", finishReason: "stop", toolCalls: [] };
    },
  };
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["computer_run_command", "computer_write_file", "verify_artifact_acceptance"]);

  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Merge PDFs and verify the final PDF.",
    input: "merge PDFs",
    model,
    tools: new ToolRegistry([commandTool, writeTool, verifyTool]),
    grant,
    maxSteps: 8,
    progressPolicy: artifactProgressPolicyForTest(["artifact_path", "artifact_non_empty", "artifact_acceptance", "format_matches_request"], [{ id: "artifact", kind: "document", format: "pdf", terminalRequired: true }]),
    emit: (event) => { events.push(event); },
    evaluateCandidate: async () => ({ approved: true, feedback: "" }),
  });

  assert.match(result.output, /outputs\/merged\.pdf/);
  assert.deepEqual(verifyInput, { artifactPath: "outputs/merged.pdf" });
  const scheduled = events.find((event) => event.type === "runtime.artifact_acceptance.scheduled");
  assert.equal(scheduled?.data.artifactPath, "outputs/merged.pdf");
});

test("automatic artifact acceptance visits every distinct path required by a target family", async () => {
  const verifiedPaths: string[] = [];
  const writeTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_artifact_write"), 
    name: "computer_write_file",
    description: "Write one PDF part",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: false,
    parse: (value) => value,
    execute: async (_context, input) => {
      const path = (input as { path: string }).path;
      return {
        path,
        bytes: 100,
        sha256: `sha-${path}`,
        artifactReceipt: {
          schema: "agentloop.artifactReceipt/v1",
          artifact: { path, kind: "pdf", bytes: 100, sha256: `sha-${path}` },
          evidenceKinds: { satisfied: ["artifact_path", "artifact_non_empty", "format_matches_request"], caveated: [], failed: [] },
        },
      };
    },
  };
  const verifyTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("artifact_acceptance"), 
    name: "verify_artifact_acceptance",
    description: "Verify one PDF part",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async (_context, input) => {
      const path = (input as { artifactPath: string }).artifactPath;
      verifiedPaths.push(path);
      return {
        schema: "agentloop.artifactAcceptance/v1",
        artifact: { path, kind: "pdf", bytes: 100, sha256: `sha-${path}` },
        verdict: "accepted",
        evidenceKinds: {
          satisfied: ["artifact_path", "artifact_non_empty", "artifact_acceptance", "artifact_openable", "format_matches_request"],
          caveated: [],
          failed: [],
        },
      };
    },
  };
  let modelCalls = 0;
  const paths = [1, 2, 3, 4].map((ordinal) => `outputs/part-${ordinal}.pdf`);
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async () => {
      modelCalls += 1;
      if (modelCalls === 1) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: paths.map((path, index) => ({ id: `write-part-${index + 1}`, name: "computer_write_file", arguments: { path } })),
        };
      }
      return { content: "Four independently accepted PDF parts are ready.", finishReason: "stop", toolCalls: [] };
    },
  };
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["computer_write_file", "verify_artifact_acceptance"]);
  const artifactTargets = paths.map((_, index) => ({
    id: `split-pdf-parts.${index + 1}`,
    kind: "document",
    format: "pdf",
    terminalRequired: true,
  }));

  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Split and verify four PDF parts.",
    input: "split into four PDFs",
    model,
    tools: new ToolRegistry([writeTool, verifyTool]),
    grant,
    maxSteps: 12,
    convergenceGraceSteps: 6,
    progressPolicy: artifactProgressPolicyForTest(["artifact_path", "artifact_non_empty", "artifact_acceptance", "artifact_openable", "format_matches_request"], artifactTargets),
    emit: (event) => { events.push(event); },
    evaluateCandidate: async () => ({ approved: true, feedback: "" }),
  });

  assert.match(result.output, /Four independently accepted PDF parts/);
  assert.deepEqual(verifiedPaths.sort(), paths);
  assert.deepEqual(
    events.filter((event) => event.type === "runtime.artifact_acceptance.scheduled").map((event) => event.data.artifactPath).sort(),
    paths,
  );
});

test("delivery candidates publish only the latest receipt matching the admitted artifact target", () => {
  const stdoutReceipt = {
    toolCallId: "verify-stdout",
    toolName: "verify_artifact_acceptance",
    isError: false,
    result: JSON.stringify({
      schema: "agentloop.artifactAcceptance/v1",
      artifact: { path: ".agentloop/tool-results/merge/stdout.txt", kind: "generic_file" },
      verdict: "accepted",
      evidenceKinds: { satisfied: ["artifact_path", "artifact_non_empty"], caveated: [], failed: [] },
    }),
  };
  const pdfReceipt = {
    toolCallId: "verify-pdf",
    toolName: "verify_artifact_acceptance",
    isError: false,
    result: JSON.stringify({
      schema: "agentloop.artifactAcceptance/v1",
      artifact: { path: "outputs/merged.pdf", kind: "pdf" },
      verdict: "caveated",
      evidenceKinds: {
        satisfied: ["artifact_path", "artifact_non_empty", "artifact_acceptance", "format_matches_request"],
        caveated: ["explicit_caveats"],
        failed: [],
      },
    }),
  };

  const candidate = buildRuntimeDeliveryCandidate({
    output: "Merged PDF is ready.",
    expectedArtifactKind: "document",
    expectedArtifactFormat: "pdf",
    toolEvidence: [stdoutReceipt, pdfReceipt],
  });
  assert.equal(candidate.deliveryReceipt?.artifact.path, "outputs/merged.pdf");
  assert.deepEqual(candidate.deliveryReceipt?.sourceToolCallId, "verify-pdf");
  assert.equal(candidate.evidenceKinds.satisfied.includes("delivery_receipt"), true);

  const noTargetReceipt = buildRuntimeDeliveryCandidate({
    output: "A process file exists.",
    expectedArtifactKind: "document",
    expectedArtifactFormat: "pdf",
    toolEvidence: [stdoutReceipt],
  });
  assert.equal(noTargetReceipt.deliveryReceipt, undefined);
  assert.equal(noTargetReceipt.evidenceKinds.satisfied.includes("delivery_receipt"), false);
});

test("Runtime returns control for a concrete acceptance diagnostic so the model can repair", async () => {
  let modelCalls = 0;
  let writeExecutions = 0;
  let verifyExecutions = 0;
  const write: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_artifact_write"), 
    name: "computer_write_file",
    description: "Write the HTML artifact",
    inputSchema: { type: "object" },
    executionMode: "exclusive",
    replaySafe: false,
    parse: (value) => value,
    execute: async () => {
      writeExecutions += 1;
      return {
        path: "report.html",
        bytes: 32,
        sha256: `html-${writeExecutions}`,
        artifactReceipt: {
          schema: "agentloop.artifactReceipt/v1",
          artifact: { path: "report.html", kind: "html", bytes: 32, sha256: `html-${writeExecutions}` },
          evidenceKinds: { satisfied: ["artifact_path", "artifact_non_empty"], caveated: [], failed: [] },
        },
      };
    },
  };
  const verify: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("artifact_acceptance"), 
    name: "verify_artifact_acceptance",
    description: "Verify the HTML artifact",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async () => {
      verifyExecutions += 1;
      if (verifyExecutions === 1) {
        return {
          schema: "agentloop.artifactAcceptance/v1",
          artifact: { path: "report.html", kind: "html" },
          verdict: "rejected",
          evidenceKinds: { satisfied: [], caveated: [], failed: ["artifact_acceptance", "format_matches_request"] },
          diagnostics: [{ path: "report.html", rule: "html_parse", suggestedFix: "close the missing body tag" }],
        };
      }
      return {
        schema: "agentloop.artifactAcceptance/v1",
        artifact: { path: "report.html", kind: "html" },
        verdict: "accepted",
        evidenceKinds: { satisfied: ["artifact_acceptance", "artifact_openable", "format_matches_request"], caveated: [], failed: [] },
      };
    },
  };
  const events: RuntimeEvent[] = [];
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async (request) => {
      modelCalls += 1;
      if (modelCalls === 1) {
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "write-1", name: "computer_write_file", arguments: { path: "report.html" } }] };
      }
      if (modelCalls === 3) {
        assert.equal(Object.hasOwn(runtimeStepSemanticState(request.runtimeContext?.content ?? "")!, "nextAction"), false);
        assert.match(request.runtimeContext?.content ?? "", /html_parse/);
        assert.match(request.runtimeContext?.content ?? "", /close the missing body tag/);
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "write-2", name: "computer_write_file", arguments: { path: "report.html", mode: "overwrite" } }] };
      }
      return { content: "report.html accepted", finishReason: "stop", toolCalls: [] };
    },
  };
  const result = await runAgentLoop({
    runId: "acceptance-repair",
    systemPrompt: "Create and verify an HTML artifact.",
    input: "create report.html",
    model,
    tools: new ToolRegistry([write, verify]),
    grant: makeGrant(["computer_write_file", "verify_artifact_acceptance"]),
    maxSteps: 4,
    progressPolicy: artifactProgressPolicyForTest(["artifact_path", "artifact_non_empty", "artifact_acceptance", "format_matches_request"], [{ id: "artifact", kind: "html", terminalRequired: true }]),
    emit: (event) => { events.push(event); },
    evaluateCandidate: async (candidate) => ({
      approved: candidate.toolEvidence.some((item) => item.toolName === "verify_artifact_acceptance" && item.result.includes('"verdict":"accepted"')),
      feedback: "",
    }),
  });

  assert.match(result.output, /report\.html/);
  assert.equal(modelCalls, 4);
  assert.equal(writeExecutions, 2);
  assert.equal(verifyExecutions, 2);
  assert.deepEqual(result.toolEvidence.filter((item) => item.toolName === "computer_read_file"), []);
  assert.equal(events.filter((event) => event.type === "runtime.artifact_acceptance.scheduled").length, 2);
  assert.equal(events.filter((event) => event.type === "candidate.approved").length, 1);
});

test("source-only evidence receipts do not replace a produce step delivery candidate", async () => {
  let readExecutions = 0;
  let modelCalls = 0;
  const readSourceTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("uploaded_source_read"), 
    name: "read_source",
    description: "Read uploaded source",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async () => {
      readExecutions += 1;
      return {
        schema: "agentloop.uploadedSourceRead/v1",
        chunks: [{ chunkIndex: 0, content: "总分 7.46 / 100。评价等级：需重点整改。" }],
        evidenceReceipt: {
          schema: "agentloop.toolEvidenceReceipt/v1",
          facts: [{ kind: "source_summary", sourceId: "src_report", returnedChunkCount: 1 }],
          evidenceKinds: {
            satisfied: ["source_summary", "explicit_caveats"],
            caveated: [],
            failed: [],
          },
        },
      };
    },
  };
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    async complete(): Promise<ModelResponse> {
      modelCalls += 1;
      if (modelCalls === 1) {
        return {
          content: "我先读取上传报告。",
          finishReason: "tool_calls",
          toolCalls: [{ id: "read-report", name: "read_source", arguments: { sourceId: "src_report" } }],
        };
      }
      return {
        content: "报告解读：总分 7.46/100，等级为需重点整改，重点关注交通部门低分预警。",
        finishReason: "stop",
        toolCalls: [],
      };
    },
  };
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["read_source"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Interpret the uploaded report in Chinese.",
    input: "解读一下这个文件",
    model,
    tools: new ToolRegistry([readSourceTool]),
    grant,
    maxSteps: 3,
    progressPolicy: runtimeStepToolProgressPolicy(["source_summary", "explicit_caveats"], { scope: "artifact" }),
    emit: (event) => { events.push(event); },
    evaluateCandidate: async (candidate) => {
      assert.doesNotMatch(candidate.output, /Runtime evidence satisfies the current step evidence contract/);
      return { approved: true, feedback: "" };
    },
  });

  assert.equal(result.output, "报告解读：总分 7.46/100，等级为需重点整改，重点关注交通部门低分预警。");
  assert.equal(readExecutions, 1);
  assert.equal(modelCalls, 2);
  assert.equal(events.some((event) => event.type === "candidate.evidence_completion_detected"), false);
  assert.equal(events.filter((event) => event.type === "candidate.approved").length, 1);
});

test("a caveat completion requirement does not fabricate limitations or evidence", async () => {
  let modelCalls = 0;
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    async complete(): Promise<ModelResponse> {
      modelCalls += 1;
      return {
        content: "已完成汇总分析，团队整体表现较好。",
        finishReason: "stop",
        toolCalls: [],
      };
    },
  };
  const events: RuntimeEvent[] = [];
  const grant = makeGrant([]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Summarize the analysis.",
    input: "给我一个汇总分析",
    model,
    tools: new ToolRegistry([]),
    grant,
    maxSteps: 2,
    stepSemanticFrame: {
      completionBoundary: ["explicit_caveats"],
      evidenceMode: "produce_without_external_evidence",
      phaseRole: "delivery",
    },
    emit: (event) => { events.push(event); },
    evaluateCandidate: async (candidate) => {
      assert.ok(candidate.deliveryCandidate);
      assert.equal(candidate.deliveryCandidate.schema, "agentloop.runtimeDeliveryCandidate/v1");
      assert.deepEqual(candidate.deliveryCandidate.caveats, []);
      assert.deepEqual(candidate.deliveryCandidate.evidenceKinds.caveated, []);
      assert.equal(candidate.stepSemanticFrame?.completionBoundary.includes("explicit_caveats"), true);
      assert.equal(candidate.deliveryCandidate.output, "已完成汇总分析，团队整体表现较好。");
      return { approved: true, feedback: "" };
    },
  });

  assert.equal(modelCalls, 1);
  assert.ok(result.deliveryCandidate);
  assert.equal(result.deliveryCandidate.schema, "agentloop.runtimeDeliveryCandidate/v1");
  assert.deepEqual(result.deliveryCandidate.caveats, []);
  assert.deepEqual(result.deliveryCandidate.evidenceKinds.caveated, []);
  assert.equal(result.deliveryCandidate.output, "已完成汇总分析，团队整体表现较好。");
  assert.equal(events.filter((event) => event.type === "candidate.approved").length, 1);
});

test("conversation delivery does not turn a helper script into an artifact-acceptance loop", async () => {
  let helperWrites = 0;
  let modelCalls = 0;
  const helperTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_artifact_write"), 
    name: "computer_write_file",
    description: "Write a temporary analysis helper",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: false,
    parse: (value) => value,
    execute: async () => {
      helperWrites += 1;
      return {
        path: "scripts/summarize_performance.py",
        artifactReceipt: {
          schema: "agentloop.artifactReceipt/v1",
          artifact: { path: "scripts/summarize_performance.py", kind: "code" },
          evidenceKinds: {
            satisfied: ["artifact_path", "artifact_non_empty"],
            caveated: [],
            failed: [],
          },
        },
      };
    },
  };
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    async complete(request): Promise<ModelResponse> {
      modelCalls += 1;
      const semanticState = runtimeStepSemanticState(request.runtimeContext?.content ?? "");
      assert.equal(Object.hasOwn(semanticState!, "nextAction"), false);
      assert.deepEqual(semanticState.missingRequiredEvidenceKinds, ["delivery_receipt"]);
      assert.deepEqual(semanticState.pendingCandidateEvidenceKinds, ["delivery_receipt"]);
      assert.deepEqual(semanticState.missingToolEvidenceKinds, []);
      assert.equal(semanticState.workProduct.status, "none");
      assert.deepEqual(semanticState.knownArtifacts, []);
      assert.deepEqual(semanticState.evidenceProducingToolNames, []);
      if (modelCalls === 1) {
        return {
          content: "我先计算汇总指标。",
          finishReason: "tool_calls",
          toolCalls: [{
            id: "write-analysis-helper",
            name: "computer_write_file",
            arguments: { path: "scripts/summarize_performance.py", content: "print('summary')" },
          }],
        };
      }
      return {
        content: "研发组共 18 人，已完成绩效汇总。",
        finishReason: "stop",
        toolCalls: [],
      };
    },
  };
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["computer_write_file"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Summarize the already extracted performance evidence.",
    input: "汇总研发组绩效，并说明数据限制。",
    model,
    tools: new ToolRegistry([helperTool]),
    grant,
    maxSteps: 3,
    progressPolicy: runtimeStepToolProgressPolicy(["delivery_receipt", "explicit_caveats"]),
    stepSemanticFrame: {
      completionBoundary: ["delivery_receipt", "explicit_caveats"],
      evidenceMode: "reuse_dependency_evidence",
      phaseRole: "delivery",
    },
    emit: (event) => { events.push(event); },
    evaluateCandidate: async (candidate) => {
      assert.ok(candidate.deliveryCandidate);
      assert.deepEqual(candidate.deliveryCandidate.caveats, []);
      assert.equal(candidate.deliveryCandidate.output, "研发组共 18 人，已完成绩效汇总。");
      return { approved: true, feedback: "" };
    },
  });

  assert.equal(result.output, "研发组共 18 人，已完成绩效汇总。");
  assert.equal(helperWrites, 1);
  assert.equal(modelCalls, 2);
  assert.equal(events.some((event) => event.type === "tool.rejected"), false);
  assert.equal(events.some((event) => event.type === "loop.limit_exceeded"), false);
  assert.equal(events.filter((event) => event.type === "candidate.approved").length, 1);
});

test("structured tool candidates go directly to assessment without a final model rewrite", async () => {
  let executions = 0;
  let assessmentCalls = 0;
  const caveat = "目录结果需要以精确 API_ID 再确认。";
  const delivery = [
    "合同备案记录查询 API has sysId input and verified output fields.",
    "",
    "## 限制说明",
    "",
    `- ${caveat}`,
  ].join("\n");
  const tool: RuntimeTool<unknown> = {
    name: "lookup_api",
    description: "Return structured API lookup evidence",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async () => {
      executions += 1;
      return {
        schema: "api_catalog_result/v1",
        deliveryCandidate: {
          output: delivery,
        },
        assessmentProjection: {
          match_count: 1,
          primary_api_id: "M_DWD_CONTRACT_RECORD_PLATFORM.D_A_BSTACW00_HTBA_001",
          output_field_counts: { "M_DWD_CONTRACT_RECORD_PLATFORM.D_A_BSTACW00_HTBA_001": 32 },
        },
        evidenceReceipt: {
          schema: "agentloop.toolEvidenceReceipt/v1",
          sourceType: "api_catalog",
          receiptId: "api-receipt-with-visible-caveat",
          facts: [{ kind: "source_summary", primary_api_id: "M_DWD_CONTRACT_RECORD_PLATFORM.D_A_BSTACW00_HTBA_001" }],
          caveats: [caveat],
          evidenceKinds: { satisfied: ["source_summary"], caveated: ["explicit_caveats"], failed: [] },
        },
        rawRows: "x".repeat(20_000),
      };
    },
  };
  const model = new StructuredCandidateModel();
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["lookup_api"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Complete the admitted step.",
    input: "query contract filing API",
    model,
    tools: new ToolRegistry([tool]),
    grant,
    maxSteps: 4,
    emit: (event) => { events.push(event); },
    evaluateCandidate: async (candidate) => {
      assessmentCalls += 1;
      assert.match(candidate.output, /sysId/);
      assert.equal(candidate.output.split(caveat).length - 1, 1);
      const projected = candidate.projectedToolEvidence.find((item) => item.toolCallId === "lookup-1");
      assert.match(projected?.result ?? "", /api_catalog_result\/v1/);
      assert.match(projected?.result ?? "", /primary_api_id/);
      assert.match(projected?.result ?? "", /xxxxxxxxxxxxxxxxxxxxxxxx/, "the Runtime candidate hook preserves neutral raw evidence; the model Assessor receives its separately selected result set");
      return { approved: true, feedback: "" };
    },
  });

  assert.equal(result.output, delivery);
  assert.equal(executions, 1);
  assert.equal(model.calls, 1);
  assert.equal(assessmentCalls, 1);
  assert.equal(events.filter((event) => event.type === "candidate.structured_tool_detected").length, 1);
  assert.equal(events.filter((event) => event.type === "loop.convergence_requested").length, 0);
  assert.equal(events.filter((event) => event.type === "candidate.approved").length, 1);
});

test("source-backed conversation delivery synthesizes a structured source candidate", async () => {
  const tool: RuntimeTool<unknown> = {
    name: "lookup_api",
    description: "Return a structured source projection",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async () => ({
      schema: "source_result/v1",
      deliveryCandidate: { output: "| 企业类型 | 股份有限公司 |\n| 经营范围 | 工业品销售 |" },
      evidenceReceipt: {
        schema: "agentloop.toolEvidenceReceipt/v1",
        sourceType: "company_registry",
        receiptId: "company-source",
        facts: [{ kind: "source_summary", subject: "company" }],
        evidenceKinds: { satisfied: ["source_summary"], caveated: [], failed: [] },
      },
    }),
  };
  let calls = 0;
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async (request) => {
      calls += 1;
      if (calls === 1) return {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{ id: "lookup-company", name: "lookup_api", arguments: {} }],
      };
      assert.ok(request.tools.some((tool) => tool.name === "lookup_api"), "source observations must allow complementary acquisition before synthesis");
      return { content: "这是一家面向工业品供应链的股份制企业；登记经营范围覆盖工业品销售。", finishReason: "stop", toolCalls: [] };
    },
  };
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["lookup_api"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Synthesize the requested explanation.",
    input: "Explain what this company does.",
    model,
    tools: new ToolRegistry([tool]),
    grant,
    maxSteps: 3,
    requireStructuredCandidateSynthesis: true,
    emit: (event) => { events.push(event); },
    evaluateCandidate: async (candidate) => {
      assert.match(candidate.output, /供应链/);
      assert.doesNotMatch(candidate.output, /^\| 企业类型/m);
      return { approved: true, feedback: "" };
    },
  });

  assert.match(result.output, /供应链/);
  assert.equal(calls, 2);
  assert.equal(events.filter((event) => event.type === "candidate.structured_tool_detected").length, 0);
  assert.equal(events.filter((event) => event.type === "candidate.structured_tool_synthesis_required").length, 1);
});

for (const recovered of [false, true]) {
  test(`rejected source rendering returns to model synthesis after a source read (recovered=${recovered})`, async () => {
    const raw = "| 姓名 | 登记职务 |\n| 张甲 | 董事长 |\n| 李乙 | 董事兼总经理 |";
    const feedback = "Answer the requested roles directly; 总裁 is not verified by a 总经理 field.";
    const answer = "登记董事长为张甲，登记总经理为李乙；总裁及其现任状态尚未核实。来源核准日期为2026-10-08。";
    const source = JSON.stringify({ deliveryCandidate: { output: raw }, assessmentProjection: { registeredTitlesOnly: true } });
    let turns = 0;
    let assessments = 0;
    let sourceReads = 0;
    const events: RuntimeEvent[] = [];
    const grant = makeGrant(["lookup_api", "read_full_source"]);
    const result = await runAgentLoop({
      runId: grant.runId, grant, systemPrompt: "Use source evidence to answer the user goal.",
      input: "董事长和总裁分别是谁？", maxSteps: 4,
      ...(recovered ? {
        initialMessages: [
          { role: "user" as const, content: "董事长和总裁分别是谁？" },
          { role: "assistant" as const, content: "", toolCalls: [{ id: "lookup-1", name: "lookup_api", arguments: {} }] },
          { role: "tool" as const, name: "lookup_api", toolCallId: "lookup-1", content: source, isError: false },
        ],
        initialToolEvidence: [{ toolCallId: "lookup-1", toolName: "lookup_api", result: source, isError: false }],
        initialCandidateRejections: [{ output: raw, feedback }],
      } : {}),
      tools: new ToolRegistry(["lookup_api", "read_full_source"].map((name) => ({
        name, description: "Read supported facts", inputSchema: { type: "object" },
        executionMode: "parallel" as const, replaySafe: true, parse: (value: unknown) => value,
        execute: async () => {
          if (name === "lookup_api") return JSON.parse(source);
          sourceReads += 1;
          return { checkDate: "2026-10-08", titleScope: "registered titles only" };
        },
      }))),
      model: { limits: TEST_MODEL_LIMITS, complete: async (request) => {
        turns += 1;
        if (!recovered && turns === 1) return {
          content: "", finishReason: "tool_calls", toolCalls: [{ id: "lookup-1", name: "lookup_api", arguments: {} }],
        };
        if (sourceReads === 0) {
          assert.match(request.runtimeContext?.content ?? "", /总裁 is not verified/);
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "read-1", name: "read_full_source", arguments: {} }] };
        }
        assert.match(request.runtimeContext?.content ?? "", /总裁 is not verified/);
        return { content: answer, finishReason: "stop", toolCalls: [] };
      } },
      evaluateCandidate: async (candidate) => {
        assessments += 1;
        if (candidate.output === raw) {
          assert.equal(recovered, false, "recovery must not reassess the rejected source rendering");
          return { approved: false, feedback };
        }
        assert.equal(candidate.output, answer);
        assert.equal(candidate.toolEvidence.some((item) => item.toolCallId === "lookup-1"), true);
        return { approved: true, feedback: "" };
      },
      emit: (event) => { events.push(event); },
    });
    assert.equal(result.output, answer);
    assert.equal(sourceReads, 1);
    assert.equal(turns, recovered ? 2 : 3);
    assert.equal(assessments, recovered ? 1 : 2);
    assert.equal(events.filter((event) => event.type === "candidate.structured_tool_detected").length, recovered ? 0 : 1);
    assert.equal(events.filter((event) => event.type === "candidate.structured_tool_synthesis_required").length, 1);
  });
}

test("structured source candidates wait for required artifact acceptance evidence", async () => {
  let modelCalls = 0;
  let assessmentCalls = 0;
  const delivery = "员工画像标签人员查询 API has countNum and sql inputs.";
  const lookup: RuntimeTool<unknown> = {
    name: "lookup_api",
    description: "Return structured API lookup evidence",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async () => ({
      schema: "api_catalog_result/v1",
      deliveryCandidate: { output: delivery },
      evidenceReceipt: {
        schema: "agentloop.toolEvidenceReceipt/v1",
        evidenceKinds: { satisfied: ["source_summary"], caveated: [], failed: [] },
      },
    }),
  };
  const write: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_artifact_write"), 
    name: "computer_write_file",
    description: "Write the requested report",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: false,
    parse: (value) => value,
    execute: async () => JSON.stringify({
      path: "employee-profile-api.html",
      artifactReceipt: {
        schema: "agentloop.artifactReceipt/v1",
        artifact: { path: "employee-profile-api.html", kind: "html", bytes: 13 },
        evidenceKinds: { satisfied: ["artifact_path", "artifact_non_empty"], caveated: [], failed: [] },
      },
    }),
  };
  const verify: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("artifact_acceptance"), 
    name: "verify_artifact_acceptance",
    description: "Verify the report",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async () => JSON.stringify({
      schema: "agentloop.artifactAcceptance/v1",
      artifact: { path: "employee-profile-api.html", kind: "html", bytes: 13 },
      verdict: "accepted",
      evidenceKinds: {
        satisfied: ["artifact_acceptance", "artifact_openable", "format_matches_request"],
        caveated: [],
        failed: [],
      },
    }),
  };
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async (request) => {
      modelCalls += 1;
      if (modelCalls === 1) {
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "lookup", name: "lookup_api", arguments: {} }] };
      }
      if (modelCalls === 2) {
        assert.equal(Object.hasOwn(runtimeStepSemanticState(request.runtimeContext?.content ?? "")!, "nextAction"), false);
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "write", name: "computer_write_file", arguments: { path: "employee-profile-api.html", content: "<html></html>" } }] };
      }
      assert.ok(request.tools.length > 0);
      return { content: "employee-profile-api.html 已完成并通过验收。", finishReason: "stop", toolCalls: [] };
    },
  };
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["lookup_api", "computer_write_file", "verify_artifact_acceptance"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Query the API, create the requested HTML report, and verify it.",
    input: "query the employee profile API and create an HTML report",
    model,
    tools: new ToolRegistry([lookup, write, verify]),
    grant,
    maxSteps: 3,
    progressPolicy: artifactProgressPolicyForTest(["source_summary", "artifact_path", "artifact_non_empty", "artifact_acceptance", "artifact_openable", "format_matches_request"], [{ id: "artifact", kind: "html", terminalRequired: true }]),
    emit: (event) => { events.push(event); },
    evaluateCandidate: async (candidate) => {
      assessmentCalls += 1;
      assert.match(candidate.output, /employee-profile-api\.html/);
      assert.doesNotMatch(candidate.output, /countNum and sql inputs/);
      assert.equal(candidate.toolEvidence.some((item) => item.toolName === "verify_artifact_acceptance"), true);
      return { approved: true, feedback: "" };
    },
  });

  assert.match(result.output, /employee-profile-api\.html/);
  assert.equal(modelCalls, 3);
  assert.equal(assessmentCalls, 1);
  assert.equal(events.filter((event) => event.type === "candidate.evidence_completion_detected").length, 0);
  assert.equal(events.filter((event) => event.type === "candidate.structured_tool_detected").length, 0);
});

test("a declared Skill workflow fact must precede the accepted artifact that consumes it", async () => {
  let modelCalls = 0;
  let artifactWrites = 0;
  const raw = receiptTool("acquire_raw", ["source_summary", "record_counts"]);
  const analyze: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_command_computation", "skill_local_script_execution", "workspace_artifact_write"), 
    name: "computer_run_command",
    description: "Run the declared Skill analysis workflow",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async () => ({
      workflowEvidenceReceipt: {
        schema: "agentloop.skillWorkflowEvidenceReceipt/v1",
        skill: { skillName: "series-analysis", executorId: "python-analysis", actionId: "analyze-series" },
        evidenceKinds: { satisfied: ["table_coverage"], caveated: [], failed: [] },
      },
    }),
  };
  const report: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_artifact_write"), 
    name: "computer_write_file",
    description: "Write report",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: false,
    parse: (value) => value,
    execute: async () => {
      artifactWrites += 1;
      return {
        path: "trend.html",
        artifactReceipt: {
          schema: "agentloop.artifactReceipt/v1",
          artifact: { path: "trend.html", kind: "html", bytes: 16 },
          evidenceKinds: { satisfied: ["artifact_path", "artifact_non_empty"], caveated: [], failed: [] },
        },
      };
    },
  };
  const verify: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("artifact_acceptance"), 
    name: "verify_artifact_acceptance",
    description: "Verify report",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async () => ({
      schema: "agentloop.artifactAcceptance/v1",
      artifact: { path: "trend.html", kind: "html" },
      verdict: "accepted",
      evidenceKinds: { satisfied: ["artifact_acceptance", "artifact_openable", "format_matches_request"], caveated: [], failed: [] },
    }),
  };
  const policy = runtimeStepToolProgressPolicy([
    "source_summary", "record_counts", "table_coverage", "artifact_path", "artifact_non_empty", "artifact_acceptance", "artifact_openable", "format_matches_request",
  ], {
    scope: "artifact",
    expectedArtifactKind: "html",
    artifactDeliveryRequired: true,
    workflowEvidenceActions: [{
      skillName: "series-analysis",
      executorId: "python-analysis",
      actionId: "analyze-series",
      command: "python3",
      script: "scripts/analyze.py",
      args: ["--input-file", "{{input-file}}"],
      producesEvidenceKinds: ["table_coverage"],
    }],
    additionalEvidenceProducingToolNames: ["acquire_raw", "write_draft", "computer_run_command", "write_report"],
  });
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async (request) => {
      modelCalls += 1;
      const state = runtimeStepSemanticState(request.runtimeContext?.content ?? "");
      if (modelCalls === 1) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "raw", name: "acquire_raw", arguments: {} }] };
      if (modelCalls === 2) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "draft", name: "computer_write_file", arguments: {} }] };
      if (modelCalls === 3) {
        assert.equal(Object.hasOwn(state!, "nextAction"), false);
        assert.equal(state.requiredWorkflowAction?.actionId, "analyze-series");
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "analyze", name: "computer_run_command", arguments: {} }] };
      }
      if (modelCalls === 4) {
        assert.equal(state.workProduct.status, "process_artifact_available");
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "report", name: "computer_write_file", arguments: {} }] };
      }
      assert.ok(request.tools.length > 0);
      return { content: "trend.html 已完成并通过验收。", finishReason: "stop", toolCalls: [] };
    },
  };
  const result = await runAgentLoop({
    runId: "workflow-order",
    systemPrompt: "Analyze data and write an HTML report.",
    input: "Analyze the time series and create HTML.",
    model,
    tools: new ToolRegistry([raw, analyze, report, verify]),
    grant: makeGrant(["acquire_raw", "computer_write_file", "computer_run_command", "verify_artifact_acceptance"]),
    maxSteps: 5,
    progressPolicy: policy,
    evaluateCandidate: async () => ({ approved: true, feedback: "" }),
  });

  assert.match(result.output, /trend\.html/);
  assert.equal(modelCalls, 5);
  assert.equal(artifactWrites, 2);
});

test("structured stdout candidates from command-style tools go directly to assessment", async () => {
  let executions = 0;
  let assessmentCalls = 0;
  const tool: RuntimeTool<unknown> = {
    name: "lookup_api",
    description: "Return command-style API lookup evidence",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async () => {
      executions += 1;
      return {
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify({
          schema: "api_catalog_result/v1",
          deliveryCandidate: {
            output: "员工画像标签人员查询 API has countNum and sql inputs.",
          },
          assessmentProjection: {
            match_count: 1,
            primary_api_id: "M_ADS_FACT_MDYG_USER_TRIP_LABEL.D_A_BSTAMDYG_CL002",
          },
          stdoutRef: {
            path: ".agentloop/tool-results/aa/example.stdout.txt",
            sha256: "a".repeat(64),
            characters: 30_000,
            bytes: 30_000,
            previewCharacters: 2_000,
          },
        }),
        stderr: "",
      };
    },
  };
  const model = new StructuredCandidateModel();
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["lookup_api"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Complete the admitted step.",
    input: "query employee profile API",
    model,
    tools: new ToolRegistry([tool]),
    grant,
    maxSteps: 4,
    emit: (event) => { events.push(event); },
    evaluateCandidate: async (candidate) => {
      assessmentCalls += 1;
      assert.match(candidate.output, /countNum/);
      const projected = candidate.projectedToolEvidence.find((item) => item.toolCallId === "lookup-1");
      assert.match(projected?.result ?? "", /api_catalog_result\/v1/);
      assert.match(projected?.result ?? "", /primary_api_id/);
      return { approved: true, feedback: "" };
    },
  });

  assert.match(result.output, /员工画像标签人员查询/);
  assert.equal(executions, 1);
  assert.equal(model.calls, 1);
  assert.equal(assessmentCalls, 1);
  assert.equal(events.filter((event) => event.type === "candidate.structured_tool_detected").length, 1);
  assert.equal(events.filter((event) => event.type === "loop.convergence_requested").length, 0);
  assert.equal(events.filter((event) => event.type === "candidate.approved").length, 1);
});

test("conflicting structured tool observations require one synthesis turn instead of last-result delivery", async () => {
  let executions = 0;
  let modelCalls = 0;
  const tool: RuntimeTool<{ readonly query: string }> = {
    name: "lookup_api",
    description: "Return structured API lookup evidence",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value as { readonly query: string },
    execute: async (_context, { query }) => {
      executions += 1;
      const matchCount = query === "差旅用车" ? 9 : 0;
      return {
        schema: "api_catalog_result/v1",
        deliveryCandidate: {
          output: matchCount === 0
            ? "关键词“差旅出行用车”命中 0 个接口。"
            : "关键词“差旅用车”命中 9 个接口，其中包括差旅用车分析地址详情-新增。",
        },
        assessmentProjection: { query, match_count: matchCount },
        evidenceReceipt: {
          schema: "agentloop.toolEvidenceReceipt/v1",
          sourceType: "api_catalog",
          receiptId: `receipt-${query}`,
          facts: [{ kind: "source_summary", query, match_count: matchCount }],
          evidenceKinds: { satisfied: ["source_summary"], caveated: [], failed: [] },
        },
      };
    },
  };
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["lookup_api"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Complete the admitted step.",
    input: "查询宝武数据中台中关于差旅用车的 API。",
    model: {
      limits: TEST_MODEL_LIMITS,
      complete: async (request) => {
        modelCalls += 1;
        if (modelCalls === 1) {
          return {
            content: "",
            finishReason: "tool_calls",
            toolCalls: [
              { id: "travel-car", name: "lookup_api", arguments: { query: "差旅用车" } },
              { id: "travel-car-alias", name: "lookup_api", arguments: { query: "差旅出行用车" } },
            ],
          };
        }
        assert.ok(request.tools.length > 0);
        assert.match(request.runtimeContext?.content ?? "", /runtime_structured_observation_synthesis/);
        assert.match(request.runtimeContext?.content ?? "", /\"match_count\":9/);
        assert.match(request.runtimeContext?.content ?? "", /\"match_count\":0/);
        return {
          content: "以“差旅用车”检索命中 9 个接口；“差旅出行用车”这个更长的关键词未命中，不能据此否定前者结果。",
          finishReason: "stop",
          toolCalls: [],
        };
      },
    },
    tools: new ToolRegistry([tool]),
    grant,
    maxSteps: 1,
    emit: (event) => { events.push(event); },
    evaluateCandidate: async (candidate) => {
      assert.match(candidate.output, /命中 9 个接口/);
      assert.equal(candidate.toolEvidence.filter((item) => item.toolName === "lookup_api").length, 2);
      return { approved: true, feedback: "" };
    },
  });

  assert.match(result.output, /命中 9 个接口/);
  assert.equal(executions, 2);
  assert.equal(modelCalls, 2);
  assert.equal(events.filter((event) => event.type === "candidate.structured_tool_detected").length, 0);
  assert.equal(events.filter((event) => event.type === "candidate.structured_tool_synthesis_required").length, 1);
  assert.equal(events.filter((event) => event.type === "loop.final_convergence_grace_granted").length, 1);
});

test("declared appendable structured candidate partitions merge without a synthesis turn", async () => {
  let modelCalls = 0;
  const tool: RuntimeTool<{ readonly page: number }> = {
    name: "lookup_page",
    description: "Return one declared API catalog page",
    inputSchema: {
      type: "object",
      properties: { page: { type: "number" } },
      required: ["page"],
    },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value as { readonly page: number },
    execute: async (_context, { page }) => ({
      schema: "api_catalog_result/v1",
      deliveryCandidate: {
        output: page === 1 ? "## 第 1 页\n\nAPI A" : "## 第 2 页\n\nAPI B",
        aggregation: {
          groupId: "travel-car-catalog-pages",
          partIndex: page,
          partCount: 2,
          mergeStrategy: "append_markdown",
        },
      },
      assessmentProjection: { page },
      evidenceReceipt: {
        schema: "agentloop.toolEvidenceReceipt/v1",
        sourceType: "api_catalog",
        receiptId: `page-${page}`,
        evidenceKinds: { satisfied: ["source_summary"], caveated: [], failed: [] },
      },
    }),
  };
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["lookup_page"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Complete the admitted step.",
    input: "List all API catalog pages.",
    model: {
      limits: TEST_MODEL_LIMITS,
      complete: async () => {
        modelCalls += 1;
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [
            { id: "page-1", name: "lookup_page", arguments: { page: 1 } },
            { id: "page-2", name: "lookup_page", arguments: { page: 2 } },
          ],
        };
      },
    },
    tools: new ToolRegistry([tool]),
    grant,
    maxSteps: 1,
    emit: (event) => { events.push(event); },
    evaluateCandidate: async (candidate) => {
      assert.match(candidate.output, /API A/);
      assert.match(candidate.output, /API B/);
      return { approved: true, feedback: "" };
    },
  });

  assert.match(result.output, /API A/);
  assert.match(result.output, /API B/);
  assert.equal(modelCalls, 1);
  assert.equal(events.filter((event) => event.type === "candidate.structured_tool_detected").length, 1);
  assert.equal(events.filter((event) => event.type === "candidate.structured_tool_synthesis_required").length, 0);
});

test("oversized structured stdout candidates from command projections go directly to assessment", async () => {
  let executions = 0;
  let assessmentCalls = 0;
  const delivery = `合同备案记录查询 API has sysId input.\n${"出参字段 ".repeat(1200)}`;
  const caveat = "Candidate ranking requires exact API_ID confirmation.";
  const tool: RuntimeTool<unknown> = {
    name: "lookup_api",
    description: "Return projected command-style API lookup evidence",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async () => {
      executions += 1;
      return {
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify({
          schema: "agentloop.commandOutputProjection/v1",
          stream: "stdout",
          sourceSchema: "api_catalog_result/v1",
          deliveryCandidate: { output: delivery, format: "markdown" },
          assessmentProjection: {
            match_count: 1,
            primary_api_id: "M_DWD_CONTRACT_RECORD_PLATFORM.D_A_BSTACW00_HTBA_001",
          },
          evidenceReceipt: {
            schema: "agentloop.toolEvidenceReceipt/v1",
            sourceType: "api_catalog",
            receiptId: "api-receipt-large-candidate",
            sourceRefs: [{ url: "https://eplat.baocloud.cn/service/D_A_BSTABD00_SHUTU_AGENT" }],
            facts: [{ kind: "source_summary", primary_api_id: "M_DWD_CONTRACT_RECORD_PLATFORM.D_A_BSTACW00_HTBA_001" }],
            caveats: [caveat],
            evidenceKinds: { satisfied: ["source_summary", "source_urls"], caveated: ["explicit_caveats"], failed: [] },
          },
          contentLocation: {
            kind: "content_addressed",
            stream: "stdout",
            path: ".agentloop/tool-results/aa/example.stdout.txt",
            sha256: "a".repeat(64),
            characters: 30_000,
            bytes: 30_000,
            previewCharacters: 2_000,
          },
        }),
        stderr: "",
      };
    },
  };
  const model = new StructuredCandidateModel();
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["lookup_api"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Complete the admitted step.",
    input: "query contract API",
    model,
    tools: new ToolRegistry([tool]),
    grant,
    maxSteps: 4,
    emit: (event) => { events.push(event); },
    evaluateCandidate: async (candidate) => {
      assessmentCalls += 1;
      assert.match(candidate.output, /^合同备案记录查询 API has sysId input/);
      assert.match(candidate.output, /## 限制说明/);
      assert.match(candidate.output, new RegExp(caveat));
      const projected = candidate.projectedToolEvidence.find((item) => item.toolCallId === "lookup-1");
      assert.match(projected?.result ?? "", /api_catalog_result\/v1/);
      assert.match(projected?.result ?? "", /primary_api_id/);
      assert.equal(JSON.parse(JSON.parse(projected!.result).stdout).deliveryCandidate.output, delivery);
      return { approved: true, feedback: "" };
    },
  });

  assert.match(result.output, /^合同备案记录查询 API has sysId input/);
  assert.match(result.output, /## 限制说明/);
  assert.match(result.output, new RegExp(caveat));
  assert.equal(executions, 1);
  assert.equal(model.calls, 1);
  assert.equal(assessmentCalls, 1);
  assert.equal(events.filter((event) => event.type === "candidate.structured_tool_detected").length, 1);
  assert.equal(events.filter((event) => event.type === "loop.convergence_requested").length, 0);
  assert.equal(events.filter((event) => event.type === "candidate.approved").length, 1);
});

test("an empty completion candidate is repaired within the same budgeted step", async () => {
  let executions = 0;
  const tool: RuntimeTool<unknown> = {
    name: "collect_evidence",
    description: "Collect canonical evidence",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async () => {
      executions += 1;
      return { artifact: "ready", qa: "passed" };
    },
  };
  const model = new EmptyThenConvergedModel();
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["collect_evidence"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Complete the admitted step.",
    input: "produce and verify the artifact",
    model,
    tools: new ToolRegistry([tool]),
    grant,
    maxSteps: 2,
    emit: (event) => { events.push(event); },
  });

  assert.equal(result.output, "artifact ready; QA passed; evidence: collect_evidence");
  assert.equal(executions, 1);
  assert.equal(model.calls, 3);
  assert.equal(events.filter((event) => event.type === "loop.convergence_requested").length, 1);
  assert.equal(events.filter((event) => event.type === "candidate.rejected").length, 1);
  assert.equal(events.filter((event) => event.type === "step.started").length, 2);
  assert.equal(events.some((event) => event.type === "loop.limit_exceeded"), false);
});

test("two empty candidates cannot discard an unrecoverable exact source body for a delivery retry", async () => {
  const events: RuntimeEvent[] = [];
  let executionCalls = 0;
  let compactionCalls = 0;
  const collectEvidence: RuntimeTool<unknown> = {
    name: "collect_evidence",
    description: "Collect the durable evidence needed for the answer.",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async () => ({ observations: "canonical evidence ".repeat(8_000) }),
  };
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async (request) => {
      if (request.phase === "compaction") {
        compactionCalls += 1;
        return {
          content: "## Goal\nDeliver the collected evidence.\n\n## Constraints & Preferences\n- Use canonical Tool evidence.\n\n## Progress\n### Done\n- Evidence collected.\n\n## Evidence\n- collect Tool result.\n\n## Next Steps\n1. Return the user-visible conclusion.\n\n## Critical Context\n- A non-empty conclusion is still required.",
          finishReason: "stop",
          toolCalls: [],
        };
      }
      executionCalls += 1;
      if (executionCalls === 1) {
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "collect", name: "collect_evidence", arguments: {} }] };
      }
      if (executionCalls === 2 || executionCalls === 3) {
        return { content: "", finishReason: "stop", toolCalls: [] };
      }
      assert.match(request.runtimeContext?.content ?? "", /previous two completion attempts were empty/);
      return { content: "已基于已收集的证据完成用户可读结论。", finishReason: "stop", toolCalls: [] };
    },
  };

  await assert.rejects(runAgentLoop({
    runId: "empty-completion-compaction-retry",
    systemPrompt: "Collect evidence and provide a user-visible conclusion.",
    input: "Summarize the evidence.",
    model,
    tools: new ToolRegistry([collectEvidence]),
    grant: makeGrant(["collect_evidence"]),
    maxSteps: 4,
    candidateRepairGraceSteps: 1, deferFailureReport: true,
    emit: (event) => { events.push(event); },
    evaluateCandidate: async (candidate) => {
      assert.notEqual(candidate.output.trim(), "");
      return { approved: true, feedback: "" };
    },
  }), (error: any) => error.code === "STEP_NOT_COMPLETED" && error.details?.emptyCompletionResponses === 2);

  assert.equal(compactionCalls, 1, "a proposed summary is not a committed replacement for the exact source");
  assert.equal(executionCalls, 3);
  assert.equal(events.filter((event) => event.type === "candidate.rejected").length, 2);
  assert.equal(events.some((event) => event.type === "context.compacted"), false);
  assert.equal(events.some((event) => event.type === "candidate.approved" && event.data.output === ""), false);
});

test("empty completion fails explicitly when only protected user input remains", async () => {
  const events: RuntimeEvent[] = [];
  let compactionCalls = 0;
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async (request) => {
      if (request.phase === "compaction") {
        compactionCalls += 1;
        return { content: "## Goal\nAnswer the user.\n\n## Constraints & Preferences\n- Use the established evidence.\n\n## Progress\n- Evidence collected.\n\n## Evidence\n- Canonical transcript.\n\n## Next Steps\n1. Return a non-empty answer.\n\n## Critical Context\n- The user still needs an answer.", finishReason: "stop", toolCalls: [] };
      }
      return { content: "", finishReason: "stop", toolCalls: [] };
    },
  };

  await assert.rejects(
    () => runAgentLoop({
      runId: "repeated-empty-completion-fails",
      systemPrompt: "Return a user-visible answer.",
      input: "Answer directly using the established evidence:\n" + "verified evidence ".repeat(2_000),
      model,
      tools: new ToolRegistry([]),
      grant: makeGrant([]),
      maxSteps: 2,
      candidateRepairGraceSteps: 1,
      emit: (event) => { events.push(event); },
      evaluateCandidate: async () => ({ approved: true, feedback: "must not evaluate empty output" }),
    }),
    (error: unknown) => error instanceof AppError && error.code === "STEP_NOT_COMPLETED",
  );

  assert.equal(compactionCalls, 0);
  assert.equal(events.filter((event) => event.type === "candidate.rejected").length, 2);
  assert.equal(events.some((event) => event.type === "candidate.approved"), false);
});

test("an empty candidate during artifact execution keeps the delivery tools available", async () => {
  const calls: string[] = [];
  const writeSpec: RuntimeTool<unknown> = {
    name: "write_spec",
    description: "Write the source spec for the requested artifact.",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async () => ({ path: "deck-spec.json", processArtifact: true }),
  };
  const buildArtifact: RuntimeTool<unknown> = {
    name: "build_artifact",
    description: "Build the requested PPTX artifact and return its receipt.",
    inputSchema: { type: "object" },
    executionMode: "exclusive",
    replaySafe: false,
    parse: (value) => value,
    execute: async () => ({
      schema: "agentloop.artifactReceipt/v1",
      artifact: { path: "deck.pptx", bytes: 1234, kind: "pptx" },
      evidenceKinds: { satisfied: ["artifact_path", "artifact_non_empty", "format_matches_request"] },
    }),
  };
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async (request) => {
      calls.push(String(calls.length + 1));
      if (calls.length === 1) {
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "write", name: "write_spec", arguments: {} }] };
      }
      if (calls.length === 2) {
        return { content: "", finishReason: "stop", toolCalls: [] };
      }
      if (calls.length === 3) {
        assert.ok(request.tools.some((tool) => tool.name === "build_artifact"));
        assert.match(request.runtimeContext?.content ?? "", /runtime_delivery_action_required/);
        assert.match(request.runtimeContext?.content ?? "", /probe, temporary spec, or intermediate process artifact/);
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "build", name: "build_artifact", arguments: {} }] };
      }
      return { content: "已生成并交付 deck.pptx。", finishReason: "stop", toolCalls: [] };
    },
  };
  const grant = makeGrant(["write_spec", "build_artifact"]);
  const events: RuntimeEvent[] = [];
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Build and deliver the requested PPTX artifact.",
    input: "生成一个 PPTX",
    model,
    tools: new ToolRegistry([writeSpec, buildArtifact]),
    grant,
    maxSteps: 4,
    stepSemanticFrame: {
      completionBoundary: ["artifact_path", "artifact_non_empty", "format_matches_request"],
      evidenceMode: "produce_without_external_evidence",
      phaseRole: "delivery",
    },
    progressPolicy: runtimeStepToolProgressPolicy(["artifact_path", "artifact_non_empty", "format_matches_request"]),
    emit: (event) => { events.push(event); },
  });

  assert.equal(result.output, "已生成并交付 deck.pptx。");
  assert.deepEqual(calls, ["1", "2", "3", "4"]);
  assert.equal(events.filter((event) => event.type === "candidate.rejected").length, 1);
});

test("a length-truncated completion candidate receives bounded repair grace", async () => {
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["collect_evidence"]);
  const registry = new ToolRegistry([
    numberTool("collect_evidence", 1, (value) => value),
  ]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Complete concisely",
    input: "collect then summarize",
    model: new LengthCompletionRepairModel(),
    tools: registry,
    grant,
    maxSteps: 2,
    candidateRepairGraceSteps: 2,
    emit: (event) => { events.push(event); },
  });

  assert.equal(result.output, "short complete candidate");
  assert.equal(events.filter((event) => event.type === "candidate.rejected").length, 1);
  assert.equal(events.filter((event) => event.type === "loop.candidate_repair_grace_granted").length, 1);
});

test("a length-truncated execution turn with tools receives a forward-action repair directive", async () => {
  let calls = 0;
  const grant = makeGrant(["collect_evidence"]);
  const registry = new ToolRegistry([
    numberTool("collect_evidence", 1, (value) => value),
  ]);
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async (request) => {
      calls += 1;
      if (calls === 1) {
        assert.equal(request.tools.some((tool) => tool.name === "collect_evidence"), true);
        return {
          content: "",
          reasoningContent: "long internal draft ".repeat(1_000),
          finishReason: "length",
          toolCalls: [],
        };
      }
      if (calls === 2) {
        assert.equal(request.tools.some((tool) => tool.name === "collect_evidence"), true);
        assert.match(request.runtimeContext?.content ?? "", /one bounded forward action/);
        assert.doesNotMatch(request.runtimeContext?.content ?? "", /Do not request or emit tool calls/);
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "collect", name: "collect_evidence", arguments: { value: 1 } }],
        };
      }
      assert.ok(request.tools.length > 0);
      return { content: "evidence collected", finishReason: "stop", toolCalls: [] };
    },
  };

  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Collect evidence.",
    input: "collect then summarize",
    model,
    tools: registry,
    grant,
    maxSteps: 3,
    candidateRepairGraceSteps: 2,
    shouldConvergeAfterToolStep: () => ({ converge: true, reason: "evidence_ready" }),
  });

  assert.equal(result.output, "evidence collected");
  assert.equal(calls, 3);
});

test("a truncated unexecuted Tool call receives the same bounded-action repair instead of generic failure feedback", async () => {
  let calls = 0;
  let executions = 0;
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["collect_evidence"]);
  const registry = new ToolRegistry([{
    name: "collect_evidence",
    description: "Collect one bounded fact.",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async () => {
      executions += 1;
      return { fact: "collected" };
    },
  }]);
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async (request) => {
      calls += 1;
      if (calls === 1) {
        return {
          content: "",
          finishReason: "length",
          toolCalls: [{ id: "oversized", name: "collect_evidence", arguments: { payload: "partial" } }],
        };
      }
      if (calls === 2) {
        assert.equal(request.tools.some((tool) => tool.name === "collect_evidence"), true);
        assert.match(request.runtimeContext?.content ?? "", /one bounded forward action/);
        assert.match(request.runtimeContext?.content ?? "", /complete arguments fit within the output budget/);
        assert.equal(request.messages.some((message) => message.role === "assistant"), false);
        assert.equal(request.messages.some((message) => message.role === "tool"), false);
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "bounded", name: "collect_evidence", arguments: { query: "one fact" } }],
        };
      }
      return { content: "bounded evidence collected", finishReason: "stop", toolCalls: [] };
    },
  };

  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Collect evidence.",
    input: "collect then summarize",
    model,
    tools: registry,
    grant,
    maxSteps: 3,
    candidateRepairGraceSteps: 2,
    emit: (event) => { events.push(event); },
  });

  assert.equal(result.output, "bounded evidence collected");
  assert.equal(calls, 3);
  assert.equal(executions, 1);
  assert.equal(events.some((event) =>
    event.type === "tool.rejected" && event.data.toolCallId === "oversized" && event.data.failurePhase === "runtime",
  ), true);
  assert.equal(events.filter((event) => event.type === "loop.candidate_repair_grace_granted").length, 1);
});

test("repeated output-truncated Tool calls stop instead of consuming the whole Run budget", async () => {
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["computer_write_file"]);
  const registry = new ToolRegistry([{ capabilities: builtinToolCapabilities("workspace_artifact_write"), 
    name: "computer_write_file",
    description: "Write a file in bounded chunks.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string", maxLength: 48_000 } },
      required: ["path", "content"],
    },
    executionMode: "exclusive",
    replaySafe: false,
    parse: (value) => value,
    execute: async () => ({ ok: true }),
  }]);
  let calls = 0;
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async () => {
      calls += 1;
      return {
        content: "",
        finishReason: "length",
        toolCalls: [{
          id: `oversized-${calls}`,
          name: "computer_write_file",
          arguments: '{"path":"deck.json","content":"unterminated',
        }],
      };
    },
  };

  await assert.rejects(
    () => runAgentLoop({
      runId: grant.runId,
      systemPrompt: "Create the requested artifact.",
      input: "create a large artifact",
      model,
      tools: registry,
      grant,
      maxSteps: 20,
      candidateRepairGraceSteps: 4,
      deferFailureReport: true,
      emit: (event) => { events.push(event); },
    }),
    (error: unknown) => error !== null
      && typeof error === "object"
      && "code" in error
      && (error as { code: unknown }).code === "RUN_LIMIT_EXCEEDED",
  );
  assert.equal(calls, 3);
  assert.equal(events.filter((event) => event.type === "loop.no_progress").length, 2);
  assert.match(
    events.filter((event) => event.type === "loop.no_progress").at(-1)?.data.reason ?? "",
    /repeated an output-truncated Tool call/u,
  );
});

test("modify-artifact writes overwrite a same-Run read target without another model turn", async () => {
  const writeModes: string[] = [];
  const events: RuntimeEvent[] = [];
  let calls = 0;
  const read: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_file_read", "workspace_structured_artifact_read"), 
    name: "computer_read_file",
    description: "Read a workspace file",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async () => ({ path: "report.html", content: "old report" }),
  };
  const write: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_artifact_write"), 
    name: "computer_write_file",
    description: "Write a workspace file",
    inputSchema: { type: "object" },
    executionMode: "exclusive",
    replaySafe: false,
    parse: (value) => value,
    execute: async (_context, value) => {
      writeModes.push((value as { mode?: string }).mode ?? "create");
      return { path: "report.html", bytes: 20, sha256: "replacement" };
    },
  };
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async () => {
      calls += 1;
      if (calls === 1) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "read-existing", name: "computer_read_file", arguments: { path: "report.html" } }],
        };
      }
      if (calls === 2) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{
            id: "replace-existing",
            name: "computer_write_file",
            arguments: { path: "report.html", content: "new report", mode: "create" },
          }],
        };
      }
      return { content: "report replaced", finishReason: "stop", toolCalls: [] };
    },
  };
  const grant = makeGrant(["computer_read_file", "computer_write_file"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Replace the report.",
    input: "regenerate the report",
    model,
    tools: new ToolRegistry([read, write]),
    grant,
    maxSteps: 3,
    artifactWritePolicy: "overwrite_observed_existing",
    emit: (event) => { events.push(event); },
  });

  assert.equal(result.output, "report replaced");
  assert.equal(calls, 3);
  assert.deepEqual(writeModes, ["overwrite"]);
  assert.deepEqual(events.filter((event) => event.type === "tool.arguments.normalized").map((event) => event.data), [{
    step: 2,
    toolCallId: "replace-existing",
    toolName: "computer_write_file",
    path: "report.html",
    originalMode: "create",
    effectiveMode: "overwrite",
    reason: "modify_artifact_overwrite_observed_existing",
  }]);
});

test("computer_search_text prepare rejection preserves structured argument diagnostics in tool.rejected", async () => {
  let calls = 0;
  const events: RuntimeEvent[] = [];
  const tools = createComputerTools(new ComputerExecutor(process.cwd()));
  const grant = makeGrant(["computer_search_text"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Search the workspace.",
    input: "Find the record.",
    model: {
      limits: TEST_MODEL_LIMITS,
      complete: async () => {
        calls += 1;
        return calls === 1
          ? { content: "", finishReason: "tool_calls", toolCalls: [{ id: "bad-search", name: "computer_search_text", arguments: { path: "records.json", query: "needle", contextBefore: 21 } }] }
          : { content: "done", finishReason: "stop", toolCalls: [] };
      },
    },
    tools: new ToolRegistry(tools),
    grant,
    maxSteps: 3,
    emit: event => { events.push(event); },
  });
  assert.equal(result.output, "done");
  const rejected = events.find(event => event.type === "tool.rejected" && event.data.toolCallId === "bad-search");
  assert.ok(rejected);
  assert.equal(rejected.data.code, "invalid_tool_argument");
  assert.equal(rejected.data.path, "/contextBefore");
  assert.equal(rejected.data.received, 21);
  assert.deepEqual(rejected.data.expected, { type: "integer", minimum: 0, maximum: 20, unit: "lines" });
  assert.equal(rejected.data.suggested_tool, "computer_read_file");
  assert.equal(rejected.data.reason, "Use computer_read_file with select.kind=json for structured JSON artifacts");
});

test("prepare-stage argument rejection receives a schema repair directive", async () => {
  let calls = 0;
  let executions = 0;
  const tool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_artifact_write"), 
    name: "computer_write_file",
    description: "Write a file",
    inputSchema: { type: "object" },
    executionMode: "exclusive",
    replaySafe: false,
    parse: (value) => {
      const record = value as { mode?: string; overwrite?: boolean };
      if (record.mode !== undefined && record.overwrite !== undefined) {
        throw new AppError("BAD_REQUEST", "mode and overwrite cannot both be set; use exactly one", 400);
      }
      return value;
    },
    execute: async () => {
      executions += 1;
      return { path: "report.md", bytes: 6, sha256: "sha" };
    },
  };
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async (request) => {
      calls += 1;
      if (calls === 1) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{
            id: "write-invalid",
            name: "computer_write_file",
            arguments: { path: "report.md", content: "hello\n", mode: "create", overwrite: false },
          }],
        };
      }
      if (calls === 2) {
        assert.match(request.runtimeContext?.content ?? "", /runtime_tool_argument_repair/);
        assert.match(request.runtimeContext?.content ?? "", /mode and overwrite cannot both be set/);
        assert.equal(executions, 0);
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{
            id: "write-valid",
            name: "computer_write_file",
            arguments: { path: "report.md", content: "hello\n", mode: "create" },
          }],
        };
      }
      assert.ok(request.tools.length > 0);
      return { content: "report written", finishReason: "stop", toolCalls: [] };
    },
  };
  const grant = makeGrant(["computer_write_file"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Write the report.",
    input: "write report",
    model,
    tools: new ToolRegistry([tool]),
    grant,
    maxSteps: 3,
    shouldConvergeAfterToolStep: () => ({ converge: true, reason: "artifact_written" }),
  });

  assert.equal(result.output, "report written");
  assert.equal(calls, 3);
  assert.equal(executions, 1);
});

test("missing command is rejected before execution and the corrected structured call runs once", async () => {
  let calls = 0;
  let executions = 0;
  const tool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_command_computation", "skill_local_script_execution", "workspace_artifact_write"), 
    name: "computer_run_command",
    description: "Run a command",
    inputSchema: { type: "object" },
    executionMode: "exclusive",
    replaySafe: false,
    parse: (value) => {
      const record = value as { command?: string };
      if (!record.command) throw new AppError("BAD_REQUEST", "command is required", 400);
      return value;
    },
    execute: async () => {
      executions += 1;
      return { exitCode: 0, stdout: "done" };
    },
  };
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async (request) => {
      calls += 1;
      if (calls === 1) {
        return { content: "", finishReason: "tool_calls", toolCalls: [{
          id: "command-missing-executable", name: "computer_run_command", arguments: { args: ["scripts/query.py"] },
        }] };
      }
      if (calls === 2) {
        assert.match(request.runtimeContext?.content ?? "", /runtime_tool_argument_repair/);
        assert.match(request.runtimeContext?.content ?? "", /command is required/);
        assert.equal(executions, 0);
        return { content: "", finishReason: "tool_calls", toolCalls: [{
          id: "command-corrected", name: "computer_run_command", arguments: {
            command: "python3", args: ["scripts/query.py"],
          },
        }] };
      }
      return { content: "done", finishReason: "stop", toolCalls: [] };
    },
  };
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["computer_run_command"]);

  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Query the source and report the result.",
    input: "query the source",
    model,
    tools: new ToolRegistry([tool]),
    grant,
    maxSteps: 5,
    emit: (event) => { events.push(event); },
  });

  assert.equal(result.output, "done");
  assert.equal(calls, 3);
  assert.equal(executions, 1);
  assert.equal(events.filter((event) => event.type === "tool.rejected").length, 1);
});

test("repeated prepare-stage argument rejection produces a recoverable Step boundary", async () => {
  let calls = 0;
  let executions = 0;
  const tool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_artifact_write"), 
    name: "computer_write_file",
    description: "Write a file",
    inputSchema: { type: "object" },
    executionMode: "exclusive",
    replaySafe: false,
    parse: (value) => {
      const record = (typeof value === "string" ? JSON.parse(value) : value) as { mode?: string; overwrite?: boolean };
      if (record.mode !== undefined && record.overwrite !== undefined) {
        throw new AppError("BAD_REQUEST", "mode and overwrite cannot both be set; use exactly one", 400);
      }
      return value;
    },
    execute: async () => {
      executions += 1;
      return { path: "report.md", bytes: 6, sha256: "sha" };
    },
  };
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async (request) => {
      calls += 1;
      return {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{
          id: `write-invalid-${calls}`,
          name: "computer_write_file",
          arguments: calls === 1
            ? { path: "report.md", content: "hello\n", mode: "create", overwrite: false }
            : JSON.stringify({ overwrite: false, mode: "create", content: "hello\n", path: "report.md" }),
        }],
      };
    },
  };
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["computer_write_file"]);
  const state = createCanonicalRunState({
    runId: grant.runId,
    userInput: "write report",
    understanding: understandTask({ objective: "write report", toolNames: ["computer_write_file"] }),
  });
  let persistedBoundary: any;
  await assert.rejects(
    () => runAgentLoop({
      runId: grant.runId,
      systemPrompt: "Write the report.",
      input: "write report",
      model,
      tools: new ToolRegistry([tool]),
      grant,
      maxSteps: 8,
      currentDecisionContext: () => ({ canonicalState: state, stepId: "write-report" }),
      onLocalRepairExhausted: async (failure) => { persistedBoundary = failure.failedBoundary; },
      emit: (event) => { events.push(event); },
    }),
    (error: unknown) => error instanceof AppError
      && error.code === "STEP_NOT_COMPLETED"
      && error.details?.reason === "repeated_prepare_rejection"
      && error.details?.origin === "execution_diagnostic"
      && error.details?.repairExhausted === true
      && (error.details?.failedBoundary as any)?.suggestedRepairShape === "repair_leaf"
      && (error.details?.failedBoundary as any)?.unmetCriteria?.[0]?.criterionId === "valid_tool_invocation",
  );

  assert.equal(calls, 3); // Two invalid attempts, followed by the bounded failure-report turn.
  assert.equal(executions, 0);
  const noProgress = events.filter((event) => event.type === "loop.no_progress");
  assert.equal(noProgress.length, 1);
  assert.equal(noProgress.at(-1)?.data.stalled, true);
  assert.equal(persistedBoundary.stepId, "write-report");
  assert.equal(persistedBoundary.repairPrerequisite, "existing_evidence");
});

test("a structured no-effect Skill handler rejection stops identical retries after one correction turn", async () => {
  let modelCalls = 0;
  let executions = 0;
  const diagnostic = { schema: "agentloop.actionInputDiagnostic/v1", stage: "handler", schemaVersion: "agentloop.skillExecutors/v2",
    action: { skillId: "fixture-skill", executorId: "reader", actionId: "lookup" }, code: "handler_contract_mismatch",
    jsonPointer: "/request/keys", category: "unknown_field", allowedStructure: { allowedFields: ["request", "queries"] },
    executed: false, sideEffect: "none", safeToRetry: true, repairScope: "/request/keys" };
  const tool: RuntimeTool<unknown> = {
    name: "skill_fixture_lookup", description: "Read fixture", schemaVersion: "agentloop.skillExecutors/v2",
    skillActionIdentity: { skillId: "fixture-skill", packageHash: "a".repeat(64), executorId: "reader", actionId: "lookup" },
    inputSchema: { type: "object" }, executionMode: "exclusive", replaySafe: true, effect: "read",
    parse: value => typeof value === "string" ? JSON.parse(value) : value,
    execute: async () => { executions++; return { exitCode: 2, stderr: "handler rejected", actionInputDiagnostic: diagnostic }; },
  };
  const model: ModelAdapter = { limits: TEST_MODEL_LIMITS, complete: async () => {
    modelCalls++;
    return modelCalls <= 2 ? { content: "", finishReason: "tool_calls", toolCalls: [{ id: `lookup-${modelCalls}`,
      name: tool.name, arguments: modelCalls === 1 ? { request: "retain", keys: ["confirmed"] }
        : JSON.stringify({ keys: ["confirmed"], request: "retain" }) }] }
      : { content: "The action contract needs repair.", finishReason: "stop", toolCalls: [] };
  } };
  const events: RuntimeEvent[] = [];
  const grant = makeGrant([tool.name]);
  const state = createCanonicalRunState({ runId: grant.runId, userInput: "look up fixture", understanding: understandTask({ objective: "look up fixture", toolNames: [tool.name] }) });
  let persistedBoundary: any;
  await assert.rejects(() => runAgentLoop({ runId: grant.runId, systemPrompt: "Lookup fixture", input: "look up fixture", model,
    tools: new ToolRegistry([tool]), grant, maxSteps: 8, currentDecisionContext: () => ({ canonicalState: state, stepId: "lookup" }),
    onLocalRepairExhausted: async failure => { persistedBoundary = failure.failedBoundary; }, emit: event => { events.push(event); },
  }), (error: unknown) => error instanceof AppError && error.code === "STEP_NOT_COMPLETED"
    && error.details?.reason === "repeated_prepare_rejection");
  assert.equal(executions, 2, "two identical handler attempts are sufficient to stop the retry path");
  assert.equal(events.filter(event => event.type === "loop.no_progress").length, 1);
  const failed = events.find(event => event.type === "tool.completed");
  assert.equal(failed?.data.operationStatus, "failed");
  assert.equal(persistedBoundary.stepId, "lookup");
});

test("a rejected assessed candidate grants bounded tool repair grace", async () => {
  let executions = 0;
  let assessments = 0;
  const tool: RuntimeTool<unknown> = {
    name: "read_evidence",
    description: "Read verification evidence",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async () => {
      executions += 1;
      return executions === 1 ? { report: "read" } : { evidence: "consistent" };
    },
  };
  const model = new CandidateRepairGraceModel();
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["read_evidence"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Verify the report.",
    input: "verify",
    model,
    tools: new ToolRegistry([tool]),
    grant,
    maxSteps: 2,
    candidateRepairGraceSteps: 2,
    emit: (event) => { events.push(event); },
    evaluateCandidate: async (candidate) => {
      assessments += 1;
      return {
        approved: candidate.output.includes("evidence consistent"),
        feedback: "Need direct evidence comparison before approval.",
        requiresEvidenceProgress: !candidate.output.includes("evidence consistent"),
      };
    },
  });

  assert.equal(result.output, "report verified; evidence consistent");
  assert.equal(executions, 2);
  assert.equal(assessments, 2);
  assert.equal(events.filter((event) => event.type === "loop.candidate_repair_grace_granted").length, 1);
  assert.equal(events.some((event) => event.type === "candidate.repair_limit_blocked"), false);
  assert.equal(events.some((event) => event.type === "loop.limit_exceeded"), false);
});

test("paraphrasing an evidence-dependent gap reaches Recovery without another assessment", async () => {
  let calls = 0;
  let assessments = 0;
  let decisionBasisDigest: string | undefined, observationBasisDigest: string | undefined;
  let repairRuntimeContext = "";
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["read_evidence"]);
  await assert.rejects(
    () => runAgentLoop({
      runId: grant.runId,
      systemPrompt: "Answer from the catalog evidence.",
      input: "query catalog",
      model: {
        limits: TEST_MODEL_LIMITS,
        complete: async (request) => {
          calls += 1;
          if (calls === 2) repairRuntimeContext = request.runtimeContext?.content ?? "";
          return {
            content: calls === 1 ? "目录已整理，但仍缺少请求参数。" : "目录已经整理完成，仍缺少请求参数。",
            finishReason: "stop",
            toolCalls: [],
          };
        },
      },
      tools: new ToolRegistry([{
        name: "read_evidence",
        description: "Read catalog detail",
        inputSchema: { type: "object" },
        executionMode: "parallel",
        replaySafe: true,
        parse: (value) => value,
        execute: async () => ({ detail: "unused" }),
      }]),
      grant,
      maxSteps: 3,
      deferFailureReport: true,
      emit: (event) => { events.push(event); },
      evaluateCandidate: async candidate => { assessments += 1; decisionBasisDigest = candidate.decisionBasisDigest; observationBasisDigest = candidate.observationBasisDigest; return ({
        approved: false,
        feedback: "The catalog detail needed for the requested parameters is still missing.",
        requiresEvidenceProgress: true,
        failedBoundary: {
          stepId: "catalog",
          missingEvidenceKinds: ["source_summary"],
          violatedSkillRequirements: [],
          reusableEvidenceRefs: [],
          suggestedRepairShape: "repair_leaf",
        },
      }); },
    }),
    (error: unknown) =>
      error instanceof AppError
      && error.code === "STEP_NOT_COMPLETED"
      && error.details?.feedback === "The catalog detail needed for the requested parameters is still missing.",
  );

  assert.equal(calls, 2);
  assert.equal(assessments, 1);
  assert.match(repairRuntimeContext, /emit the Tool call structurally/u);
  assert.match(repairRuntimeContext, /Naming the Tool, path, or ResultRef in prose does not execute it/u);
  assert.equal(events.filter((event) => event.type === "candidate.rejected").length, 2);
  assert.match(decisionBasisDigest!, /^[a-f0-9]{64}$/u);
  assert.match(observationBasisDigest!, /^[a-f0-9]{64}$/u);
  const blocked = events.find((event) =>
    event.type === "candidate.repair_limit_blocked"
    && (event.data as { reason?: string }).reason === "assessment_requires_decision_basis_transition"
  );
  assert.ok(blocked);
  assert.equal(
    (blocked.data as { feedback?: string }).feedback,
    "The catalog detail needed for the requested parameters is still missing.",
  );
  const checkpoint = events.filter(event => event.type === "candidate.rejected").map(event => ({
    output: String(event.data.output), feedback: String(event.data.feedback), decisionBasisDigest, observationBasisDigest,
  }));
  await assert.rejects(() => runAgentLoop({ runId: grant.runId, grant, systemPrompt: "Answer from the catalog evidence.",
    input: "query catalog", tools: new ToolRegistry([]), maxSteps: 4, deferFailureReport: true,
    initialCandidateRejections: checkpoint,
    model: { limits: TEST_MODEL_LIMITS, complete: async () => ({ content: "Another wording of the missing result.", finishReason: "stop", toolCalls: [] }) },
    evaluateCandidate: async () => { assert.fail("Restoring the Step cannot reset an evidence-dependent rejection"); },
  }), (error: unknown) => error instanceof AppError && error.details?.decisionBasisUnchanged === true);
});

test("rejected completion candidates are not projected as prior assistant answers during repair", async () => {
  let calls = 0;
  const rejectedText = "最终用户可见结果即为上一条消息中的结构化分析总结";
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async (request) => {
      calls += 1;
      if (calls === 1) {
        return { content: rejectedText, finishReason: "stop", toolCalls: [] };
      }
      assert.equal(
        request.messages.some((message) =>
          message.role === "assistant" && message.content.includes(rejectedText)
        ),
        false,
      );
      assert.match(request.runtimeContext?.content ?? "", /standalone replacement/);
      return { content: "完整总结：已基于当前证据直接交付分析结果。", finishReason: "stop", toolCalls: [] };
    },
  };
  const events: RuntimeEvent[] = [];
  const grant = makeGrant([]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Summarize the uploaded source.",
    input: "分析总结外事业务在十五五 AI 领域的工作计划",
    model,
    tools: new ToolRegistry([]),
    grant,
    maxSteps: 3,
    emit: (event) => { events.push(event); },
    evaluateCandidate: async (candidate) => ({
      approved: !candidate.output.includes("上一条消息"),
      feedback: "Return the full user-facing summary without referencing a prior candidate.",
    }),
  });

  assert.equal(calls, 2);
  assert.equal(result.output, "完整总结：已基于当前证据直接交付分析结果。");
  assert.equal(result.messages.some((message) =>
    message.role === "assistant" && message.content.includes(rejectedText)
  ), false);
  assert.equal(events.filter((event) => event.type === "candidate.rejected").length, 1);
});

// Obsolete completion hints from an external evaluator cannot override the
// single Assessment verdict, for either prose or a projected tool candidate.
for (const hint of ["deferredValidation", "evidenceBoundary", "allowRepairLimitCompletion"]) {
  for (const toolCandidate of [false, true]) {
    test(`rejected ${toolCandidate ? "tool" : "prose"} candidate cannot complete through ${hint}`, async () => {
      const events: RuntimeEvent[] = [];
      const grant = makeGrant(toolCandidate ? ["lookup_api"] : []);
      let assessments = 0;
      await assert.rejects(() => runAgentLoop({
        runId: grant.runId, grant, input: "Read the requested source facts", systemPrompt: "Deliver verified facts",
        maxSteps: 4, candidateRepairAssessmentLimit: 0, deferFailureReport: true,
        emit: (event) => { events.push(event); },
        tools: new ToolRegistry(toolCandidate ? [{
          name: "lookup_api", description: "Read a source", inputSchema: { type: "object" },
          executionMode: "parallel", replaySafe: true, parse: (value) => value,
          execute: async () => ({ schema: "source_fixture/v1", deliveryCandidate: { output: "Full source facts remain unverified." } }),
        }] : []),
        model: { limits: TEST_MODEL_LIMITS, complete: async () => toolCandidate
          ? { content: "", finishReason: "tool_calls", toolCalls: [{ id: "source-1", name: "lookup_api", arguments: {} }] }
          : { content: "Full source facts remain unverified.", finishReason: "stop", toolCalls: [] } },
        evaluateCandidate: async () => {
          assessments += 1;
          return { approved: false, feedback: "Required facts remain unverified.", [hint]: true,
            failedBoundary: { stepId: "lookup", missingEvidenceKinds: ["source_summary"], violatedSkillRequirements: [],
              reusableEvidenceRefs: ["source-1"], suggestedRepairShape: "repair_leaf" } };
        },
      }), (error: unknown) => {
        assert.ok(error instanceof AppError);
        assert.equal(error.code, "STEP_NOT_COMPLETED");
        assert.equal(error.details?.repairExhausted, true);
        assert.equal((error.details?.failedBoundary as { stepId: string }).stepId, "lookup");
        return true;
      });
      assert.equal(assessments, 1);
      assert.equal(events.some((event) => event.type === "loop.completed" || event.type === "candidate.evidence_boundary_accepted"
        || event.type === "candidate.validation_deferred" || event.type === "candidate.completion_caveated"), false);
      assert.equal(events.filter((event) => event.type === "candidate.repair_limit_blocked").length, 1);
    });
  }
}

test("candidate repair assessment limit does not turn a rejected completion into a caveated success by default", async () => {
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async () => ({ content: "partial candidate", finishReason: "stop", toolCalls: [] }),
  };
  const events: RuntimeEvent[] = [];
  const grant = makeGrant([]);

  await assert.rejects(
    () => runAgentLoop({
      runId: grant.runId,
      systemPrompt: "Produce the candidate.",
      input: "produce",
      model,
      tools: new ToolRegistry([]),
      grant,
      maxSteps: 3,
      emit: (event) => { events.push(event); },
      evaluateCandidate: async () => ({
        approved: false,
        feedback: "A required source receipt remains missing.",
      }),
    }),
    (error) => error instanceof Error && /cannot be accepted with a repair-limit caveat/.test(error.message),
  );

  assert.equal(events.filter((event) => event.type === "candidate.repair_limit_blocked").length, 1);
  assert.equal(events.filter((event) => event.type === "candidate.completion_caveated").length, 0);
});

test("candidate repair assessment limit can be blocked for unmet prerequisite criteria", async () => {
  let calls = 0;
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async () => {
      calls += 1;
      return { content: `missing input candidate ${calls}`, finishReason: "stop", toolCalls: [] };
    },
  };
  const events: RuntimeEvent[] = [];
  const grant = makeGrant([]);

  await assert.rejects(
    () => runAgentLoop({
      runId: grant.runId,
      systemPrompt: "Read the required source file.",
      input: "read missing source",
      model,
      tools: new ToolRegistry([]),
      grant,
      maxSteps: 3,
      emit: (event) => { events.push(event); },
      evaluateCandidate: async () => ({
        approved: false,
        feedback: "No source file was found, so no success criteria are satisfied.",
      }),
    }),
    (error) => error instanceof Error && /cannot be accepted with a repair-limit caveat/.test(error.message),
  );

  assert.equal(calls, 4); // Three rejected candidates, then one non-completion report.
  assert.equal(events.filter((event) => event.type === "candidate.repair_limit_blocked").length, 1);
  assert.equal(events.filter((event) => event.type === "candidate.completion_caveated").length, 0);
});

test("a mid-work model is granted convergence grace steps to reach real completion", async () => {
  let executions = 0;
  const tool: RuntimeTool<unknown> = {
    name: "render",
    description: "Render the artifact",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async () => {
      executions += 1;
      return { rendered: true };
    },
  };
  const model = new GraceCompletionModel();
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["render"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Render until done.",
    input: "render",
    model,
    tools: new ToolRegistry([tool]),
    grant,
    maxSteps: 2,
    convergenceGraceSteps: 2,
    emit: (event) => { events.push(event); },
  });

  assert.equal(result.output, "rendered artifact");
  assert.equal(executions, 2);
  assert.equal(events.filter((event) => event.type === "loop.convergence_requested").length, 0);
  assert.equal(events.some((event) => event.type === "loop.limit_exceeded"), false);
});

test("distinct tool calls keep extending grace while the model makes progress", async () => {
  let executions = 0;
  const tool: RuntimeTool<unknown> = {
    name: "work",
    description: "Do one unit of work",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async () => {
      executions += 1;
      return "ok";
    },
  };
  const model = new DistinctGraceModel();
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["work"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Work until done.",
    input: "work",
    model,
    tools: new ToolRegistry([tool]),
    grant,
    maxSteps: 2,
    convergenceGraceSteps: 3,
    emit: (event) => { events.push(event); },
  });

  assert.equal(result.output, "done");
  assert.equal(executions, 3);
  assert.equal(events.filter((event) => event.type === "loop.no_progress").length, 0);
  assert.equal(events.some((event) => event.type === "loop.limit_exceeded"), false);
});

test("artifact grace preserves authorized alternatives through distinct reads", async () => {
  const executions: string[] = [];
  let calls = 0;
  const readTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_file_read", "workspace_structured_artifact_read"), 
    name: "computer_read_file",
    description: "Read a file",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async (_context, input) => {
      executions.push(`read:${JSON.stringify(input)}`);
      return "read";
    },
  };
  const searchTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_file_read"), 
    name: "computer_search_text",
    description: "Search text",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async (_context, input) => {
      executions.push(`search:${JSON.stringify(input)}`);
      return "matches";
    },
  };
  const writeTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_artifact_write"), 
    name: "computer_write_file",
    description: "Write artifact source",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: false,
    parse: (value) => value,
    execute: async (_context, input) => {
      executions.push(`write:${JSON.stringify(input)}`);
      return JSON.stringify({ path: "outline.json", fileChanges: [{ path: "outline.json", changeType: "created" }] });
    },
  };
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async (request) => {
      calls += 1;
      if (calls === 1) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "read-brief", name: "computer_read_file", arguments: { path: "agent_brief.md" } }],
        };
      }
      if (calls === 2) {
        assert.ok(request.tools.some(tool => tool.name === "computer_write_file"));
        assert.ok(runtimeStepSemanticState(request.runtimeContext!.content).missingRequiredEvidenceKinds.includes("artifact_acceptance"));
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "read-schema", name: "computer_read_file", arguments: { path: "references/outline_schema.md" } }],
        };
      }
      if (calls === 3) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "search-variant", name: "computer_search_text", arguments: { path: "references/outline_schema.md", query: "variant" } }],
        };
      }
      if (calls === 4) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "search-table", name: "computer_search_text", arguments: { path: "references/outline_schema.md", query: "table" } }],
        };
      }
      if (calls === 5) {
        assert.doesNotMatch(request.runtimeContext?.content ?? "", /runtime_tool_progress_repair/);
        assert.ok(request.tools.some(tool => tool.name === "computer_write_file"));
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "write-outline", name: "computer_write_file", arguments: { path: "outline.json", content: "{}" } }],
        };
      }
      return { content: "artifact source authored", finishReason: "stop", toolCalls: [] };
    },
  };
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["computer_read_file", "computer_search_text", "computer_write_file"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Produce an artifact.",
    input: "make deck",
    model,
    tools: new ToolRegistry([readTool, searchTool, writeTool]),
    grant,
    maxSteps: 1,
    convergenceGraceSteps: 6,
    progressPolicy: artifactProgressPolicyForTest(["artifact_path", "artifact_acceptance"], [{ id: "artifact", kind: "code", format: "json", terminalRequired: true }]),
    stepExecutionStrategy: createStepExecutionStrategyProfile("full-catalog"),
    emit: (event) => { events.push(event); },
  });

  assert.equal(result.output, "artifact source authored");
  assert.equal(calls, 6);
  assert.deepEqual(executions.map((entry) => entry.split(":", 1)[0]), ["read", "read", "search", "search", "write"]);
  assert.equal(events.filter((event) => event.type === "loop.no_progress").length, 0);
  assert.equal(events.filter((event) => event.type === "loop.limit_exceeded").length, 0);
});

test("reading multiple distinct inputs does not force an artifact production phase", async () => {
  const executions: string[] = [];
  let calls = 0;
  const readTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_file_read", "workspace_structured_artifact_read"), 
    name: "computer_read_file",
    description: "Read a file",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async (_context, input) => {
      executions.push(`read:${JSON.stringify(input)}`);
      return JSON.stringify({ path: "reference.md", content: "reference" });
    },
  };
  const writeTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_artifact_write"), 
    name: "computer_write_file",
    description: "Write the artifact",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: false,
    parse: (value) => value,
    execute: async (_context, input) => {
      executions.push(`write:${JSON.stringify(input)}`);
      return JSON.stringify({ path: "outline.json", bytes: 2, fileChanges: [{ path: "outline.json", changeType: "created", bytes: 2 }] });
    },
  };
  const verifyTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("artifact_acceptance"), 
    name: "verify_artifact_acceptance",
    description: "Verify artifact acceptance",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async (_context, input) => {
      executions.push(`verify:${JSON.stringify(input)}`);
      return JSON.stringify({
        schema: "agentloop.artifactAcceptance/v1",
        artifact: { path: "outline.json", kind: "code", bytes: 2 },
        verdict: "accepted",
        evidenceKinds: {
          satisfied: ["artifact_acceptance"],
          caveated: [],
          failed: [],
        },
      });
    },
  };
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async (request) => {
      calls += 1;
      if (calls <= 4) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{
            id: `read-${calls}`,
            name: "computer_read_file",
            arguments: { path: `references/${calls}.md` },
          }],
        };
      }
      if (calls === 5) {
        assert.doesNotMatch(request.runtimeContext?.content ?? "", /runtime_tool_progress_repair/);
        assert.ok(request.tools.some(tool => tool.name === "computer_write_file"));
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "write-artifact", name: "computer_write_file", arguments: { path: "outline.json", content: "{}" } }],
        };
      }
      if (calls === 6) {
        const semanticState = runtimeStepSemanticState(request.runtimeContext?.content ?? "");
        assert.equal(semanticState.workProduct.status, "deliverable_available");
        assert.equal(semanticState.workProduct.status, "deliverable_available");
        assert.equal(request.tools.some((tool) => tool.name === "computer_write_file"), true);
        return { content: "Done and verified for the current step.\nArtifact: outline.json.", finishReason: "stop", toolCalls: [] };
      }
      return { content: "artifact source authored", finishReason: "stop", toolCalls: [] };
    },
  };
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["computer_read_file", "computer_write_file", "verify_artifact_acceptance"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Produce an artifact.",
    input: "make deck",
    model,
    tools: new ToolRegistry([readTool, writeTool, verifyTool]),
    grant,
    maxSteps: 10,
    convergenceGraceSteps: 0,
    progressPolicy: artifactProgressPolicyForTest(["artifact_path", "artifact_acceptance"], [{ id: "artifact", kind: "code", format: "json", terminalRequired: true }]),
    stepExecutionStrategy: createStepExecutionStrategyProfile("full-catalog"),
    shouldConvergeAfterToolStep: (context) => ({
      converge: context.toolEvidence.some((item) => item.toolName === "verify_artifact_acceptance" && !item.isError),
      reason: "artifact_acceptance_observed",
    }),
    emit: (event) => { events.push(event); },
    evaluateCandidate: async (candidate) => ({
      approved: candidate.output.includes("Done and verified")
        && candidate.toolEvidence.some((item) => item.toolName === "verify_artifact_acceptance" && !item.isError),
      feedback: "",
    }),
  });

  assert.equal(result.output, "Done and verified for the current step.\nArtifact: outline.json.");
  assert.deepEqual(executions.map((entry) => entry.split(":", 1)[0]), ["read", "read", "read", "read", "write", "verify"]);
  assert.equal(events.some((event) =>
    event.type === "tool.rejected" && event.data.toolCallId === "read-4"
  ), false);
  assert.equal(events.filter((event) => event.type === "loop.limit_exceeded").length, 0);
});

test("artifact progress policy advises verification after artifact evidence without vetoing a read", async () => {
  const executions: string[] = [];
  let calls = 0;
  const writeTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_artifact_write"), 
    name: "computer_write_file",
    description: "Write the artifact",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: false,
    parse: (value) => value,
    execute: async (_context, input) => {
      executions.push(`write:${JSON.stringify(input)}`);
      return JSON.stringify({
        path: "report.html",
        artifactReceipt: {
          schema: "agentloop.artifactReceipt/v1",
          artifact: { path: "report.html", kind: "html", bytes: 13 },
          evidenceKinds: {
            satisfied: ["artifact_path", "artifact_non_empty"],
            caveated: [],
            failed: [],
          },
        },
      });
    },
  };
  const readTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_file_read", "workspace_structured_artifact_read"), 
    name: "computer_read_file",
    description: "Read artifact",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async (_context, input) => {
      executions.push(`read:${JSON.stringify(input)}`);
      return "artifact contents";
    },
  };
  const verifyTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("artifact_acceptance"), 
    name: "verify_artifact_acceptance",
    description: "Verify artifact acceptance",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async (_context, input) => {
      executions.push(`verify:${JSON.stringify(input)}`);
      return JSON.stringify({
        schema: "agentloop.artifactAcceptance/v1",
        artifact: { path: "report.html", kind: "html", bytes: 13 },
        verdict: "accepted",
        evidenceKinds: {
          satisfied: ["artifact_acceptance", "artifact_openable", "format_matches_request"],
          caveated: [],
          failed: [],
        },
      });
    },
  };
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async (request) => {
      calls += 1;
      if (calls === 1) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{
            id: "write-report",
            name: "computer_write_file",
            arguments: { path: "report.html", content: "<html></html>" },
          }],
        };
      }
      if (calls === 2) {
        assert.equal(request.tools.some((tool) => tool.name === "computer_write_file"), true);
        return { content: "report.html accepted", finishReason: "stop", toolCalls: [] };
      }
      throw new Error(`unexpected model call ${calls}`);
    },
  };
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["computer_write_file", "computer_read_file", "verify_artifact_acceptance"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Produce and verify an artifact.",
    input: "make report",
    model,
    tools: new ToolRegistry([writeTool, readTool, verifyTool]),
    grant,
    maxSteps: 4,
    convergenceGraceSteps: 0,
    progressPolicy: artifactProgressPolicyForTest(["artifact_path", "artifact_acceptance"], [{ id: "artifact", kind: "html", format: "html", terminalRequired: true }]),
    shouldConvergeAfterToolStep: (context) => ({
      converge: context.toolEvidence.some((item) => item.toolName === "verify_artifact_acceptance" && !item.isError),
      reason: "artifact_acceptance_observed",
    }),
    emit: (event) => { events.push(event); },
  });

  assert.equal(result.output, "report.html accepted");
  assert.deepEqual(executions.map((entry) => entry.split(":", 1)[0]), ["write", "verify"]);
  assert.equal(events.some((event) => event.type === "runtime.artifact_acceptance.scheduled"), true);
  assert.equal(events.filter((event) => event.type === "loop.limit_exceeded").length, 0);
});

test("artifact execution keeps multi-tool provider choice auto while Runtime evidence is missing", async () => {
  const executions: string[] = [];
  let calls = 0;
  const writeTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_artifact_write"), 
    name: "computer_write_file",
    description: "Write the artifact",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: false,
    parse: (value) => value,
    execute: async (_context, input) => {
      executions.push(`write:${JSON.stringify(input)}`);
      return JSON.stringify({
        path: "poster.png",
        artifactReceipt: {
          artifact: { path: "poster.png", artifactKind: "image", bytes: 128 },
          evidenceKinds: { satisfied: ["artifact_path", "artifact_non_empty", "format_matches_request"] },
        },
      });
    },
  };
  const verifyTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("artifact_acceptance"), 
    name: "verify_artifact_acceptance",
    description: "Verify artifact acceptance",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async (_context, input) => {
      executions.push(`verify:${JSON.stringify(input)}`);
      return JSON.stringify({
        schema: "agentloop.artifactAcceptance/v1",
        artifact: { path: "poster.png", kind: "image", bytes: 128 },
        verdict: "accepted",
        evidenceKinds: {
          satisfied: ["artifact_acceptance", "artifact_openable", "format_matches_request"],
          caveated: [],
          failed: [],
        },
      });
    },
  };
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async (request) => {
      calls += 1;
      if (calls === 1) {
        assert.equal(request.toolChoice, "auto");
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "write-poster", name: "computer_write_file", arguments: { path: "poster.png" } }],
        };
      }
      if (calls === 2) {
        assert.equal(request.toolChoice, "auto");
        assert.ok(request.tools.length > 0);
        return { content: "Done and verified for the current step.\nArtifact: poster.png.", finishReason: "stop", toolCalls: [] };
      }
      throw new Error(`unexpected model call ${calls}`);
    },
  };
  const grant = makeGrant(["computer_write_file", "verify_artifact_acceptance"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Produce and verify an image artifact.",
    input: "create poster",
    model,
    tools: new ToolRegistry([writeTool, verifyTool]),
    grant,
    maxSteps: 4,
    convergenceGraceSteps: 0,
    progressPolicy: artifactProgressPolicyForTest(["artifact_path", "artifact_non_empty", "artifact_acceptance", "format_matches_request"], [{ id: "artifact", kind: "image", terminalRequired: true }]),
    shouldConvergeAfterToolStep: (context) => ({
      converge: context.toolEvidence.some((item) => item.toolName === "verify_artifact_acceptance" && !item.isError),
      reason: "artifact_acceptance_observed",
    }),
  });

  assert.equal(result.output, "Done and verified for the current step.\nArtifact: poster.png.");
  assert.deepEqual(executions.map((entry) => entry.split(":", 1)[0]), ["write", "verify"]);
});

test("artifact progress policy treats generated build scripts as source until a deliverable exists", async () => {
  const executions: string[] = [];
  let calls = 0;
  const writeTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_artifact_write"), 
    name: "computer_write_file",
    description: "Write generated files",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: false,
    parse: (value) => value,
    execute: async (_context, input) => {
      executions.push(`write:${JSON.stringify(input)}`);
      return JSON.stringify({
        path: "build_html_from_markdown.py",
        artifactReceipt: {
          schema: "agentloop.artifactReceipt/v1",
          artifact: { path: "build_html_from_markdown.py", bytes: 120, sha256: "script-hash" },
          evidenceKinds: {
            satisfied: ["artifact_path", "artifact_non_empty"],
            caveated: [],
            failed: [],
          },
        },
      });
    },
  };
  const readTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_file_read", "workspace_structured_artifact_read"), 
    name: "computer_read_file",
    description: "Read generated source",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async (_context, input) => {
      executions.push(`read:${JSON.stringify(input)}`);
      return "source";
    },
  };
  const runTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_command_computation", "skill_local_script_execution", "workspace_artifact_write"), 
    name: "computer_run_command",
    description: "Run build command",
    inputSchema: { type: "object" },
    executionMode: "exclusive",
    replaySafe: false,
    parse: (value) => value,
    execute: async (_context, input) => {
      executions.push(`run:${JSON.stringify(input)}`);
      return JSON.stringify({
        exitCode: 0,
        stdout: "report.html\n",
        artifactReceipt: {
          schema: "agentloop.artifactReceipt/v1",
          artifact: { path: "report.html", kind: "html", bytes: 240, sha256: "html-hash" },
          evidenceKinds: {
            satisfied: ["artifact_path", "artifact_non_empty"],
            caveated: [],
            failed: [],
          },
        },
      });
    },
  };
  const verifyTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("artifact_acceptance"), 
    name: "verify_artifact_acceptance",
    description: "Verify the final artifact",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async (_context, input) => {
      executions.push(`verify:${JSON.stringify(input)}`);
      return JSON.stringify({
        artifactPath: "report.html",
        verdict: "accepted",
        evidenceKinds: {
          satisfied: ["artifact_acceptance", "artifact_openable", "format_matches_request"],
          caveated: [],
          failed: [],
        },
      });
    },
  };
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async (request) => {
      calls += 1;
      if (calls === 1) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{
            id: "write-script",
            name: "computer_write_file",
            arguments: { path: "build_html_from_markdown.py", content: "print('report.html')" },
          }],
        };
      }
      if (calls === 2) {
        const semanticState = runtimeStepSemanticState(request.runtimeContext?.content ?? "");
        assert.equal(Object.hasOwn(semanticState!, "nextAction"), false);
        assert.deepEqual(semanticState.knownArtifacts, []);
        assert.deepEqual(semanticState.processArtifacts.map((artifact) => artifact.path), ["build_html_from_markdown.py"]);
        assert.ok(request.tools.some(tool => tool.name === "computer_run_command"));
        assert.doesNotMatch(request.runtimeContext?.content ?? "", /Process artifacts already exist/);
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{
            id: "reread-script",
            name: "computer_read_file",
            arguments: { path: "build_html_from_markdown.py" },
          }],
        };
      }
      if (calls === 3) {
        assert.doesNotMatch(request.runtimeContext?.content ?? "", /runtime_artifact_source_production_hint/);
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{
            id: "run-build",
            name: "computer_run_command",
            arguments: { command: "python3 build_html_from_markdown.py" },
          }],
        };
      }
      if (calls === 4) {
        const semanticState = runtimeStepSemanticState(request.runtimeContext?.content ?? "");
        assert.equal(semanticState.workProduct.status, "deliverable_available");
        assert.deepEqual(semanticState.knownArtifacts.map((artifact) => artifact.path), ["report.html"]);
        return { content: "report.html accepted", finishReason: "stop", toolCalls: [] };
      }
      return { content: "report.html accepted", finishReason: "stop", toolCalls: [] };
    },
  };
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["computer_write_file", "computer_read_file", "computer_run_command", "verify_artifact_acceptance"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Produce and verify an HTML artifact.",
    input: "convert markdown to html",
    model,
    tools: new ToolRegistry([writeTool, readTool, runTool, verifyTool]),
    grant,
    maxSteps: 6,
    convergenceGraceSteps: 0,
    progressPolicy: artifactProgressPolicyForTest(["artifact_path", "artifact_non_empty", "artifact_acceptance", "format_matches_request"], [{ id: "artifact", kind: "html", format: "html", terminalRequired: true }]),
    shouldConvergeAfterToolStep: (context) => ({
      converge: context.toolEvidence.some((item) => item.toolName === "verify_artifact_acceptance" && !item.isError),
      reason: "artifact_acceptance_observed",
    }),
    emit: (event) => { events.push(event); },
  });

  assert.equal(result.output, "report.html accepted");
  assert.deepEqual(executions.map((entry) => entry.split(":", 1)[0]), ["write", "read", "run", "verify"]);
  assert.equal(events.some((event) =>
    event.type === "tool.rejected" && event.data.toolCallId === "reread-script"
  ), false);
  assert.equal(events.filter((event) => event.type === "loop.limit_exceeded").length, 0);
});

test("artifact progress policy treats mismatched typed intermediates as source until the requested artifact kind exists", async () => {
  const executions: string[] = [];
  let calls = 0;
  const writeTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_artifact_write"), 
    name: "computer_write_file",
    description: "Write generated files",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: false,
    parse: (value) => value,
    execute: async (_context, input) => {
      const path = String((input as { path: string }).path);
      executions.push(`write:${path}`);
      return JSON.stringify({
        path,
        artifactReceipt: {
          schema: "agentloop.artifactReceipt/v1",
          artifact: { path, bytes: 120, sha256: `${path}-hash` },
          evidenceKinds: {
            satisfied: ["artifact_path", "artifact_non_empty"],
            caveated: [],
            failed: [],
          },
        },
      });
    },
  };
  const readJsonTool: RuntimeTool<unknown> = {
    name: "computer_read_json",
    description: "Read intermediate spec",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async (_context, input) => {
      executions.push(`read-json:${JSON.stringify(input)}`);
      return JSON.stringify({ ok: true });
    },
  };
  const runTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_command_computation", "skill_local_script_execution", "workspace_artifact_write"), 
    name: "computer_run_command",
    description: "Render requested image",
    inputSchema: { type: "object" },
    executionMode: "exclusive",
    replaySafe: false,
    parse: (value) => value,
    execute: async (_context, input) => {
      executions.push(`run:${JSON.stringify(input)}`);
      return JSON.stringify({
        exitCode: 0,
        stdout: "poster.png\n",
        artifactReceipt: {
          schema: "agentloop.artifactReceipt/v1",
          artifact: { path: "poster.png", bytes: 240, sha256: "poster-hash" },
          evidenceKinds: {
            satisfied: ["artifact_path", "artifact_non_empty"],
            caveated: [],
            failed: [],
          },
        },
      });
    },
  };
  const verifyTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("artifact_acceptance"), 
    name: "verify_artifact_acceptance",
    description: "Verify the requested image",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async (_context, input) => {
      executions.push(`verify:${JSON.stringify(input)}`);
      return JSON.stringify({
        artifactPath: "poster.png",
        verdict: "accepted",
        evidenceKinds: {
          satisfied: ["artifact_acceptance", "artifact_openable", "format_matches_request"],
          caveated: [],
          failed: [],
        },
      });
    },
  };
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async (request) => {
      calls += 1;
      if (calls === 1) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [
            {
              id: "write-philosophy",
              name: "computer_write_file",
              arguments: { path: "design-philosophy.md", content: "# direction" },
            },
            {
              id: "write-spec",
              name: "computer_write_file",
              arguments: { path: "poster-spec.json", content: "{\"title\":\"National Day\"}" },
            },
          ],
        };
      }
      if (calls === 2) {
        const semanticState = runtimeStepSemanticState(request.runtimeContext?.content ?? "");
        assert.equal(Object.hasOwn(semanticState!, "nextAction"), false);
        assert.deepEqual(semanticState.knownArtifacts, []);
        assert.deepEqual(semanticState.processArtifacts.map((artifact) => artifact.path), [
          "design-philosophy.md",
          "poster-spec.json",
        ]);
        assert.ok(request.tools.some(tool => tool.name === "computer_run_command"));
        assert.doesNotMatch(request.runtimeContext?.content ?? "", /Process artifacts already exist/);
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "reread-spec", name: "computer_read_json", arguments: { path: "poster-spec.json" } }],
        };
      }
      if (calls === 3) {
        assert.doesNotMatch(request.runtimeContext?.content ?? "", /runtime_artifact_source_production_hint/);
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [
            {
              id: "rewrite-philosophy",
              name: "computer_write_file",
              arguments: { path: "design-philosophy.md", content: "# revised direction", mode: "overwrite" },
            },
            {
              id: "rewrite-spec",
              name: "computer_write_file",
              arguments: { path: "poster-spec.json", content: "{\"title\":\"Revised National Day\"}", mode: "overwrite" },
            },
          ],
        };
      }
      if (calls === 4) {
        const semanticState = runtimeStepSemanticState(request.runtimeContext?.content ?? "");
        assert.equal(Object.hasOwn(semanticState!, "nextAction"), false);
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "render-poster", name: "computer_run_command", arguments: { command: "render poster-spec.json" } }],
        };
      }
      if (calls === 5) {
        const semanticState = runtimeStepSemanticState(request.runtimeContext?.content ?? "");
        assert.equal(semanticState.workProduct.status, "deliverable_available");
        assert.deepEqual(semanticState.knownArtifacts.map((artifact) => artifact.path), ["poster.png"]);
        return { content: "poster.png accepted", finishReason: "stop", toolCalls: [] };
      }
      return { content: "poster.png accepted", finishReason: "stop", toolCalls: [] };
    },
  };
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["computer_write_file", "computer_read_json", "computer_run_command", "verify_artifact_acceptance"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Produce and verify an image artifact.",
    input: "create a poster image",
    model,
    tools: new ToolRegistry([writeTool, readJsonTool, runTool, verifyTool]),
    grant,
    maxSteps: 7,
    convergenceGraceSteps: 0,
    progressPolicy: artifactProgressPolicyForTest(["artifact_path", "artifact_non_empty", "artifact_acceptance", "format_matches_request"], [{ id: "artifact", kind: "image", terminalRequired: true }]),
    shouldConvergeAfterToolStep: (context) => ({
      converge: context.toolEvidence.some((item) => item.toolName === "verify_artifact_acceptance" && !item.isError),
      reason: "artifact_acceptance_observed",
    }),
    emit: (event) => { events.push(event); },
  });

  assert.equal(result.output, "poster.png accepted");
  assert.deepEqual(executions.map((entry) => entry.split(":", 1)[0]), [
    "write",
    "write",
    "read-json",
    "write",
    "write",
    "run",
    "verify",
  ]);
  assert.equal(events.some((event) =>
    event.type === "tool.rejected" && event.data.toolCallId === "reread-spec"
  ), false);
  assert.equal(events.some((event) =>
    (event.type === "tool.effect_pending" || event.type === "tool.dispatched" || event.type === "tool.completed")
    && event.data.toolCallId === "rewrite-spec"
  ), true);
  assert.equal(events.filter((event) => event.type === "loop.limit_exceeded").length, 0);
});

test("artifact progress policy treats DOC and DOCX receipts as the same Word deliverable family", () => {
  const evidenceFor = (path: string, artifactKind?: string) => [{
    toolCallId: `write-${path}`,
    toolName: "computer_write_file",
    isError: false,
    result: JSON.stringify({
      path,
      artifactReceipt: {
        schema: "agentloop.artifactReceipt/v1",
        artifact: { path, bytes: 512, sha256: `${path}-hash`, ...(artifactKind === undefined ? {} : { artifactKind }) },
        evidenceKinds: {
          satisfied: ["artifact_path", "artifact_non_empty"],
          caveated: [],
          failed: [],
        },
      },
    }),
  }];

  const wordPolicy = artifactProgressPolicyForTest(["artifact_path", "artifact_non_empty", "artifact_acceptance", "format_matches_request"], [{ id: "artifact", kind: "word", terminalRequired: true }]);
  const documentPolicy = artifactProgressPolicyForTest(["artifact_path", "artifact_non_empty", "artifact_acceptance", "format_matches_request"], [{ id: "artifact", kind: "document", terminalRequired: true }]);

  const legacyAsWord = deriveRuntimeStepEvidenceState({ policy: wordPolicy, evidence: evidenceFor("legacy.doc") });
  const modernAsWord = deriveRuntimeStepEvidenceState({ policy: wordPolicy, evidence: evidenceFor("modern.docx") });
  const legacyAsDocument = deriveRuntimeStepEvidenceState({ policy: documentPolicy, evidence: evidenceFor("legacy.doc", "doc") });
  const modernAsDocument = deriveRuntimeStepEvidenceState({ policy: documentPolicy, evidence: evidenceFor("modern.docx", "docx") });

  for (const state of [legacyAsWord, modernAsWord, legacyAsDocument, modernAsDocument]) {
    assert.equal(state?.workProduct.status, "deliverable_available");
    assert.equal(requiresArtifactCheck(state!), true);
    assert.equal(state?.workProduct.deliverableArtifacts.length, 1);
    assert.equal(state?.workProduct.processArtifacts.length, 0);
  }
});

test("artifact progress policy keeps a converted mismatched format out of automatic acceptance", () => {
  const policy = artifactProgressPolicyForTest(["artifact_path", "artifact_non_empty", "artifact_acceptance", "format_matches_request"], [{ id: "artifact", kind: "html", terminalRequired: true }]);
  const state = deriveRuntimeStepEvidenceState({
    policy,
    evidence: [{
      toolCallId: "convert-docx-to-markdown",
      toolName: "convert_artifact",
      isError: false,
      result: JSON.stringify({
        schema: "agentloop.artifactConversion/v1",
        output: { path: "risk-report/report-source.md", format: "markdown" },
        artifactReceipt: {
          schema: "agentloop.artifactReceipt/v1",
          artifact: {
            path: "risk-report/report-source.md",
            artifactKind: "markdown",
            acceptanceProfile: "markdown",
            bytes: 9_933,
            sha256: "markdown-hash",
          },
          evidenceKinds: { satisfied: ["artifact_path", "artifact_non_empty", "format_matches_request"], caveated: [], failed: [] },
        },
      }),
    }],
  });

  assert.equal(state?.workProduct.status, "process_artifact_available");
  assert.deepEqual(state?.workProduct.deliverableArtifacts, []);
  assert.deepEqual(state?.workProduct.processArtifacts.map((artifact) => artifact.path), ["risk-report/report-source.md"]);
  assert.equal(requiresArtifactCheck(state!), false);
});

test("artifact progress policy treats requested source code as the deliverable instead of an intermediate", () => {
  const policy = artifactProgressPolicyForTest(["artifact_path", "artifact_non_empty", "artifact_acceptance", "format_matches_request"], [{ id: "artifact", kind: "code", terminalRequired: true }]);
  const state = deriveRuntimeStepEvidenceState({
    policy,
    evidence: [{
      toolCallId: "write-player",
      toolName: "computer_write_file",
      isError: false,
      operationStatus: "succeeded",
      result: JSON.stringify({
        path: "play_wanfeng.py",
        bytes: 12_528,
        sha256: "python-source-hash",
        artifactReceipt: {
          schema: "agentloop.artifactReceipt/v1",
          artifact: { path: "play_wanfeng.py", bytes: 12_528, sha256: "python-source-hash" },
          evidenceKinds: { satisfied: ["artifact_path", "artifact_non_empty"], caveated: [], failed: [] },
        },
      }),
    }],
  });

  assert.equal(state?.workProduct.status, "deliverable_available");
  assert.deepEqual(state?.workProduct.deliverableArtifacts.map((artifact) => artifact.path), ["play_wanfeng.py"]);
  assert.deepEqual(state?.workProduct.processArtifacts, []);
  assert.equal(requiresArtifactCheck(state!), true);
});

test("artifact progress policy never accepts a generator script for a requested audio deliverable", () => {
  const policy = artifactProgressPolicyForTest(["artifact_path", "artifact_non_empty", "artifact_acceptance", "format_matches_request"], [{ id: "artifact", kind: "audio", terminalRequired: true }]);
  const state = deriveRuntimeStepEvidenceState({
    policy,
    evidence: [{
      toolCallId: "repair-audio-generator",
      toolName: "computer_patch_file",
      isError: false,
      operationStatus: "succeeded",
      result: JSON.stringify({
        path: "southern_station_player.py",
        bytes: 14_457,
        sha256: "repaired-source-hash",
        artifactReceipt: {
          schema: "agentloop.artifactReceipt/v1",
          artifact: { path: "southern_station_player.py", artifactKind: "code", bytes: 14_457, sha256: "repaired-source-hash" },
          evidenceKinds: { satisfied: ["artifact_path", "artifact_non_empty", "format_matches_request"], caveated: [], failed: [] },
        },
      }),
    }],
  });

  assert.equal(state?.workProduct.status, "process_artifact_available");
  assert.deepEqual(state?.workProduct.deliverableArtifacts, []);
  assert.deepEqual(state?.workProduct.processArtifacts.map((artifact) => artifact.path), ["southern_station_player.py"]);
  assert.equal(requiresArtifactCheck(state!), false);
});

test("artifact progress policy does not bind a mismatched acceptance receipt to requested code", () => {
  const policy = artifactProgressPolicyForTest(["artifact_path", "artifact_non_empty", "artifact_acceptance", "artifact_openable", "format_matches_request"], [{ id: "artifact", kind: "code", terminalRequired: true }]);
  const state = deriveRuntimeStepEvidenceState({
    policy,
    evidence: [{
      toolCallId: "write-player",
      toolName: "computer_write_file",
      isError: false,
      operationStatus: "succeeded",
      result: JSON.stringify({
        path: "play_wanfeng.py",
        bytes: 12_528,
        sha256: "python-source-hash",
        artifactReceipt: {
          schema: "agentloop.artifactReceipt/v1",
          artifact: { path: "play_wanfeng.py", bytes: 12_528, sha256: "python-source-hash" },
          evidenceKinds: { satisfied: ["artifact_path", "artifact_non_empty"], caveated: [], failed: [] },
        },
      }),
    }, {
      toolCallId: "verify-html-wrapper",
      toolName: "verify_artifact_acceptance",
      isError: false,
      operationStatus: "succeeded",
      result: JSON.stringify({
        schema: "agentloop.artifactAcceptance/v1",
        artifact: { path: "wanfeng_player.html", kind: "html", bytes: 16_519, sha256: "html-hash" },
        verdict: "caveated",
        evidenceKinds: {
          satisfied: ["artifact_path", "artifact_non_empty", "artifact_acceptance", "artifact_openable", "format_matches_request"],
          caveated: ["artifact_acceptance"],
          failed: [],
        },
      }),
    }],
  });

  assert.equal(state?.workProduct.status, "deliverable_available");
  assert.deepEqual(state?.workProduct.deliverableArtifacts.map((artifact) => artifact.path), ["play_wanfeng.py"]);
  assert.deepEqual(state?.missingRequiredEvidenceKinds, ["artifact_acceptance", "artifact_openable", "format_matches_request"]);
  assert.equal(requiresArtifactCheck(state!), true);
});

test("failed setup does not divert requested code from automatic acceptance", async () => {
  let modelCalls = 0;
  let verifyInput: unknown;
  const runTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_command_computation", "skill_local_script_execution", "workspace_artifact_write"), 
    name: "computer_run_command",
    description: "Run package setup",
    inputSchema: { type: "object" },
    executionMode: "exclusive",
    replaySafe: false,
    parse: (value) => value,
    execute: async () => ({ exitCode: 1, stderr: "EACCES: read-only skill package", fileChanges: [] }),
  };
  const writeTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_artifact_write"), 
    name: "computer_write_file",
    description: "Write requested program",
    inputSchema: { type: "object" },
    executionMode: "exclusive",
    replaySafe: false,
    parse: (value) => value,
    execute: async () => ({
      path: "play_wanfeng.py",
      bytes: 12_528,
      sha256: "python-source-hash",
      artifactReceipt: {
        schema: "agentloop.artifactReceipt/v1",
        artifact: { path: "play_wanfeng.py", bytes: 12_528, sha256: "python-source-hash" },
        evidenceKinds: { satisfied: ["artifact_path", "artifact_non_empty"], caveated: [], failed: [] },
      },
    }),
  };
  const verifyTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("artifact_acceptance"), 
    name: "verify_artifact_acceptance",
    description: "Verify requested program",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async (_context, input) => {
      verifyInput = input;
      return {
        schema: "agentloop.artifactAcceptance/v1",
        artifact: { path: "play_wanfeng.py", kind: "code", bytes: 12_528, sha256: "python-source-hash" },
        verdict: "accepted",
        evidenceKinds: {
          satisfied: ["artifact_path", "artifact_non_empty", "artifact_acceptance", "artifact_openable", "format_matches_request"],
          caveated: [],
          failed: [],
        },
      };
    },
  };
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async (request) => {
      modelCalls += 1;
      if (modelCalls === 1) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "init-package", name: "computer_run_command", arguments: {} }],
        };
      }
      if (modelCalls === 2) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "write-player", name: "computer_write_file", arguments: { path: "play_wanfeng.py" } }],
        };
      }
      assert.ok(request.tools.length > 0);
      return { content: "play_wanfeng.py 已完成并通过验收。", finishReason: "stop", toolCalls: [] };
    },
  };
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["computer_run_command", "computer_write_file", "verify_artifact_acceptance"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Produce and verify the requested program.",
    input: "编写一个能播放《晚风渡口》的程序",
    model,
    tools: new ToolRegistry([runTool, writeTool, verifyTool]),
    grant,
    maxSteps: 8,
    progressPolicy: artifactProgressPolicyForTest(["artifact_path", "artifact_non_empty", "artifact_acceptance", "artifact_openable", "format_matches_request"], [{ id: "artifact", kind: "code", terminalRequired: true }]),
    emit: (event) => { events.push(event); },
    evaluateCandidate: async () => ({ approved: true, feedback: "" }),
  });

  assert.match(result.output, /play_wanfeng\.py/);
  assert.deepEqual(verifyInput, { artifactPath: "play_wanfeng.py" });
  assert.equal(modelCalls, 3);
  assert.equal(events.some((event) => event.type === "runtime.artifact_acceptance.scheduled"), true);
  assert.equal(events.some((event) => event.type === "candidate.evidence_completion_detected"), false);
});

test("artifact progress policy treats a successful PPTX acceptance receipt as the presentation deliverable", () => {
  const policy = artifactProgressPolicyForTest(["artifact_path", "artifact_non_empty", "artifact_acceptance", "artifact_openable", "format_matches_request"], [{ id: "artifact", kind: "presentation", terminalRequired: true }]);
  const state = deriveRuntimeStepEvidenceState({
    policy,
    evidence: [{
      toolCallId: "verify-deck",
      toolName: "verify_artifact_acceptance",
      isError: false,
      operationStatus: "succeeded",
      result: JSON.stringify({
        schema: "agentloop.artifactAcceptance/v1",
        artifact: {
          path: "山猪祭墟_游戏介绍.pptx",
          bytes: 147_306,
          sha256: "e5c1ffb4881828055398e981541dc70365b3d7c3fd836b97e5861469488777f0",
          kind: "pptx",
          profileId: "pptx",
        },
        verdict: "caveated",
        evidenceKinds: {
          satisfied: ["artifact_acceptance", "artifact_non_empty", "artifact_openable", "artifact_path", "format_matches_request"],
          caveated: ["artifact_acceptance", "explicit_caveats"],
          failed: [],
        },
        caveats: ["PPTX visual/application render acceptance is unavailable in this runtime."],
      }),
    }],
  });

  assert.equal(state?.workProduct.status, "accepted");
  assert.deepEqual(state?.missingToolEvidenceKinds, []);
  assert.deepEqual(state?.workProduct.deliverableArtifacts.map((artifact) => artifact.path), ["山猪祭墟_游戏介绍.pptx"]);
  assert.deepEqual(state?.workProduct.processArtifacts, []);
  assert.equal(Object.hasOwn(state!, "nextAction"), false);
});

test("a later hashless artifact write invalidates an earlier acceptance receipt", () => {
  const policy = artifactProgressPolicyForTest(["artifact_path", "artifact_non_empty", "artifact_acceptance", "artifact_openable", "format_matches_request"], [{ id: "artifact", kind: "html", format: "html", terminalRequired: true }]);
  const writeEvidence = (toolCallId: string, sha256?: string) => ({
    toolCallId,
    toolName: "computer_write_file",
    isError: false,
    operationStatus: "succeeded" as const,
    result: JSON.stringify({
      path: "report.html",
      bytes: 128,
      ...(sha256 === undefined ? {} : { sha256 }),
      artifactReceipt: {
        schema: "agentloop.artifactReceipt/v1",
        artifact: { path: "report.html", kind: "html", bytes: 128, ...(sha256 === undefined ? {} : { sha256 }) },
        evidenceKinds: { satisfied: ["artifact_path", "artifact_non_empty"], caveated: [], failed: [] },
      },
    }),
  });
  const acceptanceEvidence = {
    toolCallId: "verify-first",
    toolName: "verify_artifact_acceptance",
    isError: false,
    operationStatus: "succeeded" as const,
    result: JSON.stringify({
      schema: "agentloop.artifactAcceptance/v1",
      artifact: { path: "report.html", kind: "html", bytes: 128, sha256: "first-sha" },
      verdict: "accepted",
      evidenceKinds: {
        satisfied: ["artifact_path", "artifact_non_empty", "artifact_acceptance", "artifact_openable", "format_matches_request"],
        caveated: [],
        failed: [],
      },
    }),
  };
  const evidence = [
    writeEvidence("write-first", "first-sha"),
    acceptanceEvidence,
    writeEvidence("append-without-hash"),
  ];

  const staleState = deriveRuntimeStepEvidenceState({ policy, evidence });
  assert.equal(staleState?.workProduct.status, "deliverable_available");
  assert.deepEqual(staleState?.missingToolEvidenceKinds, [
    "artifact_acceptance",
    "artifact_openable",
    "format_matches_request",
  ]);

  const currentState = deriveRuntimeStepEvidenceState({
    policy,
    evidence: [...evidence, {
      ...acceptanceEvidence,
      toolCallId: "verify-current-without-hash",
      result: JSON.stringify({
        schema: "agentloop.artifactAcceptance/v1",
        artifact: { path: "report.html", kind: "html", bytes: 192 },
        verdict: "accepted",
        evidenceKinds: {
          satisfied: ["artifact_path", "artifact_non_empty", "artifact_acceptance", "artifact_openable", "format_matches_request"],
          caveated: [],
          failed: [],
        },
      }),
    }],
  });
  assert.equal(currentState?.workProduct.status, "accepted");
  assert.deepEqual(currentState?.missingToolEvidenceKinds, []);
});

test("agent loop rejects an HTML acceptance profile before it can self-validate a presentation target", async () => {
  let verificationExecutions = 0;
  let turns = 0;
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async () => {
      turns += 1;
      if (turns === 1) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{
            id: "verify-html-deck",
            name: "verify_artifact_acceptance",
            arguments: { artifactPath: "output/game-recommendations.html", profileId: "html_ppt" },
          }],
        };
      }
      return { content: "The requested PPTX still needs to be produced.", finishReason: "stop", toolCalls: [] };
    },
  };
  const verifyTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("artifact_acceptance"), 
    name: "verify_artifact_acceptance",
    description: "Verify artifact acceptance",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async () => {
      verificationExecutions += 1;
      return { schema: "agentloop.artifactAcceptance/v1" };
    },
  };
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["verify_artifact_acceptance"]);

  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Produce a PPTX presentation.",
    input: "生成游戏推荐 PPT",
    model,
    tools: new ToolRegistry([verifyTool]),
    grant,
    maxSteps: 3,
    progressPolicy: artifactProgressPolicyForTest(["artifact_path", "artifact_non_empty", "artifact_acceptance", "format_matches_request"], [{ id: "artifact", kind: "presentation", format: "pptx", terminalRequired: true }]),
    evaluateCandidate: async () => ({ approved: true, feedback: "" }),
    emit: (event) => { events.push(event); },
  });

  assert.equal(result.output, "The requested PPTX still needs to be produced.");
  assert.equal(verificationExecutions, 0);
  const rejected = events.find((event) => event.type === "tool.rejected");
  assert.match(rejected?.data.reason ?? "", /target mismatch.*html_ppt.*pptx/);
});

test("agent loop permits Markdown verification for its structured target alongside an XLSX target", async () => {
  let verificationExecutions = 0;
  let turns = 0;
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async () => {
      turns += 1;
      return turns === 1
        ? { content: "", finishReason: "tool_calls", toolCalls: [{ id: "verify-qc", name: "verify_artifact_acceptance", arguments: { artifactPath: "ods_report_qc.md", profileId: "markdown" } }] }
        : { content: "QC verification attempted.", finishReason: "stop", toolCalls: [] };
    },
  };
  const verifyTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("artifact_acceptance"), 
    name: "verify_artifact_acceptance",
    description: "Verify artifact acceptance",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async () => {
      verificationExecutions += 1;
      return { schema: "agentloop.artifactAcceptance/v1" };
    },
  };
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["verify_artifact_acceptance"]);
  await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Verify the QC report.",
    input: "验收 QC Markdown",
    model,
    tools: new ToolRegistry([verifyTool]),
    grant,
    maxSteps: 3,
    progressPolicy: artifactProgressPolicyForTest(["artifact_acceptance"], [
      { id: "qc-report", kind: "document", format: "markdown", terminalRequired: true },
      { id: "ods-workbook", kind: "spreadsheet", format: "xlsx", terminalRequired: true },
    ]),
    evaluateCandidate: async () => ({ approved: true, feedback: "" }),
    emit: (event) => { events.push(event); },
  });

  assert.equal(verificationExecutions, 1);
  assert.equal(events.some((event) => event.type === "tool.rejected"), false);
});

test("artifact progress policy allows diagnostic-driven intermediate source repair before rerender", async () => {
  const executions: string[] = [];
  let renderAttempts = 0;
  let calls = 0;
  const writeTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_artifact_write"), 
    name: "computer_write_file",
    description: "Write generated files",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: false,
    parse: (value) => value,
    execute: async (_context, input) => {
      executions.push(`write:${JSON.stringify(input)}`);
      return JSON.stringify({
        path: "poster-spec.json",
        artifactReceipt: {
          schema: "agentloop.artifactReceipt/v1",
          artifact: { path: "poster-spec.json", bytes: 120, sha256: "spec-hash" },
          evidenceKinds: {
            satisfied: ["artifact_path", "artifact_non_empty"],
            caveated: [],
            failed: [],
          },
        },
      });
    },
  };
  const runTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_command_computation", "skill_local_script_execution", "workspace_artifact_write"), 
    name: "computer_run_command",
    description: "Render requested image",
    inputSchema: { type: "object" },
    executionMode: "exclusive",
    replaySafe: false,
    parse: (value) => value,
    execute: async (_context, input) => {
      renderAttempts += 1;
      executions.push(`run:${JSON.stringify(input)}`);
      if (renderAttempts === 1) {
        return JSON.stringify({
          exitCode: 1,
          stdout: "",
          stderr: "Traceback (most recent call last):\n  File \"render_static_canvas.py\", line 103, in main\n    raise ValueError(\"output must be a relative workspace path\")\nValueError: output must be a relative workspace path\n",
          fileChanges: [],
        });
      }
      return JSON.stringify({
        exitCode: 0,
        stdout: "poster.png\n",
        artifactReceipt: {
          schema: "agentloop.artifactReceipt/v1",
          artifact: { path: "poster.png", bytes: 240, sha256: "poster-hash", artifactKind: "image" },
          evidenceKinds: {
            satisfied: ["artifact_path", "artifact_non_empty"],
            caveated: [],
            failed: [],
          },
        },
      });
    },
  };
  const verifyTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("artifact_acceptance"), 
    name: "verify_artifact_acceptance",
    description: "Verify the requested image",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async (_context, input) => {
      executions.push(`verify:${JSON.stringify(input)}`);
      return JSON.stringify({
        artifactPath: "poster.png",
        verdict: "accepted",
        evidenceKinds: {
          satisfied: ["artifact_acceptance", "artifact_openable", "format_matches_request"],
          caveated: [],
          failed: [],
        },
      });
    },
  };
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async (request) => {
      calls += 1;
      if (calls === 1) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{
            id: "write-absolute-spec",
            name: "computer_write_file",
            arguments: { path: "poster-spec.json", content: "{\"output\":\"/tmp/poster.png\"}" },
          }],
        };
      }
      if (calls === 2) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "render-absolute-spec", name: "computer_run_command", arguments: { command: "render poster-spec.json" } }],
        };
      }
      if (calls === 3) {
        assert.match(request.runtimeContext?.content ?? "", /"recentActionableDiagnostic":true/);
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{
            id: "rewrite-relative-spec",
            name: "computer_write_file",
            arguments: { path: "poster-spec.json", content: "{\"output\":\"poster.png\"}", mode: "overwrite" },
          }],
        };
      }
      if (calls === 4) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "rerender-relative-spec", name: "computer_run_command", arguments: { command: "render poster-spec.json" } }],
        };
      }
      if (calls === 5) {
        assert.ok(request.tools.length > 0);
        return { content: "poster.png accepted", finishReason: "stop", toolCalls: [] };
      }
      throw new Error(`unexpected model call ${calls}`);
    },
  };
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["computer_write_file", "computer_run_command", "verify_artifact_acceptance"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Produce and verify an image artifact.",
    input: "create a poster image",
    model,
    tools: new ToolRegistry([writeTool, runTool, verifyTool]),
    grant,
    maxSteps: 7,
    convergenceGraceSteps: 0,
    progressPolicy: artifactProgressPolicyForTest(["artifact_path", "artifact_non_empty", "artifact_acceptance", "format_matches_request"], [{ id: "artifact", kind: "image", terminalRequired: true }]),
    shouldConvergeAfterToolStep: (context) => ({
      converge: context.toolEvidence.some((item) => item.toolName === "verify_artifact_acceptance" && !item.isError),
      reason: "artifact_acceptance_observed",
    }),
    emit: (event) => { events.push(event); },
  });

  assert.equal(result.output, "poster.png accepted");
  assert.deepEqual(executions.map((entry) => entry.split(":", 1)[0]), ["write", "run", "write", "run", "verify"]);
  assert.equal(events.some((event) =>
    event.type === "tool.rejected" && event.data.toolCallId === "rewrite-relative-spec"
  ), false);
  assert.equal(renderAttempts, 2);
});

test("artifact progress policy does not require a semantic source receipt after process artifacts exist", async () => {
  const executions: string[] = [];
  let calls = 0;
  const writeTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_artifact_write"), 
    name: "computer_write_file",
    description: "Write generated files",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: false,
    parse: (value) => value,
    execute: async (_context, input) => {
      executions.push(`write:${JSON.stringify(input)}`);
      return JSON.stringify({
        path: "build-report.py",
        artifactReceipt: {
          schema: "agentloop.artifactReceipt/v1",
          artifact: { path: "build-report.py", bytes: 120, sha256: "script-hash" },
          evidenceKinds: {
            satisfied: ["artifact_path", "artifact_non_empty"],
            caveated: [],
            failed: [],
          },
        },
      });
    },
  };
  const readSourceTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("uploaded_source_read"), 
    name: "read_source",
    description: "Read required source evidence",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async (_context, input) => {
      executions.push(`read-source:${JSON.stringify(input)}`);
      return JSON.stringify({
        evidenceReceipt: {
          schema: "agentloop.toolEvidenceReceipt/v1",
          receiptId: "source-summary",
          sourceType: "test",
          facts: [{ kind: "source_summary", textPreview: "required source facts" }],
          caveats: [],
          evidenceKinds: {
            satisfied: ["source_summary"],
            caveated: [],
            failed: [],
          },
        },
      });
    },
  };
  const runTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_command_computation", "skill_local_script_execution", "workspace_artifact_write"), 
    name: "computer_run_command",
    description: "Build requested artifact",
    inputSchema: { type: "object" },
    executionMode: "exclusive",
    replaySafe: false,
    parse: (value) => value,
    execute: async (_context, input) => {
      executions.push(`run:${JSON.stringify(input)}`);
      return JSON.stringify({
        exitCode: 0,
        stdout: "report.html\n",
        artifactReceipt: {
          schema: "agentloop.artifactReceipt/v1",
          artifact: { path: "report.html", bytes: 240, sha256: "html-hash", artifactKind: "html" },
          evidenceKinds: {
            satisfied: ["artifact_path", "artifact_non_empty"],
            caveated: [],
            failed: [],
          },
        },
      });
    },
  };
  const verifyTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("artifact_acceptance"), 
    name: "verify_artifact_acceptance",
    description: "Verify the requested artifact",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async (_context, input) => {
      executions.push(`verify:${JSON.stringify(input)}`);
      return JSON.stringify({
        artifactPath: "report.html",
        verdict: "accepted",
        evidenceKinds: {
          satisfied: ["artifact_acceptance", "artifact_openable", "format_matches_request"],
          caveated: [],
          failed: [],
        },
      });
    },
  };
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async (request) => {
      calls += 1;
      if (calls === 1) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "write-builder", name: "computer_write_file", arguments: { path: "build-report.py", content: "print('report.html')" } }],
        };
      }
      if (calls === 2) {
        const semanticState = runtimeStepSemanticState(request.runtimeContext?.content ?? "");
        assert.equal(Object.hasOwn(semanticState!, "nextAction"), false);
        assert.deepEqual(semanticState.processArtifacts.map((artifact) => artifact.path), ["build-report.py"]);
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "build-report", name: "computer_run_command", arguments: { command: "python3 build-report.py" } }],
        };
      }
      if (calls === 3) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "verify-report", name: "verify_artifact_acceptance", arguments: { artifactPath: "report.html", artifactKind: "html" } }],
        };
      }
      return { content: "report.html accepted", finishReason: "stop", toolCalls: [] };
    },
  };
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["computer_write_file", "read_source", "computer_run_command", "verify_artifact_acceptance"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Use source evidence, then produce and verify an HTML artifact.",
    input: "read the source and create a report",
    model,
    tools: new ToolRegistry([writeTool, readSourceTool, runTool, verifyTool]),
    grant,
    maxSteps: 6,
    convergenceGraceSteps: 0,
    stepExecutionStrategy: createStepExecutionStrategyProfile("full-catalog"),
    progressPolicy: artifactProgressPolicyForTest(["source_summary", "artifact_path", "artifact_non_empty", "artifact_acceptance", "format_matches_request"], [{ id: "artifact", kind: "html", terminalRequired: true }]),
    shouldConvergeAfterToolStep: (context) => ({
      converge: context.toolEvidence.some((item) => item.toolName === "verify_artifact_acceptance" && !item.isError),
      reason: "artifact_acceptance_observed",
    }),
    emit: (event) => { events.push(event); },
  });

  assert.equal(result.output, "report.html accepted");
  assert.deepEqual(executions.map((entry) => entry.split(":", 1)[0]), ["write", "run", "verify"]);
});

test("artifact progress policy allows a targeted rebase read after patch precondition failure", async () => {
  const executions: string[] = [];
  let calls = 0;
  const writeTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_artifact_write"), 
    name: "computer_write_file",
    description: "Write generated files",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: false,
    parse: (value) => value,
    execute: async (_context, input) => {
      const path = String((input as { path: string }).path);
      executions.push(`write:${path}`);
      return JSON.stringify({
        path,
        artifactReceipt: {
          schema: "agentloop.artifactReceipt/v1",
          artifact: { path, bytes: 120, sha256: `${path}-hash`, artifactKind: "code" },
          evidenceKinds: {
            satisfied: ["artifact_path", "artifact_non_empty"],
            caveated: [],
            failed: [],
          },
        },
      });
    },
  };
  const patchTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_artifact_write"), 
    name: "computer_patch_file",
    description: "Patch generated source",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: false,
    parse: (value) => value,
    execute: async (_context, input) => {
      executions.push(`patch:${JSON.stringify(input)}`);
      throw new AppError(
        "CONFLICT",
        "Patch precondition failed: expectedLines do not match the current file at hunks[0]; reread the target before patching",
        409,
      );
    },
  };
  const readTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_file_read", "workspace_structured_artifact_read"), 
    name: "computer_read_file",
    description: "Read generated source",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async (_context, input) => {
      executions.push(`read:${JSON.stringify(input)}`);
      return JSON.stringify({ path: "poster-spec.json", content: "{\"texture\":0.18}", sha256: "current" });
    },
  };
  const runTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_command_computation", "skill_local_script_execution", "workspace_artifact_write"), 
    name: "computer_run_command",
    description: "Render requested image",
    inputSchema: { type: "object" },
    executionMode: "exclusive",
    replaySafe: false,
    parse: (value) => value,
    execute: async (_context, input) => {
      executions.push(`run:${JSON.stringify(input)}`);
      return JSON.stringify({
        exitCode: 0,
        stdout: "poster.png\n",
        artifactReceipt: {
          schema: "agentloop.artifactReceipt/v1",
          artifact: { path: "poster.png", bytes: 240, sha256: "poster-hash", artifactKind: "image" },
          evidenceKinds: {
            satisfied: ["artifact_path", "artifact_non_empty"],
            caveated: [],
            failed: [],
          },
        },
      });
    },
  };
  const verifyTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("artifact_acceptance"), 
    name: "verify_artifact_acceptance",
    description: "Verify the requested image",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async (_context, input) => {
      executions.push(`verify:${JSON.stringify(input)}`);
      return JSON.stringify({
        artifactPath: "poster.png",
        verdict: "accepted",
        evidenceKinds: {
          satisfied: ["artifact_acceptance", "artifact_openable", "format_matches_request"],
          caveated: [],
          failed: [],
        },
      });
    },
  };
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async (request) => {
      calls += 1;
      if (calls === 1) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "write-spec", name: "computer_write_file", arguments: { path: "poster-spec.json", content: "{\"texture\":0.18}" } }],
        };
      }
      if (calls === 2) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{
            id: "stale-patch",
            name: "computer_patch_file",
            arguments: {
              path: "poster-spec.json",
              hunks: [{ startLine: 1, expectedLines: ["{\"texture\":0.18}"], replacementLines: ["{\"texture\":0.2}"] }],
              baseRevisionId: "rev_00000000000000000000000000000000",
            },
          }],
        };
      }
      if (calls === 3) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "rebase-read", name: "computer_read_file", arguments: { path: "poster-spec.json", offset: 1, limit: 20 } }],
        };
      }
      if (calls === 4) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "rewrite-spec", name: "computer_write_file", arguments: { path: "poster-spec.json", content: "{\"texture\":0.2}", mode: "overwrite" } }],
        };
      }
      if (calls === 5) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "render-poster", name: "computer_run_command", arguments: { command: "render poster-spec.json" } }],
        };
      }
      if (calls === 6) {
        assert.ok(request.tools.length > 0);
        return { content: "poster.png accepted", finishReason: "stop", toolCalls: [] };
      }
      throw new Error(`unexpected model call ${calls}`);
    },
  };
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["computer_write_file", "computer_patch_file", "computer_read_file", "computer_run_command", "verify_artifact_acceptance"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Produce and verify an image artifact.",
    input: "create a poster image",
    model,
    tools: new ToolRegistry([writeTool, patchTool, readTool, runTool, verifyTool]),
    grant,
    maxSteps: 8,
    convergenceGraceSteps: 0,
    progressPolicy: artifactProgressPolicyForTest(["artifact_path", "artifact_non_empty", "artifact_acceptance", "format_matches_request"], [{ id: "artifact", kind: "image", terminalRequired: true }]),
    shouldConvergeAfterToolStep: (context) => ({
      converge: context.toolEvidence.some((item) => item.toolName === "verify_artifact_acceptance" && !item.isError),
      reason: "artifact_acceptance_observed",
    }),
    emit: (event) => { events.push(event); },
  });

  assert.equal(result.output, "poster.png accepted");
  assert.deepEqual(executions.map((entry) => entry.split(":", 1)[0]), ["write", "patch", "read", "write", "run", "verify"]);
  assert.equal(events.some((event) =>
    event.type === "tool.completed" && event.data.toolCallId === "rebase-read"
  ), true);
  assert.equal(events.some((event) =>
    event.type === "tool.rejected" && event.data.toolCallId === "rebase-read"
  ), false);
});

test("artifact diagnostics advise source repair without vetoing a targeted reread", async () => {
  const executions: string[] = [];
  let calls = 0;
  const runTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_command_computation", "skill_local_script_execution", "workspace_artifact_write"), 
    name: "computer_run_command",
    description: "Run validator",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async (_context, input) => {
      executions.push(`run:${JSON.stringify(input)}`);
      return JSON.stringify({
        exitCode: 0,
        stdout: "",
        stderr: "outline validation failed: Expected ',' or ']' after array element in JSON at position 10377 (line 324 column 13)",
        fileChanges: [],
      });
    },
  };
  const readTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_file_read", "workspace_structured_artifact_read"), 
    name: "computer_read_file",
    description: "Read source",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async (_context, input) => {
      executions.push(`read:${JSON.stringify(input)}`);
      return "line 324: \"避免\"度量为了度量\"";
    },
  };
  const writeTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_artifact_write"), 
    name: "computer_write_file",
    description: "Write repaired source",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: false,
    parse: (value) => value,
    execute: async (_context, input) => {
      executions.push(`write:${JSON.stringify(input)}`);
      return JSON.stringify({ path: "outline.json", fileChanges: [{ path: "outline.json", changeType: "modified" }] });
    },
  };
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async (request) => {
      calls += 1;
      if (calls === 1) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "validate-outline", name: "computer_run_command", arguments: { command: "validate" } }],
        };
      }
      if (calls === 2) {
        assert.match(request.runtimeContext?.content ?? "", /runtime_execution_feedback/);
        assert.match(request.runtimeContext?.content ?? "", /"recentActionableDiagnostic":true/);
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "read-error", name: "computer_read_file", arguments: { path: "outline.json", offset: 320, limit: 10 } }],
        };
      }
      if (calls === 3) {
        assert.ok(request.tools.some(tool => tool.name === "computer_write_file"));
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "write-repair", name: "computer_write_file", arguments: { path: "outline.json", content: "{\"slides\":[]}" } }],
        };
      }
      return { content: "source repaired", finishReason: "stop", toolCalls: [] };
    },
  };
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["computer_run_command", "computer_read_file", "computer_write_file"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Repair artifact source.",
    input: "fix outline",
    model,
    tools: new ToolRegistry([runTool, readTool, writeTool]),
    grant,
    maxSteps: 10,
    convergenceGraceSteps: 0,
    progressPolicy: artifactProgressPolicyForTest(["artifact_path", "artifact_acceptance"], [{ id: "artifact", kind: "code", format: "json", terminalRequired: true }]),
    emit: (event) => { events.push(event); },
  });

  assert.equal(result.output, "source repaired");
  assert.deepEqual(executions.map((entry) => entry.split(":", 1)[0]), ["run", "read", "write"]);
  assert.equal(events.some((event) =>
    event.type === "tool.rejected" && event.data.toolName === "computer_read_file"
  ), false);
  assert.equal(events.filter((event) => event.type === "loop.limit_exceeded").length, 0);
});

test("artifact diagnostics retain a read-only grace turn as advice after a concrete diagnostic", async () => {
  const executions: string[] = [];
  let calls = 0;
  const runTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_command_computation", "skill_local_script_execution", "workspace_artifact_write"), 
    name: "computer_run_command",
    description: "Run validator",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async (_context, input) => {
      executions.push(`run:${JSON.stringify(input)}`);
      return JSON.stringify({
        exitCode: 0,
        stdout: "",
        stderr: "outline validation failed: Expected ',' or ']' after array element in JSON at position 10377 (line 324 column 13)",
        fileChanges: [],
      });
    },
  };
  const readJsonTool: RuntimeTool<unknown> = {
    name: "computer_read_json",
    description: "Read structured artifact",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async (_context, input) => {
      executions.push(`read-json:${JSON.stringify(input)}`);
      return JSON.stringify({ path: "outline.json", data: [] });
    },
  };
  const writeTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_artifact_write"), 
    name: "computer_write_file",
    description: "Write repaired source",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: false,
    parse: (value) => value,
    execute: async (_context, input) => {
      executions.push(`write:${JSON.stringify(input)}`);
      return JSON.stringify({ path: "outline.json", fileChanges: [{ path: "outline.json", changeType: "modified" }] });
    },
  };
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async (request) => {
      calls += 1;
      if (calls === 1) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "validate-outline", name: "computer_run_command", arguments: { command: "validate" } }],
        };
      }
      if (calls === 2) {
        const runtimeContext = request.runtimeContext?.content ?? "";
        assert.match(runtimeContext, /runtime_execution_feedback/);
        assert.match(runtimeContext, /"recentActionableDiagnostic":true/);
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "read-json", name: "computer_read_json", arguments: { path: "outline.json" } }],
        };
      }
      if (calls === 3) {
        assert.ok(request.tools.some(tool => tool.name === "computer_write_file"));
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "write-repair", name: "computer_write_file", arguments: { path: "outline.json", content: "{\"slides\":[]}" } }],
        };
      }
      return { content: "source repaired", finishReason: "stop", toolCalls: [] };
    },
  };
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["computer_run_command", "computer_read_json", "computer_write_file"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Repair artifact source.",
    input: "fix outline",
    model,
    tools: new ToolRegistry([runTool, readJsonTool, writeTool]),
    grant,
    maxSteps: 5,
    convergenceGraceSteps: 0,
    progressPolicy: artifactProgressPolicyForTest(["artifact_path", "artifact_acceptance"], [{ id: "artifact", kind: "code", format: "json", terminalRequired: true }]),
    emit: (event) => { events.push(event); },
  });

  assert.equal(result.output, "source repaired");
  assert.deepEqual(executions.map((entry) => entry.split(":", 1)[0]), ["run", "read-json", "write"]);
  assert.equal(events.some((event) =>
    event.type === "tool.rejected" && event.data.toolCallId === "read-json"
  ), false);
  assert.equal(events.filter((event) => event.type === "loop.limit_exceeded").length, 0);
});

test("tool evidence can queue an early convergence turn before the hard limit", async () => {
  let executions = 0;
  const tool: RuntimeTool<unknown> = {
    name: "render",
    description: "Render the artifact",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async () => {
      executions += 1;
      return { path: "poster.png", status: "ready" };
    },
  };
  const model = new EarlyConvergenceModel();
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["render"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Render then submit a candidate.",
    input: "render",
    model,
    tools: new ToolRegistry([tool]),
    grant,
    maxSteps: 12,
    convergenceGraceSteps: 8,
    emit: (event) => { events.push(event); },
    shouldConvergeAfterToolStep: (context) => ({
      converge: context.toolEvidence.some((item) => item.toolName === "render" && item.result.includes("poster.png")),
      reason: "artifact_ready",
    }),
  });

  assert.equal(result.output, "poster artifact ready; evidence: render");
  assert.equal(executions, 1);
  assert.equal(model.calls, 2);
  assert.equal(events.filter((event) => event.type === "loop.convergence_queued").length, 1);
  const requested = events.find((event) => event.type === "loop.convergence_requested");
  assert.equal(requested?.data.reason, "artifact_ready");
  assert.equal(events.some((event) => event.type === "loop.limit_exceeded"), false);
});

test("next model turn receives explicit execution feedback for failures and file changes", async () => {
  let calls = 0;
  const events: RuntimeEvent[] = [];
  const tool: RuntimeTool<unknown> = {
    name: "run_step",
    description: "Run one scripted step",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async (_context, value) => {
      const action = (value as { action?: string }).action;
      if (action === "fail") {
        return {
          exitCode: 2,
          stdout: "",
          stderr: "No such file or directory: input.pdf",
          fileChanges: [],
        };
      }
      return {
        exitCode: 0,
        stdout: "Successfully exported 26 records to output.xlsx",
        stderr: "",
        fileChanges: [{ changeType: "created", path: "output.xlsx", bytes: 7364 }],
      };
    },
  };
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async (request) => {
      calls += 1;
      if (calls === 1) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "run-fail", name: "run_step", arguments: { action: "fail" } }],
        };
      }
      if (calls === 2) {
        const runtimeContext = request.runtimeContext?.content ?? "";
        assert.match(runtimeContext, /runtime_execution_feedback/);
        assert.match(runtimeContext, /failed toolCallId=run-fail tool=run_step/);
        assert.match(runtimeContext, /No such file or directory/);
        assert.match(runtimeContext, /"failedOperationCount":1/);
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "run-export", name: "run_step", arguments: { action: "export" } }],
        };
      }
      const runtimeContext = request.runtimeContext?.content ?? "";
      assert.match(runtimeContext, /runtime_execution_feedback/);
      assert.match(runtimeContext, /succeeded toolCallId=run-export tool=run_step/);
      assert.match(runtimeContext, /fileChanges=created:output\.xlsx/);
      assert.match(runtimeContext, /Successfully exported 26 records/);
      return { content: "output.xlsx is ready", finishReason: "stop", toolCalls: [] };
    },
  };
  const grant = makeGrant(["run_step"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Run until the artifact is ready.",
    input: "export",
    model,
    tools: new ToolRegistry([tool]),
    grant,
    maxSteps: 4,
    emit: (event) => { events.push(event); },
  });

  assert.equal(result.output, "output.xlsx is ready");
  assert.equal(calls, 3);
  const failedEvidence = result.toolEvidence.find((item) => item.toolCallId === "run-fail");
  assert.equal(failedEvidence?.invocationStatus, "completed");
  assert.equal(failedEvidence?.operationStatus, "failed");
  assert.equal(failedEvidence?.exitCode, 2);
  assert.equal(failedEvidence?.isError, true);
  assert.equal(failedEvidence?.failurePhase, "operation");
  const failedCompletion = events.find((event) =>
    event.type === "tool.completed" && event.data.toolCallId === "run-fail"
  );
  assert.equal(failedCompletion?.data.invocationStatus, "completed");
  assert.equal(failedCompletion?.data.operationStatus, "failed");
  assert.equal(failedCompletion?.data.exitCode, 2);
  assert.equal(failedCompletion?.data.isError, true);
});

test("repeated execution failures surface failure phases and a strategy switch directive", async () => {
  let calls = 0;
  const tool: RuntimeTool<unknown> = {
    name: "run_step",
    description: "Run one scripted step",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => {
      if (value === null || typeof value !== "object" || !("action" in value)) {
        throw new Error("action is required");
      }
      return value;
    },
    execute: async (_context, value) => {
      const action = (value as { action?: string }).action;
      if (action === "execute") {
        throw new AppError("TOOL_EXECUTION_ERROR", "spawn . EACCES", 409);
      }
      return {
        exitCode: 0,
        stdout: "ok",
        stderr: "",
        fileChanges: [],
      };
    },
  };
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async (request) => {
      calls += 1;
      if (calls === 1) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "run-prepare", name: "run_step", arguments: {} }],
        };
      }
      if (calls === 2) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "run-execute", name: "run_step", arguments: { action: "execute" } }],
        };
      }
      const runtimeContext = request.runtimeContext?.content ?? "";
      assert.match(runtimeContext, /runtime_execution_feedback/);
      assert.match(runtimeContext, /Recent failures by phase:/);
      assert.match(runtimeContext, /phase=prepare tool=run_step/);
      assert.match(runtimeContext, /phase=execute tool=run_step/);
      assert.match(runtimeContext, /switch subgoal or tool family/);
      return { content: "changed strategy", finishReason: "stop", toolCalls: [] };
    },
  };
  const grant = makeGrant(["run_step"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Run until the artifact is ready.",
    input: "export",
    model,
    tools: new ToolRegistry([tool]),
    grant,
    maxSteps: 4,
  });

  assert.equal(result.output, "changed strategy");
  assert.equal(calls, 3);
});

test("a looping model reaches the real hard limit when it repeats authorized tool calls", async () => {
  let executions = 0;
  const tool: RuntimeTool<unknown> = {
    name: "render",
    description: "Render the artifact",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async () => {
      executions += 1;
      return "rendered";
    },
  };
  const model = new LoopingGraceModel();
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["render"]);
  await assert.rejects(
    () => runAgentLoop({
      runId: grant.runId,
      systemPrompt: "Render the artifact.",
      input: "render",
      model,
      tools: new ToolRegistry([tool]),
      grant,
      maxSteps: 2,
      convergenceGraceSteps: 4,
      emit: (event) => { events.push(event); },
    }),
    (error: unknown) => error !== null
      && typeof error === "object"
      && "code" in error
      && (error as { code: unknown }).code === "RUN_LIMIT_EXCEEDED"
      && (error as unknown as { message: string }).message.includes("Run exceeded its 6-step limit"),
  );
  // All six authorized calls execute, including the final convergence turn;
  // repeated production calls do not receive an observer continuation.
  assert.equal(executions, 6);
  assert.equal(events.filter((event) => event.type === "loop.no_progress").length, 0);
  assert.equal(events.filter((event) => event.type === "loop.limit_exceeded").length, 1);
  const limitEvent = events.find((event) => event.type === "loop.limit_exceeded");
  assert.equal(limitEvent?.data.stalled, false);
});

test("a converged turn that emits an unexecuted tool invocation gets one candidate repair before assessment", async () => {
  let executions = 0;
  let assessments = 0;
  const tool: RuntimeTool<unknown> = {
    name: "render",
    description: "Render the artifact",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async () => {
      executions += 1;
      return "ok";
    },
  };
  const model = new ConvergedToolInvocationModel(
    undefined,
    "render step completed from canonical tool evidence: render returned ok.",
  );
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["render"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Render the artifact.",
    input: "render",
    model,
    tools: new ToolRegistry([tool]),
    grant,
    maxSteps: 2,
    emit: (event) => { events.push(event); },
    evaluateCandidate: async (context) => {
      assessments += 1;
      assert.doesNotMatch(context.output, /tool_calls|DSML|invoke/);
      return { approved: true, feedback: "" };
    },
  });
  assert.match(result.output, /render step completed/);
  assert.equal(executions, 1);
  assert.equal(assessments, 1);
  assert.equal(model.calls, 3);
  assert.equal(events.filter((event) => event.type === "candidate.rejected").length, 1);
  assert.equal(events.some((event) => event.type === "candidate.approved"), true);
  assert.equal(events.filter((event) => event.type === "loop.limit_exceeded").length, 0);
});

test("a converged Kimi-style text tool invocation gets one candidate repair before assessment", async () => {
  let executions = 0;
  let assessments = 0;
  const tool: RuntimeTool<unknown> = {
    name: "render",
    description: "Render the artifact",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async () => {
      executions += 1;
      return "ok";
    },
  };
  const model = new ConvergedToolInvocationModel(
    '我需要重新生成并验证海报。<|tool_calls_section_begin|><|tool_call_begin|>functions.verify_artifact_acceptance:1<|tool_call_argument_begin|>{"artifactPath":"poster_output.png"}<|tool_call_end|><|tool_calls_section_end|>',
    "海报验证步骤已根据现有工具证据完成：render 返回 ok。",
  );
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["render"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Verify the artifact.",
    input: "verify",
    model,
    tools: new ToolRegistry([tool]),
    grant,
    maxSteps: 2,
    emit: (event) => { events.push(event); },
    evaluateCandidate: async (context) => {
      assessments += 1;
      assert.doesNotMatch(context.output, /tool_calls_section|tool_call_begin|verify_artifact_acceptance/);
      return { approved: true, feedback: "" };
    },
  });
  assert.match(result.output, /海报验证步骤/);
  assert.equal(executions, 1);
  assert.equal(assessments, 1);
  assert.equal(model.calls, 3);
  assert.equal(events.filter((event) => event.type === "candidate.rejected").length, 1);
  assert.equal(events.some((event) => event.type === "candidate.approved"), true);
});

for (const textInvocation of [
  '我需要重新生成。<|tool_calls_section_begin|><|tool_call_begin|>functions.web_research:0<|tool_call_argument_begin|>{"query":"test"}<|tool_call_end|><|tool_calls_section_end|>',
  '<｜DSML｜ calls>\n<｜DSML｜ invoke name="computer_run_command">\n<｜DSML｜ parameter name="command">node</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n</｜DSML｜ calls>',
]) test("a no-tool candidate with embedded provider tool protocol is rejected before assessment", async () => {
  let assessments = 0;
  const events: RuntimeEvent[] = [];
  const grant = makeGrant([]);
  await assert.rejects(
    () => runAgentLoop({
      runId: grant.runId,
      systemPrompt: "Answer directly.",
      input: "regenerate the artifact",
      model: new TextToolInvocationOnlyModel(textInvocation),
      tools: new ToolRegistry([]),
      grant,
      maxSteps: 1,
      emit: (event) => { events.push(event); },
      evaluateCandidate: async () => {
        assessments += 1;
        return { approved: true, feedback: "never assessed" };
      },
    }),
    (error: unknown) => error !== null
      && typeof error === "object"
      && "code" in error
      && (error as { code: unknown }).code === "RUN_LIMIT_EXCEEDED",
  );
  assert.equal(assessments, 0);
  assert.equal(events.filter((event) => event.type === "candidate.rejected").length, 1);
  assert.equal(events.some((event) => event.type === "candidate.approved"), false);
});

test("a no-tool candidate with internal Runtime evidence markup is repaired before assessment", async () => {
  let assessments = 0;
  const events: RuntimeEvent[] = [];
  const grant = makeGrant([]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Answer directly.",
    input: "answer from evidence",
    model: new InternalEvidenceMarkupThenAnswerModel(),
    tools: new ToolRegistry([]),
    grant,
    maxSteps: 2,
    emit: (event) => { events.push(event); },
    evaluateCandidate: async (context) => {
      assessments += 1;
      assert.doesNotMatch(context.output, /runtime_evidence_record|agentloop\.runtimeEvidenceRecord/);
      return { approved: true, feedback: "" };
    },
  });

  assert.equal(result.output, "宝信软件董事长是夏雪松。");
  assert.equal(assessments, 1);
  assert.equal(events.filter((event) => event.type === "candidate.rejected").length, 1);
  assert.equal(events.some((event) => event.type === "candidate.approved"), true);
});

test("a no-tool candidate that echoes server evidence is rejected before assessment", async () => {
  let assessments = 0;
  const events: RuntimeEvent[] = [];
  const grant = makeGrant([]);
  await assert.rejects(
    () => runAgentLoop({
      runId: grant.runId,
      systemPrompt: "Answer directly.",
      input: "answer from evidence",
      model: new TextToolInvocationOnlyModel([
        "SERVER-PROVIDED EVIDENCE (use for reasoning; do not reproduce this envelope as the answer).",
        "kind: tool_result",
        '{"schema":"agentloop.serverEvidence/v1","kind":"tool_result","toolName":"webfetch"}',
        "END SERVER-PROVIDED EVIDENCE.",
      ].join("\n")),
      tools: new ToolRegistry([]),
      grant,
      maxSteps: 1,
      emit: (event) => { events.push(event); },
      evaluateCandidate: async () => {
        assessments += 1;
        return { approved: true, feedback: "must not assess server evidence" };
      },
    }),
    (error: unknown) => error instanceof AppError && error.code === "RUN_LIMIT_EXCEEDED",
  );

  assert.equal(assessments, 0);
  assert.equal(events.filter((event) => event.type === "candidate.rejected").length, 1);
});

test("a no-tool candidate with provider reasoning or presentation markup is rejected before assessment", async () => {
  for (const malformedCandidate of [
    "<think>Need one more source</think>",
    '<div class="toolResultsOverride" render="collapse"><span>Read the source</span></div>',
    '<current_turn_state source="server">{"schema":"agentloop.currentTurnState/v1","nextAction":"submit_completion_candidate","candidateReadiness":{"readyForAssessment":true}}</current_turn_state>',
    '{"schema":"agentloop.currentTurnState/v1","decisionWorkingSet":{"instruction":"private execution context"}}',
    '<plan_revision_decision>{"decision":"replace","addedSteps":[]}</plan_revision_decision>',
  ]) {
    let assessments = 0;
    const events: RuntimeEvent[] = [];
    const grant = makeGrant([]);
    await assert.rejects(
      () => runAgentLoop({
        runId: grant.runId,
        systemPrompt: "Answer directly.",
        input: "answer from evidence",
        model: new TextToolInvocationOnlyModel(malformedCandidate),
        tools: new ToolRegistry([]),
        grant,
        maxSteps: 1,
        emit: (event) => { events.push(event); },
        evaluateCandidate: async () => {
          assessments += 1;
          return { approved: true, feedback: "must not assess provider markup" };
        },
      }),
      (error: unknown) => error instanceof AppError && error.code === "RUN_LIMIT_EXCEEDED",
    );
    assert.equal(assessments, 0);
    assert.equal(events.filter((event) => event.type === "candidate.rejected").length, 1);
  }
});

test("current-turn state echo is rewritten before an automatic approver can commit it", async () => {
  const events: RuntimeEvent[] = [];
  const grant = makeGrant([]);
  let turns = 0;
  let assessments = 0;
  const result = await runAgentLoop({
    runId: grant.runId, systemPrompt: "Answer from existing evidence.", input: "把文件合并",
    grant, tools: new ToolRegistry([]), maxSteps: 2,
    emit: event => { events.push(event); },
    model: { limits: TEST_MODEL_LIMITS, complete: async request => {
      turns++;
      if (turns === 1) return { content: '<current_turn_state source="server">{"schema":"agentloop.currentTurnState/v1","nextAction":"submit_completion_candidate"}</current_turn_state>', toolCalls: [], finishReason: "stop" };
      assert.match(request.runtimeContext?.content ?? "", /internal Runtime evidence markup/);
      return { content: "已合并两份 PDF，共 4 页。", toolCalls: [], finishReason: "stop" };
    } },
    evaluateCandidate: async candidate => {
      assessments++;
      assert.equal(candidate.output, "已合并两份 PDF，共 4 页。");
      return { approved: true, feedback: "Automatically approved" };
    },
  });
  assert.equal(result.output, "已合并两份 PDF，共 4 页。");
  assert.equal(assessments, 1);
  assert.equal(events.filter(event => event.type === "candidate.rejected").length, 1);
});

test("an invalid final convergence candidate receives bounded repair grace before the Run limit", async () => {
  let calls = 0;
  let executions = 0;
  const tool: RuntimeTool<unknown> = {
    name: "read_evidence",
    description: "Read the already-authorized evidence",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async () => {
      executions += 1;
      return { priceRows: 21, tradingDays: 7 };
    },
  };
  const internalMarkup = [
    '<runtime_evidence_record source="server" kind="tool_call" encoding="json">',
    '{"schema":"agentloop.runtimeEvidenceRecord/v1","kind":"tool_call","toolCallId":"read-1","toolName":"read_evidence","arguments":{}}',
    "</runtime_evidence_record>",
  ].join("\n");
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async (request) => {
      calls += 1;
      if (calls === 1) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "read-1", name: "read_evidence", arguments: {} }],
        };
      }
      assert.ok(request.tools.length > 0);
      if (calls < 4) {
        return { content: internalMarkup, finishReason: "stop", toolCalls: [] };
      }
      assert.match(request.runtimeContext?.content ?? "", /internal Runtime evidence markup/);
      return {
        content: "已基于 21 条价格记录和 7 个交易日完成区间走势复核。",
        finishReason: "stop",
        toolCalls: [],
      };
    },
  };
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["read_evidence"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Analyze the price evidence.",
    input: "analyze",
    model,
    tools: new ToolRegistry([tool]),
    grant,
    maxSteps: 2,
    candidateRepairGraceSteps: 1,
    emit: (event) => { events.push(event); },
    evaluateCandidate: async (candidate) => {
      assert.doesNotMatch(candidate.output, /runtime_evidence_record/);
      return { approved: true, feedback: "" };
    },
  });

  assert.match(result.output, /21 条价格记录/);
  assert.equal(calls, 4);
  assert.equal(executions, 1);
  assert.equal(events.filter((event) => event.type === "candidate.rejected").length, 2);
  assert.equal(events.filter((event) => event.type === "loop.candidate_repair_grace_granted").length, 1);
  assert.equal(events.some((event) => event.type === "loop.limit_exceeded"), false);
});

test("convergence keeps tools available until every receipt-backed evidence obligation is satisfied", async () => {
  const events: RuntimeEvent[] = [];
  let extractCalls = 0;
  let aggregateCalls = 0;
  const extract: RuntimeTool<unknown> = {
    name: "extract_table",
    description: "Extract a durable task table",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async () => {
      extractCalls += 1;
      return {
        schema: "agentloop.visibleTableExtraction/v1",
        evidenceReceipt: {
          schema: "agentloop.toolEvidenceReceipt/v1",
          evidenceKinds: {
            satisfied: ["source_summary", "schema_summary", "record_counts", "structured_extraction_artifact"],
            caveated: [],
            failed: [],
          },
        },
      };
    },
  };
  const aggregate: RuntimeTool<unknown> = {
    name: "aggregate_table",
    description: "Aggregate extracted tasks by owner",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async () => {
      aggregateCalls += 1;
      return {
        schema: "agentloop.tableArtifactAggregation/v1",
        evidenceReceipt: {
          schema: "agentloop.toolEvidenceReceipt/v1",
          evidenceKinds: {
            satisfied: ["table_coverage"],
            caveated: [],
            failed: [],
          },
        },
      };
    },
  };
  let modelCalls = 0;
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async (request) => {
      modelCalls += 1;
      if (modelCalls === 1) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "extract-1", name: "extract_table", arguments: {} }],
        };
      }
      if (modelCalls === 2) {
        assert.equal(request.tools.some((tool) => tool.name === "aggregate_table"), true);
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "aggregate-1", name: "aggregate_table", arguments: {} }],
        };
      }
      assert.ok(request.tools.length > 0);
      return {
        content: "已按责任人完成任务数聚合，并保留了数据范围说明。",
        finishReason: "stop",
        toolCalls: [],
      };
    },
  };
  const grant = makeGrant(["extract_table", "aggregate_table"]);

  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Aggregate the task table.",
    input: "统计每位责任人的任务数",
    model,
    tools: new ToolRegistry([extract, aggregate]),
    grant,
    // The aggregate call lands on the normal hard limit. It proves that the
    // final-turn convergence path follows the same receipt contract instead
    // of withdrawing tools solely because an earlier extraction succeeded.
    maxSteps: 2,
    progressPolicy: runtimeStepToolProgressPolicy([
      "source_summary",
      "schema_summary",
      "record_counts",
      "structured_extraction_artifact",
      "table_coverage",
      "explicit_caveats",
    ], {
      scope: "source",
      additionalEvidenceProducingToolNames: ["extract_table", "aggregate_table"],
    }),
    shouldConvergeAfterToolStep: () => ({
      converge: true,
      reason: "complete_structured_extraction",
    }),
    emit: (event) => { events.push(event); },
    evaluateCandidate: async () => ({ approved: true, feedback: "" }),
  });

  assert.equal(result.output, "已按责任人完成任务数聚合，并保留了数据范围说明。");
  assert.equal(extractCalls, 1);
  assert.equal(aggregateCalls, 1);
  assert.equal(events.some((event) =>
    event.type === "loop.convergence_deferred"
    && (event.data.missingToolEvidenceKinds as readonly string[]).includes("table_coverage")
  ), true);
  assert.equal(events.filter((event) => event.type === "loop.convergence_queued").length, 1);
  assert.equal(events.some((event) => event.type === "loop.final_convergence_grace_granted"), true);
});

test("repeated internal evidence markup stops at the candidate repair boundary instead of consuming the Run", async () => {
  const internalMarkup = [
    '<runtime_evidence_record source="server" kind="tool_call" encoding="json">',
    '{"schema":"agentloop.runtimeEvidenceRecord/v1","kind":"tool_call","toolCallId":"read-1","toolName":"read_evidence","arguments":{}}',
    "</runtime_evidence_record>",
  ].join("\n");
  let modelCalls = 0;
  let executions = 0;
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async () => {
      modelCalls += 1;
      if (modelCalls === 1) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "read-1", name: "read_evidence", arguments: {} }],
        };
      }
      return { content: internalMarkup, finishReason: "stop", toolCalls: [] };
    },
  };
  const tool: RuntimeTool<unknown> = {
    name: "read_evidence",
    description: "Read evidence",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async () => {
      executions += 1;
      return { source: "canonical" };
    },
  };
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["read_evidence"]);
  await assert.rejects(
    () => runAgentLoop({
      runId: grant.runId,
      systemPrompt: "Summarize the evidence.",
      input: "summarize",
      model,
      tools: new ToolRegistry([tool]),
      grant,
      maxSteps: 2,
      candidateRepairGraceSteps: 2,
      candidateRepairAssessmentLimit: 2,
      shouldConvergeAfterToolStep: () => ({ converge: true, reason: "evidence_ready" }),
      emit: (event) => { events.push(event); },
      evaluateCandidate: async () => ({ approved: true, feedback: "" }),
    }),
    (error: unknown) => error instanceof AppError && error.code === "STEP_NOT_COMPLETED",
  );

  assert.equal(executions, 1);
  assert.equal(modelCalls, 6); // One terminal report after malformed candidates.
  assert.equal(events.filter((event) => event.type === "candidate.rejected").length, 4);
  assert.equal(events.some((event) => event.type === "candidate.repair_limit_blocked"), true);
  assert.equal(events.some((event) => event.type === "loop.limit_exceeded"), false);
});

test("a reused rejected assessment stops instead of resubmitting the same candidate", async () => {
  let modelCalls = 0;
  let assessmentCalls = 0;
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async () => {
      modelCalls += 1;
      return { content: "同一份没有新增证据的摘要。", finishReason: "stop", toolCalls: [] };
    },
  };
  const events: RuntimeEvent[] = [];
  const grant = makeGrant([]);
  await assert.rejects(
    () => runAgentLoop({
      runId: grant.runId,
      systemPrompt: "Summarize.",
      input: "summarize",
      model,
      tools: new ToolRegistry([]),
      grant,
      maxSteps: 3,
      emit: (event) => { events.push(event); },
      evaluateCandidate: async () => {
        assessmentCalls += 1;
        return {
          approved: false,
          feedback: "缺少可引用的来源证据。",
          ...(assessmentCalls === 1 ? {} : { assessmentReused: true }),
        };
      },
    }),
    (error: unknown) => error instanceof AppError && error.code === "STEP_NOT_COMPLETED",
  );

  assert.equal(modelCalls, 3); // Reporting does not resubmit to Assessment.
  assert.equal(assessmentCalls, 2);
  assert.equal(events.filter((event) => event.type === "candidate.rejected").length, 2);
  assert.equal(events.some((event) => event.type === "candidate.assessment_reused"), true);
  assert.equal(events.some((event) => event.type === "candidate.repair_limit_blocked"), true);
  assert.equal(events.some((event) => event.type === "loop.limit_exceeded"), false);
});

test("per-tool search quota rejects excess searches and converges from the bounded evidence", async () => {
  let executions = 0;
  let modelCalls = 0;
  const tool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("web_research"), 
    name: "websearch",
    description: "Search public sources",
    inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async (_context, value) => {
      executions += 1;
      return { query: (value as { query: string }).query, source: "search" };
    },
  };
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async (request) => {
      modelCalls += 1;
      if (modelCalls === 1) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: ["a", "b", "c", "d"].map((id) => ({
            id: `search-${id}`,
            name: "websearch",
            arguments: { query: id },
          })),
        };
      }
      assert.ok(request.tools.length > 0);
      return { content: "已基于三轮检索结果完成摘要，并标注尚未核实的部分。", finishReason: "stop", toolCalls: [] };
    },
  };
  const events: RuntimeEvent[] = [];
  const grant = makeGrant(["websearch"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Research public information.",
    input: "research",
    model,
    tools: new ToolRegistry([tool]),
    grant,
    maxSteps: 2,
    toolCallLimits: { websearch: 3 },
    shouldConvergeAfterToolStep: (context) => ({
      converge: context.toolEvidence.filter((item) => item.toolName === "websearch" && !item.isError).length >= 3,
      reason: "search_limit",
    }),
    emit: (event) => { events.push(event); },
    evaluateCandidate: async () => ({ approved: true, feedback: "" }),
  });

  assert.match(result.output, /三轮检索/);
  assert.equal(executions, 3);
  assert.equal(modelCalls, 2);
  assert.equal(events.filter((event) => event.type === "tool.rejected").length, 1);
  assert.equal(events.some((event) => event.type === "loop.convergence_requested"), true);
});

test("streaming turns emit live deltas before the durable assistant checkpoint", async () => {
  const events: RuntimeEvent[] = [];
  const tool: RuntimeTool<unknown> = {
    name: "echo",
    description: "Echo a value",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async (_context, value) => (value as { value: number }).value,
  };
  const model = new StreamingScenarioModel();
  const grant = makeGrant(["echo"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Stream",
    input: "echo",
    model,
    tools: new ToolRegistry([tool]),
    grant,
    maxSteps: 3,
    emit: (event) => { events.push(event); },
  });

  assert.equal(result.output, "done");
  const modelStarted = events.filter((event) => event.type === "model.request.started");
  const modelCompleted = events.filter((event) => event.type === "model.request.completed");
  const firstEvents = events.filter((event) => event.type === "model.stream.first_event");
  assert.equal(modelStarted.length, 2);
  assert.equal(modelCompleted.length, 2);
  assert.equal(firstEvents.length, 1);
  assert.equal(firstEvents[0].data.eventType, "text_delta");
  assert.equal((firstEvents[0].data.request as { canonicalMessageCount?: number }).canonicalMessageCount, 1);
  const streamingEvents = events.filter((event) => event.type === "assistant.streaming");
  assert.equal(streamingEvents.length >= 1, true);
  assert.equal(
    streamingEvents.some((event) => event.data.reasoningContent === "先检查 echo 的输入，再调用工具。"),
    true,
  );
  const committedIndex = events.findIndex((event) => event.type === "assistant.committed");
  assert.equal(committedIndex >= 0, true);
  assert.equal(events.findIndex((event) => event.type === "model.request.started") < events.findIndex((event) => event.type === "model.stream.first_event"), true);
  assert.equal(events.findIndex((event) => event.type === "model.stream.first_event") < events.findIndex((event) => event.type === "model.request.completed"), true);
  // Every transient delta must precede the durable checkpoint for that turn.
  const streamingIndices = events.map((event, index) => ({ event, index }))
    .filter(({ event }) => event.type === "assistant.streaming")
    .map(({ index }) => index);
  assert.equal(streamingIndices.every((index) => index < committedIndex), true);
  assert.equal(events.some((event) => event.type === "tool.completed"), true);
});

test("streamed current-turn state is withheld and the Run fails safely", async () => {
  const events: RuntimeEvent[] = [];
  const grant = makeGrant([]);
  const echo = '<current_turn_state source="server">{"schema":"agentloop.currentTurnState/v1","decisionWorkingSet":{"instruction":"PRIVATE-CONTEXT"}}</current_turn_state>';
  await assert.rejects(runAgentLoop({
    runId: grant.runId, systemPrompt: "Answer directly.", input: "把文件合并", grant,
    tools: new ToolRegistry([]), maxSteps: 2, emit: event => { events.push(event); },
    model: {
      limits: TEST_MODEL_LIMITS,
      complete: async () => { throw new Error("stream expected"); },
      streamComplete: async (_request, sink) => {
        const content = echo;
        for (const text of content) await sink({ type: "text_delta", text });
        return { content, toolCalls: [], finishReason: "stop" };
      },
    },
  }), error => error instanceof AppError && error.code === "STEP_NOT_COMPLETED");
  const live = events.filter(event => event.type === "assistant.streaming");
  assert.ok(live.length > 0);
  for (const event of live) assert.doesNotMatch(String(event.data.content), /current_turn_state|currentTurnState|PRIVATE-CONTEXT/);
  assert.equal(events.find(event => event.type === "candidate.rejected")?.data.output, "本次答复包含内部运行信息，已隐藏。");
  assert.equal(events.some(event => ["candidate.approved", "loop.completed"].includes(event.type)), false);
});

test("server-owned prompt provenance permits one rewrite without the protected body and then fails safely", async () => {
  const events: RuntimeEvent[] = [];
  const grant = makeGrant([]);
  const internalJson = JSON.stringify({ schema: "conversation.reuse/v1", privateEvidence: "PRIVATE-REUSE-EVIDENCE-317bd8bd" });
  const protectedBody = `<server_context kind="reuse">\n${internalJson}\n</server_context>`;
  const runtimePrompt = renderPromptBlocks([
    { key: "runtime.base", content: "Use available runtime context to answer the user." },
    { key: "runtime.reuse", content: protectedBody, stability: "dynamic" },
  ]);
  let calls = 0;
  let requestsWithProtectedBody = 0;
  await assert.rejects(runAgentLoop({
    runId: grant.runId, grant, systemPrompt: "Answer the user.",
    runtimeContext: { phase: "execution", ...runtimePrompt }, input: "Summarize the prior result.",
    tools: new ToolRegistry([]), maxSteps: 2, candidateRepairAssessmentLimit: 3,
    model: { limits: TEST_MODEL_LIMITS, complete: async request => {
      calls += 1;
      if (request.runtimeContext?.content.includes(internalJson)) requestsWithProtectedBody += 1;
      return { content: protectedBody, toolCalls: [], finishReason: "stop" };
    } },
    emit: event => { events.push(event); },
  }), error => error instanceof AppError && error.code === "STEP_NOT_COMPLETED");
  assert.ok(calls <= 4);
  assert.equal(requestsWithProtectedBody, 1, "only the first request may contain the protected JSON body");
  assert.equal(events.some(event => event.type === "assistant.streaming" && String(event.data.content).includes("PRIVATE-REUSE-EVIDENCE-317bd8bd")), false);
  assert.equal(events.find(event => event.type === "assistant.committed")?.data.content, "");
  assert.equal(events.find(event => event.type === "candidate.rejected")?.data.output, "本次答复包含内部运行信息，已隐藏。");
  assert.equal(events.find(event => event.type === "candidate.repair_limit_blocked")?.data.output, "本次答复包含内部运行信息，已隐藏。");
  assert.equal(events.some(event => ["candidate.approved", "loop.completed"].includes(event.type)), false);
  assert.equal(events.some(event => JSON.stringify(event.data).includes("PRIVATE-REUSE-EVIDENCE-317bd8bd")), false,
    JSON.stringify(events.filter(event => JSON.stringify(event.data).includes("PRIVATE-REUSE-EVIDENCE-317bd8bd"))));
});

test("ordinary conclusions derived from server-owned evidence remain deliverable", async () => {
  const grant = makeGrant([]);
  const internalJson = JSON.stringify({ schema: "conversation.reuse/v1", approvedTotal: 42, privateEvidence: "PRIVATE-DERIVATION-ONLY" });
  const runtimePrompt = renderPromptBlocks([
    { key: "runtime.base", content: "Use available runtime context." },
    { key: "runtime.reuse", content: `<server_context>\n${internalJson}\n</server_context>`, stability: "dynamic" },
  ]);
  const result = await runAgentLoop({
    runId: grant.runId, grant, systemPrompt: "Answer the user.", runtimeContext: { phase: "execution", ...runtimePrompt },
    input: "What was the approved total?", tools: new ToolRegistry([]), maxSteps: 1,
    model: { limits: TEST_MODEL_LIMITS, complete: async () => ({ content: "The approved total was 42.", toolCalls: [], finishReason: "stop" }) },
    evaluateCandidate: async () => ({ approved: true, feedback: "Supported answer." }),
  });
  assert.equal(result.output, "The approved total was 42.");
});

test("assistant checkpoints persist provider reasoning continuation", async () => {
  const events: RuntimeEvent[] = [];
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async () => ({
      content: "done",
      finishReason: "stop",
      toolCalls: [],
      reasoningContent: "opaque-thinking-state",
    }),
  };

  const result = await runAgentLoop({
    runId: "run-reasoning-checkpoint",
    systemPrompt: "Reasoning checkpoint",
    input: "finish",
    model,
    tools: new ToolRegistry([]),
    grant: makeGrant([]),
    maxSteps: 1,
    emit: (event) => { events.push(event); },
  });

  assert.equal(result.output, "done");
  const committed = events.find((event) => event.type === "assistant.committed");
  assert.equal(committed?.data.reasoningContent, "opaque-thinking-state");
});

test("tool_call_ready dispatches the tool before the full assistant checkpoint", async () => {
  const events: RuntimeEvent[] = [];
  let executions = 0;
  const tool: RuntimeTool<unknown> = {
    name: "echo",
    description: "Echo a value",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async (_context, value) => {
      executions += 1;
      return (value as { value: number }).value;
    },
  };
  const model = new EarlyDispatchModel();
  const grant = makeGrant(["echo"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Early dispatch",
    input: "echo 7",
    model,
    tools: new ToolRegistry([tool]),
    grant,
    maxSteps: 3,
    emit: (event) => { events.push(event); },
  });

  assert.equal(result.output, "done");
  assert.equal(executions, 1);
  const committedIdx = events.findIndex((event) => event.type === "assistant.committed");
  const toolCallCommittedIdx = events.findIndex((event) => event.type === "assistant.tool_call.committed");
  const awaitingCompletionIdx = events.findIndex((event) => event.type === "model.stream.awaiting_completion");
  const modelCompletedIdx = events.findIndex((event) => event.type === "model.request.completed");
  const toolCompletedIdx = events.findIndex((event) => event.type === "tool.completed");
  assert.equal(toolCallCommittedIdx >= 0, true);
  assert.equal(awaitingCompletionIdx >= 0, true);
  assert.equal(modelCompletedIdx >= 0, true);
  assert.equal(toolCompletedIdx >= 0, true);
  // Per-call checkpoint precedes its effect, which precedes the full checkpoint.
  assert.equal(toolCallCommittedIdx < awaitingCompletionIdx, true);
  assert.equal(awaitingCompletionIdx < committedIdx, true);
  assert.equal(modelCompletedIdx < committedIdx, true);
  assert.equal(toolCallCommittedIdx < toolCompletedIdx, true);
  assert.equal(toolCompletedIdx < committedIdx, true);
  const perCallCommit = events[toolCallCommittedIdx];
  assert.equal(perCallCommit.data.toolCallId, "call-echo");
  assert.equal(perCallCommit.data.name, "echo");
  assert.deepEqual(perCallCommit.data.arguments, { value: 7 });
  const awaitingCompletion = events[awaitingCompletionIdx];
  assert.equal(awaitingCompletion.data.toolCallId, "call-echo");
  assert.equal(awaitingCompletion.data.toolName, "echo");
});

test("a ready tool call survives an idle stream timeout under a per-Tool ceiling", async () => {
  const events: RuntimeEvent[] = [];
  let executions = 0;
  let modelCalls = 0;
  const tool: RuntimeTool<unknown> = {
    name: "echo",
    description: "Echo a value",
    inputSchema: { type: "object" },
    executionMode: "exclusive",
    replaySafe: false,
    parse: (value) => value,
    execute: async (_context, value) => {
      executions += 1;
      return (value as { value: number }).value;
    },
  };
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async () => {
      throw new Error("streaming path expected");
    },
    streamComplete: async (request, sink) => {
      modelCalls += 1;
      if (modelCalls === 1) {
        const call = { id: "idle-echo", name: "echo", arguments: { value: 7 } };
        await sink({ type: "tool_call_ready", index: 0, ...call });
        throw new AppError("MODEL_ERROR", "Model request timed out", 502, { abortReason: "stream_idle_timeout" });
      }
      assert.equal(request.messages.some((message) => message.role === "tool" && message.name === "echo"), true);
      return { content: "done", finishReason: "stop", toolCalls: [] };
    },
  };
  const grant = makeGrant(["echo"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Recover a ready tool call.",
    input: "echo 7",
    model,
    tools: new ToolRegistry([tool]),
    grant,
    toolCallLimits: { echo: 1 },
    maxSteps: 3,
    emit: (event) => { events.push(event); },
  });

  assert.equal(result.output, "done");
  assert.equal(executions, 1);
  assert.equal(modelCalls, 2);
  assert.equal(events.some((event) => event.type === "tool.planned" && event.data.toolCallId === "idle-echo"), true);
  assert.equal(events.some((event) => event.type === "tool.completed" && event.data.toolCallId === "idle-echo"), true);
  assert.equal(events.some((event) => event.type === "model.stream.tool_ready_recovered"), true);
});

test("model request failures are emitted before the run fails", async () => {
  const events: RuntimeEvent[] = [];
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async () => {
      throw new AppError("MODEL_ERROR", "provider timeout", 502);
    },
  };

  await assert.rejects(
    () => runAgentLoop({
      runId: "run-model-failed-event",
      systemPrompt: "Fail",
      input: "fail",
      model,
      tools: new ToolRegistry([]),
      grant: makeGrant([]),
      maxSteps: 1,
      emit: (event) => { events.push(event); },
    }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "MODEL_ERROR");
      return true;
    },
  );

  const startedIdx = events.findIndex((event) => event.type === "model.request.started");
  const failedIdx = events.findIndex((event) => event.type === "model.request.failed");
  assert.equal(startedIdx >= 0, true);
  assert.equal(failedIdx > startedIdx, true);
  assert.equal(events[failedIdx].data.code, "MODEL_ERROR");
  assert.match(String(events[failedIdx].data.message), /provider timeout/);
});

test("progress policy advises after an intermediate artifact read without vetoing the authorized call", async () => {
  const events: RuntimeEvent[] = [];
  const executions: string[] = [];
  let calls = 0;
  const writeTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_artifact_write"), 
    name: "computer_write_file",
    description: "Write intermediate source",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: false,
    parse: (value) => value,
    execute: async (_context, input) => {
      const path = String((input as { path: string }).path);
      executions.push(`write:${path}`);
      return JSON.stringify({
        path,
        artifactReceipt: {
          artifact: { path, artifactKind: "code" },
          evidenceKinds: { satisfied: ["artifact_path", "artifact_non_empty"] },
        },
      });
    },
  };
  const readJsonTool: RuntimeTool<unknown> = {
    name: "computer_read_json",
    description: "Read structured source",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async (_context, input) => {
      executions.push(`read-json:${JSON.stringify(input)}`);
      return JSON.stringify({ path: "poster-spec.json", data: {} });
    },
  };
  const runTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_command_computation", "skill_local_script_execution", "workspace_artifact_write"), 
    name: "computer_run_command",
    description: "Render final image",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async (_context, input) => {
      executions.push(`run:${JSON.stringify(input)}`);
      return JSON.stringify({
        path: "poster.png",
        artifactReceipt: {
          artifact: { path: "poster.png", artifactKind: "image", bytes: 128 },
          evidenceKinds: { satisfied: ["artifact_path", "artifact_non_empty", "format_matches_request"] },
        },
      });
    },
  };
  const verifyTool: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("artifact_acceptance"), 
    name: "verify_artifact_acceptance",
    description: "Verify final image",
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async (_context, input) => {
      executions.push(`verify:${JSON.stringify(input)}`);
      return JSON.stringify({
        artifactReceipt: {
          artifact: { path: "poster.png", artifactKind: "image", acceptanceProfile: "image", bytes: 128 },
          evidenceKinds: { satisfied: ["artifact_acceptance", "artifact_openable", "format_matches_request"] },
        },
      });
    },
  };
  const model: ModelAdapter = {
    limits: TEST_MODEL_LIMITS,
    complete: async () => {
      throw new Error("streaming path expected");
    },
    streamComplete: async (request, sink) => {
      calls += 1;
      if (calls === 1) {
        const call = {
          id: "write-spec",
          name: "computer_write_file",
          arguments: { path: "poster-spec.json", content: "{\"output\":\"poster.png\"}" },
        };
        await sink({ type: "tool_call_ready", index: 0, ...call });
        return { content: "", finishReason: "tool_calls", toolCalls: [call] };
      }
      if (calls === 2) {
        const call = {
          id: "read-spec",
          name: "computer_read_json",
          arguments: { path: "poster-spec.json" },
        };
        await sink({ type: "tool_call_ready", index: 0, ...call });
        return { content: "", finishReason: "tool_calls", toolCalls: [call] };
      }
      if (calls === 3) {
        assert.match(request.runtimeContext?.content ?? "", /process_artifact_available/);
        assert.doesNotMatch(request.runtimeContext?.content ?? "", /runtime_artifact_source_production_hint/);
        const call = {
          id: "render-poster",
          name: "computer_run_command",
          arguments: { command: "render poster-spec.json" },
        };
        await sink({ type: "tool_call_ready", index: 0, ...call });
        return { content: "", finishReason: "tool_calls", toolCalls: [call] };
      }
      if (calls === 4) {
        assert.ok(request.tools.length > 0);
        return { content: "poster.png accepted", finishReason: "stop", toolCalls: [] };
      }
      throw new Error(`unexpected model call ${calls}`);
    },
  };
  const grant = makeGrant(["computer_write_file", "computer_read_json", "computer_run_command", "verify_artifact_acceptance"]);
  const result = await runAgentLoop({
    runId: grant.runId,
    systemPrompt: "Produce and verify an image artifact.",
    input: "create a poster image",
    model,
    tools: new ToolRegistry([writeTool, readJsonTool, runTool, verifyTool]),
    grant,
    maxSteps: 6,
    convergenceGraceSteps: 0,
    progressPolicy: artifactProgressPolicyForTest(["artifact_path", "artifact_non_empty", "artifact_acceptance", "format_matches_request"], [{ id: "artifact", kind: "image", terminalRequired: true }]),
    shouldConvergeAfterToolStep: (context) => ({
      converge: context.toolEvidence.some((item) => item.toolName === "verify_artifact_acceptance" && !item.isError),
      reason: "artifact_acceptance_observed",
    }),
    emit: (event) => { events.push(event); },
  });

  assert.equal(result.output, "poster.png accepted");
  assert.deepEqual(executions.map((entry) => entry.split(":", 1)[0]), ["write", "read-json", "run", "verify"]);
  assert.equal(events.some((event) =>
    event.type === "assistant.tool_call.committed" && event.data.toolCallId === "read-spec"
  ), true);
  assert.equal(events.some((event) =>
    (event.type === "tool.effect_pending" || event.type === "tool.dispatched" || event.type === "tool.completed")
    && event.data.toolCallId === "read-spec"
  ), true);
  assert.equal(events.some((event) =>
    event.type === "tool.rejected" && event.data.toolCallId === "read-spec"
  ), false);
});

test("capability grants are immutable at runtime, not only in TypeScript", () => {
  const grant = createCapabilityGrant({
    actorUserId: "user-1",
    runId: "run-1",
    depth: 0,
    allowedToolNames: ["read"],
    allowedSkillIds: ["skill-1"],
  });
  assert.equal(grant.allowedToolNames.has("read"), true);
  assert.equal("add" in grant.allowedToolNames, false);
  assert.throws(() => {
    (grant.allowedToolNames as unknown as { add(value: string): void }).add("admin");
  }, TypeError);
  assert.equal(grant.allowedToolNames.has("admin"), false);
});

class ParallelScenarioModel implements ModelAdapter {
  readonly limits = TEST_MODEL_LIMITS;
  private calls = 0;

  async complete(request: ModelInvocation): Promise<ModelResponse> {
    this.calls += 1;
    if (this.calls === 1) {
      return {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [
          { id: "call-slow", name: "slow_double", arguments: { value: 3 } },
          { id: "call-fast", name: "fast_square", arguments: { value: 4 } },
        ],
      };
    }
    const tools = request.messages.filter((message) => message.role === "tool");
    assert.deepEqual(tools.map((message) => message.name), ["slow_double", "fast_square"]);
    return { content: "done", finishReason: "stop", toolCalls: [] };
  }
}

class TruncatedScenarioModel implements ModelAdapter {
  readonly limits = TEST_MODEL_LIMITS;
  private calls = 0;

  async complete(request: ModelInvocation): Promise<ModelResponse> {
    this.calls += 1;
    if (this.calls === 1) {
      return {
        content: "",
        finishReason: "length",
        toolCalls: [{ id: "call-unsafe", name: "unsafe_write", arguments: { partial: true } }],
      };
    }
    assert.equal(request.messages.some((message) => message.role === "tool"), false);
    assert.equal(request.messages.some((message) => message.role === "assistant"), false);
    assert.match(request.runtimeContext?.content ?? "", /output limit/);
    return { content: "recovered", finishReason: "stop", toolCalls: [] };
  }
}

class EndlessToolModel implements ModelAdapter {
  readonly limits = TEST_MODEL_LIMITS;
  private calls = 0;

  async complete(): Promise<ModelResponse> {
    this.calls += 1;
    return {
      content: "I should keep going",
      finishReason: "tool_calls",
      toolCalls: [{ id: `call-${this.calls}`, name: "read_only", arguments: {} }],
    };
  }
}

class ConvergenceScenarioModel implements ModelAdapter {
  readonly limits = TEST_MODEL_LIMITS;
  calls = 0;

  async complete(request: ModelInvocation): Promise<ModelResponse> {
    this.calls += 1;
    if (this.calls === 1) {
      assert.deepEqual(request.tools.map((tool) => tool.name), ["collect_evidence"]);
      return {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{ id: "collect-1", name: "collect_evidence", arguments: {} }],
      };
    }
    assert.ok(request.tools.length > 0);
    assert.match(request.runtimeContext?.content ?? "", /runtime_convergence/);
    assert.equal(request.maxOutputTokens, 4_096);
    const evidence = request.messages.find((message) => message.role === "tool" && message.name === "collect_evidence");
    assert.match(evidence?.content ?? "", /\"artifact\":\"ready\"/);
    return {
      content: "artifact ready; QA passed; evidence: collect_evidence",
      finishReason: "stop",
      toolCalls: [],
    };
  }
}

class FinalEvidenceAtLimitModel implements ModelAdapter {
  readonly limits = TEST_MODEL_LIMITS;
  calls = 0;

  async complete(request: ModelInvocation): Promise<ModelResponse> {
    this.calls += 1;
    if (this.calls === 1) {
      assert.equal(request.tools.some((tool) => tool.name === "produce_artifact"), true);
      return {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{ id: "produce-1", name: "produce_artifact", arguments: {} }],
      };
    }
    if (this.calls === 2) {
      assert.equal(request.tools.some((tool) => tool.name === "verify_artifact_acceptance"), true);
      return {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{ id: "accept-1", name: "verify_artifact_acceptance", arguments: { artifactPath: "poster.png" } }],
      };
    }
    assert.ok(request.tools.length > 0);
    assert.match(request.runtimeContext?.content ?? "", /runtime_convergence/);
    return {
      content: "poster.png accepted with artifact_acceptance evidence",
      finishReason: "stop",
      toolCalls: [],
    };
  }
}

class LengthCompletionRepairModel implements ModelAdapter {
  readonly limits = TEST_MODEL_LIMITS;
  private calls = 0;

  async complete(request: ModelInvocation): Promise<ModelResponse> {
    this.calls += 1;
    if (this.calls === 1) {
      return {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{ id: "collect", name: "collect_evidence", arguments: { value: 1 } }],
      };
    }
    if (this.calls === 2) {
      assert.ok(request.tools.length > 0);
      return {
        content: "long incomplete candidate",
        finishReason: "length",
        toolCalls: [],
      };
    }
    assert.match(request.runtimeContext?.content ?? "", /shorter completion candidate/);
    return {
      content: "short complete candidate",
      finishReason: "stop",
      toolCalls: [],
    };
  }
}

class StructuredCandidateModel implements ModelAdapter {
  readonly limits = TEST_MODEL_LIMITS;
  calls = 0;

  async complete(): Promise<ModelResponse> {
    this.calls += 1;
    return {
      content: "",
      finishReason: "tool_calls",
      toolCalls: [{ id: "lookup-1", name: "lookup_api", arguments: { query: "合同备案" } }],
    };
  }
}

class EmptyThenConvergedModel implements ModelAdapter {
  readonly limits = TEST_MODEL_LIMITS;
  calls = 0;

  async complete(request: ModelInvocation): Promise<ModelResponse> {
    this.calls += 1;
    if (this.calls === 1) {
      assert.deepEqual(request.tools.map((tool) => tool.name), ["collect_evidence"]);
      assert.equal(request.maxOutputTokens, 8_192);
      return {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{ id: "collect-1", name: "collect_evidence", arguments: {} }],
      };
    }
    assert.ok(request.tools.length > 0);
    assert.equal(request.maxOutputTokens, 4_096);
    if (this.calls === 2) {
      return { content: "", finishReason: "stop", toolCalls: [] };
    }
    assert.match(request.runtimeContext?.content ?? "", /runtime_candidate_repair/);
    return {
      content: "artifact ready; QA passed; evidence: collect_evidence",
      finishReason: "stop",
      toolCalls: [],
    };
  }
}

class CandidateRepairGraceModel implements ModelAdapter {
  readonly limits = TEST_MODEL_LIMITS;
  calls = 0;

  async complete(request: ModelInvocation): Promise<ModelResponse> {
    this.calls += 1;
    if (this.calls === 1) {
      assert.deepEqual(request.tools.map((tool) => tool.name), ["read_evidence"]);
      return {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{ id: "read-report", name: "read_evidence", arguments: { path: "report.md" } }],
      };
    }
    if (this.calls === 2) {
      return { content: "report readable but evidence not compared", finishReason: "stop", toolCalls: [] };
    }
    if (this.calls === 3) {
      assert.deepEqual(request.tools.map((tool) => tool.name), ["read_evidence"]);
      assert.match(request.runtimeContext?.content ?? "", /Need direct evidence comparison/);
      return {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{ id: "read-json", name: "read_evidence", arguments: { path: "evidence/data.json" } }],
      };
    }
    return { content: "report verified; evidence consistent", finishReason: "stop", toolCalls: [] };
  }
}

class GraceCompletionModel implements ModelAdapter {
  readonly limits = TEST_MODEL_LIMITS;
  calls = 0;

  async complete(): Promise<ModelResponse> {
    this.calls += 1;
    if (this.calls <= 2) {
      return {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{ id: `render-${this.calls}`, name: "render", arguments: {} }],
      };
    }
    return { content: "rendered artifact", finishReason: "stop", toolCalls: [] };
  }
}

class DistinctGraceModel implements ModelAdapter {
  readonly limits = TEST_MODEL_LIMITS;
  calls = 0;

  async complete(): Promise<ModelResponse> {
    this.calls += 1;
    if (this.calls <= 3) {
      return {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{ id: `work-${this.calls}`, name: "work", arguments: { step: this.calls } }],
      };
    }
    return { content: "done", finishReason: "stop", toolCalls: [] };
  }
}

class EarlyConvergenceModel implements ModelAdapter {
  readonly limits = TEST_MODEL_LIMITS;
  calls = 0;

  async complete(request: ModelInvocation): Promise<ModelResponse> {
    this.calls += 1;
    if (this.calls === 1) {
      assert.deepEqual(request.tools.map((tool) => tool.name), ["render"]);
      return {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{ id: "render-1", name: "render", arguments: {} }],
      };
    }
    assert.ok(request.tools.length > 0);
    assert.match(request.runtimeContext?.content ?? "", /runtime_convergence/);
    return {
      content: "poster artifact ready; evidence: render",
      finishReason: "stop",
      toolCalls: [],
    };
  }
}

class LoopingGraceModel implements ModelAdapter {
  readonly limits = TEST_MODEL_LIMITS;
  calls = 0;

  async complete(): Promise<ModelResponse> {
    this.calls += 1;
    return {
      content: "still rendering",
      finishReason: "tool_calls",
      toolCalls: [{ id: `render-${this.calls}`, name: "render", arguments: {} }],
    };
  }
}

class ConvergedToolInvocationModel implements ModelAdapter {
  readonly limits = TEST_MODEL_LIMITS;
  calls = 0;
  private readonly textInvocation: string;
  private readonly repairedContent: string | undefined;

  constructor(
    textInvocation = '<｜｜DSML｜｜tool_calls>\n<｜｜DSML｜｜invoke name="render">\n</｜｜DSML｜｜invoke>\n</｜｜DSML｜｜tool_calls>',
    repairedContent?: string,
  ) {
    this.textInvocation = textInvocation;
    this.repairedContent = repairedContent;
  }

  async complete(request: ModelInvocation): Promise<ModelResponse> {
    this.calls += 1;
    if (this.calls === 1) {
      return {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{ id: "render-1", name: "render", arguments: {} }],
      };
    }
    assert.ok(request.tools.length > 0);
    if (this.calls === 2) {
      assert.match(request.runtimeContext?.content ?? "", /runtime_convergence/);
    }
    if (this.calls === 3 && this.repairedContent !== undefined) {
      assert.match(request.runtimeContext?.content ?? "", /runtime_candidate_repair/);
      return {
        content: this.repairedContent,
        finishReason: "stop",
        toolCalls: [],
      };
    }
    return {
      content: this.textInvocation,
      finishReason: "stop",
      toolCalls: [],
    };
  }
}

class TextToolInvocationOnlyModel implements ModelAdapter {
  readonly limits = TEST_MODEL_LIMITS;
  private readonly content: string;

  constructor(content: string) {
    this.content = content;
  }

  async complete(): Promise<ModelResponse> {
    return {
      content: this.content,
      finishReason: "stop",
      toolCalls: [],
    };
  }
}

class InternalEvidenceMarkupThenAnswerModel implements ModelAdapter {
  readonly limits = TEST_MODEL_LIMITS;
  private calls = 0;

  async complete(request: ModelInvocation): Promise<ModelResponse> {
    this.calls += 1;
    assert.deepEqual(request.tools, []);
    if (this.calls === 1) {
      return {
        content: [
          '<runtime_evidence_record source="server" kind="tool_call" encoding="json">',
          '{"schema":"agentloop.runtimeEvidenceRecord/v1","kind":"tool_call","toolCallId":"call-1","toolName":"webfetch","arguments":{"url":"https://example.test"}}',
          "</runtime_evidence_record>",
        ].join("\n"),
        finishReason: "stop",
        toolCalls: [],
      };
    }
    assert.match(request.runtimeContext?.content ?? "", /internal Runtime evidence markup/);
    return {
      content: "宝信软件董事长是夏雪松。",
      finishReason: "stop",
      toolCalls: [],
    };
  }
}

class EarlyDispatchModel implements ModelAdapter {
  readonly limits = TEST_MODEL_LIMITS;
  private calls = 0;

  async complete(): Promise<ModelResponse> {
    return this.next();
  }

  async streamComplete(_request: ModelInvocation, sink: ModelStreamSink): Promise<ModelResponse> {
    this.calls += 1;
    if (this.calls === 1) {
      await sink({ type: "text_delta", text: "echoing" });
      await sink({ type: "tool_call_ready", index: 0, id: "call-echo", name: "echo", arguments: { value: 7 } });
      return {
        content: "echoing",
        finishReason: "tool_calls",
        toolCalls: [{ id: "call-echo", name: "echo", arguments: { value: 7 } }],
      };
    }
    return { content: "done", finishReason: "stop", toolCalls: [] };
  }

  private next(): ModelResponse {
    this.calls += 1;
    if (this.calls === 1) {
      return {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{ id: "call-echo", name: "echo", arguments: { value: 7 } }],
      };
    }
    return { content: "done", finishReason: "stop", toolCalls: [] };
  }
}

class StreamingScenarioModel implements ModelAdapter {
  readonly limits = TEST_MODEL_LIMITS;
  private calls = 0;

  async complete(): Promise<ModelResponse> {
    return this.next();
  }

  async streamComplete(
    _request: ModelInvocation,
    sink: (event:
      | { type: "text_delta"; text: string }
      | { type: "reasoning_delta"; text: string }
      | { type: "tool_call_delta"; index: number; id?: string; name?: string; argumentsDelta: string }
    ) => Promise<void> | void,
  ): Promise<ModelResponse> {
    this.calls += 1;
    if (this.calls === 1) {
      await sink({ type: "text_delta", text: "echoing " });
      await sink({ type: "text_delta", text: "value" });
      await sink({ type: "reasoning_delta", text: "先检查 echo 的输入，再调用工具。" });
      await sink({ type: "tool_call_delta", index: 0, id: "call-echo", name: "echo", argumentsDelta: "{\"value\":7}" });
      return {
        content: "echoing value",
        reasoningContent: "先检查 echo 的输入，再调用工具。",
        finishReason: "tool_calls",
        toolCalls: [{ id: "call-echo", name: "echo", arguments: { value: 7 } }],
      };
    }
    return { content: "done", finishReason: "stop", toolCalls: [] };
  }

  private next(): ModelResponse {
    this.calls += 1;
    if (this.calls === 1) {
      return {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{ id: "call-echo", name: "echo", arguments: { value: 7 } }],
      };
    }
    return { content: "done", finishReason: "stop", toolCalls: [] };
  }
}

function numberTool(
  name: string,
  delayMs: number,
  operation: (value: number) => number,
): RuntimeTool<unknown> {
  return {
    name,
    description: name,
    inputSchema: {
      type: "object",
      required: ["value"],
      properties: { value: { type: "number" } },
    },
    executionMode: "parallel",
    replaySafe: true,
    parse: (input) => {
      if (input === null || typeof input !== "object" || !("value" in input)) throw new Error("value is required");
      const value = (input as { value: unknown }).value;
      if (typeof value !== "number") throw new Error("value must be a number");
      return { value };
    },
    execute: async (_context, input) => {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return operation((input as { value: number }).value);
    },
  };
}

function receiptTool(name: string, satisfied: readonly string[]): RuntimeTool<unknown> {
  return {
    name,
    description: name,
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async () => ({
      schema: "agentloop.testReceipt/v1",
      evidenceReceipt: {
        schema: "agentloop.toolEvidenceReceipt/v1",
        evidenceKinds: { satisfied, caveated: [], failed: [] },
      },
    }),
  };
}

function artifactTool(name: string, path: string): RuntimeTool<unknown> {
  return {
    name,
    description: name,
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: false,
    parse: (value) => value,
    execute: async () => ({
      path,
      artifactReceipt: {
        schema: "agentloop.artifactReceipt/v1",
        artifact: { path, kind: "html", bytes: 16 },
        evidenceKinds: { satisfied: ["artifact_path", "artifact_non_empty"], caveated: [], failed: [] },
      },
    }),
  };
}

function runtimeStepSemanticState(content: string): {
  readonly schema: string;
  readonly missingRequiredEvidenceKinds: readonly string[];
  readonly pendingCandidateEvidenceKinds: readonly string[];
  readonly missingToolEvidenceKinds: readonly string[];
  readonly workProduct: { readonly status: string };
  readonly knownArtifacts: readonly Array<{ readonly path: string }>;
  readonly processArtifacts: readonly Array<{ readonly path: string }>;
  readonly evidenceProducingToolNames: readonly string[];
  readonly requiredWorkflowAction?: { readonly actionId: string };
} {
  const match = content.match(/<runtime_step_semantic_state>\n(.*?)\n<\/runtime_step_semantic_state>/s);
  if (match?.[1] !== undefined) {
    return JSON.parse(match[1]) as {
      readonly schema: string;
      readonly missingRequiredEvidenceKinds: readonly string[];
      readonly workProduct: { readonly status: string };
      readonly knownArtifacts: readonly Array<{ readonly path: string }>;
      readonly processArtifacts: readonly Array<{ readonly path: string }>;
      readonly evidenceProducingToolNames: readonly string[];
      readonly requiredWorkflowAction?: { readonly actionId: string };
    };
  }
  const decoded = readLoopStepFrame(content);
  assert.ok(decoded);
  const frame = decoded as {
    readonly currentDecisionView?: {
      readonly evidence?: {
        readonly missingRequiredEvidenceKinds: readonly string[];
        readonly pendingCandidateEvidenceKinds: readonly string[];
        readonly missingToolEvidenceKinds: readonly string[];
        readonly workProduct: {
          readonly status: string;
          readonly deliverableArtifacts: readonly Array<{ readonly path: string }>;
          readonly processArtifacts: readonly Array<{ readonly path: string }>;
        };
        readonly evidenceProducingToolNames?: readonly string[];
        readonly requiredWorkflowAction?: { readonly actionId: string };
      };
    };
    readonly currentEvidenceState?: {
      readonly missingRequiredEvidenceKinds: readonly string[];
      readonly workProduct: {
        readonly status: string;
        readonly deliverableArtifactPaths: readonly string[];
        readonly processArtifactPaths: readonly string[];
        readonly deliverableArtifacts?: readonly Array<{ readonly path: string }>;
        readonly processArtifacts?: readonly Array<{ readonly path: string }>;
      };
      readonly evidenceProducingToolNames: readonly string[];
    };
  };
  const decisionEvidence = frame.currentDecisionView?.evidence;
  if (decisionEvidence !== undefined) {
    return {
      schema: "agentloop.runtimeStepEvidenceState/v1",
      missingRequiredEvidenceKinds: decisionEvidence.missingRequiredEvidenceKinds,
      pendingCandidateEvidenceKinds: decisionEvidence.pendingCandidateEvidenceKinds,
      missingToolEvidenceKinds: decisionEvidence.missingToolEvidenceKinds,
      workProduct: { status: decisionEvidence.workProduct.status },
      knownArtifacts: decisionEvidence.workProduct.deliverableArtifacts,
      processArtifacts: decisionEvidence.workProduct.processArtifacts,
      pendingComputation: decisionEvidence.pendingComputation,
      evidenceProducingToolNames: decisionEvidence.evidenceProducingToolNames ?? [],
      ...(decisionEvidence.requiredWorkflowAction === undefined
        ? {}
        : { requiredWorkflowAction: decisionEvidence.requiredWorkflowAction }),
    };
  }
  assert.ok(frame.currentEvidenceState);
  return {
    schema: "agentloop.runtimeStepEvidenceState/v1",
    missingRequiredEvidenceKinds: frame.currentEvidenceState.missingRequiredEvidenceKinds,
    pendingCandidateEvidenceKinds: frame.currentEvidenceState.pendingCandidateEvidenceKinds,
    missingToolEvidenceKinds: frame.currentEvidenceState.missingToolEvidenceKinds,
    workProduct: { status: frame.currentEvidenceState.workProduct.status },
    knownArtifacts: frame.currentEvidenceState.workProduct.deliverableArtifacts
      ?? frame.currentEvidenceState.workProduct.deliverableArtifactPaths.map((path) => ({ path })),
    processArtifacts: frame.currentEvidenceState.workProduct.processArtifacts
      ?? frame.currentEvidenceState.workProduct.processArtifactPaths.map((path) => ({ path })),
    pendingComputation: frame.currentEvidenceState.pendingComputation,
    evidenceProducingToolNames: frame.currentEvidenceState.evidenceProducingToolNames,
    ...(frame.currentEvidenceState.requiredWorkflowAction === undefined
      ? {}
      : { requiredWorkflowAction: frame.currentEvidenceState.requiredWorkflowAction }),
  } as {
    readonly schema: string;
    readonly missingRequiredEvidenceKinds: readonly string[];
    readonly workProduct: { readonly status: string };
    readonly knownArtifacts: readonly Array<{ readonly path: string }>;
    readonly processArtifacts: readonly Array<{ readonly path: string }>;
    readonly evidenceProducingToolNames: readonly string[];
    readonly requiredWorkflowAction?: { readonly actionId: string };
  };
}

for (const recovered of [false, true]) {
  test(`a bounded probe permits reassessment only when observations change: recovered=${recovered}`, async () => {
    const grant = makeGrant(["read_source"]);
    let calls = 0, reads = 0, assessments = 0;
    const events: RuntimeEvent[] = [];
    const operation = () => runAgentLoop({ runId: grant.runId, grant, systemPrompt: "Read the source.", input: "Report the total.",
      maxSteps: 8, deferFailureReport: true, emit: event => { events.push(event); },
      tools: new ToolRegistry([{ capabilities: builtinToolCapabilities("uploaded_source_read"), 
        name: "read_source", description: "Read a source", inputSchema: { type: "object" }, executionMode: "parallel",
        replaySafe: true, parse: value => value,
        observation: { capture: async (_context, input) => ({ capability: "fixture.source", recipeVersion: "1", implementationVersion: "1", arguments: input, dependencies: [], sourceScope: { fixtureSource: "source" } }),
          selections: [{ role: "value", pointer: "/stdout" }] },
        execute: async () => {
          reads += 1;
          return recovered && reads === 2 ? { exitCode: 0, stdout: '{"total":42}', stderr: "" }
            : { exitCode: 1, stdout: '{"status":"unavailable"}', stderr: "" };
        },
      }]),
      model: { limits: TEST_MODEL_LIMITS, complete: async () => {
        calls += 1;
        return calls % 2 === 1 ? { content: "", finishReason: "tool_calls", toolCalls: [{
          id: `read-${calls}`, name: "read_source", arguments: {},
        }] } : { content: calls === 2 ? "The source is unavailable." : recovered ? "The total is 42." : "Still unable to read the source.",
          finishReason: "stop", toolCalls: [] };
      } },
      evaluateCandidate: async () => {
        assessments += 1;
        return reads === 2 && recovered ? { approved: true, feedback: "The observed total is delivered." }
          : { approved: false, feedback: "A source observation is still required.", failedBoundary: {
            stepId: "read", missingEvidenceKinds: [], violatedSkillRequirements: [], reusableEvidenceRefs: [],
            suggestedRepairShape: "repair_leaf", repairPrerequisite: "new_observation",
          } };
      },
    });
    if (recovered) assert.equal((await operation()).output, "The total is 42.");
    else await assert.rejects(operation, (error: unknown) => error instanceof AppError
      && error.code === "STEP_NOT_COMPLETED" && error.details?.decisionBasisUnchanged === true);
    assert.equal(reads, 2);
    assert.equal(calls, 4);
    assert.equal(assessments, recovered ? 2 : 1);
  });
}

test("a changed-condition prerequisite hands off to the existing Recovery boundary immediately", async () => {
  const grant = makeGrant([]);
  let assessments = 0, calls = 0;
  const events: RuntimeEvent[] = [];
  await assert.rejects(() => runAgentLoop({ runId: grant.runId, grant, systemPrompt: "Use observed facts.", input: "Read the source.",
    maxSteps: 8, deferFailureReport: true, tools: new ToolRegistry([]), emit: event => { events.push(event); },
    model: { limits: TEST_MODEL_LIMITS, complete: async () => {
      calls += 1; return { content: "The source requires a changed condition.", finishReason: "stop", toolCalls: [] };
    } },
    evaluateCandidate: async () => {
      assessments += 1;
      return { approved: false, feedback: "Recovery must select an alternative or stop.", failedBoundary: {
        stepId: "read", missingEvidenceKinds: [], violatedSkillRequirements: [], reusableEvidenceRefs: [],
        suggestedRepairShape: "repair_leaf", repairPrerequisite: "external_change",
      } };
    },
  }), (error: unknown) => error instanceof AppError && error.code === "STEP_NOT_COMPLETED"
    && error.details?.repairExhausted === true);
  assert.equal(calls, 1);
  assert.equal(assessments, 1);
  assert.equal(events.find(event => event.type === "candidate.repair_stopped")?.data.reason, "assessment_requires_changed_conditions");
});

test("an evidence-independent interpretation can be corrected without another source action", async () => {
  const grant = makeGrant([]);
  let calls = 0, assessments = 0;
  const result = await runAgentLoop({ runId: grant.runId, grant, systemPrompt: "Interpret the observed total 42.", input: "Report the total.",
    maxSteps: 4, tools: new ToolRegistry([]),
    model: { limits: TEST_MODEL_LIMITS, complete: async () => ({ content: ++calls === 1 ? "The total is 24." : "The total is 42.",
      finishReason: "stop", toolCalls: [] }) },
    evaluateCandidate: async candidate => {
      assessments += 1;
      return { approved: candidate.output.includes("42"), feedback: "Correct the interpretation of the observed total.",
        failedBoundary: { stepId: "answer", missingEvidenceKinds: [], violatedSkillRequirements: [], reusableEvidenceRefs: [],
          suggestedRepairShape: "repair_leaf", repairPrerequisite: "existing_evidence" } };
    },
  });
  assert.equal(result.output, "The total is 42.");
  assert.equal(assessments, 2);
});

function makeGrant(toolNames: readonly string[]): CapabilityGrant {
  return {
    actorUserId: "user-1",
    runId: "run-1",
    depth: 0,
    allowedToolNames: new Set(toolNames),
    allowedSkillIds: new Set(),
    visibleDirectories: [],
    uploadedSources: [],
    skillExecutionRoots: [],
  };
}
