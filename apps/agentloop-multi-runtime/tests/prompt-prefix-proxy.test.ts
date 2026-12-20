import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { HttpRuntimeControl } from "../src/router/runtime-control/http-runtime-control.ts";
import { invocationFrom } from "../src/shared/model-proxy.ts";
import type { ModelInvocation } from "@zhujun/agentloop";
const content = "exact current authority";
const invocation: ModelInvocation = { runId: "run", phase: "execution", systemPrompt: "rules", runtimeContext: {
  id: "snapshot", phase: "execution", content,
  promptSections: { schema: "agentloop.runtimePromptSections/v1", legacyContentSha256: createHash("sha256").update(content).digest("hex"), sections: [{ key: "runtime.base", stability: "dynamic", content }] },
}, messages: [{ role: "user", content: "Question" }], tools: [] };
for (const supportsSections of [false, true]) test(`proxy negotiates ${supportsSections ? "new" : "old"} Host and preserves NDJSON cache zero and unknown`, async t => {
  let sent: any;
  t.mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) => {
    if (String(url).endsWith("/v1/models")) return Response.json({ models: [{ key: "model", displayName: "Model", ...(supportsSections ? { supportedPromptLayouts: ["legacy", "stable-prefix-v1"] } : {}) }] });
    sent = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({ type: "result", response: { content: "OK", toolCalls: [], finishReason: "stop", usage: { inputTokens: 10, cacheReadInputTokens: 0 }, cacheUsageReporting: "reported", promptDiagnostics: { promptLayout: supportsSections ? "stable-prefix-v1" : "legacy", attempts: [] } } }) + "\n", { headers: { "content-type": "application/x-ndjson" } });
  });
  const result = await new HttpRuntimeControl("https://private-host.example.test").completeModel("model", invocation);
  assert.equal(sent.invocation.runtimeContext.content, content);
  assert.equal(sent.invocation.runtimeContext.promptSections !== undefined, supportsSections);
  assert.equal(sent.invocation.promptLayoutFallbackReason, undefined);
  assert.equal(result.promptDiagnostics?.fallbackReason, supportsSections ? undefined : "peer_legacy_only");
  assert.equal(result.usage?.cacheReadInputTokens, 0);
  assert.equal(result.cacheUsageReporting, "reported");
  assert.equal(result.promptDiagnostics?.promptLayout, supportsSections ? "stable-prefix-v1" : "legacy");
});
test("proxy ingress rejects stale sections before model execution and never rewrites the complete content", () => {
  assert.equal(invocationFrom(invocation).runtimeContext?.content, content);
  assert.throws(() => invocationFrom({ ...invocation, runtimeContext: { ...invocation.runtimeContext, content: "changed without sections" } }));
  const { promptSections: _sections, ...context } = invocation.runtimeContext!;
  assert.equal(invocationFrom({ ...invocation, runtimeContext: context }).runtimeContext?.content, content);
});
test("a valid request enlarged past 16 MiB only by sections uses the complete legacy representation", async t => {
  const huge = "full-data".repeat(1048576);
  const sections = { schema: "agentloop.runtimePromptSections/v1" as const, legacyContentSha256: createHash("sha256").update(huge).digest("hex"), sections: [{ key: "runtime.base", stability: "dynamic" as const, content: huge }] };
  let sent: any;
  t.mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) => {
    if (String(url).endsWith("/v1/models")) return Response.json({ models: [{ key: "model", displayName: "Model", supportedPromptLayouts: ["stable-prefix-v1"] }] });
    sent = JSON.parse(String(init?.body));
    return new Response('{"type":"result","response":{"content":"OK","toolCalls":[],"finishReason":"stop"}}\n');
  });
  await new HttpRuntimeControl("https://private-host.example.test").completeModel("model", { ...invocation, runtimeContext: { ...invocation.runtimeContext!, content: huge, promptSections: sections } });
  assert.equal(sent.invocation.runtimeContext.content, huge);
  assert.equal(sent.invocation.runtimeContext.promptSections, undefined);
});

for (const layout of ["stable-prefix-v1", "history-prefix-v1", "history-prefix-v2"] as const) test(`${layout}: authenticated HTTP Host validates sections before provider execution and returns actual adopted layout and cache usage`, async t => {
  const { once } = await import("node:events");
  const { createRuntimeHostHttpServer } = await import("../src/runtime-host/api/runtime-host-api.ts");
  const { LlmProviderRegistry } = await import("@zhujun/agentloop");
  const originalFetch = globalThis.fetch;
  let providerCalls = 0;
  t.mock.method(globalThis, "fetch", async (url: any, init?: RequestInit) => {
    if (!String(url).startsWith("https://synthetic-provider.example.test/")) return originalFetch(url, init);
    providerCalls++;
    const body = JSON.parse(String(init?.body));
    assert.equal(body.promptLayout, undefined);
    assert.match(body.messages.map((message: any) => message.content).join("\n"), /exact current authority/);
    if (layout.startsWith("history-prefix-")) assert.equal(body.messages.at(-1).role, "system");
    return new Response('data: {"choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":1,"prompt_tokens_details":{"cached_tokens":0}}}\n\ndata: [DONE]\n\n', { headers: { "content-type": "text/event-stream" } });
  });
  const registry = LlmProviderRegistry.fromConfigObject({ defaultProvider: "test", defaultModelKey: "model", providers: { test: { kind: "openai-compatible", baseUrl: "https://synthetic-provider.example.test/v1", apiKey: "fixture-key", defaultModel: "fixture" } }, models: { model: { providerKey: "test", providerModel: "fixture", promptLayout: "legacy" } } });
  const server = createRuntimeHostHttpServer({} as never, { dispatchToken: "test-private-transport", providers: registry, models: [{ key: "model", displayName: "Model", supportsRuntimePromptLayout: true, supportedPromptLayouts: ["legacy", "stable-prefix-v1", "history-prefix-v1", "history-prefix-v2"] }] });
  t.after(() => new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); }));
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const endpoint = `http://127.0.0.1:${(server.address() as any).port}`;
  const denied = await originalFetch(`${endpoint}/v1/model-completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ modelKey: "model", invocation }) });
  assert.equal(denied.status, 401);
  const malformed = await originalFetch(`${endpoint}/v1/model-completions`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer test-private-transport" }, body: JSON.stringify({ modelKey: "model", invocation: { ...invocation, runtimeContext: { ...invocation.runtimeContext, content: "stale" } } }) });
  assert.equal(malformed.status, 400);
  assert.equal(providerCalls, 0);
  const result = await new HttpRuntimeControl(endpoint, "Bearer test-private-transport").completeModel("model", { ...invocation, promptLayout: layout });
  assert.equal(providerCalls, 1);
  assert.equal(result.promptDiagnostics?.promptLayout, layout);
  assert.equal(result.cacheUsageReporting, "reported");
  assert.equal(result.usage?.cacheReadInputTokens, 0);
});

for (const runtimeAware of [false, true]) test(`Runtime policy negotiation preserves the requested layout only on a capable peer (${runtimeAware})`, async t => {
  let sent: any;
  t.mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) => {
    if (String(url).endsWith("/v1/models")) return Response.json({ models: [{ key: "model", displayName: "Model", supportsRuntimePromptLayout: runtimeAware, supportedPromptLayouts: ["legacy", "stable-prefix-v1", "history-prefix-v1"] }] });
    sent = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({ type: "result", response: { content: "OK", toolCalls: [], finishReason: "stop", promptDiagnostics: { promptLayout: runtimeAware ? "history-prefix-v1" : "legacy", attempts: [] } } }) + "\n");
  });
  const result = await new HttpRuntimeControl("https://private-host.example.test").completeModel("model", { ...invocation, promptLayout: "history-prefix-v1" });
  assert.equal(sent.invocation.promptLayout, runtimeAware ? "history-prefix-v1" : undefined);
  assert.equal(sent.invocation.runtimeContext.promptSections !== undefined, runtimeAware);
  assert.equal(sent.invocation.runtimeContext.content, content);
  assert.equal(result.promptDiagnostics?.fallbackReason, runtimeAware ? undefined : "peer_legacy_only");
});

test("a v1 Host receives complete legacy content for an explicit v2 request", async t => {
  let sent: any;
  t.mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) => {
    if (String(url).endsWith("/v1/models")) return Response.json({ models: [{ key: "model", displayName: "Model",
      supportsRuntimePromptLayout: true, supportedPromptLayouts: ["legacy", "stable-prefix-v1", "history-prefix-v1"] }] });
    sent = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({ type: "result", response: { content: "OK", toolCalls: [], finishReason: "stop",
      promptDiagnostics: { promptLayout: "legacy", attempts: [] } } }) + "\n");
  });
  const result = await new HttpRuntimeControl("https://private-host.example.test").completeModel("model", { ...invocation, promptLayout: "history-prefix-v2" });
  assert.equal(sent.invocation.promptLayout, undefined);
  assert.equal(sent.invocation.runtimeContext.promptSections, undefined);
  assert.equal(sent.invocation.runtimeContext.content, content);
  assert.equal(result.promptDiagnostics?.fallbackReason, "peer_legacy_only");
});
