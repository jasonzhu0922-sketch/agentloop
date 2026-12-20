import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ComputerExecutor } from "../src/computer/computer-executor.ts";
import { runAgentLoop } from "../src/runtime/agent-loop.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import type { RuntimeEvent } from "../src/runtime/contracts.ts";
import { AppError } from "../src/shared/errors.ts";
import { createComputerTools } from "../src/tools/computer-tools.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";
import { TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

for (const mode of ["repeated", "different", "repaired"] as const) {
  test(`real command failure circuit: ${mode}`, async t => {
    const root = await mkdtemp(join(tmpdir(), "agentloop-failure-command-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const events: RuntimeEvent[] = [];
    let turns = 0;
    let reports = 0;
    const grant = createCapabilityGrant({ runId: mode, actorUserId: "owner", depth: 0,
      workspaceRoot: root, artifactTargetIds: ["output"], allowedToolNames: ["computer_run_command"], allowedSkillIds: [] });
    const execution = runAgentLoop({
      runId: mode, grant, systemPrompt: "Build the output.", input: "Build the output.", maxSteps: 20,
      tools: new ToolRegistry(createComputerTools(new ComputerExecutor(root, { executableAliases: { node: process.execPath } }))),
      model: { limits: TEST_MODEL_LIMITS, complete: async request => {
        if (request.runtimeContext?.content.includes("<runtime_failure_report>")) {
          reports += 1;
          assert.deepEqual(request.tools, []);
          return { content: "Build incomplete; command diagnostics are retained.", finishReason: "stop", toolCalls: [] };
        }
        turns += 1;
        if (mode === "repaired" && turns === 6) {
          return { content: "Build completed.", finishReason: "stop", toolCalls: [] };
        }
        const repaired = mode === "repaired" && turns === 5;
        const marker = mode === "repeated" ? "same" : String(turns);
        const script = `require('node:fs').appendFileSync('attempts.txt', '${marker}\\n');`
          + (repaired ? "require('node:fs').writeFileSync('output.txt', 'built');" : "process.exit(1);");
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `build-${turns}`,
          name: "computer_run_command", arguments: { command: "node", args: ["-e", script],
            ...(repaired ? { outputBindings: [{ targetId: "output", path: "output.txt" }] } : {}) } }] };
      } },
      evaluateCandidate: async () => ({ approved: true, feedback: "The repaired command produced the output." }),
      emit: event => { events.push(event); },
    });
    if (mode === "repaired") {
      assert.equal((await execution).output, "Build completed.");
      assert.equal(await readFile(join(root, "output.txt"), "utf8"), "built");
      assert.equal(reports, 0);
      assert.equal(events.some(event => event.type === "execution.failure_circuit_recovered"), true);
    } else {
      await assert.rejects(execution, error => error instanceof AppError && error.code === "STEP_NOT_COMPLETED"
        && error.details?.reason === "execution_failure_circuit_open");
      assert.equal(reports, 1);
      assert.equal(events.some(event => event.type === "loop.completed"), false);
    }
    const expectedExecutions = mode === "repeated" ? 2 : mode === "different" ? 6 : 5;
    assert.equal((await readFile(join(root, "attempts.txt"), "utf8")).trim().split("\n").length, expectedExecutions);
    assert.equal(events.filter(event => event.type === "execution.failure_observed").length,
      mode === "repaired" ? 4 : expectedExecutions);
  });
}

test("an executor error returns to the model and a corrected command can complete", async t => {
  const root = await mkdtemp(join(tmpdir(), "executor-command-correction-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const events: RuntimeEvent[] = []; let requests = 0, attempts = 0;
  const grant = createCapabilityGrant({ runId: "executor-correction", actorUserId: "owner", depth: 0,
    workspaceRoot: root, allowedToolNames: ["computer_run_command"], allowedSkillIds: [] });
  const result = await runAgentLoop({ runId: grant.runId, grant, systemPrompt: "Compute the result.", input: "Compute the result.", maxSteps: 8,
    tools: new ToolRegistry(createComputerTools(new ComputerExecutor(root, { executableAliases: { node: process.execPath } }))),
    actionTracker: { async executeToolCall(_input, operation) {
      attempts++;
      if (attempts === 1) throw new AppError("TOOL_EXECUTION_ERROR", "Executor rejected invalid launch parameters", 422, {
        executionReceipt: { schema: "agentloop.toolExecutionReceipt/v1", startState: "not_started", completionState: "not_started", effectScope: "none" },
      });
      return { value: await operation() };
    } },
    model: { limits: TEST_MODEL_LIMITS, async complete(request) {
      requests++;
      if (requests === 3) return { content: "The result is 42.", finishReason: "stop", toolCalls: [] };
      if (requests === 2) assert.match(JSON.stringify(request.messages), /Executor rejected invalid launch parameters/);
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `command-${requests}`, name: "computer_run_command",
        arguments: { command: "node", args: ["-e", "process.stdout.write('42')"] } }] };
    } }, emit: event => { events.push(event); } });
  assert.equal(result.output, "The result is 42.");
  assert.equal(attempts, 2); assert.equal(requests, 3);
  assert.equal(events.filter(event => event.type === "tool.failed").length, 1);
  assert.equal(events.filter(event => event.type === "tool.completed").length, 1);
});
