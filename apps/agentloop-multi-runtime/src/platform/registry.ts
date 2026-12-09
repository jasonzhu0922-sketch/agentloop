import { createHash, randomUUID } from "node:crypto";
import type { SqlConnection } from "@zhujun/agentloop";
import type { BuiltinAgentRegistration } from "./contracts.ts";
import { canonicalJson, assertScope, PlatformError, LEGACY_GENERAL_SCOPE, executionScope, type AgentDeployment, type AgentExecutionScope, type AgentGrant, type AgentManifest, type AgentRelease, type AgentSummary, type AgentAuthorizationOptions, type AgentSkillSummary, type AgentExecutionBinding, type AgentSettings, type UserAgentAccess } from "./contracts.ts";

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
    if (release.defaultStorageDomainId !== undefined) assertScope({ ...release, storageDomainId: release.defaultStorageDomainId });
    if (release.modelCatalogRevision !== undefined && (!Number.isSafeInteger(release.modelCatalogRevision) || release.modelCatalogRevision < 1)) throw new PlatformError("invalid_model_catalog_revision", 400);
    if (release.schema !== "agentloop.agentRelease/v1" || !/^[a-f0-9]{64}$/.test(release.module.sha256) || !release.module.specifier || !release.kernel || !release.skills || !release.python || !release.executionConfig || !Array.isArray(release.modelKeys)) throw new PlatformError("invalid_release", 400);
    if (!await this.get("manifest", release.agentId)) throw new PlatformError("unknown_agent", 404);
    await this.put("release", releaseKey(release.agentId, release.releaseId), release, true);
  }
  /** Local start-local only: refresh the immutable release snapshot from repository-owned source. */
  async registerLocalLatestRelease(release: AgentRelease, actor: string): Promise<void> {
    assertScope({ ...release, storageDomainId: "check" });
    if (release.agentId !== "report-agent" || !release.releaseId.startsWith("report-headless-")
      || !release.module.specifier.startsWith("workspace:agents/report-agent")
      || !/^[a-f0-9]{64}$/.test(release.module.sha256)) throw new PlatformError("invalid_local_latest_report_release", 400);
    if (!await this.get("manifest", release.agentId)) throw new PlatformError("unknown_agent", 404);
    await this.db.transaction(async () => {
      const key = releaseKey(release.agentId, release.releaseId), prior = await this.get<AgentRelease>("release", key);
      if (prior && canonicalJson(prior) !== canonicalJson(release)) {
        await this.put("release", key, release);
        await this.audit(actor, "release.local_latest_refresh", release.agentId, {
          releaseId: release.releaseId, priorSha256: prior.module.sha256, nextSha256: release.module.sha256,
        });
      } else if (!prior) await this.registerRelease(release);
      // Local latest reloads both the module and Host/kernel Skills on each launch.
      // Their creation-time projection must be registered by the new Hosts, even
      // if a previous launch already refreshed the release but kept a stale catalog.
      // Router bootstrap finishes before start-local launches these Hosts.
      const catalog = await this.get<{ skills: AgentSkillSummary[] }>("skill-catalog", key);
      if (catalog) {
        await this.db.prepare("DELETE FROM mr_platform_records WHERE kind = ? AND id = ?").run("skill-catalog", key);
        await this.audit(actor, "release.local_skill_catalog_reset", release.agentId, {
          releaseId: release.releaseId, priorSkillCount: catalog.skills.length,
        });
      }
    });
  }
  /** Register the real legacy pool without changing actors, workspaces or old Run receipts. */
  async registerBuiltinGeneral(runtimeIds: readonly string[]): Promise<void> {
    if (!this.legacyGeneral) return;
    await this.db.transaction(async () => {
      const prior = await this.get<BuiltinAgentRegistration>("builtin-agent", "general-agent");
      // Explicit platform deployments own their identity and are never replaced by defaults.
      if (!prior && await this.get("manifest", "general-agent")) return;
      await this.registerAgent({ schema: "agentloop.agentManifest/v1", agentId: "general-agent", displayName: "通用助手", description: "处理写作、资料整理与日常工作。", capabilities: [] });
      const registered = new Set((await this.list<AgentDeployment>("deployment")).map(d => d.runtimeId));
      const next: BuiltinAgentRegistration = { schema: "agentloop.builtinAgent/v1", agentId: "general-agent", scope: LEGACY_GENERAL_SCOPE,
        runtimeIds: [...new Set(runtimeIds)].filter(id => !registered.has(id)).sort(), defaultAccess: true };
      await this.put("builtin-agent", "general-agent", next);
      if (!prior) await this.audit("deployment-bootstrap", "agent.register", "general-agent", { mode: "builtin", scope: LEGACY_GENERAL_SCOPE });
    });
  }
  async builtinAgent(agentId: string): Promise<BuiltinAgentRegistration | undefined> {
    if (!this.legacyGeneral || await this.get("active", agentId)) return undefined;
    return this.get<BuiltinAgentRegistration>("builtin-agent", agentId);
  }
  async enabledAgentIds(tenantId: string, userId: string): Promise<string[]> {
    const access = (await this.userAgentAccess()).filter(row => row.tenantId === tenantId && row.userId === userId);
    const ids = new Set(access.filter(row => row.enabled).map(row => row.agentId));
    const builtin = await this.builtinAgent("general-agent");
    if (builtin && !access.some(row => row.agentId === builtin.agentId)) ids.add(builtin.agentId);
    return [...ids].sort();
  }
  async registerDeployment(deployment: AgentDeployment): Promise<void> {
    assertScope(deployment);
    const release = await this.release(deployment.agentId, deployment.releaseId);
    if (deployment.protocolVersion !== 2 || !/^https?:\/\//.test(deployment.endpoint) || !/^[A-Z][A-Z0-9_]+$/.test(deployment.serviceTokenEnv)) throw new PlatformError("invalid_deployment", 400);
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
    const key = grantKey(grant.tenantId, grant.userId, grant.agentId);
    if (!await this.get("grant", key) && !await this.get("agent-access", key)) await this.grant(grant, "deployment-bootstrap");
  }
  private async configuredStorageDomain(agentId: string, release: AgentRelease): Promise<string> {
    const domains = new Set((await this.list<AgentDeployment>("deployment")).filter(d => d.agentId === agentId && d.releaseId === release.releaseId).map(d => d.storageDomainId));
    if (!domains.size) throw new PlatformError("agent_deployment_not_configured");
    const configured = (await this.agentSettings(agentId)).storageDomainId ?? release.defaultStorageDomainId;
    if (configured) {
      if (!domains.has(configured)) throw new PlatformError("agent_default_storage_not_deployed");
      return configured;
    }
    if (domains.size !== 1) throw new PlatformError("agent_default_storage_required");
    return [...domains][0]!;
  }
  async agentSettings(agentId: string): Promise<AgentSettings> {
    return await this.get<AgentSettings>("agent-settings", agentId) ?? { agentId, skillNames: ["*"], revision: 0 };
  }
  async saveAgentSettings(input: { agentId: string; storageDomainId?: string; skillNames: readonly string[]; mcpServerKeys?: readonly string[]; expectedRevision: number; catalogReleaseId?: string }, actor: string): Promise<void> {
    if (!await this.get("manifest", input.agentId)) throw new PlatformError("unknown_agent", 404);
    const names = input.skillNames;
    if (!Array.isArray(names) || names.length > 512 || names.some(name => typeof name !== "string" || !name)) throw new PlatformError("invalid_skill_grant", 400);
    const options = await this.authorizationOptions(input.agentId);
    if (input.catalogReleaseId !== undefined && input.catalogReleaseId !== options.releaseId) throw new PlatformError("agent_skill_catalog_changed");
    const prior = await this.agentSettings(input.agentId), retained = new Set(prior.skillNames);
    // Compatibility Hosts consume MCP policy, but do not enforce v2 Skill/storage policy.
    if (await this.builtinAgent(input.agentId) && (input.storageDomainId !== undefined || canonicalJson([...names].sort()) !== canonicalJson([...prior.skillNames].sort()))) throw new PlatformError("builtin_agent_policy_unsupported", 400);
    const available = new Set(options.skills?.map(skill => skill.name) ?? []);
    if (names.some(name => name !== "*" && !retained.has(name) && !available.has(name))) throw new PlatformError(options.skills === undefined ? "agent_skill_catalog_unavailable" : "unknown_agent_skill", 400);
    if (input.mcpServerKeys !== undefined) {
      const index = await this.get<{ mcpServers: { key: string; enabled: boolean }[] }>("integration-index", "current");
      const retainedMcp = new Set(prior.mcpServerKeys ?? []);
      const availableMcp = new Set(index?.mcpServers.filter(server => server.enabled).map(server => server.key) ?? []);
      if (!Array.isArray(input.mcpServerKeys) || input.mcpServerKeys.length > 128 || input.mcpServerKeys.some(key => typeof key !== "string" || !availableMcp.has(key) && !retainedMcp.has(key))) throw new PlatformError("invalid_agent_mcp_selection", 400);
    }
    if (input.storageDomainId !== undefined) {
      assertScope({ agentId: input.agentId, releaseId: "check", storageDomainId: input.storageDomainId });
      const deployments = await this.list<AgentDeployment>("deployment");
      if (!deployments.some(d => d.agentId === input.agentId && d.storageDomainId === input.storageDomainId && (!options.releaseId || d.releaseId === options.releaseId))) throw new PlatformError("agent_storage_not_deployed", 400);
    }
    await this.db.transaction(async () => {
      const current = await this.agentSettings(input.agentId);
      if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision !== current.revision) throw new PlatformError("agent_settings_revision_conflict");
      const settings: AgentSettings = { agentId: input.agentId, ...(input.storageDomainId ? { storageDomainId: input.storageDomainId } : {}), skillNames: [...new Set(names)], ...((input.mcpServerKeys ?? current.mcpServerKeys) === undefined ? {} : { mcpServerKeys: [...new Set(input.mcpServerKeys ?? current.mcpServerKeys)] }), revision: current.revision + 1 };
      await this.put("agent-settings", input.agentId, settings);
      await this.audit(actor, "agent.settings.update", input.agentId, { before: current, after: settings });
    });
  }
  async userAgentAccess(): Promise<UserAgentAccess[]> {
    const merged = new Map<string, UserAgentAccess>();
    for (const grant of await this.list<AgentGrant>("grant")) merged.set(grantKey(grant.tenantId, grant.userId, grant.agentId), { tenantId: grant.tenantId, userId: grant.userId, agentId: grant.agentId, enabled: grant.enabled });
    for (const access of await this.list<UserAgentAccess>("agent-access")) merged.set(grantKey(access.tenantId, access.userId, access.agentId), access);
    return [...merged.values()];
  }
  async setUserAgents(input: { tenantId: string; userId: string; agentIds: readonly string[]; expectedAgentIds?: readonly string[] }, actor: string): Promise<void> {
    const agents = await this.list<AgentManifest>("manifest"), ids = new Set(agents.map(agent => agent.agentId));
    const valid = (values: unknown): values is string[] => Array.isArray(values) && values.length <= 512 && values.every(id => typeof id === "string" && ids.has(id)) && new Set(values).size === values.length;
    if (!valid(input.agentIds) || input.expectedAgentIds !== undefined && !valid(input.expectedAgentIds)) throw new PlatformError("invalid_agent_selection", 400);
    await this.db.transaction(async () => {
      const before = await this.enabledAgentIds(input.tenantId, input.userId);
      if (input.expectedAgentIds !== undefined && canonicalJson([...input.expectedAgentIds].sort()) !== canonicalJson(before)) throw new PlatformError("user_agents_revision_conflict");
      const selected = new Set(input.agentIds), previous = new Set(before);
      for (const agentId of ids) {
        if (selected.has(agentId) === previous.has(agentId)) continue;
        await this.put("agent-access", grantKey(input.tenantId, input.userId, agentId), { tenantId: input.tenantId, userId: input.userId, agentId, enabled: selected.has(agentId) });
      }
      await this.audit(actor, "user.agents.update", "platform", { tenantId: input.tenantId, userId: input.userId, before, agentIds: input.agentIds });
    });
  }
  async authorizationOptions(agentId: string): Promise<AgentAuthorizationOptions> {
    const builtin = await this.builtinAgent(agentId);
    if (builtin) return { agentId, releaseId: builtin.scope.releaseId };
    const active = await this.get<{ releaseId: string; enabled: boolean }>("active", agentId);
    if (!active) return { agentId, configurationIssue: "agent_not_published" };
    const release = await this.release(agentId, active.releaseId);
    let configurationIssue: string | undefined;
    try { await this.configuredStorageDomain(agentId, release); } catch (error) {
      if (!(error instanceof PlatformError)) throw error;
      configurationIssue = error.code;
    }
    if (!active.enabled) configurationIssue = "agent_not_enabled";
    const catalog = await this.get<{ skills: AgentSkillSummary[] }>("skill-catalog", releaseKey(agentId, release.releaseId));
    return { agentId, releaseId: release.releaseId, ...(catalog ? { skills: catalog.skills } : {}), ...(configurationIssue ? { configurationIssue } : {}) };
  }
  /** Metadata projection of the Skills loaded at Agent creation. One set for all replicas of a Release. */
  async registerRuntimeSkills(binding: AgentExecutionBinding, skills: unknown): Promise<void> {
    const deployment = await this.get<AgentDeployment>("deployment", binding.runtimeId);
    if (!deployment || canonicalJson({ ...executionScope(deployment), runtimeId: deployment.runtimeId, protocolVersion: 2 }) !== canonicalJson(binding)) throw new PlatformError("deployment_binding_denied", 403);
    if (!Array.isArray(skills) || skills.length > 512 || skills.some(skill =>
      !skill || typeof skill.name !== "string" || !skill.name.trim() || skill.name !== skill.name.trim() || skill.name === "*" || skill.name.length > 191 ||
      typeof skill.description !== "string" || skill.description.length > 4000 ||
      (skill.displayName !== undefined && (typeof skill.displayName !== "string" || !skill.displayName.trim() || skill.displayName.length > 200)) ||
      Object.keys(skill).some(key => !["name", "description", "displayName"].includes(key))) ||
      new Set(skills.map(skill => skill.name)).size !== skills.length) throw new PlatformError("invalid_skill_catalog", 400);
    const catalog = { agentId: binding.agentId, releaseId: binding.releaseId, skills: [...skills].sort((a, b) => a.name.localeCompare(b.name, "en")) };
    await this.put("skill-catalog", releaseKey(binding.agentId, binding.releaseId), catalog, true);
  }
  /** Browser authorizes capabilities; deployment owns data placement. Never move an existing grant implicitly. */
  async grantConfigured(grant: Omit<AgentGrant, "storageDomainId">, actor: string, catalogReleaseId?: string): Promise<void> {
    if (!await this.get("manifest", grant.agentId)) throw new PlatformError("unknown_agent", 404);
    const prior = await this.get<AgentGrant>("grant", grantKey(grant.tenantId, grant.userId, grant.agentId));
    const names = grant.skillNames ?? [];
    if (!Array.isArray(names) || names.some(name => typeof name !== "string" || !name)) throw new PlatformError("invalid_skill_grant", 400);
    const options = await this.authorizationOptions(grant.agentId);
    if (catalogReleaseId !== undefined && catalogReleaseId !== options.releaseId) throw new PlatformError("agent_skill_catalog_changed");
    // A stale catalog must never prevent revocation or removal of existing permissions.
    const retained = new Set(prior?.skillNames ?? []);
    const available = new Set(options.skills?.map(skill => skill.name) ?? []);
    if (names.some(name => !retained.has(name) && (options.skills === undefined || (name !== "*" && !available.has(name))))) {
      throw new PlatformError(options.skills === undefined ? "agent_skill_catalog_unavailable" : "unknown_agent_skill", 400);
    }
    if (grant.enabled && !prior && options.skills === undefined) throw new PlatformError("agent_skill_catalog_unavailable");
    let storageDomainId = prior?.storageDomainId;
    if (!storageDomainId) {
      if (options.configurationIssue) throw new PlatformError(options.configurationIssue);
      storageDomainId = await this.configuredStorageDomain(grant.agentId, await this.release(grant.agentId, options.releaseId!));
    }
    await this.grant({ ...grant, skillNames: [...new Set(names)], storageDomainId }, actor);
  }
  async grant(grant: AgentGrant, actor: string): Promise<void> {
    assertScope({ ...grant, releaseId: "check" });
    if (grant.skillNames !== undefined && (!Array.isArray(grant.skillNames) || grant.skillNames.some(name => typeof name !== "string" || !name))) throw new PlatformError("invalid_skill_grant", 400);
    if (!await this.get("manifest", grant.agentId)) throw new PlatformError("unknown_agent", 404);
    await this.db.transaction(async () => {
      // An explicit legacy API update keeps its fixed-domain / granular contract. Bootstrap never overrides new access.
      await this.db.prepare("DELETE FROM mr_platform_records WHERE kind = ? AND id = ?").run("agent-access", grantKey(grant.tenantId, grant.userId, grant.agentId));
      await this.put("grant", grantKey(grant.tenantId, grant.userId, grant.agentId), grant);
      await this.audit(actor, "grant.update", grant.agentId, { tenantId: grant.tenantId, userId: grant.userId, enabled: grant.enabled, storageDomainId: grant.storageDomainId, skillNames: grant.skillNames ?? [] });
    });
  }
  async authorize(tenantId: string, userId: string, scope: AgentExecutionScope): Promise<void> {
    if (this.legacyGeneral && canonicalJson(executionScope(scope)) === canonicalJson(LEGACY_GENERAL_SCOPE)) {
      const builtin = await this.builtinAgent(scope.agentId);
      if (builtin) {
        const access = await this.get<UserAgentAccess>("agent-access", grantKey(tenantId, userId, scope.agentId));
        const grant = await this.get<AgentGrant>("grant", grantKey(tenantId, userId, scope.agentId));
        if (!(access?.enabled ?? grant?.enabled ?? builtin.defaultAccess)) throw new PlatformError("agent_not_authorized", 403);
        return;
      }
      if (!await this.get("manifest", "general-agent")) return;
    }
    const active = await this.get<{ releaseId: string; enabled: boolean }>("active", scope.agentId);
    const grant = await this.get<AgentGrant>("grant", grantKey(tenantId, userId, scope.agentId));
    const access = await this.get<UserAgentAccess>("agent-access", grantKey(tenantId, userId, scope.agentId));
    if (!active?.enabled || !(access?.enabled ?? grant?.enabled)) throw new PlatformError("agent_not_authorized", 403);
    if (access) {
      if (!(await this.list<AgentDeployment>("deployment")).some(d => d.agentId === scope.agentId && d.releaseId === scope.releaseId && d.storageDomainId === scope.storageDomainId)) throw new PlatformError("agent_not_authorized", 403);
    } else if (grant?.storageDomainId !== scope.storageDomainId) throw new PlatformError("agent_not_authorized", 403);
    await this.release(scope.agentId, scope.releaseId); // Existing sessions may retain a prior immutable Release.
  }
  async moduleAccess(tenantId: string, userId: string, scope: AgentExecutionScope): Promise<{ skillNames: readonly string[] }> {
    await this.authorize(tenantId, userId, scope);
    const grant = await this.get<AgentGrant>("grant", grantKey(tenantId, userId, scope.agentId));
    const access = await this.get<UserAgentAccess>("agent-access", grantKey(tenantId, userId, scope.agentId));
    const policy = (await this.agentSettings(scope.agentId)).skillNames;
    const names = access ? policy : grant?.skillNames ?? [];
    return { skillNames: policy.includes("*") ? names : names.includes("*") ? policy : names.filter(name => policy.includes(name)) };
  }

  async resolve(tenantId: string, userId: string, agentId: string): Promise<AgentExecutionScope> {
    if (agentId === "general-agent" && this.legacyGeneral && !await this.get("active", agentId)) {
      await this.authorize(tenantId, userId, LEGACY_GENERAL_SCOPE);
      return LEGACY_GENERAL_SCOPE;
    }
    const active = await this.get<{ releaseId: string; enabled: boolean }>("active", agentId);
    const grant = await this.get<AgentGrant>("grant", grantKey(tenantId, userId, agentId));
    if (!active) throw new PlatformError("unknown_agent", 404);
    const access = await this.get<UserAgentAccess>("agent-access", grantKey(tenantId, userId, agentId));
    if (access && (!access.enabled || !active.enabled)) throw new PlatformError("agent_not_authorized", 403);
    const scope = { agentId, releaseId: active.releaseId, storageDomainId: access
      ? await this.configuredStorageDomain(agentId, await this.release(agentId, active.releaseId)) : grant?.storageDomainId ?? "denied" };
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
