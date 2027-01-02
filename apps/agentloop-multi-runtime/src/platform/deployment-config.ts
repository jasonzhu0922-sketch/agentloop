import {builtinRelease} from "./builtin-general.ts";
import { verifyExternalModule } from "./module-package.ts";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { assertScope, PlatformError, type AgentDeployment, type AgentManifest, type AgentRelease } from "./contracts.ts";
import type { AgentRegistry } from "./registry.ts";
import { bindingKey, generalAgentModule, type AgentModule } from "@zhujun/agentloop-agent";

export interface AgentPlatformConfig {
  schema: "agentloop.platformConfig/v3";
  legacyGeneral: boolean;
  agents: readonly AgentManifest[];
  releases: readonly AgentRelease[];
  runtimes: readonly { runtimeId:string; endpoint:string; serviceTokenEnv:string; maxConcurrentRuns:number }[];
  deployments: readonly Omit<AgentDeployment,"endpoint"|"serviceTokenEnv">[];
  /** Legacy bootstrap selection for Agents without a current deployment. */
  initialActive: readonly { agentId: string; releaseId: string }[];
  /** One desired current release per Agent, applied by trusted deployment configuration. */
  currentReleases?: readonly { agentId: string; releaseId: string }[];
}
function assertPlatformConfig(value: unknown): asserts value is AgentPlatformConfig {
  if (!value || typeof value !== "object") throw new PlatformError("invalid_platform_config", 400);
  const config = value as Record<string, unknown>;
  if (Object.hasOwn(config, "grants")) throw new PlatformError("legacy_agent_grants_removed", 400);
  if (config.schema !== "agentloop.platformConfig/v3" || typeof config.legacyGeneral !== "boolean" || !["agents", "releases", "runtimes", "deployments", "initialActive"].every(key => Array.isArray(config[key]))) throw new PlatformError("invalid_platform_config", 400);
}
export async function readPlatformConfig(path: string): Promise<AgentPlatformConfig> {
  const config: unknown = JSON.parse(await readFile(path, "utf8"));
  assertPlatformConfig(config);
  return config;
}
export async function registerPlatformConfig(registry: AgentRegistry, config: AgentPlatformConfig, options: { localLatestReportAgent?: boolean } = {}): Promise<void> {
  assertPlatformConfig(config);
  const currentReleases = config.currentReleases ?? [];
  if (!Array.isArray(currentReleases) || new Set(currentReleases.map(release => release.agentId)).size !== currentReleases.length
    || currentReleases.some(release => !config.deployments.some(deployment =>
      deployment.agentId === release.agentId && deployment.releaseId === release.releaseId))) {
    throw new PlatformError("invalid_current_releases", 400);
  }
  const nodes=new Map(config.runtimes.map(node=>[node.runtimeId,node]));
  const keys=new Set(config.deployments.map(bindingKey));
  if (nodes.size!==config.runtimes.length || keys.size!==config.deployments.length ||
    new Set(config.runtimes.map(node=>node.endpoint)).size!==nodes.size ||
    config.runtimes.some(node=>!Number.isSafeInteger(node.maxConcurrentRuns)||node.maxConcurrentRuns<1))
    throw new PlatformError("invalid_runtime_config",400);
  for (const agent of config.agents) await registry.registerAgent(agent);
  for (const release of config.releases) await registry.registerRelease(release);
  for (const deployment of config.deployments) {
    const node=nodes.get(deployment.runtimeId);
    if (!node || "endpoint" in deployment || "serviceTokenEnv" in deployment || "maxConcurrentRuns" in deployment) throw new PlatformError("invalid_deployment_node",400);
    await registry.registerDeployment({...deployment,endpoint:node.endpoint,serviceTokenEnv:node.serviceTokenEnv});
  }
  for (const current of currentReleases) {
    const active = await registry.get<{releaseId:string}>("active", current.agentId);
    // Explicit source refresh can advance its legacy bootstrap deployment, but never a managed binding.
    const sourceRefresh = options.localLatestReportAgent && current.agentId === "report-agent" && active
      && (await registry.release(current.agentId, active.releaseId)).schema === "agentloop.agentRelease/v1";
    if (!active || sourceRefresh) await registry.activate(current.agentId, current.releaseId, "deployment-config", "deploy");
  }
  for (const active of config.initialActive) if (!await registry.get("active", active.agentId)) await registry.activate(active.agentId, active.releaseId, "deployment-bootstrap");
}
export interface HostEntry {
  deployment: AgentDeployment;
  release: AgentRelease;
  modulePath?: string;
  moduleConfig?: Readonly<Record<string, unknown>>;
  serviceConnectionIds?: readonly string[];
  maxConcurrentRuns?: number;
  preparedSkills?: readonly import("./skills/contracts.ts").PreparedAgentSkill[];
}
export async function readHostEntries(path:string,runtimeId:string) {
  const raw=JSON.parse(await readFile(path,"utf8"));
  if(raw.schema!=="agentloop.agentHost/v2" || raw.runtimeId!==runtimeId || !Array.isArray(raw.instances) || !raw.instances.length)
    throw new PlatformError("invalid_host_config",400);
  const entries:HostEntry[]=raw.instances;
  const keys=new Set<string>();
  for(const {deployment:d,maxConcurrentRuns:limit} of entries){
    const key=bindingKey(d);
    if(keys.has(key) || d.runtimeId!==runtimeId || d.endpoint!==entries[0].deployment.endpoint
       || d.serviceTokenEnv!==entries[0].deployment.serviceTokenEnv || limit!==undefined && (!Number.isSafeInteger(limit)||limit<1))
      throw new PlatformError("invalid_host_binding",400);
    keys.add(key);
  }
  return entries;
}
export async function loadAgentInstance(path:string,runtimeId:string,config:HostEntry) {
  assertScope(config.deployment);
  if (config.deployment.runtimeId !== runtimeId || config.deployment.agentId !== config.release.agentId || config.deployment.releaseId !== config.release.releaseId) throw new PlatformError("host_release_mismatch", 503);
  let module: AgentModule;
  if (config.release.module.specifier === "builtin:general-agent") {
    if (config.modulePath || config.release.module.sha256 !== (await builtinRelease()).module.sha256)
      throw new PlatformError("builtin_build_mismatch",503);
    module = generalAgentModule;
  }
  else {
    if (!config.modulePath) throw new PlatformError("module_path_required", 503);
    const modulePath = await verifyExternalModule(resolve(dirname(path), config.modulePath), config.release.module.sha256);
    module = (await import(pathToFileURL(modulePath).href)).default;
  }
  if (!module || typeof module.prepare !== "function" || module.manifest.agentId !== config.deployment.agentId) throw new PlatformError("invalid_agent_module", 503);
  if (config.serviceConnectionIds && (!Array.isArray(config.serviceConnectionIds) || new Set(config.serviceConnectionIds).size !== config.serviceConnectionIds.length ||
      config.serviceConnectionIds.some(id=>typeof id!=="string" || !id.trim()))) throw new PlatformError("invalid_service_connections",400);
  return { serviceConnectionIds:config.serviceConnectionIds, deployment:config.deployment, release:config.release, moduleConfig:config.moduleConfig, preparedSkills:config.preparedSkills, module, moduleRoot: config.modulePath ? dirname(resolve(dirname(path), config.modulePath)) : undefined };
}
