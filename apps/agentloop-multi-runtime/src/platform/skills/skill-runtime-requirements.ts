import { access, readFile } from "node:fs/promises";
import { constants } from "node:fs";
import { join, delimiter } from "node:path";
import { spawnSync } from "node:child_process";
import { PlatformError } from "../contracts.ts";
import type { PreparedAgentSkill } from "./contracts.ts";
/** Inspect installed requirements only. Never installs packages or runs uploaded code. */
export async function verifySkillRequirements(skills: readonly PreparedAgentSkill[], python = process.env.RUNTIME_PYTHON ?? "python3") {
  for (const skill of skills) {
    const requirements = skill.declaration.requirements;
    for (const name of requirements?.environment ?? []) if (!process.env[name]) throw new PlatformError(`skill_environment_missing:${skill.name}:${name}`, 503);
    for (const command of requirements?.commands ?? []) {
      let found = false;
      for (const directory of (process.env.PATH ?? "").split(delimiter)) { try { await access(join(directory, command), constants.X_OK); found = true; break; } catch {} }
      if (!found) throw new PlatformError(`skill_command_missing:${skill.name}:${command}`, 503);
    }
    const files = [...new Set([...(skill.declaration.requirements?.python?.files ?? []), ...(await access(join(skill.packageRoot, "requirements.txt")).then(() => true, () => false) ? ["requirements.txt"] : [])])];
    const packages = [...requirements?.python?.packages ?? []];
    for (const file of files) {
      const content = await readFile(join(skill.packageRoot, file), "utf8");
      for (const line of content.split(/\r?\n/)) { const requirement = line.replace(/\s+#.*$/, "").trim(); if (!requirement || requirement.startsWith("#")) continue; if (requirement.startsWith("-") || requirement.includes("://") || requirement.includes(" @ ")) throw new PlatformError(`skill_requirement_unsupported:${skill.name}`, 503); packages.push(requirement); }
    }
    if (packages.length || requirements?.python?.version) {
      const result = spawnSync(python, ["-I", "-c", 'import json,sys,importlib.metadata as m\nfrom packaging.requirements import Requirement\nfrom packaging.specifiers import SpecifierSet\nv=json.load(sys.stdin)\nif v["version"] and not SpecifierSet(v["version"]).contains(".".join(map(str,sys.version_info[:3]))): sys.exit(2)\nfor s in v["packages"]:\n r=Requirement(s)\n if r.marker and not r.marker.evaluate(): continue\n installed=m.version(r.name)\n if r.specifier and not r.specifier.contains(installed): sys.exit(3)'], { input: JSON.stringify({ version: requirements?.python?.version ?? "", packages }), encoding: "utf8", timeout: 10000 });
      if (result.error || result.status !== 0) throw new PlatformError(`skill_python_requirements_unsatisfied:${skill.name}`, 503);
    }
  }
}
