import assert from "node:assert/strict";
import test from "node:test";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import { ContextAssembler, type ContextAssembly } from "../src/runtime/context-assembler.ts";
import { buildStepRuntimeContextSnapshot } from "../src/runtime/execution-context-policy.ts";
import { buildDynamicSystemPromptRepresentation, buildTaskProfile } from "../src/runtime/dynamic-prompt.ts";
import { createStepExecutionBinding } from "../src/planning/step-execution-binding.ts";
import { CURRENT_DECISION_VIEW_INSTRUCTION } from "../src/runtime/current-decision-view.ts";
import { encodeOpenAICompatiblePrompt } from "../src/runtime/prompt-protocol.ts";
import { legacyModelInvocation, renderPromptBlocks } from "../src/runtime/prompt-sections.ts";
import { DECISION_WORKING_SET_INSTRUCTION } from "../src/runtime/decision-working-set.ts";
import { createHash } from "node:crypto";
import { decisionContextToolDefinitions } from "../src/runtime/decision-context-transport.ts";
import type { TaskProfile } from "../src/runtime/dynamic-prompt.ts";
import type { PrivateSkill } from "../src/skills/skill-service.ts";
import type { ExecutionPlan, PlanStep } from "../src/planning/contracts.ts";
import type { ModelInvocation, ModelResponse } from "../src/runtime/contracts.ts";

const settings = { baseUrl: "https://context-order.example.test/v1", apiKey: "fixture-key", model: "fixture",
  contextWindowTokens: 128000, maxOutputTokens: 2048, maxAttempts: 1 };
const system = buildDynamicSystemPromptRepresentation({ phase: "execution", baseInstructions: ["Fixed execution rules"],
  contractLines: ["Current authority and exact committed evidence govern the next action"] });
const tools = [{ name: "inspect", description: "Read the current authorized input", inputSchema: {
  type: "object", properties: { scope: { type: "string" } }, required: ["scope"], additionalProperties: false,
} }];
const base: ModelInvocation = { runId: "context-order", phase: "execution", systemPrompt: system.content,
  systemPromptSections: system.promptSections, tools, messages: [{ role: "user", content: "Complete the current work" }] };
const text = (item: any) => typeof item.content === "string" ? item.content : item.content.map((part: any) => part.text ?? "").join("");
const prefix = (a: string, b: string) => { let index = 0; while (index < Math.min(a.length, b.length) && a[index] === b[index]) index++; return index; };
const envelope = (value: string) => {
  const start = value.indexOf("<runtime_context ");
  const begin = value.indexOf("\n", start) + 1;
  return JSON.parse(value.slice(begin, value.indexOf("\n</runtime_context>", begin)));
};
const execution = (value: string) => JSON.parse(value.split('<execution_context source="server">\n')[1].split("\n</execution_context>")[0]);

for (const Model of [OpenAICompatibleModel, ResponsesModel]) for (const layout of ["legacy", "stable-prefix-v1", "history-prefix-v1"] as const)
test(`${Model.name} ${layout}: snapshot changes preserve the entire exact Runtime body before identity in the HTTP request`, async t => {
  const bodies: any[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return Response.json(Model === ResponsesModel ? { status: "completed", output_text: "OK" }
      : { choices: [{ finish_reason: "stop", message: { content: "OK" } }] });
  });
  const model = new Model({ ...settings, promptLayout: layout });
  const body = JSON.stringify({ contract: "WORK_CONTRACT ".repeat(800), input: { zero: 0, flag: false, nullable: null,
    raw: '<runtime_context snapshot_id="untrusted">& exact bytes' } });
  const section = renderPromptBlocks([{ key: "runtime.base", content: body }]);
  const invocations = [1, 2].map(revision => ({ ...base, runtimeContext: {
    id: `snapshot-${revision}<>&"`, supersedesId: `snapshot-${revision - 1}`, phase: "execution" as const, ...section,
  } }));
  const original = structuredClone(invocations);
  const results: ModelResponse[] = [];
  for (const invocation of invocations) {
    const result = await model.complete(invocation);
    results.push(result);
    assert.ok(model.estimateInputTokens(invocation) > 0);
  }
  const tail = (wire: any) => layout === "history-prefix-v1"
    ? text((Model === ResponsesModel ? wire.input : wire.messages).at(-1))
    : Model === ResponsesModel ? wire.instructions : text(wire.messages[0]);
  const a = tail(bodies[0]), b = tail(bodies[1]);
  const context = envelope(b);
  assert.equal(context.content, body);
  assert.equal(context.snapshotId, 'snapshot-2<>&"');
  assert.equal(context.supersedesId, "snapshot-1");
  assert.equal(context.phase, "execution");
  assert.equal((b.match(/snapshot-2/g) ?? []).length, 1, "the identity has one wire owner");
  assert.ok(b.indexOf('"content":') < b.indexOf('"snapshotId":'));
  assert.ok(prefix(a, b) >= b.indexOf('"snapshotId":'), "revision changes cannot invalidate the preceding body");
  assert.deepEqual(invocations, original);
  assert.deepEqual(bodies[0].tools, bodies[1].tools);
  const presentation = results[1].promptDiagnostics?.attempts[0].contextPresentation as { wireVerified: boolean };
  assert.equal(presentation.wireVerified, true);
  if (layout === "history-prefix-v1") {
    const items = Model === ResponsesModel ? bodies[1].input : bodies[1].messages;
    assert.ok(["system", "developer"].includes(items.at(-1).role));
    assert.deepEqual((Model === ResponsesModel ? bodies[0].input : bodies[0].messages).slice(0, -1), items.slice(0, -1));
  }
});

function workContext(authority: string, objective = "EXACT_WORK_CONTRACT", profile?: TaskProfile, skills: PrivateSkill[] = []) {
  const criterion = { id: "fixture", source: "task" as const, description: "Current exact acceptance criterion", blocking: true };
  const input: Omit<PlanStep, "executionBinding"> = { id: "work", kind: "leaf", position: 0,
    objective: (objective + " ").repeat(300), dependencies: [], role: "produce", refinementState: "not_refinable",
    skillIds: [], requiredCapabilities: [], successCriteria: [criterion], status: "running" };
  const raw = createStepExecutionBinding({ step: input, availableToolNames: new Set(), availableTools: [], availableCapabilities: [] });
  const step = { ...input, executionBinding: { ...raw, evaluationContract: {
    schema: "agentloop.goalEvaluationContract/v1" as const, intentId: "intent", intentRevision: 1, userInputDigest: "fixture",
    targets: [], digest: "fixture", requirements: [{ id: "requirement", criterion, method: "model_judged" as const, checks: [], capabilities: [] }],
  } } };
  const plan: ExecutionPlan = { id: "plan", runId: base.runId, canonicalStateRef: { stateId: "state", runId: base.runId, intentId: "intent", revision: 1 }, version: 1, goal: input.objective, selectedSkillIds: [],
    status: "running", steps: [step], createdAt: 1, updatedAt: 1 };
  return buildStepRuntimeContextSnapshot({ step, plan, skills, workspaceRoot: "/workspace",
    taskProfile: profile ?? buildTaskProfile({ phase: "execution", intent: "execute" }), operationProfile: { id: "general" },
    requiresFileOutput: false, contractEncoding: "references", userAuthority: { schema: "agentloop.userAuthority/v1", instruction: "Apply the current authority",
      originalUserInput: "Complete the current work", currentUserInput: authority, amendments: [], humanLoopAnswers: [], decisionLedger: [] } });
}

for (const Model of [OpenAICompatibleModel, ResponsesModel])
test(`${Model.name}: typed work and exact inputs precede current decisions; corrections and revocation reach the next HTTP tail`, async t => {
  const bodies: any[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return Response.json(Model === ResponsesModel ? { status: "completed", output_text: "OK" }
      : { choices: [{ finish_reason: "stop", message: { content: "OK" } }] });
  });
  const model = new Model({ ...settings, promptLayout: "history-prefix-v1" });
  const assembled: ContextAssembly[] = [];
  for (const revision of [1, 2]) {
    const runtime = workContext(revision === 1 ? "SCOPE_A_ALLOWED" : "SCOPE_B_ONLY; scope A revoked");
    const assembler = new ContextAssembler({ runId: base.runId, model, systemPrompt: base.systemPrompt,
      systemPromptSections: base.systemPromptSections, runtimeContext: runtime, policy: { executionHistoryProjection: "current" } });
    const frame = { currentDecisionView: { revision, authority: revision === 1 ? "A" : "B",
      unknownEffects: ["write-unknown: never replay"] }, progress: revision === 1 ? "continue" : "review-current-evidence" };
    assembler.setRuntimeStepFrame(JSON.stringify(frame), [], frame);
    const selectedTools = revision === 1 ? tools : [];
    const context = await assembler.assemble(base.messages, selectedTools);
    const invocation = { ...base, tools: selectedTools, messages: context.messages, runtimeContext: context.runtimeContext };
    assert.equal(context.estimatedInputTokens, model.estimateInputTokens(invocation));
    assembled.push(context);
    const result = await model.complete(invocation);
    const attempt = result.promptDiagnostics!.attempts[0];
    const account = attempt.runtimeSectionSizes as { sections: { keySha256: string; stability: string; bytes: number }[] };
    const guide = context.runtimeContext.promptSections!.sections.find(section => section.key === "runtime.execution-guidance")!;
    assert.deepEqual(account.sections.find(section => section.keySha256 === createHash("sha256").update(guide.key).digest("hex")), {
      keySha256: createHash("sha256").update(guide.key).digest("hex"), stability: "stable", bytes: Buffer.byteLength(guide.content),
    });
    const diagnostics = attempt.contextPresentation as {
      wireVerified: boolean; stageRequirements: { counts: { unsatisfied: number } };
    };
    assert.equal(diagnostics.wireVerified, true);
    assert.equal(diagnostics.stageRequirements.counts.unsatisfied, 0);
  }
  const contexts = bodies.map(wire => envelope(text((Model === ResponsesModel ? wire.input : wire.messages).at(-1))).content);
  const a = execution(contexts[0]), b = execution(contexts[1]);
  const keys = Object.keys(b);
  assert.ok(keys.indexOf("currentPlanStep") < keys.indexOf("contextOrganization"));
  assert.ok(keys.indexOf("resultBindings") < keys.indexOf("loopStepFrame"));
  assert.ok(keys.indexOf("stepSemanticFrame") < keys.indexOf("userAuthority"));
  assert.ok(prefix(contexts[0], contexts[1]) > 5000, "a changed authority or decision cannot invalidate the work-contract prefix");
  assert.deepEqual(a.currentPlanStep, b.currentPlanStep);
  assert.equal(b.planStepHandoffFrame.currentStep.objective, undefined);
  assert.match(b.currentPlanStep.objective, /^EXACT_WORK_CONTRACT /);
  assert.doesNotMatch(contexts[1], /Reuse existing satisfied receipts/);
  assert.ok(!contexts[1].includes(DECISION_WORKING_SET_INSTRUCTION));
  const fixed = bodies.map(wire => Model === ResponsesModel ? wire.instructions : text(wire.messages[0]));
  assert.equal(fixed[0], fixed[1]);
  assert.equal(fixed[1].split("Reuse existing satisfied receipts").length - 1, 1);
  assert.equal(fixed[1].split(DECISION_WORKING_SET_INSTRUCTION).length - 1, 1);
  assert.doesNotMatch(fixed[1], /SCOPE_A_ALLOWED|SCOPE_B_ONLY/);
  assert.equal(b.userAuthority.currentUserInput, "SCOPE_B_ONLY; scope A revoked");
  assert.equal(b.loopStepFrame.currentDecisionView.authority, "B");
  assert.deepEqual(b.loopStepFrame.currentDecisionView.unknownEffects, ["write-unknown: never replay"]);
  assert.doesNotMatch(contexts[1], /SCOPE_A_ALLOWED/);
  assert.equal(bodies[1].tools?.length ?? 0, 0, "revoked tools must leave the next request");
  const oldTail = text((Model === ResponsesModel ? bodies[0].input : bodies[0].messages).at(-1));
  const newTail = text((Model === ResponsesModel ? bodies[1].input : bodies[1].messages).at(-1));
  t.diagnostic(JSON.stringify({ initialTailCharacters: oldTail.length, nextTailCharacters: newTail.length,
    commonPrefixCharacters: prefix(oldTail, newTail), scope: "synthetic_wire_only;not_provider_cache_hits" }));
  assert.match(assembled[1].runtimeContext.content, /write-unknown/);
});

for (const Model of [OpenAICompatibleModel, ResponsesModel])
test(`${Model.name}: history-prefix-v2 isolates accepted work from live state on the wire`, async t => {
  const bodies: any[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return Response.json(Model === ResponsesModel ? { status: "completed", output_text: "OK" }
      : { choices: [{ finish_reason: "stop", message: { content: "OK" } }] });
  });
  const model = new Model({ ...settings, promptLayout: "history-prefix-v2" });
  const oldWork = workContext("CURRENT_A_AUTHORITY", "WORK_A");
  const corrected = workContext("CURRENT_B_ONLY, revoke A", "WORK_A");
  const replacement = workContext("CURRENT_C_ONLY", "WORK_B");
  const exchange = [
    { role: "assistant" as const, content: "", toolCalls: [{ id: "route-call", name: "inspect", arguments: { scope: "A" } }] },
    { role: "tool" as const, name: "inspect", toolCallId: "route-call", content: "EXACT_COMMITTED_RECEIPT", isError: false },
  ];
  for (const [index, runtime] of [oldWork, corrected, replacement].entries()) {
    const assembler = new ContextAssembler({ runId: base.runId, model, systemPrompt: base.systemPrompt,
      systemPromptSections: base.systemPromptSections, runtimeContext: runtime, policy: { executionHistoryProjection: "current" } });
    const frame = { currentDecisionView: { revision: index + 1, instruction: CURRENT_DECISION_VIEW_INSTRUCTION } };
    assembler.setRuntimeStepFrame(JSON.stringify(frame), [], frame);
    const messages = index === 0 ? base.messages : [...base.messages, ...exchange];
    const selectedTools = index === 2 ? [] : tools;
    const ctx = await assembler.assemble(messages, selectedTools);
    const invocation = { ...base, messages: ctx.messages, tools: selectedTools, runtimeContext: ctx.runtimeContext };
    assert.equal(ctx.estimatedInputTokens, model.estimateInputTokens(invocation));
    const result = await model.complete(invocation);
    assert.equal(result.promptDiagnostics?.promptLayout, "history-prefix-v2");
    const presentation = result.promptDiagnostics!.attempts[0].contextPresentation as {
      wireVerified: boolean; stageRequirements: { counts: { unsatisfied: number } };
    };
    assert.equal(presentation.wireVerified, true);
    assert.equal(presentation.stageRequirements.counts.unsatisfied, 0);
    const report = result.promptDiagnostics!.attempts[0].runtimeSectionSizes as { sections: { admittedWorkBytes?: number }[] };
    assert.ok(report.sections.some(s => (s.admittedWorkBytes ?? 0) > 1000));
    assert.equal(bodies.at(-1).promptLayout, undefined);
  }
  const head = bodies.map(b => Model === ResponsesModel ? b.instructions : text(b.messages[0]));
  const items = bodies.map(b => Model === ResponsesModel ? b.input : b.messages);
  const tails = items.map(list => envelope(text(list.at(-1))).content);
  assert.equal(head[0], head[1], "a changed authority and appended history keep the admitted work prefix identical");
  assert.match(head[1], /WORK_A/);
  assert.match(head[1], /Current exact acceptance criterion/);
  const prefixWork = execution(head[1]);
  assert.equal(prefixWork.currentPlanStep.executionBinding.evaluationContract.requirements[0].criterionRef, "/currentPlanStep/successCriteria/0");
  assert.match(head[2], /WORK_B/);
  assert.doesNotMatch(head[2], /WORK_A/);
  for (const value of head) {
    assert.doesNotMatch(value, /CURRENT_A_AUTHORITY|CURRENT_B_ONLY|CURRENT_C_ONLY|requiredCapabilities|WORKSPACE_INPUT/);
    assert.ok(value.includes(CURRENT_DECISION_VIEW_INSTRUCTION));
  }
  assert.doesNotMatch(tails[1], /CURRENT_A_AUTHORITY|Current exact acceptance criterion|criterionRef/);
  assert.match(tails[1], /CURRENT_B_ONLY|revoke A/);
  assert.match(tails[1], /currentExecutionBinding/);
  assert.ok(!tails[1].includes(CURRENT_DECISION_VIEW_INSTRUCTION));
  assert.match(JSON.stringify(items[1].slice(0, -1)), /EXACT_COMMITTED_RECEIPT/);
  assert.ok(items.every(list => ["system", "developer"].includes(list.at(-1).role)));
  assert.equal(bodies[2].tools?.length ?? 0, 0);
});

test("history-prefix-v2 refuses malformed work splits at admission", () => {
  const runtime = workContext("Current authority", "WORK_A");
  const [first, ...rest] = runtime.promptSections.sections;
  assert.throws(() => encodeOpenAICompatiblePrompt({
    ...base, runtimeContext: { ...runtime, id: "split", promptSections: { ...runtime.promptSections,
      sections: [{ ...first, historyPrefixV2: { stableContent: "work", dynamicContent: "" } }, ...rest] } },
  }, "system", "history-prefix-v2"), /Invalid history-prefix-v2 work split/);
  const complete = legacyModelInvocation({ ...base, promptLayout: "history-prefix-v2", runtimeContext: { ...runtime, id: "split" } });
  assert.equal(complete.promptLayout, undefined);
  assert.equal(complete.runtimeContext!.content, runtime.content);
  assert.equal(complete.runtimeContext!.promptSections, undefined);
  assert.match(complete.runtimeContext!.content, /WORK_A/);
});


for (const Model of [OpenAICompatibleModel, ResponsesModel]) for (const layout of ["history-prefix-v1", "history-prefix-v2"] as const)
test(`${Model.name} ${layout}: current profile and optional protocol precede history without retaining revoked instructions`, async t => {
  const bodies: any[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return Response.json(Model === ResponsesModel ? { status: "completed", output_text: "OK" }
      : { choices: [{ finish_reason: "stop", message: { content: "OK" } }] });
  });
  const model = new Model({ ...settings, promptLayout: layout });
  const skill: PrivateSkill = { id: "bound", name: "bound", description: "DISCOVERY_CATALOG_ONLY", version: 1,
    sourceKind: "inline", contentHash: "skill-version", updatedAt: 1, ownerUserId: "owner", instructions: "CURRENT_EXACT_SKILL" };
  for (const revision of [1, 2, 3]) {
    const profile = buildTaskProfile({ phase: "execution", intent: "execute", operations: [{ id: "fixture",
      executionRules: [revision === 3 ? "UPDATED_PROFILE_GUIDANCE" : "FIXED_PROFILE_GUIDANCE"], successEvidence: ["EXACT_EVIDENCE_REQUIRED"] }] });
    const runtime = workContext(`CURRENT_AUTHORITY_${revision}`, "CURRENT_WORK", profile, revision === 3 ? [] : [skill]);
    const assembler = new ContextAssembler({ runId: base.runId, model, systemPrompt: base.systemPrompt,
      systemPromptSections: base.systemPromptSections, runtimeContext: runtime,
      currentSkillInstructions: () => revision === 3 ? [] : [{ name: skill.name, body: skill.instructions,
        bodySha256: skill.contentHash, sourceToolCallId: "bound-load", activation: {
          skillId: skill.id, contentHash: skill.contentHash, actorUserId: "owner", runId: base.runId } }],
      policy: { executionHistoryProjection: "current" } });
    assembler.setDecisionContextProtocol(revision === 3 ? undefined : decisionContextToolDefinitions(tools).protocol);
    assembler.setRuntimeDirective(`CURRENT_DIRECTIVE_${revision}`);
    const messages = revision === 1 ? base.messages : [...base.messages,
      { role: "assistant" as const, content: "EXACT_COMMITTED_RECEIPT" }];
    const selectedTools = revision === 3 ? [] : tools;
    const context = await assembler.assemble(messages, selectedTools);
    const invocation = { ...base, tools: selectedTools, messages: context.messages, runtimeContext: context.runtimeContext };
    assert.equal(context.estimatedInputTokens, model.estimateInputTokens(invocation));
    assert.doesNotMatch(context.runtimeContext.content, /available_skills|DISCOVERY_CATALOG_ONLY/);
    const response = await model.complete(invocation);
    assert.equal((response.promptDiagnostics!.attempts[0].contextPresentation as { wireVerified: boolean }).wireVerified, true);
  }
  const heads = bodies.map(wire => Model === ResponsesModel ? wire.instructions : text(wire.messages[0]));
  const items = bodies.map(wire => Model === ResponsesModel ? wire.input : wire.messages);
  const tails = items.map(list => envelope(text(list.at(-1))).content);
  assert.equal(heads[0], heads[1], "changing state and appending evidence must preserve fixed guidance");
  assert.equal(heads[1].split("FIXED_PROFILE_GUIDANCE").length - 1, 1);
  assert.equal(heads[1].split("runtime_decision_context_protocol source=").length - 1, 1);
  assert.match(heads[1], /CURRENT_EXACT_SKILL/);
  assert.doesNotMatch(heads[1], /CURRENT_AUTHORITY_|CURRENT_DIRECTIVE_/);
  assert.doesNotMatch(tails[1], /FIXED_PROFILE_GUIDANCE|runtime_decision_context_protocol|available_skills/);
  assert.match(tails[1], /CURRENT_AUTHORITY_2|CURRENT_DIRECTIVE_2/);
  assert.match(JSON.stringify(items[1].slice(0, -1)), /EXACT_COMMITTED_RECEIPT/);
  assert.match(heads[2], /UPDATED_PROFILE_GUIDANCE/);
  assert.doesNotMatch(heads[2], /FIXED_PROFILE_GUIDANCE|runtime_decision_context_protocol|CURRENT_EXACT_SKILL/);
  assert.equal(bodies[2].tools?.length ?? 0, 0);
  assert.ok(items.every(list => ["system", "developer"].includes(list.at(-1).role)));
});
