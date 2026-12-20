import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AppDatabase } from "@zhujun/agentloop";
import { LocalRuntimeConfigurationStore } from "../src/configuration/local-runtime-configuration-store.ts";
import { migrateLocalMcpOperationCapabilities } from "../scripts/migrate-mcp-operation-capabilities.mjs";

test("explicit operation migration survives Store reopen without changing authentication or retaining retired reads", async t => {
  const root = await mkdtemp(join(tmpdir(), "operation-policy-migration-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "supervisor.db"), values = new Map<string, Readonly<Record<string, string>>>();
  const secrets = { write: async (value: Readonly<Record<string, string>>) => { values.set("secret-reference", value); return "secret-reference"; },
    read: async (key: string) => values.get(key), remove: async (key: string) => { values.delete(key); }, listKeys: async () => [...values.keys()] };
  const capability = { id: "records.read", category: "read", producesEvidenceKinds: ["source_summary"] };
  let database = new AppDatabase(path), store = new LocalRuntimeConfigurationStore(database, secrets);
  await store.ready();
  const saved = await store.saveDeviceMcpServer({ displayName: "Records", key: "records", transport: "http",
    url: "https://fixture.invalid/mcp", auth: { kind: "bearer", token: "synthetic-secret" },
    operationCapabilities: [{ toolName: "query", capabilities: [capability] }] });
  const row = await database.prepare("SELECT tool_policy_json,secret_storage_key FROM local_device_mcp_servers WHERE mcp_server_id=?")
    .get<{ tool_policy_json: string; secret_storage_key: string }>(saved.id);
  const { operationCapabilities: _new, ...policy } = JSON.parse(row!.tool_policy_json);
  await database.prepare("UPDATE local_device_mcp_servers SET tool_policy_json=? WHERE mcp_server_id=?")
    .run(JSON.stringify({ ...policy, capabilities: [capability] }), saved.id);
  await assert.rejects(store.deviceMcpServers(), /mcp_operation_capability_migration_required/);
  await database.close();
  await assert.rejects(migrateLocalMcpOperationCapabilities(path, {}), /Explicit operation bindings/);
  const migrated = await migrateLocalMcpOperationCapabilities(path, { records: [{ toolName: "query", capabilityIds: [capability.id] }] });
  assert.equal(migrated.changed, 1);
  t.after(() => rm(migrated.privateBackup!, { recursive: true, force: true }));
  database = new AppDatabase(path); store = new LocalRuntimeConfigurationStore(database, secrets); await store.ready();
  t.after(() => database.close());
  const reopened = (await store.deviceMcpServers())[0]!;
  assert.deepEqual(reopened.operationCapabilities, [{ toolName: "query", capabilities: [capability] }]);
  assert.equal(Object.hasOwn(reopened, "capabilities"), false);
  assert.equal((await database.prepare("SELECT secret_storage_key FROM local_device_mcp_servers WHERE mcp_server_id=?")
    .get<{ secret_storage_key: string }>(saved.id))!.secret_storage_key, row!.secret_storage_key);
  assert.equal(values.get("secret-reference")?.token, "synthetic-secret");
  assert.deepEqual(await migrateLocalMcpOperationCapabilities(path, {}), { changed: 0 });
});
