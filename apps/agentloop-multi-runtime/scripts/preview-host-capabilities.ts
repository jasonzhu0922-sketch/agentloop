import {readFile} from "node:fs/promises";
import {parseMcpServersConfig} from "@zhujun/agentloop";
import {readHostEntries} from "../src/platform/deployment-config.ts";

/** Old Host files attest installation only. Never copy a URL, credential or operation grant. */
export async function previewHostCapabilities(hostPath:string, mcpPath:string) {
  const {runtimeId}=JSON.parse(await readFile(hostPath,"utf8"));
  const entries=await readHostEntries(hostPath,runtimeId);
  const {servers}=parseMcpServersConfig(JSON.parse(await readFile(mcpPath,"utf8")));
  return {
    bindings:entries.map(({deployment:{runtimeId,agentId,releaseId,storageDomainId},release})=>({
      runtimeId,agentId,releaseId,storageDomainId,skillVersions:release.skillBindings?.map(b=>b.versionId) ?? "verify_module_selection"
    })),
    services:servers.map(({key})=>({key,action:"register_in_router_and_confirm_operations_per_agent"}))
  };
}
if (import.meta.main) {
  if(process.argv.length!==4)throw Error("usage: preview-host-capabilities.ts HOST_V2 LEGACY_MCP");
  try { console.log(JSON.stringify(await previewHostCapabilities(process.argv[2],process.argv[3]))); }
  catch { console.error("invalid_host_or_mcp_input");process.exitCode=1; }
}
