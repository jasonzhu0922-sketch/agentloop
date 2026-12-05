import { IsolatedArtifactCatalog } from "./artifacts/isolated-artifact-catalog.ts";
import { platformAdminRequest } from "../platform/admin-api.ts";
import { readPlatformConfig, registerPlatformConfig } from "../platform/deployment-config.ts";
import { AgentRegistry } from "../platform/registry.ts";
import { canonicalJson, executionScope, PlatformError, type AgentDeployment } from "../platform/contracts.ts";
import { controlBinding } from "../shared/runtime-binding.ts";
import type { RuntimeDispatchEnvelope } from "../shared/contracts.ts";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { SharedFilesystemAttachmentBroker } from "./attachments/shared-filesystem-attachment-broker.ts";
import { loadMultiRuntimeConfig, toRuntimeInstance } from "../shared/config.ts";
import { ControlPlaneStore } from "./persistence/control-plane-store.ts";
import { createRouterHttpServer } from "./api/router-api.ts";
import { HttpRuntimeControl } from "./runtime-control/http-runtime-control.ts";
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
if (platformConfig) await registerPlatformConfig(registry, platformConfig);
const deployments = await registry.list<AgentDeployment>("deployment");
const store = new ControlPlaneStore(database, registry);
await store.ready();
const identityServiceUrl = process.env.IDENTITY_SERVICE_URL;
if (identityServiceUrl === undefined || identityServiceUrl.trim().length === 0) {
  await database.close();
  throw new Error("IDENTITY_SERVICE_URL is required; Router no longer owns a local account database");
}
const identity = new RemoteIdentityService(identityServiceUrl);
await identity.ready();
const artifactsCatalog = new SharedWorkspaceArtifactCatalog(database, sharedWorkspaceRoot);
await artifactsCatalog.ready();
await store.seedRuntimes(config.runtimes.map((runtime) => ({ ...toRuntimeInstance(runtime), endpoint: runtime.endpoint })));
if (platformConfig) await store.seedRuntimes(platformConfig.deployments.map(d => ({ id: d.runtimeId, endpoint: d.endpoint, profile: "general", capabilities: d.capabilities, maxConcurrentRuns: d.maxConcurrentRuns, status: "ready", activeRunCount: 0 })));
const authenticateRuntime = (runtimeId: string, authorization: string | undefined) => {
  const deployment = deployments.find(d => d.runtimeId === runtimeId);
  const token = deployment ? process.env[deployment.serviceTokenEnv] : platformConfig?.legacyGeneral === false ? undefined : runtimeDispatchToken;
  if (!token || token.length < 16 || authorization !== `Bearer ${token}`) throw new PlatformError("runtime_identity_denied", 403);
  return deployment;
};
const authorizeEnvelope = async (envelope: RuntimeDispatchEnvelope, authorization: string | undefined) => {
  if (envelope.schema !== "agentloop.runtimeDispatch/v2") throw new PlatformError("v2_binding_required", 400);
  const deployment = authenticateRuntime(envelope.binding.runtimeId, authorization);
  if (!deployment || deployment.agentId !== envelope.binding.agentId || deployment.releaseId !== envelope.binding.releaseId || deployment.storageDomainId !== envelope.binding.storageDomainId) throw new PlatformError("deployment_binding_denied", 403);
  await store.authorizeDispatch(envelope);
};
const router = new RouterService({
  store, registry,
  endpointFactory: (endpoint, assignment) => {
    const deployment = deployments.find(d => d.runtimeId === assignment?.runtimeId || (!assignment && d.endpoint === endpoint));
    const token = deployment ? process.env[deployment.serviceTokenEnv] : runtimeDispatchToken;
    if (!token) throw new PlatformError("service_identity_unavailable", 503);
    const binding = assignment?.binding ? controlBinding({ schema: "agentloop.runtimeDispatch/v2", binding: assignment.binding, assignmentId: assignment.controlAssignmentId ?? assignment.id,
      dispatchKey: assignment.controlDispatchKey ?? assignment.dispatchKey, subject: { tenantId: assignment.tenantId, userId: assignment.ownerUserId }, conversationId: assignment.conversationId }) : undefined;
    return new HttpRuntimeControl(endpoint, `Bearer ${token}`, binding);
  },
  heartbeatTtlMs: positiveInteger(process.env.RUNTIME_HEARTBEAT_TTL_MS, 15_000),
  reservationTtlMs: positiveInteger(process.env.RUNTIME_RESERVATION_TTL_MS, 30_000),
  artifactsCatalog: new IsolatedArtifactCatalog({ registry, store, root: resolve(appRoot, process.env.PLATFORM_ARTIFACT_ARCHIVE_ROOT ?? "./data/platform-artifact-archive"), legacy: artifactsCatalog,
    endpoint: assignment => {
      const deployment = deployments.find(d => d.runtimeId === assignment.runtimeId); const token = deployment ? process.env[deployment.serviceTokenEnv] : runtimeDispatchToken;
      if (!token) throw new PlatformError("service_identity_unavailable", 503);
      return new HttpRuntimeControl(assignment.runtimeEndpoint, `Bearer ${token}`, assignment.binding ? controlBinding({ schema: "agentloop.runtimeDispatch/v2", binding: assignment.binding, assignmentId: assignment.controlAssignmentId ?? assignment.id, dispatchKey: assignment.controlDispatchKey ?? assignment.dispatchKey, subject: { tenantId: assignment.tenantId, userId: assignment.ownerUserId }, conversationId: assignment.conversationId }) : undefined);
    } }),
  onDispatchFailure: (event) => process.stderr.write(`${JSON.stringify({ event: "router.dispatch_failed", ...event })}\n`),
});
// Attachment metadata is shared with every Router through the state database;
// bytes require an RWX mount when Router replicas run on different machines.
const attachments = new SharedFilesystemAttachmentBroker(database, attachmentRoot, attachmentBaseUrl);
await attachments.ready();
const server = createRouterHttpServer(router, {
  identity,
  attachments,
  runtimeAttachmentToken,
  runtimeDispatchToken,
  platformAdmin: (principal, method, path, body) => platformAdminRequest(registry, principal, JSON.parse(process.env.PLATFORM_ADMIN_SUBJECTS ?? "[]"), method, path, body, async (agentId, releaseId) => { for (const deployment of deployments.filter(d => d.agentId === agentId && d.releaseId === releaseId)) if (await store.deploymentReady(deployment.runtimeId)) return true; return false; }),
  authorizeConversation: (tenant, user, conversation, agent, bind) => bind ? store.bindUploadSession(tenant, user, conversation, agent ?? "general-agent") : store.authorizeConversation(tenant, user, conversation, agent),
  authorizeRuntime: (runtimeId, authorization, binding) => {
    const deployment = authenticateRuntime(runtimeId, authorization);
    if (deployment && canonicalJson({ ...executionScope(deployment), runtimeId: deployment.runtimeId, protocolVersion: 2 }) !== canonicalJson(binding)) throw new PlatformError("heartbeat_binding_mismatch", 403);
  },
  authorizeRuntimeDispatch: authorizeEnvelope,
  moduleAccess: async (body, authorization) => {
    const request = body as { runtimeId: string; subject: { tenantId: string; userId: string } };
    const deployment = authenticateRuntime(request.runtimeId, authorization);
    if (!deployment || !request.subject?.tenantId || !request.subject.userId) throw new PlatformError("module_subject_denied", 403);
    return await registry.moduleAccess(request.subject.tenantId, request.subject.userId, deployment);
  },
  authorizeRuntimeAttachment: async (id, authorization, header) => {
    if (!header) { if (platformConfig?.legacyGeneral === false || authorization !== `Bearer ${runtimeAttachmentToken}`) throw new PlatformError("attachment_binding_required", 403); return; }
    const envelope = JSON.parse(Buffer.from(header, "base64url").toString("utf8")) as RuntimeDispatchEnvelope;
    await authorizeEnvelope(envelope, authorization); await store.authorizeAttachment(envelope.assignmentId, id);
  },
  // Comma-separated explicit origins allow localhost and 127.0.0.1 during local development.
  ...(process.env.WEB_ORIGIN === undefined ? {} : { webOrigin: process.env.WEB_ORIGIN }),
});
server.listen(port, host, () => {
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
    void stopReconciliation().then(() => database.close()).then(() => { process.exitCode = 0; });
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
