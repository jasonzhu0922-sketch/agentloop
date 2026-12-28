import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import test from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { createWebTools } from "../src/tools/web-tools.ts";
import { parseWebSearchConfiguration, type WebSearchConfiguration } from "../src/tools/search-http.ts";
import type { ToolExecutionContext } from "../src/tools/tool-registry.ts";

const ak = "synthetic-ak", sk = "synthetic-sk";
const bws: WebSearchConfiguration = { searchAuth: { kind: "bws-hmac-sha256" as const }, searchRequest: { body: { query: { binding: "query" as const } } }, searchResponse: { itemsPointer: "/result/searchResults", titlePointer: "/title", urlPointer: "/url", snippetPointer: "/snippet", success: { pointer: "/code", equals: "200" }, errorMessagePointer: "/message" }, searchEndpoint: "https://gateway.example/uss/apisearch", searchApiKey: ak, searchSecretKey: sk };
function execute(options: WebSearchConfiguration, query = "中国宝武", numResults = 2, runId = randomUUID()) {
  const tool = createWebTools(options).find(t => t.name === "websearch")!;
  return tool.execute({ grant: { runId } } as ToolExecutionContext, tool.parse({ query, numResults })) as Promise<any>;
}
const response = (value: unknown) => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
const item = { title: "中国宝武", url: "https://www.baowugroup.com", snippet: "真实来源" };

test("BWS signs the exact UTF-8 request body and path, generates fresh nonces and preserves receipts", async () => {
  const original = globalThis.fetch, nonces: string[] = [];
  const definition = (c: WebSearchConfiguration) => createWebTools(c).filter(t => t.name === "websearch").map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
  assert.deepEqual(definition(bws), definition({}));
  assert.ok(!JSON.stringify(definition(bws)).includes(sk));
  globalThis.fetch = (async (input, init) => {
    assert.equal(String(input), bws.searchEndpoint); assert.equal(init?.redirect, "error");
    assert.equal(init?.method, "POST"); assert.deepEqual(JSON.parse(init!.body as string), { query: "中国宝武" });
    const headers = new Headers(init?.headers), body = init!.body as string;
    const md5 = createHash("md5").update(body, "utf8").digest("base64");
    assert.equal(headers.get("content-md5"), md5); assert.equal(headers.get("signaturemethod"), "HMAC-SHA256");
    const nonce = headers.get("signaturenonce")!; nonces.push(nonce);
    const canonical = [md5, "application/json", headers.get("x-date"), nonce, "/uss/apisearch"].join("\n");
    assert.equal(headers.get("authorization"), `BWS ${ak}:${createHmac("sha256", sk).update(canonical).digest("base64")}`);
    return response({ code: "200", result: { searchResults: [item, item, item] } });
  }) as typeof fetch;
  try {
    for (let i = 0; i < 2; i++) {
      const result = await execute(bws);
      assert.equal(result.returned, 2); assert.equal(result.backend, "custom_endpoint");
      assert.equal(result.evidenceReceipt.backend, "custom_endpoint"); assert.deepEqual(result.results[0], item);
    }
    assert.notEqual(nonces[0], nonces[1]);
  } finally { globalThis.fetch = original; }
});

test("HTTP 200 business failures and malformed results fail, legitimate zero results remain empty and errors redact credentials", async () => {
  const original = globalThis.fetch;
  const queue = [
    { code: "1000", message: `invalid ${ak} ${sk} ${encodeURIComponent(sk)}` },
    { code: "200", result: {} },
    { code: "200", result: { searchResults: [{ title: "bad", url: false }] } },
    { code: "200", result: { searchResults: [] } },
  ];
  globalThis.fetch = (async () => response(queue.shift())) as typeof fetch;
  try {
    await assert.rejects(execute(bws), (e: any) => /business status failed/.test(e.message) && !e.message.includes(ak) && !e.message.includes(sk));
    await assert.rejects(execute(bws), /missing the configured results array/);
    await assert.rejects(execute(bws), /fields do not match/);
    assert.equal((await execute(bws)).returned, 0);
  } finally { globalThis.fetch = original; }
});

test("custom GET binds query/count without string interpolation, supports named auth and JSON Pointer mappings", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.searchParams.get("q"), "上海 & 空格"); assert.equal(url.searchParams.get("limit"), "2");
    assert.equal(url.searchParams.get("key"), ak); assert.equal(init?.body, undefined); assert.equal(init?.method, "GET");
    assert.equal(new Headers(init?.headers).get("x-region"), "baowu");
    return response({ status: false, nested: { "a/b": [{ heading: "Found", address: "https://example.org", text: "Evidence" }] } });
  }) as typeof fetch;
  try {
    const result = await execute({ searchEndpoint: "https://search.example/api",
      searchApiKey: ak, searchAuth: { kind: "query_parameter", name: "key" },
      searchRequest: { method: "GET", headers: { "X-Region": "baowu" }, query: { q: { binding: "query" }, limit: { binding: "numResults" } } },
      searchResponse: { success: { pointer: "/status", equals: false }, itemsPointer: "/nested/a~1b", titlePointer: "/heading", urlPointer: "/address", snippetPointer: "/text" },
    }, "上海 & 空格");
    assert.deepEqual(result.results, [{ title: "Found", url: "https://example.org", snippet: "Evidence" }]);
  } finally { globalThis.fetch = original; }
});

test("custom POST preserves static/nested parameters and named header auth in the actual body", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url, init) => {
    assert.equal(new Headers(init?.headers).get("x-api-key"), ak);
    assert.deepEqual(JSON.parse(init!.body as string), { text: "宝武 搜索", limit: 2, region: "cn", nested: { summary: false, tags: ["steel"] } });
    return response({ results: [item] });
  }) as typeof fetch;
  try {
    const result = await execute({ searchEndpoint: "https://search.example/api", searchApiKey: ak,
      searchAuth: { kind: "api_key_header", name: "X-API-Key" },
      searchRequest: { body: { text: { binding: "query" }, limit: { binding: "numResults" }, region: "cn", nested: { summary: false, tags: ["steel"] } } },
    }, "宝武 搜索");
    assert.equal(result.returned, 1);
  } finally { globalThis.fetch = original; }
});

test("same Run/query cannot reuse cached evidence after credentials or request parameters change", async () => {
  const original = globalThis.fetch; let calls = 0;
  globalThis.fetch = (async () => { calls++; return response({ results: [{ ...item, title: String(calls) }] }); }) as typeof fetch;
  const c = { searchEndpoint: "https://search.example/api", searchApiKey: ak }, runId = randomUUID();
  try {
    assert.equal((await execute(c, "配置缓存", 2, runId)).results[0].title, "1");
    assert.equal((await execute(c, "配置缓存", 2, runId)).results[0].title, "1");
    assert.equal((await execute({ ...c, searchApiKey: "rotated" }, "配置缓存", 2, runId)).results[0].title, "2");
    assert.equal((await execute({ ...c, searchRequest: { body: { query: { binding: "query" }, region: "new" } } }, "配置缓存", 2, runId)).results[0].title, "3");
    assert.equal(calls, 3);
  } finally { globalThis.fetch = original; }
});

test("connection validation rejects protected headers, invalid templates/pointers, insecure BWS and auth collisions", () => {
  for (const c of [
    { ...bws, searchEndpoint: "http://gateway.example/uss/apisearch" },
    { ...bws, searchRequest: { headers: { Authorization: "override" } } },
    { ...bws, searchRequest: { query: { a: 1 } } },
    { ...bws, searchRequest: { body: { query: { binding: "modelSecret" } } } },
    { ...bws, searchRequest: { body: { freshness: "NO_LIMIT" } } },
    { searchEndpoint: "https://search.example", searchRequest: { method: "GET" } },
    { ...bws, searchResponse: { itemsPointer: "bad", urlPointer: "/url" } },
    { ...bws, searchRequest: { headers: { "X-Test": "a\nb" } } },
    { searchEndpoint: "https://search.example", searchAuth: { kind: "api_key_header", name: "X-Key" }, searchRequest: { headers: { "x-key": "override" } } },
  ]) assert.throws(() => parseWebSearchConfiguration(c), /Invalid search configuration/);
});

test("search credentials are never forwarded by an HTTP redirect", async () => {
  const paths: string[] = [];
  const server = createServer((req, res) => { paths.push(req.url!); res.writeHead(302, { location: "/unexpected" }); res.end(); });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  try {
    await assert.rejects(execute({ searchEndpoint: `http://127.0.0.1:${(server.address() as any).port}/search`, searchApiKey: ak }), /Search request failed/);
    assert.deepEqual(paths, ["/search"]);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test("HTTP body and response mapping remain independent of authentication", async () => {
  const original = globalThis.fetch, bodies: string[] = [];
  globalThis.fetch = (async (_input, init) => {
    bodies.push(init!.body as string);
    return response({ envelope: [{ heading: "Independent", address: "https://example.org", text: "Same content" }] });
  }) as typeof fetch;
  const connection = { searchEndpoint: "https://another.example/query", searchRequest: { body: { text: { binding: "query" as const }, summary: false } },
    searchResponse: { itemsPointer: "/envelope", titlePointer: "/heading", urlPointer: "/address", snippetPointer: "/text" } };
  try {
    for (const kind of ["none", "bearer", "bws-hmac-sha256"] as const) {
      const result = await execute({ ...connection, searchAuth: { kind }, ...(kind === "none" ? {} : { searchApiKey: ak }), ...(kind === "bws-hmac-sha256" ? { searchSecretKey: sk } : {}) });
      assert.deepEqual(result.results, [{ title: "Independent", url: "https://example.org", snippet: "Same content" }]);
    }
    assert.equal(new Set(bodies).size, 1);
    assert.throws(() => parseWebSearchConfiguration({ searchProvider: "bocha-bws" }), /Invalid search configuration/);
  } finally { globalThis.fetch = original; }
});

test("AK/SK authentication alone never supplies a vendor response mapping", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => response({ code: "200", result: { searchResults: [item] } })) as typeof fetch;
  try {
    const { searchResponse, ...connection } = bws;
    await assert.rejects(execute(connection), /missing the configured results array/);
    assert.equal((await execute(bws)).returned, 1);
  } finally { globalThis.fetch = original; }
});

test("explicit HTTP parameters bypass legacy hostname defaults", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async (_input, init) => {
    assert.equal(init?.method, "GET"); assert.equal(init?.body, undefined);
    return response({ results: [item] });
  }) as typeof fetch;
  try {
    const result = await execute({ searchEndpoint: "https://api.bochaai.com/custom-route", searchAuth: { kind: "none" },
      searchRequest: { method: "GET", query: { q: { binding: "query" } } } });
    assert.equal(result.returned, 1);
  } finally { globalThis.fetch = original; }
});
