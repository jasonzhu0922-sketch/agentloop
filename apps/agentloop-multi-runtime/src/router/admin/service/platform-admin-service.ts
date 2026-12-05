import type { AgentRegistry } from "../../../platform/registry.ts";
import { PlatformError } from "../../../platform/contracts.ts";
import type { Principal } from "../../identity/service.ts";
import type { AccountUserAdministrationPort } from "../ports/user-directory.ts";
import type { PlatformOperationsPort } from "../ports/operations.ts";
import type { ModelCatalogService } from "../../models/model-catalog-service.ts";

/** Account service establishes identity. Deployment assigns administrators; the request never assigns roles. */
export async function platformAdminRequest(registry: AgentRegistry, principal: Principal, administrators: readonly { tenantId: string; userId: string }[], method: string | undefined, path: string, body?: unknown, canActivate?: (agentId: string, releaseId: string) => Promise<boolean>, accounts?: { client: AccountUserAdministrationPort; authorization?: string }, operations?: () => Promise<PlatformOperationsPort>, models?: Pick<ModelCatalogService, "adminSnapshot" | "save">): Promise<unknown> {
  if (!administrators.some(actor => actor.tenantId === principal.tenantId && actor.userId === principal.userId)) throw new PlatformError("platform_admin_required", 403);
  const pathname = new URL(path, "http://platform.local").pathname;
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
  if (method === "GET" && path === "/v1/platform/admin") return {
    agents: await registry.list("manifest"), releases: await registry.list("release"), deployments: await registry.list("deployment"),
    active: await registry.list("active"), grants: await registry.list("grant"), runtimeStates: await registry.list("runtime-state"),
    audit: (await registry.list<{ at: number }>("audit")).sort((a, b) => b.at - a.at).slice(0, 100),
    ...(operations ? await operations() : { runtimeNodes: [], observedAt: Date.now() }),
    currentUser: { userId: principal.userId, email: principal.email, displayName: principal.displayName },
    legacyGeneral: registry.legacyGeneral,
  };
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new PlatformError("invalid_admin_request", 400);
  const value = body as Record<string, unknown>;
  const text = (key: string) => { if (typeof value[key] !== "string" || !value[key]) throw new PlatformError(`invalid_${key}`, 400); return value[key] as string; };
  const only = (keys: string[]) => { if (Object.keys(value).some(key => !keys.includes(key))) throw new PlatformError("unexpected_admin_field", 400); };
  if (method === "POST" && path === "/v1/platform/admin/activate") {
    only(["agentId", "releaseId"]);
    const agentId = text("agentId"), releaseId = text("releaseId");
    const deployments = await registry.list<import("../../../platform/contracts.ts").AgentDeployment>("deployment");
    if (!deployments.some(d => d.agentId === agentId && d.releaseId === releaseId)) throw new PlatformError("release_has_no_deployment");
    if (!canActivate || !await canActivate(agentId, releaseId)) throw new PlatformError("release_has_no_ready_deployment");
    await registry.activate(agentId, releaseId, actor); return { activated: true };
  }
  if (method === "POST" && path === "/v1/platform/admin/disable") { only(["agentId"]); await registry.disable(text("agentId"), actor); return { disabled: true }; }
  if (method === "POST" && path === "/v1/platform/admin/grant") {
    only(["tenantId", "userId", "agentId", "storageDomainId", "enabled", "skillNames"]);
    if (typeof value.enabled !== "boolean") throw new PlatformError("invalid_enabled", 400);
    await registry.grant({ tenantId: text("tenantId"), userId: text("userId"), agentId: text("agentId"), storageDomainId: text("storageDomainId"), enabled: value.enabled, ...(value.skillNames === undefined ? {} : { skillNames: value.skillNames as string[] }) }, actor);
    return { updated: true };
  }
  if (method === "POST" && path === "/v1/platform/admin/runtime-state") {
    only(["runtimeId", "status"]); await registry.setRuntimeState(text("runtimeId"), text("status") as "ready" | "draining" | "offline", actor); return { updated: true };
  }
  throw new PlatformError("unknown_admin_action", 404);
}
