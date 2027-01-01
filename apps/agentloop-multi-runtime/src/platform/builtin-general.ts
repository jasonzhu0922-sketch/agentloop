import {createHash} from "node:crypto";
import {fileURLToPath} from "node:url";
import {dirname,join,relative,sep} from "node:path";
import {readFile,readdir} from "node:fs/promises";
import type {AgentDeployment, AgentRelease} from "./contracts.ts";
import type {AgentRegistry} from "./registry.ts";
import type {RuntimeEndpointConfig} from "../shared/config.ts";

// Hash the installed implementation behind every re-export, independent of install location.
async function digest(name:string) {
  const dist=dirname(fileURLToPath(import.meta.resolve(name))),root=dirname(dist);
  const files=["package.json"];
  async function collect(directory:string, scriptsOnly:boolean) {
    for (const entry of await readdir(directory,{withFileTypes:true})) {
      const path=join(directory,entry.name);
      if (entry.isSymbolicLink()) throw new Error("builtin_package_link");
      if (entry.isDirectory()) await collect(path,scriptsOnly);
      else if(entry.isFile() && (!scriptsOnly || /\.[cm]?js$/.test(entry.name)))
        files.push(relative(root,path).split(sep).join("/"));
    }
  }
  await collect(dist,true);
  if (name==="@zhujun/agentloop-skills") await collect(join(root,"skills"),false);
  const hash=createHash("sha256");
  for (const path of files.sort()) {
    const content=createHash("sha256").update(await readFile(join(root,path))).digest("hex");
    hash.update(JSON.stringify([path,content]));
  }
  return hash.digest("hex");
}

// Packages are immutable for the lifetime of this process.
let installed:Promise<AgentRelease>|undefined;
export async function builtinRelease() {
  installed ??= installedRelease();
  return structuredClone(await installed);
}

/** Both programs resolve the installed build. No Host can self-register a new Runtime. */
async function installedRelease():Promise<AgentRelease> {
  const [sha256,kernel,skills,resolver,planner]=await Promise.all(["@zhujun/agentloop-agent","@zhujun/agentloop","@zhujun/agentloop-skills",
    "@zhujun/agentloop-resolver-default","@zhujun/agentloop-planner-default"].map(digest));
  const releaseId="general-"+createHash("sha256").update([sha256,kernel,skills,resolver,planner].join(":")).digest("hex");
  return {schema:"agentloop.agentRelease/v1",agentId:"general-agent",releaseId,
    module:{specifier:"builtin:general-agent",sha256},kernel,skills,python:"host",executionConfig:"standard",modelKeys:[]};
}

export async function registerGeneralPool(registry:AgentRegistry,nodes:readonly RuntimeEndpointConfig[]) {
  const agentId="general-agent";
  const pool=await registry.get<{runtimeIds:string[]}>("builtin-agent",agentId);
  if(!pool || !registry.legacyGeneral) return [];
  const release=await builtinRelease();
  const entries=[];
  for(const node of nodes.filter(n=>pool.runtimeIds.includes(n.id))){
    const deployment:AgentDeployment={runtimeId:node.id,agentId,releaseId:release.releaseId,protocolVersion:2,
      storageDomainId:"general-managed",endpoint:node.endpoint,serviceTokenEnv:"RUNTIME_DISPATCH_TOKEN",
      modelKeys:[],capabilities:node.capabilities};
    await registry.registerRelease(release);
    await registry.registerDeployment(deployment);
    entries.push({deployment,release});
  }
  const active=await registry.get<{releaseId:string}>("active",agentId);
  const prior=active && await registry.release(agentId,active.releaseId);
  if(entries.length && (!prior || prior.schema==="agentloop.agentRelease/v1" && prior.module.specifier==="builtin:general-agent" &&
      (await registry.list<AgentDeployment>("deployment")).some(d=>d.agentId===agentId && d.releaseId===prior.releaseId &&
        d.storageDomainId==="general-managed" && pool.runtimeIds.includes(d.runtimeId))))
    await registry.activate(agentId,release.releaseId,"deployment-bootstrap","deploy");
  return entries;
}
