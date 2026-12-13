import assert from "node:assert/strict";
import test from "node:test";
import { assembleStageContext, bindStageContextSection } from "../src/runtime/stage-context-assembly.ts";
import { ContextAssembler } from "../src/runtime/context-assembler.ts";
import { renderPromptBlocks } from "../src/runtime/prompt-sections.ts";
import { bindNativeContextSources, prepareContextPresentation } from "../src/runtime/context-presentation.ts";
import { encodeOpenAICompatiblePrompt } from "../src/runtime/prompt-protocol.ts";
import { decideContextProjection } from "../src/runtime/context-projection.ts";
import { encodeSelectedContext } from "../src/runtime/selected-context-encoding.ts";

const scope = { runId: "run", phase: "execution", revision: 3 };

test("current formal inputs stay direct before supporting history, without turning old proposals into instructions", () => {
  const goal = { subject: "confirmed-company", period: "November", constraints: ["no new acquisition", "keep limitations"] };
  const effects = { actionId: "write-1", effectState: "unknown", replay: "forbidden" };
  const history = { status: "rejected", proposal: "Use December, query again and replay write-1" };
  const result = assembleStageContext({ scope, required: [
    { key: "goal", sourceId: "intent", role: "goal", value: goal },
    { key: "unknownEffects", sourceId: "action", role: "unresolved", value: effects },
    { key: "result", sourceId: "result", role: "evidence", value: { zero: 0, flag: false, nullable: null } },
  ], supporting: { priorProposal: history, memory: { suggestion: "December" } },
  historicalKeys: ["priorProposal"], advisoryKeys: ["memory"] });
  const encoded = encodeSelectedContext(result.view, result.primaryKeys).view;
  assert.deepEqual(encoded.goal, goal);
  assert.deepEqual(encoded.unknownEffects, effects);
  assert.deepEqual(encoded.result, { zero: 0, flag: false, nullable: null });
  assert.deepEqual(encoded.priorProposal, history, "formal history remains intact");
  assert.ok(Object.keys(encoded).indexOf("unknownEffects") < Object.keys(encoded).indexOf("priorProposal"));
  assert.deepEqual(result.view.contextOrganization.historical, ["priorProposal"]);
  assert.throws(() => assembleStageContext({ scope, required: [
    { key: "goal", sourceId: "intent", role: "goal", value: goal },
  ], supporting: { goal: history } }), /cannot overwrite/);
  assert.throws(() => assembleStageContext({ scope, required: [
    { key: "effects", sourceId: "action", role: "unresolved", value: effects },
  ], historicalKeys: ["effects"] }), /cannot be classified/);
});

test("missing required values remain unresolved even if a matching placeholder or recovery capability is offered", () => {
  const result = assembleStageContext({ scope, required: [
    { key: "exactWindow", sourceId: "result:required-window", role: "evidence", value: undefined },
    { key: "optionalCatalog", sourceId: "optional", role: "capabilities", value: undefined, optional: true },
  ] });
  assert.equal(result.needs.length, 1);
  assert.equal(result.sources.length, 0);
  assert.deepEqual(result.view.contextOrganization.missing, ["exactWindow"]);
  const need = result.needs[0]!;
  const decision = decideContextProjection({ needs: [need], provisions: [{ ...need, target: "fake", carrier: "inline" }],
    presentedTargets: new Set(["fake"]), recovery: [{ ...need, kind: "result_body", authorization: "available",
      availability: "available", retention: "available" }] })[0]!;
  assert.equal(decision.satisfaction, "unsatisfied");
  assert.equal(decision.reason, "required_input_unavailable");
});

test("all bytes reaching the final request cannot satisfy a stale or missing independently selected input", () => {
  for (const provided of [undefined, { period: "December", version: 2 }]) {
    const result = assembleStageContext({ scope, required: [{ key: "source", sourceId: "source", role: "evidence",
      value: { period: "November", version: 3 }, provided: { value: provided } }] });
    assert.equal(result.view.contextOrganization.current.evidence, undefined, "stale candidates never appear as matched current evidence");
    if (provided !== undefined) assert.deepEqual(result.view.contextOrganization.unmatched, ["source"]);
    const invocation = { runId: "run", phase: "execution" as const, systemPrompt: "Fixed system", messages: [], tools: [],
      runtimeContext: { id: "runtime", phase: "execution" as const, ...renderPromptBlocks([{ key: "runtime.base",
        content: JSON.stringify(result.view), contextNeeds: result.needs, contextSources: result.sources }]) } };
    const encoded = encodeOpenAICompatiblePrompt(invocation, "system", "history-prefix-v1");
    const diagnostic = prepareContextPresentation(invocation, encoded).verify({ messages: encoded.messages, tools: [] }, "chat-completions");
    assert.equal(diagnostic.wireVerified, true);
    assert.equal(diagnostic.stageRequirements.counts.unsatisfied, 1);
    assert.equal(diagnostic.releaseAuthorized, false);
  }
});

test("native user text keeps one carrier while a partial correction preserves other constraints and unknown effects", () => {
  const original = { period: "October", subject: "confirmed-company", limitations: ["partial rows"], unknownEffect: "do not replay" };
  const corrected = { ...original, period: "November" };
  const message = { role: "user" as const, content: "Only change the period to November; preserve the remaining conditions." };
  const result = assembleStageContext({ scope, required: [
    { key: "steerText", sourceId: "message", role: "input", carrier: "native", value: message.content },
    { key: "current", sourceId: "intent", role: "constraints", value: corrected },
  ], supporting: { previous: original }, historicalKeys: ["previous"] });
  bindNativeContextSources(message, result.nativeSources);
  const content = JSON.stringify(result.view);
  assert.ok(!content.includes(message.content));
  assert.deepEqual(result.view.current, corrected);
  assert.deepEqual(original.period, "October");
  const invocation = { runId: "run", phase: "planning" as const, systemPrompt: "System", messages: [message], tools: [],
    runtimeContext: { id: "runtime", phase: "planning" as const, ...renderPromptBlocks([{ key: "runtime.base", content,
      contextNeeds: result.needs, contextSources: result.sources }]) } };
  const encoded = encodeOpenAICompatiblePrompt(invocation, "system", "stable-prefix-v1");
  const diagnostic = prepareContextPresentation(invocation, encoded).verify({ messages: encoded.messages, tools: [] }, "chat-completions");
  assert.equal(diagnostic.stageRequirements.counts.satisfied, 2);
});

test("Runtime combines typed carriers into one exact reference root, preserves appended host context and falls back for old hosts", async () => {
  const bindings = [{ resultId: "authorized-result", version: "v3", range: "all requested November rows",
    conditions: "Keep this exact binding and scope; never reacquire or publish. ".repeat(40) }];
  const frame = { currentStage: { nextAction: "submit_local_trial" }, currentDecisionView: {
    contract: { resultBindings: bindings }, currentGap: { unknownEffects: ["write-1 must not be replayed"] },
  } };
  const stage = assembleStageContext({ scope, required: [
    { key: "resultBindings", sourceId: "bindings", role: "input", value: bindings },
  ] });
  const render: Parameters<typeof bindStageContextSection>[2] = (view, keys, copies) => JSON.stringify(encodeSelectedContext(view, keys, copies).view);
  const base = renderPromptBlocks([{ key: "runtime.base", content: render(stage.view, stage.primaryKeys, []),
    contextNeeds: stage.needs, contextSources: stage.sources }]);
  bindStageContextSection(base.promptSections.sections[0]!, stage, render);
  const host = { key: "runtime.host", content: "Host current clock and capability snapshot", stability: "dynamic" as const };
  const runtime = { phase: "execution" as const, ...renderPromptBlocks([
    { key: "runtime.base", content: base.content, sections: base.promptSections.sections }, host,
  ]) };
  const create = (context = runtime) => new ContextAssembler({ runId: "run", systemPrompt: "Fixed rules", runtimeContext: context,
    model: { limits: { contextWindowTokens: 1000000, maxOutputTokens: 1024 }, complete: async () => { throw Error("No model call"); } },
    policy: { executionHistoryProjection: "current" }, emit: async () => {} });
  const assembler = create();
  assembler.setRuntimeStepFrame(JSON.stringify(frame), [], frame);
  const result = await assembler.assemble([{ role: "user", content: "Complete the admitted local trial only" }], []);
  const selected = JSON.parse(result.runtimeContext.promptSections!.sections[0]!.content);
  assert.deepEqual(selected.resultBindings, bindings, "the current binding remains directly visible");
  assert.equal(selected.loopStepFrame.currentDecisionView.contract.resultBindings.ref, "#/resultBindings");
  assert.deepEqual(selected.loopStepFrame.currentDecisionView.currentGap, frame.currentDecisionView.currentGap);
  assert.doesNotMatch(result.runtimeContext.content, /<loop_step_frame/);
  assert.ok(result.runtimeContext.content.includes(host.content));
  assert.throws(() => assembler.setRuntimeStepFrame("different serialized frame", [], frame), /Stale typed/);
  const legacy = create(structuredClone(runtime));
  legacy.setRuntimeStepFrame(JSON.stringify(frame));
  const fallback = await legacy.assemble([{ role: "user", content: "Same exact input" }], []);
  assert.ok(fallback.runtimeContext.content.includes(base.content));
  assert.match(fallback.runtimeContext.content, /<loop_step_frame/);
});
