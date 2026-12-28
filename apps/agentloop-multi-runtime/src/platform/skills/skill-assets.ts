import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile, rm, rename, lstat, chmod } from "node:fs/promises";
import { join, dirname } from "node:path";
import { SKILL_DECLARATION_EDITOR_SCHEMA, inspectSkillPackage, copySkillPackage, makeSkillPackageReadOnly, removeSkillPackage, detectSkillDeclaration, parseSkillDeclaration, serializeSkillDeclaration, type SqlConnection, type SkillDeclaration } from "@zhujun/agentloop";
import { validateSkillArchive, safeArchivePath, isPrivateSkillPath } from "../../shared/skill-archive.mjs";
import { canonicalJson, PlatformError, type AgentRelease } from "../contracts.ts";
import type { AgentRegistry } from "../registry.ts";
import { parseSkillVersionPolicy } from "./contracts.ts";
import type { SkillAsset, SkillDraft, SkillVersion, SkillVersionPolicy, SkillBindingDraft, SkillDiagnostic, PreparedAgentSkill, SkillDeploymentOperation } from "./contracts.ts";
const digest = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");
const field = (value: unknown, key: string): string => { if (typeof value !== "string" || !value.trim() || value.length > 200) throw new PlatformError(`invalid_${key}`, 400); return value.trim(); };
const object = (value: unknown): Record<string, any> => { if (!value || typeof value !== "object" || Array.isArray(value)) throw new PlatformError("invalid_skill_request", 400); return value as Record<string, any>; };
export interface SkillDeploymentPort {
  supports(agentId: string): boolean;
  baseline(agentId: string): Promise<AgentRelease>;
  apply(draft: SkillBindingDraft, actor: string, key: string): Promise<SkillDeploymentOperation>;
}
/** Platform owns assets; the kernel owns task-level method selection and execution. */
export class SkillAssetService {
  deployment?: SkillDeploymentPort;
  readonly database: SqlConnection; readonly registry: AgentRegistry; readonly root: string;
  constructor(database: SqlConnection, registry: AgentRegistry, root: string) { this.database = database; this.registry = registry; this.root = root; }
  async cas(kind: string, id: string, before: unknown, after: unknown) {
    if (before === undefined) {
      try { await this.database.prepare("INSERT INTO mr_platform_records(kind,id,payload) VALUES (?,?,?)").run(kind, id, canonicalJson(after)); }
      catch (error) { const code = String((error as any).code); if (["23505", "ER_DUP_ENTRY", "ERR_SQLITE_ERROR"].includes(code)) throw new PlatformError("skill_revision_conflict", 409); throw error; }
    } else {
      const result = await this.database.prepare("UPDATE mr_platform_records SET payload = ? WHERE kind = ? AND id = ? AND payload = ?").run(canonicalJson(after), kind, id, canonicalJson(before));
      if (Number(result.changes) !== 1) throw new PlatformError("skill_revision_conflict", 409);
    }
  }
  blob(hash: string) { if (!/^[a-f0-9]{64}$/.test(hash)) throw new PlatformError("invalid_package_hash", 400); return join(this.root, "packages", hash); }
  private async freeze(directory: string) {
    const inspection = await inspectSkillPackage(directory), destination = this.blob(inspection.packageHash);
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
    const existing = await lstat(destination).catch(() => undefined);
    if (existing && (!existing.isDirectory() || existing.isSymbolicLink() || (await inspectSkillPackage(destination, { normalize: false })).packageHash !== inspection.packageHash)) throw new PlatformError("skill_package_hash_mismatch", 409);
    if (!existing) {
      const staging = await mkdtemp(join(dirname(destination), ".publish-"));
      try { const copy = await copySkillPackage(inspection, join(staging, "package"));
        await chmod(copy.root, 0o700);
        try { await rename(copy.root, destination); } catch (error) { if (!await lstat(destination).catch(() => undefined)) throw error; await removeSkillPackage(copy.root); }
        await makeSkillPackageReadOnly({ ...copy, root: destination });
      } finally { if (await lstat(join(staging, "package")).catch(() => undefined)) await removeSkillPackage(join(staging, "package")); await rm(staging, { recursive: true, force: true }); }
    }
    return inspection;
  }
  async asset(skillId: string) { const value = await this.registry.get<SkillAsset>("skill-asset", skillId); if (!value) throw new PlatformError("skill_not_found", 404); return value; }
  async version(versionId: string) { const value = await this.registry.get<SkillVersion>("skill-version", versionId); if (!value) throw new PlatformError("skill_version_not_found", 404); return value; }
  async policy(versionId: string): Promise<SkillVersionPolicy> { await this.version(versionId); const policy = await this.registry.get<SkillVersionPolicy>("skill-version-policy", versionId); return parseSkillVersionPolicy(policy, versionId); }
  async importDirectory(directory: string, namespace: string, origin: SkillAsset["origin"], actor: string) {
    const inspection = await inspectSkillPackage(directory, { normalize: false });
    if (inspection.files.some(isPrivateSkillPath)) throw new PlatformError("skill_package_private_files", 400);
    const declaration = inspection.declaration ?? detectSkillDeclaration(inspection.name, inspection.description, inspection.instructions, inspection.files, inspection.files.includes("agentloop.executors.json"));
    const skillId = digest([namespace, inspection.name]);
    const asset: SkillAsset = { skillId, namespace, key: inspection.name, displayName: inspection.name, origin, createdAt: Date.now() };
    const frozen = await this.freeze(directory);
    const draft: SkillDraft = { draftId: randomUUID(), skillId, sourceHash: frozen.packageHash, declaration, revision: 0, actor, createdAt: Date.now() };
    await this.database.transaction(async () => { if (!await this.registry.get("skill-asset", skillId)) await this.cas("skill-asset", skillId, undefined, asset); await this.cas("skill-draft", draft.draftId, undefined, draft); });
    return draft;
  }
  async upload(body: unknown, actor: string) {
    const input = object(body), name = field(input.archiveName, "archive_name");
    if (typeof input.archiveBase64 !== "string" || input.archiveBase64.length > 126 * 1024 * 1024 || !/^[A-Za-z0-9+/]+={0,2}$/.test(input.archiveBase64) || input.archiveBase64.length % 4) throw new PlatformError("skill_upload_invalid", 400);
    const bytes = Buffer.from(input.archiveBase64, "base64");
    const archive = await validateSkillArchive(bytes, { originalName: name });
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const staging = await mkdtemp(join(this.root, ".upload-"));
    try {
      for (const entry of archive.entries) { const path = join(staging, safeArchivePath(entry.path)); await mkdir(dirname(path), { recursive: true }); await writeFile(path, entry.data, { flag: "wx", mode: 0o600 }); }
      const roots = archive.entries.filter(entry => entry.path === "SKILL.md" || entry.path.endsWith("/SKILL.md")).map(entry => dirname(entry.path));
      if (!roots.length || roots.some((root, index) => roots.some((other, j) => j !== index && (root === "." || other.startsWith(root + "/"))))) throw new PlatformError("skill_upload_package_layout_invalid", 400);
      const drafts: SkillDraft[] = [], diagnostics: { package: string; code: string }[] = [];
      for (const root of roots) { try { drafts.push(await this.importDirectory(join(staging, root), "platform", "host", actor)); } catch (error) { diagnostics.push({ package: root, code: (error as any).code ?? "skill_package_invalid" }); } }
      return { drafts, diagnostics };
    } finally { await rm(staging, { recursive: true, force: true }); }
  }
  async updateDraft(id: string, body: unknown, actor: string) {
    const before = await this.registry.get<SkillDraft>("skill-draft", id); if (!before) throw new PlatformError("skill_draft_not_found", 404);
    const input = object(body);
    if (before.publishedVersionId) throw new PlatformError("skill_draft_already_published", 409);
    if (input.expectedRevision !== before.revision) throw new PlatformError("skill_revision_conflict", 409);
    const declaration = parseSkillDeclaration(input.declaration);
    if (canonicalJson(declaration.identity) !== canonicalJson(before.declaration.identity)) throw new PlatformError("skill_identity_readonly", 400);
    const next = { ...before, declaration, revision: before.revision + 1 };
    await this.database.transaction(async () => { await this.cas("skill-draft", id, before, next); await this.registry.audit(actor, "skill.draft.update", before.skillId, { draftId: id, revision: next.revision }); });
    return next;
  }
  async publish(id: string, body: unknown, actor: string) {
    const input = object(body), before = await this.registry.get<SkillDraft>("skill-draft", id); if (!before) throw new PlatformError("skill_draft_not_found", 404);
    const version = field(input.version, "skill_version");
    if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(version)) throw new PlatformError("invalid_skill_version", 400);
    const prerelease = version.split("+")[0].match(/^\d+\.\d+\.\d+-(.*)$/)?.[1];
    if (prerelease?.split(".").some(part => /^\d+$/.test(part) && part.length > 1 && part.startsWith("0"))) throw new PlatformError("invalid_skill_version", 400);
    if (before.publishedVersionId) { const existing = await this.version(before.publishedVersionId); if (existing.version !== version) throw new PlatformError("skill_draft_already_published", 409); return existing; }
    if (input.expectedRevision !== before.revision) throw new PlatformError("skill_revision_conflict", 409);
    const staging = await mkdtemp(join(this.root, ".version-"));
    try {
      const source = this.blob(before.sourceHash), original = await inspectSkillPackage(source, { normalize: false });
      if (original.packageHash !== before.sourceHash) throw new PlatformError("skill_package_hash_mismatch", 409);
      for (const file of original.files) { const target = join(staging, file); await mkdir(dirname(target), { recursive: true }); await writeFile(target, await readFile(join(source, file)), { mode: 0o600 }); }
      await writeFile(join(staging, "agentloop.skill.json"), serializeSkillDeclaration(before.declaration), { mode: 0o600 });
      const frozen = await this.freeze(staging), versionId = digest([before.skillId, version]);
      const next: SkillVersion = { versionId, skillId: before.skillId, version, packageHash: frozen.packageHash, declaration: before.declaration, files: frozen.files, publishedAt: Date.now(), publishedBy: actor, sourceHash: before.sourceHash };
      await this.database.transaction(async () => {
        const prior = await this.registry.get<SkillVersion>("skill-version", versionId);
        if (prior && prior.packageHash !== next.packageHash) throw new PlatformError("skill_version_conflict", 409);
        if (!prior) { await this.cas("skill-version", versionId, undefined, next); await this.cas("skill-version-policy", versionId, undefined, { versionId, status: "available", revision: 0, reason: "" }); }
        await this.cas("skill-draft", id, before, { ...before, publishedVersionId: versionId, revision: before.revision + 1 });
        await this.registry.audit(actor, "skill.version.publish", before.skillId, { versionId, version, packageHash: next.packageHash });
      });
      return this.version(versionId);
    } finally { await rm(staging, { recursive: true, force: true }); }
  }
  async registerSource(directory: string, namespace: string, origin: SkillAsset["origin"]) {
    const inspection = await inspectSkillPackage(directory), skillId = digest([namespace, inspection.name]);
    const existing = (await this.registry.list<SkillVersion>("skill-version")).find(version => version.skillId === skillId && version.sourceHash === inspection.packageHash);
    if (existing) return existing;
    const draft = await this.importDirectory(directory, namespace, origin, "deployment-import");
    return this.publish(draft.draftId, { version: `0.0.0-import.h${inspection.packageHash.slice(0, 16)}`, expectedRevision: 0 }, "deployment-import");
  }
  async references(skillId: string) {
    await this.asset(skillId); const versions = (await this.registry.list<SkillVersion>("skill-version")).filter(v => v.skillId === skillId), ids = new Set(versions.map(v => v.versionId));
    const active = await this.registry.list<{ agentId: string; releaseId: string }>("active");
    return (await this.registry.list<AgentRelease>("release")).filter(release => release.skillBindings?.some(binding => ids.has(binding.versionId))).map(release => ({ agentId: release.agentId, releaseId: release.releaseId, current: active.some(a => a.agentId === release.agentId && a.releaseId === release.releaseId) }));
  }
  async snapshot() {
    const [assets, versions, releases, active, policies, drafts] = await Promise.all([
      this.registry.list<SkillAsset>("skill-asset"), this.registry.list<SkillVersion>("skill-version"), this.registry.list<AgentRelease>("release"),
      this.registry.list<{agentId:string;releaseId:string}>("active"), this.registry.list<SkillVersionPolicy>("skill-version-policy"), this.registry.list<SkillDraft>("skill-draft"),
    ]);
    const byVersion = new Map(versions.map(version => [version.versionId, version]));
    const byPolicy = new Map(policies.map(policy => [policy.versionId, policy]));
    for (const version of versions) parseSkillVersionPolicy(byPolicy.get(version.versionId), version.versionId);
    return { editorSchema: SKILL_DECLARATION_EDITOR_SCHEMA, assets: assets.map(asset => ({ ...asset,
      references: releases.filter(release => release.skillBindings?.some(binding => byVersion.get(binding.versionId)?.skillId === asset.skillId)).map(release => ({agentId:release.agentId,releaseId:release.releaseId,current:active.some(value=>value.agentId===release.agentId&&value.releaseId===release.releaseId)})),
    })), versions: versions.map(version => ({ ...version, policy: byPolicy.get(version.versionId)! })), drafts: drafts.filter(draft => !draft.publishedVersionId) };
  }
  async bindingDraft(agentId: string): Promise<SkillBindingDraft> {
    const current = await this.registry.get<{ releaseId: string }>("active", agentId);
    const release = current ? await this.registry.release(agentId, current.releaseId) : undefined;
    const saved = await this.registry.get<SkillBindingDraft>("agent-skill-draft", agentId);
    return saved ?? { agentId, baseReleaseId: release?.releaseId ?? "", bindings: [...release?.skillBindings ?? (this.deployment?.supports(agentId) ? (await this.deployment.baseline(agentId)).skillBindings : []) ?? []], revision: 0 };
  }
  async saveBinding(agentId: string, body: unknown, actor: string) {
    if (!await this.registry.get("manifest", agentId)) throw new PlatformError("agent_not_found", 404);
    const input = object(body), before = await this.registry.get<SkillBindingDraft>("agent-skill-draft", agentId), current = await this.bindingDraft(agentId);
    if (input.expectedRevision !== current.revision || input.baseReleaseId !== current.baseReleaseId) throw new PlatformError("binding_baseline_changed", 409);
    if (!Array.isArray(input.bindings) || input.bindings.length > 512 || input.bindings.some((b: any) => !b || typeof b.versionId !== "string" || Object.keys(b).some(k => k !== "versionId"))) throw new PlatformError("invalid_skill_bindings", 400);
    const next: SkillBindingDraft = { agentId, baseReleaseId: current.baseReleaseId, bindings: input.bindings.map((b: any) => ({ versionId: b.versionId })).sort((a: {versionId:string}, b: {versionId:string}) => a.versionId.localeCompare(b.versionId)), revision: current.revision + 1 };
    await this.database.transaction(async () => { await this.cas("agent-skill-draft", agentId, before, next); await this.registry.audit(actor, "agent.skills.draft", agentId, { revision: next.revision, bindings: next.bindings }); }); return next;
  }
  async check(draft: SkillBindingDraft) {
    const diagnostics: SkillDiagnostic[] = [], selected: SkillVersion[] = [], names = new Map<string, number>();
    const seen = new Set<string>();
    for (const [index, binding] of draft.bindings.entries()) { const path = `bindings[${index}]`;
      try { const version = await this.version(binding.versionId), policy = await this.policy(version.versionId);
        if (seen.has(version.versionId)) diagnostics.push({ path, code: "skill_version_duplicate", message: "同一版本重复选择" }); seen.add(version.versionId);
        if (policy.status !== "available") diagnostics.push({ path, code: `skill_version_${policy.status}`, message: "该版本不再允许新增绑定" });
        const name = version.declaration.identity.name;
        if (names.has(name)) diagnostics.push({ path, code: "skill_name_conflict", message: `名称 ${name} 与第 ${names.get(name)! + 1} 项冲突` }); names.set(name, index); selected.push(version);
      } catch (error) { diagnostics.push({ path, code: (error as any).code ?? "skill_version_not_found", message: "版本不存在或不可读取" }); }
    }
    for (const [i, version] of selected.entries()) for (const dependency of version.declaration.workflow.requiredSkills) if (!names.has(dependency)) diagnostics.push({ path: `bindings[${i}].workflow.requiredSkills`, code: "skill_dependency_missing", message: `缺少依赖 ${dependency}` });
    const visiting = new Set<string>(), visited = new Set<string>();
    const visit = (name: string) => { if (visiting.has(name)) { diagnostics.push({ path: "bindings", code: "skill_dependency_cycle", message: `依赖循环包含 ${name}` }); return; } if (visited.has(name)) return; visiting.add(name); const version = selected.find(v => v.declaration.identity.name === name); for (const dep of version?.declaration.workflow.requiredSkills ?? []) visit(dep); visiting.delete(name); visited.add(name); };
    for (const name of names.keys()) visit(name);
    return { valid: !diagnostics.length, diagnostics, versions: selected };
  }
  async prepared(bindings: readonly { versionId: string }[]): Promise<PreparedAgentSkill[]> {
    return Promise.all(bindings.map(async ({ versionId }) => { const version = await this.version(versionId), asset = await this.asset(version.skillId); if ((await this.policy(versionId)).status === "revoked") throw new PlatformError("skill_version_revoked", 403); return { versionId, skillId: version.skillId, name: version.declaration.identity.name, packageHash: version.packageHash, declaration: version.declaration, packageRoot: this.blob(version.packageHash), origin: asset.origin }; }));
  }
  async route(method: string | undefined, path: string, body: unknown, actor: string): Promise<unknown> {
    const url = new URL(path, "http://platform.local"), relative = url.pathname.replace("/v1/platform/admin", ""), input = body === undefined ? {} : object(body);
    if (method === "GET" && relative === "/skills") return this.snapshot();
    if (method === "POST" && relative === "/skill-drafts") return this.upload(body, actor);
    let match = relative.match(/^\/skill-drafts\/([^/]+)(\/publish)?$/);
    if (match) { if (match[2] && method === "POST") return this.publish(match[1], body, actor); if (!match[2] && method === "POST") return this.updateDraft(match[1], body, actor); if (method === "GET") { const draft = await this.registry.get("skill-draft", match[1]); if (!draft) throw new PlatformError("skill_draft_not_found", 404); return draft; } }
    match = relative.match(/^\/skills\/([^/]+)\/references$/); if (match && method === "GET") return { references: await this.references(match[1]) };
    match = relative.match(/^\/skill-versions\/([^/]+)(\/(policy|files))?$/);
    if (match) { const version = await this.version(match[1]); if (method === "POST" && match[3] === "policy") { const before = await this.registry.get<SkillVersionPolicy>("skill-version-policy", version.versionId), policy = await this.policy(version.versionId); if (input.expectedRevision !== policy.revision || !["available", "retired", "revoked"].includes(input.status)) throw new PlatformError("skill_revision_conflict", 409); const next = { ...policy, status: input.status, reason: String(input.reason ?? "").slice(0, 2000), revision: policy.revision + 1 }; await this.database.transaction(async () => { await this.cas("skill-version-policy", version.versionId, before, next); await this.registry.audit(actor, "skill.version.policy", version.skillId, next); }); return next; }
      if (method === "GET" && match[3] === "files") { const file = safeArchivePath(url.searchParams.get("path") ?? ""); if (!version.files.includes(file)) throw new PlatformError("skill_file_not_found", 404); const content = await readFile(join(this.blob(version.packageHash), file)); if (content.length > 256 * 1024 || content.includes(0)) throw new PlatformError("skill_file_preview_unavailable", 400); return { path: file, content: content.toString("utf8") }; }
      if (method === "GET") return { ...version, policy: await this.policy(version.versionId) };
    }
    match = relative.match(/^\/agents\/([^/]+)\/skill-draft(?:\/(check|apply|reset))?$/);
    if (match) { const agentId = decodeURIComponent(match[1]); if (!await this.registry.get("manifest", agentId)) throw new PlatformError("agent_not_found", 404);
      if (method === "GET") return { ...await this.bindingDraft(agentId), currentReleaseId: (await this.registry.get<{ releaseId: string }>("active", agentId))?.releaseId, currentReleaseSchema: await this.registry.get<{ releaseId: string }>("active", agentId).then(active => active ? this.registry.release(agentId, active.releaseId).then(release => release.schema) : undefined), deploymentAvailable: this.deployment?.supports(agentId) ?? false, settings: await this.registry.agentSettings(agentId), ...await this.snapshot() };
      if (method === "POST" && !match[2]) return this.saveBinding(agentId, body, actor);
      if (method === "POST" && match[2] === "reset") { const before = await this.registry.get<SkillBindingDraft>("agent-skill-draft", agentId), current = await this.registry.get<{ releaseId: string }>("active", agentId); if (input.expectedRevision !== (before?.revision ?? 0)) throw new PlatformError("skill_revision_conflict", 409); const release = current ? await this.registry.release(agentId, current.releaseId) : undefined; const next = { agentId, baseReleaseId: current?.releaseId ?? "", bindings: [...release?.skillBindings ?? (this.deployment?.supports(agentId) ? (await this.deployment.baseline(agentId)).skillBindings : []) ?? []], revision: (before?.revision ?? 0) + 1 }; await this.cas("agent-skill-draft", agentId, before, next); return next; }
      const draft = await this.bindingDraft(agentId);
      if (method === "POST" && match[2] === "check") return this.check(draft);
      if (method === "POST" && match[2] === "apply") { if (!this.deployment) throw new PlatformError("skill_deployment_not_configured", 503); if (input.expectedRevision !== draft.revision) throw new PlatformError("skill_revision_conflict", 409); return this.deployment.apply(draft, actor, field(input.idempotencyKey, "idempotency_key")); }
    }
    match = relative.match(/^\/operations\/([^/]+)$/); if (match && method === "GET") { const op = await this.registry.get("skill-deployment-operation", match[1]); if (!op) throw new PlatformError("operation_not_found", 404); return op; }
    throw new PlatformError("unknown_skill_action", 404);
  }
}
