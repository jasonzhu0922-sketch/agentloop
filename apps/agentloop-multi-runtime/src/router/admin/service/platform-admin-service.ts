import type { AgentCapabilityPort } from "../../../shared/agent-capability-contracts.ts";
import type { AdminRunTrackingPort } from "../ports/runs.ts";
import { parseAdminRunQuery } from "./run-tracking-service.ts";
import type { IntegrationProbeService } from "../../settings/integration-probe-service.ts";
import type { IntegrationSettingsService } from "../../settings/integration-settings-service.ts";
import type { AgentRegistry } from "../../../platform/registry.ts";
import { PlatformError } from "../../../platform/contracts.ts";
import type { Principal } from "../../identity/service.ts";
import type { AccountUserAdministrationPort } from "../ports/user-directory.ts";
import type { PlatformOperationsPort } from "../ports/operations.ts";
import type { ModelCatalogService } from "../../models/model-catalog-service.ts";
import type { RunSettingsService } from "../../settings/run-settings-service.ts";

/** Account service establishes identity. Deployment assigns administrators; the request never assigns roles. */
export async function platformAdminRequest(registry: AgentRegistry, principal: Principal, administrators: readonly { tenantId: string; userId: string }[], method: string | undefined, path: string, body?: unknown, canActivate?: (agentId: string, releaseId: string) => Promise<boolean>, accounts?: { client: AccountUserAdministrationPort; authorization?: string }, operations?: () => Promise<PlatformOperationsPort>, models?: Pick<ModelCatalogService, "adminSnapshot" | "save"> & Partial<Pick<ModelCatalogService, "images">>, runSettings?: RunSettingsService, integrations?: IntegrationSettingsService, probes?: IntegrationProbeService, runs?: AdminRunTrackingPort, capabilities?: AgentCapabilityPort, skills?: import("../../../platform/skills/skill-assets.ts").SkillAssetService): Promise<unknown> {
  if (!administrators.some(actor => actor.tenantId === principal.tenantId && actor.userId === principal.userId)) throw new PlatformError("platform_admin_required", 403);
  const pathname = new URL(path, "http://platform.local").pathname;
  if (/^\/v1\/platform\/admin\/(?:skills(?:\/|$)|skill-drafts(?:\/|$)|skill-versions(?:\/|$)|operations(?:\/|$)|agents\/[^/]+\/skill-draft(?:\/|$))/.test(pathname)) {
    if (!skills) throw new PlatformError("skill_management_not_configured", 503);
    return skills.route(method, path, body, `${principal.tenantId}/${principal.userId}`);
  }
  const capabilityMatch = pathname.match(/^\/v1\/platform\/admin\/agents\/([^/]+)\/capabilities$/);
  if (capabilityMatch) {
    if (method !== "GET") throw new PlatformError("method_not_allowed", 405);
    if (!capabilities) throw new PlatformError("agent_capabilities_unavailable", 503);
    return capabilities.detail(decodeURIComponent(capabilityMatch[1]));
  }
  if (pathname === "/v1/platform/admin/runs" || pathname.startsWith("/v1/platform/admin/runs/")) {
    if (!runs) throw new PlatformError("run_tracking_unavailable", 503);
    if (method !== "GET") throw new PlatformError("method_not_allowed", 405);
    if (pathname === "/v1/platform/admin/runs") return runs.list(parseAdminRunQuery(new URL(path, "http://platform.local")));
    const id = pathname.slice("/v1/platform/admin/runs/".length);
    if (!/^[a-zA-Z0-9_-]{1,191}$/.test(id)) throw new PlatformError("invalid_run_query", 400);
    return runs.detail(id);
  }
  if (pathname === "/v1/platform/admin/integrations/probe") {
    if (!probes) throw new PlatformError("integration_probe_not_configured", 503);
    if (method !== "POST") throw new PlatformError("method_not_allowed", 405);
    return probes.run(body);
  }
  if (pathname === "/v1/platform/admin/integrations") {
    if (!integrations) throw new PlatformError("integrations_not_configured", 503);
    if (method === "GET" || method === "POST") return {
      ...(method === "GET" ? await integrations.adminSnapshot() : await integrations.save(body, `${principal.tenantId}/${principal.userId}`)),
      probeRuntimes: await probes?.targets() ?? [],
    };
    throw new PlatformError("method_not_allowed", 405);
  }
  if (pathname === "/v1/platform/admin/run-settings") {
    if (!runSettings) throw new PlatformError("run_settings_not_configured", 503);
    if (method === "POST") await runSettings.save(body, `${principal.tenantId}/${principal.userId}`);
    else if (method !== "GET") throw new PlatformError("method_not_allowed", 405);
    return { ...await runSettings.snapshot(), ...await operations?.(), appliesTo: "new_runs_after_host_restart" };
  }
  if (pathname === "/v1/platform/admin/models/images" || pathname === "/v1/platform/admin/models/images/probe") {
    if (!models?.images) throw new PlatformError("model_catalog_not_configured", 503);
    if (method !== "POST") throw new PlatformError("method_not_allowed", 405);
    return pathname.endsWith("/probe") ? models.images.probe(body) : models.images.change(body, `${principal.tenantId}/${principal.userId}`);
  }
  if (pathname === "/v1/platform/admin/models") {
    if (!models) throw new PlatformError("model_catalog_not_configured", 503);
    if (method === "GET") return models.adminSnapshot();
    if (method === "POST") return models.save(body, `${principal.tenantId}/${principal.userId}`);
    throw new PlatformError("method_not_allowed", 405);
  }
  if (pathname === "/v1/platform/admin/users" || pathname.startsWith("/v1/platform/admin/users/")) {
    if (!accounts) throw new PlatformError("account_administration_unavailable", 503);
    return accounts.client.request(method, path, body, accounts.authorization);
  }
  const actor = `${principal.tenantId}/${principal.userId}`;
  if (method === "GET" && path === "/v1/platform/admin") {
    const active=await registry.list<{agentId:string;releaseId:string;enabled:boolean}>("active");
    return {
    integrations: integrations ? await integrations.adminSnapshot() : undefined,
    agents: await registry.list("manifest"), releases: await Promise.all(active.map(a=>registry.release(a.agentId,a.releaseId))), deployments: (await registry.list<import("../../../platform/contracts.ts").AgentDeployment>("deployment"))
      .map(({serviceTokenEnv: _secret, ...deployment})=>deployment),
    builtinAgents: await registry.builtinAgent("general-agent").then(agent => agent ? [agent] : []),
    userAgentAccess: await registry.userAgentAccess(),
    defaultAgentAccess: await registry.get<{ agentId: string; defaultAccess: boolean }>("builtin-agent", "general-agent").then(agent => agent?.defaultAccess ? [{ agentId: agent.agentId, defaultAccess: true }] : []),
    agentSettings: await Promise.all((await registry.list<import("../../../platform/contracts.ts").AgentManifest>("manifest")).map(agent => registry.agentSettings(agent.agentId))),
    authorizationOptions: await Promise.all((await registry.list<import("../../../platform/contracts.ts").AgentManifest>("manifest")).map(agent => registry.authorizationOptions(agent.agentId))),
    deploymentStates:await registry.list("deployment-state"),
    active, runtimeStates: await registry.list("runtime-state"),
    audit: (await registry.list<{ at: number }>("audit")).sort((a, b) => b.at - a.at).slice(0, 100),
    ...(operations ? await operations() : { runtimeNodes: [], observedAt: Date.now() }),
    currentUser: { userId: principal.userId, email: principal.email, displayName: principal.displayName },
    legacyGeneral: registry.legacyGeneral,
    };
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new PlatformError("invalid_admin_request", 400);
  const value = body as Record<string, unknown>;
  const text = (key: string) => { if (typeof value[key] !== "string" || !value[key]) throw new PlatformError(`invalid_${key}`, 400); return value[key] as string; };
  const only = (keys: string[]) => { if (Object.keys(value).some(key => !keys.includes(key))) throw new PlatformError("unexpected_admin_field", 400); };
  if (method === "POST" && path === "/v1/platform/admin/activate") {
    only(["agentId"]);
    const agentId = text("agentId"), releaseId = (await registry.get<{releaseId:string}>("active",agentId))?.releaseId;
    if (!releaseId) throw new PlatformError("agent_not_configured",409);
    const deployments = await registry.list<import("../../../platform/contracts.ts").AgentDeployment>("deployment");
    if (!deployments.some(d => d.agentId === agentId && d.releaseId === releaseId)) throw new PlatformError("release_has_no_deployment");
    if (!canActivate || !await canActivate(agentId, releaseId)) throw new PlatformError("release_has_no_ready_deployment");
    await registry.activate(agentId, releaseId, actor, "enable-current"); return { activated: true };
  }
  if (method === "POST" && path === "/v1/platform/admin/disable") { only(["agentId"]); await registry.disable(text("agentId"), actor); return { disabled: true }; }
  if (method === "POST" && path === "/v1/platform/admin/user-agents") {
    only(["tenantId", "userId", "agentIds", "expectedAgentIds"]);
    await registry.setUserAgents({ tenantId: text("tenantId"), userId: text("userId"), agentIds: value.agentIds as string[], ...(value.expectedAgentIds === undefined ? {} : { expectedAgentIds: value.expectedAgentIds as string[] }) }, actor);
    return { updated: true };
  }
  if (method === "POST" && path === "/v1/platform/admin/agent-settings") {
    only(["agentId", "storageDomainId", "skillNames", "suspendedSkillIds", "mcpBindings", "expectedRevision", "catalogReleaseId"]);
    await registry.saveAgentSettings({ agentId: text("agentId"), ...(value.skillNames === undefined ? {} : { skillNames: value.skillNames as string[] }), ...(value.suspendedSkillIds === undefined ? {} : { suspendedSkillIds: value.suspendedSkillIds as string[] }), ...(value.mcpBindings === undefined ? {} : { mcpBindings: value.mcpBindings as import("@zhujun/agentloop-agent").AgentMcpBinding[] }), expectedRevision: value.expectedRevision as number,
      ...(value.storageDomainId === undefined ? {} : { storageDomainId: value.storageDomainId === null ? null : text("storageDomainId") }), ...(value.catalogReleaseId === undefined ? {} : { catalogReleaseId: text("catalogReleaseId") }) }, actor);
    return { updated: true };
  }
  if (method==="POST" && path==="/v1/platform/admin/deployment-state") {
    only(["agentId","runtimeId","releaseId","storageDomainId","status"]);
    await registry.setDeploymentState({agentId:text("agentId"),runtimeId:text("runtimeId"),
      releaseId:text("releaseId"),storageDomainId:text("storageDomainId"),protocolVersion:2},text("status"),actor);
    return {updated:true};
  }
  if (method === "POST" && path === "/v1/platform/admin/runtime-state") {
    only(["runtimeId", "status"]); await registry.setRuntimeState(text("runtimeId"), text("status") as "ready" | "draining" | "offline", actor); return { updated: true };
  }
  throw new PlatformError("unknown_admin_action", 404);
}
