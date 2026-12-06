import { resolve } from "node:path";
import type { SkillOptions } from "./agent-module.ts";
import type { AgentSkillSummary } from "./contracts.ts";
import { PlatformError } from "./contracts.ts";

/** Module contributions extend the Host's kernel/application packages, rather than replacing them. */
export function mergeAgentSkillOptions(host: SkillOptions = {}, agent: SkillOptions = {}): SkillOptions {
  const paths = (left: readonly string[] = [], right: readonly string[] = []) => [...new Set([...left, ...right].map(path => resolve(path)))];
  const declarations = [...(host.skillPackageDeclarations ?? []), ...(agent.skillPackageDeclarations ?? [])];
  return { ...host, ...agent,
    skillDirectory: undefined,
    skillDirectories: paths([...(host.skillDirectories ?? []), ...(host.skillDirectory ? [host.skillDirectory] : [])], [...(agent.skillDirectories ?? []), ...(agent.skillDirectory ? [agent.skillDirectory] : [])]),
    skillPackageRoots: paths(host.skillPackageRoots, agent.skillPackageRoots),
    ...(declarations.length ? { skillPackageDeclarations: declarations } : {}),
  };
}

/** Only names and descriptions cross the Host boundary; no paths, bodies or credentials. */
export function agentSkillCatalog(skills: readonly { name: string; description: string }[]): AgentSkillSummary[] {
  if (new Set(skills.map(skill => skill.name)).size !== skills.length) throw new PlatformError("duplicate_agent_skill", 400);
  return skills.map(({ name, description }) => ({ name, description })).sort((a, b) => a.name.localeCompare(b.name, "en"));
}
