import assert from "node:assert/strict";
import { conversationDecisionArguments } from "../../agentloop/tests/fixtures/conversation-decision.ts";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LocalRuntimeFactory } from "@zhujun/agentloop-local-runtime/host";
import { greetingModel, modelPort } from "./fixtures/models.ts";

for (const needsCatalog of [false, true]) test(needsCatalog
  ? "shared Factory carries configured MCP knowledge into a reply without invoking services"
  : "shared Factory excludes descriptive inventories from an ordinary reply while retaining readers", async t => {
  const root = await mkdtemp(join(tmpdir(), "shared-capability-inventory-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const skills = join(root, "skills"); await mkdir(skills);
  const goal = needsCatalog ? "列出所有已配置的 MCP 服务及其能力。" : "你好";
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body));
    requests.push(request.method);
    assert.notEqual(request.method, "tools/call", "inventory knowledge must not invoke MCP tools");
    if (request.method === "notifications/initialized") return new Response(null, { status: 202 });
    const result = request.method === "tools/list"
      ? { tools: [{ name: "archive_search", description: "Search archive records.", inputSchema: {
        type: "object", properties: { privateInputField: { type: "string" } },
      } }] }
      : { protocolVersion: "2025-06-18" };
    return Response.json({ jsonrpc: "2.0", id: request.id, result });
  });
  let resolverSawInventory = false;
  let replySawInventory = false;
  const base = greetingModel();
  const models = modelPort({
    limits: base.limits,
    async complete(input, signal) {
      const response = await base.complete(input, signal);
      if (input.tools.some(tool => tool.name === "submit_first_decision" || tool.name === "resolve_conversation_turn")) {
        const content = input.runtimeContext!.content;
        assert.match(content, /runtime_configured/);
        assert.match(content, /Archive service/);
        resolverSawInventory = true;
        const toolCalls = response.toolCalls.map(call => ({ ...call, arguments: conversationDecisionArguments(input, {
          ...(call.arguments as Record<string, unknown>), effectiveGoal: goal,
          taskIntent: { fileRequests: [], operation: "answer" },
          ...(needsCatalog ? { catalogNeeds: { capabilities: "runtime_configured" } } : {}),
        }) }));
        return { ...response, toolCalls };
      }
      if (input.tools.some(tool => tool.name === "submit_review")) return response;
      assert.ok(input.tools.some(tool => tool.name === "read_result"));
      assert.ok(!input.tools.some(tool => tool.name === "computer_write_file"), "inventory reply needs no writer");
      assert.ok(!input.tools.some(tool => tool.name.endsWith("archive_search")), "inventory knowledge does not select a search method");
      const content = input.runtimeContext!.content;
      if (!needsCatalog) {
        assert.doesNotMatch(content, /runtime_capability_inventory|available_skill_catalog/);
        replySawInventory = true;
        return { content: "你好。", finishReason: "stop", toolCalls: [] };
      }
      assert.match(content, /runtime_configured/);
      assert.match(content, /loaded_for_runtime/);
      assert.match(content, /Archive service/);
      assert.match(content, /archive_search/);
      for (const privateValue of ["private-source-id", "private-alias", "mcp.example.test", "fixture-secret", "privateInputField"]) {
        assert.equal(content.includes(privateValue), false, `${privateValue} must not enter inventory reply context`);
      }
      replySawInventory = true;
      return { content: "已配置 Archive service，可检索归档记录；未执行检索。", finishReason: "stop", toolCalls: [] };
    },
  });
  const factory = new LocalRuntimeFactory({ databasePath: join(root, "runtime.db"),
    skillPackageStoreRoot: join(root, "packages"), models,
    environment: { AGENTLOOP_BUNDLED_SKILL_DIRECTORIES: skills } });
  const runtime = await factory.create({ id: "local", displayName: "Local", storageKey: "default", isDefault: true }, {
    customSkillDirectories: [], integrationEnvironment: { WEB_SEARCH_DISABLED: "1", MCP_FIXTURE_TOKEN: "fixture-secret" },
    mcpServers: [{ key: "private-source-id", displayName: "Archive service", aliases: ["private-alias"],
      transport: "http", url: "https://mcp.example.test/tools", auth: { kind: "bearer", tokenEnv: "MCP_FIXTURE_TOKEN" } }],
  }, join(root, "workspace"), join(root, "uploads"));
  t.after(async () => { await runtime.close?.(); await runtime.database.close(); });
  const run = await runtime.runs.executeConversation("owner", goal, { modelKey: "local:test" });
  assert.equal(run.status, "completed", run.errorCode ?? run.output ?? "inventory Run must complete");
  assert.equal(resolverSawInventory, true);
  assert.equal(replySawInventory, true);
  const events = await runtime.runs.events("owner", run.id);
  const snapshots = events.filter(event => event.type === "runtime.capability_snapshot.created");
  assert.ok(snapshots.some(event => (event.data.snapshot as { scope: string }).scope === "runtime_configured"));
  assert.equal(events.some(event => event.type === "tool.dispatched"), false);
  assert.deepEqual(requests, ["initialize", "notifications/initialized", "tools/list"]);
});
