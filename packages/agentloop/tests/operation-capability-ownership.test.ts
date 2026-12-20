import assert from "node:assert/strict";
import test from "node:test";
import { registeredTestTools } from "./registered-runtime-tools.ts";
import { planningCapabilitiesFromTools, resolveToolNamesForCapabilities, unsatisfiedToolCapabilities } from "../src/planning/step-execution-binding.ts";
import { loadMcpToolsFromConfigWithFactory, parseMcpServersConfig } from "../src/mcp/mcp-loader.ts";
import { createRuntimeCapabilitySnapshot, createRuntimeCapabilitySnapshotFromSources } from "../src/runtime/capability-snapshot.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";
import { migrateOperationCapabilities } from "../src/mcp/operation-capability-migration.ts";

test("renamed and alternative implementations resolve from their declarations, never names or catalog membership", () => {
  const original = registeredTestTools(["computer_read_file"])[0]!;
  const tools = [{ ...original, name: "arbitrary_reader" }, { ...original, name: "second_implementation" }];
  const names = new Set(tools.map(tool => tool.name));
  assert.deepEqual(resolveToolNamesForCapabilities(["workspace_file_read"], names, tools), [...names]);
  assert.ok(planningCapabilitiesFromTools(tools).some(capability => capability.id === "workspace_file_read"));
  assert.deepEqual(resolveToolNamesForCapabilities(["external_api_call"], new Set(["api_query_search"]),
    [{ name: "api_query_search", description: "No declaration" }]), []);
  assert.deepEqual(unsatisfiedToolCapabilities(["workspace_file_read"], new Set(["computer_read_file"])), ["workspace_file_read"]);
});

test("exact MCP operation mapping and snapshot projection do not spread a server's capabilities", async () => {
  const capability = { id: "records.read", category: "read", producesEvidenceKinds: ["source_summary"] };
  const config = parseMcpServersConfig({ servers: [{ key: "source", transport: "http", url: "https://fixture.invalid/mcp",
    operationCapabilities: [{ toolName: "query", capabilities: [capability] }, { toolName: "not_discovered", capabilities: [{ id: "unloaded", category: "read" }] }] }] });
  const loaded = await loadMcpToolsFromConfigWithFactory(config, { create: async () => ({
    request: async method => method === "tools/list" ? { tools: [
      { name: "query", inputSchema: { type: "object" } }, { name: "publish", inputSchema: { type: "object" } },
    ] } : {}, close: async () => {},
  }) });
  assert.deepEqual(loaded.tools[0]!.capabilities, [capability]);
  assert.deepEqual(loaded.tools[1]!.capabilities, []);
  assert.equal(Object.hasOwn(loaded.tools[0]!.source!, "capabilities"), false);
  const candidates = planningCapabilitiesFromTools(loaded.tools).map(capability => capability.id);
  assert.ok(candidates.includes("records.read")); assert.ok(!candidates.includes("unloaded"));
  const snapshot = createRuntimeCapabilitySnapshot(loaded.tools, 1);
  assert.deepEqual(snapshot.sources[0]!.operations.find(operation => operation.label === "publish")!.capabilities, []);
  assert.equal(snapshot.sources[0]!.capabilities.some(item => item.id === "unloaded"), false);
  const configured = createRuntimeCapabilitySnapshotFromSources({ scope: "runtime_configured", capturedAt: 1,
    sources: [{ label: "Configured source", state: "load_failed", operations: [{ label: "query", description: "Not loaded", capabilities: [capability] }] }] });
  assert.equal(configured.sources[0]!.state, "load_failed");
  assert.deepEqual(planningCapabilitiesFromTools([]).map(item => item.id), ["conversation_delivery"]);
});

test("revocation removes implementation candidates and model schemas on the very next materialization", () => {
  const tools = registeredTestTools(["computer_read_file", "computer_write_file"]), registry = new ToolRegistry(tools);
  const materialize = (allowedToolNames: string[]) => registry.materialize(createCapabilityGrant({ actorUserId: "owner", runId: "run",
    depth: 0, allowedSkillIds: [], allowedToolNames }));
  const before = materialize(tools.map(tool => tool.name)), after = materialize(["computer_read_file"]);
  assert.equal(before.definitions.length, 2); assert.deepEqual(after.definitions.map(tool => tool.name), ["computer_read_file"]);
  const current = after.definitions.map(tool => registry.getTool(tool.name)!);
  assert.ok(!planningCapabilitiesFromTools(current).some(capability => capability.id === "workspace_artifact_write"));
});

test("retired configuration is rejected and one-time migration requires explicit complete operation bindings", () => {
  const capability = { id: "records.read", category: "read" };
  const old = { key: "source", transport: "http", url: "https://fixture.invalid", capabilities: [capability] };
  assert.throws(() => parseMcpServersConfig({ servers: [old] }), /retired/);
  assert.throws(() => migrateOperationCapabilities(old, undefined), /Explicit operation bindings/);
  assert.throws(() => migrateOperationCapabilities(old, []), /discard/);
  const current = migrateOperationCapabilities(old, [{ toolName: "query", capabilityIds: ["records.read"] }]);
  assert.equal(Object.hasOwn(current, "capabilities"), false);
  assert.deepEqual(parseMcpServersConfig({ servers: [current] }).servers[0]!.operationCapabilities,
    [{ toolName: "query", capabilities: [capability] }]);
  assert.throws(() => parseMcpServersConfig({ servers: [{ ...current, operationCapabilities: [...current.operationCapabilities, ...current.operationCapabilities] }] }), /duplicate operation/);
});
