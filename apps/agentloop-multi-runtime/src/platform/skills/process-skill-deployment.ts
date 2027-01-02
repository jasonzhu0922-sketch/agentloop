import {builtinRelease} from "../builtin-general.ts";
import { createHash } from "node:crypto";
import { localServiceEnvironment } from "../../shared/service-environment.mjs";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { readFile, writeFile, mkdir, open } from "node:fs/promises";
import { join, resolve, dirname } from "node:path";
import { bundledSkillDirectories } from "@zhujun/agentloop-skills";
import { discoverSkillDirectory } from "@zhujun/agentloop";
import { canonicalJson, PlatformError, type AgentRelease, type AgentDeployment } from "../contracts.ts";
import type { ControlPlaneStore } from "../../router/persistence/control-plane-store.ts";
import type { SkillAssetService, SkillDeploymentPort } from "./skill-assets.ts";
import type { SkillBindingDraft, SkillDeploymentOperation, PreparedAgentSkill } from "./contracts.ts";
export interface SkillHostTemplate { agentId: string; hostConfigPath?: string; environment: Record<string, string>; skillDirectories?: string[]; modelCredentialKeys?: string[] }
interface Launch { runtimeId: string; agentId: string; configPath: string; port: number; operationId: string; workspaceRoot: string }
const hash = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");
/** Trusted, same-machine deployment adapter. No request-supplied commands, modules, env or paths. */
export class ProcessSkillDeployment implements SkillDeploymentPort {
  private readonly baselines = new Map<string, AgentRelease>();
  private readonly configs = new Map<string, any>();
  private readonly children = new Map<string, ChildProcess>();
  private readonly pending = new Set<Promise<void>>();
  private closed = false;
  readonly assets: SkillAssetService; readonly store: ControlPlaneStore; readonly deployments: AgentDeployment[]; readonly appRoot: string; readonly templates: readonly SkillHostTemplate[];
  constructor(assets: SkillAssetService, store: ControlPlaneStore, deployments: AgentDeployment[], appRoot: string, templates: readonly SkillHostTemplate[]) { this.assets = assets; this.store = store; this.deployments = deployments; this.appRoot = appRoot; this.templates = templates; }
  async initialize() {
    for (const template of this.templates) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,190}$/.test(template.agentId) || this.configs.has(template.agentId)) throw new PlatformError("invalid_skill_host_template", 500);
      let raw = template.hostConfigPath ? JSON.parse(await readFile(resolve(this.appRoot, template.hostConfigPath), "utf8")) : undefined;
      const active = await this.assets.registry.get<{releaseId:string}>("active", template.agentId);
      const managed = active && (await this.assets.registry.release(template.agentId, active.releaseId)).schema === "agentloop.agentRelease/v2";
      if (managed) {
        const deployments = this.deployments.filter(value => value.agentId === template.agentId && value.releaseId === active.releaseId);
        for (const deployment of deployments) { const launch = await this.assets.registry.get<Launch>("skill-runtime-launch", deployment.runtimeId); if (launch) { raw = JSON.parse(await readFile(launch.configPath, "utf8")); break; } }
      }
      if (raw) {
        const entries = raw.instances?.filter((entry: any) => entry.deployment.agentId===template.agentId && (!managed || entry.deployment.releaseId===active?.releaseId));
        if (raw.schema!=="agentloop.agentHost/v2" || entries?.length!==1) throw new PlatformError("skill_host_template_mismatch",500);
        raw=entries[0];
      }
      if (raw && raw.deployment.agentId !== template.agentId) throw new PlatformError("skill_host_template_mismatch", 500);
      if (!raw && template.agentId !== "general-agent") throw new PlatformError("skill_host_template_required", 500);
      const modulePath = raw?.modulePath ? resolve(dirname(resolve(this.appRoot, template.hostConfigPath ?? "host.json")), raw.modulePath) : undefined;
      this.configs.set(template.agentId, { ...raw, modulePath });
      const kernelRoots = bundledSkillDirectories();
      const sources: { path: string; namespace: string; origin: "kernel" | "agent" | "host" }[] = [];
      for (const root of kernelRoots) for (const item of await discoverSkillDirectory(root)) sources.push({ path: item.sourceDirectory, namespace: "agentloop", origin: "kernel" });
      for (const root of template.skillDirectories ?? []) for (const item of await discoverSkillDirectory(resolve(this.appRoot, root))) sources.push({ path: item.sourceDirectory, namespace: "platform", origin: "host" });
      if (raw && modulePath) for (const item of await discoverSkillDirectory(join(dirname(modulePath), "skills")).catch(() => [])) sources.push({ path: item.sourceDirectory, namespace: `agent-${template.agentId}`, origin: "agent" });
      const settings = await this.assets.registry.agentSettings(template.agentId);
      const catalog = raw ? await this.assets.registry.get<{skills:{name:string;packageHash?:string;origin?:string}[]}>(
        "skill-catalog", hash([template.agentId,raw.release.releaseId])) : undefined;
      const versions = [];
      for (const source of sources) {
        const version = await this.assets.registerSource(source.path, source.namespace, source.origin);
        const selected = raw
          ? catalog?.skills.some(item => item.origin === source.origin && item.name === version.declaration.identity.name && item.packageHash === version.sourceHash)
          : source.origin === "kernel";
        if (selected && (settings.skillNames.includes("*") || settings.skillNames.includes(version.declaration.identity.name))) versions.push(version);
      }
      const module = raw?.release.module ?? (await builtinRelease()).module;
      this.baselines.set(template.agentId, { ...(raw?.release ?? { schema: "agentloop.agentRelease/v1", agentId: template.agentId, releaseId: "", module, kernel: "installed", skills: "imported", python: "host", executionConfig: "host", modelKeys: [] }), skillBindings: raw?.release.skillBindings ?? versions.map(v => ({ versionId: v.versionId })) });
    }
  }
  supports(agentId: string) { return this.templates.some(template => template.agentId === agentId); }
  async baseline(agentId: string) {
    const current = await this.assets.registry.get<{ releaseId: string }>("active", agentId);
    const release = current ? await this.assets.registry.release(agentId, current.releaseId) : undefined;
    if (release?.schema === "agentloop.agentRelease/v2") return release;
    const baseline = this.baselines.get(agentId); if (!baseline) throw new PlatformError("skill_deployment_not_configured", 503);
    return { ...baseline, releaseId: current?.releaseId ?? "" };
  }
  async apply(draft: SkillBindingDraft, actor: string, key: string) {
    if (!this.templates.some(t => t.agentId === draft.agentId)) throw new PlatformError("skill_deployment_not_configured", 503);
    const operationId = hash([draft.agentId, key]), prior = await this.assets.registry.get<SkillDeploymentOperation>("skill-deployment-operation", operationId);
    if (prior) { const requestHash = await this.assets.registry.get<{ hash: string }>("skill-deployment-request", operationId); if (requestHash?.hash !== hash(draft)) throw new PlatformError("skill_idempotency_conflict", 409); return prior; }
    const current = await this.assets.registry.get<{ releaseId: string }>("active", draft.agentId);
    if ((current?.releaseId ?? "") !== draft.baseReleaseId) throw new PlatformError("binding_baseline_changed", 409);
    const check = await this.assets.check(draft); if (!check.valid) throw Object.assign(new PlatformError("skill_binding_invalid", 400), { details: check.diagnostics });
    const baseline = await this.baseline(draft.agentId);
    const releaseId = `skills-${hash([baseline.module, baseline.kernel, baseline.python, baseline.executionConfig, draft.bindings]).slice(0, 24)}`;
    const operation: SkillDeploymentOperation = { operationId, agentId: draft.agentId, releaseId, baseReleaseId: draft.baseReleaseId, actor, status: "preparing", phase: "preparing_runtime", createdAt: Date.now(), updatedAt: Date.now() };
    await this.assets.database.transaction(async () => { await this.assets.cas("skill-deployment-request", operationId, undefined, { hash: hash(draft) }); await this.assets.cas("skill-deployment-operation", operationId, undefined, operation); });
    // The durable operation is committed before any process can start.
    const work = this.run(operation, draft, baseline); this.pending.add(work);
    void work.finally(() => this.pending.delete(work)).catch(() => {});
    return operation;
  }
  private async run(operation: SkillDeploymentOperation, draft: SkillBindingDraft, baseline: AgentRelease) {
    try {
      const prepared = await this.assets.prepared(draft.bindings), release: AgentRelease = { ...baseline, schema: "agentloop.agentRelease/v2", releaseId: operation.releaseId, skillBindings: draft.bindings, skills: hash(draft.bindings), packagedAt: Date.now() };
      const prior = await this.assets.registry.get<AgentRelease>("release", hash([draft.agentId, release.releaseId]));
      await this.assets.registry.registerRelease(prior ?? release);
      const template = this.templates.find(t => t.agentId === draft.agentId)!, raw = this.configs.get(draft.agentId);
      const port = await freePort(), runtimeId = `skill-${operation.operationId.slice(0, 20)}`;
      const serviceTokenEnv = raw?.deployment?.serviceTokenEnv ?? this.deployments.find(d => d.agentId === draft.agentId && d.releaseId === draft.baseReleaseId)?.serviceTokenEnv ?? "RUNTIME_DISPATCH_TOKEN";
      if (!process.env[serviceTokenEnv] || process.env[serviceTokenEnv]!.length < 16) throw new PlatformError("service_identity_unavailable", 503);
      const deployment: AgentDeployment = { agentId: draft.agentId, releaseId: release.releaseId, runtimeId, storageDomainId: raw?.deployment?.storageDomainId ?? "general-managed", protocolVersion: 2, endpoint: `http://127.0.0.1:${port}`, serviceTokenEnv, modelKeys: baseline.modelKeys, capabilities: raw?.deployment?.capabilities ?? [] };
      await this.assets.registry.registerDeployment(deployment); this.deployments.push(deployment);
      await this.store.seedRuntimes([{ id: runtimeId, endpoint: deployment.endpoint, profile: "general", capabilities: deployment.capabilities, maxConcurrentRuns: Number(template.environment.MAX_CONCURRENT_RUNS ?? 2), status: "ready", activeRunCount: 0 }]);
      const directory = join(this.assets.root, "runtimes", runtimeId); await mkdir(directory, { recursive: true, mode: 0o700 });
      const configPath = join(directory, "host.json");
      await writeFile(configPath, JSON.stringify({ schema: "agentloop.agentHost/v2", runtimeId, instances:[{deployment, release: prior ?? release, modulePath: raw?.modulePath, moduleConfig: raw?.moduleConfig, serviceConnectionIds:raw?.serviceConnectionIds, preparedSkills: prepared }] }), { mode: 0o600, flag: "wx" });
      const launch: Launch = { runtimeId, agentId: draft.agentId, configPath, port, operationId: operation.operationId, workspaceRoot: template.environment.WORKSPACE_ROOT ?? join(directory, "workspace") };
      await this.assets.registry.put("skill-runtime-launch", runtimeId, launch, true);
      await this.launch(launch, prepared);
      for (let attempt = 0; attempt < 120; attempt++) {
        if (this.closed) throw new PlatformError("skill_deployment_interrupted", 503);
        const child = this.children.get(runtimeId); if (child?.exitCode !== null || child?.signalCode) {
          const diagnostic = await readFile(join(directory, "startup-failure.json"), "utf8").then(raw => JSON.parse(raw), () => undefined);
          throw new PlatformError(typeof diagnostic?.code === "string" && /^[A-Za-z0-9_.:-]{1,500}$/.test(diagnostic.code) ? diagnostic.code : "skill_runtime_start_failed", 503);
        }
        if (await this.store.deploymentReady(deployment)) break;
        if (attempt === 119) throw new PlatformError("release_readiness_failed", 503);
        await new Promise(resolve => setTimeout(resolve, 500));
      }
      // A readiness receipt cannot restore a policy revoked while the process started.
      const checked = await this.assets.check(draft); if (!checked.valid) throw new PlatformError("skill_binding_changed", 409);
      await this.assets.database.transaction(async () => {
        const current = await this.assets.registry.get<{ agentId: string; releaseId: string; enabled: boolean }>("active", draft.agentId);
        if ((current?.releaseId ?? "") !== draft.baseReleaseId) throw new PlatformError("binding_baseline_changed", 409);
        await this.assets.cas("active", draft.agentId, current, { agentId: draft.agentId, releaseId: release.releaseId, enabled: current?.enabled ?? true });
        const saved = await this.assets.registry.get<SkillBindingDraft>("agent-skill-draft", draft.agentId);
        if (saved?.revision === draft.revision) await this.assets.cas("agent-skill-draft", draft.agentId, saved, { ...saved, baseReleaseId: release.releaseId, revision: saved.revision + 1 });
        await this.assets.registry.put("skill-deployment-operation", operation.operationId, { ...operation, status: "succeeded", phase: "active", updatedAt: Date.now() });
        await this.assets.registry.audit(operation.actor, "agent.skills.apply", draft.agentId, { operationId: operation.operationId, before: draft.baseReleaseId, releaseId: release.releaseId });
      });
    } catch (error) {
      await this.stopChild(`skill-${operation.operationId.slice(0, 20)}`);
      await this.assets.registry.put("skill-deployment-operation", operation.operationId, { ...operation, status: "failed", phase: "failed", error: (error as any).code ?? "skill_deployment_failed", updatedAt: Date.now() });
    }
  }
  private async launch(launch: Launch, prepared: PreparedAgentSkill[]) {
    const template = this.templates.find(t => t.agentId === launch.agentId); if (!template) throw new PlatformError("skill_host_template_required", 503);
    const directory = dirname(launch.configPath), log = await open(join(directory, "runtime.log"), "a", 0o600);
    const deployment = this.deployments.find(d => d.runtimeId === launch.runtimeId)!;
    const env: Record<string, string | undefined> = { ...process.env, ...template.environment, HOST: "127.0.0.1", PORT: String(launch.port), RUNTIME_ID: launch.runtimeId, WORKSPACE_ROOT: launch.workspaceRoot, AGENT_HOST_CONFIG_PATH: launch.configPath, SKILL_STARTUP_DIAGNOSTIC_PATH: join(directory, "startup-failure.json"),
      RUNTIME_DISPATCH_TOKEN: process.env[deployment.serviceTokenEnv], DATABASE_PATH: join(directory, "state.db"), RUNTIME_CATALOGUE_FILE: join(directory, "catalogue.db"), SKILL_PACKAGE_STORE_ROOT: join(directory, "skill-packages"), RUNTIME_ARCHIVE_ROOT: join(directory, "archive"), AGENTLOOP_RUNTIME_REDIS_NAMESPACE: `agentloop-runtime-state:${launch.runtimeId}`, PLATFORM_MODEL_CATALOG_ENABLED: template.environment.PLATFORM_MODEL_CATALOG_ENABLED ?? "1" };
    delete env.SKILL_DEPLOYMENT_TEMPLATES;
    const child = spawn(process.execPath, [join(this.appRoot, "src/runtime-host/main.ts")], { cwd: this.appRoot, env: localServiceEnvironment("host", env, [], { modelCredentialKeys: template.modelCredentialKeys ?? [] }), stdio: ["ignore", log.fd, log.fd] });
    this.children.set(launch.runtimeId, child); child.once("error", () => {}); child.once("exit", () => { void log.close(); });
  }
  async restore() {
    for (const launch of await this.assets.registry.list<Launch>("skill-runtime-launch")) {
      let operation = await this.assets.registry.get<SkillDeploymentOperation>("skill-deployment-operation", launch.operationId);
      if (!operation || !this.templates.some(t => t.agentId === launch.agentId)) continue;
      if (operation.status === "preparing") {
        const active = await this.assets.registry.get<{ releaseId: string }>("active", launch.agentId);
        await this.assets.registry.put("skill-deployment-operation", operation.operationId, { ...operation, status: active?.releaseId === operation.releaseId ? "succeeded" : "failed", phase: active?.releaseId === operation.releaseId ? "active" : "interrupted", error: active?.releaseId === operation.releaseId ? undefined : "skill_deployment_interrupted", updatedAt: Date.now() });
      }
      operation = await this.assets.registry.get<SkillDeploymentOperation>("skill-deployment-operation", launch.operationId);
      if (operation?.status !== "succeeded") continue;
      const config = JSON.parse(await readFile(launch.configPath, "utf8"));
      if (await this.store.deploymentReady(config.instances[0].deployment)) continue;
      await this.launch(launch, config.instances[0].preparedSkills);
    }
  }
  private async stopChild(id: string, force = true) {
    const child = this.children.get(id); if (!child || child.exitCode !== null || child.signalCode) return;
    await new Promise<void>(resolve => { const timer = force ? setTimeout(() => { child.kill("SIGKILL"); }, 5000) : undefined; child.once("exit", () => { clearTimeout(timer); resolve(); }); child.kill("SIGTERM"); });
  }
  async close() { this.closed = true; await Promise.all([...this.children.keys()].map(id => this.stopChild(id, false))); await Promise.allSettled([...this.pending]); }
}
async function freePort(): Promise<number> { const server = createServer(); return new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => { const port = (server.address() as { port: number }).port; server.close(error => error ? reject(error) : resolve(port)); }); }); }
