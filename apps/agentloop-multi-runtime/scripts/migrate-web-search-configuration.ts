import { writeFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadLocalLaunchEnvironment } from "./local-launch-environment.mjs";
import { stateDatabaseConfigFromEnvironment, openStateDatabase } from "../src/shared/persistence/state-database.ts";
import { modelCatalogEncryptionKey } from "../src/router/models/model-catalog-service.ts";
import { AgentRegistry } from "../src/platform/registry.ts";
import { IntegrationSettingsService } from "../src/router/settings/integration-settings-service.ts";

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
loadLocalLaunchEnvironment(appRoot);
const args = process.argv.slice(2);
const options: Record<string, string> = {};
for (let i = 0; i < args.length; i += 2) {
  if (!["--response-json", "--expected-endpoint"].includes(args[i]) || !args[i + 1] || Object.hasOwn(options, args[i])) throw new Error("Usage: migrate-web-search-configuration.ts [--expected-endpoint URL --response-json JSON]");
  options[args[i]] = args[i + 1];
}
if (!!options["--response-json"] !== !!options["--expected-endpoint"]) throw new Error("Response override requires an exact expected endpoint");
const database = await openStateDatabase(stateDatabaseConfigFromEnvironment({ environment: process.env, appRoot,
  sqliteFallbackPath: resolve(appRoot, process.env.CONTROL_PLANE_DATABASE_PATH ?? "./data/control-plane.db"), environmentPrefix: "AGENTLOOP_ROUTER_STATE" }), { schema: "router" });
try {
  const registry = new AgentRegistry(database), stored = await registry.get<{ revision: number }>("platform-integrations", "current");
  if (!stored) { console.log(JSON.stringify({ changed: false, reason: "not_configured" })); }
  else {
    const keyPath = resolve(appRoot, process.env.PLATFORM_INTEGRATION_KEY_PATH ?? "./data/private/integrations.key");
    const key = await modelCatalogEncryptionKey(keyPath, true), settings = new IntegrationSettingsService(database, registry, key);
    const backupPath = resolve(dirname(keyPath), `web-search-pre-migration-${stored.revision}-${Date.now()}.json`);
    await mkdir(dirname(backupPath), { recursive: true, mode: 0o700 });
    // Preserve only the already-encrypted owner record; never serialize decrypted credentials.
    await writeFile(backupPath, JSON.stringify(stored) + "\n", { mode: 0o600, flag: "wx" });
    const override = options["--response-json"] ? { expectedRevision: stored.revision, expectedEndpoint: options["--expected-endpoint"],
      searchResponse: JSON.parse(options["--response-json"]) } : undefined;
    const result = await settings.migrateWebSearchConfiguration(override);
    const after = await settings.adminSnapshot();
    console.log(JSON.stringify({ ...result, beforeRevision: stored.revision, afterRevision: after.revision, backupPath,
      authKind: after.webSearch?.searchAuth.kind, endpoint: after.webSearch?.searchEndpoint }));
  }
} finally { await database.close(); }
