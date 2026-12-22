import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import { builtinToolCapabilities } from "../src/planning/capability-catalog.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { ToolRegistry, type RuntimeTool } from "../src/tools/tool-registry.ts";
import { AppError } from "../src/shared/errors.ts";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ComputerExecutor } from "../src/computer/computer-executor.ts";
import { createComputerTools } from "../src/tools/computer-tools.ts";
import { createSkillActionTools } from "../src/tools/skill-action-tools.ts";
import { createSkillLoader } from "../src/tools/skill-loader.ts";
import { inspectSkillPackage } from "../src/skills/skill-package.ts";
import { readSkillExecutionManifest } from "../src/skills/skill-execution-manifest.ts";
import type { PrivateSkill } from "../src/skills/skill-service.ts";
import type { ModelInvocation, ModelResponse, RuntimeEvent } from "../src/runtime/contracts.ts";
import { bindSkillInvocationRoots, directStepToolNames } from "../src/runtime/skill-invocation-policy.ts";
import { runAgentLoop } from "../src/runtime/agent-loop.ts";
import { reconstructRecoveryTranscript } from "../src/runtime/recovery-transcript.ts";
import { TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { singleStepTestPlanner, approvingTestAssessor } from "./runtime-test-helpers.ts";
import { pinnedSkillInvocationBindings } from "../src/runtime/skill-invocation-policy.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import { formatLoadedSkill } from "../src/skills/skill-context.ts";
import { skillExecutionCwd, skillExecutionRootEnvName } from "../src/tools/skill-loader.ts";

const grant = () => createCapabilityGrant({ actorUserId: "u", runId: "r", depth: 0,
  allowedToolNames: ["computer_run_command", "skill_action"], directToolNames: ["skill_action"], allowedSkillIds: ["s"] });
const command: RuntimeTool<{ command: string }> = { capabilities: builtinToolCapabilities("workspace_command_computation", "skill_local_script_execution", "workspace_artifact_write"),
  name: "computer_run_command", description: "internal", inputSchema: { type: "object" }, executionMode: "exclusive", replaySafe: false,
  parse: value => value as { command: string }, execute: async () => ({ ok: true }),
};
const action: RuntimeTool<{ value: string }> = {
  name: "skill_action", description: "named action", inputSchema: { type: "object" }, executionMode: "exclusive", replaySafe: false,
  skillActionIdentity: { skillId: "s", packageHash: "a".repeat(64), executorId: "exec", actionId: "act" }, executionDelegate: command,
  parse: value => value as { value: string }, execute: async (_ctx, input) => ({ value: input.value }),
};

test("direct model calls are narrowed while a named action retains its internal delegate", async () => {
  const registry = new ToolRegistry([command, action]);
  const materialized = registry.materialize(grant());
  assert.deepEqual(materialized.definitions.map(item => item.name), ["skill_action"]);
  assert.throws(() => materialized.prepare({ id: "bad", name: "computer_run_command", arguments: { command: "echo" } }), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.details?.policyCode, "direct_invocation_not_allowed");
    assert.equal((error.details?.executionReceipt as any)?.startState, "not_started");
    assert.equal((error.details?.invocationDiagnostic as any)?.binding?.state, "active");
    return true;
  });
  const prepared = materialized.prepare({ id: "ok", name: "skill_action", arguments: { value: "kept" } });
  assert.deepEqual(await prepared.execute({ grant: grant() }), { value: "kept" });
});

test("old grants without directToolNames preserve legacy visibility", () => {
  const oldGrant = createCapabilityGrant({ actorUserId: "u", runId: "r", depth: 0, allowedToolNames: ["computer_run_command"], allowedSkillIds: [] });
  assert.deepEqual(new ToolRegistry([command]).materialize(oldGrant).definitions.map(item => item.name), ["computer_run_command"]);
});


const scope = { actorUserId: "fixture-owner", runId: "fixture-run", planId: "fixture-plan", stepId: "fixture-step" };
const invoke = (id: string, name: string, args: unknown): ModelResponse => ({ content: "", finishReason: "tool_calls", toolCalls: [{ id, name, arguments: args }] });
const done: ModelResponse = { content: "Fixture result ready.", finishReason: "stop", toolCalls: [] };
async function fixture(t: test.TestContext, mode: "named-actions" | "mixed" = "named-actions", hostRunner = true) {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "invocation-boundary-")));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  const workspace = join(root, "workspace"), pkg = join(root, "fixture-reader");
  await fs.mkdir(workspace); await fs.mkdir(join(pkg, "scripts"), { recursive: true });
  await fs.writeFile(join(pkg, "SKILL.md"), "---\nname: fixture-reader\ndescription: Fixture interface\n---\nKeep the selected evidence and original question.\n");
  await fs.writeFile(join(pkg, "scripts", "reader.mjs"), "process.stdout.write(JSON.stringify({ args: process.argv.slice(2) }));");
  await fs.writeFile(join(pkg, "agentloop.executors.json"), JSON.stringify({ schema: "agentloop.skillExecutors/v2", executors: [{
    id: "reader", description: "Read fixture", command: "fixture-node", script: "scripts/reader.mjs", actions: [{
      id: "read-inline", description: "Read existing input", inputs: [{ name: "input", description: "Existing input", required: true,
        schema: { type: "string" }, serialization: "text" }], args: ["read", "--mode", "inline", "{{input}}"],
      result: "Fixture result", effect: "read", replayPolicy: "safe",
    }],
  }] }));
  const inspection = await inspectSkillPackage(pkg);
  const skill: PrivateSkill = { id: "fixture-skill", ownerUserId: scope.actorUserId, name: inspection.name,
    description: inspection.description, instructions: inspection.instructions, sourceKind: "package", version: 1,
    contentHash: inspection.packageHash, updatedAt: 0, package: { root: pkg, packageHash: inspection.packageHash,
      entrypointPath: "SKILL.md", fileCount: inspection.fileCount, totalBytes: inspection.totalBytes } };
  const manifests = new Map([[skill.id, await readSkillExecutionManifest(pkg)]]);
  let launches = 0;
  const command = createComputerTools(new ComputerExecutor(workspace, { executableAliases: { "fixture-node": process.execPath },
    // Observe launches at the same original command transport. Return undefined to use real spawn.
    ...(hostRunner ? { commandRunner: () => { launches++; return undefined; } } : {}),
  })).find(tool => tool.name === "computer_run_command")!;
  const actions = createSkillActionTools({ commandTool: command, skills: [skill], manifests, scope });
  const roots = bindSkillInvocationRoots([skill], [{ skillId: skill.id, packageHash: inspection.packageHash, mode }]);
  const names = ["load_skill", "computer_run_command", ...actions.map(tool => tool.name)];
  const grant = createCapabilityGrant({ ...scope, depth: 0, workspaceRoot: workspace, skillExecutionRoots: roots,
    allowedToolNames: names, directToolNames: directStepToolNames(names, roots, false), allowedSkillIds: [skill.id] });
  const registry = new ToolRegistry([command, createSkillLoader([skill]), ...actions]);
  const activation = { ...scope, skillId: skill.id, contentHash: skill.contentHash, packageHash: inspection.packageHash, activationId: "load-a" };
  return { root, pkg, workspace, skill, actions, roots, grant, registry, activation, launches: () => launches };
}

for (const streaming of [false, true]) test(`the ${streaming ? "streaming" : "ordinary"} model repairs a hidden command from the exact receipt without reloading`, async t => {
  const f = await fixture(t);
  let turn = 0;
  const requests: ModelInvocation[] = [], events: RuntimeEvent[] = [];
  const complete = async (request: ModelInvocation) => {
    requests.push(structuredClone(request)); turn++;
    assert.ok(!request.tools.some(tool => tool.name === "computer_run_command"));
    if (turn === 1) return invoke("load", "load_skill", { name: f.skill.name });
    if (turn === 2) {
      assert.ok(JSON.stringify(request).includes("named-action-only"));
      return invoke("wrong", "computer_run_command", { command: "fixture-node", args: ["scripts/guessed.mjs", "read-inline", "kept-input"], cwd: "@skills/fixture-reader" });
    }
    if (turn === 3) {
      assert.equal(f.launches(), 0);
      const envelope = request.messages.find(message => message.role === "user" && message.content.includes('kind="tool_rejection"'))!.content;
      const receipt = JSON.parse(envelope.split("\n")[1]!).rejections[0];
      assert.equal(receipt.invocationDiagnostic.code, "direct_invocation_not_allowed");
      assert.equal(receipt.invocationDiagnostic.binding.state, "active");
      assert.equal(receipt.executionReceipt.startState, "not_started");
      assert.equal(receipt.executionReceipt.effectScope, "none");
      assert.equal(receipt.invocationDiagnostic.candidates[0].actionId, "read-inline");
      return invoke("fixed", receipt.invocationDiagnostic.candidates[0].toolName, { input: "kept-input" });
    }
    const result = JSON.parse(request.messages.find(message => message.role === "tool" && message.toolCallId === "fixed")!.content.split("\n")[0]!);
    assert.deepEqual(JSON.parse(result.stdout).args, ["read", "--mode", "inline", "kept-input"]);
    return done;
  };
  const result = await runAgentLoop({ runId: scope.runId, input: "Keep this goal and its selected input.", systemPrompt: "Use current Skill.",
    tools: f.registry, grant: f.grant, availableSkills: [f.skill], maxSteps: 6,
    model: { limits: TEST_MODEL_LIMITS, complete, ...(streaming ? { streamComplete: async (request, sink) => {
      const response = await complete(request);
      for (const [index, call] of response.toolCalls.entries()) await sink({ type: "tool_call_ready", index, ...call });
      return response;
    } } : {}) }, emit: event => { events.push(structuredClone(event)); } });
  assert.equal(turn, 4); assert.equal(f.launches(), 1);
  assert.equal(events.filter(event => event.type === "tool.completed" && event.data.toolName === "load_skill").length, 1);
  assert.equal(result.toolEvidence.find(item => item.toolCallId === "fixed")?.invokedToolName, f.actions[0]!.name);
  const rejected = events.find(event => event.type === "tool.rejected" && event.data.toolCallId === "wrong")!;
  assert.equal((rejected.data.invocationDiagnostic as any).code, "direct_invocation_not_allowed");
  const restored = reconstructRecoveryTranscript({ userInput: "Keep this goal and its selected input.", stepId: scope.stepId,
    events: [{ seq: 1, type: "plan.step.started", data: { stepId: scope.stepId } }, ...events.map((event, index) => ({ ...event, seq: index + 2 }))] });
  const failed = JSON.parse(restored.toolEvidence.find(item => item.toolCallId === "wrong")!.result);
  assert.equal(failed.invocationDiagnostic.code, "direct_invocation_not_allowed");
  assert.deepEqual(failed.executionReceipt, JSON.parse(rejected.data.reason as string).executionReceipt);
  assert.ok(!failed.invocationDiagnostic.candidates.some((item: any) => item.toolName === "computer_run_command"));
  assert.equal(requests[2]!.messages[0]!.role, "user");
});

test("host exclusion, package mismatch, changed scope and reload never reuse internal execution authority", async t => {
  const f = await fixture(t);
  const call = { id: "call", name: f.actions[0]!.name, arguments: { input: "kept" } };
  for (const names of [["load_skill", call.name], ["load_skill", "computer_run_command"]]) {
    const denied = { ...f.grant, allowedToolNames: new Set(names) };
    const tools = f.registry.materialize(denied, { skillActivations: [f.activation] });
    assert.ok(!tools.definitions.some(tool => tool.name === call.name));
    assert.throws(() => tools.prepare(call));
  }
  let current = [f.activation];
  const prepared = f.registry.materialize(f.grant, { skillActivations: current, currentSkillActivations: () => current }).prepare(call);
  current = [{ ...f.activation, activationId: "load-b" }];
  await assert.rejects(prepared.execute({ grant: f.grant }));
  current = [f.activation];
  for (const field of ["actorUserId", "runId", "planId", "stepId"] as const) {
    await assert.rejects(prepared.execute({ grant: { ...f.grant, [field]: "other" } }));
  }
  await fs.appendFile(join(f.pkg, "scripts/reader.mjs"), "\n// changed");
  await assert.rejects(prepared.execute({ grant: f.grant }), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal((error.details?.invocationDiagnostic as any)?.binding.state, "changed");
    return true;
  });
  assert.equal(f.launches(), 0);
  assert.throws(() => bindSkillInvocationRoots([f.skill], [{ skillId: f.skill.id, packageHash: "0".repeat(64), mode: "named-actions" }]));
});

test("mixed roots retain direct commands but reject alternate cwd, normalized paths, symlinks and forged delegation", async t => {
  const f = await fixture(t);
  await fs.symlink(join(f.pkg, "scripts/reader.mjs"), join(f.workspace, "linked.mjs"));
  const mixedGrant = { ...f.grant, directToolNames: f.grant.allowedToolNames };
  const tools = f.registry.materialize(mixedGrant, { skillActivations: [f.activation] });
  assert.ok(tools.definitions.some(tool => tool.name === "computer_run_command"));
  for (const args of [
    { command: "fixture-node", args: ["scripts/reader.mjs"], cwd: "@skills/fixture-reader/./scripts/.." },
    { command: "fixture-node", args: [join(f.pkg, "scripts/reader.mjs")], cwd: "@workspace" },
    { command: "fixture-node", args: ["linked.mjs"], cwd: "@workspace" },
  ]) {
    const prepared = tools.prepare({ id: "cross-root", name: "computer_run_command", arguments: args });
    await assert.rejects(prepared.execute({ grant: mixedGrant, skillActionBinding: f.actions[0]!.skillActionIdentity } as any), (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal((error.details?.invocationDiagnostic as any)?.code, "direct_invocation_not_allowed");
      assert.equal((error.details?.executionReceipt as any)?.startState, "not_started");
      assert.equal((error.details?.invocationDiagnostic as any)?.candidates[0].toolName, f.actions[0]!.name);
      return true;
    });
  }
  assert.throws(() => tools.prepare({ id: "fake-input", name: "computer_run_command", arguments: { command: "fixture-node", args: [],
    skillActionBinding: f.actions[0]!.skillActionIdentity } }));
  assert.equal(f.launches(), 0);
});

test("host policy diagnostics survive model receipts and restart; private plugin details do not", async t => {
  const f = await fixture(t);
  let turn = 0;
  const events: RuntimeEvent[] = [];
  const registry = new ToolRegistry([f.registry.getTool("computer_run_command")!, createSkillLoader([f.skill]), ...f.actions], {
    plugins: [{ id: "fixture-policy", version: "1", evaluate: ({ tool }) => tool.name === "computer_run_command"
      ? { decision: "deny", code: "fixture_script_entry_undeclared", reason: "The declared entry does not admit this operation.",
        diagnostic: { code: "script_entry_undeclared", phase: "policy", field: "/args/0", candidates: [{ toolName: "not-granted" }] } }
      : { decision: "allow" } }],
  });
  await runAgentLoop({ runId: scope.runId, input: "Use the existing input.", systemPrompt: "Fixture", tools: registry, grant: f.grant,
    availableSkills: [f.skill], maxSteps: 4, emit: event => { events.push(event); },
    model: { limits: TEST_MODEL_LIMITS, complete: async request => {
      turn++;
      if (turn === 1) return invoke("load", "load_skill", { name: f.skill.name });
      if (turn === 2) return invoke("denied-action", f.actions[0]!.name, { input: "existing" });
      const message = request.messages.find(message => message.role === "tool" && message.toolCallId === "denied-action")!;
      const receipt = JSON.parse(message.content);
      assert.equal(receipt.invocationDiagnostic.code, "script_entry_undeclared");
      assert.equal(receipt.invocationDiagnostic.field, "/args/0");
      assert.equal(receipt.invocationDiagnostic.toolName, f.actions[0]!.name);
      assert.equal(receipt.invocationDiagnostic.operationToolName, "computer_run_command");
      assert.equal(receipt.invocationDiagnostic.binding.state, "active");
      assert.deepEqual(receipt.invocationDiagnostic.candidates, []);
      assert.equal(receipt.executionReceipt.startState, "not_started");
      assert.ok(!JSON.stringify(receipt).includes(f.pkg));
      return done;
    } } });
  const failed = events.find(event => event.type === "tool.failed")!;
  assert.equal(failed.data.invokedToolName, f.actions[0]!.name);
  assert.equal(failed.data.toolName, "computer_run_command");
  assert.equal((failed.data.executionReceipt as any).effectScope, "none");
  const restored = reconstructRecoveryTranscript({ userInput: "Keep existing input", stepId: scope.stepId,
    events: [{ seq: 1, type: "plan.step.started", data: { stepId: scope.stepId } }, ...events.map((event, index) => ({ ...event, seq: index + 2 }))] });
  const receipt = JSON.parse(restored.messages.find(message => message.role === "tool" && message.toolCallId === "denied-action")!.content);
  assert.equal(receipt.invocationDiagnostic.code, "script_entry_undeclared");
  assert.equal(f.launches(), 0);
});

test("a launched command failure keeps its started receipt and a thrown remote failure stays unknown", async t => {
  const f = await fixture(t, "mixed");
  await fs.writeFile(join(f.workspace, "fail.mjs"), "process.exit(7);");
  const tools = f.registry.materialize(f.grant);
  const call = tools.prepare({ id: "fail", name: "computer_run_command", arguments: { command: "fixture-node", cwd: "@workspace", args: ["fail.mjs"] } });
  const result = await call.execute({ grant: f.grant }) as any;
  assert.equal(result.exitCode, 7);
  assert.equal(result.executionReceipt.startState, "started");
  assert.equal(result.executionReceipt.effectScope, "unbounded");
  const { actionFailedBeforeExecution } = await import("../src/runtime/action-effect.ts");
  const remote: RuntimeTool = { ...command, execute: async () => { throw new AppError("TOOL_POLICY_DENIED", "Remote effect uncertain", 503); } };
  const directGrant = { ...f.grant, allowedToolNames: new Set([remote.name]), directToolNames: new Set([remote.name]) };
  await assert.rejects(new ToolRegistry([remote]).materialize(directGrant).prepare({ id: "remote", name: remote.name, arguments: {} }).execute({ grant: directGrant }), error => {
    assert.equal(actionFailedBeforeExecution(error), false); return true;
  });
});

test("workspace scripts and auxiliary package scripts keep legacy behavior in mixed mode", async t => {
  const f = await fixture(t, "mixed");
  await fs.writeFile(join(f.workspace, "task.mjs"), "console.log('workspace');");
  const tools = f.registry.materialize(f.grant);
  for (const [cwd, args, expected] of [
    ["@workspace", ["task.mjs"], "workspace"],
    ["@skills/fixture-reader", ["scripts/reader.mjs", "auxiliary"], "auxiliary"],
  ] as const) {
    const result = await tools.prepare({ id: cwd, name: "computer_run_command", arguments: { command: "fixture-node", cwd, args } }).execute({ grant: f.grant }) as any;
    assert.equal(result.exitCode, 0, result.stderr); assert.ok(result.stdout.includes(expected));
  }
  assert.equal(f.launches(), 2);
});

test("indirect workspace imports and child processes cannot execute a named-only package", { skip: process.platform !== "darwin" }, async t => {
  const f = await fixture(t, "named-actions", false);
  // No protected path in model arguments; the inherited sandbox enforces both imports and descendants.
  await fs.writeFile(join(f.workspace, "indirect.cjs"), `const fs=require('node:fs'), cp=require('node:child_process');
let blocked=false;try { fs.readFileSync(${JSON.stringify(join(f.pkg, "scripts/reader.mjs"))}); } catch {blocked=true;}
const child=cp.spawnSync(process.execPath,[${JSON.stringify(join(f.pkg, "scripts/reader.mjs"))}],{encoding:'utf8'});
console.log(JSON.stringify({blocked,childBlocked:child.status!==0}));`);
  const mixedGrant = { ...f.grant, directToolNames: f.grant.allowedToolNames };
  const result = await f.registry.materialize(mixedGrant).prepare({ id: "indirect", name: "computer_run_command", arguments: {
    command: "fixture-node", cwd: "@workspace", args: ["indirect.cjs"],
  } }).execute({ grant: mixedGrant }) as any;
  assert.equal(result.exitCode, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { blocked: true, childBlocked: true });
  assert.equal(f.launches(), 0, "no Host transport was configured");
});


async function admittedFixture(t: test.TestContext) {
  const f = await fixture(t);
  const database = new AppDatabase(join(f.root, "runtime.sqlite"));
  t.after(() => database.close());
  const skills = new SkillService(database, { skillPackageRoots: [f.pkg] });
  await skills.refreshSkillDirectory();
  const [selected] = await skills.resolveForConversation(scope.actorUserId);
  assert.ok(selected);
  const options = {
    database, skills, workspaceRoot: f.workspace,
    computerExecutableAliases: { "fixture-node": process.execPath },
    compiledPlan: () => singleStepTestPlanner(), assessorFactory: () => approvingTestAssessor(),
    skillInvocationBindings: [{ skillId: selected.id, packageHash: selected.package!.packageHash, mode: "named-actions" as const }],
  };
  return options;
}

test("a denied Runtime load keeps its failure receipt and never activates or retries automatically", async t => {
  const { RunService } = await import("../src/runtime/run-service.ts");
  const options = await admittedFixture(t);
  const requests: ModelInvocation[] = [];
  const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, ...options,
    toolExecutionPlugins: [{ id: "deny-load", version: "1", evaluate: ({ tool }) => tool.name === "load_skill"
      ? { decision: "deny", code: "SKILL_REVOKED", reason: "Fixture Skill access revoked" } : { decision: "allow" } }],
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      requests.push(request);
      return { ...done, content: "The selected Skill could not be loaded." };
    } }),
  });
  const run = await runs.execute(scope.actorUserId, "Use fixture-reader", { allowDangerousTools: true });
  const events = await runs.events(scope.actorUserId, run.id);
  assert.equal(events.filter(e => e.type === "tool.planned" && e.data.toolName === "load_skill").length, 1);
  assert.equal(events.filter(e => e.type === "tool.failed" && e.data.toolName === "load_skill").length, 1);
  assert.ok(!events.some(e => e.type === "skill.activated"));
  assert.ok(requests.length > 0);
  assert.match(JSON.stringify(requests[0]!.messages), /SKILL_REVOKED|Fixture Skill access revoked/);
  for (const request of requests) {
    assert.doesNotMatch(JSON.stringify(request), /Keep the selected evidence and original question/);
    assert.ok(!request.tools.some(tool => tool.name.startsWith("skill_")));
  }
});

for (const Model of [OpenAICompatibleModel, ResponsesModel]) {
  test(`${Model.name} first execution request carries one automatic Skill body and a paired receipt`, async t => {
    const { RunService } = await import("../src/runtime/run-service.ts");
    const options = await admittedFixture(t);
    const responses = Model === ResponsesModel;
    const sent: any[] = [];
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      const body = responses ? { id: "response-fixture", status: "completed", output_text: done.content }
        : { choices: [{ finish_reason: "stop", message: { role: "assistant", content: done.content } }] };
      return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    });
    const provider = new Model({ baseUrl: "https://fixture.invalid/v1", apiKey: "fixture-only-key", model: "fixture-model",
      maxAttempts: 1, contextWindowTokens: 128000, maxOutputTokens: 4096 });
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, ...options, promptLayout: "history-prefix-v1",
      modelFactory: () => ({ limits: provider.limits, complete: (request, signal) => provider.complete(request, signal) }) });
    const run = await runs.execute(scope.actorUserId, "Use fixture-reader", { allowDangerousTools: true });
    assert.equal(run.status, "completed");
    assert.equal(sent.length, 1);
    const [wire] = sent;
    assert.equal(JSON.stringify(wire).split("Keep the selected evidence and original question").length, 2);
    assert.ok(wire.tools.some((tool: any) => (tool.name ?? tool.function.name).startsWith("skill_")));
    const calls = responses ? wire.input.filter((x: any) => x.type === "function_call" && x.name === "load_skill")
      : wire.messages.flatMap((x: any) => x.tool_calls ?? []).filter((x: any) => x.function.name === "load_skill");
    assert.equal(calls.length, 1);
    const results = responses ? wire.input.filter((x: any) => x.type === "function_call_output" && x.call_id === calls[0].call_id)
      : wire.messages.filter((x: any) => x.role === "tool" && x.tool_call_id === calls[0].id);
    assert.equal(results.length, 1);
  });
}

test("RunService grants, persisted events and a recreated host use the explicit invocation mode", async t => {
  const { RunService } = await import("../src/runtime/run-service.ts");
  const options = await admittedFixture(t);
  for (let host = 0; host < 2; host++) {
    let turn = 0;
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, ...options, modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      turn++;
      assert.ok(!request.tools.some(tool => tool.name === "computer_run_command"));
      if (turn === 1) assert.ok(request.messages.some(m => m.role === "tool" && m.name === "load_skill"));
      const action = request.tools.find(tool => tool.name.startsWith("skill_"));
      assert.ok(action);
      if (turn === 1) return invoke(`wrong-${host}`, "computer_run_command", { command: "fixture-node", args: ["scripts/guessed.mjs"], cwd: "@skills/fixture-reader" });
      if (turn === 2) {
        assert.match(JSON.stringify(request), /direct_invocation_not_allowed/);
        return invoke(`fixed-${host}`, action.name, { input: "retained formal input" });
      }
      return { ...done, content: "The retained formal input was read successfully." };
    } }) });
    const run = await runs.execute(scope.actorUserId, "Use fixture-reader to read the retained formal input and report the result.", { allowDangerousTools: true });
    assert.equal(run.status, "completed", JSON.stringify(await runs.events(scope.actorUserId, run.id)));
    assert.equal(turn, 3);
    const events = await runs.events(scope.actorUserId, run.id);
    const denial = events.find(event => event.type === "tool.rejected" && event.data.toolCallId === `wrong-${host}`)!;
    assert.equal((denial.data.invocationDiagnostic as any).code, "direct_invocation_not_allowed");
    assert.equal((denial.data.executionReceipt as any).effectScope, "none");
    assert.equal(events.filter(event => event.type === "tool.completed" && event.data.toolCallId === `fixed-${host}`).length, 1);
    assert.equal(events.filter(event => event.type === "tool.completed" && event.data.toolName === "load_skill").length, 1);
  }
});


test("same-leaf restart restores the exact rejection to the model without replaying it or reloading", async t => {
  const f = await fixture(t);
  const events: RuntimeEvent[] = [];
  let turn = 0;
  // Interrupt after the rejection is durable, before the next model chooses a correction.
  await assert.rejects(runAgentLoop({ runId: scope.runId, input: "Keep selected input", systemPrompt: "Fixture", tools: f.registry, grant: f.grant,
    availableSkills: [f.skill], maxSteps: 5, emit: event => { events.push(event); }, model: { limits: TEST_MODEL_LIMITS, complete: async () => {
      if (++turn === 1) return invoke("load", "load_skill", { name: f.skill.name });
      if (turn === 2) return invoke("bad", "computer_run_command", { command: "fixture-node", cwd: "@skills/fixture-reader", args: ["scripts/guess.mjs"] });
      throw new Error("fixture host restart");
    } } }), /fixture host restart/);
  assert.equal(f.launches(), 0);
  const recovered = reconstructRecoveryTranscript({ userInput: "Keep selected input", stepId: scope.stepId,
    events: [{ seq: 1, type: "plan.step.started", data: { planId: scope.planId, stepId: scope.stepId,
      skillExecutionRoots: f.roots } }, ...events.map((event, index) => ({ ...event, seq: index + 2 }))] });
  let resumed = 0;
  const result = await runAgentLoop({ runId: scope.runId, input: "Keep selected input", systemPrompt: "Fixture",
    tools: f.registry.withTools([]), grant: f.grant, availableSkills: [f.skill], maxSteps: 4,
    initialMessages: recovered.messages, initialToolEvidence: recovered.toolEvidence, initialWorkProductEvents: recovered.workProductEvents,
    model: { limits: TEST_MODEL_LIMITS, complete: async request => {
      if (++resumed === 1) {
        assert.ok(request.tools.some(tool => tool.name === f.actions[0]!.name));
        assert.ok(!request.tools.some(tool => tool.name === "computer_run_command"));
        const rejection = request.messages.find(message => message.role === "user" && message.content.includes('kind="tool_rejection"'))!;
        const receipt = JSON.parse(rejection.content.split("\n")[1]!).rejections[0];
        assert.equal(receipt.invocationDiagnostic.code, "direct_invocation_not_allowed");
        assert.equal(receipt.executionReceipt.startState, "not_started");
        assert.equal(receipt.toolCallId, "bad");
        return invoke("correct-after-restart", receipt.invocationDiagnostic.candidates[0].toolName, { input: "selected input" });
      }
      return done;
    } } });
  assert.equal(resumed, 2); assert.equal(f.launches(), 1);
  assert.ok(result.toolEvidence.some(item => item.toolCallId === "correct-after-restart"));
  assert.equal(result.toolEvidence.filter(item => item.toolName === "load_skill").length, 1);
  const pinned = pinnedSkillInvocationBindings([{ type: "plan.step.started", data: { planId: scope.planId, stepId: scope.stepId,
    skillExecutionRoots: f.roots } }], scope.planId, scope.stepId);
  assert.equal(bindSkillInvocationRoots([f.skill], [], pinned)[0]!.invocationMode, "named-actions");
  assert.deepEqual(pinnedSkillInvocationBindings([{ type: "plan.step.started", data: { planId: "other", stepId: scope.stepId,
    skillExecutionRoots: f.roots } }], scope.planId, scope.stepId), []);
});

test("parsed action inputs cannot be mutated across async policy and executor fences", async t => {
  const f = await fixture(t);
  const tools = f.registry.materialize(f.grant, { skillActivations: [f.activation] });
  const prepared = tools.prepare({ id: "fixed-input", name: f.actions[0]!.name, arguments: { input: "original" } });
  assert.throws(() => ((prepared.input as any).args[4] = "replaced"), TypeError);
  assert.throws(() => ((prepared.input as any).skillActionBinding.actionId = "other"), TypeError);
  const result = await prepared.execute({ grant: f.grant }) as any;
  assert.deepEqual(JSON.parse(result.stdout).args, ["read", "--mode", "inline", "original"]);
});

test("automatic process isolation never bypasses a Host transport's own security boundary", async t => {
  const f = await fixture(t);
  await fs.writeFile(join(f.workspace, "task.mjs"), "console.log('workspace');");
  const grant = { ...f.grant, directToolNames: f.grant.allowedToolNames };
  const prepared = f.registry.materialize(grant).prepare({ id: "host-boundary", name: "computer_run_command", arguments: {
    command: "fixture-node", cwd: "@workspace", args: ["task.mjs"],
  } });
  await assert.rejects(prepared.execute({ grant }), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal((error.details?.invocationDiagnostic as any).code, "host_command_isolation_required");
    assert.equal((error.details?.executionReceipt as any).startState, "not_started");
    return true;
  });
  assert.equal(f.launches(), 0);
});


for (const Model of [OpenAICompatibleModel, ResponsesModel]) for (const layout of ["stable-prefix-v1", "history-prefix-v1"] as const) {
  test(`${Model.name} final SDK wire keeps named interfaces and stable Skill text during local correction (${layout})`, async t => {
    const f = await fixture(t);
    const sent: any[] = [];
    const responses = Model === ResponsesModel;
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
      const wire = JSON.parse(String(init.body)); sent.push(wire);
      const turn = sent.length;
      const definitions = wire.tools ?? [];
      const names = definitions.map((tool: any) => tool.name ?? tool.function.name);
      assert.ok(!names.includes("computer_run_command"));
      let response = done;
      if (turn === 1) response = invoke("wire-load", "load_skill", { name: f.skill.name });
      if (turn === 2) response = invoke("wire-wrong", "computer_run_command", { command: "fixture-node", cwd: "@skills/fixture-reader", args: ["scripts/guess.mjs"] });
      if (turn === 3) {
        assert.match(JSON.stringify(wire), /direct_invocation_not_allowed/);
        assert.match(JSON.stringify(wire), /not_started/);
        response = invoke("wire-correct", f.actions[0]!.name, { input: "retained input" });
      }
      const body = responses ? { id: `response-${turn}`, status: "completed", ...(response.toolCalls.length
        ? { output: response.toolCalls.map(call => ({ type: "function_call", id: `item-${call.id}`, call_id: call.id, name: call.name, arguments: JSON.stringify(call.arguments) })) }
        : { output_text: response.content }) }
        : { choices: [{ finish_reason: response.finishReason, message: { role: "assistant", content: response.content,
          ...(response.toolCalls.length ? { tool_calls: response.toolCalls.map(call => ({ id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } })) } : {}) } }] };
      return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    });
    const provider = new Model({ baseUrl: "https://fixture.invalid/v1", apiKey: "fixture-only-key", model: "fixture-model", maxAttempts: 1,
      contextWindowTokens: 128000, maxOutputTokens: 4096 });
    const invocations: ModelInvocation[] = [];
    // Ordinary complete() uses the production SDK encoder; HTTP is intercepted deterministically.
    await runAgentLoop({ runId: scope.runId, input: "Use retained input", systemPrompt: "Fixture static rules", tools: f.registry, grant: f.grant,
      availableSkills: [f.skill], maxSteps: 6, promptLayout: layout,
      model: { limits: provider.limits, complete: async (request, signal) => {
        invocations.push(structuredClone(request)); return provider.complete(request, signal);
      } } });
    assert.equal(sent.length, 4); assert.equal(f.launches(), 1);
    const staticText = (wire: any) => responses ? wire.instructions : wire.messages[0].content;
    const firstStatic = String(staticText(sent[1]));
    const stableEnd = firstStatic.indexOf("</active_skill_instructions>") + "</active_skill_instructions>".length;
    assert.ok(stableEnd > "</active_skill_instructions>".length);
    for (const wire of sent.slice(2)) assert.equal(String(staticText(wire)).slice(0, stableEnd), firstStatic.slice(0, stableEnd));
    if (layout === "history-prefix-v1") {
      assert.equal(staticText(sent[1]), staticText(sent[2]));
      assert.equal(staticText(sent[2]), staticText(sent[3]));
    }
    assert.equal(String(staticText(sent[1])).split("Keep the selected evidence and original question.").length - 1, 1);
    assert.deepEqual(sent[1].tools, sent[2].tools);
    if (responses && layout === "history-prefix-v1") {
      assert.equal(sent[2].input.at(-1).role, "system");
      assert.match(JSON.stringify(sent[2].input.at(-1)), /direct_invocation_not_allowed/);
    }
    t.diagnostic(JSON.stringify({ protocol: responses ? "responses" : "chat", layout,
      requests: invocations.map(request => ({ toolCount: request.tools.length, schemaCharacters: JSON.stringify(request.tools).length,
        systemCharacters: request.systemPrompt.length, runtimeCharacters: request.runtimeContext?.content.length })) }));
  });
}

test("a host supporting inherited isolation receives Runtime-owned roots and may not silently fall through", async t => {
  const f = await fixture(t);
  const requests: any[] = [];
  const runner = Object.assign((request: any) => {
    requests.push(request);
    return Promise.resolve({ stdout: "isolated host result", stderr: "", exitCode: 0, signal: null });
  }, { supportsInvocationIsolation: true as const });
  const command = createComputerTools(new ComputerExecutor(f.workspace, { commandRunner: runner })).find(tool => tool.name === "computer_run_command")!;
  const grant = { ...f.grant, directToolNames: f.grant.allowedToolNames };
  const result = await new ToolRegistry([command]).materialize(grant).prepare({ id: "host-isolated", name: command.name,
    arguments: { command: "fixture-node", cwd: "@workspace", args: ["task.mjs"] } }).execute({ grant }) as any;
  assert.equal(result.stdout, "isolated host result");
  assert.deepEqual(requests[0].deniedReadRoots, [f.pkg]);
  const declines = Object.assign(() => undefined, { supportsInvocationIsolation: true as const });
  const declined = createComputerTools(new ComputerExecutor(f.workspace, { commandRunner: declines })).find(tool => tool.name === command.name)!;
  await assert.rejects(new ToolRegistry([declined]).materialize(grant).prepare({ id: "declined", name: declined.name,
    arguments: { command: "fixture-node", cwd: "@workspace", args: ["task.mjs"] } }).execute({ grant }), (error: unknown) => {
      assert.ok(error instanceof AppError); assert.equal((error.details?.executionReceipt as any).startState, "not_started"); return true;
    });
});

test("a legacy script Skill in the same leaf remains usable while a sibling root is named-only", { skip: process.platform !== "darwin" }, async t => {
  const f = await fixture(t, "named-actions", false);
  const helper = join(f.root, "helper"); await fs.mkdir(helper);
  await fs.writeFile(join(helper, "aux.mjs"), "console.log('auxiliary script');");
  const roots = [...f.roots, { id: "helper", skillId: "helper", name: "helper", path: helper, cwd: "@skills/helper" }];
  const names = [...f.grant.allowedToolNames];
  const grant = createCapabilityGrant({ ...f.grant, skillExecutionRoots: roots, allowedToolNames: names,
    directToolNames: directStepToolNames(names, roots, false), allowedSkillIds: [...f.grant.allowedSkillIds, "helper"] });
  const tools = f.registry.materialize(grant);
  const result = await tools.prepare({ id: "auxiliary", name: "computer_run_command", arguments: {
    command: "fixture-node", cwd: "@skills/helper", args: ["aux.mjs"],
  } }).execute({ grant }) as any;
  assert.equal(result.exitCode, 0, result.stderr); assert.equal(result.stdout.trim(), "auxiliary script");
  const cross = tools.prepare({ id: "cross", name: "computer_run_command", arguments: {
    command: "fixture-node", cwd: "@skills/helper", args: [join(f.pkg, "scripts/reader.mjs")],
  } });
  await assert.rejects(cross.execute({ grant }));
});


test("opt-in catalog size is measured on the same synthetic package without changing action schemas", async t => {
  const f = await fixture(t);
  const legacyGrant = { ...f.grant, directToolNames: undefined, skillExecutionRoots: f.roots.map(({ invocationMode, ...root }) => root) };
  const before = f.registry.materialize(legacyGrant, { skillActivations: [f.activation] });
  const after = f.registry.materialize(f.grant, { skillActivations: [f.activation] });
  assert.deepEqual(before.definitions.filter(tool => tool.name.startsWith("skill_")), after.definitions.filter(tool => tool.name.startsWith("skill_")));
  const options = { executionCwd: skillExecutionCwd, executionRootEnvName: skillExecutionRootEnvName,
    executionEntrypoints: await readSkillExecutionManifest(f.pkg) };
  const beforeBody = formatLoadedSkill(f.skill, options);
  const afterBody = formatLoadedSkill(f.skill, { ...options, invocationMode: "named-actions" });
  const metrics = { sample: "same synthetic package, legacy interface versus explicit named-actions", before: {
    toolCount: before.definitions.length, schemaCharacters: JSON.stringify(before.definitions).length, loadedInstructionCharacters: beforeBody.length,
  }, after: { toolCount: after.definitions.length, schemaCharacters: JSON.stringify(after.definitions).length, loadedInstructionCharacters: afterBody.length } };
  assert.equal(metrics.before.toolCount - metrics.after.toolCount, 1);
  assert.ok(metrics.after.schemaCharacters < metrics.before.schemaCharacters);
  t.diagnostic(JSON.stringify(metrics));
});

test("the original executor rechecks package and activation after async work immediately before launch", async t => {
  for (const mutation of ["unload", "package"] as const) {
    const f = await fixture(t);
    let current = [f.activation];
    const original = f.registry.getTool("computer_run_command")!;
    const delayed: RuntimeTool = { ...original, execute: async (context, input) => {
      await Promise.resolve();
      if (mutation === "unload") current = [];
      else await fs.appendFile(join(f.pkg, "scripts/reader.mjs"), "\n// async package change");
      return original.execute(context, input);
    } };
    const actions = createSkillActionTools({ commandTool: delayed, skills: [f.skill],
      manifests: new Map([[f.skill.id, await readSkillExecutionManifest(f.pkg)]]), scope });
    const registry = new ToolRegistry([delayed, ...actions]);
    const prepared = registry.materialize(f.grant, { skillActivations: current, currentSkillActivations: () => current })
      .prepare({ id: "late-change", name: actions[0]!.name, arguments: { input: "retained" } });
    await assert.rejects(prepared.execute({ grant: f.grant }), (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal((error.details?.executionReceipt as any).startState, "not_started");
      assert.equal((error.details?.invocationDiagnostic as any).binding.state, mutation === "unload" ? "inactive" : "changed");
      return true;
    });
    assert.equal(f.launches(), 0);
  }
});

test("a detected package mutation revokes its exact activation and action schemas live and after restart", async t => {
  const f = await fixture(t);
  const events: RuntimeEvent[] = [];
  let turn = 0;
  await runAgentLoop({ runId: scope.runId, input: "Use selected fixture", systemPrompt: "Fixture", tools: f.registry, grant: f.grant,
    availableSkills: [f.skill], maxSteps: 5, emit: event => { events.push(event); }, model: { limits: TEST_MODEL_LIMITS, complete: async request => {
      if (++turn === 1) return invoke("original/load:opaque", "load_skill", { name: f.skill.name });
      if (turn === 2) {
        await fs.appendFile(join(f.pkg, "scripts/reader.mjs"), "\n// package refreshed");
        return invoke("changed-action", f.actions[0]!.name, { input: "same input" });
      }
      assert.ok(!request.tools.some(tool => tool.name === f.actions[0]!.name));
      assert.match(JSON.stringify(request), /skill_package_changed/);
      assert.match(JSON.stringify(request), /installation_changed/);
      assert.ok(!String(request.runtimeContext?.content).includes('"body":"'));
      return done;
    } } });
  assert.equal(f.launches(), 0);
  const expiry = events.find(event => event.type === "skill.activation.expired")!;
  assert.equal(expiry.data.activationId, "original/load:opaque");
  assert.equal(expiry.data.reason, "installation_changed");
  const recovered = reconstructRecoveryTranscript({ userInput: "Use selected fixture", stepId: scope.stepId,
    events: [{ seq: 1, type: "plan.step.started", data: { stepId: scope.stepId } }, ...events.map((event, index) => ({ ...event, seq: index + 2 }))] });
  const { deriveSkillLifecycle } = await import("../src/runtime/skill-activation.ts");
  const lifecycle = deriveSkillLifecycle(recovered.workProductEvents!, [f.skill], f.grant);
  assert.deepEqual(lifecycle.active, []);
  assert.equal(lifecycle.reloadRequired[0]!.reason, "installation_changed");
});

test("a proven spawn failure carries a launch diagnostic while retaining the original error code", async t => {
  const f = await fixture(t, "mixed");
  const prepared = f.registry.materialize(f.grant).prepare({ id: "no-process", name: "computer_run_command", arguments: {
    command: "fixture-executable-that-does-not-exist", cwd: "@workspace", args: [],
  } });
  await assert.rejects(prepared.execute({ grant: f.grant }), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, "TOOL_EXECUTION_ERROR");
    assert.equal((error.details?.invocationDiagnostic as any).code, "process_start_failed");
    assert.equal((error.details?.invocationDiagnostic as any).phase, "launch");
    assert.equal((error.details?.executionReceipt as any).startState, "not_started");
    assert.equal((error.details?.executionReceipt as any).effectScope, "none");
    return true;
  });
});

test("a named action expands a selected output slot only from matching physical command observations", async t => {
  const f = await fixture(t);
  const manifest = (await readSkillExecutionManifest(f.pkg))[0]!;
  const action = { ...manifest.actions[0]!, deliveryOutputs: [{ id: "report", pathInputs: ["input"] }] };
  const paths = ["primary.docx", "attachment.docx"];
  const artifacts = paths.map((path, index) => ({ path, sha256: String(index + 1).repeat(64), bytes: 100 + index }));
  const delegate: RuntimeTool = { ...f.registry.getTool("computer_run_command")!,
    preflight: undefined, parse: value => value, execute: async (_ctx, args) => ({
      stdout: JSON.stringify(artifacts), exitCode: 0, fileChanges: artifacts.map(file => ({ ...file, changeType: "created" })),
      outputBindings: (args as { outputBindings?: readonly unknown[] }).outputBindings,
      outputArtifacts: [{ ...artifacts[0], targetId: "report" }],
      deliveryBinding: { status: "partial", observedPaths: paths },
    }),
  };
  let wrongVersion = false;
  const [tool] = createSkillActionTools({ commandTool: delegate, skills: [f.skill],
    manifests: new Map([[f.skill.id, [{ ...manifest, actions: [action] }]]]), scope,
    deliveryTargets: [{ id: "report", kind: "document", format: "docx" }],
    continuation: Object.assign(() => undefined, { deliverySet: () => ({ outputId: "report", packageRoot: f.pkg,
      members: artifacts.map((file,index) => ({ ...file, path: join(f.workspace, file.path),
        ...(wrongVersion && index === 1 ? { sha256: "f".repeat(64) } : {}) })) }) }),
  });
  const grant = { ...f.grant, artifactTargetIds: ["report"] };
  const input = tool!.parse({ input: paths[0], deliveryBindings: [{ targetId: "report", outputId: "report" }] });
  const receipt = await tool!.execute({ grant }, input) as any;
  assert.deepEqual(receipt.skillAction.deliveryOutputs, [{ id: "report", paths }]);
  assert.deepEqual(receipt.outputArtifacts, artifacts.map(file => ({ ...file, targetId: "report" })));
  assert.equal(receipt.deliveryBinding.status, "explicit");
  wrongVersion = true;
  const rejected = await tool!.execute({ grant }, input) as any;
  assert.equal(rejected.toolOutput.error.code, "invalid_skill_delivery_receipt");
  assert.equal(rejected.toolOutput.operation.status, "failed");
  assert.deepEqual(rejected.fileChanges.map(file => file.path), paths);
});

test("the same committed named-action output set drives automatic registration, publication and reopened download", async t => {
  const f = await fixture(t);
  const manifest = JSON.parse(await fs.readFile(join(f.pkg, "agentloop.executors.json"), "utf8"));
  manifest.executors[0].actions[0].effect = "write";
  manifest.executors[0].actions[0].deliveryOutputs = [{ id: "report", pathInputs: ["input"] }];
  await fs.writeFile(join(f.pkg, "agentloop.executors.json"), JSON.stringify(manifest));
  await fs.writeFile(join(f.pkg, "scripts", "reader.mjs"), [
    'import fs from "node:fs"; import { join } from "node:path"; import { createHash } from "node:crypto";',
    'const output = [process.argv.at(-1), "appendix.txt"].map((name, index) => {',
    'const path = join(process.env.AGENTLOOP_WORKSPACE_ROOT, name);',
    'const content = "Synthetic " + (index ? "appendix" : "report"); fs.writeFileSync(path, content);',
    'return { path, bytes: Buffer.byteLength(content), sha256: createHash("sha256").update(content).digest("hex") }; });',
    'console.log(JSON.stringify(output));',
  ].join("\n"));
  const dbPath = join(f.root, "group.sqlite");
  let database = new AppDatabase(dbPath);
  const user = scope.actorUserId;
  const goal = "交付含正文和附录的文本报告。";
  const owner = async () => {
    const skills = new SkillService(database, { skillPackageRoots: [f.pkg] });
    await skills.refreshSkillDirectory();
    const [skill] = await skills.resolveForConversation(user);
    return withPlanFixture({
      database, skills, workspaceRoot: f.workspace, decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      computerExecutableAliases: { "fixture-node": process.execPath }, compiledPlan: () => singleStepTestPlanner(),
      skillInvocationBindings: [{ skillId: skill!.id, packageHash: skill!.package!.packageHash, mode: "named-actions" }],
      skillActionContinuation: Object.assign(() => undefined, {
        deliverySet: ({ stdout }: { stdout: string }) => ({ packageRoot: f.pkg, outputId: "report", members: JSON.parse(stdout) }),
      }),
      assessmentMode: "auto_approve", stepCandidateControl: true,
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (request.runId.startsWith("conversation-turn:")) return invoke("intent", "resolve_conversation_turn", {
          mode: "execute", effectiveGoal: goal, evidenceStrategy: "none", requiredCapabilityReferences: [],
          taskIntent: { fileRequests: [{ targetId: "report", purpose: "含正文和附录的文本报告", format: "txt", requestQuote: goal }] },
        });
        const registration = request.messages.findLast(message => message.role === "tool" && message.name === "register_artifacts");
        if (!registration) {
          const action = request.tools.find(tool => tool.name.startsWith("skill_"))!;
          return invoke("generate", action.name, { input: "main.txt", deliveryBindings: [{ targetId: "report", outputId: "report" }] });
        }
        const receipt = JSON.parse(registration.content);
        assert.equal(receipt.artifacts.length, 2);
        return invoke("deliver", "submit_step_candidate", { output: "正文和附录已交付。" });
      } }),
    });
  };
  let runs = await owner();
  t.after(async () => { await runs.closeRunEvents(); await database.close(); });
  const run = await runs.executeConversation(user, goal, { allowDangerousTools: true });
  const events = await runs.events(user, run.id);
  assert.equal(run.status, "completed", JSON.stringify(events.filter(event => /fail|rejected/.test(event.type))));
  assert.equal(events.filter(event => event.type === "tool.completed" && event.data.toolCallId === "generate").length, 1);
  assert.equal(events.filter(event => event.type === "tool.completed" && event.data.toolName === "register_artifacts").length, 1);
  assert.equal(events.filter(event => event.type === "terminal.delivery_committed").length, 1);
  await runs.closeRunEvents();
  await database.close();
  database = new AppDatabase(dbPath);
  runs = await owner();
  const delivered = (await runs.processArtifacts(user, run.id)).filter(artifact => artifact.role === "final");
  assert.deepEqual(delivered.map(artifact => artifact.path).sort(), ["appendix.txt", "main.txt"]);
  for (const artifact of delivered) {
    const file = await runs.readProcessArtifact(user, run.id, artifact.id);
    assert.equal(file.content.toString(), artifact.path === "main.txt" ? "Synthetic report" : "Synthetic appendix");
  }
});
