import {deploymentFingerprint} from "../../platform/release-policy.ts";
import type { AdminRuntimeNode } from "../admin/ports/operations.ts";
import type { IntegrationProbePayload, IntegrationProbeResult } from "../../shared/integration-probe-contracts.ts";
import type { IntegrationSettingsService } from "../settings/integration-settings-service.ts";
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
  generalPool?:readonly import("../../platform/deployment-config.ts").HostEntry[];
  environment: Readonly<Record<string, string | undefined>>;
  legacyGeneral: boolean;
  dispatchToken: string;
  attachmentToken: string;
  store: ControlPlaneStore;
  registry: AgentRegistry;
  authorizeSubject?: (subject: { tenantId: string; userId: string }) => Promise<void>;
  subjectAttributes?: (subject: { tenantId: string; userId: string }) => Promise<{ userNumber?: string; email?: string }>;
  models?: Pick<ModelCatalogService, "forHost"> & Partial<Pick<ModelCatalogService, "images">>;
  legacyRuntimeIds?: readonly string[];
  integrations?: IntegrationSettingsService;
  runSettings?: { snapshot(): Promise<unknown> };
}) {
  const { deployments, environment, legacyGeneral, dispatchToken, attachmentToken, store, registry } = input;
  function authenticate(runtimeId: string, authorization: string | undefined, binding?:unknown) {
    const candidates = deployments.filter(d=>d.runtimeId===runtimeId);
    const deployment = binding===undefined ? candidates[0] : candidates.find(d=>
      canonicalJson({...executionScope(d),runtimeId,protocolVersion:2})===canonicalJson(binding));
    if (!deployment && (candidates.length || binding!==undefined || !input.legacyRuntimeIds?.includes(runtimeId)))
      throw new PlatformError("deployment_binding_denied",403);
    const token = deployment ? environment[deployment.serviceTokenEnv] : legacyGeneral ? dispatchToken : undefined;
    if (!token || token.length < 16 || authorization !== `Bearer ${token}`) throw new PlatformError("runtime_identity_denied", 403);
    return deployment;
  }

  async function authorizeEnvelope(envelope: RuntimeDispatchEnvelope, authorization: string | undefined) {
    if (envelope.schema !== "agentloop.runtimeDispatch/v2") throw new PlatformError("v2_binding_required", 400);
    const deployment = authenticate(envelope.binding.runtimeId, authorization, envelope.binding);
    if (!deployment || deployment.agentId !== envelope.binding.agentId || deployment.releaseId !== envelope.binding.releaseId || deployment.storageDomainId !== envelope.binding.storageDomainId) throw new PlatformError("deployment_binding_denied", 403);
    await store.authorizeDispatch(envelope);
    await input.authorizeSubject?.(envelope.subject);
  }

  function endpoint(endpoint: string, assignment?: StoredAssignment) {
    const deployment = deployments.find(d => d.endpoint === endpoint && (!assignment || d.runtimeId === assignment.runtimeId &&
      (!assignment.binding || canonicalJson({ ...executionScope(d),runtimeId:d.runtimeId,protocolVersion:2 }) === canonicalJson(assignment.binding))));
    if (assignment?.binding && !deployment || assignment && !assignment.binding && deployments.some(d=>d.runtimeId===assignment.runtimeId))
      throw new PlatformError("deployment_binding_denied",403);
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

  const api: Pick<RouterHttpOptions, "builtinDeployment" | "registerRuntimeSkills" | "integrationConfiguration" | "runSettingsConfiguration" | "modelConfiguration" | "authorizeRuntime" | "authorizeRuntimeDispatch" | "moduleAccess" | "authorizeRuntimeAttachment"> = {
    builtinDeployment(runtimeId,authorization){
      const entry=input.generalPool?.find(item=>item.deployment.runtimeId===runtimeId);
      if(!entry) throw new PlatformError("builtin_deployment_unregistered",403);
      authenticate(runtimeId,authorization,{...executionScope(entry.deployment),runtimeId,protocolVersion:2});
      return entry;
    },
    async registerRuntimeSkills(body, authorization) {
      const value = body as { runtimeId?: string; binding?: unknown; skills?: unknown };
      if (!value || typeof value.runtimeId !== "string" || Object.keys(value).some(key => !["runtimeId", "binding", "skills"].includes(key))) throw new PlatformError("invalid_skill_catalog_request", 400);
      const deployment = authenticate(value.runtimeId, authorization,value.binding);
      if (!deployment || canonicalJson({ ...executionScope(deployment), runtimeId: deployment.runtimeId, protocolVersion: 2 }) !== canonicalJson(value.binding)) throw new PlatformError("deployment_binding_denied", 403);
      await registry.registerRuntimeSkills({ ...executionScope(deployment), runtimeId: deployment.runtimeId, protocolVersion: 2 }, value.skills);
      return { updated: true };
    },
    async integrationConfiguration(body, authorization) {
      const value = body as { runtimeId: string; binding?: unknown; accessOnly?: boolean; capabilities?: string[]; execution?: { dispatch: RuntimeDispatchEnvelope; serverKey: string; stamp: string } };
      if (!value || typeof value.runtimeId !== "string" || Object.keys(value).some(key => !["runtimeId", "binding", "accessOnly", "capabilities", "execution"].includes(key)) || value.accessOnly !== undefined && typeof value.accessOnly !== "boolean" || value.capabilities !== undefined && (!Array.isArray(value.capabilities) || value.capabilities.length > 16 || value.capabilities.some(cap => typeof cap !== "string"))) throw new PlatformError("invalid_integration_request", 400);
      const deployment = authenticate(value.runtimeId, authorization,value.binding);
      if (deployment ? canonicalJson({ ...executionScope(deployment), runtimeId: deployment.runtimeId, protocolVersion: 2 }) !== canonicalJson(value.binding)
        : !input.legacyRuntimeIds?.includes(value.runtimeId)) throw new PlatformError("deployment_binding_denied", 403);
      if (!input.integrations) throw new PlatformError("integrations_not_configured", 503);
      const agentId = deployment?.agentId ?? "general-agent";
      const current = await input.integrations.forHost(agentId, value.accessOnly, value.capabilities?.includes("mcp-request-headers-v1"), value.capabilities?.includes("search-http-configuration-v2"));
      if (value.execution !== undefined) {
        const execution = value.execution;
        if (!execution || typeof execution.serverKey !== "string" || typeof execution.stamp !== "string" || !execution.dispatch || execution.dispatch.binding?.runtimeId !== value.runtimeId || canonicalJson(execution.dispatch.binding)!==canonicalJson(value.binding)) throw new PlatformError("invalid_integration_execution", 400);
        await authorizeEnvelope(execution.dispatch, authorization);
        if (current.stamps["mcp:" + execution.serverKey] !== execution.stamp) throw new PlatformError("integration_changed_or_revoked_restart_host",403);
        const executionHeaders = await input.integrations.executionHeaders(agentId, execution.serverKey, execution.stamp,
          { userId: execution.dispatch.subject.userId }, input.subjectAttributes?.bind(undefined,execution.dispatch.subject));
        return { ...current, executionHeaders };
      }
      return current;
    },
    async runSettingsConfiguration(body, authorization) {
      const value = body as { runtimeId: string; binding?: unknown; fingerprint?:string };
      if (!value || typeof value.runtimeId !== "string" || Object.keys(value).some(key => !["runtimeId", "binding", "fingerprint"].includes(key))) throw new PlatformError("invalid_run_settings_request", 400);
      const deployment = authenticate(value.runtimeId, authorization,value.binding);
      if (deployment ? canonicalJson({ ...executionScope(deployment), runtimeId: deployment.runtimeId, protocolVersion: 2 }) !== canonicalJson(value.binding)
        : !input.legacyRuntimeIds?.includes(value.runtimeId)) throw new PlatformError("deployment_binding_denied", 403);
      if (deployment && value.fingerprint!==deploymentFingerprint({deployment,release:await registry.release(deployment.agentId,deployment.releaseId)}))
        throw new PlatformError("deployment_build_mismatch",403);
      if (!input.runSettings) throw new PlatformError("run_settings_not_configured", 503);
      return input.runSettings.snapshot();
    },
    async modelConfiguration(body, authorization) {
      const value = body as { runtimeId?: string; revision?: number; binding?: unknown; imageJobs?: true; imageExecution?: RuntimeDispatchEnvelope };
      if (!value || typeof value.runtimeId !== "string" ||
        Object.keys(value).some(k => !["runtimeId", "revision", "binding", "imageExecution", "imageJobs"].includes(k)) ||
        value.imageJobs !== undefined && (value.imageJobs !== true || !value.imageExecution) ||
        value.revision !== undefined && (!Number.isSafeInteger(value.revision) || value.revision < 1))
        throw new PlatformError("invalid_model_configuration_request", 400);
      const deployment = authenticate(value.runtimeId, authorization, value.binding);
      if (!input.models) throw new PlatformError("model_catalog_not_configured", 503);
      if (value.imageExecution !== undefined) {
        if (!deployment?.capabilities.includes("image") || !input.models.images || value.revision !== undefined
          || value.imageExecution?.binding?.runtimeId !== value.runtimeId || canonicalJson(value.imageExecution.binding) !== canonicalJson(value.binding))
          throw new PlatformError("image_execution_denied", 403);
        await authorizeEnvelope(value.imageExecution, authorization);
        const image = await input.models.images.forExecution(deployment.agentId);
        if (image.protocol === "seektoken-jobs" && value.imageJobs !== true)
          throw new PlatformError("image_jobs_host_upgrade_required", 409);
        return image;
      }
      if (deployment) {
        if (canonicalJson({ ...executionScope(deployment), runtimeId: deployment.runtimeId, protocolVersion: 2 }) !== canonicalJson(value.binding)) throw new PlatformError("deployment_binding_denied", 403);
        const config = await input.models.forHost(value.revision);
        if (deployment.capabilities.includes("image") && input.models.images && !value.revision)
          return { ...config, imageEnabled: await input.models.images.enabled(deployment.agentId) };
        return config;
      }
      if (!input.legacyRuntimeIds?.includes(value.runtimeId)) throw new PlatformError("runtime_identity_denied", 403);
      return input.models.forHost(value.revision);
    },
    authorizeRuntime(runtimeId, authorization, instances) {
      const deployment=authenticate(runtimeId,authorization);
      if (deployment && !Array.isArray(instances)) throw new PlatformError("heartbeat_binding_mismatch",403);
      if(Array.isArray(instances)) for(const item of instances) authenticate(runtimeId,authorization,item.binding);
    },
    authorizeRuntimeDispatch: authorizeEnvelope,
    async moduleAccess(body, authorization) {
      const request = body as { runtimeId: string; binding?:unknown; subject: { tenantId: string; userId: string } };
      const deployment = authenticate(request.runtimeId, authorization,request.binding);
      if (!request.binding) throw new PlatformError("module_binding_required",403);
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
  async function probeIntegration(node: AdminRuntimeNode, payload: IntegrationProbePayload): Promise<IntegrationProbeResult> {
    // The probe exercises the node network, never an arbitrary assistant's service binding.
    const candidates=deployments.filter(d=>d.runtimeId===node.id);
    const deployment=candidates[0];
    if(candidates.some(d=>d.serviceTokenEnv!==deployment.serviceTokenEnv || d.endpoint!==deployment.endpoint))
      throw new PlatformError("runtime_identity_conflict",403);
    if (!deployment && (!legacyGeneral || !input.legacyRuntimeIds?.includes(node.id))) throw new PlatformError("runtime_identity_denied", 403);
    const token = deployment ? environment[deployment.serviceTokenEnv] : dispatchToken;
    if (!token || token.length < 16) throw new PlatformError("service_identity_unavailable", 503);
    const response = await fetch(new URL("/v1/integration-probes", deployment?.endpoint ?? node.endpoint), {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(35000),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ ...(deployment && candidates.length===1 ? { binding: { ...executionScope(deployment), runtimeId: deployment.runtimeId, protocolVersion: 2 } } : {}), probe: payload }),
    });
    if (response.status === 404) throw new Error("Runtime Host 尚未支持连接测试，请升级该实例。");
    if (!response.ok) throw new Error(`Runtime Host 测试请求失败：HTTP ${response.status}`);
    const text = await response.text(); if (text.length > 64000) throw new Error("integration_probe_response_oversize");
    return JSON.parse(text) as IntegrationProbeResult;
  }
  async function agentCapabilities(node: AdminRuntimeNode, target?: AgentDeployment): Promise<unknown> {
    const candidates=deployments.filter(d=>d.runtimeId===node.id);
    const deployment=target ? candidates.find(d=>canonicalJson(executionScope(d))===canonicalJson(executionScope(target))) : candidates.length===1 ? candidates[0] : undefined;
    if (candidates.length && !deployment) throw new PlatformError("deployment_binding_required",403);
    if (!deployment && (!legacyGeneral || !input.legacyRuntimeIds?.includes(node.id))) throw new PlatformError("runtime_identity_denied", 403);
    const token = deployment ? environment[deployment.serviceTokenEnv] : dispatchToken;
    if (!token || token.length < 16) throw new PlatformError("service_identity_unavailable", 503);
    const response = await fetch(new URL("/v1/agent-capabilities", deployment?.endpoint ?? node.endpoint), {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(deployment ? { binding: { ...executionScope(deployment), runtimeId: deployment.runtimeId, protocolVersion: 2 } } : {}),
    });
    if (!response.ok) throw new Error("agent_capabilities_unavailable");
    // Bound the streamed response before buffering, including on Hosts running an older protocol.
    let size = 0; const chunks: Uint8Array[] = [];
    if (!response.body) throw new Error("agent_capabilities_unavailable");
    for await (const chunk of response.body) { size += chunk.byteLength; if (size > 4_000_000) throw new Error("agent_capabilities_oversize"); chunks.push(chunk); }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }
  return { endpoint, api, probeIntegration, agentCapabilities };
}
