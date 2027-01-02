import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { readPlatformConfig } from "../src/platform/deployment-config.ts";
import { AgentRegistry } from "../src/platform/registry.ts";
import { openStateDatabase, stateDatabaseConfigFromEnvironment } from "../src/shared/persistence/state-database.ts";
import { migrateRouterState } from "../src/router/persistence/state-migrations.ts";

/** Trusted offline deployment entrypoint; never accepts registration from browser task inputs. */
const path = process.argv[2];
if (!path || process.argv.length !== 3) throw new Error("Usage: node --env-file-if-exists=.env scripts/register-platform.ts <reviewed-platform-config.json>");
const appRoot = fileURLToPath(new URL("..", import.meta.url));
const config = await readPlatformConfig(resolve(path));
const database = await openStateDatabase(stateDatabaseConfigFromEnvironment({ environment: process.env, appRoot,
  sqliteFallbackPath: resolve(appRoot, "data/control-plane.db"), environmentPrefix: "AGENTLOOP_ROUTER_STATE" }), { schema: "router" });
try {
  await migrateRouterState(database);
  const registry = new AgentRegistry(database, config.legacyGeneral);
  if (config.deployments.length || config.releases.length || config.currentReleases?.length || config.initialActive.length)
    throw new Error("Only offline directory imports are supported. Start the configured agents to load implementations.");
  for (const manifest of config.agents) await registry.registerAgent(manifest);
  await registry.audit("trusted-deployment-cli", "platform.register", "platform", {
    agents: config.agents.map(agent => agent.agentId), releases: config.releases.map(release => [release.agentId, release.releaseId]),
    runtimeIds: config.deployments.map(deployment => deployment.runtimeId),
  });
  process.stdout.write(JSON.stringify({ registeredAgents: config.agents.map(agent => agent.agentId), releases: config.releases.length,
    deployments: config.deployments.length, initialActivations: config.initialActive.length }) + "\n");
} finally { await database.close(); }
