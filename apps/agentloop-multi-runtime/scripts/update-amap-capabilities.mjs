// Run from apps/agentloop-multi-runtime. Default mode previews the catalog update.
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseMcpServersConfig } from "@zhujun/agentloop";
import { PgConnection } from "../../../packages/agentloop/src/storage/pg-connection.ts";
import { AgentRegistry } from "../src/platform/registry.ts";
import { IntegrationSettingsService } from "../src/router/settings/integration-settings-service.ts";
import { loadLocalLaunchEnvironment } from "./local-launch-environment.mjs";

const [serverKey, ...flags] = process.argv.slice(2);
if (!serverKey || serverKey.startsWith("-") || flags.some(flag => flag !== "--apply")) {
  throw new Error("Usage: node scripts/update-amap-capabilities.mjs <server-key> [--apply]");
}
loadLocalLaunchEnvironment(process.cwd());
const template = parseMcpServersConfig(JSON.parse(await readFile(new URL("../config/mcp-servers.example.json", import.meta.url), "utf8")))
  .servers.find(server => server.key === "amap-maps");
const desired = new Map(template.operationCapabilities.map(operation => [operation.toolName, operation.capabilities[0]]));
const coarseIds = new Set(["spatial_planning.route", "spatial_planning.navigation"]);
const sql = await PgConnection.create(process.env.AGENTLOOP_ROUTER_STATE_DATABASE_URL);
try {
  const keyPath = resolve(process.env.PLATFORM_INTEGRATION_KEY_PATH ?? "data/private/integrations.key");
  const service = new IntegrationSettingsService(sql, new AgentRegistry(sql), await readFile(keyPath));
  const current = await service.adminSnapshot();
  const server = current.mcpServers.find(server => server.key === serverKey);
  if (!server || new URL(server.url).hostname !== new URL(template.url).hostname || !server.operationCapabilities?.length) {
    throw new Error("Expected a registered Amap MCP service with operation capability declarations");
  }
  const next = server.operationCapabilities.map(operation => {
    const capability = desired.get(operation.toolName);
    if (!capability && operation.capabilities.some(item => coarseIds.has(item.id))) {
      throw new Error(`Review the unrecognized Amap operation ${operation.toolName} before changing the catalog`);
    }
    if (!capability || !operation.capabilities.some(item => coarseIds.has(item.id))) return operation;
    return { ...operation, capabilities: [...operation.capabilities.filter(item => !coarseIds.has(item.id) && item.id !== capability.id), capability] };
  });
  const changed = !isDeepStrictEqual(next, server.operationCapabilities);
  console.log(JSON.stringify({ server: server.key, revision: current.revision, changed,
    operationCapabilities: next.map(operation => [operation.toolName, operation.capabilities.map(item => item.id)]) }));
  if (changed && flags.includes("--apply")) {
    const active = await sql.prepare("SELECT count(*) AS count FROM mr_assignments WHERE status IN ('reserved', 'accepted', 'unknown')").get();
    if (Number(active.count) > 0) throw new Error("Wait until Multi Runtime has no active or unresolved assignments");
    const mcpServers = current.mcpServers.map(({ credentialConfigured, ...entry }) =>
      entry.key === server.key ? { ...entry, operationCapabilities: next } : entry);
    const saved = await service.save({ expectedRevision: current.revision, mcpServers }, "amap-operation-capabilities");
    const updated = saved.mcpServers.find(entry => entry.key === server.key);
    if (!isDeepStrictEqual(updated?.operationCapabilities, next) || updated.credentialConfigured !== server.credentialConfigured) {
      throw new Error("Saved Amap registration verification failed");
    }
    console.log(JSON.stringify({ appliedRevision: saved.revision, hostRestartRequired: true }));
  }
} finally {
  await sql.close();
}
