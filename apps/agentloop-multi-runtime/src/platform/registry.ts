import { createHash, randomUUID } from "node:crypto";
import type { SqlConnection } from "@zhujun/agentloop";
import { canonicalJson, assertScope, PlatformError, LEGACY_GENERAL_SCOPE, executionScope, type AgentDeployment, type AgentExecutionScope, type AgentGrant, type AgentManifest, type AgentRelease, type AgentSummary } from "./contracts.ts";

/** Deployment registration is trusted administration, never a browser-selected module/path. */
export class AgentRegistry {
  private readonly db: SqlConnection;
  readonly legacyGeneral: boolean;
  constructor(db: SqlConnection, legacyGeneral = true) { this.db = db; this.legacyGeneral = legacyGeneral; }
  async get<T>(kind: string, id: string): Promise<T | undefined> {
    const row = await this.db.prepare("SELECT payload FROM mr_platform_records WHERE kind = ? AND id = ?").get<{ payload: string }>(kind, id);
    return row ? JSON.parse(row.payload) as T : undefined;
  }
  async list<T>(kind: string): Promise<T[]> {
    const rows = await this.db.prepare("SELECT payload FROM mr_platform_records WHERE kind = ? ORDER BY id").all<{ payload: string }>(kind);
    return rows.map(row => JSON.parse(row.payload) as T);
  }
  async put(kind: string, id: string, payload: unknown, immutable = false): Promise<void> {
    const prior = await this.get(kind, id);
    if (prior !== undefined) {
      if (immutable && canonicalJson(prior) !== canonicalJson(payload)) throw new PlatformError(`${kind}_immutable`);
      if (immutable) return;
      await this.db.prepare("UPDATE mr_platform_records SET payload = ? WHERE kind = ? AND id = ?").run(canonicalJson(payload), kind, id);
    } else await this.db.prepare("INSERT INTO mr_platform_records(kind, id, payload) VALUES (?, ?, ?)").run(kind, id, canonicalJson(payload));
  }
  async registerAgent(manifest: AgentManifest): Promise<void> {
    assertScope({ agentId: manifest.agentId, releaseId: "check", storageDomainId: "check" });
    if (manifest.schema !== "agentloop.agentManifest/v1" || !manifest.displayName || !Array.isArray(manifest.capabilities)) throw new PlatformError("invalid_manifest", 400);
    await this.put("manifest", manifest.agentId, manifest, true);
  }
  async registerRelease(release: AgentRelease): Promise<void> {
    assertScope({ ...release, storageDomainId: "check" });
    if (release.modelCatalogRevision !== undefined && (!Number.isSafeInteger(release.modelCatalogRevision) || release.modelCatalogRevision < 1)) throw new PlatformError("invalid_model_catalog_revision", 400);
    if (release.schema !== "agentloop.agentRelease/v1" || !/^[a-f0-9]{64}$/.test(release.module.sha256) || !release.module.specifier || !release.kernel || !release.skills || !release.python || !release.executionConfig || !release.modelKeys.length) throw new PlatformError("invalid_release", 400);
    if (!await this.get("manifest", release.agentId)) throw new PlatformError("unknown_agent", 404);
    await this.put("release", releaseKey(release.agentId, release.releaseId), release, true);
  }
  async registerDeployment(deployment: AgentDeployment): Promise<void> {
    assertScope(deployment);
    const release = await this.release(deployment.agentId, deployment.releaseId);
    if (deployment.protocolVersion !== 2 || !/^https?:\/\//.test(deployment.endpoint) || !/^[A-Z][A-Z0-9_]+$/.test(deployment.serviceTokenEnv) || deployment.modelKeys.some(key => !release.modelKeys.includes(key))) throw new PlatformError("invalid_deployment", 400);
        const existing = await this.list<AgentDeployment>("deployment");
    if (existing.some(d => d.runtimeId !== deployment.runtimeId && d.endpoint === deployment.endpoint)) throw new PlatformError("runtime_endpoint_reused");
    await this.put("deployment", deployment.runtimeId, deployment, true);
  }
  async release(agentId: string, releaseId: string): Promise<AgentRelease> {
    const release = await this.get<AgentRelease>("release", releaseKey(agentId, releaseId));
    if (!release) throw new PlatformError("unknown_release", 404);
    return release;
  }
  async activate(agentId: string, releaseId: string, actor: string): Promise<void> {
    await this.release(agentId, releaseId);
    await this.db.transaction(async () => {
      const before = await this.get("active", agentId);
      await this.put("active", agentId, { agentId, releaseId, enabled: true });
      await this.audit(actor, "release.activate", agentId, { before, releaseId });
    });
  }
  async disable(agentId: string, actor: string): Promise<void> {
    await this.db.transaction(async () => {
      const prior = await this.get<{ releaseId: string }>("active", agentId);
      if (!prior) throw new PlatformError("unknown_agent", 404);
      await this.put("active", agentId, { ...prior, agentId, enabled: false });
      await this.audit(actor, "agent.disable", agentId, {});
    });
  }
  async initializeGrant(grant: AgentGrant): Promise<void> {
    if (!await this.get("grant", grantKey(grant.tenantId, grant.userId, grant.agentId))) await this.grant(grant, "deployment-bootstrap");
  }
  async grant(grant: AgentGrant, actor: string): Promise<void> {
    assertScope({ ...grant, releaseId: "check" });
    if (grant.skillNames !== undefined && (!Array.isArray(grant.skillNames) || grant.skillNames.some(name => typeof name !== "string" || !name))) throw new PlatformError("invalid_skill_grant", 400);
    if (!await this.get("manifest", grant.agentId)) throw new PlatformError("unknown_agent", 404);
    await this.db.transaction(async () => {
      await this.put("grant", grantKey(grant.tenantId, grant.userId, grant.agentId), grant);
      await this.audit(actor, "grant.update", grant.agentId, { tenantId: grant.tenantId, userId: grant.userId, enabled: grant.enabled, storageDomainId: grant.storageDomainId, skillNames: grant.skillNames ?? [] });
    });
  }
  async authorize(tenantId: string, userId: string, scope: AgentExecutionScope): Promise<void> {
    if (this.legacyGeneral && canonicalJson(executionScope(scope)) === canonicalJson(LEGACY_GENERAL_SCOPE) && !await this.get("manifest", "general-agent")) return;
    const active = await this.get<{ releaseId: string; enabled: boolean }>("active", scope.agentId);
    const grant = await this.get<AgentGrant>("grant", grantKey(tenantId, userId, scope.agentId));
    if (!active?.enabled || !grant?.enabled || grant.storageDomainId !== scope.storageDomainId) throw new PlatformError("agent_not_authorized", 403);
    await this.release(scope.agentId, scope.releaseId); // Existing sessions may retain a prior immutable Release.
  }
  async moduleAccess(tenantId: string, userId: string, scope: AgentExecutionScope): Promise<{ skillNames: readonly string[] }> {
    await this.authorize(tenantId, userId, scope);
    const grant = await this.get<AgentGrant>("grant", grantKey(tenantId, userId, scope.agentId));
    return { skillNames: grant?.skillNames ?? [] };
  }

  async resolve(tenantId: string, userId: string, agentId: string): Promise<AgentExecutionScope> {
    if (agentId === "general-agent" && this.legacyGeneral && !await this.get("active", agentId)) return LEGACY_GENERAL_SCOPE;
    const active = await this.get<{ releaseId: string; enabled: boolean }>("active", agentId);
    const grant = await this.get<AgentGrant>("grant", grantKey(tenantId, userId, agentId));
    if (!active) throw new PlatformError("unknown_agent", 404);
    const scope = { agentId, releaseId: active.releaseId, storageDomainId: grant?.storageDomainId ?? "denied" };
    await this.authorize(tenantId, userId, scope);
    return scope;
  }
  async agents(tenantId: string, userId: string): Promise<AgentSummary[]> {
    const result: AgentSummary[] = [];
    for (const manifest of await this.list<AgentManifest>("manifest")) {
      try { const scope = await this.resolve(tenantId, userId, manifest.agentId); result.push({ ...manifest, activeReleaseId: scope.releaseId }); } catch { /* no unauthorized metadata */ }
    }
    if (this.legacyGeneral && !await this.get("manifest", "general-agent")) result.push({ schema: "agentloop.agentManifest/v1", agentId: "general-agent", displayName: "通用助手", description: "处理写作、资料整理与日常工作。", capabilities: [], activeReleaseId: LEGACY_GENERAL_SCOPE.releaseId });
    return result;
  }
  async setRuntimeState(runtimeId: string, status: "ready" | "draining" | "offline", actor: string): Promise<void> {
    if (!await this.get("deployment", runtimeId)) throw new PlatformError("unknown_runtime", 404);
    if (!["ready", "draining", "offline"].includes(status)) throw new PlatformError("invalid_runtime_status", 400);
    await this.db.transaction(async () => { await this.put("runtime-state", runtimeId, { runtimeId, status }); await this.audit(actor, "runtime.state", runtimeId, { runtimeId, status }); });
  }

  async audit(actor: string, action: string, agentId: string, detail: unknown): Promise<void> {
    await this.put("audit", `${Date.now()}-${randomUUID()}`, { actor, action, agentId, detail, at: Date.now() });
  }
}
function releaseKey(agentId: string, releaseId: string): string { return createHash("sha256").update(canonicalJson([agentId, releaseId])).digest("hex"); }
function grantKey(tenant: string, user: string, agent: string): string { return createHash("sha256").update(canonicalJson([tenant, user, agent])).digest("hex"); }

export async function installPlatformSchema(db: SqlConnection): Promise<void> {
  const key = db.dialect === "tidb" ? "VARCHAR(191)" : "TEXT";
  const payload = db.dialect === "tidb" ? "LONGTEXT" : "TEXT";
  await db.exec(`CREATE TABLE IF NOT EXISTS mr_platform_records (kind ${key} NOT NULL, id ${key} NOT NULL, payload ${payload} NOT NULL, PRIMARY KEY(kind,id));
    CREATE TABLE IF NOT EXISTS mr_platform_task_bindings (task_id ${key} PRIMARY KEY REFERENCES mr_tasks(id) ON DELETE CASCADE, scope_json ${payload} NOT NULL, request_hash ${key} NOT NULL);
    CREATE TABLE IF NOT EXISTS mr_platform_assignment_bindings (assignment_id ${key} PRIMARY KEY REFERENCES mr_assignments(id) ON DELETE CASCADE, binding_json ${payload} NOT NULL, endpoint ${payload} NOT NULL);
    CREATE TABLE IF NOT EXISTS mr_platform_sessions (tenant_id ${key} NOT NULL, owner_user_id ${key} NOT NULL, conversation_id ${key} NOT NULL, scope_json ${payload} NOT NULL, PRIMARY KEY(tenant_id,owner_user_id,conversation_id));`);
}
