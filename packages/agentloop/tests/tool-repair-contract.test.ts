import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ComputerExecutor } from "../src/computer/computer-executor.ts";
import { createComputerTools } from "../src/tools/computer-tools.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { runAgentLoop } from "../src/runtime/agent-loop.ts";
import { AppError } from "../src/shared/errors.ts";
import type { RuntimeEvent } from "../src/runtime/contracts.ts";
import { ExecutionFailureGuard, reconstructExecutionFailureGuardState } from "../src/runtime/execution-failure-guard.ts";
import { TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

test("Node source comments and regex are not paths; literal, interpolated and symlink escapes still fail preflight", async t => {
  const root = await mkdtemp(join(tmpdir(), "node-path-contract-"));
  const outside = await mkdtemp(join(tmpdir(), "node-path-outside-"));
  t.after(() => Promise.all([rm(root, { recursive: true, force: true }), rm(outside, { recursive: true, force: true })]));
  await symlink(outside, join(root, "escape"));
  const executor = new ComputerExecutor(root, { executableAliases: { "trusted-node": process.execPath } });
  const code = "const anchor='/* ============ 图表 ============ */'; /* /not/a/path */ const n=('new Chart'.match(/new Chart/g)||[]).length; process.stdout.write(anchor+':'+n);";
  const result = await executor.runCommand({ command: "trusted-node", args: ["-e", code], cwd: ".", timeoutMs: 2000 });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, "/* ============ 图表 ============ */:1");
  await executor.preflightRunCommand({ command: "trusted-node", args: [`--eval=${code}`], cwd: ".", timeoutMs: 2000 });
  for (const args of [
    ["-e", "require('fs').readFileSync('/etc/passwd')"],
    ["-e", "require('fs').readFileSync(`\u002fetc/passwd`)"],
    ["-e", "require('fs').readFileSync(`${'/etc/passwd'}`)"],
    ["-e", "require('fs').readFileSync('\\x2fetc/passwd')"],
    ["-e", "require('fs').readFileSync('escape/secret')" , join(root, "escape/secret")],
    ["-e", code, "/etc/passwd"],
    ["-e", code, "--", "-e", "/etc/passwd/"],
    ["existing.js", "-e", "/etc/passwd/"],
    ["-e", "require('fs').readFileSync('../outside')"],
  ]) {
    await assert.rejects(() => executor.preflightRunCommand({ command: "trusted-node", args, cwd: ".", timeoutMs: 2000 }),
      (error: unknown) => error instanceof AppError && error.code === "FORBIDDEN");
  }
});

test("a changed script does not repair args:string, and a valid array still gets a correction turn", async t => {
  for (const repaired of [false, true]) {
    const root = await mkdtemp(join(tmpdir(), "args-repair-contract-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const events: RuntimeEvent[] = [];
    let turns = 0;
    const tools = new ToolRegistry(createComputerTools(new ComputerExecutor(root, { executableAliases: { node: process.execPath } })));
    const grant = createCapabilityGrant({ runId: "args", actorUserId: "owner", depth: 0, workspaceRoot: root,
      allowedToolNames: ["computer_run_command"], allowedSkillIds: [] });
    const execution = runAgentLoop({ runId: "args", grant, tools, input: "Run a check", systemPrompt: "Run a check", maxSteps: 8,
      emit: event => { events.push(event); }, model: { limits: TEST_MODEL_LIMITS, complete: async request => {
        if (request.runtimeContext?.content.includes("<runtime_failure_report>")) return { content: "The input contract needs repair.", finishReason: "stop", toolCalls: [] };
        turns++;
        if (repaired && turns === 3) return { content: "Check passed.", finishReason: "stop", toolCalls: [] };
        const args = ["-e", `process.stdout.write('${turns}')`];
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `call-${turns}`, name: "computer_run_command",
          arguments: { command: "node", args: repaired && turns === 2 ? args : JSON.stringify(args) } }] };
      } } });
    if (repaired) {
      assert.equal((await execution).output, "Check passed.");
      assert.equal(events.filter(event => event.type === "tool.rejected").length, 1);
      assert.equal(events.filter(event => event.type === "tool.completed").length, 1);
    } else {
      await assert.rejects(execution, error => error instanceof AppError && error.details?.reason === "execution_failure_circuit_open");
      assert.equal(turns, 7);
      assert.equal(events.filter(event => event.type === "tool.completed").length, 0);
    }
    const observed = events.find(event => event.type === "execution.failure_observed");
    assert.equal(observed?.data.failureClass, "input_rejected");
    assert.equal(observed?.data.failurePhase, "prepare");
    assert.equal(observed?.data.invocationStatus, "rejected");
    assert.equal(observed?.data.operationStatus, "unknown");
  }
});

test("mixed prepare, preflight and command failures share a bounded repair budget", async t => {
  const root = await mkdtemp(join(tmpdir(), "mixed-tool-repair-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const events: RuntimeEvent[] = [];
  const attempts = [
    { path: "fix.js", content: "process.exit(0)" },
    { command: "node", args: ["missing.js"] },
    { command: "node", args: '["-e","process.exit(0)"]' },
    { command: "node", args: ["-e", "process.exit(1)"] },
    { command: "node" },
    { command: "node", args: ["-e", "require('fs').readFileSync('/etc/passwd')"] },
  ];
  let turns = 0;
  const tools = new ToolRegistry(createComputerTools(new ComputerExecutor(root, { executableAliases: { node: process.execPath } })));
  const grant = createCapabilityGrant({ runId: "mixed", actorUserId: "owner", depth: 0, workspaceRoot: root,
    allowedToolNames: ["computer_run_command"], allowedSkillIds: [] });
  await assert.rejects(() => runAgentLoop({ runId: "mixed", grant, tools, input: "Build the file", systemPrompt: "Build", maxSteps: 15,
    emit: event => { events.push(event); }, model: { limits: TEST_MODEL_LIMITS, complete: async request => {
      if (request.runtimeContext?.content.includes("<runtime_failure_report>")) return { content: "Build incomplete.", finishReason: "stop", toolCalls: [] };
      const arguments_ = attempts[turns++] ?? { command: "node", args: ["-e", "process.exit(7)"] };
      assert.ok(arguments_, "The failed repair path must stop before another model attempt");
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `mixed-${turns}`, name: "computer_run_command", arguments: arguments_ }] };
    } } }), error => error instanceof AppError && error.details?.reason === "execution_failure_circuit_open");
  assert.equal(turns, 7);
  const failures = events.filter(event => event.type === "execution.failure_observed");
  assert.equal(failures.length, 7);
  assert.deepEqual(failures.map(event => event.data.totalFailures), [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(failures.at(-1)?.data.decision, "stop");
  const restored = new ExecutionFailureGuard({ state: reconstructExecutionFailureGuardState(events) });
  assert.equal(restored.summary(undefined, undefined).totalFailures, 7);
  // A restored budget is evidence only; no script or failed effect was replayed.
  assert.equal(events.some(event => event.type === "loop.completed"), false);
});
