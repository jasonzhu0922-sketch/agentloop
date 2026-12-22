import assert from "node:assert/strict";
import test from "node:test";
import { HttpRuntimeControl } from "../src/router/runtime-control/http-runtime-control.ts";
import { invocationFrom } from "../src/shared/model-proxy.ts";
import { RunService, AppDatabase, SkillService, LlmProviderRegistry, OPEN_WORK_POLICY, type ModelInvocation } from "@zhujun/agentloop";
import { createDefaultResolver } from "@zhujun/agentloop-resolver-default";
import { createDefaultPlanner } from "@zhujun/agentloop-planner-default";

async function captureCatalogRequest() {
  const database = new AppDatabase(":memory:");
  let request: ModelInvocation | undefined;
  const runs = new RunService({ database, skills: new SkillService(database), assessmentMode: "auto_approve", promptLayout: "history-prefix-v2",
    decisions: { resolver: createDefaultResolver(), planner: createDefaultPlanner(), workPolicy: OPEN_WORK_POLICY },
    tools: [{ name: "archive_lookup", description: "Read the synthetic archive.", effect: "read", executionMode: "parallel", replaySafe: true,
      source: { id: "archive", transport: "mcp", displayName: "Synthetic archive" },
      capabilities: [{ id: "archive.lookup", category: "read", description: "Read the synthetic archive." }],
      inputSchema: { type: "object", properties: {} }, parse: value => value, execute: async () => { throw Error("Unexpected business invocation"); } }],
    modelFactory: () => ({ limits: { contextWindowTokens: 128000, maxOutputTokens: 1024 }, complete: async value => {
      request = value;
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "answer", name: "submit_first_decision", arguments: { output: "7" } }] };
    } }) });
  try {
    const run = await runs.executeConversation("owner", "一周有几天？");
    assert.equal(run.status, "completed"); assert.equal(run.output, "7"); assert.ok(request);
    return { request };
  } finally { await runs.closeRunEvents(); database.close(); }
}

for (const protocol of ["chat-completions", "responses"] as const) for (const modern of [true, false])
test(`real Resolver → ${modern ? 'modern' : 'legacy-only'} proxy → ${protocol} preserves current catalogs and authority`, async t => {
  const { request } = await captureCatalogRequest();
  const original = { ...request, promptLayout: "history-prefix-v2" as const };
  let sent: any, wire: any;
  t.mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) => {
    if (String(url).endsWith("/v1/models")) return Response.json({ models: [{ key: "fixture", displayName: "Fixture",
      ...(modern ? { supportsRuntimePromptLayout: true, supportedPromptLayouts: ["legacy", "history-prefix-v2"] } : {}) }] });
    if (String(url).endsWith("/v1/model-completions")) {
      sent = JSON.parse(String(init?.body));
      const received = invocationFrom(sent.invocation);
      const registry = LlmProviderRegistry.fromConfigObject({ defaultProvider: "test", providers: { test: {
        kind: "openai-compatible", baseUrl: "https://catalog-provider.example.test/v1", apiKey: "fixture", defaultModel: "fixture",
        protocol, maxAttempts: 1, contextWindowTokens: 128000, maxOutputTokens: 128,
      } }, models: { fixture: { providerKey: "test", providerModel: "fixture" } } });
      const model = registry.create("fixture");
      const response = await model.complete(received);
      return new Response(JSON.stringify({ type: "result", response }) + "\n", { headers: { "content-type": "application/x-ndjson" } });
    }
    assert.match(String(url), /^https:\/\/catalog-provider.example.test\//);
    wire = JSON.parse(String(init?.body));
    return Response.json(protocol === "responses" ? { status: "completed", output_text: "OK" }
      : { choices: [{ finish_reason: "stop", message: { content: "OK" } }] });
  });
  const result = await new HttpRuntimeControl("https://catalog-host.example.test").completeModel("fixture", original);
  assert.equal(sent.invocation.runtimeContext.content, original.runtimeContext!.content);
  assert.deepEqual(sent.invocation.tools, JSON.parse(JSON.stringify(original.tools)));
  assert.equal(wire.promptLayout, undefined);
  assert.doesNotMatch(JSON.stringify(wire), /PRIVATE_SKILL_BODY|contextSources|contextNeeds|sourceKey/);
  const items = protocol === "responses" ? wire.input : wire.messages;
  const head = protocol === "responses" ? wire.instructions : wire.messages[0].content;
  assert.match(JSON.stringify(wire), /Read the synthetic archive/);
  assert.match(JSON.stringify(wire), /一周有几天/);
  // JSON transport cannot preserve process-local source witnesses.
  assert.equal((result.promptDiagnostics!.attempts.at(-1)!.contextPresentation as any).stageRequirements.coverage, "unknown");
  if (modern) {
    assert.deepEqual(sent.invocation.runtimeContext.promptSections, JSON.parse(JSON.stringify(original.runtimeContext!.promptSections)));
    assert.match(head, /resolver_capability_catalog/);
    assert.ok(["system", "developer"].includes(items.at(-1).role));
    assert.doesNotMatch(JSON.stringify(items.at(-1)), /Read the synthetic archive/);
  } else {
    assert.equal(sent.invocation.runtimeContext.promptSections, undefined);
    assert.equal(sent.invocation.systemPromptSections, undefined);
    assert.match(head, /conversation_turn_context/);
    assert.equal(result.promptDiagnostics!.fallbackReason, "peer_legacy_only");
  }
});
