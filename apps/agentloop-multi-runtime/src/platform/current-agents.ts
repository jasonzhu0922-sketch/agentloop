import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { discoverSkillDirectory } from "@zhujun/agentloop";
import { bundledSkillDirectories } from "@zhujun/agentloop-skills";
import { builtinRelease } from "./builtin-general.ts";
import { canonicalJson, PlatformError, type AgentManifest, type AgentRelease } from "./contracts.ts";
import { verifyExternalModule } from "@zhujun/agentloop-agent";
import type { HostEntry } from "./deployment-config.ts";
import type { SkillAssetService } from "./skills/skill-assets.ts";
import type { SkillVersion } from "./skills/contracts.ts";
import type { RuntimeEndpointConfig } from "../shared/config.ts";

const digest = (input:unknown) => createHash("sha256").update(canonicalJson(input)).digest("hex");
interface Source {
  agentId:string; manifest:AgentManifest; inventoryPath:string; inventorySha256:string;
  storageDomainId:string; modelKeys?:string[]; capabilities:string[];
  moduleConfig?:Record<string,unknown>; serviceConnectionIds?:string[];
}
interface Node {
  runtimeId:string; endpoint:string; serviceTokenEnv:string; maxConcurrentRuns:number; agents:string[];
}

/** Materialize one verified set per Agent, shared by every instance. Paths come only from the launcher. */
export async function loadCurrentAgents(assets:SkillAssetService, nodes:readonly RuntimeEndpointConfig[], path?:string, directories:readonly string[]=[]) {
  const input:{agents:Source[];runtimes:Node[]} = path ? JSON.parse(await readFile(path,"utf8")) : {agents:[],runtimes:[]};
  if (!Array.isArray(input.agents) || !Array.isArray(input.runtimes) || "releases" in input)
    throw new PlatformError("invalid_agents_config",400);
  const registry = assets.registry;
  const installed = await builtinRelease();
  const available = new Map<string,SkillVersion>();
  const defaults = new Map<string,SkillVersion[]>();
  async function collect(root:string,namespace:string,origin:"agent"|"kernel"|"host") {
    const result = [];
    for (const item of await discoverSkillDirectory(root)) {
      const skill = await assets.registerSource(item.sourceDirectory,namespace,origin);
      available.set(skill.skillId,skill); result.push(skill);
    }
    return result;
  }
  const kernel:SkillVersion[]=[];
  for (const root of bundledSkillDirectories()) kernel.push(...await collect(root,"agentloop","kernel"));
  for (const root of directories) await collect(root,"platform","host");
  defaults.set(installed.agentId,kernel);
  for (const source of input.agents) {
    if (defaults.has(source.agentId) || source.manifest.agentId!==source.agentId) throw new PlatformError("duplicate_agent",400);
    await verifyExternalModule(source.inventoryPath,source.inventorySha256);
    const skills = await collect(join(dirname(source.inventoryPath),"skills"),"agent-"+source.agentId,"agent");
    const shared = source.moduleConfig?.kernelSkillNames ?? [];
    if (!Array.isArray(shared) || shared.some(name=>!kernel.some(v=>v.declaration.identity.name===name)))
      throw new PlatformError("unknown_kernel_skill",400);
    defaults.set(source.agentId,[...skills,...kernel.filter(v=>shared.includes(v.declaration.identity.name))]);
  }
  assets.sources = available;
  async function implementation(agentId:string,source?:Source) {
    const settings = await registry.agentSettings(agentId);
    const selection = await registry.get<{skillIds:string[]}>("agent-skills",agentId);
    const active = await registry.get<{releaseId:string}>("active",agentId);
    const previous = active && await registry.release(agentId,active.releaseId);
    // Adopt explicit managed selections once, including an intentionally empty selection.
    let ids = selection?.skillIds;
    if (!ids && previous?.skillBindings && previous.packagedAt !== undefined) {
      ids = await Promise.all(previous.skillBindings.map(async b=>(await assets.version(b.versionId)).skillId));
      await assets.cas("agent-skills",agentId,undefined,{skillIds:ids,revision:0});
    }
    const chosen = ids ? await Promise.all(ids.map(id=>assets.currentSkill(id))) :
      defaults.get(agentId)!.filter(v=>settings.skillNames.includes("*") || settings.skillNames.includes(v.declaration.identity.name));
    // Revocation prevents loading a package. Never replace it with an older copy.
    const allowed:SkillVersion[]=[];
    for (const skill of chosen) {
      const policy = await assets.policy(skill.versionId);
      if (policy.status==="revoked") continue;
      if (policy.status==="retired" && !previous?.skillBindings?.some(b=>b.versionId===skill.versionId)) continue;
      allowed.push(skill);
    }
    const bindings = allowed.map(v=>({versionId:v.versionId})).sort((a,b)=>a.versionId.localeCompare(b.versionId));
    const check = await assets.check({agentId,baseReleaseId:"",revision:0,bindings},previous?.skillBindings);
    if (!check.valid) throw new PlatformError("invalid_agent_skills:"+agentId+":"+check.diagnostics.map(d=>d.code).join(","),409);
    const preparedSkills = await assets.prepared(bindings);
    const facts = {agentId,module:source ? {specifier:"workspace:agents/"+agentId,sha256:source.inventorySha256} : installed.module,
      kernel:installed.kernel,skills:digest(bindings),python:"host",modelKeys:source?.modelKeys ?? [],
      executionConfig:digest([source?.moduleConfig ?? {},source?.serviceConnectionIds ?? [],installed.releaseId])};
    const release:AgentRelease = {...facts,schema:"agentloop.agentRelease/v2",releaseId:digest(facts),skillBindings:bindings};
    return {release,preparedSkills};
  }
  const general = await implementation(installed.agentId);
  const generalPool:HostEntry[] = nodes.map(node=>({...general,deployment:{
    runtimeId:node.id,agentId:installed.agentId,releaseId:general.release.releaseId,protocolVersion:2,
    storageDomainId:"general-managed",endpoint:node.endpoint,serviceTokenEnv:"RUNTIME_DISPATCH_TOKEN",
    modelKeys:[],capabilities:node.capabilities}}));
  const modules = new Map<string,Source & Awaited<ReturnType<typeof implementation>>>();
  for (const source of input.agents) modules.set(source.agentId,{...source,...await implementation(source.agentId,source)});
  const entries:(HostEntry & {manifest?:AgentManifest})[] = [...generalPool];
  const ids = new Set(nodes.map(n=>n.id));
  for (const [i,node] of input.runtimes.entries()) {
    if (ids.has(node.runtimeId) || !node.agents.length || !Number.isSafeInteger(node.maxConcurrentRuns) || node.maxConcurrentRuns<1)
      throw new PlatformError("invalid_runtime_config",400);
    ids.add(node.runtimeId);
    const instances = node.agents.map(agentId=>{
      const source=modules.get(agentId);
      if (!source) throw new PlatformError("unknown_agent",400);
      const {manifest,release,preparedSkills,moduleConfig,serviceConnectionIds,inventoryPath:modulePath,storageDomainId,capabilities}=source;
      const entry:HostEntry = {release,modulePath,moduleConfig,serviceConnectionIds,preparedSkills,
        deployment:{agentId,storageDomainId,releaseId:release.releaseId,runtimeId:node.runtimeId,protocolVersion:2,
          endpoint:node.endpoint,serviceTokenEnv:node.serviceTokenEnv,modelKeys:release.modelKeys,capabilities}};
      entries.push({...entry,manifest});
      return entry;
    });
    await writeFile(join(dirname(path!), "host-"+i+".json"),JSON.stringify({schema:"agentloop.agentHost/v2",runtimeId:node.runtimeId,instances}),{mode:0o600,flag:"wx"});
  }
  await registry.registerBuiltinGeneral(nodes.map(node=>node.id));
  await registry.installCurrent(entries);
  return { generalPool, deployments:entries.map(e=>e.deployment),runtimes:input.runtimes };
}
