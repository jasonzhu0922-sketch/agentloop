import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { join, resolve } from "node:path";
import { workspaceAgents } from "../src/runtime-host/workspace-agents.ts";
import { verifyExternalModule } from "@zhujun/agentloop-agent";

export async function prepareLocalAgents(appRoot, tempRoot, source, runtimeHost) {
  const input = source ? JSON.parse(await readFile(resolve(appRoot, source), "utf8")) : {agents: [], runtimes: []};
  if (!Array.isArray(input.agents) || !Array.isArray(input.runtimes) ||
      Object.keys(input).some(k => !["agents","runtimes"].includes(k))) throw Error("invalid_agents_config");
  const agents = new Map();
  for (const agent of input.agents) {
    const build = workspaceAgents.get(agent.agentId)?.build;
    if (!build || agents.has(agent.agentId) || !agent.storageDomainId || !Array.isArray(agent.capabilities)
        || Object.keys(agent).some(k => !["agentId","storageDomainId","capabilities","moduleConfig","serviceConnectionIds","modelKeys"].includes(k)))
      throw Error("invalid_workspace_agent");
    const {inventoryPath, inventorySha256} = await build(join(tempRoot,agent.agentId));
    const entryPath = await verifyExternalModule(inventoryPath, inventorySha256);
    const {default:implementation} = await import(pathToFileURL(entryPath).href);
    if (implementation.manifest.agentId !== agent.agentId) throw Error("agent_manifest_mismatch");
    agents.set(agent.agentId, {...agent, manifest:implementation.manifest, inventoryPath, inventorySha256});
  }
  const ids = new Set(), addresses = new Set(), mounted = new Set();
  const hosts = input.runtimes.map((node,index) => {
    const url = new URL(node.endpoint);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,100}$/.test(node.runtimeId) || ids.has(node.runtimeId) ||
        url.hostname !== runtimeHost || url.protocol !== "http:" || !url.port || url.origin !== node.endpoint ||
        addresses.has(url.origin) || !/^[A-Z][A-Z0-9_]+$/.test(node.serviceTokenEnv) ||
        !Number.isSafeInteger(node.maxConcurrentRuns) || node.maxConcurrentRuns < 1 ||
        !Array.isArray(node.agents) || !node.agents.length || new Set(node.agents).size !== node.agents.length ||
        node.agents.some(id => !agents.has(id))) throw Error("invalid_local_runtime");
    ids.add(node.runtimeId); addresses.add(url.origin);
    for (const id of node.agents) mounted.add(id);
    return {...node, port:Number(url.port), configPath:join(tempRoot,"host-"+index+".json"),
      moduleConfig:agents.get(node.agents[0]).moduleConfig};
  });
  if (mounted.size !== agents.size) throw Error("agent_without_runtime");
  const path = join(tempRoot,"agents.json");
  await writeFile(path, JSON.stringify({agents:[...agents.values()],runtimes:input.runtimes}), {mode:0o600});
  return {hosts,path};
}
