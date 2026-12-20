import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ComputerExecutor } from "../src/computer/computer-executor.ts";
import { runAgentLoop } from "../src/runtime/agent-loop.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import type { CapabilityGrant, ModelAdapter, ModelInvocation, ModelResponse, RuntimeEvent } from "../src/runtime/contracts.ts";
import { reconstructRecoveryTranscript } from "../src/runtime/recovery-transcript.ts";
import { inspectSkillPackage } from "../src/skills/skill-package.ts";
import { readSkillExecutionManifest } from "../src/skills/skill-execution-manifest.ts";
import type { PrivateSkill } from "../src/skills/skill-service.ts";
import { createComputerTools } from "../src/tools/computer-tools.ts";
import { createSkillActionTools } from "../src/tools/skill-action-tools.ts";
import { createSkillLoader } from "../src/tools/skill-loader.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";
import { AppError } from "../src/shared/errors.ts";
import { TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

const scope = { actorUserId: "catalog-owner", runId: "catalog-run", planId: "catalog-plan", stepId: "catalog-step" };
const done: ModelResponse = { content: "The requested fixture work is complete.", finishReason: "stop", toolCalls: [] };
const invoke = (id: string, name: string, args: unknown = {}): ModelResponse => ({ content: "", finishReason: "tool_calls", toolCalls: [{ id, name, arguments: args }] });
const actionNames = (request: ModelInvocation) => request.tools.filter(tool => tool.name.startsWith("skill_")).map(tool => tool.name).sort();
async function fixture(t: test.TestContext) {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "skill-model-catalog-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace"); await fs.mkdir(workspace);
  const skills: PrivateSkill[] = [];
  for (const name of ["text-search", "image-inspection"]) {
    const packageRoot = join(root, name); await fs.mkdir(join(packageRoot, "scripts"), { recursive: true });
    await fs.writeFile(join(packageRoot, "SKILL.md"), `---\nname: ${name}\ndescription: A bounded fixture package\n---\nPreserve this exact instruction: \\ quoted \" text 中文.\nSee references/input.md for domain guidance.\n`);
    await fs.writeFile(join(packageRoot, "scripts/task.mjs"), "process.stdout.write(process.argv[2]);");
    await fs.writeFile(join(packageRoot, "agentloop.executors.json"), JSON.stringify({ schema: "agentloop.skillExecutors/v2", executors: [{
      id: "catalog", description: "Fixture package interface", command: "fixture-node", script: "scripts/task.mjs", actions: Array.from({ length: 3 }, (_, index) => ({
        id: `inspect-${index}`, description: `Inspect declared fixture ${index}`, effect: "read", replayPolicy: "never",
        inputs: [{ name: "request", description: "The exact structured producer input", required: true, serialization: "json", schema: {
          type: "object", additionalProperties: false, required: ["text", "count", "enabled"], properties: {
            text: { type: "string" }, count: { type: "integer", minimum: 0 }, enabled: { type: "boolean" },
          },
        } }], args: ["{{request}}"], result: "The exact request as producer output",
      })) }] }));
    const inspection = await inspectSkillPackage(packageRoot);
    skills.push({ id: `installed:${name}`, name, ownerUserId: scope.actorUserId, sourceKind: "package", version: 1, updatedAt: 0,
      description: inspection.description, instructions: inspection.instructions, contentHash: inspection.packageHash,
      package: { root: packageRoot, packageHash: inspection.packageHash, entrypointPath: "SKILL.md", fileCount: inspection.fileCount, totalBytes: inspection.totalBytes } });
  }
  const manifests = new Map(await Promise.all(skills.map(async skill => [skill.id, await readSkillExecutionManifest(skill.package!.root)] as const)));
  const core = createComputerTools(new ComputerExecutor(workspace, { executableAliases: { "fixture-node": process.execPath } }));
  const command = core.find(tool => tool.name === "computer_run_command")!;
  const actions = createSkillActionTools({ commandTool: command, skills, manifests, scope });
  const registry = new ToolRegistry([...core, createSkillLoader(skills), ...actions]);
  const grant = createCapabilityGrant({ ...scope, depth: 0, workspaceRoot: workspace,
    allowedToolNames: ["load_skill", "computer_run_command", "computer_read_file", ...actions.map(tool => tool.name)], allowedSkillIds: skills.map(skill => skill.id),
    skillExecutionRoots: skills.map(skill => ({ id: `root:${skill.id}`, skillId: skill.id, name: skill.name, path: skill.package!.root, cwd: `@skills/${skill.name}` })),
  });
  return { root, workspace, skills, actions, registry, grant };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function execute(f: Fixture, respond: (request: ModelInvocation, turn: number) => ModelResponse | Promise<ModelResponse>, options: {
  events?: RuntimeEvent[]; initialEvents?: RuntimeEvent[]; initialMessages?: ModelInvocation["messages"]; grant?: CapabilityGrant; registry?: ToolRegistry;
  streaming?: boolean; emit?: (event: RuntimeEvent) => Promise<void> | void;
} = {}) {
  const requests: ModelInvocation[] = [];
  const events = options.events ?? [];
  const complete: ModelAdapter["complete"] = async request => {
    requests.push(structuredClone(request)); return await respond(request, requests.length);
  };
  const model: ModelAdapter = { limits: TEST_MODEL_LIMITS, complete,
    ...(options.streaming ? { streamComplete: async (request, sink) => {
      const response = await complete(request);
      for (const [index, call] of response.toolCalls.entries()) await sink({ type: "tool_call_ready", index, ...call });
      return response;
    } } : {}),
  };
  const result = await runAgentLoop({ runId: (options.grant ?? f.grant).runId, input: "Inspect the authorized fixture request.", systemPrompt: "Use the selected Skill when needed.",
    tools: options.registry ?? f.registry, grant: options.grant ?? f.grant, availableSkills: f.skills, model, maxSteps: 8,
    ...(options.initialEvents ? { initialWorkProductEvents: options.initialEvents } : {}),
    ...(options.initialMessages ? { initialMessages: options.initialMessages } : {}),
    emit: async event => { await options.emit?.(event); events.push(structuredClone(event)); },
  });
  return { result, requests, events };
}
const payload = { request: { text: ' 中文 " \\ $(literal) ', count: 4, enabled: false } };

test("an executor ID fails explicitly and offers only current-step Skill identities for correction", async t => {
  const f = await fixture(t);
  const grant = { ...f.grant, allowedSkillIds: new Set([f.skills[0]!.id]) };
  const loader = createSkillLoader(f.skills);
  await assert.rejects(loader.execute({ grant }, loader.parse({ name: "catalog" })), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, "NOT_FOUND");
    assert.match(error.message, /not an executor ID/);
    assert.ok(error.message.includes(f.skills[0]!.name));
    assert.ok(!error.message.includes(f.skills[1]!.name), "an unauthorized Skill must not enter recovery hints");
    return true;
  });
  await assert.rejects(loader.execute({ grant }, loader.parse({ name: f.skills[1]!.name })), /Skill not found$/);
  const execution = await execute(f, (request, turn) => {
    if (turn === 1) return invoke("executor-as-skill", "load_skill", { name: "catalog" });
    if (turn === 2) {
      assert.deepEqual(actionNames(request), [], "failed load activates no actions");
      assert.ok(JSON.stringify(request).includes("Authorized Skill names"));
      return invoke("correct-load", "load_skill", { name: f.skills[0]!.name });
    }
    assert.deepEqual(actionNames(request), f.actions.slice(0, 3).map(tool => tool.name).sort());
    return done;
  }, { grant });
  assert.equal(execution.requests.length, 3);
  assert.deepEqual(execution.result.activatedSkillNames, [f.skills[0]!.name]);
  assert.ok(!execution.events.some(event => event.type === "tool.completed" && event.data.toolCallId === "executor-as-skill"));
});

for (const streaming of [false, true]) test(`final ${streaming ? "streaming" : "ordinary"} requests expand only committed loaded Skills and keep their entire action set`, async t => {
  const f = await fixture(t);
  const firstNames = f.actions.slice(0, 3).map(tool => tool.name).sort();
  const allNames = f.actions.map(tool => tool.name).sort();
  const execution = await execute(f, (request, turn) => {
    assert.ok(request.tools.some(tool => tool.name === "load_skill"));
    assert.ok(request.tools.some(tool => tool.name === "computer_run_command"), "general capabilities remain authorized");
    assert.deepEqual(actionNames(request), turn === 1 ? [] : turn === 2 ? firstNames : allNames);
    if (turn === 1) return invoke("load-text", "load_skill", { name: f.skills[0]!.name });
    if (turn === 2) return invoke("load-image", "load_skill", { name: f.skills[1]!.name, retainSkills: [f.skills[0]!.name] });
    if (turn === 3) {
      const definition = request.tools.find(tool => tool.name === f.actions[0]!.name)!;
      const requestSchema = (definition.inputSchema.properties as any).request;
      assert.deepEqual(requestSchema.required, ["text", "count", "enabled"]);
      assert.equal(requestSchema.properties.enabled.type, "boolean");
      assert.equal(requestSchema.additionalProperties, false);
      return invoke("inspect", f.actions[0]!.name, payload);
    }
    return done;
  }, { streaming });
  assert.equal(execution.requests.length, 4, "load actions and normal work require no interface-discovery or maintenance model round");
  const action = execution.result.toolEvidence.find(item => item.toolCallId === "inspect")!;
  assert.deepEqual(JSON.parse(JSON.parse(action.result).stdout), payload.request);
  assert.equal(action.invokedToolName, f.actions[0]!.name);
  assert.equal(execution.events.filter(event => event.type === "tool.result_committed" && event.data.toolCallId === "inspect").length, 1);
  const loads = execution.result.toolEvidence.filter(item => item.toolName === "load_skill");
  for (const load of loads) {
    assert.match(load.result, /Preserve this exact instruction/);
    assert.match(load.result, /references\/input\.md/);
    assert.doesNotMatch(load.result, /<args>|<input name=|command="fixture-node"|script="scripts\/task\.mjs"/);
  }
});

for (const streaming of [false, true]) test(`request snapshot rejects load plus an unseen sibling action (${streaming ? "streaming" : "ordinary"})`, async t => {
  const f = await fixture(t);
  const execution = await execute(f, (request, turn) => {
    if (turn === 1) {
      assert.deepEqual(actionNames(request), []);
      return { content: "", finishReason: "tool_calls", toolCalls: [
        { id: "load", name: "load_skill", arguments: { name: f.skills[0]!.name } },
        { id: "unseen", name: f.actions[0]!.name, arguments: payload },
      ] };
    }
    assert.equal(actionNames(request).length, 3);
    return turn === 2 ? invoke("now-visible", f.actions[0]!.name, payload) : done;
  }, { streaming });
  const unseen = execution.result.toolEvidence.find(item => item.toolCallId === "unseen")!;
  assert.equal(unseen.failurePhase, "prepare"); assert.equal(unseen.invocationStatus, "rejected");
  assert.equal(execution.events.some(event => event.type === "tool.dispatched" && event.data.toolCallId === "unseen"), false);
  assert.equal(execution.events.filter(event => event.type === "tool.completed" && event.data.invokedToolName === f.actions[0]!.name).length, 1);
});

for (const failure of ["not-found", "policy-denied", "cancelled"]) test(`a ${failure} load leaves the final model catalog unexpanded`, async t => {
  const f = await fixture(t);
  const loader = createSkillLoader(f.skills);
  const registry = failure === "not-found" ? f.registry : new ToolRegistry([
    ...createComputerTools(new ComputerExecutor(f.workspace)), ...f.actions,
    { ...loader, execute: async () => { throw new AppError(failure === "cancelled" ? "CANCELLED" : "TOOL_POLICY_DENIED", failure, 403); } },
  ]);
  const execution = await execute(f, (request, turn) => {
    assert.deepEqual(actionNames(request), []);
    return turn === 1 ? invoke("failed-load", "load_skill", { name: failure === "not-found" ? "unknown-package" : f.skills[0]!.name }) : done;
  }, { registry });
  assert.ok(execution.result.toolEvidence.find(item => item.toolCallId === "failed-load")!.isError);
  assert.equal(execution.events.some(event => event.type === "skill.activated"), false);
});

test("recovered formal load facts survive absence of native Skill messages and keep package/owner/Run/Plan/Step boundaries", async t => {
  const f = await fixture(t);
  const execution = await execute(f, (_request, turn) => turn === 1 ? invoke("load", "load_skill", { name: f.skills[0]!.name }) : done);
  const stored = [{ seq: 1, type: "plan.step.started", data: { stepId: scope.stepId } }, ...execution.events.map((event, index) => ({ ...event, seq: index + 2 }))];
  const restored = reconstructRecoveryTranscript({ userInput: "Inspect", stepId: scope.stepId, events: stored });
  const noBodyMessages = [{ role: "user" as const, content: "Continue the current fixture work from formal records." }];
  const expected = f.actions.slice(0, 3).map(tool => tool.name).sort();
  for (const initialMessages of [restored.messages, noBodyMessages]) {
    const resumed = await execute(f, request => { assert.deepEqual(actionNames(request), expected); return done; }, { initialEvents: restored.workProductEvents, initialMessages });
    assert.equal(resumed.requests.length, 1);
  }
  for (const patch of [ { actorUserId: "other-owner" }, { runId: "other-run" }, { planId: "other-plan" }, { stepId: "other-step" },
    { allowedSkillIds: new Set<string>() }, { allowedToolNames: new Set(["load_skill", "computer_run_command"]) }, { skillExecutionRoots: [] } ]) {
    await execute(f, request => { assert.deepEqual(actionNames(request), []); return done; }, { initialEvents: restored.workProductEvents, initialMessages: noBodyMessages, grant: { ...f.grant, ...patch } });
  }
  const changedSkill = { ...f.skills[0]!, contentHash: "b".repeat(64), package: { ...f.skills[0]!.package!, packageHash: "b".repeat(64) } };
  const changed = { ...f, skills: [changedSkill, f.skills[1]!] };
  await execute(changed, request => { assert.deepEqual(actionNames(request), []); return done; }, { initialEvents: restored.workProductEvents, initialMessages: noBodyMessages });
  // Provider messages alone are content; successful old text is not a new scoped formal load.
  await execute(f, request => { assert.deepEqual(actionNames(request), []); return done; }, { initialMessages: restored.messages });
});

test("a rejected persistence commit cannot activate its successful-looking load output", async t => {
  const f = await fixture(t);
  let failedCommit = false;
  const events: RuntimeEvent[] = [];
  await assert.rejects(execute(f, (request, turn) => {
    assert.deepEqual(actionNames(request), []);
    return turn === 1 ? invoke("uncommitted-load", "load_skill", { name: f.skills[0]!.name }) : done;
  }, { events, emit: event => {
    if (event.type === "tool.completed" && event.data.toolCallId === "uncommitted-load") {
      failedCommit = true; throw new AppError("INTERNAL_ERROR", "fixture completion commit rejected", 500);
    }
  } }), (error: any) => error.code === "TOOL_EXECUTION_ERROR" && error.details?.reason === "tool_result_handoff_failed");
  assert.equal(failedCommit, true);
  assert.equal(events.some(event => event.type === "skill.activated"), false);
  assert.equal(events.some(event => event.type === "tool.completed" && event.data.toolCallId === "uncommitted-load"), false);
  await execute(f, request => { assert.deepEqual(actionNames(request), []); return done; }, { initialEvents: events });
});

test("shared context protocol remains present exactly once in the actual request while domain schemas and evidence semantics survive", async t => {
  const f = await fixture(t);
  await execute(f, (request, turn) => {
    const context = request.runtimeContext?.content ?? "";
    assert.equal(context.split('<runtime_decision_context_protocol source="server">').length - 1, 1);
    const match = context.match(/<runtime_decision_context_protocol source="server">\n([^\n]+)\n/);
    assert.ok(match);
    const protocol = JSON.parse(match[1]!);
    assert.deepEqual(protocol.schema.properties.decision.required, ["target", "progress", "remaining", "purpose", "evidence", "disposition"]);
    if (turn === 2) {
      assert.ok(protocol.schema.properties.updates.items.required.includes("evidence"));
      assert.deepEqual(protocol.schema.properties.updates.items.properties.disposition.enum, ["carry", "retain"]);
    }
    for (const tool of request.tools) {
      const envelope = (tool.inputSchema.properties as any)?._agentloopContext;
      if (envelope !== undefined) {
        assert.equal(envelope.properties.decision.type, "object");
        assert.equal(envelope.properties.decision.properties, undefined, "the shared protocol is not copied into each tool");
      }
    }
    return turn === 1 ? invoke("load", "load_skill", { name: f.skills[0]!.name }) : done;
  });
});

test("an actual admitted compaction can remove the loader body without revoking the formal action directory", async t => {
  const { ContextAssembler } = await import("../src/runtime/context-assembler.ts");
  const f = await fixture(t);
  const execution = await execute(f, (_request, turn) => turn === 1 ? invoke("load", "load_skill", { name: f.skills[0]!.name }) : done);
  const messages = [...execution.result.messages];
  for (let index = 0; index < 8; index++) messages.push(
    { role: "assistant", content: `Historical inspection ${index}`, toolCalls: [{ id: `historical-${index}`, name: "computer_read_file", arguments: { path: "fixture.txt" } }] },
    { role: "tool", toolCallId: `historical-${index}`, name: "computer_read_file", content: "resolved history ".repeat(400), isError: false },
  );
  const events: RuntimeEvent[] = [];
  const assembler = new ContextAssembler({ runId: scope.runId, systemPrompt: "Preserve the goal and exact source authority.",
    runtimeContext: { phase: "execution", content: "Continue the bounded fixture." },
    model: { limits: { contextWindowTokens: 16000, maxOutputTokens: 2048 }, complete: async request => {
      assert.equal(request.phase, "compaction"); return { ...done, content: [
        "## Goal\nContinue the fixture inspection.", "## Constraints & Preferences\n- Keep authorized scopes and package identity.",
        "## Progress\n### Done\n- Skill loaded; historical inspections finished.",
        "## Evidence\n- Original receipts are persisted.", "## Next Steps\n1. Continue normal work.",
        "## Critical Context\n- No external publication is authorized.",
      ].join("\n") };
    } }, policy: { executionHistoryProjection: "canonical", preserveRecentTokens: 1000, pruneProtectTokens: 1000, proactiveCompactionTokens: 2500 },
    emit: event => { events.push(event); },
  });
  assert.equal(await assembler.forceCompactForCompletionRepair(messages, []), true);
  const projected = await assembler.assemble(messages, []);
  assert.ok(events.some(event => event.type === "context.compacted"));
  assert.equal(projected.messages.some(message => message.role === "tool" && message.name === "load_skill"), false);
  await execute(f, request => { assert.equal(actionNames(request).length, 3); return done; }, {
    initialMessages: projected.messages, initialEvents: execution.events,
  });
});

for (const provider of ["chat-completions", "responses"] as const) test(`the ${provider} wire preserves compact native envelopes and the single full shared protocol`, async () => {
  const { OpenAICompatibleModel, ResponsesModel } = await import("../src/runtime/models.ts");
  const { decisionContextToolDefinitions } = await import("../src/runtime/decision-context-transport.ts");
  const projected = decisionContextToolDefinitions([{ name: "fixture_action", description: "Read exact input", inputSchema: {
    type: "object", additionalProperties: false, required: ["request"], properties: { request: { type: "string" } },
  } }]);
  const originalFetch = globalThis.fetch;
  let captured = false;
  globalThis.fetch = async (_url, init) => {
    captured = true;
    const body = JSON.parse(String(init?.body));
    const tool = provider === "responses" ? body.tools[0] : body.tools[0].function;
    assert.deepEqual(tool.parameters, projected.definitions[0]!.inputSchema);
    assert.deepEqual(tool.parameters.properties._agentloopContext.properties.decision, { type: "object" });
    assert.equal(tool.parameters.properties.request.type, "string");
    assert.equal(JSON.stringify(body).split("runtime_decision_context_protocol").length - 1, 2, "one opening and one closing tag survive adapter encoding");
    assert.ok(JSON.stringify(body).includes("disposition"));
    return new Response(JSON.stringify(provider === "responses" ? { status: "completed", output_text: "done" }
      : { choices: [{ finish_reason: "stop", message: { content: "done" } }] }), { headers: { "content-type": "application/json" } });
  };
  try {
    const Model = provider === "responses" ? ResponsesModel : OpenAICompatibleModel;
    const adapter = new Model({ baseUrl: "https://fixture.invalid/v1", apiKey: "fixture-only", model: "fixture", contextWindowTokens: 128000, maxOutputTokens: 4096, maxAttempts: 1 });
    await adapter.complete({ runId: "wire-fixture", phase: "execution", systemPrompt: "Inspect the authorized source.", messages: [{ role: "user", content: "Inspect" }],
      runtimeContext: { id: "context", phase: "execution", content: `<runtime_decision_context_protocol source="server">\n${projected.protocol}\n</runtime_decision_context_protocol>` }, tools: projected.definitions });
    assert.equal(captured, true);
  } finally { globalThis.fetch = originalFetch; }
});

for (const streaming of [false, true]) test(`a committed default switch unloads the previous tools and reloading switches back (${streaming ? "streaming" : "ordinary"})`, async t => {
  const f = await fixture(t);
  const a = f.actions.slice(0, 3).map(tool => tool.name).sort();
  const b = f.actions.slice(3).map(tool => tool.name).sort();
  const execution = await execute(f, (request, turn) => {
    assert.deepEqual(actionNames(request), turn === 1 ? [] : turn <= 3 || turn === 7 ? a : b);
    if (turn === 1 || turn === 6) return invoke(`load-a-${turn}`, "load_skill", { name: f.skills[0]!.name });
    if (turn === 2) return invoke("use-a", f.actions[0]!.name, payload);
    if (turn === 3) return invoke("switch-b", "load_skill", { name: f.skills[1]!.name });
    if (turn === 4) return invoke("stale-a", f.actions[0]!.name, payload);
    if (turn === 5) return invoke("use-b", f.actions[3]!.name, payload);
    return done;
  }, { streaming });
  assert.equal(execution.requests.length, 7);
  t.diagnostic(JSON.stringify({ contract: "A-use-switch-B-use-switch-A", streaming,
    requests: execution.requests.map((request, index) => ({ turn: index + 1, tools: request.tools.length,
      skillTools: actionNames(request).length, schemaCharacters: JSON.stringify(request.tools).length })) }));
  const stale = execution.result.toolEvidence.find(item => item.toolCallId === "stale-a")!;
  assert.equal(stale.invocationStatus, "rejected"); assert.equal(stale.failurePhase, "prepare");
  assert.equal(execution.events.some(event => event.type === "tool.dispatched" && event.data.toolCallId === "stale-a"), false);
  assert.deepEqual(execution.result.activatedSkillNames.sort(), f.skills.map(skill => skill.name).sort(), "assessment retains historical usage of unloaded Skills");
  assert.ok(execution.result.toolEvidence.some(item => item.toolCallId === "use-a" && !item.isError));
  assert.ok(execution.result.toolEvidence.some(item => item.toolCallId === "use-b" && !item.isError));
  const resumed = await execute(f, request => { assert.deepEqual(actionNames(request), a); return done; }, { initialEvents: execution.events,
    initialMessages: [{ role: "user", content: "Resume after the completed Skill handoff." }] });
  assert.deepEqual(resumed.result.activatedSkillNames.sort(), f.skills.map(skill => skill.name).sort());
});

for (const failure of ["unknown", "denied", "cancelled", "commit-rejected"]) test(`failed switching (${failure}) preserves the previous active tool set`, async t => {
  const f = await fixture(t); const loader = createSkillLoader(f.skills);
  const registry = failure === "unknown" || failure === "commit-rejected" ? f.registry : new ToolRegistry([
    ...createComputerTools(new ComputerExecutor(f.workspace)), ...f.actions,
    { ...loader, execute: async (context, input) => {
      if ((input as any).name === f.skills[1]!.name) throw new AppError(failure === "cancelled" ? "CANCELLED" : "TOOL_POLICY_DENIED", failure, 403);
      return await loader.execute(context, input);
    } },
  ]);
  const expected = f.actions.slice(0, 3).map(tool => tool.name).sort();
  const events: RuntimeEvent[] = [];
  const execution = execute(f, (request, turn) => {
    assert.deepEqual(actionNames(request), turn === 1 ? [] : expected);
    if (turn === 1) return invoke("load-a", "load_skill", { name: f.skills[0]!.name });
    if (turn === 2) return invoke("load-b-failed", "load_skill", { name: failure === "unknown" ? "missing-skill" : f.skills[1]!.name });
    return done;
  }, { registry, events, emit: event => {
    if (failure === "commit-rejected" && event.type === "tool.completed" && event.data.toolCallId === "load-b-failed") throw new AppError("INTERNAL_ERROR", "failed switch commit", 500);
  } });
  if (failure === "commit-rejected") await assert.rejects(execution, (error: any) => error.code === "TOOL_EXECUTION_ERROR" && error.details?.reason === "tool_result_handoff_failed");
  else await execution;
  assert.equal(events.some(event => event.type === "tool.completed" && event.data.toolCallId === "load-b-failed"), false);
  await execute(f, request => { assert.deepEqual(actionNames(request), expected); return done; }, { initialEvents: events });
});

test("explicit retention composes active Skills; omitting it later releases the others without erasing their Results", async t => {
  const f = await fixture(t); const all = f.actions.map(tool => tool.name).sort(); const b = f.actions.slice(3).map(tool => tool.name).sort();
  const execution = await execute(f, (request, turn) => {
    assert.deepEqual(actionNames(request), turn === 1 ? [] : turn === 2 ? f.actions.slice(0, 3).map(tool => tool.name).sort() : turn === 3 ? all : b);
    if (turn === 1) return invoke("load-a", "load_skill", { name: f.skills[0]!.name });
    if (turn === 2) return invoke("compose-b", "load_skill", { name: f.skills[1]!.id, retainSkills: [f.skills[0]!.id] });
    if (turn === 3) return invoke("release-a", "load_skill", { name: f.skills[1]!.name, retainSkills: [] });
    return done;
  });
  await execute(f, request => { assert.deepEqual(actionNames(request), b); return done; }, { initialEvents: execution.events });
  assert.equal(execution.events.filter(event => event.type === "tool.completed" && event.data.toolName === "load_skill").length, 3);
  const aLoad = execution.events.find(event => event.type === "tool.completed" && event.data.toolCallId === "load-a")!;
  assert.ok(String(aLoad.data.result).includes(f.skills[0]!.instructions));
});

test("inactive or duplicate retention is rejected before loading and cannot reactivate a retired Skill", async t => {
  const f = await fixture(t); const b = f.actions.slice(3).map(tool => tool.name).sort();
  const execution = await execute(f, (request, turn) => {
    if (turn === 1) return invoke("load-a", "load_skill", { name: f.skills[0]!.name });
    if (turn === 2) return invoke("switch-b", "load_skill", { name: f.skills[1]!.name });
    assert.deepEqual(actionNames(request), b);
    if (turn === 3) return invoke("invalid-retain", "load_skill", { name: f.skills[1]!.name, retainSkills: [f.skills[0]!.name] });
    if (turn === 4) return invoke("duplicate-alias", "load_skill", { name: f.skills[1]!.name, retainSkills: [f.skills[1]!.name, f.skills[1]!.id] });
    return done;
  });
  for (const id of ["invalid-retain", "duplicate-alias"]) {
    assert.equal(execution.result.toolEvidence.find(item => item.toolCallId === id)!.failurePhase, "prepare");
    assert.equal(execution.events.some(event => event.type === "tool.dispatched" && event.data.toolCallId === id), false);
  }
});

test("a revoked or replaced current Skill never resurrects a previously unloaded Skill during recovery", async t => {
  const f = await fixture(t);
  const execution = await execute(f, (_request, turn) => turn < 3 ? invoke(`load-${turn}`, "load_skill", { name: f.skills[turn - 1]!.name }) : done);
  for (const changed of [
    { ...f, grant: { ...f.grant, allowedSkillIds: new Set([f.skills[0]!.id]) } },
    { ...f, skills: [f.skills[0]!, { ...f.skills[1]!, contentHash: "new-content" }] },
    { ...f, skills: [f.skills[0]!, { ...f.skills[1]!, package: { ...f.skills[1]!.package!, packageHash: "new-package" } }] },
  ]) await execute(changed, request => { assert.deepEqual(actionNames(request), []); return done; }, { initialEvents: execution.events });
});

test("switching to a knowledge-only Skill unloads the former package tools", async t => {
  const f = await fixture(t);
  const knowledge: PrivateSkill = { id: "knowledge", name: "knowledge", ownerUserId: scope.actorUserId,
    description: "Instructions without actions", instructions: "Keep this exact knowledge instruction.", version: 1, sourceKind: "inline", contentHash: "knowledge-hash", updatedAt: 0 } as PrivateSkill;
  const expanded = { ...f, skills: [...f.skills, knowledge], grant: { ...f.grant, allowedSkillIds: new Set([...f.grant.allowedSkillIds, knowledge.id]) },
    registry: new ToolRegistry([...createComputerTools(new ComputerExecutor(f.workspace)), ...f.actions, createSkillLoader([...f.skills, knowledge])]) };
  const execution = await execute(expanded, (request, turn) => {
    assert.deepEqual(actionNames(request), turn === 2 ? f.actions.slice(0, 3).map(tool => tool.name).sort() : []);
    if (turn === 1) return invoke("load-actions", "load_skill", { name: f.skills[0]!.name });
    if (turn === 2) return invoke("switch-knowledge", "load_skill", { name: knowledge.name });
    return done;
  });
  await execute(expanded, request => { assert.deepEqual(actionNames(request), []); return done; }, { initialEvents: execution.events });
});

for (const streaming of [false, true]) test(`batched loads execute in source order and cannot retain tools retired by an earlier switch (${streaming ? "streaming" : "ordinary"})`, async t => {
  const f = await fixture(t); const a = f.actions.slice(0, 3).map(tool => tool.name).sort(); const b = f.actions.slice(3).map(tool => tool.name).sort();
  const execution = await execute(f, (request, turn) => {
    if (turn === 1) return invoke("initial-a", "load_skill", { name: f.skills[0]!.name });
    assert.deepEqual(actionNames(request), turn === 2 ? a : b);
    if (turn === 2) return { content: "", finishReason: "tool_calls", toolCalls: [
      { id: "switch-b", name: "load_skill", arguments: { name: f.skills[1]!.name } },
      { id: "stale-retain", name: "load_skill", arguments: { name: f.skills[1]!.name, retainSkills: [f.skills[0]!.name] } },
    ] };
    return done;
  }, { streaming });
  assert.equal(execution.result.toolEvidence.find(item => item.toolCallId === "stale-retain")!.isError, true);
  assert.equal(execution.events.some(event => event.type === "tool.completed" && event.data.toolCallId === "stale-retain"), false);
  await execute(f, request => { assert.deepEqual(actionNames(request), b); return done; }, { initialEvents: execution.events });
});

test("HIL recovery after a switch restores only the selected Skill tools and keeps all historical load evidence", async t => {
  const { createHumanLoopTool } = await import("../src/tools/human-loop-tool.ts");
  const f = await fixture(t); const hil = createHumanLoopTool();
  const grant = { ...f.grant, allowedToolNames: new Set([...f.grant.allowedToolNames, hil.name]) };
  const events: RuntimeEvent[] = [];
  await assert.rejects(() => execute(f, (_request, turn) => turn < 3 ? invoke(`load-${turn}`, "load_skill", { name: f.skills[turn - 1]!.name })
    : invoke("choose", hil.name, { kind: "selection", title: "Choose scope", prompt: "Select a scope", rationale: "Owner decision", evidenceRefs: [],
      responseSchema: { type: "select", minSelections: 1, maxSelections: 1, options: [{ id: "one", label: "One" }] }, resume: { mode: "continue_step" } }), {
      grant, registry: f.registry.withTools([hil]), events,
    }), (error: any) => error.code === "HUMAN_LOOP_REQUIRED");
  const stored = [{ seq: 1, type: "plan.step.started", data: { stepId: scope.stepId } }, ...events.map((event, index) => ({ ...event, seq: index + 2 }))];
  const restored = reconstructRecoveryTranscript({ userInput: "Continue", stepId: scope.stepId, events: stored });
  const resumed = await execute(f, request => { assert.deepEqual(actionNames(request), f.actions.slice(3).map(tool => tool.name).sort()); return done; }, {
    grant, initialEvents: restored.workProductEvents, initialMessages: [{ role: "user", content: "Continue after the owner response." }],
  });
  assert.deepEqual(resumed.result.activatedSkillNames.sort(), f.skills.map(skill => skill.name).sort());
});

for (const streaming of [false, true]) test(`a queued old action cannot start after its Skill was switched out (${streaming ? "streaming" : "ordinary"})`, async t => {
  const f = await fixture(t);
  const execution = await execute(f, (request, turn) => {
    if (turn === 1) return invoke("initial-load", "load_skill", { name: f.skills[0]!.name });
    if (turn === 2) return { content: "", finishReason: "tool_calls", toolCalls: [
      { id: "switch-b", name: "load_skill", arguments: { name: f.skills[1]!.name } },
      { id: "queued-a", name: f.actions[0]!.name, arguments: payload },
    ] };
    assert.deepEqual(actionNames(request), f.actions.slice(3).map(tool => tool.name).sort());
    return done;
  }, { streaming });
  const queued = execution.result.toolEvidence.find(item => item.toolCallId === "queued-a")!;
  assert.equal(queued.isError, true);
  assert.equal(execution.events.some(event => event.type === "tool.completed" && event.data.toolCallId === "queued-a"), false);
  assert.ok(String(queued.result).includes("unloaded"));
});
