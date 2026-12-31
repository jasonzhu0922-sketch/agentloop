import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout } from "node:timers/promises";
import { createLocalRuntimeManager, EncryptedLocalRuntimeSecretStore } from "@zhujun/agentloop-local-runtime";
import { LocalRuntimeFactory } from "@zhujun/agentloop-local-runtime/host";
import { modelPort } from "./fixtures/models.ts";
import { conversationDecisionArguments } from "../../agentloop/tests/fixtures/conversation-decision.ts";

test("a reopened Runtime executes websearch against the configured model and consumes its citations", async t => {
  const root = await mkdtemp(join(tmpdir(), "search-model-"));
  const skills = join(root, "skills"); await mkdir(skills);
  const goal = "Search for the official example website and return its URL.";
  const url = "https://example.org/search-fixture-187/";
  const calls: string[] = [];
  const models = modelPort({
    limits: { contextWindowTokens: 128_000, maxOutputTokens: 8192 },
    async complete(input) {
      const call = (name: string, args: unknown) => ({ content: "", finishReason: "tool_calls" as const, toolCalls: [{ id: name, name, arguments: args }] });
      const control = input.tools.find(tool => ["submit_first_decision", "resolve_conversation_turn"].includes(tool.name));
      if (control) return call(control.name, conversationDecisionArguments(input, {
        mode: "execute", relation: "new_goal", inputs: [], effectiveGoal: goal, evidenceStrategy: "none",
        taskIntent: { operation: "answer", fileRequests: [] }, memoryAction: "none", memoryIntents: [],
        userConstraints: [], requiredCapabilityReferences: [], capabilityIds: ["web_research"],
      }));
      if (input.tools.some(tool => tool.name === "submit_review")) return call("submit_review", { findings: [] });
      if (!calls.length) return call("websearch", { query: "official example website", numResults: 3 });
      assert.ok(JSON.stringify(input.messages).includes(url));
      return { content: url, finishReason: "stop", toolCalls: [] };
    },
  });
  const options = { dataDirectory: root, defaultRuntimeId: "default", models, bundledSkillDirectories: [skills],
    webSearch: { searchProvider: "bocha" as const, searchEndpoint: "https://bocha.example/v1", searchApiKey: "expired-key" } };
  let manager = await createLocalRuntimeManager(options);
  t.after(async () => { await manager.close(); await rm(root, { recursive: true, force: true }); });
  const config = { enabled: true, searchEndpoint: "https://custom.example/v1/chat/completions",
    searchAuth: { kind: "bearer" }, searchRequest: { body: { model: "custom-search", messages: [{ role: "user", content: { binding: "query" } }] } },
    searchResponse: { itemsPointer: "/choices/0/message/annotations", titlePointer: "/url_citation/title", urlPointer: "/url_citation/url" } } as const;
  await assert.rejects(manager.configureWebSearch(config), /web_search_api_key_required/);
  const saved = await manager.configureWebSearch({ ...config, searchApiKey: "fixture-key" });
  assert.ok(!JSON.stringify(saved).includes("fixture-key"));
  await manager.close();
  manager = await createLocalRuntimeManager(options);
  assert.deepEqual(await manager.webSearchConfiguration(), saved);
  t.mock.method(globalThis, "fetch", async (endpoint: string, init: RequestInit) => {
    calls.push(endpoint);
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer fixture-key");
    assert.deepEqual(JSON.parse(String(init.body)), { model: "custom-search", messages: [{ role: "user", content: "official example website" }] });
    return Response.json({ choices: [{ message: { annotations: [{ url_citation: { title: "Example", url } }] } }] });
  });
  const runtime = manager.runtime("default"), owner = { ownerUserId: "owner" };
  let run = await runtime.startRun(owner, { input: goal, modelKey: "local:test" });
  for (let count = 0; count < 300 && run.status === "running"; count++) {
    await setTimeout(10); run = await runtime.getRun(owner, run.id);
  }
  assert.equal(run.status, "completed", run.errorCode ?? run.output);
  assert.deepEqual(calls, [config.searchEndpoint]);
  const events = await runtime.events(owner, run.id);
  assert.ok(events.some(event => event.type === "tool.completed" && event.data.toolName === "websearch"));
  assert.ok(!JSON.stringify(events).includes("fixture-key"));
});

test("draft probes bind GET parameters and distinguish no results, missing sources and billing failures", async t => {
  const root = await mkdtemp(join(tmpdir(), "search-probe-"));
  const skills = join(root, "skills"); await mkdir(skills);
  const manager = await createLocalRuntimeManager({ dataDirectory: root, defaultRuntimeId: "default", models: modelPort(), bundledSkillDirectories: [skills] });
  t.after(async () => { await manager.close(); await rm(root, { recursive: true, force: true }); });
  const draft = { enabled: true, searchEndpoint: "https://search.example/v1", searchAuth: { kind: "api_key_header", name: "X-Key" },
    searchRequest: { method: "GET", query: { q: { binding: "query" }, limit: { binding: "numResults" } } } } as const;
  await manager.configureWebSearch({ ...draft, searchApiKey: "fixture-key" });
  const replies = [Response.json({ results: [] }), Response.json({ answer: "no sources" }), Response.json({ message: "fixture-key" }, { status: 402 })];
  t.mock.method(globalThis, "fetch", async (endpoint: string, init: RequestInit) => {
    assert.equal(init.method, "GET");
    assert.equal(init.body, undefined);
    assert.equal(new URL(endpoint).searchParams.get("limit"), "1");
    assert.ok(new URL(endpoint).searchParams.get("q"));
    assert.equal(new Headers(init.headers).get("X-Key"), "fixture-key");
    return replies.shift();
  });
  await assert.rejects(manager.testWebSearch({ ...draft, searchAuth: { kind: "api_key_header", name: "X-Other" } }), /web_search_api_key_required/);
  assert.deepEqual(await manager.testWebSearch(draft), { returned: 0 });
  await assert.rejects(manager.testWebSearch(draft), { message: "web_search_response_invalid" });
  await assert.rejects(manager.testWebSearch(draft), { message: "web_search_quota_exceeded" });
  assert.equal(replies.length, 0);
});

test("custom search checks both signed credentials and never reuses them for a different target", async t => {
  const root = await mkdtemp(join(tmpdir(), "search-auth-"));
  const skills = join(root, "skills"); await mkdir(skills);
  const manager = await createLocalRuntimeManager({ dataDirectory: root, defaultRuntimeId: "default", models: modelPort(), bundledSkillDirectories: [skills] });
  t.after(async () => { await manager.close(); await rm(root, { recursive: true, force: true }); });
  const draft = { enabled: true, searchEndpoint: "https://search.example/v1", searchAuth: { kind: "bws-hmac-sha256" } } as const;
  await assert.rejects(manager.configureWebSearch({ ...draft, searchApiKey: "fixture-ak" }), /web_search_secret_key_required/);
  const saved = await manager.configureWebSearch({ ...draft, searchApiKey: "fixture-ak", searchSecretKey: "fixture-sk" });
  assert.equal(saved.secretKeyConfigured, true);
  assert.ok(!JSON.stringify(saved).includes("fixture-"));
  assert.deepEqual(await manager.configureWebSearch(draft), saved);
  await assert.rejects(manager.testWebSearch({ ...draft, searchEndpoint: "https://search.example/v2" }), /web_search_api_key_required/);
  await assert.rejects(manager.testWebSearch({ ...draft, searchAuth: { kind: "bearer" } }), /web_search_api_key_required/);
  await assert.rejects(manager.configureWebSearch({ ...draft, searchRequest: { body: { q: "fixed" } } }), /web_search_request_invalid/);
  const vault = new EncryptedLocalRuntimeSecretStore(join(root, "private", "web-search-secrets"));
  const [key] = await vault.listKeys(); assert.ok(key);
  await vault.replace(key, { WEB_SEARCH_API_KEY: "fixture-ak" });
  assert.equal((await manager.webSearchConfiguration()).unavailableReason, "web_search_credentials_missing");
});

for (const missing of ["file", "reference", "api-key"] as const) {
  test(`missing search credential ${missing} only disables search across Runtime reopen and repair`, async t => {
    const root = await mkdtemp(join(tmpdir(), "search-startup-"));
    const skills = join(root, "skills"); await mkdir(skills);
    const vault = join(root, "private", "web-search-secrets");
    const secrets = new EncryptedLocalRuntimeSecretStore(vault);
    const options = { dataDirectory: root, defaultRuntimeId: "default", models: modelPort(), bundledSkillDirectories: [skills] };
    let manager = await createLocalRuntimeManager(options);
    t.after(async () => { await manager.close(); await rm(root, { recursive: true, force: true }); });
    const child = await manager.createRuntime("Second Runtime");
    await manager.configureWebSearch({ enabled: true, searchProvider: "bocha", searchEndpoint: "https://search.example/v1", searchApiKey: "synthetic-search-key" });
    await manager.close();
    const [reference] = await secrets.listKeys(); assert.ok(reference);
    if (missing === "file") await secrets.remove(reference);
    else if (missing === "reference") {
      const database = new DatabaseSync(join(root, "supervisor.db"));
      try { database.exec("UPDATE local_web_search_configuration SET secret_storage_key = NULL"); }
      finally { database.close(); }
    }
    else await secrets.replace(reference, { unrelated: "not-a-search-key" });

    const original = LocalRuntimeFactory.prototype.create;
    const calls: Parameters<typeof original>[1][] = [];
    t.mock.method(LocalRuntimeFactory.prototype, "create", function (...args: Parameters<typeof original>) {
      calls.push(args[1]); return original.apply(this, args);
    });
    // A missing key must never trigger a request or select a public backend.
    t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected_network"); });
    manager = await createLocalRuntimeManager(options);
    assert.deepEqual((await manager.runtimes()).map(runtime => runtime.status), ["ready", "ready"]);
    const unavailable = await manager.webSearchConfiguration();
    assert.deepEqual(unavailable, { enabled: true, searchProvider: "bocha", searchEndpoint: "https://search.example/v1", credentialConfigured: false, unavailableReason: "web_search_credentials_missing" });
    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.equal(call.integrationEnvironment.WEB_SEARCH_DISABLED, "1");
      assert.equal(call.webSearch, undefined);
      assert.deepEqual(call.webSearchAvailability, { enabled: true, credentialConfigured: false, unavailableReason: "web_search_credentials_missing" });
    }
    for (const id of ["default", child.id]) {
      const runtime = manager.runtime(id);
      assert.deepEqual(await runtime.models(), ["local:test"]);
      const context = { ownerUserId: "owner" };
      let run = await runtime.startRun(context, { input: "你好", modelKey: "local:test" });
      for (let count = 0; count < 200 && run.status === "running"; count++) {
        await setTimeout(10); run = await runtime.getRun(context, run.id);
      }
      assert.equal(run.status, "completed");
      const events = await runtime.events(context, run.id);
      const configured = events.find(event => event.type === "runtime.capability_snapshot.created" && (event.data.snapshot as any).scope === "runtime_configured")!.data.snapshot as any;
      const search = configured.sources.find((source: any) => source.label === "Web search");
      assert.equal(search.state, "load_failed");
      assert.equal(search.unavailableReason, "web_search_credentials_missing");
      assert.deepEqual(search.operations, []);
      assert.ok(!JSON.stringify(configured).includes("synthetic-search-key"));
      assert.ok(!JSON.stringify(configured).includes("search.example"));
    }
    await manager.restartRuntime("default");
    assert.equal((await manager.runtimes())[0]?.status, "ready");
    await assert.rejects(manager.configureWebSearch({ enabled: true, searchProvider: "bocha", searchEndpoint: unavailable.searchEndpoint }), /web_search_api_key_required/);
    const repaired = await manager.configureWebSearch({ enabled: true, searchProvider: "bocha", searchEndpoint: unavailable.searchEndpoint, searchApiKey: "replacement-key" });
    assert.equal(repaired.credentialConfigured, true);
    assert.equal(repaired.unavailableReason, undefined);
    assert.deepEqual((await manager.runtimes()).map(runtime => runtime.status), ["ready", "ready"]);
    for (const call of calls.slice(-2)) {
      assert.equal(call.integrationEnvironment.WEB_SEARCH_DISABLED, "0");
      assert.equal(call.webSearch?.searchApiKey, "replacement-key");
    }
  });
}

test("public search backends remain available without a credential", async t => {
  const root = await mkdtemp(join(tmpdir(), "search-public-"));
  const skills = join(root, "skills"); await mkdir(skills);
  const manager = await createLocalRuntimeManager({ dataDirectory: root, defaultRuntimeId: "default", bundledSkillDirectories: [skills] });
  t.after(async () => { await manager.close(); await rm(root, { recursive: true, force: true }); });
  const original = LocalRuntimeFactory.prototype.create;
  const calls: Parameters<typeof original>[1][] = [];
  t.mock.method(LocalRuntimeFactory.prototype, "create", function (...args: Parameters<typeof original>) {
    calls.push(args[1]); return original.apply(this, args);
  });
  for (const searchProvider of ["baidu", "bing"] as const) {
    const config = await manager.configureWebSearch({ enabled: true, searchProvider });
    assert.equal(config.credentialConfigured, false);
    assert.equal(config.unavailableReason, undefined);
    assert.equal(calls.at(-1)?.integrationEnvironment.WEB_SEARCH_DISABLED, "0");
    assert.equal(calls.at(-1)?.webSearch?.searchProvider, searchProvider);
  }
});
