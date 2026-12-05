import { canonicalJson, executionScope, PlatformError, type AgentDeployment } from "../../platform/contracts.ts";
import type { AgentRegistry } from "../../platform/registry.ts";
import type { RuntimeDispatchEnvelope } from "../../shared/contracts.ts";
import { controlBinding } from "../../shared/runtime-binding.ts";
import type { RouterHttpOptions } from "../api/contracts.ts";
import type { ControlPlaneStore } from "../persistence/control-plane-store.ts";
import type { StoredAssignment } from "../ports/control-plane-contracts.ts";
import { HttpRuntimeControl } from "../runtime-control/http-runtime-control.ts";
import type { ModelCatalogService } from "../models/model-catalog-service.ts";

/** Deployment credentials belong to service composition, never user or module request state. */
export function createRuntimeServices(input: {
  deployments: readonly AgentDeployment[];
  environment: Readonly<Record<string, string | undefined>>;
  legacyGeneral: boolean;
  dispatchToken: string;
  attachmentToken: string;
  store: ControlPlaneStore;
  registry: AgentRegistry;
  authorizeSubject?: (subject: { tenantId: string; userId: string }) => Promise<void>;
  models?: Pick<ModelCatalogService, "forHost">;
  legacyRuntimeIds?: readonly string[];
}) {
  const { deployments, environment, legacyGeneral, dispatchToken, attachmentToken, store, registry } = input;
  function authenticate(runtimeId: string, authorization: string | undefined) {
    const deployment = deployments.find(d => d.runtimeId === runtimeId);
    const token = deployment ? environment[deployment.serviceTokenEnv] : legacyGeneral ? dispatchToken : undefined;
    if (!token || token.length < 16 || authorization !== `Bearer ${token}`) throw new PlatformError("runtime_identity_denied", 403);
    return deployment;
  }

  async function authorizeEnvelope(envelope: RuntimeDispatchEnvelope, authorization: string | undefined) {
    if (envelope.schema !== "agentloop.runtimeDispatch/v2") throw new PlatformError("v2_binding_required", 400);
    const deployment = authenticate(envelope.binding.runtimeId, authorization);
    if (!deployment || deployment.agentId !== envelope.binding.agentId || deployment.releaseId !== envelope.binding.releaseId || deployment.storageDomainId !== envelope.binding.storageDomainId) throw new PlatformError("deployment_binding_denied", 403);
    await store.authorizeDispatch(envelope);
    await input.authorizeSubject?.(envelope.subject);
  }

  function endpoint(endpoint: string, assignment?: StoredAssignment) {
    const deployment = deployments.find(d => assignment ? d.runtimeId === assignment.runtimeId : d.endpoint === endpoint);
    const token = deployment ? environment[deployment.serviceTokenEnv] : dispatchToken;
    if (!token) throw new PlatformError("service_identity_unavailable", 503);
    const binding = assignment?.binding ? controlBinding({
      schema: "agentloop.runtimeDispatch/v2", binding: assignment.binding,
      assignmentId: assignment.controlAssignmentId ?? assignment.id,
      dispatchKey: assignment.controlDispatchKey ?? assignment.dispatchKey,
      subject: { tenantId: assignment.tenantId, userId: assignment.ownerUserId },
      conversationId: assignment.conversationId,
    }) : undefined;
    return new HttpRuntimeControl(endpoint, `Bearer ${token}`, binding);
  }

  const api: Pick<RouterHttpOptions, "modelConfiguration" | "authorizeRuntime" | "authorizeRuntimeDispatch" | "moduleAccess" | "authorizeRuntimeAttachment"> = {
    async modelConfiguration(body, authorization) {
      const value = body as { runtimeId?: string; revision?: number; binding?: unknown };
      if (!value || typeof value.runtimeId !== "string" || Object.keys(value).some(k => !["runtimeId", "revision", "binding"].includes(k)) || value.revision !== undefined && (!Number.isSafeInteger(value.revision) || value.revision < 1)) throw new PlatformError("invalid_model_configuration_request", 400);
      const deployment = authenticate(value.runtimeId, authorization);
      if (!input.models) throw new PlatformError("model_catalog_not_configured", 503);
      if (deployment) {
        if (canonicalJson({ ...executionScope(deployment), runtimeId: deployment.runtimeId, protocolVersion: 2 }) !== canonicalJson(value.binding)) throw new PlatformError("deployment_binding_denied", 403);
        const release = await registry.release(deployment.agentId, deployment.releaseId);
        if (!release.modelCatalogRevision || value.revision !== undefined && value.revision !== release.modelCatalogRevision) throw new PlatformError("release_model_revision_required", 403);
        return input.models.forHost(release.modelCatalogRevision, deployment.modelKeys);
      }
      if (!input.legacyRuntimeIds?.includes(value.runtimeId)) throw new PlatformError("runtime_identity_denied", 403);
      return input.models.forHost(value.revision);
    },
    authorizeRuntime(runtimeId, authorization, binding) {
      const deployment = authenticate(runtimeId, authorization);
      if (deployment && canonicalJson({ ...executionScope(deployment), runtimeId: deployment.runtimeId, protocolVersion: 2 }) !== canonicalJson(binding)) throw new PlatformError("heartbeat_binding_mismatch", 403);
    },
    authorizeRuntimeDispatch: authorizeEnvelope,
    async moduleAccess(body, authorization) {
      const request = body as { runtimeId: string; subject: { tenantId: string; userId: string } };
      const deployment = authenticate(request.runtimeId, authorization);
      if (!deployment || !request.subject?.tenantId || !request.subject.userId) throw new PlatformError("module_subject_denied", 403);
      await input.authorizeSubject?.(request.subject);
      return registry.moduleAccess(request.subject.tenantId, request.subject.userId, deployment);
    },
    async authorizeRuntimeAttachment(id, authorization, header) {
      if (!header) {
        if (!legacyGeneral || authorization !== `Bearer ${attachmentToken}`) throw new PlatformError("attachment_binding_required", 403);
        return;
      }
      const envelope = JSON.parse(Buffer.from(header, "base64url").toString("utf8")) as RuntimeDispatchEnvelope;
      await authorizeEnvelope(envelope, authorization);
      await store.authorizeAttachment(envelope.assignmentId, id);
    },
  };
  return { endpoint, api };
}
