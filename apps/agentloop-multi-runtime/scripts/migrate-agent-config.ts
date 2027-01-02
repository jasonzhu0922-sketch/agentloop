import {builtinRelease} from "../src/platform/builtin-general.ts";
import { lstat, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { AppDatabase } from "@zhujun/agentloop";
import { bindingKey } from "@zhujun/agentloop-agent";
import { canonicalJson, type AgentDeployment } from "../src/platform/contracts.ts";
import { registerPlatformConfig, type AgentPlatformConfig, type HostEntry } from "../src/platform/deployment-config.ts";
import { AgentRegistry, installPlatformSchema } from "../src/platform/registry.ts";
import { verifyExternalModule } from "@zhujun/agentloop-agent";

const read = async (file:string)=>JSON.parse(await readFile(file,"utf8"));
type NodeConfig = AgentPlatformConfig["runtimes"][number];

/** Offline conversion. No registration, token resolution, module execution or changes to source files. */
export async function migrateAgentConfig(platform:string,hosts:string[],destination:string,apply=false) {
  const previous=await read(platform);
  if(previous.schema!=="agentloop.platformConfig/v2" || typeof previous.legacyGeneral!=="boolean" ||
    previous.legacyGeneral && previous.agents?.some((agent:{agentId:string})=>agent.agentId==="general-agent"))
    throw Error("explicit_platform_deployments_required");
  const nodes=new Map<string,NodeConfig>();
  const pending=new Map<string,AgentDeployment>();
  const deployments=previous.deployments.map((item:AgentDeployment & {maxConcurrentRuns:number})=>{
    const {endpoint,serviceTokenEnv,maxConcurrentRuns,...deployment}=item;
    const {runtimeId}=deployment;
    const node={runtimeId,endpoint,serviceTokenEnv,maxConcurrentRuns};
    if(!/^[A-Za-z0-9][A-Za-z0-9._-]{0,126}$/.test(runtimeId) ||
      nodes.has(runtimeId) && canonicalJson(nodes.get(runtimeId))!==canonicalJson(node))
      throw Error("conflicting_runtime_configuration");
    nodes.set(runtimeId,node);
    pending.set(bindingKey(deployment),{...deployment,endpoint,serviceTokenEnv});
    return deployment;
  });
  const config:AgentPlatformConfig={...previous,schema:"agentloop.platformConfig/v3",runtimes:[...nodes.values()],deployments};
  const db=new AppDatabase(":memory:");
  try {
    await installPlatformSchema(db);
    await registerPlatformConfig(new AgentRegistry(db,config.legacyGeneral),config);
  } finally {await db.close();}
  const grouped=new Map<string,(HostEntry & {localSourceRefresh?:boolean})[]>();
  const environments=new Map<string,Record<string,string>>();
  for (const file of hosts) {
    const {schema,deployment,release,modulePath,moduleConfig,preparedSkills,serviceConnectionIds,environment={},localSourceRefresh}=await read(file);
    if(schema!=="agentloop.agentHost/v1") throw Error("invalid_host_schema");
    if(!environment || typeof environment!=="object" || Array.isArray(environment) ||
       Object.values(environment).some(value=>typeof value!=="string") ||
       localSourceRefresh!==undefined && typeof localSourceRefresh!=="boolean") throw Error("invalid_host_launch_settings");
    const key=bindingKey(deployment);
    const expected=pending.get(key);
    const {maxConcurrentRuns,...actual}=deployment;
    if(!expected || canonicalJson(expected)!==canonicalJson(actual) ||
       maxConcurrentRuns!==undefined && maxConcurrentRuns!==nodes.get(expected.runtimeId)!.maxConcurrentRuns ||
       !config.releases.some(r=>r.agentId===expected.agentId && r.releaseId===expected.releaseId && canonicalJson(r)===canonicalJson(release)))
      throw Error("host_evidence_mismatch");
    const inventory=modulePath && resolve(dirname(file),modulePath);
    if(release.module.specifier!=="builtin:general-agent") {
      if(!inventory) throw Error("module_path_required");
      await verifyExternalModule(inventory,release.module.sha256);
    } else if(expected.agentId!=="general-agent" || inventory || release.module.sha256!==(await builtinRelease()).module.sha256) throw Error("builtin_identity_mismatch");
    const instances=grouped.get(expected.runtimeId)??[];
    // Environment belongs to the process. Never merge credentials across instances.
    if(instances.length && canonicalJson(environments.get(expected.runtimeId))!==canonicalJson(environment))
      throw Error("conflicting_host_environment");
    environments.set(expected.runtimeId,environment);
    instances.push({deployment:expected,release,modulePath:inventory,moduleConfig,preparedSkills,serviceConnectionIds,localSourceRefresh});
    grouped.set(expected.runtimeId,instances);
    pending.delete(key);
  }
  if(pending.size || !grouped.size) throw Error("host_evidence_missing");
  const files=new Map([["platform.json",canonicalJson(config)]]);
  for(const [runtimeId,instances] of grouped) files.set("host-"+runtimeId+".json",canonicalJson({
    schema:"agentloop.agentHost/v2",runtimeId,environment:environments.get(runtimeId),instances:instances.sort((a,b)=>bindingKey(a.deployment).localeCompare(bindingKey(b.deployment)))
  }));
  const result={nodes:nodes.size,deployments:deployments.length,files:[...files.keys()]};
  const output=resolve(destination);
  const exists=await lstat(output).catch(error=>{if(error.code!=="ENOENT") throw error;});
  if(exists) {
    if(!exists.isDirectory() || (await readdir(output)).length!==files.size) throw Error("destination_conflict");
    for(const [name,content] of files) {
      const path=join(output,name);
      if(!(await lstat(path)).isFile() || await readFile(path,"utf8")!==content) throw Error("destination_conflict");
    }
    return {...result,state:"unchanged"};
  }
  if(!apply) return {...result,state:"preview"};
  const staging=await mkdtemp(output+".stage-");
  try {
    for(const [name,body] of files) await writeFile(join(staging,name),body,{flag:"wx",mode:0o600});
    await rename(staging,output);
  } finally {await rm(staging,{recursive:true,force:true});}
  return {...result,state:"created"};
}

if(import.meta.main) {
  const args=process.argv.slice(2);
  const apply=args[0]==="--apply";
  if(apply) args.shift();
  if(args.length<3) throw Error("usage: [--apply] OUT PLATFORM HOST...");
  console.log(JSON.stringify(await migrateAgentConfig(args[1],args.slice(2),args[0],apply)));
}
