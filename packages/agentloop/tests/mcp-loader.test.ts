import assert from "node:assert/strict";
import test from "node:test";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { loadMcpToolsFromConfig, loadMcpToolsFromConfigWithFactory, parseMcpServersConfig, type McpSessionFactory } from "../src/mcp/mcp-loader.ts";
import { decisionContextToolDefinitions } from "../src/runtime/decision-context-transport.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";

function executionContext(toolName: string) {
  return {
    grant: createCapabilityGrant({
      actorUserId: "user-mcp-loader",
      runId: "run-mcp-loader",
      depth: 0,
      allowedToolNames: [toolName],
      allowedSkillIds: [],
    }),
  };
}

function tabularFactory(): McpSessionFactory {
  return {
    create: async () => ({
      request: async (method, params) => {
        if (method === "tools/list") {
          return {
            tools: [
              { name: "schema_query", inputSchema: { type: "object" } },
              { name: "count_query", inputSchema: { type: "object" } },
            ],
          };
        }
        const toolName = typeof params?.name === "string" ? params.name : "";
        const payload = toolName === "schema_query"
          ? {
            fields: ["COLNAME", "TYPENAME", "LENGTH", "NULLS", "COLNO"],
            rows: [["CUSTOMER_ID", "INTEGER", 10, "N", 1]],
          }
          : { fields: ["CNT"], rows: [[4117]] };
        return {
          content: [{ type: "text", text: JSON.stringify(payload) }],
          isError: false,
        };
      },
      close: async () => undefined,
    }),
  };
}

test("MCP tabular receipts promote declared schema and count evidence", async () => {
  const capability = { id: "data_asset.ods_read", category: "data_asset",
    producesEvidenceKinds: ["source_summary", "schema_summary", "record_counts"] };
  const config = parseMcpServersConfig({
    servers: [{
      key: "ods-source",
      transport: "http",
      url: "https://mcp.example.test",
      operationCapabilities: [
        { toolName: "schema_query", capabilities: [capability] },
        { toolName: "count_query", capabilities: [capability] },
      ],
    }],
  });
  const integration = await loadMcpToolsFromConfigWithFactory(config, tabularFactory());
  const schemaTool = integration.tools.find((tool) => tool.name === "mcp_ods_source_schema_query");
  const countTool = integration.tools.find((tool) => tool.name === "mcp_ods_source_count_query");
  assert.ok(schemaTool);
  assert.ok(countTool);

  const schemaResult = await schemaTool.execute(executionContext(schemaTool.name), {});
  const countResult = await countTool.execute(executionContext(countTool.name), {});
  const schemaReceipt = (schemaResult as { evidenceReceipt: { facts: Array<Record<string, unknown>>; evidenceKinds: { satisfied: string[] } } }).evidenceReceipt;
  const countReceipt = (countResult as { evidenceReceipt: { facts: Array<Record<string, unknown>>; evidenceKinds: { satisfied: string[] } } }).evidenceReceipt;

  assert.ok(schemaReceipt.evidenceKinds.satisfied.includes("source_summary"));
  assert.ok(schemaReceipt.evidenceKinds.satisfied.includes("schema_summary"));
  assert.equal(schemaReceipt.evidenceKinds.satisfied.includes("record_counts"), false);
  assert.equal(schemaReceipt.facts.some((fact) => fact.kind === "schema_summary"), true);
  assert.ok(countReceipt.evidenceKinds.satisfied.includes("source_summary"));
  assert.ok(countReceipt.evidenceKinds.satisfied.includes("record_counts"));
  assert.equal(countReceipt.evidenceKinds.satisfied.includes("schema_summary"), false);
  assert.equal(countReceipt.facts.some((fact) => fact.kind === "record_counts"), true);
});

test("MCP tabular receipts do not fabricate semantic evidence without a capability declaration", async () => {
  const config = parseMcpServersConfig({
    servers: [{ key: "undeclared-source", transport: "http", url: "https://mcp.example.test" }],
  });
  const integration = await loadMcpToolsFromConfigWithFactory(config, tabularFactory());
  const schemaTool = integration.tools.find((tool) => tool.name === "mcp_undeclared_source_schema_query");
  assert.ok(schemaTool);
  const result = await schemaTool.execute(executionContext(schemaTool.name), {});
  const receipt = (result as { evidenceReceipt: { facts: Array<Record<string, unknown>>; evidenceKinds: { satisfied: string[] } } }).evidenceReceipt;
  assert.ok(!receipt.evidenceKinds.satisfied.includes("source_summary"));
  assert.equal(receipt.evidenceKinds.satisfied.includes("schema_summary"), false);
  assert.equal(receipt.evidenceKinds.satisfied.includes("record_counts"), false);
  assert.equal(receipt.facts.some((fact) => fact.kind === "structured_result_shape"), false);
});

test("direct Local Agent-style MCP credentials use the shared HTTP loader", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ readonly url: string; readonly headers: Headers; readonly method: string }> = [];
  globalThis.fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    const method = JSON.parse(String(init?.body ?? "{}")).method as string;
    requests.push({ url: String(input), headers, method });
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    const body = method === "tools/list"
      ? { jsonrpc: "2.0", id: 2, result: { tools: [] } }
      : { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18" } };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const integration = await loadMcpToolsFromConfig(parseMcpServersConfig({
      servers: [
        {
          key: "amap-maps",
          transport: "http",
          url: "https://mcp.example.test/amap",
          auth: { kind: "query_parameter", parameterName: "key", value: "AMAP_DIRECT_KEY" },
        },
        {
          key: "ontoflow-jtbc",
          transport: "http",
          url: "https://mcp.example.test/ontoflow",
          auth: { kind: "api_key_header", headerName: "X-API-Key", value: "ONTOFLOW_DIRECT_KEY" },
        },
      ],
    }));
    assert.deepEqual(integration.failedServers, []);
    assert.equal(integration.loadedServers.length, 2);
    const amapInitialize = requests.find((request) => request.method === "initialize" && request.url.includes("/amap"));
    const ontoflowInitialize = requests.find((request) => request.method === "initialize" && request.url.includes("/ontoflow"));
    assert.equal(new URL(amapInitialize!.url).searchParams.get("key"), "AMAP_DIRECT_KEY");
    assert.equal(ontoflowInitialize!.headers.get("X-API-Key"), "ONTOFLOW_DIRECT_KEY");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("HTTP discovery shares a deadline without shortening a long-running tool call", async t => {
  const deadline = 50;
  let discover = false;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const { id, method } = JSON.parse(String(init.body));
    if (method === "notifications/initialized") return new Response(null, { status:202 });
    if (method === "tools/list" && !discover) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 500);
        init.signal!.addEventListener("abort", () => { clearTimeout(timer); reject(init.signal!.reason); }, { once:true });
      });
    }
    if (method === "tools/call") assert.equal(init.signal!.aborted, false);
    return Response.json({jsonrpc:"2.0", id, result: method === "initialize" ? { protocolVersion:"2025-06-18" }
      : method === "tools/list" ? {tools:[{name:"render",inputSchema:{type:"object"}}]} : {content:[]} });
  });
  const config = parseMcpServersConfig({servers:[{key:"slow",transport:"http",url:"https://fixture.invalid/mcp",timeoutMs:420000}]});
  const load = () => loadMcpToolsFromConfig(config, {discoveryTimeoutMs:deadline});
  const failed = await load();
  assert.equal(failed.failedServers[0]?.key, "slow");
  assert.equal(failed.tools.length, 0);
  discover = true;
  const ready = await load();
  const tool = ready.tools[0]!;
  assert.equal(tool.timeoutMs, 420000);
  await new Promise(resolve => setTimeout(resolve, deadline + 10));
  await tool.execute(executionContext(tool.name), tool.parse({}));
  await ready.close?.();
});

test("MCP startup handshake and discovery honor the configured request timeout", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_input, init) => await new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal;
    if (signal?.aborted) { reject(signal.reason); return; }
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  try {
    const integration = await loadMcpToolsFromConfig(parseMcpServersConfig({
      servers: [{ key: "slow-source", transport: "http", url: "https://mcp.example.test", timeoutMs: 20 }],
    }));
    assert.deepEqual(integration.loadedServers, []);
    assert.equal(integration.failedServers.length, 1);
    assert.equal(integration.failedServers[0]?.key, "slow-source");
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("MCP effect metadata requires trusted read-only annotations independently of replay safety", async () => {
  const config = parseMcpServersConfig({ servers: [
    { key: "trusted", transport: "http", url: "https://mcp.example.test", trust: "trusted" },
    { key: "untrusted", transport: "http", url: "https://mcp.example.test", trust: "untrusted" },
  ] });
  const integration = await loadMcpToolsFromConfigWithFactory(config, {
    create: async () => ({
      request: async method => method === "tools/list" ? { tools: [
        { name: "observe", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } },
        { name: "conflict", annotations: { readOnlyHint: true, destructiveHint: true }, inputSchema: { type: "object" } },
        { name: "unknown", inputSchema: { type: "object" } },
      ] } : { content: [] },
      close: async () => undefined,
    }),
  });
  assert.equal(integration.tools.length, 6);
  for (const tool of integration.tools) {
    assert.equal(tool.effect, tool.name === "mcp_trusted_observe" ? "read" : undefined);
    assert.equal(tool.replaySafe, false);
  }
});

test("MCP business schema and arguments stay intact while malformed roots fail in prepare", async () => {
  const schema = { type: "object", additionalProperties: false, required: ["query_frame"], properties: {
    query_frame: { type: "object", properties: { metric: { type: "string" } } },
  } };
  let dispatched: unknown;
  let dispatches = 0;
  const integration = await loadMcpToolsFromConfigWithFactory(parseMcpServersConfig({
    servers: [{ key: "query", transport: "http", url: "https://mcp.example.test" }],
  }), {
    create: async () => ({
      request: async (method, params) => method === "tools/list" ? { tools: [{ name: "query", inputSchema: schema }] } : (
        dispatches++, dispatched = params?.arguments, { content: [{ type: "text", text: "ok" }] }
      ),
      close: async () => undefined,
    }),
  });
  const tool = integration.tools[0]!;
  const materialized = new ToolRegistry(integration.tools).materialize(executionContext(tool.name).grant);
  const modelDefinition = materialized.definitions.find(definition => definition.name === tool.name)!;
  assert.equal(modelDefinition.decisionContextTransport, "runtime");
  const projected = decisionContextToolDefinitions([modelDefinition]);
  assert.deepEqual(projected.definitions[0]?.inputSchema, schema);
  assert.equal(projected.names.has(tool.name), false);

  const businessArgs = { query_frame: { metric: "orders" } };
  const prepared = materialized.prepare({ id: "normal", name: tool.name, arguments: businessArgs });
  assert.equal(prepared.input, businessArgs);
  await prepared.execute(executionContext(tool.name));
  assert.deepEqual(dispatched, businessArgs);
  assert.equal(dispatches, 1);

  for (const invalid of ["{\"query_frame\":{}", null, [], "text"]) {
    assert.throws(() => materialized.prepare({ id: "invalid", name: tool.name, arguments: invalid }),
      /Invalid arguments for .*MCP tool arguments must be a JSON object/);
  }
  assert.equal(dispatches, 1, "invalid arguments are rejected before the MCP request");
});

test("MCP connection probes use production HTTP JSON/SSE, verify protocol and discovery, and never call business tools", async () => {
  const { probeMcpServer } = await import("../src/mcp/mcp-loader.ts");
  const original = globalThis.fetch;
  const server = { key: "probe", transport: "http" as const, url: "https://fixture.invalid/mcp", timeoutMs: 20 };
  try {
    for (const sse of [false, true]) {
      const methods: string[] = [];
      globalThis.fetch = async (_url, init) => {
        if (init?.method === "DELETE") { methods.push("DELETE"); return new Response(null, { status: 204 }); }
        const body = JSON.parse(String(init?.body)); methods.push(body.method);
        if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
        const result = body.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fixture", version: "1" } }
          : { tools: [{ name: "fixture", inputSchema: { type: "object" } }] };
        const rpc = JSON.stringify({ jsonrpc: "2.0", id: body.id, result });
        return new Response(sse ? `data: ${rpc}\n\n` : rpc, { headers: { "content-type": sse ? "text/event-stream" : "application/json", "mcp-session-id": "disposable-probe" } });
      };
      const result = await probeMcpServer(server);
      assert.equal(result.ok, true); assert.equal(result.toolCount, 1); assert.equal(result.serverProtocolVersion, "2025-06-18");
      assert.deepEqual(methods, ["initialize", "notifications/initialized", "tools/list", "DELETE"]);
    }
    for (const failure of ["version", "rpc-error", "invalid-init", "invalid-tools", "http401", "notify"]) {
      const methods: string[] = [];
      globalThis.fetch = async (_url, init) => {
        if (init?.method === "DELETE") return new Response(null, { status: 204 });
        const body = JSON.parse(String(init?.body)); methods.push(body.method);
        if (failure === "http401") return new Response("Unauthorized", { status: 401 });
        if (body.method === "notifications/initialized") return new Response(null, { status: failure === "notify" ? 503 : 202 });
        const result = body.method === "initialize" ? failure === "invalid-init" ? {} : { protocolVersion: failure === "version" ? "2024-11-05" : "2025-06-18" }
          : { [failure === "invalid-tools" ? "not_tools" : "tools"]: [] };
        return Response.json({ jsonrpc: "2.0", id: body.id, ...(failure === "rpc-error" ? { error: { code: -32600, message: "invalid initialize" } } : { result }) });
      };
      const result = await probeMcpServer(server);
      assert.equal(result.ok, false, failure);
      assert.equal(result.stage, failure === "invalid-tools" ? "tools/list" : failure === "notify" ? "initialized" : "initialize");
      assert.ok(!methods.includes("tools/call"));
      if (failure === "version") assert.deepEqual(methods, ["initialize"]);
    }
  } finally { globalThis.fetch = original; }
});

test("supported HTTP versions negotiate once and remain authoritative on every JSON/SSE probe and loaded Tool request", async () => {
  const { probeMcpServer } = await import("../src/mcp/mcp-loader.ts");
  const original = globalThis.fetch;
  const server = { key: "negotiation", transport: "http" as const, url: "https://fixture.invalid/mcp", timeoutMs: 1000 };
  try {
    for (const wire of ["json", "sse"]) for (const version of ["2025-03-26", "2025-06-18", "2025-11-25"]) for (const preferred of [undefined, "2025-03-26", "2025-11-25"]) {
      const calls: { method: string; protocol: string | null; body: any; session: string | null }[] = [];
      globalThis.fetch = async (_url, init) => {
        const body = init?.method === "DELETE" ? {} : JSON.parse(String(init?.body)), headers = new Headers(init?.headers);
        calls.push({ method: init?.method === "DELETE" ? "DELETE" : body.method, protocol: headers.get("mcp-protocol-version"), session: headers.get("mcp-session-id"), body });
        if (init?.method === "DELETE") return new Response(null, { status: 204 });
        if (body.method === "initialize") {
          assert.equal(body.params.protocolVersion, preferred ?? "2025-06-18");
          assert.equal(headers.get("mcp-protocol-version"), null);
        } else {
          assert.equal(headers.get("mcp-protocol-version"), version, body.method);
          assert.equal(headers.get("mcp-session-id"), "negotiated-session");
        }
        if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
        const result = body.method === "initialize" ? { protocolVersion: version } : body.method === "tools/list"
          ? { tools: [{ name: "lookup", inputSchema: { type: "object" } }] } : { content: [{ type: "text", text: "Negotiated evidence" }] };
        const rpc = JSON.stringify({ jsonrpc: "2.0", id: body.id, result });
        return new Response(wire === "sse" ? `data: ${rpc}\n\n` : rpc, { headers: { "content-type": wire === "sse" ? "text/event-stream" : "application/json", "mcp-session-id": "negotiated-session" } });
      };
      const config = { ...server, ...(preferred ? { protocolVersion: preferred } : {}) };
      const probe = await probeMcpServer(config);
      assert.equal(probe.ok, true); assert.equal(probe.serverProtocolVersion, version);
      assert.equal(calls.at(-1)!.method, "DELETE"); assert.equal(calls.at(-1)!.protocol, version);
      calls.length = 0;
      const loaded = await loadMcpToolsFromConfig({ servers: [config] });
      assert.deepEqual(loaded.failedServers, []); assert.equal(loaded.tools.length, 1);
      await loaded.tools[0]!.execute({ grant: { runId: "negotiation-run" } } as any, {});
      assert.deepEqual(calls.map(call => call.method), ["initialize", "notifications/initialized", "tools/list", "tools/call"]);
      assert.equal(calls[3].protocol, version);
    }
    for (const response of [{ protocolVersion: "2099-01-01" }, {}, { protocolVersion: 1 }]) {
      const methods: string[] = [];
      globalThis.fetch = async (_url, init) => {
        const body = JSON.parse(String(init?.body)); methods.push(body.method);
        return Response.json({ jsonrpc: "2.0", id: body.id, result: response });
      };
      assert.equal((await probeMcpServer(server)).ok, false);
      const loaded = await loadMcpToolsFromConfig({ servers: [server] });
      assert.equal(loaded.failedServers.length, 1); assert.equal(loaded.tools.length, 0);
      assert.deepEqual(methods, ["initialize", "initialize"], "unsupported/malformed versions never enter normal operations");
    }
  } finally { globalThis.fetch = original; }
});


test("a successful empty structured MCP result remains exact source evidence without domain-field guessing", async () => {
 const payload = { country: [], province: [], district: [], zero: 0, flag: false, missing: null };
 const integration = await loadMcpToolsFromConfigWithFactory({ servers: [{ key: "empty", operationCapabilities: [{ toolName: "lookup", capabilities: [{ id: "lookup", category: "data", producesEvidenceKinds: ["source_summary"] }] }], transport: "http", url: "https://empty.example.test/mcp" }] }, {
  create: async () => ({ request: async method => method === "tools/list" ? { tools: [{ name: "lookup", inputSchema: { type: "object" } }] }
   : { content: [{ type: "text", text: JSON.stringify(payload) }], isError: false } }),
 });
 const tool = integration.tools[0]!;
 const response: any = await tool.execute(executionContext(tool.name), {});
 assert.equal(response.isError, false);
 assert.deepEqual(JSON.parse(response.raw.content[0].text), payload);
 assert.ok(response.evidenceReceipt.evidenceKinds.satisfied.includes("source_summary"));
 assert.equal(response.evidenceReceipt.evidenceKinds.satisfied.includes("record_counts"), false);
 assert.ok(response.evidenceReceipt.facts[0].fields.some(field => field.name === "countryCount" && field.value === "0"));
 const view: any = typeof tool.assessmentResult === "function" ? tool.assessmentResult(response) : tool.assessmentResult;
 assert.deepEqual(view, { kind: "result", selections: [{ role: "value", pointer: "/raw/content" }] });
});


test("a successful JSON array/null/scalar response keeps empty values without declaring domain counts", async () => {
 for(const payload of [[], null, false, 0]) {
  const integration=await loadMcpToolsFromConfigWithFactory({servers:[{key:"values",operationCapabilities:[{toolName:"value",capabilities:[{id:"value",category:"data",producesEvidenceKinds:["source_summary"]}]}],transport:"http",url:"https://values.example.test/mcp"}]},{create:async()=>({request:async method=>method==="tools/list"?{tools:[{name:"value",inputSchema:{type:"object"}}]}:{content:[{type:"text",text:JSON.stringify(payload)}],isError:false}})});
  const tool=integration.tools[0]!;const response:any=await tool.execute(executionContext(tool.name),{});
  assert.deepEqual(JSON.parse(response.raw.content[0].text),payload);
  assert.ok(response.evidenceReceipt.evidenceKinds.satisfied.includes("source_summary"));
  assert.equal(response.evidenceReceipt.evidenceKinds.satisfied.includes("record_counts"),false);
 }
});


test("MCP repeated empty results use the existing exact observation identity", async () => {
 const integration=await loadMcpToolsFromConfigWithFactory({servers:[{key:"stable",transport:"http",url:"https://stable.example.test/mcp"}]},{create:async()=>({request:async method=>method==="tools/list"?{tools:[{name:"lookup",inputSchema:{type:"object"}}]}:{content:[{type:"text",text:'{"items":[]}'}],isError:false}})});
 const tool=integration.tools[0]!,context=executionContext(tool.name),surface=new ToolRegistry([tool]).materialize(context.grant);
 const one:any=await surface.prepare({id:"first",name:tool.name,arguments:{}}).execute(context);
 const two:any=await surface.prepare({id:"second",name:tool.name,arguments:{}}).execute(context);
 assert.equal(one.runtimeObservation.integrity,"verified");
 assert.equal(one.runtimeObservation.requestKey,two.runtimeObservation.requestKey);
 assert.equal(one.runtimeObservation.signature,two.runtimeObservation.signature);
 assert.ok(JSON.stringify(one.raw).includes('[]'));
});
