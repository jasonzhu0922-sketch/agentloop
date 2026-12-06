import assert from "node:assert/strict";
import test from "node:test";
import { probeFixture } from "./fixtures/integration-probe-fixture.ts";

test("admin saved/draft probes traverse the selected authenticated Host, use saved keys safely and never change settings", async () => {
  const f = await probeFixture();
  const probe = (body: unknown) => f.api("/integrations/probe", { expectedRevision: 1, runtimeId: "probe-host", ...body as object });
  try {
    const before = await f.settings.adminSnapshot(), audit = await f.registry.list("audit");
    const catalog = await (await f.api("/integrations")).json() as any;
    assert.deepEqual(catalog.probeRuntimes, [{ id: "probe-host", status: "ready" }]);
    assert.equal((await f.api("/integrations/probe", { expectedRevision: 1, runtimeId: "probe-host", kind: "mcp", serverKey: "amap-maps" }, f.user.token)).status, 403);
    assert.equal(f.calls.length, 0);
    let response = await probe({ kind: "mcp", serverKey: "amap-maps" }), result = await response.json() as any;
    assert.equal(response.status, 200); assert.equal(result.status, "success"); assert.equal(result.runtimeId, "probe-host");
    assert.equal(result.stage, "tools/list"); assert.equal(result.toolCount, 1); assert.equal(result.protocolVersion, "2025-06-18");
    assert.ok(f.calls.some(call => call.method === "tools/list" && call.key === f.secret)); assert.ok(!f.calls.some(call => call.method === "tools/call"));
    assert.ok(f.calls.some(call => call.method === "DELETE"));
    result = await (await probe({ kind: "mcp", server: { ...f.mcp, displayName: "Draft unsaved label", secret: "" } })).json() as any;
    assert.equal(result.status, "success");
    result = await (await probe({ kind: "search", webSearch: { ...f.search, searchApiKey: "" }, query: "Actual connection query" })).json() as any;
    assert.equal(result.status, "success"); assert.equal(result.resultCount, 1);
    assert.equal(f.calls.find(call => call.path === "/search")!.auth, `Bearer ${f.secret}`);
    assert.equal(f.calls.find(call => call.path === "/search")!.body.query, "Actual connection query");
    result = await (await probe({ kind: "mcp", server: { ...f.mcp, url: f.origin + "/mcp-negotiated", secret: f.secret } })).json() as any;
    assert.equal(result.status, "success"); assert.equal(result.protocolVersion, "2025-03-26"); assert.match(result.summary, /已协商协议/);
    assert.ok(f.calls.some(call => call.path === "/mcp-negotiated" && call.method === "tools/list" && call.protocol === "2025-03-26"));
    const count = f.calls.length;
    assert.equal((await probe({ kind: "mcp", server: { ...f.mcp, url: f.origin + "/different", secret: "" } })).status, 400);
    assert.equal((await probe({ kind: "search", webSearch: { ...f.search, searchEndpoint: f.origin + "/different", searchApiKey: "" } })).status, 400);
    assert.equal((await f.api("/integrations/probe", { expectedRevision: 0, runtimeId: "probe-host", kind: "mcp", serverKey: "amap-maps" })).status, 409);
    assert.equal((await probe({ kind: "mcp", serverKey: "amap-maps", runtimeId: "unregistered" })).status, 409);
    assert.equal(f.calls.length, count);
    assert.deepEqual(await f.settings.adminSnapshot(), before); assert.deepEqual(await f.registry.list("audit"), audit);
    const direct = (authorization: string, binding: unknown) => fetch(f.hostUrl + "/v1/integration-probes", { method: "POST", headers: { authorization, "content-type": "application/json" }, body: JSON.stringify({ binding, probe: { kind: "mcp", server: {} } }) });
    assert.equal((await direct("Bearer wrong", f.binding)).status, 401);
    assert.equal((await direct(`Bearer ${f.token}`, { ...f.binding, agentId: "other" })).status, 403);
    assert.equal(f.calls.length, count);
  } finally { await f.close(); }
});

test("connection tests distinguish auth, protocol, malformed discovery, timeout and empty search with credential-safe results", async () => {
  const f = await probeFixture();
  const probe = async (body: unknown) => {
    const response = await f.api("/integrations/probe", { expectedRevision: 1, runtimeId: "probe-host", ...body as object });
    assert.equal(response.status, 200); const text = await response.text();
    assert.ok(!text.includes(f.secret)); assert.ok(!text.includes(encodeURIComponent(f.secret))); return JSON.parse(text);
  };
  try {
    for (const [suffix, stage] of [["401", "initialize"], ["version", "initialize"], ["malformed", "tools/list"], ["slow", "initialize"]]) {
      const result = await probe({ kind: "mcp", server: { ...f.mcp, url: f.origin + "/mcp-" + suffix, secret: f.secret, ...(suffix === "slow" ? { timeoutMs: 10 } : {}) } });
      assert.equal(result.status, "failure", suffix); assert.equal(result.stage, stage, suffix);
      if (suffix === "401") assert.match(result.summary, /401/);
      if (suffix === "version") assert.match(result.summary, /Unsupported MCP server protocol version/);
    }
    let result = await probe({ kind: "search", webSearch: { ...f.search, searchEndpoint: f.origin + "/search-401", searchApiKey: f.secret } });
    assert.equal(result.status, "failure"); assert.match(result.summary, /401/);
    result = await probe({ kind: "search", webSearch: { ...f.search, searchEndpoint: f.origin + "/search-empty", searchApiKey: f.secret } });
    assert.equal(result.status, "warning"); assert.equal(result.resultCount, 0);
    await f.store.heartbeat({ runtimeId: "probe-host", status: "offline", activeRunCount: 0, queuedRunCount: 0, observedAt: Date.now() });
    const response = await f.api("/integrations/probe", { expectedRevision: 1, runtimeId: "probe-host", kind: "mcp", serverKey: "amap-maps" });
    assert.equal(response.status, 409);
  } finally { await f.close(); }
});

test("an old Host reports the unsupported probe route explicitly without testing from the Router instead", async () => {
  const f = await probeFixture({ probeSupported: false });
  try {
    const response = await f.api("/integrations/probe", { expectedRevision: 1, runtimeId: "probe-host", kind: "mcp", serverKey: "amap-maps" });
    assert.equal(response.status, 200); const result = await response.json() as any;
    assert.equal(result.status, "failure"); assert.equal(result.stage, "runtime"); assert.match(result.summary, /升级/);
    assert.equal(f.calls.length, 0); assert.equal((await f.settings.adminSnapshot()).revision, 1);
  } finally { await f.close(); }
});
