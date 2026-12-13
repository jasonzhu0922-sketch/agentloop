import assert from "node:assert/strict";
import test from "node:test";
import { prepareStageContextRequirements } from "../src/runtime/stage-context-requirements.ts";
import { bindNativeContextSources, contextNeedsForSections, contextSourcesForSections, prepareContextPresentation } from "../src/runtime/context-presentation.ts";
import { renderPromptBlocks, appendDynamicPromptSection, legacyModelInvocation } from "../src/runtime/prompt-sections.ts";
import { encodeOpenAICompatiblePrompt } from "../src/runtime/prompt-protocol.ts";
import { buildUserAuthorityContext, projectUserAuthorityForPrompt, USER_AUTHORITY_INSTRUCTION } from "../src/runtime/user-authority.ts";

const formal = { goal: "Use only the November scope.", zero: 0, flag: false, nullable: null, missingRange: "not observed" };
const required = [{ key: "current", sourceId: "private-formal-owner", value: formal }];
const scope = { runId: "run", intentId: "intent", revision: 3, phase: "planning" };
const prepare = (supplied: Record<string, unknown>, boundary = scope) => prepareStageContextRequirements({ required, scope: boundary, supplied });
const request = (supplied: Record<string, unknown>) => {
  const declaration = prepare(supplied);
  return { runId: "run", phase: "planning" as const, systemPrompt: "Fixed instructions", messages: [], tools: [],
    runtimeContext: { id: "runtime", phase: "planning" as const, ...renderPromptBlocks([{ key: "runtime.base", content: JSON.stringify(supplied),
      contextNeeds: declaration.needs, contextSources: declaration.sources }]) } };
};

test("formal need survives omitted or stale supplied content, even when every selected byte reaches the wire", () => {
  for (const supplied of [{}, { current: { ...formal, goal: "Use December instead." } }, { current: { ...formal, zero: null } }]) {
    const invocation = request(supplied);
    const encoded = encodeOpenAICompatiblePrompt(invocation, "system", "history-prefix-v1");
    const diagnostic = prepareContextPresentation(invocation, encoded).verify({ messages: encoded.messages, tools: [] }, "chat-completions");
    assert.equal(diagnostic.wireVerified, true);
    assert.equal(diagnostic.counts.unsatisfied, 0, "selected-carrier completeness remains a separate fact");
    assert.equal(diagnostic.stageRequirements.count, 1);
    assert.equal(diagnostic.stageRequirements.counts.unsatisfied, 1);
    assert.equal(diagnostic.stageRequirements.completeBusinessNeedCoverage, false);
    assert.doesNotMatch(JSON.stringify(diagnostic), /private-formal-owner|Use December|November/);
  }
  const invocation = request({ current: formal });
  const encoded = encodeOpenAICompatiblePrompt(invocation, "system", "history-prefix-v1");
  const diagnostic = prepareContextPresentation(invocation, encoded).verify({ messages: encoded.messages, tools: [] }, "chat-completions");
  assert.equal(diagnostic.stageRequirements.counts.satisfied, 1);
  assert.equal(diagnostic.releaseAuthorized, false);
});

test("typed append preserves phase requirements while mutation, old transport and new scope never inherit provision proof", () => {
  const invocation = request({ current: formal });
  const context = invocation.runtimeContext;
  const next = appendDynamicPromptSection(context.content, context.promptSections, "runtime.time", "current time");
  assert.equal(contextNeedsForSections(next.promptSections?.sections).length, 1);
  assert.equal(contextSourcesForSections(next.promptSections?.sections).length, 1);
  const section = context.promptSections.sections[0] as { content: string };
  section.content = "replacement";
  assert.equal(contextNeedsForSections(context.promptSections.sections).length, 1);
  assert.equal(contextSourcesForSections(context.promptSections.sections).length, 0);
  const fresh = request({ current: formal });
  const old = legacyModelInvocation(fresh);
  assert.equal(contextNeedsForSections(old.runtimeContext?.promptSections?.sections).length, 0);
  assert.equal(contextNeedsForSections(structuredClone(fresh).runtimeContext.promptSections.sections).length, 0);
  assert.notEqual(prepare({ current: formal }).needs[0]!.scope, prepare({ current: formal }, { ...scope, revision: 4 }).needs[0]!.scope);
});

test("zero, false, null and empty exact requirements are not mistaken for absence", () => {
  for (const value of [0, false, null, "", [], {}]) {
    const declaration = prepareStageContextRequirements({ scope, required: [{ key: "value", sourceId: "owner", value }], supplied: {} });
    assert.equal(declaration.needs.length, 1);
    assert.equal(declaration.sources.length, 0);
  }
});

test("only an explicitly supplied identical fixed authority rule removes the dynamic rule copy", () => {
  const authority = buildUserAuthorityContext({ userInput: "Only November, in Chinese." });
  assert.equal(projectUserAuthorityForPrompt(authority), authority);
  assert.equal(projectUserAuthorityForPrompt(authority, "other host rule"), authority);
  const projected = projectUserAuthorityForPrompt(authority, USER_AUTHORITY_INSTRUCTION);
  assert.equal(Object.hasOwn(projected, "instruction"), false);
  assert.equal(projected.originalUserInput, authority.originalUserInput);
  assert.deepEqual(projected.humanLoopAnswers, authority.humanLoopAnswers);
  const custom = { ...authority, instruction: "Host-specific additional authority instructions." };
  assert.equal(projectUserAuthorityForPrompt(custom, USER_AUTHORITY_INSTRUCTION), custom);
  assert.equal(authority.instruction, USER_AUTHORITY_INSTRUCTION);
});

test("native user input is the primary exact carrier, with no duplicate dynamic text or proof after replacement", () => {
  const text = "Use only the confirmed November source and preserve unknown effects. ".repeat(30);
  const message = { role: "user" as const, content: text };
  const declarations = prepareStageContextRequirements({ scope, required: [{ key: "text", sourceId: "current-user", value: text }], supplied: { text: message.content } });
  bindNativeContextSources(message, declarations.sources);
  const runtime = { id: "runtime", phase: "planning" as const, ...renderPromptBlocks([{ key: "runtime.base", content: '{"messageId":"existing-message"}', contextNeeds: declarations.needs }]) };
  const invocation = { runId: "run", phase: "planning" as const, systemPrompt: "Fixed rules", messages: [message], tools: [], runtimeContext: runtime };
  const inspect = (messages = invocation.messages) => {
    const current = { ...invocation, messages }, encoded = encodeOpenAICompatiblePrompt(current, "system", "history-prefix-v1");
    return prepareContextPresentation(current, encoded).verify({ messages: encoded.messages, tools: [] }, "chat-completions");
  };
  assert.equal(inspect().stageRequirements.counts.satisfied, 1);
  assert.ok(!runtime.content.includes(text));
  assert.equal(inspect([]).stageRequirements.counts.unsatisfied, 1);
  assert.equal(inspect([{ ...message }]).stageRequirements.counts.unsatisfied, 1, "lost local mapping stays unknown");
  message.content = "A later, different user condition.";
  assert.equal(inspect().stageRequirements.counts.unsatisfied, 1);
});
