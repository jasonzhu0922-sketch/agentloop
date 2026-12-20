import assert from "node:assert/strict";
import test from "node:test";
import { loadMcpToolsFromConfig } from "../src/mcp/mcp-loader.ts";
import type { ToolExecutionContext } from "../src/tools/tool-registry.ts";

test("HTTP MCP resolves Host headers on each call and isolates concurrent Run sessions without changing business arguments", async () => {
  const original = globalThis.fetch;
  let sequence = 0;
  const sessions = new Set<string>();
  const calls: { method: string; number: string | null; session: string | null; args: unknown }[] = [];
  globalThis.fetch = async (_url, init) => {
    const headers = new Headers(init?.headers), body = init?.body ? JSON.parse(String(init.body)) : {};
    const number = headers.get("x-xagent-employee-no"), session = headers.get("mcp-session-id");
    assert.equal(headers.get("authorization"), "Bearer synthetic-application");
    assert.equal(headers.get("x-static"), "fixed-value");
    calls.push({ method: init?.method === "DELETE" ? "DELETE" : body.method, number, session, args: body.params?.arguments });
    if (init?.method === "DELETE") return new Response(null, { status: 204 });
    if (body.method === "initialize") {
      assert.equal(number, null, "user identity is omitted from handshake");
      const id = `session-${++sequence}`; sessions.add(id);
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-11-25" } }, { headers: { "mcp-session-id": id } });
    }
    assert.ok(sessions.has(session!), "the call must retain its transport session");
    if (body.method !== "tools/call") assert.equal(number, null, "user identity is omitted from discovery requests");
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    return Response.json({ jsonrpc: "2.0", id: body.id, result: body.method === "tools/list" ? { tools: [{ name: "ask", inputSchema: { type: "object" } }] } : { content: [{ type: "text", text: "result" }] } });
  };
  const numbers = new Map([["actor-a", "000017"], ["actor-b", "000018"]]);
  const context = (actorUserId: string, runId: string) => ({ grant: { actorUserId, runId } }) as ToolExecutionContext;
  try {
    const loaded = await loadMcpToolsFromConfig({ servers: [{ key: "fixture", transport: "http", url: "https://fixture.invalid/mcp", headers: { "X-Static": "fixed-value" }, auth: { kind: "custom_headers", headers: { Authorization: "Bearer synthetic-application" } } }] }, {
      resolveExecutionHeaders: async (_server, context) => {
        const number = numbers.get(context.grant.actorUserId);
        if (!number) throw new Error("mcp_user_attribute_missing:userNumber");
        return { "X-XAgent-Employee-No": number };
      },
    });
    assert.equal(loaded.tools.length, 1);
    const tool = loaded.tools[0]!, args = { question: "fixture question", request_id: "one", session_id: "business-one" };
    await Promise.all([tool.execute(context("actor-a", "run-a"), args), tool.execute(context("actor-b", "run-b"), args)]);
    const business = calls.filter(call => call.method === "tools/call");
    assert.deepEqual(business.map(call => call.number).sort(), ["000017", "000018"]);
    assert.notEqual(business[0].session, business[1].session);
    assert.deepEqual(business.map(call => call.args), [args, args]);
    await tool.execute(context("actor-a", "run-a"), args);
    assert.equal(calls.at(-1)!.session, business.find(call => call.number === "000017")!.session);
    numbers.set("actor-a", "000019");
    await tool.execute(context("actor-a", "run-a"), args);
    assert.equal(calls.at(-1)!.number, "000019");
    assert.notEqual(calls.at(-1)!.session, business.find(call => call.number === "000017")!.session);
    const before = calls.length;
    await assert.rejects(tool.execute(context("missing", "run-c"), args), /mcp_user_attribute_missing/);
    assert.equal(calls.length, before, "missing user attributes must not cause any upstream request");
    await loaded.close?.();
    assert.equal(calls.filter(call => call.method === "DELETE").length, 3);
  } finally { globalThis.fetch = original; }
});
