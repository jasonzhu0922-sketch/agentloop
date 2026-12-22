import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { catalogContext, captureCatalogRequest } from "./fixtures/resolver-catalog.ts";
import { contextNeedsForSections, contextSourcesForSections } from "../src/runtime/context-presentation.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";
import type { RuntimePromptSections } from "../src/runtime/contracts.ts";

const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const parse = (content: string) => JSON.parse(content.slice(content.indexOf("\n") + 1, content.lastIndexOf("\n")));
function decode(root: any) {
  const visit = (value: any, ancestors: string[] = []): any => {
    if (value?.schema === "agentloop.assessmentEvidenceReference/v1") {
      assert.match(value.ref, /^#\//); assert.ok(!ancestors.includes(value.ref));
      const selected = value.ref.slice(2).split("/").reduce((current: any, part: string) => {
        const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
        assert.ok(current && Object.hasOwn(current, key), "references must resolve in this encoding root");
        return current[key];
      }, root);
      return visit(selected, [...ancestors, value.ref]);
    }
    if (Array.isArray(value)) return value.map(item => visit(item, ancestors));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value)
      .filter(([key]) => key !== "contextEncoding").map(([key, item]) => [key, visit(item, ancestors)]));
    return value;
  };
  return visit(root);
}
const section = (sections: RuntimePromptSections, key: string) => {
  const selected = sections.sections.find(item => item.key === key); assert.ok(selected); return selected;
};
const settings = { baseUrl: "https://catalog.example.test/v1", apiKey: "fixture", model: "fixture", maxAttempts: 1,
  contextWindowTokens: 128000, maxOutputTokens: 128 };

test("actual Resolver sections preserve its selected facts, exact local references and formal input witnesses", async () => {
  const context = catalogContext();
  const { request, facts } = await captureCatalogRequest(context, "一周有几天？", [], { source: "fixture", content: context.availableSkills![0].description });
  const runtime = request.runtimeContext!, sections = runtime.promptSections!;
  const catalog = section(sections, "resolver.capability-catalog"), state = section(sections, "runtime.base");
  assert.equal(catalog.stability, "stable"); assert.equal(state.stability, "dynamic");
  assert.deepEqual({ ...decode(parse(state.content)), ...decode(parse(catalog.content)) }, JSON.parse(JSON.stringify(facts)));
  assert.deepEqual(decode(parse(runtime.content)), JSON.parse(JSON.stringify(facts)), "complete legacy and modern representations share the same selected facts");
  assert.match(runtime.content, /assessmentEvidenceReference/);
  assert.doesNotMatch(state.content, /#\/availableSkills|#\/availableTools|#\/availableSkillOperations/);
  assert.doesNotMatch(catalog.content, /runtimeClock|capturedAt|contextOrganization|currentUserClauses|PRIVATE_SKILL_BODY/);
  assert.doesNotMatch(state.content, /"availableTools":|"availableSkills":|"availableSkillOperations":/);
  const needs = contextNeedsForSections(sections.sections), sources = contextSourcesForSections(sections.sections);
  assert.equal(sources.some(source => source.sourceId === "resolver:selected-context"), false);
  assert.deepEqual(sources.map(source => source.sourceId).sort(), needs.filter(need => need.sourceId !== "resolver:current-user-input").map(need => need.sourceId).sort());
  for (const [key, sourceId] of [["availableSkills", "resolver:availableSkills"], ["availableTools", "resolver:availableTools"], ["availableSkillOperations", "resolver:skillOperations"]]) {
    const source = sources.find(item => item.sourceId === sourceId); assert.ok(source);
    assert.equal(source.version, sha(facts[key]));
    assert.ok(contextSourcesForSections([catalog]).includes(source));
  }
});

for (const Model of [OpenAICompatibleModel, ResponsesModel]) for (const layout of ["legacy", "stable-prefix-v1", "history-prefix-v1", "history-prefix-v2"] as const)
test(`real Resolver → ${Model.name}/${layout}: stable descriptions, current tail and complete HTTP provision`, async t => {
  const bodies: any[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => { bodies.push(JSON.parse(String(init?.body)));
    return Response.json(Model === ResponsesModel ? { status: "completed", output_text: "OK" }
      : { choices: [{ finish_reason: "stop", message: { content: "OK" } }] }); });
  const second = catalogContext(); second.runId = "other-run";
  second.runtimeClock = { ...second.runtimeClock!, anchorDateTimeIso: "2026-12-23T02:00:00.000Z", localDate: "2026-12-23" };
  second.runtimeCapabilitySnapshots = [{ ...second.runtimeCapabilitySnapshots![0], capturedAt: 2 }];
  for (const { request } of [await captureCatalogRequest(), await captureCatalogRequest(second, "一年有几个月？")]) {
    const response = await new Model({ ...settings, promptLayout: layout }).complete(request);
    const diagnostic = response.promptDiagnostics!.attempts.at(-1)!.contextPresentation as any;
    assert.equal(diagnostic.wireVerified, true);
    assert.equal(diagnostic.stageRequirements.counts.unsatisfied, 0);
    assert.equal(diagnostic.stageRequirements.counts.read_required, 0);
    assert.equal(diagnostic.inputMeasurements.coverage, "local_phase_assemblies_only");
    const fields = diagnostic.inputMeasurements.sections.flatMap((item: any) => item.fields);
    assert.ok(fields.some((field: any) => field.fieldKey === createHash("sha256").update("availableTools").digest("hex")));
    assert.doesNotMatch(JSON.stringify(bodies.at(-1)), /PRIVATE_SKILL_BODY|contextSources|contextNeeds|promptLayout|sourceKey|inputMeasurements/);
  }
  const heads = bodies.map(body => Model === ResponsesModel ? body.instructions : body.messages[0].content);
  if (layout === "legacy") assert.match(heads[0], /availableTools/);
  else {
    const prefix = (head: string) => head.slice(0, head.indexOf("</resolver_capability_catalog>") + "</resolver_capability_catalog>".length);
    assert.equal(prefix(heads[0]), prefix(heads[1]), "identity, current user and clock cannot alter the description prefix");
    assert.match(heads[0], /resolver_capability_catalog/);
    assert.doesNotMatch(prefix(heads[0]), /capturedAt|anchorDateTimeIso/);
    if (layout.startsWith("history-prefix")) {
      for (const body of bodies) {
        const items = Model === ResponsesModel ? body.input : body.messages;
        assert.ok(["system", "developer"].includes(items.at(-1).role));
        assert.doesNotMatch(JSON.stringify(items.at(-1)), /Read the synthetic archive/);
      }
    }
  }
  assert.match(JSON.stringify(bodies[1]), /2026-12-23|一年有几个月/);
});

test("current descriptions, revoked choices and explicit internal names rebuild the next real Resolver prefix", async () => {
  const first = await captureCatalogRequest();
  const edited = catalogContext(); edited.availableTools = [{ ...edited.availableTools![0], description: "Read the updated archive." }];
  const revoked = catalogContext(); revoked.availableTools = []; revoked.availableSkills = [];
  revoked.runtimeCapabilitySnapshots = [{ ...revoked.runtimeCapabilitySnapshots![0], capturedAt: 3,
    sources: [{ label: "Synthetic archive", transport: "mcp", state: "load_failed", unavailableReason: "revoked", capabilities: [], operations: [] }] }];
  const get = (value: typeof first) => section(value.request.runtimeContext!.promptSections!, "resolver.capability-catalog").content;
  const changed = await captureCatalogRequest(edited), removed = await captureCatalogRequest(revoked);
  const named = await captureCatalogRequest(catalogContext(), "使用 internal_archive_lookup 查看归档。");
  assert.notEqual(get(first), get(changed)); assert.match(get(changed), /updated archive/);
  assert.notEqual(get(first), get(removed));
  assert.doesNotMatch(get(removed) + JSON.stringify(removed.request.tools), /archive.lookup|fixture:skill-0/);
  assert.match(removed.request.runtimeContext!.content, /revoked/);
  assert.equal(decode(parse(get(first))).availableTools[0].name, undefined);
  assert.equal(decode(parse(get(named))).availableTools[0].name, "internal_archive_lookup");
  assert.notEqual(get(first), get(named));
});

test("history, HIL and preferences stay current while hidden Skill body updates do not contaminate metadata", async () => {
  const context = catalogContext();
  context.priorPreferences = [];
  context.humanLoopAnswers = [{ responseId: "current-response", requestId: "current-choice", requestRevision: 1, createdAt: 2, eventSeq: 1,
    question: { kind: "clarification", title: "Company", prompt: "Select company", responseType: "text" }, value: "CURRENT_COMPANY" }];
  const { request, facts } = await captureCatalogRequest(context, "保留已确认选择。", [{ role: "user", content: "HISTORICAL_USER_TEXT" }]);
  const head = section(request.runtimeContext!.promptSections!, "resolver.capability-catalog").content;
  const tail = section(request.runtimeContext!.promptSections!, "runtime.base").content;
  assert.doesNotMatch(head, /CURRENT_COMPANY|current-choice|priorPreferences|HISTORICAL_USER_TEXT/);
  assert.match(tail, /CURRENT_COMPANY|current-choice|priorPreferences/);
  assert.equal(request.messages[0].content, "HISTORICAL_USER_TEXT");
  assert.deepEqual({ ...decode(parse(tail)), ...decode(parse(head)) }, JSON.parse(JSON.stringify(facts)));
  const changed = catalogContext(); changed.availableSkills = changed.availableSkills!.map(skill => ({ ...skill, instructions: "UPDATED_PRIVATE_SKILL_BODY", contentHash: "package-v2" }));
  const before = await captureCatalogRequest(), after = await captureCatalogRequest(changed);
  assert.equal(section(before.request.runtimeContext!.promptSections!, "resolver.capability-catalog").content,
    section(after.request.runtimeContext!.promptSections!, "resolver.capability-catalog").content);
});

test("RunService inherits a first answer and publishes it without a second semantic decision", async t => {
  const database = new AppDatabase(":memory:"); t.after(() => database.close());
  let requests = 0;
  const runs = new RunService({ decisions: testDecisions, database, skills: new SkillService(database), assessmentMode: "auto_approve",
    promptLayout: "history-prefix-v2", modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      requests++; assert.equal(request.tools[0].name, "submit_first_decision");
      assert.ok(section(request.runtimeContext!.promptSections!, "resolver.capability-catalog"));
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "answer", name: "submit_first_decision", arguments: { output: "42" } }] };
    } }) });
  t.after(() => runs.closeRunEvents());
  const run = await runs.executeConversation("owner", "17加25等于多少？");
  assert.equal(run.status, "completed"); assert.equal(run.output, "42"); assert.equal(requests, 1);
  const events = await runs.events("owner", run.id);
  assert.equal(events.filter(event => event.type === "assistant.committed").length, 1);
});
