import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { packageDataAgent } from "../apps/agentloop-multi-runtime/scripts/package-data-agent.ts";
import { packageDesignAgent } from "../apps/agentloop-multi-runtime/scripts/package-design-agent.ts";
import { packageReportAgent } from "../apps/agentloop-multi-runtime/scripts/package-report-agent.ts";

// Work only inside a fresh output of pack-agent-delivery. No installation or app configuration.
const root=resolve(import.meta.dirname,"..");
if(process.argv.length!==4) throw Error("usage: stage-agent-modules.mjs CANDIDATE DATA_REPOSITORY");
const target=resolve(process.argv[2]);
const manifest=JSON.parse(await readFile(join(target,"delivery.json"),"utf8"));
if(manifest.schema!=="data-agent.agentloop-delivery/v1" || manifest.packages.length!==5)
  throw Error("five_package_delivery_required");
const git=(...args)=>execFileSync("git",args,{cwd:root,encoding:"utf8"}).trim();
const app="apps/agentloop-multi-runtime";
if(git("status","--porcelain","--",app+"/scripts",app+"/agents",app+"/src","scripts"))
  throw Error("uncommitted_module_sources");
const write=(name,data)=>writeFile(join(target,name),JSON.stringify(data,null,2)+"\n",{flag:"wx"});
const modules={};
for(const [name,agentId,build] of [
  ["report","report-agent",packageReportAgent],
  ["design","design-agent",packageDesignAgent],
  ["data-module","data-agent",path=>packageDataAgent(process.argv[3],path)],
]) {
  const {inventorySha256}=await build(join(target,name));
  modules[name]={agentId,inventorySha256};
}
for(const file of ["scripts/verify-agent-delivery.mjs",app+"/src/platform/module-package.ts",app+"/src/platform/contracts.ts","LICENSE"]) {
  await mkdir(dirname(join(target,file)),{recursive:true});
  await copyFile(join(root,file),join(target,file),constants.COPYFILE_EXCL);
}
const dependencies=Object.fromEntries(manifest.packages.map(p=>[p.name,"file:./"+p.file]));
const lock=JSON.parse(await readFile(join(root,"package-lock.json"),"utf8"));
const version=id=>lock.packages["node_modules/"+id].version;
await write("package.json",{private:true,type:"module",scripts:{test:"node scripts/verify-agent-delivery.mjs"},
  dependencies:{...dependencies,sharp:version("sharp")},overrides:{semver:version("semver"),"@types/node":version("@types/node")}});
await write("modules.json",modules);
const data=JSON.parse(await readFile(join(target,"data-module/source.json"),"utf8"));
await write("sources.json",{packages:manifest.sourceCommit,agentloop:git("rev-parse","HEAD"),dataAgent:data.version});
