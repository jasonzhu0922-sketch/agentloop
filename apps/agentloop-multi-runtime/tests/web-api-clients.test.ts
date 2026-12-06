import assert from "node:assert/strict";
import test from "node:test";
import { createRouterClient, routerProxyPath } from "../web/shared/api/router-client.js";

test("Router client adds the current bearer token without replacing caller headers", async () => {
  let captured: RequestInit | undefined;
  const client = createRouterClient({ baseUrl: "https://router.example/", tokenProvider: () => "token-1", fetchImpl: async (_url: RequestInfo | URL, init?: RequestInit) => { captured = init; return new Response("{}", { status: 200 }); } });
  await client.request("/v1/models", { headers: { "x-request-id": "request-1" } });
  assert.equal(new Headers(captured?.headers).get("authorization"), "Bearer token-1");
  assert.equal(new Headers(captured?.headers).get("x-request-id"), "request-1");
});

test("same-origin Router proxy resolves relative /api without constructing an invalid base URL", () => {
  assert.equal(routerProxyPath("/api/v1/conversations?limit=30", "/api", "http://localhost:5174/"), "/v1/conversations?limit=30");
  assert.equal(routerProxyPath("http://router.example/v1/models", "/api", "http://localhost:5174/"), undefined);
  assert.equal(routerProxyPath("/v1/models", "http://router.example/", "http://router.example/"), "/v1/models");
});
