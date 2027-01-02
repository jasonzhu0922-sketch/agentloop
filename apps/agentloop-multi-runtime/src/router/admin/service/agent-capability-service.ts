import { executorSummary } from "@zhujun/agentloop-agent";
import { PlatformError, type AgentDeployment } from "../../../platform/contracts.ts";
import type { AgentRegistry } from "../../../platform/registry.ts";
import type { AgentCapabilityCatalog, AgentCapabilityEntry, AgentCapabilityPort } from "../../../shared/agent-capability-contracts.ts";
import type { AdminRuntimeNode, PlatformOperationsPort } from "../ports/operations.ts";

export class AgentCapabilityService implements AgentCapabilityPort {
  private readonly registry: AgentRegistry;
  private readonly operations: () => Promise<PlatformOperationsPort>;
  private readonly read: (node: AdminRuntimeNode, deployment?: AgentDeployment) => Promise<unknown>;
  constructor(registry: AgentRegistry, operations: () => Promise<PlatformOperationsPort>, read: (node: AdminRuntimeNode, deployment?: AgentDeployment) => Promise<unknown>) {
    this.registry = registry; this.operations = operations; this.read = read;
  }

  async detail(agentId: string) {
    if (!(await this.registry.list<{ agentId: string }>("manifest")).some(agent => agent.agentId === agentId)) throw new PlatformError("agent_not_found", 404);
    const deployments = (await this.registry.list<AgentDeployment>("deployment")).filter(value => value.agentId === agentId);
    const builtin = await this.registry.builtinAgent(agentId);
    const active = await this.registry.get<{ releaseId: string }>("active", agentId);
    const currentReleaseId = active?.releaseId ?? builtin?.scope.releaseId;
    const nodes = (await this.operations()).runtimeNodes;
    const ids = [...deployments.map(deployment=>({runtimeId:deployment.runtimeId,deployment})),
      ...(builtin?.runtimeIds ?? []).filter(id=>!deployments.some(d=>d.runtimeId===id)).map(runtimeId=>({runtimeId,deployment:undefined}))];
    const runtimes = await Promise.all(ids.map(async ({runtimeId,deployment}) => {
      const node = nodes.find(value => value.id === runtimeId);
      const releaseId = deployment?.releaseId ?? builtin?.scope.releaseId;
      const current = releaseId !== undefined && releaseId === currentReleaseId;
      const identity = { runtimeId, agentId, releaseId, storageDomainId:deployment?.storageDomainId ?? builtin?.scope.storageDomainId, current };
      // Historical deployments are metadata, not a source of current Agent capabilities.
      if (!current) return { ...identity, status: "historical", message: "历史部署，请在部署版本中查看。" };
      if (!node || node.status === "offline") return { ...identity, status: "unavailable", message: "实例离线，尚未获取能力目录。" };
      try { return { ...identity, status: "available", ...projectCatalog(await this.read(node,deployment)) }; }
      catch { return { ...identity, status: "unavailable", message: "能力目录未获取，请检查实例连接及 Host 版本后重试。" }; }
    }));
    const settings = await this.registry.agentSettings(agentId);
    const index=await this.registry.get<{mcpServers:{key:string;enabled:boolean}[]}>("integration-index","current");
    return { agentId, currentReleaseId, runtimes, mcpBindings:(settings.mcpBindings ?? []).map(binding=>({
      ...binding,enabled:index?.mcpServers.find(server=>server.key===binding.key)?.enabled
    })), skillNames:settings.skillNames };
  }
}

/** Allowlist fields crossing the service boundary; no Host paths, bodies, schemas or configuration. */
function projectCatalog(input: unknown): AgentCapabilityCatalog {
  const value = input as AgentCapabilityCatalog;
  if (!value || !Number.isSafeInteger(value.observedAt) || value.observedAt < 0) throw new Error("invalid_capability_catalog");
  const entries = (items: AgentCapabilityEntry[]) => {
    if (!Array.isArray(items) || items.length > 10000) throw new Error("invalid_capability_catalog");
    return items.map(item => {
      if (!item || typeof item.name !== "string" || !item.name || item.name.length > 512 || typeof item.description !== "string" || item.description.length > 32000
        || !["kernel", "agent", "host", "integration"].includes(item.origin)
        || item.skillName !== undefined && (typeof item.skillName !== "string" || item.skillName.length > 256)
        || item.availability !== undefined && !["configured", "skill", "uploaded_source", "visible_directory"].includes(item.availability)) throw new Error("invalid_capability_catalog");
      return { name: item.name,
        ...(typeof item.unavailable==="string" && /^(skill_mcp_missing|mcp_operation_missing|skill_tool_capability_missing):[a-zA-Z0-9._:-]{1,512}$/.test(item.unavailable) ? { unavailable:item.unavailable } : {}),
        ...(typeof item.mcp?.key==="string" && typeof item.mcp.toolName==="string" && item.mcp.key.length<=80 && item.mcp.toolName.length<=256
          ? {mcp:{key:item.mcp.key,toolName:item.mcp.toolName}} : {}),
        description: item.description, origin: item.origin, ...(item.skillName ? { skillName: item.skillName } : {}), ...(item.availability ? { availability: item.availability } : {}) };
    });
  };
  return { observedAt: value.observedAt, ...(value.executor ? {executor:executorSummary(value.executor)} : {}), skills: entries(value.skills), tools: entries(value.tools) };
}
