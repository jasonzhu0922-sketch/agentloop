import assert from "node:assert/strict";
import test from "node:test";
import { contextSourcesForSections, contextValueSource, prepareContextPresentation, scopeContextSources } from "../src/runtime/context-presentation.ts";
import { appendDynamicPromptSection, legacyModelInvocation, renderPromptBlocks } from "../src/runtime/prompt-sections.ts";
import { encodeOpenAICompatiblePrompt } from "../src/runtime/prompt-protocol.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import { RecoveryContext } from "../src/runtime/recovery-context.ts";
import { projectAssessmentContext } from "../src/planning/assessment-context-projection.ts";
import { withBoundResultContext } from "../src/runtime/bound-result-preparation.ts";
import type { ModelInvocation } from "../src/runtime/contracts.ts";
import { promptDiagnosticsFromError } from "../src/runtime/prompt-cache-diagnostics.ts";

const ref = { schema: "agentloop.resultRef/v1", resultId: "rr_00000000-0000-4000-8000-000000000001" } as const;
const result = JSON.stringify({ values: [0, false, null, "", "精确值"], detail: "EVIDENCE SECRET ".repeat(100) });
const view = { evidence: { toolCalls: [{ toolCallId: "read-1", resultRef: ref, result }] } };
const settings = { baseUrl: "https://presentation.example.test/v1", apiKey: "secret-key", model: "custom-model",
  contextWindowTokens: 128000, maxOutputTokens: 4096, maxAttempts: 1 };
const source = contextValueSource("canonical:authority", { userInput: "private intent" }, { runId: "run" });
const system = renderPromptBlocks([{ key: "rules", stability: "stable", content: "Fixed rules" }]);
const base: ModelInvocation = { runId: "run", phase: "execution", systemPrompt: system.content,
  systemPromptSections: system.promptSections, messages: [{ role: "user", content: "Use exact values" }], tools: [] };
const runtime = () => ({ id: "run:context:1", phase: "execution" as const, ...renderPromptBlocks([
  { key: "runtime.base", content: JSON.stringify({ userInput: "private intent" }), contextSources: [source] },
]) });

test("source registrations survive typed append, but not serialization, stale sections or legacy downgrade", () => {
  const original = runtime();
  const appended = appendDynamicPromptSection(original.content, original.promptSections, "runtime.time", "Today", [source]);
  assert.equal(contextSourcesForSections(appended.promptSections?.sections).length, 2);
  assert.equal(contextSourcesForSections(structuredClone(appended).promptSections?.sections).length, 0);
  assert.equal(contextSourcesForSections(legacyModelInvocation({ ...base, runtimeContext: original }).runtimeContext?.promptSections?.sections).length, 0);
  const mutable = original.promptSections.sections[0] as { content: string };
  mutable.content = "Different authority";
  assert.equal(contextSourcesForSections(original.promptSections.sections).length, 0);
});

test("assessment lossless identities and paged recovery do not turn previews into exact original bodies", () => {
  const projected = projectAssessmentContext(view);
  assert.equal(projected.sources[0].sourceId, ref.resultId);
  assert.equal(projected.sources[0].selection, "selected_result_text");
  const recovery = new RecoveryContext("run:recover:1", "planning", { ...view,
    events: [{ data: { resultRef: ref, toolCallId: "read-1", result } }] });
  const before = contextSourcesForSections(recovery.snapshot().promptSections?.sections);
  assert.ok(before.some(item => item.sourceId === ref.resultId));
  recovery.repair();
  const after = contextSourcesForSections(recovery.snapshot().promptSections?.sections);
  assert.ok(after.some(item => item.sourceId === "recovery:selected-view"));
  // Original events are paged, while the independently selected evidence is
  // retained exact. Reader availability is not inferred by the matcher.
  assert.equal(after.filter(item => item.sourceId === ref.resultId).length, 1);
});

test("final wire mismatch does not produce presentation proof", () => {
  const invocation = { ...base, runtimeContext: runtime() };
  const encoded = encodeOpenAICompatiblePrompt(invocation, "system", "history-prefix-v1");
  const proof = prepareContextPresentation(invocation, encoded);
  assert.equal(proof.verify({ messages: encoded.messages, tools: [] }, "chat-completions").wireVerified, true);
  for (const messages of [encoded.messages.slice(0, -1), [...encoded.messages].reverse(),
    encoded.messages.map((message, index) => index === encoded.messages.length - 1 ? { ...message, role: "user" } : message)]) {
    const receipt = proof.verify({ messages, tools: [] }, "chat-completions");
    assert.equal(receipt.wireVerified, false);
    assert.equal(receipt.counts.satisfied, 0);
    assert.equal(receipt.releaseAuthorized, false);
  }
});

test("persistent summaries are bounded and do not become complete durable source receipts", () => {
  const context = { id: "run:large", phase: "execution" as const, ...renderPromptBlocks([{ key: "runtime.base",
    content: result, contextSources: Array.from({ length: 80 }, (_, index) =>
      contextValueSource(`private-source-${index}`, result, { runId: "run" })) }]) };
  const invocation = { ...base, runtimeContext: context };
  const encoded = encodeOpenAICompatiblePrompt(invocation, "system");
  const receipt = prepareContextPresentation(invocation, encoded).verify({ messages: encoded.messages }, "chat-completions");
  assert.equal(receipt.declaredSourceCount, 80);
  assert.equal(receipt.samples.length, 32);
  assert.equal(receipt.omittedSourceCount, receipt.sourceCount - 32);
  assert.equal(receipt.durableReleaseReceipt, false);
  assert.doesNotMatch(JSON.stringify(receipt), /private-source|EVIDENCE SECRET/);
});

for (const Model of [OpenAICompatibleModel, ResponsesModel]) for (const layout of ["legacy", "stable-prefix-v1", "history-prefix-v1"] as const) {
  test(`${Model.name} ${layout}: actual SDK proves selected sources, native exchanges and window units`, async t => {
    t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify(Model === ResponsesModel
      ? { status: "completed", output_text: "OK" } : { choices: [{ finish_reason: "stop", message: { content: "OK" } }] }),
    { headers: { "content-type": "application/json" } }));
    const model = new Model({ ...settings, promptLayout: layout });
    const projected = projectAssessmentContext(view);
    const context = { id: "run:assessment:1", phase: "assessment" as const, ...renderPromptBlocks([{ key: "runtime.base",
      content: JSON.stringify(projected.view), contextSources: scopeContextSources(projected.sources, { runId: "run", stepId: "leaf" }) }]) };
    const bound = withBoundResultContext(context, { schema: "agentloop.boundResultPreparation/v1", origin: "assessment_evidence",
      scope: { runId: "run", planId: "plan", planVersion: 1, stepId: "leaf" }, bindingDigest: "binding", budgetCharacters: 4000,
      entries: [{ result: ref, version: "saved-version", integrity: "verified", complete: false, truncated: true,
        windows: [{ offset: 4, end: 9, content: "精确文本值" }] }] });
    for (const tools of [[], [{ name: "inspect", description: "Read", inputSchema: { type: "object" } }]]) {
      const response = await model.complete({ ...base, phase: "assessment", runtimeContext: { ...context, ...bound }, tools, messages: [
        { role: "user", content: "Assess" }, { role: "assistant", content: "", toolCalls: [{ id: "call", name: "inspect", arguments: { key: 0 } }] },
        { role: "tool", toolCallId: "call", name: "inspect", content: result, isError: false },
      ] });
      const attempt = response.promptDiagnostics!.attempts[0] as any;
      assert.equal(attempt.contextPresentation.wireVerified, true, JSON.stringify(attempt.contextPresentation));
      assert.equal(attempt.contextPresentation.declaredSourceCount, 2);
      assert.equal(attempt.contextTransport.responseCompleted, true);
      assert.equal(attempt.contextTransport.decisionCommitted, "unknown");
      assert.doesNotMatch(JSON.stringify(attempt), /EVIDENCE SECRET|精确文本值|secret-key|rr_00000000/);
    }
  });
}

test("failed HTTP attempt retains encoding proof without claiming response or decision commit", async t => {
  t.mock.method(globalThis, "fetch", async () => { throw new Error("network disconnected"); });
  const model = new OpenAICompatibleModel(settings);
  await assert.rejects(model.complete({ ...base, runtimeContext: runtime() }), (error: any) => {
    const attempt = (promptDiagnosticsFromError(error) as any).attempts[0];
    assert.equal(attempt.contextPresentation.wireVerified, true);
    assert.deepEqual(attempt.contextTransport, { httpAttempted: true, responseReceived: false, responseCompleted: false, decisionCommitted: "unknown" });
    return true;
  });
});
