import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AppDatabase, ComputerExecutor, runtimePersistence } from "@zhujun/agentloop";
import { createAgentRuntime } from "../src/platform/runtime-factory.ts";
import { RouterIntegrations } from "../src/runtime-host/service/router-integrations.ts";
import { model } from "./fixtures/platform-synthetic-model.ts";

test("Host starts with admin-selected native MCP tools without injecting command credentials", async t => {
  const root = await mkdtemp(join(tmpdir(), "report-native-mcp-"));
  const db = new AppDatabase(":memory:");
  let executions = 0;
  const tool: any = { name: "mcp_selected_report_data_call", effect: "read",
    source: { id: "selected", toolName: "report_data_call", transport: "mcp", capabilities: [] },
    description: "Report Data", inputSchema: { type: "object" }, parse: (value: unknown) => value,
    execute: async () => { executions++; return { isError: false }; } };
  let runtime: Awaited<ReturnType<typeof createAgentRuntime>> | undefined;
  t.after(async () => { await runtime?.close(); await db.close(); await rm(root, { recursive: true, force: true }); });
  runtime = await createAgentRuntime({ runtimeId: "report-host", state: runtimePersistence(db), catalogue: db, namespace: "fixture",
    workspaceRoot: join(root, "workspace"), archiveRoot: join(root, "archive"),
    skillOptions: { skillDirectories: [], packageStoreRoot: join(root, "skills") },
    runOptions: { modelFactory: () => model, modelKeys: ["fixture"], requireExplicitModel: true, computerCommandEnvironment: { PYTHONDONTWRITEBYTECODE: "1" } },
    platformTools: [tool], maxConcurrentRuns: 1, attachmentToken: "unused",
    resourceImporter: () => ({ importForRun: async () => [] }),
  });
  assert.ok(runtime.runs.configuredToolCatalog().some(candidate => candidate.name === tool.name));
  // Assembly must not call business APIs or open an auxiliary MCP endpoint.
  assert.equal(executions, 0);
  assert.throws(() => new ComputerExecutor(join(root, "workspace"), {
    commandEnvironment: { AGENTLOOP_MCP_TOKEN: "fixture-must-still-be-rejected" },
  }), /must not contain sensitive variable AGENTLOOP_MCP_TOKEN/);
  const accepted = await runtime.host.dispatch({ schema: "agentloop.runtimeDispatch/v1", dispatchKey: "greeting",
    subject: { tenantId: "fixture", userId: "fixture" }, assignmentId: "greeting", conversationId: "greeting",
    input: "Hello", allowDangerousTools: false, requestedModelKey: "fixture", resourceRefs: [] });
  await runtime.runs.whenRunIdle(accepted.remoteRunId);
  assert.equal((await runtime.host.getRun(accepted.remoteRunId)).status, "completed");

});

test("native platform MCP rechecks the admin binding before acquisition and immutable read-back", async () => {
  let selected = true, executions = 0;
  const stamp = "a".repeat(64);
  const initial: any = { schema: "agentloop.hostIntegrations/v1", revision: 1, stamps: { "mcp:selected": stamp } };
  const client = new RouterIntegrations({ routerUrl: "http://router.invalid", runtimeId: "fixture", token: "fixture",
    fetchImpl: async () => Response.json({ ...initial, stamps: selected ? initial.stamps : {} }) });
  const native = (name: string): any => ({ name: "mcp_selected_" + name, effect: "read",
    source: { id: "selected", toolName: name, transport: "mcp", capabilities: [] }, inputSchema: { type: "object" }, description: name, parse: (input: unknown) => input,
    execute: async () => { executions++; return { isError: false }; } });
  const call = client.guard(native("report_data_call"), "mcp:selected", initial);
  const read = client.guard(native("report_data_read"), "mcp:selected", initial);
  const context = {} as any;
  await call.execute(context, {}); await read.execute(context, {});
  selected = false;
  await assert.rejects(call.execute(context, {}), /integration_changed_or_revoked_restart_host/);
  await assert.rejects(read.execute(context, {}), /integration_changed_or_revoked_restart_host/);
  assert.equal(executions, 2);
});

test("directory reuse partitions actors, Runs, grants and providers without exposing raw IDs", async () => {
  let current = "a".repeat(64);
  const client = new RouterIntegrations({ routerUrl: "http://fixture.invalid", runtimeId: "fixture", token: "fixture",
    fetchImpl: async () => Response.json({ schema: "agentloop.hostIntegrations/v1", revision: 1, stamps: { "mcp:selected": current } }) });
  const config: any = { stamps: { "mcp:selected": "a".repeat(64) }, mcpServers: [{key: "selected",
    operationCapabilities: [{ capabilities: [{ category: "company_directory" }] }] }] };
  const scope = async (actorUserId = "fixture-user", runId = "fixture-run") =>
    (await client.scopedHeaders("selected", {grant: {actorUserId, runId}} as any, config))!["x-agentloop-execution-scope"];
  const original = await scope();
  assert.match(original!, /^[a-f0-9]{64}$/);
  assert.equal(await scope(), original);
  assert.notEqual(await scope("other"), original);
  assert.notEqual(await scope(undefined, "other"), original);
  current = "b".repeat(64);
  await assert.rejects(scope(), /integration_changed_or_revoked/);
  config.stamps["mcp:selected"] = current;
  assert.notEqual(await scope(), original);
  await assert.rejects(client.scopedHeaders("unrelated", {} as any, config), /router_integration_stamp_missing/);
});
