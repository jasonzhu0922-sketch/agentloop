import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AppDatabase, type ToolExecutionContext } from "@zhujun/agentloop";
import { AgentRegistry } from "../src/platform/registry.ts";
import { ControlPlaneStore } from "../src/router/persistence/control-plane-store.ts";
import { IntegrationSettingsService } from "../src/router/settings/integration-settings-service.ts";
import { RouterIntegrations, loadHostIntegrationTools } from "../src/runtime-host/service/router-integrations.ts";
import { webToolsOptionsFromEnvironment } from "../src/shared/config.ts";
import { probeFixture } from "./fixtures/integration-probe-fixture.ts";

const ak = "synthetic-bws-ak", sk = "synthetic-bws-sk", endpoint = "https://gateway.example/uss/apisearch";
const bws = { enabled: true, searchAuth: { kind: "bws-hmac-sha256" as const }, searchRequest: { body: { query: { binding: "query" as const } } }, searchResponse: { itemsPointer: "/result/searchResults", titlePointer: "/title", urlPointer: "/url", snippetPointer: "/snippet", success: { pointer: "/code", equals: "200" }, errorMessagePointer: "/message" }, searchEndpoint: endpoint, searchApiKey: ak, searchSecretKey: sk };

test("BWS configuration encrypts both keys, survives SQL reopen, retains same-target secrets and revokes old Host tools", async () => {
  const root = await mkdtemp(join(tmpdir(), "bws-configuration-")), key = Buffer.alloc(32, 1);
  let db = new AppDatabase(join(root, "control.db"));
  try {
    let registry = new AgentRegistry(db); await new ControlPlaneStore(db, registry).ready();
    await registry.registerAgent({ schema: "agentloop.agentManifest/v1", agentId: "example", displayName: "Example", description: "Fixture", capabilities: [] });
    let settings = new IntegrationSettingsService(db, registry, key);
    const snapshot = await settings.save({ expectedRevision: 0, mcpServers: [], webSearch: bws }, "admin");
    assert.equal(snapshot.webSearch!.credentialConfigured, true); assert.equal(snapshot.webSearch!.secretKeyConfigured, true);
    for (const secret of [ak, sk]) assert.ok(!(JSON.stringify(snapshot) + JSON.stringify(await registry.list("platform-integrations")) + JSON.stringify(await registry.list("audit"))).includes(secret));
    await db.close(); db = new AppDatabase(join(root, "control.db")); registry = new AgentRegistry(db);
    settings = new IntegrationSettingsService(db, registry, key);
    assert.deepEqual(await settings.adminSnapshot(), snapshot);
    await assert.rejects(settings.forHost("example"), /web_search_host_upgrade_required/);
    const before = await settings.forHost("example", false, true, true);
    assert.equal(before.webSearch!.searchSecretKey, sk);
    const client = new RouterIntegrations({ routerUrl: "https://router.example", runtimeId: "host", token: "synthetic",
      fetchImpl: async (_input, init) => { const body = JSON.parse(init!.body as string); return Response.json(await settings.forHost("example", body.accessOnly, true, true)); } });
    const host = await loadHostIntegrationTools({ client, mcpConfigPath: "/nonexistent", webDisabled: true, webOptions: {}, warn() {} });
    const search = host.tools.find(t => t.name === "websearch")!;
    const { searchApiKey, searchSecretKey, ...metadata } = bws;
    const saved = await settings.save({ expectedRevision: 1, webSearch: { ...metadata, searchSecretKey: "rotated-sk" } }, "admin");
    assert.equal(saved.webSearch!.credentialConfigured, true);
    const after = await settings.forHost("example", false, true, true);
    assert.equal(after.webSearch!.searchApiKey, ak); assert.equal(after.webSearch!.searchSecretKey, "rotated-sk");
    assert.notEqual(after.stamps.web_search, before.stamps.web_search);
    await assert.rejects(search.execute({ grant: { runId: "old-host" } } as ToolExecutionContext, search.parse({ query: "宝武 搜索" })), /changed_or_revoked/);
    await assert.rejects(settings.save({ expectedRevision: 2, webSearch: { ...metadata, searchEndpoint: "https://other.example/search" } }, "admin"), /credential_required/);
    await assert.rejects(settings.save({ expectedRevision: 2, webSearch: { ...metadata, searchAuth: { kind: "bearer" } } }, "admin"), /credential_required/);
  } finally { await db.close(); await rm(root, { recursive: true, force: true }); }
});

test("admin BWS draft probes traverse Router and authenticated Host, use exact signed requests and report business errors", async () => {
  const f = await probeFixture(), original = globalThis.fetch; let requests = 0;
  globalThis.fetch = (async (input, init) => {
    if (String(input) !== endpoint) return original(input, init);
    requests++;
    const headers = new Headers(init?.headers), raw = init!.body as string, body = JSON.parse(raw);
    assert.equal(init!.redirect, "error");
    const md5 = createHash("md5").update(raw).digest("base64");
    const sign = [md5, "application/json", headers.get("x-date"), headers.get("signaturenonce"), "/uss/apisearch"].join("\n");
    assert.equal(headers.get("authorization"), `BWS ${ak}:${createHmac("sha256", sk).update(sign).digest("base64")}`);
    const payload = body.query === "business failure" ? { code: "1000", message: `bad ${ak} ${sk}` }
      : body.query === "wrong shape" ? { code: "200", result: {} }
      : { code: "200", result: { searchResults: body.query === "empty results" ? [] : [{ title: "宝武官网", url: "https://www.baowugroup.com", snippet: "evidence" }, { title: "Second", url: "https://example.org", snippet: "" }] } };
    return Response.json(payload);
  }) as typeof fetch;
  try {
    const saved = await f.api("/integrations", { expectedRevision: 1, webSearch: bws });
    assert.equal(saved.status, 200); const publicText = await saved.text();
    assert.ok(!publicText.includes(sk)); assert.ok(!publicText.includes(ak));
    for (const [query, status] of [["actual query", "success"], ["business failure", "failure"], ["wrong shape", "failure"], ["empty results", "warning"]]) {
      const response = await f.api("/integrations/probe", { expectedRevision: 2, runtimeId: "probe-host", kind: "search", query });
      assert.equal(response.status, 200); const text = await response.text(), result = JSON.parse(text);
      assert.equal(result.runtimeId, "probe-host"); assert.equal(result.status, status, text);
      assert.ok(!text.includes(ak)); assert.ok(!text.includes(sk));
      if (status === "success") assert.equal(result.resultCount, 1);
      if (query === "business failure") assert.match(result.summary, /business status failed/);
    }
    assert.equal(requests, 4); assert.equal((await f.settings.adminSnapshot()).revision, 2);
  } finally { globalThis.fetch = original; await f.close(); }
});

test("custom configuration crosses the admin-to-Host boundary without dropping request or response overrides", async () => {
  const f = await probeFixture();
  try {
    const custom = { enabled: true, searchEndpoint: f.origin + "/search",
      searchAuth: { kind: "none" }, searchRequest: { body: { query: { binding: "query" }, count: { binding: "numResults" }, region: "baowu", summary: false }, headers: { "X-Region": "baowu" }, timeoutMs: 15000 },
      searchResponse: { itemsPointer: "/data/webPages/value", titlePointer: "/name", urlPointer: "/url", snippetPointer: "/snippet" } };
    assert.equal((await f.api("/integrations", { expectedRevision: 1, webSearch: custom })).status, 200);
    const response = await f.api("/integrations/probe", { expectedRevision: 2, runtimeId: "probe-host", kind: "search", query: "actual custom query" });
    const result = await response.json() as any; assert.equal(result.status, "success");
    const call = f.calls.find(c => c.path === "/search")!;
    assert.deepEqual(call.body, { query: "actual custom query", count: 1, region: "baowu", summary: false });
    assert.equal(call.auth, undefined);
    assert.deepEqual((await f.settings.adminSnapshot()).webSearch!.searchRequest, { method: "POST", ...custom.searchRequest });
    assert.deepEqual((await f.settings.forHost("example", false, true, true)).webSearch!.searchResponse, custom.searchResponse);
    for (const body of [
      { ...custom, searchRequest: { headers: { Authorization: "should-not-override" } } },
      { ...custom, searchResponse: { itemsPointer: "/a~2b", urlPointer: "/url" } },
    ]) assert.equal((await f.api("/integrations", { expectedRevision: 2, webSearch: body })).status, 400);
  } finally { await f.close(); }
});

test("deployment environment uses the same typed search contract, including BWS credentials and custom templates", () => {
  const c = webToolsOptionsFromEnvironment({ WEB_SEARCH_ENDPOINT: endpoint,
    WEB_SEARCH_AUTH: JSON.stringify({ kind: "bws-hmac-sha256" }),
    WEB_SEARCH_API_KEY: ak, WEB_SEARCH_SECRET_KEY: sk, WEB_SEARCH_REQUEST: JSON.stringify({ body: { query: { binding: "query" }, freshness: "NO_LIMIT" } }) });
  assert.equal(c.searchSecretKey, sk); assert.deepEqual(c.searchRequest?.body, { query: { binding: "query" }, freshness: "NO_LIMIT" });
  assert.deepEqual(webToolsOptionsFromEnvironment({ WEB_SEARCH_ENDPOINT: "" }), {});
  assert.throws(() => webToolsOptionsFromEnvironment({ WEB_SEARCH_PROVIDER: "bocha-bws" }), /retired/);
  assert.throws(() => webToolsOptionsFromEnvironment({ WEB_SEARCH_REQUEST: "{bad JSON" }), /must be valid JSON/);
  assert.throws(() => webToolsOptionsFromEnvironment({ WEB_SEARCH_AUTH: '{"kind":"unknown"}' }), /searchAuth/);
});

test("legacy stored provider settings migrate once to explicit authentication, parameters and response mapping", async () => {
  const { createCipheriv, randomBytes } = await import("node:crypto");
  const f = await probeFixture();
  try {
    const key = Buffer.alloc(32, 1), iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from("platform-integrations"));
    const legacy = { webSearch: { enabled: true, searchProvider: "bocha-bws", searchEndpoint: endpoint, searchApiKey: ak, searchSecretKey: sk }, mcpServers: [] };
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(legacy), "utf8"), cipher.final()]);
    await f.registry.put("platform-integrations", "current", { revision: 2, updatedAt: 1, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), ciphertext: ciphertext.toString("base64") });
    await assert.rejects(f.settings.adminSnapshot(), /web_search_configuration_migration_required/);
    assert.deepEqual(await f.settings.migrateWebSearchConfiguration(), { changed: true });
    const snapshot = await f.settings.adminSnapshot(), saved = (await f.settings.forHost("example", false, true, true)).webSearch!;
    assert.equal(snapshot.revision, 3); assert.equal(Object.hasOwn(saved, "searchProvider"), false);
    assert.deepEqual(saved.searchAuth, { kind: "bws-hmac-sha256" }); assert.deepEqual(saved.searchRequest!.body, { query: { binding: "query" } });
    assert.equal(saved.searchResponse!.itemsPointer, "/result/searchResults");
    assert.equal(saved.searchApiKey, ak); assert.equal(saved.searchSecretKey, sk);
    assert.deepEqual(await f.settings.migrateWebSearchConfiguration(), { changed: false });
    assert.equal((await f.settings.adminSnapshot()).revision, 3);
    assert.equal((await f.api("/integrations", { expectedRevision: 3, webSearch: legacy.webSearch })).status, 400);
    assert.ok(!JSON.stringify(snapshot).includes(ak)); assert.ok(!JSON.stringify(snapshot).includes(sk));
  } finally { await f.close(); }
});

test("configuration conversion keeps built-in search and explicit user overrides without runtime provider inference", async () => {
  const { migrateLegacyWebSearch, canonicalWebSearchConnection } = await import("../src/shared/web-search-configuration.ts");
  const response = { itemsPointer: "/own", titlePointer: "/heading", urlPointer: "/address" };
  const migrated = migrateLegacyWebSearch({ enabled: true, searchProvider: "bocha-bws", searchEndpoint: endpoint,
    searchRequest: { body: { text: { binding: "query" }, custom: false } }, searchResponse: response });
  assert.deepEqual((migrated.searchRequest as any).body, { text: { binding: "query" }, custom: false });
  assert.deepEqual(migrated.searchResponse, response);
  const engine = migrateLegacyWebSearch({ enabled: true, searchProvider: "bing" });
  assert.deepEqual(engine, { enabled: true, searchEngine: "bing", searchAuth: { kind: "none" } });
  assert.deepEqual(canonicalWebSearchConnection({ searchEndpoint: endpoint, searchAuth: { kind: "bws-hmac-sha256" } }).searchResponse,
    { itemsPointer: "/results", titlePointer: "/title", urlPointer: "/url", snippetPointer: "/snippet" });
});
