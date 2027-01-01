import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { realpath } from "node:fs/promises";
import { resolve, relative, sep } from "node:path";
import { materializeExternalModule } from "../src/platform/module-package.ts";

/** Only the domain projection and provider factory. Services and credentials stay with a trusted host. */
export async function packageDataAgent(source:string,destination:string) {
  const root=await realpath(source);
  const git=(...args:string[])=>execFileSync("git",args,{cwd:root,encoding:"utf8"}).trim();
  if(git("status","--porcelain","--","src","package-lock.json","package.json")) throw Error("data_agent_uncommitted_sources");
  const version=git("rev-parse","HEAD");
  const result=await build({absWorkingDir:root,stdin:{contents:[
    'import {dataAgentModule} from "./src/data-agent-module.ts"',
    'export {dataAgentModule}',
    'export default dataAgentModule()',
  ].join("\n"),resolveDir:root},bundle:true,format:"esm",target:"node24",platform:"node",
    external:["@zhujun/agentloop"],write:false,metafile:true,legalComments:"inline"});
  for(const name of Object.keys(result.metafile.inputs)){
    if(name==="<stdin>") continue;
    const file=relative(root,await realpath(resolve(root,name)));
    if(!file.startsWith("src"+sep) || !file.endsWith(".ts")) throw Error("data_agent_external_input");
  }
  return materializeExternalModule({sourceRoot:root,destination,files:[],
    generatedFiles:[{path:"source.json",content:JSON.stringify({version})}],
    entry:{path:"module.mjs",content:result.outputFiles[0].text}});
}
if(import.meta.main) {
  if(process.argv.length!==4) throw Error("usage: package-data-agent.ts DATA_REPOSITORY UNUSED_DESTINATION");
  console.log(JSON.stringify(await packageDataAgent(process.argv[2],process.argv[3])));
}
