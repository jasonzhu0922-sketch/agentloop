import { builtinToolCapabilities } from "../src/planning/capability-catalog.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgentLoop } from "../src/runtime/agent-loop.ts";
import { reconstructRecoveryTranscript } from "../src/runtime/recovery-transcript.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { createSkillActionTools } from "../src/tools/skill-action-tools.ts";
import { createSkillLoader } from "../src/tools/skill-loader.ts";
import { ToolRegistry, type RuntimeTool } from "../src/tools/tool-registry.ts";
import { inspectSkillPackage } from "../src/skills/skill-package.ts";
import { readSkillExecutionManifest } from "../src/skills/skill-execution-manifest.ts";
import { formatLoadedSkill } from "../src/skills/skill-context.ts";
import { AppError } from "../src/shared/errors.ts";
import { createHumanLoopTool } from "../src/tools/human-loop-tool.ts";
import type { PrivateSkill } from "../src/skills/skill-service.ts";
import type { ModelInvocation, ModelResponse, RuntimeEvent } from "../src/runtime/contracts.ts";
import { TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

const scope = { actorUserId: "owner", runId: "run", planId: "plan", stepId: "step" };
const stop = (): ModelResponse => ({ content: "Completed the fixture review.", finishReason: "stop", toolCalls: [] });
const call = (id: string, name: string, args: unknown): ModelResponse => ({ content: "", finishReason: "tool_calls", toolCalls: [{ id, name, arguments: args }] });
const actionNames = (request: ModelInvocation) => request.tools.filter(tool => tool.name.startsWith("skill_")).map(tool => tool.name).sort();

async function fixture(t: test.TestContext) {
  const root = await fs.mkdtemp(join(tmpdir(), "skill-disclosure-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const skills: PrivateSkill[] = [];
  for (const name of ["first-package", "second-package"]) {
    const packageRoot = join(root, name); await fs.mkdir(join(packageRoot, "scripts"), { recursive: true });
    await fs.writeFile(join(packageRoot, "SKILL.md"), `---\nname: ${name}\ndescription: Fixture package\n---\nUse the exact declared action.\n`);
    await fs.writeFile(join(packageRoot, "scripts/task.mjs"), "// fixture transport");
    await fs.writeFile(join(packageRoot, "agentloop.executors.json"), JSON.stringify({ schema: "agentloop.skillExecutors/v2", executors: [{
      id: "fixture", description: "Fixture operation", command: "node", script: "scripts/task.mjs", actions: ["inspect", "explore"].map(id => ({
        id, description: "Use exact typed parameters", effect: "read", replayPolicy: "safe", inputs: [{ name: "text", description: "Exact literal", required: true, serialization: "text", schema: { type: "string" } }], args: [id, "{{text}}"], result: "Observed fixture result",
      })),
    }] }));
    const inspection = await inspectSkillPackage(packageRoot);
    skills.push({ id: name, ownerUserId: "owner", name, description: inspection.description, instructions: inspection.instructions,
      sourceKind: "package", version: 1, contentHash: inspection.packageHash, updatedAt: 0,
      package: { root: packageRoot, entrypointPath: "SKILL.md", packageHash: inspection.packageHash, fileCount: inspection.fileCount, totalBytes: inspection.totalBytes } });
  }
  const manifests = new Map(await Promise.all(skills.map(async skill => [skill.id, await readSkillExecutionManifest(skill.package!.root)] as const)));
  let effects = 0;
  const command: RuntimeTool = { capabilities: builtinToolCapabilities("workspace_command_computation", "skill_local_script_execution", "workspace_artifact_write"),  name: "computer_run_command", description: "Host transport", inputSchema: { type: "object" },
    effect: "read", executionMode: "exclusive", replaySafe: true, parse: value => value,
    execute: async (_context, input) => { effects++; return { exitCode: 0, stdout: JSON.stringify(input) }; } };
  const actions = createSkillActionTools({ commandTool: command, skills, manifests, scope });
  const grant = createCapabilityGrant({ ...scope, depth: 0, allowedToolNames: ["load_skill", command.name, ...actions.map(tool => tool.name)], allowedSkillIds: skills.map(skill => skill.id),
    skillExecutionRoots: skills.map(skill => ({ id: skill.id, skillId: skill.id, name: skill.name, path: skill.package!.root, cwd: `@skills/${skill.name}` })) });
  const events: Array<RuntimeEvent & { seq: number }> = [{ seq: 1, type: "plan.step.started", data: { stepId: "step" } }];
  const requests: ModelInvocation[] = [];
  const loader = createSkillLoader(skills);
  const registry = new ToolRegistry([command, loader, ...actions]);
  const run = async (respond: (request: ModelInvocation, turn: number) => ModelResponse | Promise<ModelResponse>, options: Partial<Parameters<typeof runAgentLoop>[0]> = {}) => {
    let turn = 0;
    return runAgentLoop({ runId: "run", input: "Apply the selected package", systemPrompt: "Fixture", maxSteps: 8,
      tools: registry, grant, availableSkills: skills,
      emit: event => { events.push({ ...event, seq: events.length + 1 }); },
      model: { limits: TEST_MODEL_LIMITS, complete: async request => { requests.push(structuredClone(request)); return respond(request, ++turn); } }, ...options });
  };
  return { skills, manifests, command, loader, actions, grant, registry, events, requests, run, effects: () => effects };
}

test("captured requests explicitly compose loaded packages and retain their complete authorized action sets", async t => {
  const f = await fixture(t);
  await f.run((request, turn) => {
    assert.deepEqual(actionNames(request), turn === 1 ? [] : turn === 2 ? f.actions.slice(0, 2).map(tool => tool.name).sort() : f.actions.map(tool => tool.name).sort());
    if (turn < 3) return call(`load-${turn}`, "load_skill", { name: f.skills[turn - 1]!.name, ...(turn === 2 ? { retainSkills: [f.skills[0]!.name] } : {}) });
    if (turn === 3) return call("execute", f.actions[0]!.name, { text: ' 中文 $();`literal` ', _agentloopContext: { decision: { target: "fixture", progress: "loaded", remaining: "inspect", purpose: "inspect", evidence: [], disposition: "retain" } } });
    return stop();
  });
  assert.equal(f.requests.length, 4, "no maintenance or action-discovery model turn");
  assert.equal(f.effects(), 1);
  const completed = f.events.find(event => event.type === "tool.completed" && event.data.invokedToolName === f.actions[0]!.name)!;
  assert.ok(String(completed.data.result).includes('literal'));
  for (const request of f.requests) {
    const context = request.runtimeContext!.content;
    assert.equal(context.split('<runtime_decision_context_protocol source="server">').length - 1, 1);
    assert.ok(context.includes('"required":["target","progress","remaining","purpose","evidence","disposition"]'));
    assert.ok(context.includes('"disposition":{"type":"string","enum":["carry","retain"]}'));
  }
  const loaded = formatLoadedSkill(f.skills[0]!, { executionEntrypoints: f.manifests.get(f.skills[0]!.id) });
  assert.doesNotMatch(loaded, /<input |<args>|script="|command="/);
  assert.ok(f.actions.slice(0, 2).every(action => loaded.includes(action.name)));
  if (process.env.AGENTLOOP_DISCLOSURE_REPORT) await fs.writeFile(process.env.AGENTLOOP_DISCLOSURE_REPORT, JSON.stringify({ requests: f.requests.map(request => ({
    toolCount: request.tools.length, actionCount: actionNames(request).length, schemaCharacters: JSON.stringify(request.tools).length,
    sharedProtocolCharacters: request.runtimeContext!.content.match(/<runtime_decision_context_protocol source="server">\n([\s\S]*?)\n<\/runtime_decision_context_protocol>/)![1].length,
  })), loadedSkillCharacters: loaded.length }, null, 2));
});

for (const failure of ["failed", "denied", "cancelled", "commit-rejected"]) test(`captured request stays closed after load ${failure}`, async t => {
  const f = await fixture(t);
  const loader = { ...f.loader, execute: async (...args: Parameters<typeof f.loader.execute>) => {
    if (failure === "commit-rejected") return f.loader.execute(...args);
    throw new AppError(failure === "denied" ? "TOOL_POLICY_DENIED" : failure === "cancelled" ? "CANCELLED" : "SKILL_PACKAGE_INVALID", failure, 403);
  } };
  const pending = f.run((request, turn) => {
    assert.deepEqual(actionNames(request), []);
    return turn === 1 ? call("bad-load", "load_skill", { name: f.skills[0]!.name }) : stop();
  }, { tools: new ToolRegistry([f.command, loader, ...f.actions]), emit: event => {
    if (failure === "commit-rejected" && event.type === "tool.completed") throw new Error("durable sink rejected");
    f.events.push({ ...event, seq: f.events.length + 1 });
  } });
  if (failure === "commit-rejected") await assert.rejects(pending, (error: any) => error.code === "TOOL_EXECUTION_ERROR" && error.details?.reason === "tool_result_handoff_failed");
  else await pending;
  assert.equal(f.effects(), 0);
  assert.ok(!f.events.some(event => event.type === "skill.activated"));
});

test("same proposal cannot acquire access to a hidden action by loading earlier in its batch", async t => {
  const f = await fixture(t);
  await f.run((request, turn) => {
    if (turn === 1) {
      assert.deepEqual(actionNames(request), []);
      return { content: "", finishReason: "tool_calls", toolCalls: [
        { id: "load", name: "load_skill", arguments: { name: f.skills[0]!.name } },
        { id: "premature", name: f.actions[0]!.name, arguments: { text: "must not execute" } },
      ] };
    }
    assert.deepEqual(actionNames(request), f.actions.slice(0, 2).map(tool => tool.name).sort());
    return stop();
  });
  assert.equal(f.effects(), 0);
  assert.ok(f.events.some(event => event.type === "tool.rejected" && event.data.toolCallId === "premature"));
});

test("a persisted same-leaf load survives compacted history and fresh registry/loop restoration", async t => {
  const f = await fixture(t);
  await f.run((_request, turn) => turn === 1 ? call("load", "load_skill", { name: f.skills[0]!.name }) : stop());
  const persisted = JSON.parse(JSON.stringify(f.events));
  const recovery = reconstructRecoveryTranscript({ userInput: "Continue", stepId: "step", events: persisted });
  for (const messages of [recovery.messages, [{ role: "user" as const, content: "Compacted summary: continue the work." }]]) {
    await f.run(request => { assert.deepEqual(actionNames(request), f.actions.slice(0, 2).map(tool => tool.name).sort()); return stop(); }, {
      tools: new ToolRegistry([f.command, f.loader, ...f.actions]), initialMessages: messages, initialWorkProductEvents: recovery.workProductEvents,
    });
  }
  // Crash between successful Result commit and diagnostic notification must not require another load.
  await f.run(request => { assert.equal(actionNames(request).length, 2); return stop(); }, { initialWorkProductEvents: persisted.filter((event: RuntimeEvent) => event.type !== "skill.activated") });
});

for (const patch of ["owner", "run", "plan", "step", "skill-revoked", "command-revoked", "action-revoked", "package", "content", "legacy"]) test(`captured restored directory rejects ${patch} identity/scope`, async t => {
  const f = await fixture(t);
  await f.run((_request, turn) => turn === 1 ? call("load", "load_skill", { name: f.skills[0]!.name }) : stop());
  const events = JSON.parse(JSON.stringify(f.events));
  let grant = f.grant;
  let skills = f.skills;
  if (patch === "owner") grant = { ...grant, actorUserId: "other" };
  if (patch === "run") grant = { ...grant, runId: "other" };
  if (patch === "plan") grant = { ...grant, planId: "other" };
  if (patch === "step") grant = { ...grant, stepId: "other" };
  if (patch === "skill-revoked") grant = { ...grant, allowedSkillIds: new Set() };
  if (patch === "command-revoked") grant = { ...grant, allowedToolNames: new Set([...grant.allowedToolNames].filter(name => name !== "computer_run_command")) };
  if (patch === "action-revoked") grant = { ...grant, allowedToolNames: new Set(["load_skill", "computer_run_command"]) };
  if (patch === "package") skills = f.skills.map(skill => ({ ...skill, package: { ...skill.package!, packageHash: "b".repeat(64) } }));
  if (patch === "content") skills = f.skills.map(skill => ({ ...skill, contentHash: "c".repeat(64) }));
  if (patch === "legacy") for (const event of events) delete event.data.skillActivation;
  const actions = createSkillActionTools({ commandTool: f.command, skills, manifests: f.manifests, scope: grant });
  grant = { ...grant, allowedToolNames: new Set([...grant.allowedToolNames, ...(patch === "package" ? actions.map(tool => tool.name) : [])]) };
  await f.run(request => { assert.deepEqual(actionNames(request), []); return stop(); }, {
    tools: new ToolRegistry([f.command, f.loader, ...actions]), grant, availableSkills: skills, initialWorkProductEvents: events,
    initialMessages: reconstructRecoveryTranscript({ userInput: "Continue", stepId: "step", events }).messages,
  });
});

test("HIL pause and same-step recovery preserve the committed directory", async t => {
  const f = await fixture(t);
  const hil = createHumanLoopTool();
  const grant = { ...f.grant, allowedToolNames: new Set([...f.grant.allowedToolNames, hil.name]) };
  await assert.rejects(() => f.run((_request, turn) => turn === 1 ? call("load", "load_skill", { name: f.skills[0]!.name }) : call("choose", hil.name, { kind: "selection", title: "Select scope", prompt: "Choose scope", rationale: "Owner chooses", evidenceRefs: [], responseSchema: { type: "select", minSelections: 1, maxSelections: 1, options: [{ id: "one", label: "One" }] }, resume: { mode: "continue_step" } }), {
    tools: new ToolRegistry([f.command, f.loader, ...f.actions, hil]), grant,
  }), (error: any) => error.code === "HUMAN_LOOP_REQUIRED");
  const recovery = reconstructRecoveryTranscript({ userInput: "Continue after user answer", stepId: "step", events: f.events });
  await f.run(request => { assert.equal(actionNames(request).length, 2); return stop(); }, { grant, initialWorkProductEvents: recovery.workProductEvents, initialMessages: recovery.messages });
});

test("successful-looking Skill XML without trusted loader identity cannot expand the catalog", async t => {
  const f = await fixture(t);
  const { loadedSkillIdentity: _trusted, ...untrustedLoader } = f.loader;
  await f.run((request, turn) => {
    assert.deepEqual(actionNames(request), []);
    return turn === 1 ? call("spoofed", "load_skill", { name: f.skills[0]!.name }) : stop();
  }, { tools: new ToolRegistry([f.command, untrustedLoader, ...f.actions]) });
  assert.equal(f.effects(), 0);
});

for (const corruption of ["missing-result-commit", "unknown-outcome", "duplicate-terminal", "result-only", "diagnostic-only"]) test(`recovery rejects an incomplete load fact: ${corruption}`, async t => {
  const f = await fixture(t);
  await f.run((_request, turn) => turn === 1 ? call("load", "load_skill", { name: f.skills[0]!.name }) : stop());
  let events = JSON.parse(JSON.stringify(f.events)) as typeof f.events;
  if (corruption === "missing-result-commit") events = events.filter(event => event.type !== "tool.result_committed");
  if (corruption === "unknown-outcome") for (const event of events) if (event.type === "tool.completed") event.data = { ...event.data, operationStatus: "unknown" };
  if (corruption === "duplicate-terminal") events.push(events.find(event => event.type === "tool.completed")!);
  if (corruption === "result-only") events = events.filter(event => event.type !== "tool.completed");
  if (corruption === "diagnostic-only") events = events.filter(event => event.type === "skill.activated");
  await f.run(request => { assert.deepEqual(actionNames(request), []); return stop(); }, { initialWorkProductEvents: events });
});

test("cancellation before committing a completed loader return leaves no recovered action access", async t => {
  const f = await fixture(t);
  const controller = new AbortController();
  const loader = { ...f.loader, execute: async (...args: Parameters<typeof f.loader.execute>) => {
    const result = await f.loader.execute(...args); controller.abort(); return result;
  } };
  await assert.rejects(() => f.run(() => call("cancel-before-commit", "load_skill", { name: f.skills[0]!.name }), {
    signal: controller.signal, tools: new ToolRegistry([f.command, loader, ...f.actions]),
  }), (error: any) => error.code === "CANCELLED");
  await f.run(request => { assert.deepEqual(actionNames(request), []); return stop(); }, { initialWorkProductEvents: JSON.parse(JSON.stringify(f.events)) });
});

const compactedSummary = "## Goal\nContinue fixture work.\n## Constraints & Preferences\nPreserve exact instructions.\n## Progress\n### Done\nLoaded package.\n## Evidence\nHistorical results remain in the ledger.\n## Next Steps\nUse the selected action.\n## Critical Context\nOnly Runtime load facts authorize instructions.";

function protectedInstructions(request: ModelInvocation): { activation: { skillId: string; activationId: string }; body: string }[] {
  return JSON.parse(request.runtimeContext?.content.match(/<active_skill_instructions[^>]*>\n([\s\S]*?)\n<\/active_skill_instructions>/)?.[1] ?? "[]");
}

test("missing acknowledged body closes request and execution until a successful exact reload", async t => {
  const f = await fixture(t);
  await f.run((_request, turn) => turn === 1 ? call("original", "load_skill", { name: f.skills[0]!.name }) : stop());
  const events = structuredClone(f.events);
  delete events.find(event => event.type === "tool.completed" && event.data.toolCallId === "original")!.data.result;
  await f.run((request, turn) => {
    if (turn <= 2) {
      assert.deepEqual(actionNames(request), []);
      assert.deepEqual(protectedInstructions(request), []);
      assert.match(request.runtimeContext!.content, /acknowledged_body_unavailable/);
    } else {
      assert.equal(protectedInstructions(request)[0]!.activation.activationId, "reload");
      assert.equal(actionNames(request).length, 2);
    }
    if (turn === 1) return call("closed-action", f.actions[0]!.name, { text: "cannot run" });
    if (turn === 2) return call("reload", "load_skill", { name: f.skills[0]!.id });
    if (turn === 3) return call("restored-action", f.actions[0]!.name, { text: "run" });
    return stop();
  }, { initialWorkProductEvents: events, initialMessages: [{ role: "user", content: "Continue from durable facts" }] });
  assert.equal(f.effects(), 1);
  assert.ok(f.events.some(event => event.type === "tool.rejected" && event.data.toolCallId === "closed-action"));
  assert.equal(f.events.some(event => event.type === "tool.dispatched" && event.data.toolCallId === "closed-action"), false);
});

test("each selection updates protected bodies and action schemas together without accumulating historical bodies", async t => {
  const f = await fixture(t);
  const selections = [[], [0], [0, 1], [1], [0]];
  await f.run((request, turn) => {
    const selected = selections[turn - 1]!;
    assert.deepEqual(protectedInstructions(request).map(skill => skill.activation.skillId), selected.map(i => f.skills[i]!.id));
    assert.equal(actionNames(request).length, selected.length * 2);
    if (turn === 1) return call("a1", "load_skill", { name: f.skills[0]!.name });
    if (turn === 2) return call("b1", "load_skill", { name: f.skills[1]!.name, retainSkills: [f.skills[0]!.name] });
    if (turn === 3) return call("b2", "load_skill", { name: f.skills[1]!.name });
    if (turn === 4) return call("a2", "load_skill", { name: f.skills[0]!.name });
    assert.equal(protectedInstructions(request)[0]!.activation.activationId, "a2");
    return stop();
  });
});

for (const boundary of ["assembly", "checkpoint", "repair"]) test(`revocation at ${boundary} stabilizes both request body and dispatch catalog`, async t => {
  const f = await fixture(t);
  await f.run((_request, turn) => turn === 1 ? call("a1", "load_skill", { name: f.skills[0]!.name }) : stop());
  const initialEvents = structuredClone(f.events);
  const allowedSkillIds = new Set(f.grant.allowedSkillIds);
  let assembled = false;
  let requests = 0;
  await f.run(request => {
    requests++;
    if (boundary === "repair" && requests === 1) {
      assert.equal(protectedInstructions(request).length, 1);
      return { content: "", toolCalls: [], finishReason: "stop" };
    }
    assert.deepEqual(actionNames(request), []);
    assert.deepEqual(protectedInstructions(request), []);
    return stop();
  }, { initialWorkProductEvents: initialEvents, grant: { ...f.grant, allowedSkillIds },
    initialMessages: [{ role: "user", content: "Continue without replaying old native messages." }],
    checkpoint: () => { if (boundary === "checkpoint" && assembled) allowedSkillIds.clear(); },
    emit: event => {
      if (event.type === "context.assembled") { assembled = true; if (boundary === "assembly") allowedSkillIds.clear(); }
      if (boundary === "repair" && event.type === "candidate.rejected") allowedSkillIds.clear();
      f.events.push({ ...event, seq: f.events.length + 1 });
    },
  });
  assert.equal(requests, boundary === "repair" ? 2 : 1);
});

test("early streamed actions are rechecked after the request, while an already-started effect keeps its completed receipt", async t => {
  const f = await fixture(t);
  await f.run((_request, turn) => turn === 1 ? call("a1", "load_skill", { name: f.skills[0]!.name }) : stop());
  const initialEvents = structuredClone(f.events);
  const allowedSkillIds = new Set(f.grant.allowedSkillIds);
  let turn = 0;
  await f.run(() => stop(), { initialWorkProductEvents: initialEvents, grant: { ...f.grant, allowedSkillIds },
    model: { limits: TEST_MODEL_LIMITS, complete: async () => stop(), streamComplete: async (_request, sink) => {
      if (++turn > 1) return stop();
      allowedSkillIds.clear();
      const response = call("stale-ready", f.actions[0]!.name, { text: "must not start" });
      await sink({ type: "tool_call_ready", index: 0, ...response.toolCalls[0]! });
      return response;
    } },
  });
  assert.equal(f.effects(), 0);
  assert.ok(f.events.some(event => event.data.toolCallId === "stale-ready" && event.data.errorDetails
    && (event.data.errorDetails as any).executionReceipt?.startState === "not_started")
    || f.events.some(event => event.data.toolCallId === "stale-ready" && event.type === "tool.failed"));
  allowedSkillIds.add(f.skills[0]!.id);
  const command = { ...f.command, execute: async (...args: Parameters<typeof f.command.execute>) => {
    const result = await f.command.execute(...args); allowedSkillIds.clear(); return result;
  } };
  const actions = createSkillActionTools({ commandTool: command, skills: f.skills, manifests: f.manifests, scope });
  await f.run((_request, next) => next === 1 ? call("started", actions[0]!.name, { text: "started effect" }) : stop(), {
    initialWorkProductEvents: initialEvents, grant: { ...f.grant, allowedSkillIds }, tools: new ToolRegistry([command, f.loader, ...actions]),
  });
  assert.equal(f.effects(), 1);
  assert.ok(f.events.some(event => event.type === "tool.completed" && event.data.toolCallId === "started" && event.data.operationStatus === "succeeded"));
});

for (const selected of [0, 1]) for (const streaming of [false, true]) test(`exact selected body and callable actions survive whole-exchange compaction (${selected}, streaming=${streaming})`, async t => {
  const f = await fixture(t);
  await f.run((_request, turn) => turn === 1 ? call("load-protected", "load_skill", { name: f.skills[selected]!.name }) : stop());
  const initialEvents = structuredClone(f.events);
  const body = initialEvents.find(event => event.type === "tool.completed" && event.data.toolCallId === "load-protected")!.data.result as string;
  const initialMessages: ModelInvocation["messages"] = [
    { role: "user", content: "Continue fixture work." },
    { role: "assistant", content: "", toolCalls: [{ id: "load-protected", name: "load_skill", arguments: { name: f.skills[selected]!.name } }] },
    { role: "tool", toolCallId: "load-protected", name: "load_skill", content: body, isError: false },
    ...Array.from({ length: 12 }, (_, i) => ({ role: "assistant" as const, content: `Historical observation ${i}: ${"neutral history ".repeat(400)}` })),
    { role: "user", content: "Perform the selected inspection now." },
  ];
  let turns = 0;
  const complete = async (request: ModelInvocation): Promise<ModelResponse> => {
    if (request.phase === "compaction") return { content: compactedSummary, toolCalls: [], finishReason: "stop" };
    assert.ok(f.events.some(event => event.type === "context.compacted"), "the load exchange must actually cross a compaction boundary");
    assert.deepEqual(actionNames(request), f.actions.slice(selected * 2, selected * 2 + 2).map(tool => tool.name).sort());
    const protectedBodies = JSON.parse(request.runtimeContext!.content.match(/<active_skill_instructions[^>]*>\n([\s\S]*?)\n<\/active_skill_instructions>/)?.[1] ?? "[]");
    assert.deepEqual(protectedBodies.map((entry: { body: string }) => entry.body), [body], "exact acknowledged body must reside whenever its actions are callable");
    assert.equal(request.messages.filter(message => message.content === body).length, 0, "protected body is not duplicated in the transcript");
    return ++turns === 1 ? call("after-compaction", f.actions[selected * 2]!.name, { text: "inspect" }) : stop();
  };
  await f.run(() => stop(), { initialMessages, initialWorkProductEvents: initialEvents,
    contextPolicy: { proactiveCompactionTokens: 12_000, preserveRecentTokens: 100, pruneProtectTokens: 100, deferProactiveCompactionForArtifactEvidence: false },
    model: { limits: { contextWindowTokens: 64_000, maxOutputTokens: 2_000 }, complete,
      ...(streaming ? { streamComplete: async (request, sink) => {
        const response = await complete(request);
        for (const [index, toolCall] of response.toolCalls.entries()) await sink({ type: "tool_call_ready", index, ...toolCall });
        return response;
      } } : {}),
    },
  });
  assert.equal(f.effects(), 1);
});
