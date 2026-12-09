import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { deriveSkillLifecycle, recoverySkillLoads, type SkillActivation } from "../src/runtime/skill-activation.ts";
import { ContextAssembler } from "../src/runtime/context-assembler.ts";
import { modelInvocationComposition } from "../src/runtime/model-streaming.ts";
import { ToolRegistry, type RuntimeTool } from "../src/tools/tool-registry.ts";
import { failureEffectState } from "../src/runtime/action-effect.ts";
import type { ModelInvocation, RuntimeEvent } from "../src/runtime/contracts.ts";
import { reconstructRecoveryTranscript } from "../src/runtime/recovery-transcript.ts";

const scope = { actorUserId: "owner", runId: "run", planId: "plan", stepId: "step" };
const skills = ["archive-index", "image-review"].map(id => ({ id, name: id, ownerUserId: "owner", contentHash: `content-${id}`, package: { packageHash: `package-${id}` } }));
const grant = createCapabilityGrant({ ...scope, depth: 0, allowedSkillIds: skills.map(skill => skill.id), allowedToolNames: ["inspect"] });
const hash = (body: string) => createHash("sha256").update(body).digest("hex");
function load(index: number, callId: string, retain: number[] = [], body = `Exact requirements for ${skills[index]!.id}: preserve quotes " \\ and 中文.\nDo not infer a summary.`): RuntimeEvent[] {
  const skill = skills[index]!;
  return [
    { type: "tool.result_committed", data: { toolName: "load_skill", toolCallId: callId, invocationStatus: "completed", operationStatus: "succeeded", resultSha256: hash(body), resultCharacters: body.length } },
    { type: "tool.completed", data: { toolName: "load_skill", toolCallId: callId, invocationStatus: "completed", operationStatus: "succeeded", result: body,
      skillActivation: { schema: "agentloop.skillActivation/v1", ...scope, skillId: skill.id, contentHash: skill.contentHash, packageHash: skill.package.packageHash,
        retainedSkills: retain.map(i => ({ skillId: skills[i]!.id, contentHash: skills[i]!.contentHash, packageHash: skills[i]!.package.packageHash })) } } },
  ];
}
const derive = (events: RuntimeEvent[]) => deriveSkillLifecycle(events, skills, grant);
test("recovery uses committed Skill identity and requires a fresh leaf-local load", () => {
  const events = load(0, "by-name");
  events.unshift({ type: "assistant.committed", data: { toolCalls: [{ id: "by-name", name: "load_skill", arguments: { name: "archive-index" } }] } });
  const next = { ...grant, stepId: "replacement", allowedSkillIds: new Set([skills[0]!.id]) };
  assert.deepEqual(recoverySkillLoads(events, skills, next, new Set([scope.stepId])), [{ skillId: skills[0]!.id, sourceToolCallId: "by-name",
    reload: { name: "load_skill", arguments: { name: skills[0]!.id } } }]);
  assert.deepEqual(deriveSkillLifecycle(events, skills, next).active, [], "historical loads confer no new-scope activation");
  assert.deepEqual(recoverySkillLoads(events, skills, { ...next, actorUserId: "other" }, new Set([scope.stepId])), []);
  assert.deepEqual(recoverySkillLoads(events, skills.map(s => ({ ...s, contentHash: "updated" })), next, new Set([scope.stepId])), []);
  assert.deepEqual(recoverySkillLoads(events.filter(e => e.type !== "tool.result_committed"), skills, next, new Set([scope.stepId])), []);
  assert.deepEqual(recoverySkillLoads(events, skills, { ...next, allowedSkillIds: new Set() }, new Set([scope.stepId])), []);
});
const expire = (activation: SkillActivation, patch: Record<string, unknown> = {}): RuntimeEvent => ({ type: "skill.activation.expired", data: {
  schema: "agentloop.skillExpiration/v1", ...activation, reason: "instructions_unavailable", contextEpoch: 1, ...patch,
} });

test("current instructions follow switches, retention and reload instances while loaded facts remain historical", () => {
  const events = [...load(0, "a1"), ...load(1, "b1", [0])];
  assert.deepEqual(derive(events).instructions.map(skill => skill.sourceToolCallId), ["a1", "b1"]);
  events.push(...load(1, "b2"));
  assert.deepEqual(derive(events).instructions.map(skill => skill.sourceToolCallId), ["b2"]);
  assert.deepEqual(derive(events).loaded.map(skill => skill.skillId), skills.map(skill => skill.id));
  events.push({ type: "tool.failed", data: { toolCallId: "failed-a", toolName: "load_skill" } });
  assert.deepEqual(derive(events).instructions.map(skill => skill.sourceToolCallId), ["b2"]);
});

for (const corruption of ["missing", "hash", "length", "preview", "missing-digest"]) test(`unavailable acknowledged body closes actions and identifies a reload: ${corruption}`, () => {
  const events = load(0, "a1");
  if (corruption === "missing") delete events[1]!.data.result;
  if (corruption === "hash") events[1]!.data.result = "tampered instructions";
  if (corruption === "length") events[0]!.data.resultCharacters = 1;
  if (corruption === "preview") { delete events[1]!.data.result; events[0]!.data.resultPreview = "pretend body"; }
  if (corruption === "missing-digest") delete events[0]!.data.resultSha256;
  const state = derive(events);
  assert.equal(state.loaded.length, 1);
  assert.deepEqual(state.active, []);
  assert.deepEqual(state.instructions, []);
  assert.equal(state.reloadRequired[0]!.reason, "acknowledged_body_unavailable");
  assert.deepEqual(state.reloadRequired[0]!.reload, { name: "load_skill", arguments: { name: skills[0]!.id } });
  events.push(...load(0, "a2"));
  assert.equal(derive(events).active[0]!.activationId, "a2");
  assert.deepEqual(derive(events).reloadRequired, []);
});

test("committed expiration and reload recovery have the same state at every persistence boundary", () => {
  const events = [{ type: "plan.step.started", data: { stepId: scope.stepId } }, ...load(0, "a1")];
  events.push(expire(derive(events).active[0]!), ...load(0, "a2"));
  for (let count = 1; count <= events.length; count++) {
    const prefix = events.slice(0, count);
    const persisted = JSON.parse(JSON.stringify(prefix)).map((event: RuntimeEvent, i: number) => ({ ...event, seq: i + 1 }));
    const recovered = reconstructRecoveryTranscript({ userInput: "Continue", stepId: scope.stepId, events: persisted });
    assert.deepEqual(derive([...(recovered.workProductEvents ?? [])]), derive(prefix));
  }
});

test("precise expiration removes only its load instance and later same-version loading restores it", () => {
  const events = load(0, "a1");
  const original = derive(events).active[0]!;
  events.push(expire(original));
  assert.deepEqual(derive(events).active, []);
  assert.equal(derive(events).loaded.length, 1);
  assert.equal(derive(events).reloadRequired[0]!.reason, "activation_expired");
  events.push(...load(0, "a2"), expire(original));
  assert.equal(derive(events).active[0]!.activationId, "a2");
});

for (const [key, value] of Object.entries({ actorUserId: "other", runId: "other", planId: "other", stepId: "other", skillId: "other", contentHash: "other", packageHash: "other", activationId: "other" })) test(`expiration cannot cross identity field ${key}`, () => {
  const events = load(0, "a1");
  events.push(expire(derive(events).active[0]!, { [key]: value }));
  assert.equal(derive(events).active[0]!.activationId, "a1");
});

test("legacy eviction notifications never guess an instance and exact committed bodies can be recovered", () => {
  const events = load(0, "a1");
  events.push({ type: "skill.activation.expired", data: { name: skills[0]!.name, contextEpoch: 1, reason: "load_skill_result_compacted" } });
  assert.equal(derive(events).instructions[0]!.sourceToolCallId, "a1");
});

test("same-name replacement and revoked successor never resurrect an earlier selection", () => {
  const events = [...load(0, "a1"), ...load(1, "b1")];
  const replacement = skills.map(skill => ({ ...skill, name: skills[0]!.name, contentHash: "replacement" }));
  assert.deepEqual(deriveSkillLifecycle(events, replacement, grant).active, []);
  const revoked = { ...grant, allowedSkillIds: new Set([skills[0]!.id]) };
  assert.deepEqual(deriveSkillLifecycle(events, skills, revoked).active, []);
  assert.deepEqual(deriveSkillLifecycle(load(0, "a1"), skills.map(skill => ({ ...skill, ownerUserId: "other" })), grant).active, []);
});

test("protected exact instructions are decoded losslessly and request accounting reports their new residence", async () => {
  const events = load(0, "a1");
  const assembler = new ContextAssembler({ runId: scope.runId, systemPrompt: "fixture", runtimeContext: { phase: "execution", content: "runtime" },
    model: { limits: { contextWindowTokens: 32_000, maxOutputTokens: 2_000 }, complete: async () => { throw new Error("no model request needed"); } },
    currentSkillInstructions: () => derive(events).instructions,
  });
  const assembled = await assembler.assemble([{ role: "user", content: "Continue from the acknowledged ledger, without native load messages." }], []);
  const body = JSON.parse(assembled.runtimeContext.content.match(/<active_skill_instructions[^>]*>\n([\s\S]*?)\n<\/active_skill_instructions>/)![1])[0].body;
  assert.equal(body, events[1]!.data.result);
  const invocation: ModelInvocation = { runId: scope.runId, systemPrompt: "fixture", messages: assembled.messages, runtimeContext: assembled.runtimeContext, tools: [] };
  const composition = modelInvocationComposition(invocation);
  assert.equal((composition.skillInstructionDiagnostics as any).characters, body.length);
  assert.equal((composition.componentCharacters as any).skillResults, 0);
});

test("oversized current bodies fail before a model request instead of silently losing instructions", async () => {
  const events = [...load(0, "a1", [], "exact large requirement ".repeat(10_000)), ...load(1, "b1", [0], "another large requirement ".repeat(10_000))];
  let modelCalls = 0;
  const assembler = new ContextAssembler({ runId: scope.runId, systemPrompt: "fixture", runtimeContext: { phase: "execution", content: "runtime" },
    model: { limits: { contextWindowTokens: 8_000, maxOutputTokens: 2_000 }, complete: async () => { modelCalls++; throw new Error("must not execute"); } },
    currentSkillInstructions: () => derive(events).instructions,
  });
  await assert.rejects(() => assembler.assemble([{ role: "user", content: "Continue" }], []), /no message budget/);
  assert.equal(modelCalls, 0);
});

test("repeated normal and completion-repair compaction protects only the currently composed bodies", async () => {
  const events = [...load(0, "a1"), ...load(1, "b1", [0])];
  const contextEvents: RuntimeEvent[] = [];
  let summaries = 0;
  const assembler = new ContextAssembler({ runId: scope.runId, systemPrompt: "fixture", runtimeContext: { phase: "execution", content: "runtime" },
    currentSkillInstructions: () => derive(events).instructions,
    policy: { proactiveCompactionTokens: 8_000, preserveRecentTokens: 100, deferProactiveCompactionForArtifactEvidence: false },
    emit: event => { contextEvents.push(event); },
    model: { limits: { contextWindowTokens: 64_000, maxOutputTokens: 2_000 }, complete: async () => { summaries++; return {
      content: "## Goal\nContinue.\n## Constraints & Preferences\nPreserve facts.\n## Progress\nHistory compacted.\n## Evidence\nLedger.\n## Next Steps\nInspect.\n## Critical Context\nCurrent instructions are protected separately.",
      finishReason: "stop", toolCalls: [],
    }; } },
  });
  const messages: ModelInvocation["messages"][number][] = [{ role: "user", content: "Continue" }];
  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < 12; i++) messages.push({ role: "assistant", content: `Round ${round} observation ${i}: ${"neutral historical observations ".repeat(300)}` });
    messages.push({ role: "user", content: "Continue current work" });
    if (round === 1) events.push(...load(1, "b2"));
    if (round === 2) await assembler.forceCompactForCompletionRepair(messages, []);
    const result = await assembler.assemble(messages, []);
    const protectedBodies = JSON.parse(result.runtimeContext.content.match(/<active_skill_instructions[^>]*>\n([\s\S]*?)\n<\/active_skill_instructions>/)![1]);
    assert.deepEqual(protectedBodies.map((entry: any) => entry.sourceToolCallId), round === 0 ? ["a1", "b1"] : ["b2"]);
    assert.equal(protectedBodies.reduce((sum: number, entry: any) => sum + entry.body.length, 0), derive(events).instructions.reduce((sum, entry) => sum + entry.body.length, 0));
  }
  assert.ok(summaries >= 3);
  assert.ok(contextEvents.filter(event => event.type === "context.compacted").length >= 3);
  assert.equal(contextEvents.some(event => event.type === "skill.activation.expired"), false);
});

for (const boundary of ["queued", "preflight", "plugin"]) test(`same-package reload rejects an old action at the ${boundary} boundary before effects`, async () => {
  const events = load(0, "a1");
  let effects = 0;
  const tool: RuntimeTool = { name: "inspect", description: "Inspect fixture", inputSchema: { type: "object" }, executionMode: "exclusive", replaySafe: false,
    requiresSkillActivation: derive(events).active[0]!, parse: input => input,
    ...(boundary === "preflight" ? { preflight: async () => { events.push(...load(0, "a2")); } } : {}),
    execute: async () => { effects++; return "started"; },
  };
  const registry = new ToolRegistry([tool], boundary === "plugin" ? { plugins: [{ id: "fixture", version: "1", evaluate: async () => {
    events.push(...load(0, "a2")); return { decision: "allow" };
  } }] } : {});
  const prepared = registry.materialize(grant, { skillActivations: derive(events).active, currentSkillActivations: () => derive(events).active })
    .prepare({ id: "inspect", name: "inspect", arguments: {} });
  if (boundary === "queued") events.push(...load(0, "a2"));
  await assert.rejects(() => prepared.execute({ grant }), (error: any) => error.details?.executionReceipt?.startState === "not_started" && failureEffectState(error) === "not_started");
  assert.equal(effects, 0);
});
