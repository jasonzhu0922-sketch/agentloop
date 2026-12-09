import { access, readdir } from "node:fs/promises";
import { join } from "node:path";

/**
 * The report host owns a Skill package directory, not a closed list of report
 * scenarios. A package becomes visible to the host only when it carries the
 * AgentLoop declaration that defines its workflow and executor boundary.
 */
export async function discoverReportSkillNames(skillRoot: string): Promise<readonly string[]> {
  const entries = await readdir(skillRoot, { withFileTypes: true });
  const names: string[] = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    try {
      await access(join(skillRoot, entry.name, "agentloop.skill.json"));
      names.push(entry.name);
    } catch {
      // Non-Skill workspace directories are ignored; SkillService validates
      // the declaration once the package is selected below.
    }
  }
  if (!names.includes("ledger-directory")) {
    throw new Error("报告 Agent 缺少必需的 ledger-directory Skill");
  }
  return names;
}

/** Only app-directory extensions are assignable; Kernel/private Skills never enter this catalog. */
export function localExtensionSkills<T extends { id: string; name: string; sourceKind: string }>(localNames: readonly string[], candidates: readonly T[]): T[] {
  const names = new Set(localNames);
  return candidates.filter(skill => names.has(skill.name) && skill.id === 'discovered:' + skill.name && skill.sourceKind === 'package');
}
