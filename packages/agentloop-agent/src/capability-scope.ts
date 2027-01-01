import type { McpServerRegistration, RuntimeTool, SkillDeclaration } from "@zhujun/agentloop";
import { AgentContractError, type AgentModule } from "./index.js";

/** The wildcard deliberately includes future operations. [] does not even open a session. */
export interface AgentMcpBinding {
  readonly key: string;
  readonly toolAllowlist: "*" | readonly string[];
}

export function validateMcpBindings(value: readonly AgentMcpBinding[]) {
  const invalid = () => new AgentContractError("invalid_agent_mcp_selection", 400);
  if (!Array.isArray(value) || value.length > 128) throw invalid();
  const keys = new Set<string>();
  for (const binding of value) {
    if (!binding || Object.keys(binding).some(k => k !== "key" && k !== "toolAllowlist")) throw invalid();
    const { key, toolAllowlist: names } = binding;
    if (typeof key !== "string" || !key.trim() || key !== key.trim() || key.length > 80 || keys.has(key)) throw invalid();
    keys.add(key);
    if (names !== "*" && (!Array.isArray(names) || names.length > 512 || new Set(names).size !== names.length ||
      names.some((name: unknown) => typeof name !== "string" || !name || name === "*" || name !== name.trim() || name.length > 256))) throw invalid();
  }
}

/** Intersect with installation restrictions before the loader sees any endpoint. */
export function selectMcpServers(servers: readonly McpServerRegistration[], bindings: readonly AgentMcpBinding[]) {
  validateMcpBindings(bindings);
  const selected = new Map(bindings.map(b => [b.key, b.toolAllowlist]));
  return servers.flatMap((server): McpServerRegistration[] => {
    const policy = selected.get(server.key);
    if (!policy) return [];
    const allowed = (policy === "*" ? server.toolAllowlist : policy.filter(name =>
      !server.toolAllowlist || server.toolAllowlist.includes(name)))?.filter(name => !server.toolBlocklist?.includes(name));
    if (allowed?.length === 0) return [];
    return [{ ...server, toolAllowlist: allowed, operationCapabilities: server.operationCapabilities?.filter(op =>
      (!allowed || allowed.includes(op.toolName)) && !server.toolBlocklist?.includes(op.toolName)) }];
  });
}

export function verifyAgentDependencies(module: AgentModule, skills: readonly {name:string; declaration?:SkillDeclaration}[],
  tools: readonly RuntimeTool[], catalog: readonly {capabilityIds?: readonly string[]}[]) {
  const mcp = tools.filter(tool => tool.source?.transport === "mcp");
  const capabilities = new Set(catalog.flatMap(tool => tool.capabilityIds ?? []));
  function verify(owner: string, servers: readonly string[] = [], operations: readonly {key:string;toolName:string}[] = [], ids: readonly string[] = []) {
    for (const key of servers) if (!mcp.some(t => t.source?.id === key))
      throw new AgentContractError("skill_mcp_missing:" + owner + ":" + key, 503);
    for (const {key,toolName} of operations) if (!mcp.some(t => t.source?.id === key && t.source.toolName === toolName))
      throw new AgentContractError("mcp_operation_missing:" + owner + ":" + key + ":" + toolName, 503);
    for (const id of ids) if (!capabilities.has(id))
      throw new AgentContractError("skill_tool_capability_missing:" + owner + ":" + id, 503);
  }
  const requirements = module.requirements;
  verify(module.manifest.agentId, requirements?.mcpServers, requirements?.mcpOperations, requirements?.requiredToolCapabilities);
  const unavailable = new Map<string,string>();
  for (const {name,declaration} of skills) {
    try { verify(name, declaration?.requirements?.mcpServers, declaration?.requirements?.mcpOperations, declaration?.workflow.requiredToolCapabilities); }
    catch (error) {
      if (!(error instanceof AgentContractError)) throw error;
      unavailable.set(name, error.message);
    }
  }
  return unavailable;
}

import { discoverSkillPackageRoot, scanSkillDirectory, type SkillDirectoryEntry } from "@zhujun/agentloop";
import type { AgentContributions, AgentSkillOptions, AgentSkillSelection, PreparedAgentSkill } from "./index.js";
import { realpathSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";

const canonical = (path: string) => { try { return realpathSync(path); } catch { return resolve(path); } };

/** Match only the selected origin. Physical discovery does not authorize siblings or private records. */
export async function bindAgentSkills(input: {
  contribution: AgentContributions; prepared?: readonly PreparedAgentSkill[];
  kernelDirectories: readonly string[]; host: AgentSkillOptions;
}) {
  const {contribution,prepared,host} = input;
  if (prepared && contribution.skillOptions) throw new AgentContractError("managed_skill_packages_required",503);
  const selection = contribution.skillSelection ?? prepared ?? [];
  if (new Set(selection.map(s => s.name)).size !== selection.length) throw new AgentContractError("duplicate_agent_skill",503);
  if (prepared && (prepared.length !== selection.length || new Set(prepared.map(p => p.versionId)).size !== prepared.length))
    throw new AgentContractError("managed_skill_binding_mismatch",503);
  const kernel = new Set(input.kernelDirectories.map(canonical));
  const candidates = new Map<string, {entry:SkillDirectoryEntry; origin:AgentSkillSelection["origin"]; declaration?:SkillDeclaration}>();
  async function collect(options: AgentSkillOptions, origin: "host"|"agent") {
    const add = (entry:SkillDirectoryEntry) => {
      const {name, packageHash} = entry.inspection;
      const path = entry.sourceDirectory;
      const actual = kernel.has(dirname(path)) ? "kernel" : origin;
      if (!selection.some(s => s.name === name && s.origin === actual)) return;
      const declarations = options.skillPackageDeclarations?.filter(d => canonical(d.packageRoot) === path) ?? [];
      if (declarations.length > 1 || declarations.some(d => d.packageHash !== packageHash))
        throw new AgentContractError("skill_declaration_conflict:" + name,503);
      const prior = candidates.get(name);
      if (prior && (prior.entry.sourceDirectory !== path || prior.origin !== actual))
        throw new AgentContractError("duplicate_agent_skill:" + name,503);
      candidates.set(name,{entry,origin:actual,declaration:declarations[0]?.declaration ?? entry.inspection.declaration});
    };
    for (const dir of new Set([...(options.skillDirectories ?? []), ...(options.skillDirectory ? [options.skillDirectory] : [])])) {
      const kind=kernel.has(canonical(dir)) ? "kernel" : origin;
      if (selection.some(s=>s.origin===kind)) for (const entry of (await scanSkillDirectory(dir)).entries) add(entry);
    }
    if (selection.some(s => s.origin === origin)) for (const path of options.skillPackageRoots ?? []) {
      const entry = await discoverSkillPackageRoot(path).catch(()=>undefined);
      if (entry) add(entry);
    }
  }
  if (prepared) {
    for (const item of prepared) {
      const entry = await discoverSkillPackageRoot(item.packageRoot);
      if (entry.inspection.name !== item.name || entry.inspection.packageHash !== item.packageHash ||
        !isDeepStrictEqual(entry.inspection.declaration,item.declaration) || candidates.has(item.name))
        throw new AgentContractError("runtime_package_hash_mismatch",503);
      candidates.set(item.name,{entry,origin:item.origin,declaration:item.declaration});
    }
  } else {
    await collect(host,"host");
    await collect(contribution.skillOptions ?? {},"agent");
  }
  return selection.map((selected: AgentSkillSelection) => {
    const candidate = candidates.get(selected.name);
    if (!candidate || candidate.origin !== selected.origin)
      throw new AgentContractError("selected_agent_skill_unavailable:" + selected.origin + ":" + selected.name,503);
    return { ...selected, packageRoot:candidate.entry.sourceDirectory, packageHash:candidate.entry.inspection.packageHash,
      declaration:candidate.declaration };
  });
}
