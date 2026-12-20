import assert from "node:assert/strict";
import test from "node:test";
import { ContextAssembler } from "../src/runtime/context-assembler.ts";
import { deriveDecisionWorkingSet } from "../src/runtime/decision-working-set.ts";
import { committedDecisionRecords } from "../src/runtime/committed-decision-records.ts";
import { decisionContextToolDefinitions, decisionContextEvidenceReferences, toolCallWithoutDecisionContext } from "../src/runtime/decision-context-transport.ts";
import { deriveCurrentDecisionView } from "../src/runtime/current-decision-view.ts";
import { reconstructRecoveryTranscript } from "../src/runtime/recovery-transcript.ts";
import { projectDecisionEvidence } from "../src/runtime/decision-evidence-projection.ts";
import { createResultTool } from "../src/tools/result-tool.ts";
import { runAgentLoop } from "../src/runtime/agent-loop.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { modelInvocationComposition } from "../src/runtime/model-streaming.ts";
import type { ModelAdapter, ModelMessage, RuntimeEvent } from "../src/runtime/contracts.ts";
import type { ExecutionHistoryBasis } from "../src/runtime/execution-history-projection.ts";
import { committedEventsForMessages } from "./runtime-test-helpers.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import { withPromptLayout } from "../src/runtime/prompt-configuration.ts";
import { renderPromptBlocks } from "../src/runtime/prompt-sections.ts";

const identity = { runId: "action-decision", planId: "plan", stepId: "leaf", eventWatermark: 1,
  reducerVersion: "v1" as const, viewId: "view", decisionBasisDigest: "basis" };
const basis: ExecutionHistoryBasis = { identity, contextDecisionRequired: true, contextArgumentTools: ["inspect", "mutate"],
  toolEffects: { inspect: "read", mutate: "write" } };
const ref = (n: number) => ({ schema: "agentloop.resultRef/v1" as const, resultId: `rr_${n.toString(16).padStart(8, "0")}-1111-4111-8111-111111111111` });
const decision = (evidence: string[] = [], changes = {}) => ({ target: "subject-A", progress: "No observation yet; existing authority remains exact",
  remaining: "Read the required source content; scope B remains unknown", purpose: "Read the selected content", evidence, disposition: "retain", ...changes });
function pair(n: number, frame = decision(), result: unknown = { value: 42, scope: "A" }, options: {
  basis?: ExecutionHistoryBasis; tool?: string; args?: Record<string, unknown>; updates?: unknown[]; outcome?: "succeeded" | "failed" | "unknown";
  reasoning?: string;
} = {}): ModelMessage[] {
  return [{ role: "assistant", content: "", ...(options.reasoning ? { reasoningContent: options.reasoning } : {}),
    executionHistoryBasis: options.basis ?? basis, toolCalls: [{ id: `source${n}`, name: options.tool ?? "inspect",
      arguments: { selection: "A", ...options.args, _agentloopContext: { decision: frame, ...(options.updates ? { updates: options.updates } : {}) } } }] },
    { role: "tool", name: options.tool ?? "inspect", toolCallId: `source${n}`, content: JSON.stringify({ ...result as object, resultRef: ref(n) }), resultRef: ref(n),
      isError: options.outcome === "failed", executionOutcome: { invocationStatus: "completed", operationStatus: options.outcome ?? "succeeded" } }];
}
const derive = (messages: ModelMessage[]) => deriveDecisionWorkingSet({ runId: identity.runId, messages,
  records: committedDecisionRecords(committedEventsForMessages(messages)), materializeObservations: true });
const reader = createResultTool({} as never);
const definition = { name: reader.name, description: reader.description, inputSchema: reader.inputSchema };
const model: ModelAdapter = { completedExchangePolicy: "releasable", limits: { contextWindowTokens: 128000, maxOutputTokens: 4096 },
  complete: async () => { throw Error("No maintenance model call permitted"); } };
const assembler = () => {
  let committed: RuntimeEvent[] = [];
  const instance = new ContextAssembler({ runId: identity.runId, model, systemPrompt: "Preserve evidence and authority",
    runtimeContext: { phase: "execution", content: "Exact HIL: A only, do not publish, never repeat an unknown effect" },
    decisionEvents: () => committed });
  const assemble = instance.assemble.bind(instance);
  instance.assemble = async (messages, tools) => { committed = committedEventsForMessages(messages); return await assemble(messages, tools); };
  return instance;
};

test("normal action schema carries current progress from the first decision; semantic changes remain optional", () => {
  const tools = [{ name: "inspect", description: "Read", inputSchema: { type: "object", required: ["selection"], properties: { selection: { type: "string" } } } }];
  const offered = decisionContextToolDefinitions(tools);
  const schema = offered.definitions[0].inputSchema as any;
  assert.deepEqual(schema.required, ["selection"]);
  assert.equal(schema.properties._agentloopContext.properties.updates.type, "array");
  assert.equal(schema.properties._agentloopContext.required, undefined);
  const call = (pair(1)[0] as any).toolCalls[0];
  assert.deepEqual(toolCallWithoutDecisionContext(call, offered.names).arguments, { selection: "A" });
  assert.ok(call.arguments._agentloopContext.decision, "native arguments remain unchanged for Provider continuation");
  assert.equal(derive(pair(1)).rejections.length, 0, "omitting optional updates is valid");
});

for (const [domain, progress, remaining] of [
  ["code", "Revision r2 passes its bound unit check; r1 diagnostic is historical", "Integration on r2 has no evidence"],
  ["research", "Source A supports C; source B disagrees on date", "Earlier-period coverage remains unknown"],
  ["analysis", "For A in H1, 10+32=42; source revision r2", "No evidence for B or other periods"],
  ["artifact", "Draft r2 replaces r1; experiment deleted", "Final delivery and r2 acceptance remain unverified"],
]) test(`${domain}: progress and next action are joined to committed outcome, not promoted to authority`, async () => {
  const messages = [...pair(1), ...pair(2, decision(["@e1"], { target: domain, progress, remaining, purpose: "Inspect the missing evidence" }), { content: "exact source ".repeat(200) },
    { basis: { ...basis, contextEvidenceToolCallIds: ["source1"], contextEvidenceBindings: { "@e1": "source1" } } })];
  const before = structuredClone(messages), instance = assembler();
  const assembled = await instance.assemble(messages, [definition]);
  const frame = instance.decisionWorkingSet!.currentDecision!;
  assert.equal(frame.authority, "model"); assert.equal(frame.progress, progress); assert.equal(frame.remaining, remaining);
  assert.equal(frame.evidence[0].result?.resultId, ref(1).resultId);
  assert.equal(frame.source.result?.resultId, ref(2).resultId);
  assert.equal(frame.outcome.operationStatus, "succeeded");
  assert.equal(instance.decisionWorkingSet!.items.length, 0, "a progress statement does not create a verified fact");
  assert.equal(instance.decisionWorkingSet!.currentEvidence!.length, 2);
  assert.match(assembled.runtimeContext.content, /Exact HIL: A only/);
  assert.deepEqual(messages, before);
});

test("request-bound references include decision dependencies even without semantic updates", () => {
  const call = (pair(2, decision(["@e1"]))[0] as any).toolCalls[0];
  assert.deepEqual(decisionContextEvidenceReferences([call], ["inspect"], { "@e1": "source1" }), ["source1"]);
});

test("parallel actions preserve both purposes, dependencies and distinct outcomes; an invalid sibling cannot retire detail", () => {
  const first = pair(1), second = pair(2);
  const [a, resultA] = pair(3, decision(["source1"], { target: "A", progress: "A source acquired", disposition: "carry" }));
  const [b, resultB] = pair(4, decision(["source2"], { target: "B", progress: "B source acquired", disposition: "carry" }), {}, { outcome: "failed" });
  const batch = { ...a as any, toolCalls: [...(a as any).toolCalls, ...(b as any).toolCalls] };
  const state = derive([...first, ...second, batch, resultA, resultB]);
  assert.equal(state.view.parallelDecisions![0].target, "A");
  assert.equal(state.view.parallelDecisions![0].outcome.operationStatus, "succeeded");
  assert.equal(state.view.currentDecision!.target, "B");
  assert.equal(state.view.currentDecision!.outcome.operationStatus, "failed");
  assert.deepEqual(state.view.currentEvidence!.map(entry => entry.toolCallId), ["source1", "source2", "source3", "source4"]);
  const invalid = structuredClone(batch);
  delete invalid.toolCalls[1].arguments._agentloopContext.decision.purpose;
  const rejected = derive([...first, ...second, invalid, resultA, resultB]);
  assert.equal(rejected.reconciledToolCallIds.has("source1"), false);
  assert.equal(rejected.reconciledToolCallIds.has("source2"), false);
});

for (const invalid of ["foreign-step", "foreign-run", "future", "not-presented", "missing-purpose", "missing-disposition", "oversized", "ambiguous"]) {
  test(`invalid ${invalid} decision cannot release evidence or replace the preceding decision`, () => {
    const messages = pair(1);
    const frame: any = decision(["source1"], { disposition: "carry" });
    const requestBasis = structuredClone(basis);
    if (invalid === "foreign-step" || invalid === "foreign-run") (messages[0] as any).executionHistoryBasis = { ...basis,
      identity: { ...identity, ...(invalid === "foreign-step" ? { stepId: "other" } : { runId: "other" }) } };
    if (invalid === "future") frame.evidence = ["source2"];
    if (invalid === "not-presented") (requestBasis as any).contextEvidenceToolCallIds = [];
    if (invalid === "missing-purpose") delete frame.purpose;
    if (invalid === "missing-disposition") delete frame.disposition;
    if (invalid === "oversized") frame.progress = "x".repeat(1601);
    if (invalid === "ambiguous") messages.push(...pair(1));
    const current = derive([...messages, ...pair(2, frame, {}, { basis: requestBasis })]);
    assert.ok(current.rejections.some(entry => entry.reason === "invalid_action_decision"));
    assert.ok(!current.reconciledToolCallIds.has("source1"));
    assert.notEqual(current.view.currentDecision?.source.toolCallId, "source2");
  });
}

test("undeclared repeated writes remain separate effects and never acquire a guessed request identity", () => {
  const messages = [...pair(1, decision(), { written: true }, { tool: "mutate" }),
    ...pair(2, decision(["source1"], { progress: "The file was created", remaining: "Its content must be read", purpose: "Repeat with an explicit changed reason" }), { written: true }, { tool: "mutate" })];
  const result = derive(messages);
  assert.equal(result.view.currentDecision!.priorMatchingSuccess, undefined);
  assert.equal(result.view.currentEvidence!.length, 2, "matching writes are never coalesced");
  assert.equal(result.view.currentDecision!.outcome.operationStatus, "succeeded");
  assert.equal(result.rejections.length, 0);
  const changed = [...messages, ...pair(3, decision(["source2"]), {}, { tool: "mutate", basis: { ...basis,
    workProductVersions: [{ path: "report", versionId: "r2", evidenceToolCallIds: ["source2"] }] } })];
  assert.equal(derive(changed).view.currentDecision!.priorMatchingSuccess, undefined, "same arguments after a version change do not establish reusable success");
});

test("the committed frontier locates identical opaque commands without inventing source equivalence or dropping effects", () => {
  const messages = [...pair(1, decision(), { stdout: "group totals", exitCode: 0 }, { tool: "mutate", args: { command: "python3", args: ["analysis.py"] } }),
    ...pair(2, decision([], { remaining: "Generate the report" }), { stdout: "group totals", exitCode: 0 },
      { tool: "mutate", args: { args: ["analysis.py"], command: "python3" } })];
  const result = derive(messages);
  const prior = result.view.latestCommittedAction!.toolCalls[0].priorMatchingInvocation!;
  assert.equal(prior.count, 1);
  assert.equal(prior.toolCallId, "source1");
  assert.equal(prior.resultRef?.resultId, ref(1).resultId);
  assert.equal(prior.operationStatus, "succeeded");
  assert.equal(prior.sourceEquivalence, "not_established");
  assert.equal(result.view.currentDecision!.priorMatchingSuccess, undefined);
  assert.equal(result.view.currentEvidence!.length, 2, "opaque identical writes remain distinct exact Results");
  const changed = [...messages, ...pair(3, decision(), { stdout: "different totals" },
    { tool: "mutate", args: { command: "python3", args: ["different.py"] } })];
  assert.equal(derive(changed).view.latestCommittedAction!.toolCalls[0].priorMatchingInvocation, undefined);
  const unknown = structuredClone(messages);
  Object.assign(unknown[1], { isError: true, executionOutcome: { invocationStatus: "failed", operationStatus: "unknown" } });
  const unknownResult = derive(unknown);
  assert.equal(unknownResult.view.latestCommittedAction!.toolCalls[0].priorMatchingInvocation!.operationStatus, "unknown");
  assert.equal(unknownResult.archived.has("source1"), false, "a navigation match never authorizes replay or release of unknown effects");
});

test("parallel ordinary calls need no annotation while a malformed optional sibling still cannot retire evidence", () => {
  const optionalBasis = { ...basis, contextDecisionRequired: false };
  const first = pair(1, decision(), {}, { basis: optionalBasis });
  const second = pair(2, decision(["source1"], { disposition: "carry" }), {}, { basis: optionalBasis });
  const sibling = pair(3, decision(), {}, { basis: optionalBasis });
  const ordinary = (sibling[0] as any).toolCalls[0];
  delete ordinary.arguments._agentloopContext;
  (second[0] as any).toolCalls.push(ordinary);
  const messages = [...first, ...second, sibling[1]];
  const valid = derive(messages);
  assert.equal(valid.rejections.length, 0);
  assert.equal(valid.reconciledToolCallIds.has("source1"), true);
  ordinary.arguments._agentloopContext = { decision: "invalid" };
  const invalid = derive(messages);
  assert.ok(invalid.rejections.some(entry => entry.reason === "invalid_action_decision"));
  assert.equal(invalid.reconciledToolCallIds.has("source1"), false);
});

test("ordinary execution consumes exact committed Results without model progress annotations or a maintenance call", async () => {
  let turns = 0, reads = 0;
  const tools = new ToolRegistry([reader, { name: "inspect", description: "Read the selected value", effect: "read", replaySafe: true,
    inputSchema: { type: "object", required: ["selection"], properties: { selection: { type: "string" } } },
    parse: value => value, execute: async () => { reads++; return { value: 42, caveat: "B remains unknown" }; } }]);
  const events: RuntimeEvent[] = [];
  const result = await runAgentLoop({ runId: identity.runId, input: "Read A only; explain its value and preserve uncertainty about B.",
    tools, grant: createCapabilityGrant({ runId: identity.runId, planId: "plan", stepId: "leaf", depth: 0,
      allowedToolNames: ["inspect", "read_result"], allowedSkillIds: [] }),
    systemPrompt: "Use the current user requirement and exact committed Results.", maxSteps: 3,
    emit: event => { events.push(event); }, model: { ...model, complete: async request => {
      turns++;
      if (turns === 1) {
        const schema = request.tools.find(tool => tool.name === "inspect")!.inputSchema as any;
        assert.deepEqual(schema.required, ["selection"]);
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "read-A", name: "inspect", arguments: { selection: "A" } }] };
      }
      const presented = JSON.stringify({ runtime: request.runtimeContext?.content, messages: request.messages });
      assert.match(presented, /42/);
      assert.match(presented, /B remains unknown/);
      assert.match(request.runtimeContext!.content, /latestCommittedAction/);
      assert.match(request.runtimeContext!.content, /read-A/);
      return { content: "A is 42. B remains unknown.", finishReason: "stop", toolCalls: [] };
    } } });
  assert.equal(reads, 1);
  assert.equal(turns, 2);
  assert.match(result.output, /42/);
  const checkpoint = events.find(event => event.type === "assistant.committed" && (event.data.toolCalls as any[])?.length)!;
  assert.equal((checkpoint.data.executionHistoryBasis as ExecutionHistoryBasis).contextDecisionRequired, false);
  assert.equal(events.some(event => event.type === "tool.rejected"), false);
});

for (const Model of [OpenAICompatibleModel, ResponsesModel]) test(`${Model.name}: SDK wire keeps ordinary inputs sufficient and current Results privileged without changing schemas`, async t => {
  const sent: any[] = [];
  const responses = Model === ResponsesModel;
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return Response.json(responses
      ? { status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Observed.", annotations: [] }] }] }
      : { choices: [{ finish_reason: "stop", message: { content: "Observed." } }] });
  });
  const adapter = withPromptLayout(new Model({ baseUrl: "https://execution-wire.example.test/v1", apiKey: "fixture-only", model: "fixture",
    contextWindowTokens: 128000, maxOutputTokens: 4096, maxAttempts: 1 }), "history-prefix-v1");
  const definitions = decisionContextToolDefinitions([{ name: "inspect", description: "Read a selected value", inputSchema: {
    type: "object", additionalProperties: false, required: ["selection"], properties: { selection: { type: "string" } },
  } }]).definitions;
  const fixed = renderPromptBlocks([{ key: "system.base", stability: "stable", content: "Fixed execution rules." }]);
  for (const value of ["No local Result yet", "EXACT_COMMITTED_VALUE_42"]) await adapter.complete({
    runId: "execution-wire", phase: "execution", systemPrompt: fixed.content, systemPromptSections: fixed.promptSections,
    runtimeContext: { id: `execution-wire:${value}`, phase: "execution", ...renderPromptBlocks([{ key: "runtime.base", content: value }]) }, messages: [{ role: "user", content: "Read A; retain uncertainty about B." }],
    tools: definitions,
  });
  assert.deepEqual(sent[0].tools, sent[1].tools, "the first observation changes dynamic state, not ordinary tool syntax");
  const parameters = responses ? sent[1].tools[0].parameters : sent[1].tools[0].function.parameters;
  assert.deepEqual(parameters.required, ["selection"]);
  assert.equal(parameters.properties._agentloopContext.required, undefined);
  const tail = (responses ? sent[1].input : sent[1].messages).at(-1);
  assert.ok(["system", "developer"].includes(tail.role));
  assert.match(JSON.stringify(tail), /EXACT_COMMITTED_VALUE_42/);
  assert.equal(sent[1].promptLayout, undefined);
});

test("partial and unknown effects retain honest progress and native continuation across restart and HIL", async () => {
  for (const mode of ["unknown", "pending", "reasoning", "cancelled"]) {
    const messages = [...pair(1), ...pair(2, decision(["source1"], { progress: "Preparation observed", remaining: "The effect still needs evidence" }), {},
      { tool: "mutate", ...(mode === "unknown" ? { outcome: "unknown" } : {}), ...(mode === "reasoning" ? { reasoning: "native continuation" } : {}) })];
    if (mode === "pending" || mode === "cancelled") messages.pop();
    const events: RuntimeEvent[] = [];
    for (const message of messages) {
      if (message.role === "assistant") events.push({ type: "assistant.committed", data: { ...message, finishReason: "tool_calls" } });
      if (message.role === "tool") events.push({ type: "tool.completed", data: { toolName: message.name, toolCallId: message.toolCallId,
        result: message.content, resultRef: message.resultRef, ...message.executionOutcome } });
    }
    if (mode === "cancelled") events.push({ type: "run.cancelled", data: {} });
    const original = derive(messages);
    const restored = reconstructRecoveryTranscript({ userInput: "HIL: A only; never retry the effect", stepId: "leaf", events: [
      { seq: 1, type: "plan.step.started", data: { planId: "plan", stepId: "leaf" } }, ...events.map((event, index) => ({ ...event, seq: index + 2 }))] });
    const after = deriveDecisionWorkingSet({ runId: identity.runId, messages: restored.messages, records: committedDecisionRecords(restored.workProductEvents ?? []), materializeObservations: true });
    assert.deepEqual(after.view.currentDecision, original.view.currentDecision, mode);
    assert.ok(!after.archived.has("source2"), mode);
    assert.equal(after.view.currentDecision!.outcome.operationStatus, mode === "reasoning" ? "succeeded" : "unknown");
    assert.match(restored.messages[0].content, /HIL: A only/);
  }
});

test("execution and assessment retain current decision dependencies even when their detail was carried", () => {
  const messages = [...pair(1), ...pair(2, decision(["source1"], { disposition: "carry", progress: "A=42", remaining: "B unknown" })),
    ...pair(3, decision(["source2"], { disposition: "carry", progress: "A=42", remaining: "B unknown" }))];
  const state = derive(messages);
  const evidence = messages.filter(message => message.role === "tool").map(message => ({ toolCallId: message.toolCallId, toolName: message.name,
    result: message.content, resultRef: message.resultRef, isError: false, ...message.executionOutcome }));
  const selected = projectDecisionEvidence({ evidence, workingSet: { ...state.view, history: state.history }, reconciledToolCallIds: state.reconciledToolCallIds });
  assert.deepEqual(selected.map(entry => entry.toolCallId), ["source2", "source3"]);
  assert.deepEqual(state.view.currentEvidence!.map(entry => entry.toolCallId), ["source2", "source3"]);
  assert.equal(state.view.currentDecision!.remaining, "B unknown");
});

test("100 to 160 solved observations keep the same progress, exact current sources, unresolved conflict and authority", async () => {
  const measurements: { steps: number; baselineCharacters: number; currentCharacters: number }[] = [];
  for (const steps of [100, 160]) {
    const messages: ModelMessage[] = [{ role: "user", content: "Only A; B unknown; no publication authorized" }, ...pair(1)];
    const conflict = { id: "date-conflict", category: "conflict", text: "A and B disagree on date; unresolved", certainty: "tentative", scope: "A vs B",
      evidence: ["source1"], disposition: "retain" };
    for (let n = 2; n <= steps; n++) messages.push(...pair(n, decision([`source${n - 1}`], { disposition: "carry", progress: "Current result A=42 with source scope",
      remaining: "B coverage and source date conflict remain unresolved", purpose: "Inspect the needed current revision" }),
      { value: 42, detail: "old completed attempt ".repeat(25), revision: n }, { ...(n === 2 ? { updates: [conflict] } : {}) }));
    const instance = assembler();
    const current = await instance.assemble(messages, [definition]);
    const canonical = new ContextAssembler({ runId: identity.runId, model: { ...model, limits: { ...model.limits, contextWindowTokens: 2_000_000 } },
      systemPrompt: "Preserve evidence and authority", runtimeContext: { phase: "execution", content: "Exact HIL: A only, do not publish, never repeat an unknown effect" },
      policy: { executionHistoryProjection: "canonical" } });
    const baseline = await canonical.assemble(messages, [definition]);
    const measure = (v: typeof current) => modelInvocationComposition({ phase: "execution", systemPrompt: "fixed", tools: [definition], ...v }).totalCharacters as number;
    measurements.push({ steps, baselineCharacters: measure(baseline), currentCharacters: measure(current) });
    assert.deepEqual(instance.decisionWorkingSet!.currentEvidence!.map(entry => entry.toolCallId), ["source1", `source${steps - 1}`, `source${steps}`]);
    assert.equal(instance.decisionWorkingSet!.items[0].category, "conflict");
    assert.equal(instance.decisionWorkingSet!.items[0].status, "active");
    assert.equal(instance.decisionWorkingSet!.currentDecision!.authority, "model");
    assert.match(current.messages[0].content, /no publication authorized/);
    assert.equal(current.contextEpoch, 0);
  }
  assert.ok(measurements[1].baselineCharacters > measurements[0].baselineCharacters * 1.5);
  assert.ok(measurements[1].currentCharacters < measurements[0].currentCharacters * 1.03);
  console.log(`ACTION_DECISION_60_PERCENT ${JSON.stringify(measurements)}`);
});

test("an ordinary model turn consumes committed progress and returns the answer without a state-maintenance call or repeated effect", async () => {
  let turns = 0, effects = 0;
  const initial = [...pair(1), ...pair(2, decision(["source1"], { progress: "A=42 has been read", remaining: "No further acquisition; B unknown", purpose: "Read exact source before answering", disposition: "carry" }))];
  const tools = new ToolRegistry([reader, { name: "inspect", description: "Read", effect: "read", replaySafe: true, inputSchema: { type: "object" },
    parse: value => value, execute: async () => { effects++; return { value: 42 }; } }]);
  const events: RuntimeEvent[] = [];
  const result = await runAgentLoop({ runId: identity.runId, input: "Answer A; do not publish", initialMessages: initial,
    tools, grant: createCapabilityGrant({ runId: identity.runId, planId: "plan", stepId: "leaf", depth: 0, allowedToolNames: ["inspect", "read_result"], allowedSkillIds: [] }),
    systemPrompt: "Use current progress and exact results", maxSteps: 2, emit: event => { events.push(event); },
    model: { ...model, complete: async request => {
      turns++; assert.match(request.runtimeContext!.content, /A=42 has been read/);
      assert.ok(!(request.tools[0].inputSchema as any).required?.includes("_agentloopContext"));
      return { content: "A=42; B remains unknown; no publication.", finishReason: "stop", toolCalls: [] };
    } } });
  assert.match(result.output, /A=42/); assert.equal(turns, 1); assert.equal(effects, 0);
  assert.equal(events.filter(event => event.type === "tool.dispatched").length, 0);
});

test("a completed action never closes a canonical assessment gap or changes a user amendment", () => {
  const base = deriveCurrentDecisionView({ runId: identity.runId });
  const current = { ...base, identity, currentGap: { ...base.currentGap, assessmentGaps: [{ id: "delivery-gap", status: "open" }] } } as any;
  const before = structuredClone(current);
  const state = deriveDecisionWorkingSet({ runId: identity.runId, currentView: current, messages: pair(1, decision([], { progress: "The model claims everything is done", remaining: "None claimed" })) });
  assert.equal(state.view.currentDecision!.authority, "model");
  assert.deepEqual(current, before); assert.equal(current.currentGap.assessmentGaps[0].status, "open");
});

function progressFor(events: RuntimeEvent[], bound = false) {
  const view = deriveCurrentDecisionView({ runId: identity.runId });
  return deriveDecisionWorkingSet({ runId: identity.runId, records: committedDecisionRecords(events), messages: [],
    currentView: { ...view, identity, contract: { ...view.contract, resultBindings: bound
      ? [{ schema: "agentloop.resultBinding/v1", relation: "dependency", result: ref(1) }] : [] } } });
}

test("a rejected argument leaves sibling receipts intact without claiming an unresolved effect", () => {
  const [one, two] = [pair(1), pair(2)];
  const assistant = { ...one[0], toolCalls: [one[0], two[0]].flatMap(m => m.role === "assistant" ? m.toolCalls ?? [] : []) };
  const events = committedEventsForMessages([assistant, two[1]]);
  const rejected: RuntimeEvent = { type: "tool.rejected", data: { toolCallId: "source1", toolName: "inspect", failurePhase: "prepare" } };
  events.splice(1, 0, rejected);
  const projected = progressFor(events);
  assert.ok(projected.unsafeEffectToolCallIds.has("source1"));
  assert.equal(projected.view.progress?.state, "ready_for_assessment");
  assert.deepEqual(projected.view.latestCommittedAction?.toolCalls.map(c => c.invocationStatus), ["rejected", "completed"]);
  assert.equal(progressFor([...events, ...committedEventsForMessages(pair(3))]).view.progress?.state, "ready_for_assessment");
  for (const failurePhase of ["execute", "runtime"]) {
    assert.equal(progressFor([{ ...rejected, data: { ...rejected.data, failurePhase } }]).view.progress?.state, "ready_for_assessment");
  }
});

test("bound Action receipts and identity conflicts stay visible without an effect classification", () => {
  const carried = (): RuntimeEvent => ({ type: "tool.completed", data: {
    toolCallId: "source1", toolName: "mutate", result: "ok", resultRef: ref(1), operationStatus: "succeeded",
    toolReceipt: { execution: { actionId: "action", attempt: 1, fence: 1, } },
  } });
  const applied = carried();
  assert.equal(progressFor([applied], true).view.progress?.state, "ready_for_assessment");
  assert.ok(progressFor([applied], true).unsafeEffectToolCallIds.has("source1"));
  assert.equal(progressFor([applied]).view.progress?.state, "ready_for_assessment");
  assert.equal(progressFor([applied, applied], true).view.progress?.state, "ready_for_assessment");
  assert.equal(progressFor([carried()], true).view.progress?.state, "ready_for_assessment");
  const messages = pair(1, decision(), {}, { tool: "mutate" });
  const events = [committedEventsForMessages(messages)[0], carried()];
  const projection = deriveDecisionWorkingSet({ runId: identity.runId, messages, records: committedDecisionRecords(events),
    currentView: { ...deriveCurrentDecisionView({ runId: identity.runId }), identity }, materializeObservations: true });
  assert.equal(projection.view.progress?.state, "ready_for_assessment");
  assert.equal(projection.archived.has("source1"), true);
});

test("a same-argument lookup is navigation, only a matching Runtime synthesis request governs one complete batch", () => {
  const first = committedEventsForMessages(pair(1));
  const second = committedEventsForMessages(pair(2, decision(), { value: 43 })).map(e => ({ ...e, data: { ...e.data, step: 2 } }));
  const events = [...first, ...second];
  const requested = (step: number): RuntimeEvent => ({ type: "runtime.observation_synthesis_requested",
    data: { step, progressBasisDigest: "receipt" } });
  const state = (events: RuntimeEvent[]) => progressFor(events).view.progress?.state;
  assert.equal(progressFor(events).view.latestCommittedAction?.toolCalls.at(-1)?.priorMatchingInvocation?.count, 1);
  assert.equal(state(events), "ready_for_assessment");
  assert.equal(state([...events, requested(1)]), "ready_for_assessment");
  assert.equal(state([...events.slice(0, -1), requested(2), events.at(-1)!]), "ready_for_assessment");
  assert.equal(state([...events, requested(2)]), "repeated_observation");
  for (const finishReason of ["length", "stop"]) {
    assert.equal(state([...events, requested(2), { type: "assistant.committed", data: { finishReason, toolCalls: [] } }]), "ready_for_assessment");
  }
  assert.equal(state([...events, requested(2), ...committedEventsForMessages(pair(3))]), "ready_for_assessment");
});

test("a committed reader selection error stays visible without promoting a read repair to effect recovery", () => {
  const event = (toolName: string): RuntimeEvent => ({ type: "tool.failed", data: {
    toolCallId: "source1", toolName, failurePhase: "execute", recoverableRead: true,
    resultReadDiagnostic: { schema: "agentloop.resultReadDiagnostic/v1", namespace: "runtime_result_envelope",
      resultId: ref(2).resultId, view: "result", pointer: "/rows", reason: "array_item_too_large", version: "a".repeat(64) },
  } });
  for (const tool of ["inspect", "mutate"]) {
    const batch = committedEventsForMessages(pair(1, decision(), {}, { tool }));
    const result = progressFor([batch[0], event(tool), ...committedEventsForMessages(pair(3))]);
    assert.equal(result.view.progress?.state, tool === "inspect" ? "ready_for_assessment" : "ready_for_assessment");
    assert.ok(result.unsafeEffectToolCallIds.has("source1"));
  }
});
