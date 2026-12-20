import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { assembleStageContext } from "../src/runtime/stage-context-assembly.ts";
import { renderPromptBlocks } from "../src/runtime/prompt-sections.ts";
import { bindContextNeeds, bindNativeContextSources, contextSourceKey, prepareContextPresentation } from "../src/runtime/context-presentation.ts";
import { encodeOpenAICompatiblePrompt } from "../src/runtime/prompt-protocol.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import { summarizeContextComposition } from "../scripts/context-composition-summary.mjs";

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const scope = { runId: "private-run", phase: "planning", revision: 4 };
const settings = { baseUrl: "https://metrics.example.test/v1", apiKey: "private-credential", model: "fixture",
  contextWindowTokens: 128000, maxOutputTokens: 1024, maxAttempts: 1 };
function fixture() {
  const current = { zero: 0, flag: false, nullable: null, text: "精确内容 PRIVATE_BODY" };
  const user = { role: "user" as const, content: "PRIVATE_USER_TEXT" };
  const stage = assembleStageContext({ scope, required: [
    { key: "current", sourceId: "private-source", role: "facts", value: current },
    { key: "sameBytesOtherOwner", sourceId: "different-source", role: "evidence", value: current },
    { key: "missing", sourceId: "missing-source", role: "evidence", value: undefined },
    { key: "stale", sourceId: "stale-source", role: "evidence", value: "current-version", provided: { value: "old-version" } },
    { key: "user", sourceId: "native-user", role: "input", carrier: "native", value: user.content },
    { key: "optional", sourceId: "optional-source", role: "input", optional: true, value: undefined },
  ], supporting: { previousPlan: { attempt: "PRIVATE_OLD_PLAN" } } });
  bindNativeContextSources(user, stage.nativeSources);
  const runtime = { id: "private-context", phase: "planning" as const, ...renderPromptBlocks([{ key: "runtime.base",
    content: JSON.stringify(stage.view), contextNeeds: stage.needs, contextSources: stage.sources }]) };
  return { current, runtime, invocation: { runId: "private-run", phase: "planning" as const, systemPrompt: "Fixed rules",
    runtimeContext: runtime, messages: [user], tools: [{ name: "control", description: "Current control",
      inputSchema: { type: "object", properties: {} } }] } };
}

for (const Model of [OpenAICompatibleModel, ResponsesModel]) for (const layout of ["legacy", "stable-prefix-v1", "history-prefix-v1"] as const)
test(`phase measurements reach final ${Model.name}/${layout} diagnostics without changing provider input`, async t => {
  let wire: any;
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    wire = JSON.parse(String(init.body));
    return Response.json(Model === ResponsesModel ? { status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }] }
      : { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "done" } }] });
  });
  const { current, invocation } = fixture();
  const response = await new Model({ ...settings, promptLayout: layout }).complete(invocation);
  const presentation = response.promptDiagnostics!.attempts[0]!.contextPresentation as any;
  assert.equal(presentation.wireVerified, true);
  assert.equal(presentation.stageRequirements.counts.unsatisfied, 2);
  const metrics = presentation.inputMeasurements;
  assert.equal(metrics.coverage, "local_phase_assemblies_only");
  assert.equal(metrics.wireRangeCoverage, "unknown");
  const fields = new Map<string, any>(metrics.sections[0].fields.map((field: any) => [field.fieldKey, field]));
  const actual = fields.get(sha("current"));
  assert.equal(actual.selectedValue.characters, JSON.stringify(current).length);
  assert.equal(actual.selectedValue.bytes, Buffer.byteLength(JSON.stringify(current)));
  assert.equal(actual.provision, "matching");
  assert.equal(actual.selectedValue.valueSha256, fields.get(sha("sameBytesOtherOwner")).selectedValue.valueSha256);
  assert.notEqual(actual.sourceKey, fields.get(sha("sameBytesOtherOwner")).sourceKey);
  assert.equal(fields.get(sha("missing")).selectedValue, undefined);
  assert.equal(fields.get(sha("stale")).provision, "unmatched");
  assert.equal(fields.get(sha("optional")).provision, "inapplicable");
  assert.equal(fields.get(sha("user")).carrier, "native");
  assert.equal(fields.get(sha("previousPlan")).provision, "unknown");
  assert.equal(presentation.wireComposition.tools.bytes, Buffer.byteLength(JSON.stringify(wire.tools)));
  const messageKey = Model === ResponsesModel ? "input" : "messages";
  assert.equal(presentation.wireComposition[messageKey].characters, JSON.stringify(wire[messageKey]).length);
  assert.doesNotMatch(JSON.stringify(presentation), /PRIVATE_|private-source|private-run|private-credential|previousPlan/);
  assert.doesNotMatch(JSON.stringify(wire), /inputMeasurements|wireComposition|fieldKey|selectedValue/);
  assert.equal(presentation.releaseAuthorized, false);
});

test("serialization and changed sections cannot retain local measurements; samples stay bounded", () => {
  const { invocation, runtime } = fixture();
  const inspect = (value: typeof invocation) => {
    const encoded = encodeOpenAICompatiblePrompt(value, "system", "history-prefix-v1");
    return prepareContextPresentation(value, encoded).verify({ messages: encoded.messages,
      tools: value.tools.map(tool => ({ type: "function", function: { name: tool.name, description: tool.description, parameters: tool.inputSchema } })) }, "chat-completions");
  };
  assert.equal(inspect(structuredClone(invocation)).inputMeasurements.coverage, "unknown");
  bindContextNeeds(runtime.promptSections.sections[0]!, []);
  assert.equal(inspect(invocation).inputMeasurements.coverage, "unknown", "rebinding an opaque requirement list cannot retain old measurements");
  (runtime.promptSections.sections[0] as { content: string }).content += " altered";
  assert.equal(inspect(invocation).inputMeasurements.coverage, "unknown");
  const stage = assembleStageContext({ scope, required: Array.from({ length: 100 }, (_, index) => ({
    key: `field${index}`, sourceId: `source${index}`, role: "input" as const, value: index,
  })) });
  const bounded = { ...invocation, runtimeContext: { id: "bounded", phase: "planning" as const,
    ...renderPromptBlocks([{ key: "runtime.base", content: JSON.stringify(stage.view), contextNeeds: stage.needs, contextSources: stage.sources }]) } };
  const section = inspect(bounded).inputMeasurements.sections[0]!;
  assert.equal(section.fieldCount, 100);
  assert.equal(section.fields.length, 64);
  assert.equal(section.omittedFields, 36);
});

test("two selected versions of one source retain their own measurement identity after an absent optional input", () => {
  const { invocation } = fixture();
  const stage = assembleStageContext({ scope, required: [
    { key: "optional", sourceId: "skip", role: "input", value: undefined, optional: true },
    { key: "old", sourceId: "same-source", role: "evidence", value: { version: 1 } },
    { key: "current", sourceId: "same-source", role: "evidence", value: { version: 2 } },
  ] });
  const selected = { ...invocation, tools: [], runtimeContext: { id: "versions", phase: "planning" as const,
    ...renderPromptBlocks([{ key: "runtime.base", content: JSON.stringify(stage.view), contextNeeds: stage.needs, contextSources: stage.sources }]) } };
  const encoded = encodeOpenAICompatiblePrompt(selected, "system", "history-prefix-v1");
  const diagnostic = prepareContextPresentation(selected, encoded).verify({ messages: encoded.messages, tools: [] }, "chat-completions");
  const fields = diagnostic.inputMeasurements.sections[0]!.fields;
  assert.equal(fields[1]!.sourceKey, contextSourceKey(stage.needs[0]!));
  assert.equal(fields[2]!.sourceKey, contextSourceKey(stage.needs[1]!));
  assert.notEqual(fields[1]!.versionKey, fields[2]!.versionKey);
  assert.equal(diagnostic.accounting.multipleVersionSelections, 1);
});

test("composition report keeps final attempts, missing historical measurements and invocation totals separate", () => {
  const { invocation } = fixture();
  const encoded = encodeOpenAICompatiblePrompt(invocation, "system", "history-prefix-v1");
  const presentation = prepareContextPresentation(invocation, encoded).verify({ messages: encoded.messages, tools: [] }, "chat-completions");
  const events = ['model.request.started', 'model.request.failed'].map(type => ({ type, runId: 'run', data: {
    requestId: 'existing-request', request: { phase: 'planning' }, ...(type.endsWith('failed') ? { promptDiagnostics: {
      attempts: [{ contextPresentation: presentation }, { contextPresentation: presentation }], privateBody: 'PRIVATE_BODY',
    } } : {}),
  } }));
  const group = summarizeContextComposition(events).groups[0];
  assert.equal(group.matchedFailedRequests, 1);
  assert.equal(group.presentationAttempts, 2);
  assert.equal(group.wireVerifiedAttempts, 0);
  assert.equal(group.inputFields[0].observations, 2);
  assert.deepEqual(group.components.runtimeContext, { observations: 0 });
  const old = summarizeContextComposition([{ type: 'model.request.completed', data: {} }]).groups[0];
  assert.equal(old.inputMeasurementAttempts, 0);
  assert.deepEqual(old.wireToolCount, { observations: 0 });
  assert.doesNotMatch(JSON.stringify(group), /PRIVATE_|private-source/);
});
