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

for (const protocol of ["chat-completions", "responses"] as const) for (const modern of [true, false])
test(`typed execution guidance → ${modern ? "v2" : "legacy-only"} proxy → ${protocol} retains complete current work`, async t => {
  // Production producer fixture; the proxy/model consumption uses the built public package.
  const { buildStepRuntimeContextSnapshot } = await import("../../../packages/agentloop/dist/runtime/execution-context-policy.js");
  const { buildTaskProfile } = await import("../../../packages/agentloop/dist/runtime/dynamic-prompt.js");
  const { createStepExecutionBinding } = await import("../../../packages/agentloop/dist/planning/step-execution-binding.js");
  const { LlmProviderRegistry } = await import("@zhujun/agentloop");
  const work = { id: "work", kind: "leaf" as const, refinementState: "not_refinable" as const, position: 0, objective: "Deliver the exact current file", dependencies: [],
    skillIds: [], requiredCapabilities: [], successCriteria: [], status: "running" as const };
  const step = { ...work, executionBinding: createStepExecutionBinding({ step: work, availableToolNames: new Set(), availableTools: [], availableCapabilities: [] }) };
  const runtime = buildStepRuntimeContextSnapshot({ step, plan: { id: "plan", runId: "run", canonicalStateRef: { stateId: "state", runId: "run", intentId: "intent", revision: 1 }, version: 1, goal: work.objective,
    selectedSkillIds: [], status: "running", steps: [step], createdAt: 1, updatedAt: 1 }, skills: [], workspaceRoot: "/LIVE_WORKSPACE",
    taskProfile: buildTaskProfile({ phase: "execution", intent: "execute" }), operationProfile: { id: "general" }, requiresFileOutput: true });
  const original: ModelInvocation = { ...invocation, promptLayout: "history-prefix-v2", runtimeContext: { ...runtime, id: "live-snapshot" } };
  let sent: any, wire: any;
  t.mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) => {
    if (String(url).endsWith("/v1/models")) return Response.json({ models: [{ key: "fixture", displayName: "Fixture",
      ...(modern ? { supportsRuntimePromptLayout: true, supportedPromptLayouts: ["legacy", "history-prefix-v2"] } : {}) }] });
    if (String(url).endsWith("/v1/model-completions")) {
      sent = JSON.parse(String(init?.body));
      const received = invocationFrom(sent.invocation);
      const registry = LlmProviderRegistry.fromConfigObject({ defaultProvider: "test", providers: { test: {
        kind: "openai-compatible", baseUrl: "https://execution-layout.example.test/v1", apiKey: "fixture", defaultModel: "fixture",
        protocol, maxAttempts: 1, contextWindowTokens: 128000, maxOutputTokens: 128,
      } }, models: { fixture: { providerKey: "test", providerModel: "fixture" } } });
      const response = await registry.create("fixture").complete(received);
      return new Response(JSON.stringify({ type: "result", response }) + "\n");
    }
    assert.match(String(url), /^https:\/\/execution-layout.example.test\//);
    wire = JSON.parse(String(init?.body));
    return Response.json(protocol === "responses" ? { status: "completed", output_text: "OK" }
      : { choices: [{ finish_reason: "stop", message: { content: "OK" } }] });
  });
  const result = await new HttpRuntimeControl("https://execution-host.example.test").completeModel("fixture", original);
  assert.equal(sent.invocation.runtimeContext.content, runtime.content);
  assert.doesNotMatch(JSON.stringify(wire), /promptLayout|legacyContentSha256|historyPrefixV2/);
  const head = protocol === "responses" ? wire.instructions : wire.messages[0].content;
  const items = protocol === "responses" ? wire.input : wire.messages;
  for (const marker of ["LIVE_WORKSPACE", "Deliver the exact current file", "artifactProductionGuidance"]) assert.ok(JSON.stringify(wire).includes(marker));
  if (modern) {
    assert.deepEqual(sent.invocation.runtimeContext.promptSections, JSON.parse(JSON.stringify(runtime.promptSections)));
    assert.match(head, /execution_guidance|artifactProductionGuidance/);
    assert.doesNotMatch(head, /LIVE_WORKSPACE/);
    assert.doesNotMatch(JSON.stringify(items.at(-1)), /artifactProductionGuidance/);
    assert.match(JSON.stringify(items.at(-1)), /LIVE_WORKSPACE/);
    assert.ok(["system", "developer"].includes(items.at(-1).role));
  } else {
    assert.equal(sent.invocation.runtimeContext.promptSections, undefined);
    assert.equal(result.promptDiagnostics?.fallbackReason, "peer_legacy_only");
    assert.match(head, /artifactProductionGuidance/);
    assert.match(head, /LIVE_WORKSPACE/);
  }
  const proof = result.promptDiagnostics!.attempts.at(-1)!.contextPresentation as any;
  assert.equal(proof.wireVerified, true);
  assert.equal(proof.stageRequirements.coverage, "unknown", "JSON transport cannot manufacture process-local source witnesses");
});

test("a shared Host selects each catalog by binding and completion by verified Run", async t=>{
  const {createRuntimeHostHttpServer}=await import("../src/runtime-host/api/runtime-host-api.ts");
  const {RuntimeHostService}=await import("../src/runtime-host/service/runtime-host-service.ts");
  const {controlBinding}=await import("../src/shared/runtime-binding.ts");
  const calls:string[]=[];
  const make=(id:string)=>{
    const binding={agentId:id,releaseId:"one",runtimeId:"host",storageDomainId:"domain",protocolVersion:2 as const};
    const receipt={binding,schema:"agentloop.runtimeDispatch/v2",requestedModelKey:id,dispatchKey:id,assignmentId:id,
      subject:{tenantId:"t",userId:"u"},conversationId:id} as const;
    const host=new RuntimeHostService({} as never,{} as never,undefined,{envelopeForRun:async()=>receipt} as never,
      {deployment:binding,modelKeys:[id],authorize:async()=>{}});
    return {binding,host,header:controlBinding(receipt),models:[{key:id,displayName:id}],refresh:async()=>{},
      providers:{create:()=>({limits:{contextWindowTokens:100000,maxOutputTokens:4096},complete:async()=>{calls.push(id);return {content:id,toolCalls:[],finishReason:"stop" as const}}})},
      capabilityCatalog:async()=>({observedAt:1,tools:[],skills:[]})};
  };
  const a=make("alpha"),b=make("beta");
  const server=createRuntimeHostHttpServer(a.host,{dispatchToken:"private",instances:{
    forBinding(value){const target=[a,b].find(v=>v.binding.agentId===(value as any)?.agentId);if(!target)throw Error("unknown");return target;},
    async forRun(id){if(id!=="run")throw Error("unknown");return b;}
  }});
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(()=>{server.close()});
  const url="http://127.0.0.1:"+(server.address() as import("node:net").AddressInfo).port;
  const client=(header?:string)=>new HttpRuntimeControl(url,"Bearer private",header);
  await assert.rejects(client().models(),/binding_required/);
  for(const instance of [a,b])assert.deepEqual(await client().models(instance.binding),instance.models);
  await assert.rejects(client(a.header).completeModel("beta",invocation),/binding_mismatch|403/);
  await assert.rejects(client(b.header).completeModel("alpha",invocation),/binding_mismatch|403/);
  assert.equal((await client(b.header).completeModel("beta",invocation)).content,"beta");
  assert.deepEqual(calls,["beta"]);
});
