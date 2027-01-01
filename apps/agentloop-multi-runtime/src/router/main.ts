import { registerGeneralPool } from "../platform/builtin-general.ts";
import { SkillAssetService } from "../platform/skills/skill-assets.ts";
import { ProcessSkillDeployment, type SkillHostTemplate } from "../platform/skills/process-skill-deployment.ts";
import { AgentCapabilityService } from "./admin/service/agent-capability-service.ts";
import { IntegrationProbeService } from "./settings/integration-probe-service.ts";
import { IntegrationSettingsService } from "./settings/integration-settings-service.ts";
import { RunSettingsService } from "./settings/run-settings-service.ts";
import { IsolatedArtifactCatalog } from "./artifacts/isolated-artifact-catalog.ts";
import { RunTrackingService } from "./admin/service/run-tracking-service.ts";
import { platformAdminRequest } from "./admin/service/platform-admin-service.ts";
import { AccountUserClient } from "./admin/infrastructure/account-user-client.ts";
import { ModelCatalogService, modelCatalogEncryptionKey } from "./models/model-catalog-service.ts";
import { readPlatformConfig, registerPlatformConfig } from "../platform/deployment-config.ts";
import { AgentRegistry } from "../platform/registry.ts";
import type { AgentDeployment } from "../platform/contracts.ts";
import { createRuntimeServices } from "./composition/runtime-services.ts";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { SharedFilesystemAttachmentBroker } from "./attachments/shared-filesystem-attachment-broker.ts";
import { loadMultiRuntimeConfig, toRuntimeInstance } from "../shared/config.ts";
import { ControlPlaneStore } from "./persistence/control-plane-store.ts";
import { createRouterHttpServer } from "./api/router-api.ts";
import { RouterService } from "./service/router-service.ts";
import { startAssignmentReconciler } from "./service/assignment-reconciler.ts";
import { openStateDatabase, stateDatabaseConfigFromEnvironment } from "../shared/persistence/state-database.ts";
import { migrateRouterState } from "./persistence/state-migrations.ts";
import { RemoteIdentityService } from "@zhujun/agentloop-identity";
import { SharedWorkspaceArtifactCatalog } from "./artifacts/shared-workspace-artifact-catalog.ts";

const appRoot = fileURLToPath(new URL("../..", import.meta.url));
const host = process.env.HOST ?? "127.0.0.1";
const port = integer(process.env.PORT, 8788);
const runtimeConfigPath = resolve(appRoot, process.env.RUNTIME_CONFIG_PATH ?? "./config/runtimes.json");
const attachmentBaseUrl = process.env.ATTACHMENT_BASE_URL ?? `http://${host}:${port}`;
const attachmentRoot = resolve(appRoot, process.env.ATTACHMENT_ROOT ?? "./data/attachments");
const sharedWorkspaceRoot = resolve(appRoot, process.env.WORKSPACE_ROOT ?? process.env.RUNTIME_WORKSPACE_ROOT ?? "./workspace");
const controlPlaneDatabasePath = resolve(appRoot, process.env.CONTROL_PLANE_DATABASE_PATH ?? "./data/control-plane.db");
const runtimeDispatchToken = requiredEnv("RUNTIME_DISPATCH_TOKEN");
const runtimeAttachmentToken = requiredEnv("RUNTIME_ATTACHMENT_TOKEN");
const config = await loadMultiRuntimeConfig(runtimeConfigPath);
const database = await openStateDatabase(stateDatabaseConfigFromEnvironment({
  environment: process.env,
  appRoot,
  sqliteFallbackPath: controlPlaneDatabasePath,
  environmentPrefix: "AGENTLOOP_ROUTER_STATE",
}), { schema: "router" });
await migrateRouterState(database);
const platformConfig = process.env.AGENT_PLATFORM_CONFIG_PATH ? await readPlatformConfig(resolve(appRoot, process.env.AGENT_PLATFORM_CONFIG_PATH)) : undefined;
const registry = new AgentRegistry(database, platformConfig?.legacyGeneral ?? true);
if (platformConfig) await registerPlatformConfig(registry, platformConfig, {
  localLatestReportAgent: process.env.AGENTLOOP_LOCAL_LATEST_REPORT_AGENT === "1",
});
await registry.registerBuiltinGeneral(config.runtimes.map(runtime => runtime.id));
const generalPool=await registerGeneralPool(registry,config.runtimes);
const deployments = await registry.list<AgentDeployment>("deployment");
const store = new ControlPlaneStore(database, registry);
await store.ready();
const skillAssets = new SkillAssetService(database, registry, resolve(appRoot, process.env.SKILL_ASSET_ROOT ?? "./data/skill-assets"));
const skillTemplates: SkillHostTemplate[] = JSON.parse(process.env.SKILL_DEPLOYMENT_TEMPLATES ?? "[]");
if (!Array.isArray(skillTemplates)) throw new Error("Invalid SKILL_DEPLOYMENT_TEMPLATES");
const skillDeployment = skillTemplates.length ? new ProcessSkillDeployment(skillAssets, store, deployments, appRoot, skillTemplates) : undefined;
if (skillDeployment) { await skillDeployment.initialize(); skillAssets.deployment = skillDeployment; }
const identityServiceUrl = process.env.IDENTITY_SERVICE_URL;
if (identityServiceUrl === undefined || identityServiceUrl.trim().length === 0) {
  await database.close();
  throw new Error("IDENTITY_SERVICE_URL is required; Router no longer owns a local account database");
}
const identity = new RemoteIdentityService(identityServiceUrl);
await identity.ready();
const accountUsers = process.env.ACCOUNT_ADMIN_SERVICE_TOKEN ? new AccountUserClient(identityServiceUrl, process.env.ACCOUNT_ADMIN_SERVICE_TOKEN) : undefined;
if (platformConfig && !accountUsers) throw new Error("ACCOUNT_ADMIN_SERVICE_TOKEN is required for platform user management and live account authorization");
const modelCatalog = process.env.PLATFORM_MODEL_CATALOG_ENABLED === "1" ? new ModelCatalogService(database, registry,
  await modelCatalogEncryptionKey(resolve(appRoot, process.env.PLATFORM_MODEL_KEY_PATH ?? "./data/private/model-catalog.key"), !!await registry.get("model-catalog-head", "current"))) : undefined;
if (modelCatalog && !await registry.get("model-catalog-head", "current")) await modelCatalog.seed(JSON.parse(await readFile(resolve(appRoot, process.env.LLM_PROVIDER_CONFIG_PATH ?? "./config/llm-providers.json"), "utf8")), process.env);
const integrations = new IntegrationSettingsService(database, registry,
  await modelCatalogEncryptionKey(resolve(appRoot, process.env.PLATFORM_INTEGRATION_KEY_PATH ?? "./data/private/integrations.key"), !!await registry.get("platform-integrations", "current")));
await integrations.migrateWebSearchConfiguration();
await integrations.adminSnapshot(); // Validate the persisted key before accepting traffic.
const runSettings = new RunSettingsService(database, registry, {
  assessmentMode: (process.env.AGENTLOOP_STEP_ASSESSMENT_MODE || "advisory") as "auto_approve" | "advisory",
});
await runSettings.migratePolicy();
const artifactsCatalog = new SharedWorkspaceArtifactCatalog(database, sharedWorkspaceRoot);
await artifactsCatalog.ready();
await store.seedRuntimes(config.runtimes.map((runtime) => ({ ...toRuntimeInstance(runtime), endpoint: runtime.endpoint })));
if (platformConfig) await store.seedRuntimes(platformConfig.runtimes.map(d => ({ id: d.runtimeId, endpoint: d.endpoint, profile: "general", capabilities: [...new Set(platformConfig.deployments.filter(i=>i.runtimeId===d.runtimeId).flatMap(i=>i.capabilities))], maxConcurrentRuns: d.maxConcurrentRuns, status: "ready", activeRunCount: 0 })));
const runtimeServices = createRuntimeServices({
  generalPool, deployments, environment: process.env, legacyGeneral: false,
  dispatchToken: runtimeDispatchToken, attachmentToken: runtimeAttachmentToken, store, registry,
  runSettings, integrations, models: modelCatalog, legacyRuntimeIds: [],
  ...(accountUsers ? { authorizeSubject: subject => accountUsers.assertEnabled(subject), subjectAttributes: subject => accountUsers.attributes(subject) } : {}),
});
const integrationProbes = new IntegrationProbeService(integrations, () => store.adminOperations(positiveInteger(process.env.RUNTIME_HEARTBEAT_TTL_MS, 15_000)), runtimeServices.probeIntegration);
const router = new RouterService({
  store, registry,
  endpointFactory: runtimeServices.endpoint,
  heartbeatTtlMs: positiveInteger(process.env.RUNTIME_HEARTBEAT_TTL_MS, 15_000),
  reservationTtlMs: positiveInteger(process.env.RUNTIME_RESERVATION_TTL_MS, 30_000),
  artifactsCatalog: new IsolatedArtifactCatalog({ registry, store, root: resolve(appRoot, process.env.PLATFORM_ARTIFACT_ARCHIVE_ROOT ?? "./data/platform-artifact-archive"), legacy: artifactsCatalog,
    endpoint: assignment => runtimeServices.endpoint(assignment.runtimeEndpoint, assignment),
  }),
  onDispatchFailure: (event) => process.stderr.write(`${JSON.stringify({ event: "router.dispatch_failed", ...event })}\n`),
});
// Attachment metadata is shared with every Router through the state database;
// bytes require an RWX mount when Router replicas run on different machines.
const attachments = new SharedFilesystemAttachmentBroker(database, attachmentRoot, attachmentBaseUrl);
await attachments.ready();
const administrators = JSON.parse(process.env.PLATFORM_ADMIN_SUBJECTS ?? "[]");
const server = createRouterHttpServer(router, {
  identity,
  attachments,
  runtimeAttachmentToken,
  runtimeDispatchToken,
  platformAdmin: (principal, method, path, body, authorization) => platformAdminRequest(registry, principal, administrators, method, path, body,
    async (agentId, releaseId) => { for (const deployment of deployments.filter(d => d.agentId === agentId && d.releaseId === releaseId)) if (await store.deploymentReady(deployment)) return true; return false; },
    accountUsers ? { client: accountUsers, authorization } : undefined,
    () => store.adminOperations(positiveInteger(process.env.RUNTIME_HEARTBEAT_TTL_MS, 15_000)), modelCatalog, runSettings, integrations, integrationProbes, new RunTrackingService(store, router), new AgentCapabilityService(registry, () => store.adminOperations(positiveInteger(process.env.RUNTIME_HEARTBEAT_TTL_MS, 15_000)), runtimeServices.agentCapabilities), skillAssets),
  authorizeConversation: (tenant, user, conversation, agent, bind) => bind ? store.bindUploadSession(tenant, user, conversation, agent ?? "general-agent") : store.authorizeConversation(tenant, user, conversation, agent),
  ...runtimeServices.api,
  // Comma-separated explicit origins allow localhost and 127.0.0.1 during local development.
  ...(process.env.WEB_ORIGIN === undefined ? {} : { webOrigin: process.env.WEB_ORIGIN }),
});
server.listen(port, host, () => {
  void skillDeployment?.restore().catch(() => process.stderr.write("Skill Runtime restore failed; inspect deployment operations.\n"));
  process.stdout.write(`AgentLoop multi-runtime Router listening on http://${host}:${port}; registered ${config.runtimes.length} Runtime Host(s)\n`);
});
const stopReconciliation = startAssignmentReconciler(router, {
  onError: (error) => process.stderr.write(`Assignment reconciliation failed: ${error instanceof Error ? error.message : String(error)}\n`),
});

let closing = false;
function shutdown(): void {
  if (closing) return;
  closing = true;
  server.close(() => {
    void stopReconciliation().then(() => skillDeployment?.close()).then(() => database.close()).then(() => { process.exitCode = 0; });
  });
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

function integer(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 65_535) throw new Error("PORT must be a valid TCP port");
  return parsed;
}

function positiveInteger(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 3_600_000) throw new Error("value must be a positive integer");
  return parsed;
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length < 16) throw new Error(`${name} must be set to a non-trivial shared secret`);
  return value;
}
