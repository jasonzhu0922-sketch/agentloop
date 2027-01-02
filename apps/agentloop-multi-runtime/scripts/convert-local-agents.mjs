import { readFile, writeFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { loadLocalLaunchEnvironment } from "./local-launch-environment.mjs";
import { fileURLToPath } from "node:url";
const read = async path => JSON.parse(await readFile(path,"utf8"));

// Offline, one-way conversion. Never register old Hosts to recover history.
export async function convert(platform, hosts) {
  const agents = new Map(), runtimes = [];
  for (const host of hosts) {
    const node = platform.runtimes.find(n => n.runtimeId === host.runtimeId);
    const ids = [];
    for (const entry of host.instances) {
      const {agentId,storageDomainId,capabilities,modelKeys,releaseId} = entry.deployment;
      if (!platform.currentReleases.some(c=>c.agentId===agentId && c.releaseId===releaseId)) continue;
      if (!node || node.endpoint!==entry.deployment.endpoint || node.serviceTokenEnv!==entry.deployment.serviceTokenEnv ||
          entry.release.releaseId!==releaseId || entry.release.agentId!==agentId) throw Error("inconsistent_agent_node");
      const agent = {agentId,storageDomainId,capabilities,modelKeys,moduleConfig:entry.moduleConfig,serviceConnectionIds:entry.serviceConnectionIds};
      if (agents.has(agentId) && !isDeepStrictEqual(agent,agents.get(agentId))) throw Error("conflicting_agent_configuration");
      agents.set(agentId,agent); ids.push(agentId);
    }
    if (ids.length) runtimes.push({...node,agents:ids,environment:host.environment});
  }
  if (!platform.currentReleases.length || platform.currentReleases.some(c=>!agents.has(c.agentId))) throw Error("missing_current_host");
  return {agents:[...agents.values()],runtimes};
}
if (import.meta.main) {
  loadLocalLaunchEnvironment(fileURLToPath(new URL("../",import.meta.url)));
  const result = await convert(await read(process.env.AGENT_PLATFORM_CONFIG_PATH), await Promise.all(JSON.parse(process.env.AGENT_HOST_CONFIG_PATHS).map(read)));
  const path = process.argv[2] ?? "data/private/agents.json";
  await writeFile(path,JSON.stringify(result,null,2)+"\n",{flag:"wx",mode:0o600});
  console.log("Set AGENT_PLATFORM_CONFIG_PATH="+path+" and remove AGENT_HOST_CONFIG_PATHS");
}
