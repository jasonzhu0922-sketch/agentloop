import { access, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { prepareRuntimeExecutor, verifyRuntimeExecutor, type RuntimeExecutorConfiguration, type RuntimeExecutorVerification } from "@zhujun/agentloop";
import { AgentContractError, type AgentModule, type PreparedAgentSkill } from "./index.js";

const COMMAND_VERSION_ARGUMENTS: Readonly<Record<string, readonly string[]>> = {
  ffmpeg: ["-version"],
  pdfinfo: ["-v"],
  pdftoppm: ["-v"],
  pdftotext: ["-v"],
  unzip: ["-v"],
  zip: ["-v"],
};

/** The version probe must match the executable's CLI contract, not an assumption. */
export function runtimeCommandProbeArguments(command: string): readonly string[] {
  return COMMAND_VERSION_ARGUMENTS[command] ?? ["--version"];
}

export interface AgentExecutorRequirements {
  readonly commands?: readonly string[];
  readonly pythonModules?: readonly string[];
  readonly nodeModules?: readonly string[];
}

/** One installation and startup contract for managed Runtime instances. */
export async function bindAgentExecutor(input: Parameters<typeof prepareRuntimeExecutor>[0] & {
  workspaceRoot: string;
  supplied?: RuntimeExecutorConfiguration;
  moduleRoot?: string;
  preparedSkills?: readonly PreparedAgentSkill[];
  moduleRequirements?: AgentModule["requirements"];
  pythonModules?: readonly string[];
}) {
  const { moduleRequirements: required, supplied, runner, moduleRoot, workspaceRoot } = input;
  if (supplied && (input.environment || input.executableAliases || runner || input.sandbox))
    throw new TypeError("runtime_executor_legacy_configuration_conflict");
  if (supplied && (supplied.id !== input.id || supplied.backend.kind === "native"))
    throw new AgentContractError("verified_executor_required", 503);

  let library: string | undefined;
  if (required?.pythonLibrary && !supplied && !runner) {
    if (!moduleRoot || !input.python || !isAbsolute(input.python)) throw new AgentContractError("module_python_binding_required", 503);
    const root = await realpath(moduleRoot);
    library = await realpath(join(root, "python"));
    if (relative(root, library) !== "python") throw new AgentContractError("module_library_invalid", 503);
  }
  const commands = [...new Set([...(input.commands ?? []), ...(required?.commands ?? [])])];
  const nodeModules = [...new Set([...(input.nodeModules ?? []), ...(required?.nodeModules ?? [])])];
  const pythonModules = [...new Set([...(input.pythonModules ?? []), ...(required?.pythonModules ?? [])])];
  const executor = supplied ?? await prepareRuntimeExecutor({
    id: input.id, commands, nodeModules, runner, executableAliases: input.executableAliases,
    python: input.python ?? input.executableAliases?.python3 ?? input.environment?.RUNTIME_PYTHON ?? (runner ? undefined : "python3"),
    environment: { PYTHONNOUSERSITE: "1", ...input.environment, ...(library ? { PYTHONDONTWRITEBYTECODE: "1", PYTHONPATH: library } : {}) },
    readOnlyRoots: [...(input.readOnlyRoots ?? []), ...(library ? [library] : [])],
    sandbox: runner ? input.sandbox : { ...input.sandbox, mode: "required" },
  });
  const skillChecks = await managedSkillChecks(input.preparedSkills ?? [], executor);
  const commandChecks = commands.filter(c => c !== "node" && (c !== "python3" || !executor.executableAliases.python3))
    .map(command => ({ command, args: runtimeCommandProbeArguments(command) }));
  const verification = await verifyRuntimeExecutor(executor, {
    workspaceRoot, pythonModules, nodeModules, commandProbes: [...skillChecks, ...commandChecks],
  }).catch(error => {
    const index = error?.details?.commandProbeIndex;
    const check = Number.isInteger(index) && skillChecks[index];
    if (check) throw new AgentContractError("skill_python_requirements_unsatisfied:" + check.skill, 503);
    throw error;
  });
  // The existing host transport owns its remote installation and verification contract.
  if (executor.backend.kind === "sandbox") {
    if (!verification.nodeVersion || Number(verification.nodeVersion.split(".")[0]) < 26)
      throw new AgentContractError("runtime_executor_node_version_unsupported", 503);
    if (!verification.pythonVersion?.startsWith("3."))
      throw new AgentContractError("runtime_executor_python3_required", 503);
  }
  return { executor, verification };
}

/** No executable paths, environment, account state or credentials cross this boundary. */
export function executorSummary(value: Pick<RuntimeExecutorVerification, "nodeVersion" | "pythonVersion" | "databaseDrivers">) {
  const version = (v: unknown) => typeof v === "string" && /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(v) ? v : undefined;
  return {
    nodeVersion: version(value.nodeVersion),
    pythonVersion: version(value.pythonVersion),
    databaseDrivers: ["sqlite3", "psycopg", "pymysql"].filter(name =>
      Array.isArray(value.databaseDrivers) && value.databaseDrivers.includes(name)),
  };
}

// Read installed metadata only. Skill content never adds commands, grants or imports.
const CHECK_PACKAGES = `import json, sys, importlib.metadata as metadata
from packaging.requirements import Requirement
from packaging.specifiers import SpecifierSet
request = json.loads(sys.argv[1])
if not SpecifierSet(request["version"]).contains(".".join(map(str, sys.version_info[:3]))): sys.exit(2)
for text in request["packages"]:
    item = Requirement(text)
    if item.url: sys.exit(3)
    if item.marker and not item.marker.evaluate(): continue
    installed = metadata.version(item.name)
    if item.specifier and not item.specifier.contains(installed): sys.exit(4)`;

async function managedSkillChecks(skills: readonly PreparedAgentSkill[], executor: RuntimeExecutorConfiguration) {
  const checks = [];
  for (const { name, packageRoot, declaration } of skills) {
    const required = declaration.requirements;
    for (const key of required?.environment ?? []) {
      if (!executor.environment[key]) throw new AgentContractError(`skill_environment_missing:${name}:${key}`, 503);
    }
    for (const command of required?.commands ?? []) {
      if (!Object.hasOwn(executor.executableAliases, command))
        throw new AgentContractError(`skill_command_missing:${name}:${command}`, 503);
    }
    const files = new Set(required?.python?.files ?? []);
    if (await access(join(packageRoot, "requirements.txt")).then(() => true, () => false)) files.add("requirements.txt");
    const packages = [...required?.python?.packages ?? []];
    for (const file of files) {
      const content = await readFile(join(packageRoot, file), "utf8");
      for (const line of content.split(/\r?\n/)) {
        const text = line.replace(/\s+#.*$/, "").trim();
        if (!text || text.startsWith("#")) continue;
        if (text.startsWith("-") || text.includes("://") || text.includes(" @ "))
          throw new AgentContractError("skill_requirement_unsupported:" + name, 503);
        packages.push(text);
      }
    }
    if (packages.length || required?.python?.version) {
      const request = JSON.stringify({ version: required?.python?.version ?? "", packages });
      checks.push({ command: "python3", args: ["-I", "-B", "-c", CHECK_PACKAGES, request], skill: name });
    }
  }
  return checks;
}
