import { bindingKey, validateMcpBindings } from "@zhujun/agentloop-agent";
import { parseSkillVersionPolicy } from "./skills/contracts.ts";
import { createHash, randomUUID } from "node:crypto";
import type { SqlConnection } from "@zhujun/agentloop";
import type { BuiltinAgentRegistration } from "./contracts.ts";
import { canonicalJson, assertScope, PlatformError, LEGACY_GENERAL_SCOPE, executionScope, type AgentDeployment, type AgentExecutionScope, type AgentManifest, type AgentRelease, type AgentSummary, type AgentAuthorizationOptions, type AgentSkillSummary, type AgentExecutionBinding, type AgentSettings, type UserAgentAccess } from "./contracts.ts";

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
  async registerAgent(manifest: AgentManifest, update = false): Promise<void> {
    assertScope({ agentId: manifest.agentId, releaseId: "check", storageDomainId: "check" });
    if (manifest.schema !== "agentloop.agentManifest/v1" || !manifest.displayName || !Array.isArray(manifest.capabilities)) throw new PlatformError("invalid_manifest", 400);
    await this.put("manifest", manifest.agentId, manifest, !update);
  }
  async registerRelease(release: AgentRelease): Promise<void> {
    assertScope({ ...release, storageDomainId: "check" });
    if (release.defaultStorageDomainId !== undefined) assertScope({ ...release, storageDomainId: release.defaultStorageDomainId });
    if (release.modelCatalogRevision !== undefined && (!Number.isSafeInteger(release.modelCatalogRevision) || release.modelCatalogRevision < 1)) throw new PlatformError("invalid_model_catalog_revision", 400);
    if (!["agentloop.agentRelease/v1", "agentloop.agentRelease/v2"].includes(release.schema) || !/^[a-f0-9]{64}$/.test(release.module.sha256) || !release.module.specifier || !release.kernel || !release.skills || !release.python || !release.executionConfig || !Array.isArray(release.modelKeys)) throw new PlatformError("invalid_release", 400);
    if (release.schema === "agentloop.agentRelease/v2") {
      if (!Array.isArray(release.skillBindings) || release.skillBindings.length > 512 || release.skillBindings.some(b => !b || !/^[a-f0-9]{64}$/.test(b.versionId) || Object.keys(b).some(k => k !== "versionId")) || new Set(release.skillBindings.map(b => b.versionId)).size !== release.skillBindings.length) throw new PlatformError("invalid_skill_bindings", 400);
      for (const binding of release.skillBindings) if (!await this.get("skill-version", binding.versionId)) throw new PlatformError("skill_version_not_found", 400);
    }
    if (!await this.get("manifest", release.agentId)) throw new PlatformError("unknown_agent", 404);
    await this.put("release", releaseKey(release.agentId, release.releaseId), release, true);
  }
  /** Register the real legacy pool without changing actors, workspaces or old Run receipts. */
  async registerBuiltinGeneral(runtimeIds: readonly string[]): Promise<void> {
    if (!this.legacyGeneral) return;
    await this.db.transaction(async () => {
      const prior = await this.get<BuiltinAgentRegistration>("builtin-agent", "general-agent");
      // Explicit platform deployments own their identity and are never replaced by defaults.
      if (!prior && await this.get("manifest", "general-agent")) return;
      await this.registerAgent({ schema: "agentloop.agentManifest/v1", agentId: "general-agent", displayName: "通用助手", description: "处理写作、资料整理与日常工作。", capabilities: [] });
      const registered = new Set<string>();
      for (const d of await this.list<AgentDeployment>("deployment")) {
        if (prior?.runtimeIds.includes(d.runtimeId) && d.agentId==="general-agent" &&
            d.storageDomainId==="general-managed" && (await this.release(d.agentId,d.releaseId)).module.specifier==="builtin:general-agent") continue;
        registered.add(d.runtimeId);
      }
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
    const builtin = await this.get<BuiltinAgentRegistration>("builtin-agent", "general-agent");
    if (builtin && !access.some(row => row.agentId === builtin.agentId)) ids.add(builtin.agentId);
    return [...ids].sort();
  }
  /** Replace routable instances atomically. Old assignments retain their original binding and endpoint. */
  async installCurrent(entries: readonly { deployment:AgentDeployment; release:AgentRelease; manifest?:AgentManifest }[]) {
    const desired = new Map<string, AgentDeployment>(), builds = new Map<string,string>();
    for (const {deployment:d,release,manifest} of entries) {
      const key = canonicalJson([d.runtimeId,d.agentId,d.storageDomainId]);
      if (desired.has(key) || release.agentId!==d.agentId || release.releaseId!==d.releaseId ||
          manifest && manifest.agentId!==d.agentId || builds.has(d.agentId) && builds.get(d.agentId)!==d.releaseId)
        throw new PlatformError("conflicting_agent_instances",400);
      desired.set(key,d); builds.set(d.agentId,d.releaseId);
    }
    await this.db.transaction(async () => {
      const prior = await this.list<AgentDeployment>("deployment");
      const changed = prior.filter(d => canonicalJson(desired.get(canonicalJson([d.runtimeId,d.agentId,d.storageDomainId])) ?? null)!==canonicalJson(d));
      if (changed.length) {
        const pending = await this.db.prepare("SELECT a.runtime_id,b.binding_json FROM mr_assignments a LEFT JOIN mr_platform_assignment_bindings b ON a.id=b.assignment_id WHERE a.status IN ('reserved','accepted','unknown')").all<{runtime_id:string;binding_json:string|null}>();
        const removed = new Set(changed.map(deploymentKey));
        if (pending.some(row=>row.binding_json ? removed.has(deploymentKey(JSON.parse(row.binding_json))) : changed.some(d=>d.runtimeId===row.runtime_id)))
          throw new PlatformError("runtime_has_unsettled_assignments",409);
      }
      for (const old of changed) {
        const key = deploymentKey(old);
        const next = desired.get(canonicalJson([old.runtimeId,old.agentId,old.storageDomainId]));
        const state = await this.get<{status:string}>("deployment-state",key);
        await this.audit("startup","instance.removed",old.agentId,{deployment:old,state});
        await this.db.prepare("DELETE FROM mr_platform_records WHERE kind IN ('deployment','deployment-state') AND id=?").run(key);
        if (state && next) await this.put("deployment-state",deploymentKey(next),{...executionScope(next),runtimeId:next.runtimeId,protocolVersion:2,status:state.status});
      }
      for (const {deployment,release,manifest} of entries) {
        if (manifest) await this.registerAgent(manifest,true);
        await this.registerRelease(release);
        await this.registerDeployment(deployment);
      }
      for (const [agentId,releaseId] of builds) {
        const before = await this.get<{releaseId:string;enabled:boolean}>("active",agentId);
        if (before?.releaseId===releaseId) continue;
        await this.put("active",agentId,{agentId,releaseId,enabled:before?.enabled ?? true});
        await this.audit("startup","agent.loaded",agentId,{before,releaseId});
      }
    });
  }
  async registerDeployment(deployment: AgentDeployment): Promise<void> {
    assertScope(deployment);
    const release = await this.release(deployment.agentId, deployment.releaseId);
    if (deployment.protocolVersion !== 2 || !/^https?:\/\//.test(deployment.endpoint) || !/^[A-Z][A-Z0-9_]+$/.test(deployment.serviceTokenEnv)) throw new PlatformError("invalid_deployment", 400);
    const existing = await this.list<AgentDeployment>("deployment");
    if (existing.some(d => d.runtimeId !== deployment.runtimeId && d.endpoint === deployment.endpoint)) throw new PlatformError("runtime_endpoint_reused");
    if (existing.some(d => d.runtimeId === deployment.runtimeId && (d.endpoint !== deployment.endpoint || d.serviceTokenEnv !== deployment.serviceTokenEnv)))
      throw new PlatformError("runtime_identity_conflict");
    await this.put("deployment", deploymentKey(deployment), deployment, true);
  }
  async release(agentId: string, releaseId: string): Promise<AgentRelease> {
    const release = await this.get<AgentRelease>("release", releaseKey(agentId, releaseId));
    if (!release) throw new PlatformError("unknown_release", 404);
    return release;
  }
  async activate(agentId: string, releaseId: string, actor: string, mode?: "enable-current" | "deploy"): Promise<void> {
    await this.release(agentId, releaseId);
    await this.db.transaction(async () => {
      const before = await this.get<{ releaseId: string; enabled: boolean }>("active", agentId);
      if (mode === "enable-current" && before && before.releaseId !== releaseId) {
        throw new PlatformError("release_managed_by_deployment", 409);
      }
      if (mode === "deploy" && before?.releaseId === releaseId) return;
      await this.put("active", agentId, { agentId, releaseId, enabled: mode === "deploy" ? before?.enabled ?? true : true });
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
  async saveAgentSettings(input: { agentId: string; storageDomainId?: string|null; skillNames?: readonly string[]; suspendedSkillIds?: readonly string[]; mcpBindings?: AgentSettings["mcpBindings"]; expectedRevision: number; catalogReleaseId?: string }, actor: string): Promise<void> {
    if (!await this.get("manifest", input.agentId)) throw new PlatformError("unknown_agent", 404);
    const prior = await this.agentSettings(input.agentId);
    const names = input.skillNames ?? prior.skillNames;
    if (!Array.isArray(names) || names.length > 512 || names.some(name => typeof name !== "string" || !name)) throw new PlatformError("invalid_skill_grant", 400);
    const options = await this.authorizationOptions(input.agentId);
    if (input.catalogReleaseId !== undefined && input.catalogReleaseId !== options.releaseId) throw new PlatformError("agent_skill_catalog_changed");
    const retained = new Set(prior.skillNames);
    const currentRelease = options.releaseId ? await this.release(input.agentId, options.releaseId).catch(() => undefined) : undefined;
    if (currentRelease?.schema === "agentloop.agentRelease/v2" && input.skillNames !== undefined) throw new PlatformError("skill_names_protocol_retired", 400);
    if (input.suspendedSkillIds !== undefined && currentRelease?.schema !== "agentloop.agentRelease/v2") throw new PlatformError("skill_binding_protocol_required", 400);
    if (input.suspendedSkillIds !== undefined && (!Array.isArray(input.suspendedSkillIds) || input.suspendedSkillIds.length > 512 || input.suspendedSkillIds.some(id => !/^[a-f0-9]{64}$/.test(id)))) throw new PlatformError("invalid_suspended_skills", 400);
    for (const id of input.suspendedSkillIds ?? []) if (!await this.get("skill-asset", id)) throw new PlatformError("skill_not_found", 400);
    // Compatibility Hosts consume MCP policy, but do not enforce v2 Skill/storage policy.
    if (await this.builtinAgent(input.agentId) && (input.storageDomainId !== undefined || canonicalJson([...names].sort()) !== canonicalJson([...prior.skillNames].sort()))) throw new PlatformError("builtin_agent_policy_unsupported", 400);
    const available = new Set(options.skills?.map(skill => skill.name) ?? []);
    if (names.some(name => name !== "*" && !retained.has(name) && !available.has(name))) throw new PlatformError(options.skills === undefined ? "agent_skill_catalog_unavailable" : "unknown_agent_skill", 400);
    if (input.mcpBindings !== undefined) {
      const index = await this.get<{ mcpServers: { key: string; enabled: boolean }[] }>("integration-index", "current");
      const retainedMcp = new Set(prior.mcpBindings?.map(b=>b.key) ?? []);
      const availableMcp = new Set(index?.mcpServers.filter(server => server.enabled).map(server => server.key) ?? []);
      validateMcpBindings(input.mcpBindings);
      if (input.mcpBindings.some(({key}) => !availableMcp.has(key) && !retainedMcp.has(key))) throw new PlatformError("invalid_agent_mcp_selection", 400);
    }
    if (input.storageDomainId != null) {
      assertScope({ agentId: input.agentId, releaseId: "check", storageDomainId: input.storageDomainId });
      const deployments = await this.list<AgentDeployment>("deployment");
      if (!deployments.some(d => d.agentId === input.agentId && d.storageDomainId === input.storageDomainId && (!options.releaseId || d.releaseId === options.releaseId))) throw new PlatformError("agent_storage_not_deployed", 400);
    }
    await this.db.transaction(async () => {
      const current = await this.agentSettings(input.agentId);
      if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision !== current.revision) throw new PlatformError("agent_settings_revision_conflict");
      const settings: AgentSettings = { agentId: input.agentId, storageDomainId: input.storageDomainId === null ? undefined : input.storageDomainId ?? current.storageDomainId, skillNames: [...new Set(names)], ...((input.suspendedSkillIds ?? current.suspendedSkillIds) === undefined ? {} : { suspendedSkillIds: [...new Set(input.suspendedSkillIds ?? current.suspendedSkillIds)] }), ...((input.mcpBindings ?? current.mcpBindings) === undefined ? {} : { mcpBindings: input.mcpBindings ?? current.mcpBindings }), revision: current.revision + 1 };
      const stored = await this.get<AgentSettings>("agent-settings", input.agentId);
      if (stored) {
        const updated = await this.db.prepare("UPDATE mr_platform_records SET payload = ? WHERE kind = ? AND id = ? AND payload = ?").run(canonicalJson(settings), "agent-settings", input.agentId, canonicalJson(stored));
        if (Number(updated.changes) !== 1 || stored.revision !== input.expectedRevision) throw new PlatformError("agent_settings_revision_conflict", 409);
      } else {
        try { await this.db.prepare("INSERT INTO mr_platform_records(kind,id,payload) VALUES (?,?,?)").run("agent-settings", input.agentId, canonicalJson(settings)); }
        catch (error) { if (["23505", "ER_DUP_ENTRY", "ERR_SQLITE_ERROR"].includes(String((error as {code?:string}).code))) throw new PlatformError("agent_settings_revision_conflict", 409); throw error; }
      }
      await this.audit(actor, "agent.settings.update", input.agentId, { before: current, after: settings });
    });
  }
  async userAgentAccess(): Promise<UserAgentAccess[]> {
    return this.list<UserAgentAccess>("agent-access");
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
        await this.put("agent-access", accessKey(input.tenantId, input.userId, agentId), { tenantId: input.tenantId, userId: input.userId, agentId, enabled: selected.has(agentId) });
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
    const deployment = await this.get<AgentDeployment>("deployment", deploymentKey(binding));
    if (!deployment || canonicalJson({ ...executionScope(deployment), runtimeId: deployment.runtimeId, protocolVersion: 2 }) !== canonicalJson(binding)) throw new PlatformError("deployment_binding_denied", 403);
    if (!Array.isArray(skills) || skills.length > 512 || skills.some(skill =>
      !skill || typeof skill.name !== "string" || !skill.name.trim() || skill.name !== skill.name.trim() || skill.name === "*" || skill.name.length > 191 ||
      typeof skill.description !== "string" || skill.description.length > 4000 ||
      (skill.displayName !== undefined && (typeof skill.displayName !== "string" || !skill.displayName.trim() || skill.displayName.length > 200)) ||
      (skill.origin !== undefined && !["host","kernel","agent"].includes(skill.origin)) ||
      (skill.packageHash !== undefined && (typeof skill.packageHash !== "string" || !/^[0-9a-f]{64}$/.test(skill.packageHash))) ||
      Object.keys(skill).some(key => !["name", "description", "displayName", "versionId", "packageHash", "origin"].includes(key))) ||
      new Set(skills.map(skill => skill.name)).size !== skills.length) throw new PlatformError("invalid_skill_catalog", 400);
    const release = await this.release(binding.agentId, binding.releaseId);
    if (release.schema === "agentloop.agentRelease/v2") {
      const expected = await Promise.all(release.skillBindings!.map(async b => { const version = await this.get<any>("skill-version", b.versionId); return { versionId: b.versionId, packageHash: version.packageHash, name: version.declaration.identity.name }; }));
      if (canonicalJson(expected.sort((a,b) => a.name.localeCompare(b.name))) !== canonicalJson(skills.map(s => ({versionId: s.versionId, packageHash: s.packageHash, name: s.name})).sort((a,b) => a.name.localeCompare(b.name)))) throw new PlatformError("runtime_package_hash_mismatch", 409);
    }
    const catalog = { agentId: binding.agentId, releaseId: binding.releaseId, skills: [...skills].sort((a, b) => a.name.localeCompare(b.name, "en")) };
    await this.put("skill-catalog", releaseKey(binding.agentId, binding.releaseId), catalog, true);
  }
  async authorize(tenantId: string, userId: string, scope: AgentExecutionScope): Promise<void> {
    if (this.legacyGeneral && canonicalJson(executionScope(scope)) === canonicalJson(LEGACY_GENERAL_SCOPE)) {
      // An adopted Agent does not erase the old pool's formal execution scope.
      const builtin = await this.get<BuiltinAgentRegistration>("builtin-agent", scope.agentId);
      if (builtin) {
        const active = await this.get<{enabled:boolean}>("active", scope.agentId);
        if (active && !active.enabled) throw new PlatformError("agent_not_authorized", 403);
        const access = await this.get<UserAgentAccess>("agent-access", accessKey(tenantId, userId, scope.agentId));
        if (!(access?.enabled ?? builtin.defaultAccess)) throw new PlatformError("agent_not_authorized", 403);
        return;
      }
      if (!await this.get("manifest", "general-agent")) return;
    }
    const active = await this.get<{ releaseId: string; enabled: boolean }>("active", scope.agentId);
    const access = await this.get<UserAgentAccess>("agent-access", accessKey(tenantId, userId, scope.agentId));
    if (!active?.enabled || !(access?.enabled ?? (scope.agentId === "general-agent" && (await this.get<BuiltinAgentRegistration>("builtin-agent", "general-agent"))?.defaultAccess))) throw new PlatformError("agent_not_authorized", 403);
    if (!(await this.list<AgentDeployment>("deployment")).some(d => d.agentId === scope.agentId && d.releaseId === scope.releaseId && d.storageDomainId === scope.storageDomainId)) throw new PlatformError("agent_not_authorized", 403);
    await this.release(scope.agentId, scope.releaseId);
  }
  /** A new turn follows the current implementation, never a different storage domain. */
  async currentScope(tenant:string,user:string,previous:AgentExecutionScope) {
    if (canonicalJson(executionScope(previous))===canonicalJson(LEGACY_GENERAL_SCOPE))
      return this.resolve(tenant,user,previous.agentId);
    const active = await this.get<{releaseId:string}>("active",previous.agentId);
    if (!active) throw new PlatformError("agent_not_authorized",403);
    const scope = {...executionScope(previous),releaseId:active.releaseId};
    await this.authorize(tenant,user,scope);
    return scope;
  }
  async moduleAccess(tenantId: string, userId: string, scope: AgentExecutionScope): Promise<{ skillNames: readonly string[] }> {
    await this.authorize(tenantId, userId, scope);
    const release = await this.release(scope.agentId, scope.releaseId), settings = await this.agentSettings(scope.agentId);
    if (release.schema !== "agentloop.agentRelease/v2") return { skillNames: settings.skillNames };
    const allowed: string[] = [];
    for (const binding of release.skillBindings!) {
      const version = await this.get<any>("skill-version", binding.versionId), policy = await this.get<any>("skill-version-policy", binding.versionId);
      if (!version) throw new PlatformError("skill_version_not_found", 503);
      parseSkillVersionPolicy(policy, binding.versionId);
      if (policy?.status !== "revoked" && !settings.suspendedSkillIds?.includes(version.skillId)) allowed.push(version.declaration.identity.name);
    }
    return { skillNames: allowed };
  }

  async resolve(tenantId: string, userId: string, agentId: string): Promise<AgentExecutionScope> {
    if (agentId === "general-agent" && this.legacyGeneral && !await this.get("active", agentId)) {
      await this.authorize(tenantId, userId, LEGACY_GENERAL_SCOPE);
      return LEGACY_GENERAL_SCOPE;
    }
    const active = await this.get<{ releaseId: string; enabled: boolean }>("active", agentId);
    if (!active) throw new PlatformError("unknown_agent", 404);
    const access = await this.get<UserAgentAccess>("agent-access", accessKey(tenantId, userId, agentId));
    if (!(access?.enabled ?? (agentId === "general-agent" && (await this.get<BuiltinAgentRegistration>("builtin-agent", "general-agent"))?.defaultAccess)) || !active.enabled) throw new PlatformError("agent_not_authorized", 403);
    const scope = { agentId, releaseId: active.releaseId, storageDomainId: await this.configuredStorageDomain(agentId, await this.release(agentId, active.releaseId)) };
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
  async deploymentEnabled(binding:AgentExecutionBinding) {
    const policy=await this.get<{status:string}>("deployment-state",deploymentKey(binding));
    return !policy || policy.status==="ready";
  }
  async setDeploymentState(binding:AgentExecutionBinding,status:string,actor:string) {
    const key=deploymentKey(binding);
    if(!["ready","draining"].includes(status)) throw new PlatformError("invalid_deployment_status",400);
    if(!await this.get("deployment",key)) throw new PlatformError("unknown_deployment",404);
    const record={...executionScope(binding),runtimeId:binding.runtimeId,protocolVersion:2,status};
    await this.db.transaction(async()=>{
      await this.put("deployment-state",key,record);
      await this.audit(actor,"deployment.state",binding.agentId,record);
    });
  }
  async setRuntimeState(runtimeId: string, status: "ready" | "draining" | "offline", actor: string): Promise<void> {
    if (!(await this.list<AgentDeployment>("deployment")).some(d=>d.runtimeId===runtimeId)) throw new PlatformError("unknown_runtime", 404);
    if (!["ready", "draining", "offline"].includes(status)) throw new PlatformError("invalid_runtime_status", 400);
    await this.db.transaction(async () => { await this.put("runtime-state", runtimeId, { runtimeId, status }); await this.audit(actor, "runtime.state", runtimeId, { runtimeId, status }); });
  }

  async audit(actor: string, action: string, agentId: string, detail: unknown): Promise<void> {
    await this.put("audit", `${Date.now()}-${randomUUID()}`, { actor, action, agentId, detail, at: Date.now() });
  }
}
function releaseKey(agentId: string, releaseId: string): string { return createHash("sha256").update(canonicalJson([agentId, releaseId])).digest("hex"); }
function accessKey(tenant: string, user: string, agent: string): string { return createHash("sha256").update(canonicalJson([tenant, user, agent])).digest("hex"); }

export async function installPlatformSchema(db: SqlConnection): Promise<void> {
  const key = db.dialect === "tidb" ? "VARCHAR(191)" : "TEXT";
  const payload = db.dialect === "tidb" ? "LONGTEXT" : "TEXT";
  await db.exec(`CREATE TABLE IF NOT EXISTS mr_platform_records (kind ${key} NOT NULL, id ${key} NOT NULL, payload ${payload} NOT NULL, PRIMARY KEY(kind,id));
    CREATE TABLE IF NOT EXISTS mr_platform_task_bindings (task_id ${key} PRIMARY KEY REFERENCES mr_tasks(id) ON DELETE CASCADE, scope_json ${payload} NOT NULL, request_hash ${key} NOT NULL);
    CREATE TABLE IF NOT EXISTS mr_platform_assignment_bindings (assignment_id ${key} PRIMARY KEY REFERENCES mr_assignments(id) ON DELETE CASCADE, binding_json ${payload} NOT NULL, endpoint ${payload} NOT NULL);
    CREATE TABLE IF NOT EXISTS mr_platform_sessions (tenant_id ${key} NOT NULL, owner_user_id ${key} NOT NULL, conversation_id ${key} NOT NULL, scope_json ${payload} NOT NULL, PRIMARY KEY(tenant_id,owner_user_id,conversation_id));`);
}

export function deploymentKey(binding: AgentExecutionBinding) {
  return createHash("sha256").update(bindingKey(binding)).digest("hex");
}
